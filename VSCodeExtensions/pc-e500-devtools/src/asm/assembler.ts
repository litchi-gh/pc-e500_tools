// ソースの全体をアセンブルする。Assembler/src/E500Assembler.Core/Assembler.cs の移植。
// エディタで使うので、最初の誤りで止まらず、診断をすべて集める。出る機械語は e500asm と同じ。
// 処理の流れは docs/design/02_ASSEMBLER.md の 2.2 節と 2.3 節。
import * as path from "node:path";
import { LintIssue, Severity } from "../core";
import { L } from "../l10n";
import { InstructionEncoder, MNEMONICS } from "./encoder";
import {
  AssemblyError,
  evaluate,
  parseBytes,
  parseString,
  splitOperands,
  stripComment,
  ValueError,
} from "./expression";

/** ファイルの読み方。エディタで開いている未保存の中身を使えるように、呼び出し側が用意する。 */
export interface AsmHost {
  /**
   * ファイルの文字列を読む。
   * @param filePath ファイルのパス。
   * @returns 中身。なければ undefined。
   */
  readText(filePath: string): string | undefined;
  /**
   * ファイルのバイト列を読む。
   * @param filePath ファイルのパス。
   * @returns 中身。なければ undefined。
   */
  readBinary(filePath: string): Uint8Array | undefined;
}

/** アセンブルの設定。 */
export interface AsmOptions {
  /** 調べているソースのパス。INCLUDE と INCBIN を解決するのに要る。 */
  readonly filePath?: string;
  /** INCLUDE と INCBIN のファイルを、ソースのフォルダの次に探すフォルダ。 */
  readonly includeDirectories?: readonly string[];
  /** ソースの前に定義しておくシンボルと、その値。 */
  readonly defines?: Readonly<Record<string, number>>;
  /** ファイルの読み方。ないと INCLUDE と INCBIN は解決できない。 */
  readonly host?: AsmHost;
  /** ORG がないときの先頭のアドレス（省くと 0）。 */
  readonly origin?: number;
  /** 空きと DS を埋める値（省くと 0）。 */
  readonly fill?: number;
}

/** リストの 1 行。バイトを出さない文も含む。 */
export interface ListedLine {
  /** 行のあるファイルの絶対パス。 */
  readonly file: string;
  /** そのファイルの中の行番号（0 から）。 */
  readonly line: number;
  /** 文のアドレス。 */
  readonly address: number;
  /** 文が出したバイト列（なければ空）。 */
  readonly data: Uint8Array;
}

/** ソースの 1 行のバイト列が、どこへ置かれたか（ブレークポイントとコールスタックに使う）。 */
export interface AsmLine {
  /** 行のあるファイルの絶対パス（保存していないソースなら "<input>"）。 */
  readonly file: string;
  /** そのファイルの中の行番号（0 から）。 */
  readonly line: number;
  /** 先頭のアドレス。 */
  readonly address: number;
  /** バイト数。 */
  readonly length: number;
  /** 命令なら true、DB・DS・INCBIN などのデータなら false。 */
  readonly code: boolean;
}

/** アセンブルの結果。誤りがあっても、分かった所までを入れて返す。 */
export interface AsmResult {
  /** 診断（行と桁の順）。 */
  readonly issues: LintIssue[];
  /** binary の先頭のアドレス。 */
  readonly origin: number;
  /** いちばん小さいアドレスから大きいアドレスまでの、1 枚のイメージ。 */
  readonly binary: Uint8Array;
  /** すべてのシンボル（大文字の名前）とその値。 */
  readonly symbols: ReadonlyMap<string, bigint>;
  /** バイトを出した行（ソースの順）。 */
  readonly lines: readonly AsmLine[];
  /** ラベル（大文字の名前）とそのアドレス。EQU の定数は入らない。 */
  readonly labels: ReadonlyMap<string, number>;
  /** すべての文のアドレスとバイト列（ソースの順）。 */
  readonly listing: readonly ListedLine[];
  /** シンボルの名前。大文字の名前 → 最初に書いてあったとおりの名前。 */
  readonly names: ReadonlyMap<string, string>;
  /** 読んだすべてのファイル（ソース、INCLUDE、INCBIN）。 */
  readonly inputFiles: readonly string[];
  /** END に書いた実行アドレス（LOAD M のヘッダに入る）。書いていなければ undefined。 */
  readonly run?: number;
}

/** 疑似命令。 */
// prettier-ignore
export const DIRECTIVES: ReadonlySet<string> = new Set([
  "ORG", "EQU",
  "DB", "DEFB", "BYTE", "DW", "DEFW", "WORD", "DP",
  "DS", "DEFS", "SPACE", "ALIGN",
  "INCLUDE", "INCBIN", "END", "ASSERT",
]);
/** アドレスを決めるための緩いパスの、最大の回数。 */
const MAX_LOOSE_PASSES = 64;
/** INCLUDE の入れ子の最大の深さ。 */
const MAX_INCLUDE_DEPTH = 64;
/** 20 ビットのアドレス空間の大きさ（1 MB）。 */
const ADDRESS_SPACE = 0x100000;
/** 文を診断し終えていることを表すコード。画面には出さない。 */
const ALREADY_REPORTED = "ASM000";
/** 文に付かない診断（設定の誤りなど）を出す場所。 */
const FILE_TOP: Location = { line: 0, start: 0, end: 1 };

/** ラベルと定数の名前の全体。 */
const NAME_PATTERN = /^[A-Za-z_.][A-Za-z_0-9.]*$/;

/** 診断を出す場所：調べているソースの行と、桁の範囲。 */
interface Location {
  /** 行番号（0 から）。 */
  readonly line: number;
  /** 始まりの桁（0 から）。 */
  readonly start: number;
  /** 終わりの次の桁。 */
  readonly end: number;
}

/** 1 行を、ラベル、命令、オペランドに分けたもの。 */
interface Statement {
  /** 行のあるファイル。 */
  readonly file: string;
  /** file の中の行番号（0 から）。 */
  readonly sourceLine: number;
  /** INCLUDE したファイルの文の、診断の前に付ける経路。調べているソースの文なら ""。 */
  readonly where: string;
  /** コメントを除いた行。 */
  readonly text: string;
  /** ラベルか、EQU の名前（書いてあるとおり）。なければ undefined。 */
  readonly label?: string;
  /** 大文字にした命令か疑似命令（疑似命令の先頭の . は除く）。なければ ""。 */
  readonly op: string;
  /** オペランド。 */
  readonly args: readonly string[];
  /** text の中の、オペランドの始まりの桁（調べているソースの文でだけ使う）。 */
  readonly argsColumn: number;
  /** 文の全体の場所。INCLUDE したファイルの文では、4 つの場所がどれも INCLUDE の行になる。 */
  readonly whole: Location;
  /** ラベルの場所。 */
  readonly labelAt: Location;
  /** 命令の場所。 */
  readonly opAt: Location;
  /** オペランドの並びの場所。 */
  readonly argsAt: Location;
}

/**
 * 診断を作る。
 * @param code 診断のコード（ASM0xx）。
 * @param message 画面に出す文。
 * @param severity 重さ。
 * @param at 出す場所。幅がなければ 1 文字分に広げる。
 * @returns 診断。
 */
function issue(code: string, message: string, severity: Severity, at: Location): LintIssue {
  return { code, message, severity, range: { line: at.line, start: at.start, end: Math.max(at.start + 1, at.end) } };
}

/**
 * 1 行を文に分ける。式の中身はまだ見ない。
 * @param raw 1 行。
 * @param file 行のあるファイル。
 * @param where 診断の前に付ける経路（Statement の where）。
 * @param line file の中の行番号（0 から）。
 * @param fallback INCLUDE したファイルの行なら、INCLUDE の場所。診断はすべてここに出す。
 * @returns 文。空の行とコメントだけの行では op が "" になる。
 * @throws {AssemblyError} 引用符か括弧が対応していないとき、空のオペランドがあるとき。
 */
function parseStatement(raw: string, file: string, where: string, line: number, fallback?: Location): Statement {
  const text = stripComment(raw);
  const body = text.trimEnd();
  /** 桁の範囲を、診断を出す場所にする。 */
  const at = (start: number, end: number): Location => fallback ?? { line, start, end };

  let cursor = body.length - body.trimStart().length; // 次に見る桁
  let rest = body.slice(cursor);
  const source = { file, sourceLine: line, where, text, whole: at(cursor, body.length) };

  // 「名前:」か、「名前 EQU 式」「名前 = 式」。
  let label: string | undefined;
  let labelAt = at(cursor, cursor);
  const labelMatch = /^([A-Za-z_.][A-Za-z_0-9.]*)\s*:/.exec(rest);
  if (labelMatch) {
    label = labelMatch[1];
    labelAt = at(cursor, cursor + label.length);
    const after = rest.slice(labelMatch[0].length);
    cursor += labelMatch[0].length + (after.length - after.trimStart().length);
    rest = after.trimStart();
  } else {
    const equMatch = /^([A-Za-z_.][A-Za-z_0-9.]*)\s+(?:\.?EQU\b|=)\s*(.*)$/i.exec(rest);
    if (equMatch) {
      const [, name, expression] = equMatch;
      const afterName = rest.slice(name.length);
      const opColumn = cursor + name.length + (afterName.length - afterName.trimStart().length);
      const argsColumn = cursor + rest.length - expression.length;
      return {
        ...source,
        label: name,
        op: "EQU",
        args: [expression], // コンマがあっても分けない。式の誤りとして報告される
        argsColumn,
        labelAt: at(cursor, cursor + name.length),
        opAt: at(opColumn, argsColumn),
        argsAt: at(argsColumn, body.length),
      };
    }
  }

  if (rest.length === 0) {
    const end = at(cursor, cursor);
    return { ...source, label, op: "", args: [], argsColumn: cursor, labelAt, opAt: end, argsAt: end };
  }

  // 最初の空白までが命令。疑似命令には、先頭に . を付けてもよい。
  let opEnd = 0;
  while (opEnd < rest.length && !/\s/.test(rest[opEnd])) opEnd += 1;
  let op = rest.slice(0, opEnd).toUpperCase();
  if (op.startsWith(".") && DIRECTIVES.has(op.slice(1))) op = op.slice(1);
  const operands = rest.slice(opEnd);
  const argsColumn = cursor + opEnd + (operands.length - operands.trimStart().length);
  return {
    ...source,
    label,
    op,
    args: splitOperands(operands),
    argsColumn,
    labelAt,
    opAt: at(cursor, cursor + opEnd),
    argsAt: at(argsColumn, body.length),
  };
}

/**
 * INCLUDE か INCBIN のファイルを探す。書いてあるファイルのフォルダ、includeDirectories の順に見る。
 * @param givenName ソースに書いてあるファイル名。
 * @param sourceFile それが書いてあるファイルのパス。
 * @param options アセンブルの設定（host と includeDirectories を使う）。
 * @returns 見つけたファイルの絶対パス。なければ（host がないときも）undefined。
 */
export function findFile(givenName: string, sourceFile: string, options: AsmOptions): string | undefined {
  const host = options.host;
  if (!host) return undefined;
  // Windows で書いたソースの "inc\\defs.inc" も、ほかの OS で開けるようにする（e500asm と同じ）
  const name = path.sep === "/" ? givenName.replace(/\\/g, "/") : givenName;
  const candidates = [
    path.resolve(path.dirname(sourceFile), name),
    ...(options.includeDirectories ?? []).map(dir => path.resolve(dir, name)),
  ];
  for (const candidate of candidates) {
    if (host.readText(candidate) !== undefined) return path.resolve(candidate);
  }
  return undefined;
}

/** EQU の計算に、まだ計算していない別の EQU が要る。 */
class NeededError extends Error {
  /** @param needed 要る EQU の名前。 */
  constructor(readonly needed: string) {
    super(needed);
  }
}

/** パスの結果の 1 行。 */
interface PlacedLine {
  /** 文。 */
  readonly statement: Statement;
  /** 文のアドレス。 */
  readonly address: number;
  /** 文が出したバイト列。 */
  readonly data: Uint8Array;
}

/**
 * 1 つのソースのアセンブル。1 つ作り、run を 1 度だけ呼ぶ。
 *
 * ORG や DS の式は後ろのラベルも使えるので、アドレスは 1 度では決まらない。前のパスの値を使う緩いパスを、
 * 配置が変わらなくなるまで繰り返し、最後に厳密なパスで未定義の名前、範囲外の値などを調べる。
 * 誤りのある行は、決まった長さのまま続けるので、1 つの誤りでほかの行の診断が増えない。
 */
class Assembly {
  /** 見つけた診断。 */
  private readonly issues: LintIssue[] = [];
  /** 調べているソースの絶対パス（保存していなければ "<input>"）。 */
  private readonly mainFile: string;

  // ---- 読み込み ----

  /** INCLUDE を展開した、すべての文。 */
  private readonly statements: Statement[] = [];
  /** 読んでいる途中のファイル（INCLUDE の循環と深さを調べる）。 */
  private readonly active: Set<string>;
  /** 読んだすべてのファイル。 */
  private readonly inputFiles: Set<string>;
  /** END を見つけたかどうか。どのファイルでも、その先は読まない。 */
  private ended = false;

  // ---- パスの前に分かること ----

  /** 設定で定義されたシンボル（大文字の名前）。 */
  private readonly defines = new Map<string, bigint>();
  /** 診断を出し終えた文。パスでは飛ばす。 */
  private readonly broken = new Set<Statement>();
  /** broken のうち、名前が重複している文。後の定義は使わない。 */
  private readonly duplicates = new Set<Statement>();
  /** EQU（大文字の名前）と、その文、文の番号。 */
  private readonly equs = new Map<string, { statement: Statement; index: number }>();
  /** ラベルの名前（大文字）。EQU は入らない。 */
  private labelNames: ReadonlySet<string> = new Set();

  // ---- パスで持ち越すもの ----

  /** 前のパスの終わりのシンボル。まだ来ていない名前の値に使う。 */
  private previous = new Map<string, bigint>();
  /** 前のパスの、文ごとのアドレスと長さ。 */
  private previousLayout: Array<[address: number, length: number]> = [];
  /** 読み込んだ INCBIN の中身。2 回目のパスからは読まない。 */
  private readonly binaryFiles = new Map<Statement, Uint8Array>();
  /** 厳密なパスで計算し終えた EQU。 */
  private readonly equValues = new Map<string, bigint>();
  /** パスの中の誤りを報告し終えた文。 */
  private readonly reported = new Set<Statement>();

  // ---- 今のパス ----

  /** 厳密なパスかどうか。 */
  private strict = false;
  /** 今の文のアドレス。 */
  private pc = 0;
  /** このパスで決まったシンボル。 */
  private symbols = new Map<string, bigint>();
  /** このパスの結果。 */
  private listing: PlacedLine[] = [];
  /** END に書いてある実行アドレス。 */
  private runAddress: number | undefined;

  /**
   * @param source ソースの文字列。
   * @param options アセンブルの設定。
   */
  constructor(
    private readonly source: string,
    private readonly options: AsmOptions,
  ) {
    this.mainFile = options.filePath ? path.resolve(options.filePath) : "<input>";
    this.active = new Set([this.mainFile]);
    this.inputFiles = new Set([this.mainFile]);
  }

  /**
   * ソースをアセンブルする。
   * @returns 結果。誤りがあっても、分かった所までを返す。
   */
  run(): AsmResult {
    this.readLines(this.source, this.mainFile, "");
    this.readDefines();
    this.checkNames();
    this.indexNames();
    this.runPasses();

    const emitted = this.listing.filter(line => line.data.length !== 0);
    const { origin, binary } = this.buildImage(emitted);
    this.issues.sort((a, b) => a.range.line - b.range.line || a.range.start - b.range.start);
    return {
      issues: this.issues,
      origin,
      binary,
      symbols: this.symbols,
      lines: emitted.map(({ statement, address, data }) => ({
        file: statement.file,
        line: statement.sourceLine,
        address,
        length: data.length,
        code: !DIRECTIVES.has(statement.op),
      })),
      labels: this.labelAddresses(),
      names: this.writtenNames(),
      listing: this.listing.map(({ statement, address, data }) => ({
        file: statement.file,
        line: statement.sourceLine,
        address,
        data,
      })),
      inputFiles: [...this.inputFiles],
      run: this.runAddress,
    };
  }

  /**
   * 診断を 1 つ足す。
   * @param code 診断のコード。
   * @param message 画面に出す文。
   * @param at 出す場所。
   * @param severity 重さ。
   */
  private addIssue(code: string, message: string, at: Location, severity: Severity = "error"): void {
    this.issues.push(issue(code, message, severity, at));
  }

  // ---- 読み込み ----

  /**
   * ファイルの中身を文に分け、INCLUDE を展開しながら statements に足す。
   * @param text ファイルの中身。
   * @param file ファイルのパス。
   * @param where INCLUDE の経路（「a.inc > b.inc」）。調べているソースなら ""。
   * @param fallback INCLUDE したファイルなら、調べているソースの INCLUDE の場所。
   */
  private readLines(text: string, file: string, where: string, fallback?: Location): void {
    const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    for (let n = 0; n < lines.length && !this.ended; n += 1) {
      const line = lines[n];
      const prefix = where ? `${where}(${n + 1}): ` : "";
      let statement: Statement;
      try {
        statement = parseStatement(line, file, where, n, fallback);
      } catch (error) {
        if (!(error instanceof AssemblyError)) throw error;
        const lineAt: Location = fallback ?? {
          line: n,
          start: line.length - line.trimStart().length,
          end: line.trimEnd().length,
        };
        this.addIssue(error.code, prefix + error.message, lineAt);
        this.keepLabel(line, file, where, n, lineAt);
        continue;
      }
      if (statement.op === "INCLUDE") {
        this.include(statement, prefix);
        continue;
      }
      this.statements.push(statement);
      if (statement.op === "END") this.ended = true;
    }
  }

  /**
   * 読めなかった行のラベルだけを、文として残す。ラベルはあるので、それを使う行まで誤りにしないため。
   * @param line 1 行。
   * @param file 行のあるファイル。
   * @param where INCLUDE の経路。
   * @param sourceLine file の中の行番号（0 から）。
   * @param at 診断を出す場所。
   */
  private keepLabel(line: string, file: string, where: string, sourceLine: number, at: Location): void {
    const label = /^\s*([A-Za-z_.][A-Za-z_0-9.]*)\s*:/.exec(line)?.[1];
    if (!label) return;
    this.statements.push({
      file,
      sourceLine,
      where,
      text: line,
      label,
      op: "",
      args: [],
      argsColumn: line.length,
      whole: at,
      labelAt: at,
      opAt: at,
      argsAt: at,
    });
  }

  /**
   * INCLUDE したファイルの文を足す。できないときは診断を出す。
   * @param statement INCLUDE の文。
   * @param prefix 診断の前に付ける経路と行番号。
   */
  private include(statement: Statement, prefix: string): void {
    const { host, filePath } = this.options;
    if (statement.args.length !== 1) {
      this.addIssue(
        "ASM021",
        prefix + L("INCLUDE にはファイル名を 1 つ指定します。", "INCLUDE takes one file name."),
        statement.whole,
      );
      return;
    }
    if (statement.label !== undefined) {
      this.addIssue(
        "ASM020",
        prefix + L("INCLUDE にラベルは付けられません。", "INCLUDE cannot have a label."),
        statement.labelAt,
      );
      return;
    }

    let name: string;
    try {
      name = parseString(statement.args[0]);
    } catch (error) {
      if (!(error instanceof AssemblyError)) throw error;
      this.addIssue(error.code, prefix + error.message, statement.argsAt);
      return;
    }
    if (!host || !filePath) {
      this.addIssue(
        "ASM060",
        prefix + L("INCLUDE を解決するにはファイルを保存してください。", "Save the file to resolve INCLUDE."),
        statement.whole,
        "warning",
      );
      return;
    }
    const resolved = findFile(name, statement.file, this.options);
    if (resolved === undefined) {
      this.addIssue(
        "ASM060",
        prefix + L(`ファイルが見つかりません: ${name}`, `File not found: ${name}`),
        statement.argsAt,
      );
      return;
    }
    if (this.active.has(resolved) || this.active.size >= MAX_INCLUDE_DEPTH) {
      const message = this.active.has(resolved)
        ? L(`INCLUDE が再帰しています: ${name}`, `Recursive INCLUDE: ${name}`)
        : L(
            `INCLUDE の入れ子が ${MAX_INCLUDE_DEPTH} 段を超えています: ${name}`,
            `INCLUDE nested deeper than ${MAX_INCLUDE_DEPTH}: ${name}`,
          );
      this.addIssue("ASM060", prefix + message, statement.argsAt);
      return;
    }

    this.active.add(resolved);
    this.inputFiles.add(resolved);
    const route = statement.where ? `${statement.where} > ${name}` : name;
    try {
      this.readLines(host.readText(resolved) ?? "", resolved, route, statement.whole);
    } finally {
      this.active.delete(resolved);
    }
  }

  /** 設定で定義されたシンボルを読む。名前か値がおかしいものは、診断を出して飛ばす。 */
  private readDefines(): void {
    for (const [name, value] of Object.entries(this.options.defines ?? {})) {
      if (!NAME_PATTERN.test(name)) {
        this.addIssue(
          "ASM030",
          L(
            `設定 pcE500.asm.defines のシンボル名 ${name} が不正です。`,
            `Invalid symbol name ${name} in the setting pcE500.asm.defines.`,
          ),
          FILE_TOP,
        );
        continue;
      }
      if (typeof value !== "number" || !Number.isFinite(value)) {
        this.addIssue(
          "ASM030",
          L(
            `設定 pcE500.asm.defines の ${name} の値は数にしてください。`,
            `The value of ${name} in the setting pcE500.asm.defines must be a number.`,
          ),
          FILE_TOP,
        );
        continue;
      }
      this.defines.set(name.toUpperCase(), BigInt(Math.trunc(value)));
    }
  }

  // ---- パスの前の検査 ----

  /** アドレスが決まらなくても分かる誤り（名前の重複、ない命令など）を調べる。誤りのある文はパスで飛ばす。 */
  private checkNames(): void {
    const knownNames = new Set(this.defines.keys());
    for (const statement of this.statements) {
      const { label, op, args } = statement;
      const prefix = statement.where ? `${statement.where}: ` : "";

      if (label !== undefined) {
        const key = label.toUpperCase();
        if (knownNames.has(key)) {
          this.addIssue(
            "ASM030",
            prefix + L(`シンボル ${label} が重複しています。`, `Duplicate symbol ${label}.`),
            statement.labelAt,
          );
          this.broken.add(statement);
          this.duplicates.add(statement);
        } else {
          knownNames.add(key);
        }
      }
      if (op === "EQU" && label === undefined) {
        this.addIssue("ASM032", prefix + L("EQU にはラベルが必要です。", "EQU needs a label."), statement.opAt);
        this.broken.add(statement);
      }
      if (op !== "" && op !== "EQU" && !DIRECTIVES.has(op) && !MNEMONICS.has(op)) {
        // 名前だけの行は、ラベルの : を忘れたのかもしれない。
        const hint =
          args.length === 0 && label === undefined && NAME_PATTERN.test(op)
            ? L("ラベルには末尾に ':' を付けます。", " A label ends with ':'.")
            : "";
        this.addIssue(
          "ASM020",
          prefix +
            L(
              `SC62015 にない命令または疑似命令 '${op}' です。`,
              `'${op}' is not an SC62015 instruction or directive.`,
            ) +
            hint,
          statement.opAt,
        );
        this.broken.add(statement);
      }
    }
  }

  /** EQU とラベルを、名前から引けるようにする。 */
  private indexNames(): void {
    this.statements.forEach((statement, index) => {
      if (statement.op === "EQU" && statement.label !== undefined && !this.broken.has(statement)) {
        this.equs.set(statement.label.toUpperCase(), { statement, index });
      }
    });
    this.labelNames = new Set(
      this.statements.flatMap(({ label, op }) => (label !== undefined && op !== "EQU" ? [label.toUpperCase()] : [])),
    );
  }

  // ---- パス ----

  /** 配置が変わらなくなるまで緩いパスを繰り返し、最後に厳密なパスを 1 回行う。 */
  private runPasses(): void {
    this.previous = new Map(this.defines);
    for (let pass = 1; ; pass += 1) {
      const layout = this.runPass();
      if (this.strict) return;
      if (this.sameAsPrevious(layout)) {
        this.strict = true;
      } else if (pass === MAX_LOOSE_PASSES) {
        this.addIssue(
          "ASM001",
          L(
            "アドレス配置が収束しません（EQU/ORG の循環など）。",
            "Addresses do not settle (a circular EQU or ORG, for example).",
          ),
          FILE_TOP,
        );
        return;
      }
      this.previous = this.symbols;
      this.previousLayout = layout;
    }
  }

  /**
   * 前のパスと結果が同じかどうか。
   * @param layout 今のパスの、文ごとのアドレスと長さ。
   * @returns 配置も、シンボルの数と値も、すべて同じなら true。
   */
  private sameAsPrevious(layout: ReadonlyArray<readonly [number, number]>): boolean {
    return (
      this.previousLayout.length === layout.length &&
      this.previousLayout.every(([address, length], i) => address === layout[i][0] && length === layout[i][1]) &&
      this.previous.size === this.symbols.size &&
      [...this.previous].every(([name, value]) => this.symbols.get(name) === value)
    );
  }

  /**
   * すべての文を前から 1 度ずつアセンブルする。結果は symbols、listing、runAddress に残る。
   * @returns 文ごとのアドレスと長さ。
   */
  private runPass(): Array<[address: number, length: number]> {
    this.symbols = new Map(this.defines);
    this.listing = [];
    this.runAddress = undefined;
    this.pc = this.options.origin ?? 0;
    const layout: Array<[number, number]> = [];

    this.statements.forEach((statement, index) => {
      let data: Uint8Array;
      try {
        data = this.process(statement);
        // 緩いパスの配置は仮のもので、途中では行き過ぎることがあるので、余裕を見る。
        if (this.pc + data.length > (this.strict ? ADDRESS_SPACE : ADDRESS_SPACE * 2)) {
          throw new AssemblyError(
            L("出力が 20 ビットアドレス空間を超えています。", "The output goes beyond the 20-bit address space."),
            "ASM050",
          );
        }
      } catch (error) {
        if (!(error instanceof AssemblyError)) throw error;
        if (this.strict && error.code !== ALREADY_REPORTED) this.report(statement, error);
        // 収束したときの長さを保つ。後ろのアドレスがずれて、診断が増えていくのを防ぐ。
        data = new Uint8Array(this.strict ? (this.previousLayout[index]?.[1] ?? 0) : 0);
      }
      // ORG の文では、変えた後のアドレスになる。
      this.listing.push({ statement, address: this.pc, data });
      layout.push([this.pc, data.length]);
      this.pc += data.length;
    });
    return layout;
  }

  /**
   * 厳密なパスで見つけた誤りを報告する。1 つの文につき 1 度だけ。
   * @param statement 誤りのある文。
   * @param error 誤り。「Undefined:名前」の形なら、その名前の場所に出す。
   */
  private report(statement: Statement, error: AssemblyError): void {
    if (this.reported.has(statement)) return;
    this.reported.add(statement);
    const { where, argsAt, whole, text, argsColumn } = statement;
    let at = argsAt.end > argsAt.start ? argsAt : whole;
    let message = error.message;

    const name = /^Undefined:(.+)$/.exec(message)?.[1];
    if (name !== undefined) {
      message = L(`未定義のシンボル ${name} です。`, `Undefined symbol ${name}.`);
      if (!where) {
        // 前後が名前の文字でない所を探す（長い名前の一部には合わせない）。
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const match = new RegExp(`(?<![A-Za-z_0-9.])${escaped}(?![A-Za-z_0-9.])`, "i").exec(text.slice(argsColumn));
        if (match) {
          const start = argsColumn + match.index;
          at = { line: whole.line, start, end: start + name.length };
        }
      }
    }
    this.addIssue(error.code, (where ? `${where}: ` : "") + message, at);
  }

  // ---- 式 ----

  /**
   * 文の中の式を計算する。
   * @param expression 式。
   * @returns 値。緩いパスで値が決まらなければ 0。
   * @throws {AssemblyError} 式として読めないとき、厳密なパスで値が決まらないとき。
   */
  private eval(expression: string): bigint {
    try {
      return evaluate(expression, name => this.symbol(name), this.pc);
    } catch (error) {
      if (error instanceof ValueError && !this.strict) return 0n;
      throw error;
    }
  }

  /**
   * 名前の値を返す。
   * @param name 名前。
   * @returns 緩いパスでは、このパスの値、前のパスの値、0 の順。厳密なパスでは、決まった値。
   * @throws {AssemblyError} 厳密なパスで、未定義か、EQU が循環しているとき。
   */
  private symbol(name: string): bigint {
    if (this.strict) return this.resolveFinal(name);
    const key = name.toUpperCase();
    return this.symbols.get(key) ?? this.previous.get(key) ?? 0n;
  }

  /**
   * 厳密なパスで、計算の済んでいる名前の値を返す。
   * @param name 名前。
   * @returns EQU なら計算した値、ラベルなら収束した値。
   * @throws {NeededError} まだ計算していない EQU のとき。
   * @throws {AssemblyError} 未定義のとき。
   */
  private known(name: string): bigint {
    const key = name.toUpperCase();
    const cached = this.equValues.get(key);
    if (cached !== undefined) return cached;
    if (this.equs.has(key)) throw new NeededError(name);
    const value = this.previous.get(key);
    if (value === undefined) throw new AssemblyError(`Undefined:${name}`, "ASM031");
    return value;
  }

  /**
   * 厳密なパスでの名前の値を返す。EQU は定義から計算し直す。
   * ほかの EQU が要るときは、それを先に計算する。長い連なりで再帰があふれないよう、待っている名前を並べて進める。
   * @param name 名前。
   * @returns 値。
   * @throws {AssemblyError} 未定義のとき、EQU が循環しているとき、EQU の式が 1 つでないとき。
   */
  private resolveFinal(name: string): bigint {
    const wanted = name.toUpperCase();
    if (!this.equs.has(wanted) || this.equValues.has(wanted)) return this.known(name);

    const waiting = [wanted]; // 計算を待っている EQU。最後のものから計算する
    const resolving = new Set(waiting);
    while (waiting.length > 0) {
      const current = waiting[waiting.length - 1];
      const { statement, index } = this.equs.get(current)!;
      if (statement.args.length !== 1) {
        throw new AssemblyError(L("EQU には式を 1 つ指定します。", "EQU takes one expression."), "ASM021");
      }
      try {
        const address = this.previousLayout[index]?.[0] ?? 0; // EQU の中の $ は、EQU の行のアドレス
        this.equValues.set(
          current,
          evaluate(statement.args[0], needed => this.known(needed), address),
        );
        waiting.pop();
        resolving.delete(current);
      } catch (error) {
        if (!(error instanceof NeededError)) throw error;
        const key = error.needed.toUpperCase();
        if (resolving.has(key)) {
          throw new AssemblyError(
            L(`EQU の定義が循環しています: ${error.needed}`, `Circular EQU definition: ${error.needed}`),
            "ASM032",
          );
        }
        waiting.push(key);
        resolving.add(key);
      }
    }
    return this.equValues.get(wanted)!;
  }

  /**
   * 式を計算し、範囲に入ることを確かめる。
   * @param expression 式。
   * @param min 最小の値。
   * @param max 最大の値。
   * @returns 値。緩いパスで範囲の外なら min。
   * @throws {AssemblyError} 厳密なパスで、範囲の外のとき。
   */
  private range(expression: string, min: number, max: number): number {
    const value = this.eval(expression);
    if (value >= BigInt(min) && value <= BigInt(max)) return Number(value);
    if (!this.strict) return min;
    throw new AssemblyError(
      L(`値 ${value} が ${min}～${max} の範囲外です。`, `The value ${value} is outside ${min} to ${max}.`),
      "ASM040",
    );
  }

  /**
   * 式が、最下位の 64 KB にあるラベルを使っているかどうか。
   * 10000h 未満の数は、ラベルでなければセグメントの中の位置とみなすので、見分けが要る。
   * EQU で付けた別名は、その定義の式をたどって調べる。今のアドレスの $ を使う EQU は、その行が最下位の 64 KB にあればラベルと同じ。
   * 長い EQU の鎖でもスタックがあふれないよう、再帰せずに調べる（e500asm と同じ）。
   * @param expression 式。
   * @returns 使っていれば true。
   */
  private lowLabel(expression: string): boolean {
    const pending = [expression];
    const seen = new Set<string>(); // たどった EQU。循環を止める
    while (pending.length > 0) {
      // 文字列と文字の中は、名前でも $ でもない（e500asm と同じ）。
      const code = pending.pop()!.replace(/"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/g, " ");
      for (const name of code.match(/[A-Za-z_.][A-Za-z_0-9.]*/g) ?? []) {
        const key = name.toUpperCase();
        const equ = this.equs.get(key);
        if (equ === undefined) {
          const address = this.labelNames.has(key) ? this.previous.get(key) : undefined;
          if (address !== undefined && address <= 0xffffn) return true;
          continue;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        const definition = equ.statement.args[0];
        if (definition === undefined) continue;
        // 後ろに 16 進の数字が続かない $ は、今のアドレス（文字列の中の $ は除く）。値ではなく、EQU の行のアドレスで決める。
        // 上のセグメントで $ から作った位置（$ & $FFFF など）は、セグメントの中の位置のまま。
        const at = this.previousLayout[equ.index]?.[0];
        const bare = definition.replace(/"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/g, " ");
        if (/\$(?![0-9A-Fa-f])/.test(bare) && at !== undefined && at <= 0xffff) return true;
        pending.push(definition);
      }
    }
    return false;
  }

  // ---- 文 ----

  /**
   * 1 つの文をアセンブルする。ラベルをシンボルに入れ、ORG と END の指定も受け取る。
   * @param statement 文。
   * @returns 文が出すバイト列。
   * @throws {AssemblyError} 文に誤りがあるとき。診断し終えた文なら、コードは ALREADY_REPORTED。
   */
  private process(statement: Statement): Uint8Array {
    const { label, op, args } = statement;
    // 誤りのある文でも、ラベルは使えるようにする。重複しているときは、先にあるほうを使う。
    if (label !== undefined && op !== "EQU" && !this.duplicates.has(statement)) {
      this.symbols.set(label.toUpperCase(), BigInt(this.pc));
    }
    if (this.broken.has(statement)) throw new AssemblyError("", ALREADY_REPORTED);

    switch (op) {
      case "":
        break;
      case "EQU":
        this.requireCount(statement, 1);
        this.symbols.set(label!.toUpperCase(), this.eval(args[0]));
        break;
      case "ORG":
        this.requireCount(statement, 1);
        this.pc = this.range(args[0], 0, ADDRESS_SPACE - 1);
        break;
      case "DB":
      case "DEFB":
      case "BYTE":
        return this.data(statement, 1);
      case "DW":
      case "DEFW":
      case "WORD":
        return this.data(statement, 2);
      case "DP":
        return this.data(statement, 3);
      case "DS":
      case "DEFS":
      case "SPACE":
      case "ALIGN":
        return this.space(statement);
      case "INCBIN":
        return this.includedBytes(statement);
      case "ASSERT":
        this.requireCount(statement, 1);
        if (this.eval(args[0]) === 0n && this.strict) {
          throw new AssemblyError(L("ASSERT が成立しません。", "ASSERT failed."), "ASM070");
        }
        break;
      case "END":
        this.requireCount(statement, 0, 1);
        if (args.length === 1) this.runAddress = this.range(args[0], 0, ADDRESS_SPACE - 1);
        break;
      default:
        return this.instructionBytes(statement);
    }
    return new Uint8Array(0);
  }

  /**
   * オペランドの数を確かめる。
   * @param statement 文。
   * @param min 最小の数。
   * @param max 最大の数。
   * @throws {AssemblyError} 数が合わないとき。
   */
  private requireCount({ op, args }: Statement, min: number, max = min): void {
    if (args.length >= min && args.length <= max) return;
    throw new AssemblyError(
      L(
        `${op} のオペランドは ${min === max ? String(min) : `${min}～${max}`} 個です。`,
        `${op} takes ${min === max ? String(min) : `${min} to ${max}`} operand${max === 1 ? "" : "s"}.`,
      ),
      "ASM021",
    );
  }

  /**
   * DB、DW、DP のデータを作る。
   * @param statement 文。
   * @param width 1 つの値のバイト数（1〜3）。下位のバイトから並べる。
   * @returns データ。
   * @throws {AssemblyError} データがないとき、DB のほかで文字列を使ったとき、値が幅に入らないとき。
   */
  private data({ op, args }: Statement, width: number): Uint8Array {
    if (args.length === 0) {
      throw new AssemblyError(L(`${op} にはデータが必要です。`, `${op} needs data.`), "ASM021");
    }
    const bits = width * 8;
    const bytes: number[] = [];
    for (const arg of args) {
      if (arg.startsWith('"')) {
        if (width !== 1) {
          throw new AssemblyError(L("文字列は DB でのみ使用できます。", "Strings are allowed in DB only."), "ASM020");
        }
        for (const ch of parseBytes(arg)) bytes.push(ch.charCodeAt(0));
      } else {
        // 符号付きと符号なしのどちらの書き方も受ける（DB なら -128〜255）。
        const value = this.range(arg, -(1 << (bits - 1)), (1 << bits) - 1);
        for (let i = 0; i < width; i += 1) bytes.push((value >> (8 * i)) & 0xff);
      }
    }
    return Uint8Array.from(bytes);
  }

  /**
   * DS と ALIGN の空きを作る。
   * @param statement 文。オペランドは、DS なら長さ、ALIGN なら境界。その次に、あれば埋める値。
   * @returns 埋めたバイト列。
   * @throws {AssemblyError} オペランドの数か値が範囲の外のとき。
   */
  private space(statement: Statement): Uint8Array {
    const { op, args } = statement;
    this.requireCount(statement, 1, 2);
    let count = this.range(args[0], op === "ALIGN" ? 1 : 0, ADDRESS_SPACE);
    if (op === "ALIGN") count = (count - (this.pc % count)) % count;
    const fill = args.length === 2 ? this.range(args[1], 0, 255) : (this.options.fill ?? 0);
    return new Uint8Array(count).fill(fill);
  }

  /**
   * INCBIN のファイルの、指定した範囲を返す。
   * @param statement 文。オペランドは、ファイル名、始まりの位置（省くと 0）、長さ（省くと最後まで）。
   * @returns データ。
   * @throws {AssemblyError} ファイルが読めないとき、範囲がファイルの外のとき。
   */
  private includedBytes(statement: Statement): Uint8Array {
    const { args } = statement;
    this.requireCount(statement, 1, 3);
    if (!this.options.host || !this.options.filePath) {
      // INCLUDE と同じく、保存する前は警告だけにして、中身は空とみなす。ファイル名と式の書き誤りは、先に調べる。
      parseString(args[0]);
      for (const extra of args.slice(1)) this.eval(extra);
      if (this.strict) {
        this.addIssue(
          "ASM060",
          (statement.where ? `${statement.where}: ` : "") +
            L("INCBIN を解決するにはファイルを保存してください。", "Save the file to resolve INCBIN."),
          statement.whole,
          "warning",
        );
      }
      return new Uint8Array(0);
    }
    let content = this.binaryFiles.get(statement);
    if (content === undefined) {
      content = this.readBinary(statement);
      this.binaryFiles.set(statement, content);
    }
    const offset = args.length >= 2 ? this.range(args[1], 0, content.length) : 0;
    const available = content.length - offset;
    const length = args.length >= 3 ? this.range(args[2], 0, available) : available;
    return content.slice(offset, offset + length);
  }

  /**
   * INCBIN のファイルを読む。
   * @param statement 文。
   * @returns ファイルの中身。
   * @throws {AssemblyError} ファイルがないとき。
   */
  private readBinary({ args, file }: Statement): Uint8Array {
    const name = parseString(args[0]);
    const host = this.options.host!; // 保存してあることは includedBytes が確かめている
    const resolved = findFile(name, file, this.options);
    const content = resolved === undefined ? undefined : host.readBinary(resolved);
    if (resolved === undefined || content === undefined) {
      throw new AssemblyError(L(`ファイルが見つかりません: ${name}`, `File not found: ${name}`), "ASM060");
    }
    this.inputFiles.add(resolved);
    return content;
  }

  /**
   * CPU の命令を機械語にする。
   * @param statement 文。
   * @returns 機械語。
   * @throws {AssemblyError} 使えない形のとき、厳密なパスで値が範囲外か、命令がセグメントの境界をまたぐとき。
   */
  private instructionBytes({ op, args }: Statement): Uint8Array {
    const encoder = new InstructionEncoder(
      expression => this.eval(expression),
      this.pc,
      this.strict,
      expression => this.lowLabel(expression),
    );
    const data = Uint8Array.from(encoder.encode(op, args));
    // PC は 64 KB のセグメントの中で折り返すので、境界をまたぐ命令は正しく読まれない。
    if (this.strict && (this.pc & 0xffff) + data.length > 0x10000) {
      throw new AssemblyError(
        L("命令が 64 KiB セグメント境界をまたいでいます。", "The instruction crosses a 64 KiB segment boundary."),
        "ASM041",
      );
    }
    return data;
  }

  // ---- 結果 ----

  /**
   * 行のバイト列を、1 枚のイメージに置く。重なった所は診断を出し、先に置いたほうを残す。
   * @param emitted バイトを出した行。
   * @returns イメージと、その先頭のアドレス。バイトを出した行がなければ、最後のアドレスで長さ 0。
   */
  private buildImage(emitted: readonly PlacedLine[]): { origin: number; binary: Uint8Array } {
    let origin = this.pc;
    let end = this.pc;
    if (emitted.length > 0) {
      origin = emitted.reduce((min, line) => Math.min(min, line.address), Number.MAX_SAFE_INTEGER);
      end = emitted.reduce((max, line) => Math.max(max, line.address + line.data.length), 0);
    }
    const binary = new Uint8Array(end - origin).fill(this.options.fill ?? 0);
    const occupied = new Uint8Array(binary.length); // もう書いた所は 1

    for (const { statement, address, data } of emitted) {
      let overlapReported = false;
      for (let i = 0; i < data.length; i += 1) {
        const index = address + i - origin;
        if (!occupied[index]) {
          occupied[index] = 1;
          binary[index] = data[i];
          continue;
        }
        if (overlapReported) continue;
        overlapReported = true; // 1 行につき 1 度だけ
        const hexAddress = (address + i).toString(16).toUpperCase().padStart(5, "0");
        this.addIssue(
          "ASM050",
          (statement.where ? `${statement.where}: ` : "") +
            L(`出力が重複しています: ${hexAddress}h`, `Output overlaps at ${hexAddress}h`),
          statement.whole,
        );
      }
    }
    return { origin, binary };
  }

  /**
   * ラベルのアドレスを集める。
   * @returns 大文字の名前 → アドレス。EQU は入らない。
   */
  private labelAddresses(): Map<string, number> {
    const labels = new Map<string, number>();
    for (const { statement, address } of this.listing) {
      const { label, op } = statement;
      if (label === undefined || op === "EQU") continue;
      const key = label.toUpperCase();
      labels.set(key, Number(this.symbols.get(key) ?? BigInt(address)));
    }
    return labels;
  }

  /**
   * シンボルの、書いてあるとおりの名前を集める。
   * @returns 大文字の名前 → 最初に書いてあった名前（設定、ソースの順）。
   */
  private writtenNames(): Map<string, string> {
    const names = new Map<string, string>();
    const written = [
      ...Object.keys(this.options.defines ?? {}),
      ...this.listing.flatMap(({ statement }) => (statement.label === undefined ? [] : [statement.label])),
    ];
    for (const name of written) {
      const key = name.toUpperCase();
      if (!names.has(key)) names.set(key, name);
    }
    return names;
  }
}

/**
 * ソースをアセンブルする。誤りで止まらず、診断をすべて集める。
 * @param source ソースの文字列。
 * @param options アセンブルの設定。
 * @returns 機械語、シンボル、診断など。
 */
export function assemble(source: string, options: AsmOptions = {}): AsmResult {
  return new Assembly(source, options).run();
}

/**
 * ソースの診断だけを返す。
 * @param source ソースの文字列。
 * @param options アセンブルの設定。
 * @returns 診断（行と桁の順）。
 */
export function lintAsm(source: string, options: AsmOptions = {}): LintIssue[] {
  return assemble(source, options).issues;
}
