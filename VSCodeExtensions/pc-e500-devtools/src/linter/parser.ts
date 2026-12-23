// BASIC のソースの診断：行番号、引用符、括弧、文の先頭の語、対になる文、ジャンプ先。
// 診断のコードの一覧は docs/design/05_VSCODE_EXTENSION.md の 5.2 節。
import { Dialect, LintIssue, LintOptions, ParsedLine } from "../core";
import { L } from "../l10n";
import { maskStringsAndComments, splitStatements } from "./text";

/** 文の前に付くラベル：*名前 か "名前"。 */
const labelPattern = /^(?:\*[A-Z][A-Z0-9]*\b|"[^"]*"\s*(?=:|$|[A-Z]))/i;
/** LOAD が受ける行の最大の長さ（行番号も含む文字数）。 */
const LONGEST = 254;
/** 1 行の本体にある文字：タブ、7 ビットの文字、半角カナ、円記号。 */
const MACHINE_CHARACTER = /[\t\u0020-\u007e\uff61-\uff9f¥]/;
/** UTF-8 として読めなかったバイトの代わりに入る文字。 */
const REPLACEMENT_CHARACTER = "\ufffd";
/** ほかの文の途中に使う語。名前の先頭がこれでも（TOTAL）、その語の文とはみなさない。 */
const INNER = new Set(["TO", "AS", "THEN", "STEP", "USING", "OUTPUT", "APPEND", "DEFAULT"]);

/**
 * 変数か配列の要素への代入の文かどうか（A=、A$(B(1)+1)=）。添字は対応する閉じ括弧まで読む。
 * @param masked 文字列とコメントを空白にした文。
 * @returns 代入なら true。
 */
function isAssignment(masked: string): boolean {
  const name = /^(?:LET\s*)?[A-Z][A-Z0-9]*[$#!]?\s*/i.exec(masked);
  if (!name) return false;
  let i = name[0].length;
  if (masked[i] === "(") {
    let depth = 0;
    do {
      if (masked[i] === "(") depth += 1;
      if (masked[i] === ")") depth -= 1;
      i += 1;
    } while (i < masked.length && depth > 0);
  }
  return /^\s*=/.test(masked.slice(i));
}

/** 文の先頭の語。 */
interface StatementWord {
  /** 大文字にした語。省略形なら、もとの語。 */
  readonly word: string;
  /** ソースに書いてある長さ。 */
  readonly length: number;
  /** BASIC にある命令かどうか。 */
  readonly known: boolean;
}

/**
 * 文の先頭の命令を、本体と同じように読む。
 * 後ろに空白がなくてもよく（GOTO30、PRINTA）、語をピリオドで省略してもよい（P.）。
 * @param masked 文字列とコメントを空白にした文。
 * @param dialect BASIC の種類。
 * @returns 先頭の語。英字で始まらなければ undefined。
 */
function statementWord(masked: string, dialect: Dialect): StatementWord | undefined {
  const match = /^([A-Z][A-Z0-9]*[$#]?)/i.exec(masked);
  if (!match) return undefined;
  // "PRINT# 1" は、ファイル番号の付いた PRINT。
  const whole = match[1].toUpperCase().replace(/#$/, "");
  if (dialect.statements.has(whole)) return { word: whole, length: match[0].length, known: true };
  const cut = /^([A-Z]+)\./i.exec(masked);
  if (cut) {
    const word = [...dialect.statements].filter(w => w.startsWith(cut[1].toUpperCase())).sort()[0];
    if (word) return { word, length: cut[0].length, known: true };
  }
  // 後ろの名前とつながっているかもしれないので、長いほうから順に縮めて探す。
  for (let n = whole.length - 1; n >= 2; n -= 1) {
    const word = whole.slice(0, n);
    if (dialect.statements.has(word) && !INNER.has(word)) return { word, length: n, known: true };
  }
  return { word: whole, length: match[0].length, known: false };
}

/**
 * 診断を作る。
 * @param code 診断のコード（E5000xx）。
 * @param message 画面に出す文。
 * @param severity 重さ。
 * @param line 行番号（ソースの中の、0 から）。
 * @param start 始まりの桁（0 から）。
 * @param end 終わりの次の桁。幅がなければ 1 文字分に広げる。
 * @returns 診断。
 */
function issue(
  code: string,
  message: string,
  severity: LintIssue["severity"],
  line: number,
  start: number,
  end: number,
): LintIssue {
  return { code, message, severity, range: { line, start, end: Math.max(start + 1, end) } };
}

/**
 * 文字列が閉じていないかどうか。コメントの中の引用符は数えない。
 * @param body 行の本体。
 * @param dialect BASIC の種類。
 * @returns 閉じていなければ true。
 */
function hasOpenQuote(body: string, dialect: Dialect): boolean {
  let inString = false;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === '"') {
      inString = !inString;
    } else if (!inString && dialect.isCommentStart(body, i)) {
      return false;
    }
  }
  return inString;
}

/** まだ閉じていない文（FOR、WHILE など）。 */
interface OpenStatement {
  /** 開いた文の語。 */
  readonly opener: string;
  /** それを閉じる語。 */
  readonly closer: string;
  /** 開いた行。 */
  readonly line: ParsedLine;
  /** 開いた文の桁。 */
  readonly start: number;
  /** WHILEA=0 のように、WHILE のない ROM では変数への代入になる書き方かどうか。 */
  readonly doubtful: boolean;
}

/** 1 つの文。行の中の文か、IF の THEN や ELSE の後ろの文。 */
interface StatementAt {
  /** 文のある行。 */
  readonly line: ParsedLine;
  /** 文の文字列。 */
  readonly text: string;
  /** text の文字列とコメントを空白にしたもの。 */
  readonly masked: string;
  /** ソースの行の中の、文の始まりの桁。 */
  readonly start: number;
  /** 条件の後ろの文かどうか。 */
  readonly inIf: boolean;
}

/** 1 つのソースの診断。1 つ作り、run を 1 度だけ呼ぶ。 */
class Linter {
  /** 見つけた診断。 */
  private readonly issues: LintIssue[] = [];
  /** ソースにある行番号。 */
  private readonly lineNumbers = new Set<number>();
  /** ソースにあるラベル（大文字。* は除く）。 */
  private readonly labels = new Set<string>();
  /** まだ閉じていない文（内側が後ろ）。行をまたいで調べる。 */
  private readonly stack: OpenStatement[] = [];

  /**
   * @param dialect BASIC の種類。
   * @param options 診断の設定。
   */
  constructor(
    private readonly dialect: Dialect,
    private readonly options: LintOptions,
  ) {}

  /**
   * ソースを診断する。
   * @param source ソースの文字列。
   * @returns 診断（見つけた順）。
   */
  run(source: string): LintIssue[] {
    // ジャンプ先は後ろの行にもあるので、先に行番号とラベルをすべて集める。
    const lines = this.parseLines(source);
    for (const line of lines) {
      if (line.lineNumber !== undefined) this.lineNumbers.add(line.lineNumber);
    }
    for (const line of lines) this.collectLabel(line);

    for (const line of lines) this.checkLine(line);

    for (const open of this.stack) {
      this.addIssue(
        "E500031",
        L(`${open.opener} に対応する ${open.closer} がありません。`, `${open.opener} has no matching ${open.closer}.`),
        open.opener === "FOR" || open.doubtful ? "warning" : "error",
        open.line,
        open.start,
        open.start + open.opener.length,
      );
    }
    return this.issues;
  }

  /**
   * 診断を 1 つ足す。
   * @param code 診断のコード。
   * @param message 画面に出す文。
   * @param severity 重さ。
   * @param line 行。
   * @param start 始まりの桁。
   * @param end 終わりの次の桁。
   */
  private addIssue(
    code: string,
    message: string,
    severity: LintIssue["severity"],
    line: Pick<ParsedLine, "sourceLine">,
    start: number,
    end: number,
  ): void {
    this.issues.push(issue(code, message, severity, line.sourceLine, start, end));
  }

  // ---- 行番号とラベル ----

  /**
   * ソースを行に分け、行番号を調べる。
   * @param source ソースの文字列。
   * @returns 行。空の行は含まない。
   */
  private parseLines(source: string): ParsedLine[] {
    const parsed: ParsedLine[] = [];
    const seen = new Set<number>(); // 出てきた行番号
    let previous: number | undefined;

    // 改行は、LOAD とエディタが受けるものをすべて受ける。最後の 1Ah は、本体のファイルの終わりの印。
    const lines = source.replace(/\u001a\s*$/, "").split(/\r\n?|\n/);
    lines.forEach((text, sourceLine) => {
      if (!text.trim()) return;
      const match = /^(\s*)(\d+)\s*(.*)$/.exec(text);
      if (!match) {
        if (this.options.requireLineNumbers) {
          this.addIssue(
            "E500001",
            L("行番号がありません。", "Missing line number."),
            "error",
            { sourceLine },
            0,
            text.length,
          );
        }
        parsed.push({ sourceLine, source: text, bodyOffset: 0, body: text });
        return;
      }

      const [, indent, digits, body] = match;
      const line = {
        sourceLine,
        source: text,
        lineNumber: Number(digits),
        bodyOffset: text.length - body.length,
        body,
      };
      this.checkLineNumber(line, indent.length, digits.length, seen, previous);
      seen.add(line.lineNumber);
      previous = line.lineNumber;
      parsed.push(line);
    });
    return parsed;
  }

  /**
   * 行番号のある行の、番号（範囲、重複、順番）と長さを調べる。
   * @param line 行。
   * @param start 行番号の桁。
   * @param length 行番号の文字数。
   * @param seen 前の行までに出てきた行番号。
   * @param previous 前の行の番号。最初の行なら undefined。
   */
  private checkLineNumber(
    line: ParsedLine & { readonly lineNumber: number },
    start: number,
    length: number,
    seen: ReadonlySet<number>,
    previous: number | undefined,
  ): void {
    const { minLineNumber, maxLineNumber } = this.dialect;
    const { lineNumber } = line;
    const end = start + length;
    if (lineNumber < minLineNumber || lineNumber > maxLineNumber) {
      this.addIssue(
        "E500002",
        L(
          `行番号は ${minLineNumber}～${maxLineNumber} の範囲で指定します。`,
          `A line number must be ${minLineNumber} to ${maxLineNumber}.`,
        ),
        "error",
        line,
        start,
        end,
      );
    }
    if (seen.has(lineNumber)) {
      this.addIssue(
        "E500003",
        L(`行番号 ${lineNumber} が重複しています（後の行だけが残ります）。`, `Duplicate line number ${lineNumber}.`),
        "warning",
        line,
        start,
        end,
      );
    }
    if (previous !== undefined && lineNumber < previous) {
      this.addIssue(
        "E500004",
        L("行番号が昇順になっていません。", "Line numbers are not in ascending order."),
        "warning",
        line,
        start,
        end,
      );
    }
    if (!line.body.trim()) {
      this.addIssue(
        "E500006",
        L("行番号だけの行です。LOAD がここで止まります。", "A line with only a number: LOAD stops here."),
        "error",
        line,
        start,
        end,
      );
    }
    const size = line.source.trim().length;
    if (size > LONGEST) {
      this.addIssue(
        "E500007",
        L(
          `行が長すぎます（${size} 文字）。LOAD できるのは ${LONGEST} 文字までです。`,
          `The line is too long (${size} characters). LOAD takes ${LONGEST}.`,
        ),
        "error",
        line,
        LONGEST,
        line.source.length,
      );
    }
  }

  /**
   * 行の先頭のラベルを覚える。重複していれば診断を出す。
   * @param line 行。
   */
  private collectLabel(line: ParsedLine): void {
    const label = /^\s*\*([A-Z][A-Z0-9]*)\b/i.exec(line.body);
    if (!label) return;
    const name = label[1].toUpperCase();
    if (this.labels.has(name)) {
      this.addIssue(
        "E500005",
        L(`ラベル *${label[1]} が重複しています。`, `Duplicate label *${label[1]}.`),
        "error",
        line,
        line.bodyOffset,
        line.bodyOffset + label[0].length,
      );
    }
    this.labels.add(name);
  }

  // ---- 行 ----

  /**
   * 1 行を調べる：文字、引用符、括弧、それぞれの文。
   * @param line 行。
   */
  private checkLine(line: ParsedLine): void {
    const masked = maskStringsAndComments(line.body, this.dialect);
    const isData = /(?:^|:)\s*(?:\*[A-Z][A-Z0-9]*\s+)?DATA/i.test(masked);
    checkCharacters(line, this.issues, this.dialect);

    // 閉じていない文字列は、本体が行の終わりで閉じる（INPUT の後ろでは閉じない）。
    if (hasOpenQuote(line.body, this.dialect) && !isData) {
      const quote = line.body.lastIndexOf('"');
      this.addIssue(
        "E500010",
        L("文字列リテラルの引用符が閉じていません。", "Unterminated string literal."),
        /INPUT\s*$/i.test(line.body.slice(0, quote)) ? "error" : "warning",
        line,
        line.bodyOffset + quote,
        line.source.length,
      );
    }
    // DATA には、表示する文字として閉じない括弧を書くことがある。
    if (!isData) this.checkParentheses(line, masked);

    for (const segment of splitStatements(line.body, this.dialect)) {
      const { text, offset } = segment;
      const leading = text.length - text.trimStart().length;
      this.checkStatement({
        line,
        text: text.trim(),
        masked: masked.slice(offset + leading, offset + text.length),
        start: line.bodyOffset + offset + leading,
        inIf: false,
      });
    }
  }

  /**
   * 括弧の対応を調べる。
   * @param line 行。
   * @param masked 行の本体の、文字列とコメントを空白にしたもの。
   */
  private checkParentheses(line: ParsedLine, masked: string): void {
    let depth = 0;
    for (let i = 0; i < masked.length; i += 1) {
      if (masked[i] === "(") depth += 1;
      if (masked[i] === ")") depth -= 1;
      if (depth < 0) {
        this.addIssue(
          "E500011",
          L("対応する開き括弧がありません。", "No matching opening parenthesis."),
          "error",
          line,
          line.bodyOffset + i,
          line.bodyOffset + i + 1,
        );
        depth = 0;
      }
    }
    if (depth > 0) {
      this.addIssue(
        "E500012",
        L("閉じ括弧が不足しています。", "Missing closing parenthesis."),
        "error",
        line,
        line.bodyOffset,
        line.source.length,
      );
    }
  }

  // ---- 文 ----

  /**
   * 1 つの文を調べる。IF なら、その後ろの文も調べる。
   * @param given 文。先頭にラベルがあってもよい。
   */
  private checkStatement(given: StatementAt): void {
    const statement = this.withoutLabel(given);
    if (!statement) return;
    const { line, text, masked, start } = statement;

    // FORI=1TO3 は、本体と同じく FOR として読む。
    const isFor = /^FOR\s*[A-Z][A-Z0-9]*\s*=.*TO/i.test(masked);
    if (!isFor && !/^(?:IF.*(?:THEN|GOTO|GOSUB)|WHILE|UNTIL)/i.test(masked) && isAssignment(masked)) return;

    const found = isFor ? { word: "FOR", length: 3, known: true } : statementWord(masked, this.dialect);
    if (!found) {
      this.addIssue(
        "E500020",
        L("文の先頭を解釈できません。", "Cannot read the start of the statement."),
        "error",
        line,
        start,
        start + text.length,
      );
      return;
    }
    const { word } = found;
    if (!found.known) {
      const message = this.dialect.functions.has(word)
        ? L(`${word} は関数であり、文の先頭では使用できません。`, `${word} is a function and cannot start a statement.`)
        : L(`PC-E500 BASIC にない命令 '${word}' です。`, `'${word}' is not a PC-E500 BASIC statement.`);
      this.addIssue("E500021", message, "error", line, start, start + found.length);
      return;
    }
    if (word === "REM") return;

    if (word === "IF") this.checkBranches(statement);
    this.checkStructure(statement, word);

    if ((word === "FOR" && !/TO/i.test(masked.slice(3))) || (word === "ON" && !/GOTO|GOSUB|ERROR/i.test(masked))) {
      this.addIssue(
        "E500022",
        L(`${word} 文の必須キーワードがありません。`, `A required keyword of ${word} is missing.`),
        "error",
        line,
        start,
        start + text.length,
      );
    }
    if (
      this.options.checkMissingTargets &&
      (this.dialect.targetStatements.has(word) || word === "ON" || word === "IF")
    ) {
      this.checkTargets(statement, found);
    }
  }

  /**
   * 文の先頭のラベルを除く。
   * @param statement 文。
   * @returns ラベルを除いた文。空か、コメントだけなら undefined。
   */
  private withoutLabel(statement: StatementAt): StatementAt | undefined {
    const { text, masked, start } = statement;
    if (!text || this.dialect.isCommentStart(text, 0)) return undefined;
    const label = labelPattern.exec(text);
    if (!label) return statement;

    const rest = text.slice(label[0].length);
    const skip = label[0].length + rest.length - rest.trimStart().length;
    const body = text.slice(skip);
    if (!body || this.dialect.isCommentStart(body, 0)) return undefined;
    return { ...statement, text: body, masked: masked.slice(skip), start: start + skip };
  }

  /**
   * IF の THEN、ELSE、条件の後ろの文を調べる。行番号、ラベル、文字列で始まるものは文ではない。
   * @param statement IF の文。
   */
  private checkBranches({ line, text, masked, start }: StatementAt): void {
    const parts: number[] = []; // 条件の後ろの文の、始まりの位置
    for (const match of masked.matchAll(/THEN|ELSE/gi)) parts.push(match.index! + match[0].length);
    if (parts.length === 0) {
      // THEN のない IF：条件の後ろの FOR と NEXT を探す。
      const plain = /(?<![A-Z])(?:FOR\s*[A-Z][A-Z0-9]*\s*=.*TO|NEXT(?![A-Z0-9]*\s*=))/i.exec(masked);
      if (plain) parts.push(plain.index);
    }

    parts.forEach((from, i) => {
      const next = parts[i + 1];
      const to = next === undefined ? masked.length : next - "ELSE".length; // 次の THEN か ELSE の手前まで
      const part = masked.slice(from, to);
      const begin = from + part.length - part.trimStart().length;
      const body = text.slice(begin, to).trimEnd();
      if (/^(?:\d|\*|"|$)/.test(body)) return;
      this.checkStatement({ line, text: body, masked: masked.slice(begin, to), start: start + begin, inIf: true });
    });
  }

  /**
   * 対になる文（FOR と NEXT など）の対応を調べる。
   * @param statement 文。
   * @param word 文の先頭の語。
   */
  private checkStructure({ line, masked, start, inIf }: StatementAt, word: string): void {
    const { structuralPairs } = this.dialect;
    const doubtful = /^(?:WHILE|UNTIL)[A-Z0-9$]/i.test(masked) && isAssignment(masked);
    const closer = structuralPairs.get(word);
    if (closer) {
      this.stack.push({ opener: word, closer, line, start, doubtful });
      return;
    }
    // 条件の後ろの NEXT などは、通らないことがあるので、閉じたとはみなさない。
    if (inIf || ![...structuralPairs.values()].includes(word)) return;

    if (this.stack.at(-1)?.closer === word) {
      this.stack.pop();
      return;
    }
    // FOR はジャンプで抜けられ、NEXT が 2 つ以上あってもよいので、NEXT は警告にとどめる。
    this.addIssue(
      "E500030",
      L(`${word} に対応する開始文がありません。`, `${word} has no matching opening statement.`),
      word === "NEXT" || doubtful ? "warning" : "error",
      line,
      start,
      start + word.length,
    );
  }

  /**
   * ジャンプ先の行番号とラベルがあるかどうかを調べる。
   * @param statement 文。
   * @param found 文の先頭の語。
   */
  private checkTargets({ line, masked, start }: StatementAt, found: StatementWord): void {
    // RESUME 0 と ON ERROR GOTO 0 の 0 は、行番号ではない。
    const zeroAllowed = found.word === "RESUME" || /^ON\s*ERROR/i.test(masked);
    for (const { kind, value, index } of extractTargets(masked, found.word, found.length)) {
      const from = start + index;
      const to = from + value.length;
      if (kind === "line" && !this.lineNumbers.has(Number(value)) && !(value === "0" && zeroAllowed)) {
        this.addIssue(
          "E500040",
          L(`参照先の行番号 ${value} がありません。`, `Line ${value} does not exist.`),
          "warning",
          line,
          from,
          to,
        );
      }
      if (kind === "label" && !this.labels.has(value.slice(1).toUpperCase())) {
        this.addIssue(
          "E500041",
          L(`参照先のラベル ${value} がありません。`, `Label ${value} does not exist.`),
          "warning",
          line,
          from,
          to,
        );
      }
    }
  }
}

/**
 * BASIC のソースを診断する。
 * @param source ソースの文字列。
 * @param dialect BASIC の種類。
 * @param options 診断の設定。
 * @returns 診断（見つけた順）。
 */
export function lint(source: string, dialect: Dialect, options: LintOptions): LintIssue[] {
  return new Linter(dialect, options).run(source);
}

/** 文の中に書いてあるジャンプ先。 */
interface Target {
  /** 行番号かラベルか。 */
  kind: "line" | "label";
  /** 書いてあるとおりの文字列（ラベルは * から）。 */
  value: string;
  /** 文の中の位置。 */
  index: number;
}

/**
 * 文の中のジャンプ先を集める。
 * @param masked 文字列とコメントを空白にした文。
 * @param firstWord 文の先頭の語。
 * @param length その語の、ソースに書いてある長さ。
 * @returns ジャンプ先（書いてある順）。
 */
function extractTargets(masked: string, firstWord: string, length: number): Target[] {
  const result: Target[] = [];
  /** ジャンプ先を 1 つ足す。 */
  const add = (value: string, index: number): void => {
    result.push({ kind: value.startsWith("*") ? "label" : "line", value, index });
  };
  if (firstWord === "IF") {
    // THEN と ELSE の後ろの GOTO などの文は、checkBranches が別の文として調べる。
    // ここで拾うのは、THEN と ELSE の直後の行き先と、条件の後ろの GOTO と GOSUB だけ。
    const branch = masked.search(/THEN|ELSE/i);
    const condition = branch < 0 ? masked : masked.slice(0, branch);
    const pattern = /(?:THEN|ELSE|GOTO|GOSUB)\s*(\d+|\*[A-Z][A-Z0-9]*)/gi;
    for (const m of masked.matchAll(pattern)) {
      if (/^(?:GOTO|GOSUB)/i.test(m[0]) && m.index! >= condition.length) continue;
      add(m[1], m.index! + m[0].length - m[1].length);
    }
    return result;
  }
  let offset = length; // ジャンプ先の並びの始まり
  if (firstWord === "ON") {
    const branch = /GOTO|GOSUB/i.exec(masked);
    if (!branch) return [];
    offset = branch.index + branch[0].length;
  }
  for (const m of masked.slice(offset).matchAll(/(?:^|,)\s*(\d+|\*[A-Z][A-Z0-9]*)\b/gi)) {
    add(m[1], offset + m.index! + m[0].lastIndexOf(m[1]));
  }
  return result;
}

/**
 * 本体にない文字を調べる。読み込むと抜けるので、プログラムの意味が変わってしまう。1 行につき 1 つだけ報告する。
 * @param line 行。
 * @param issues 診断を足す先。
 * @param dialect BASIC の種類。コメントの中の文字は調べない。
 */
function checkCharacters(line: ParsedLine, issues: LintIssue[], dialect: Dialect): void {
  let inString = false;
  for (let i = 0; i < line.body.length; i += 1) {
    const ch = line.body[i];
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (!inString && dialect.isCommentStart(line.body, i)) return;
    if (MACHINE_CHARACTER.test(ch)) continue;

    const broken = ch === REPLACEMENT_CHARACTER;
    const message = broken
      ? L("UTF-8 で保存されていないファイルです。", "The file is not saved as UTF-8.")
      : L(
          `本体にない文字 '${ch}' です（読み込むと抜けます）。`,
          `'${ch}' is not a character of the machine, and is left out.`,
        );
    issues.push(
      issue(
        "E500008",
        message,
        inString && !broken ? "warning" : "error",
        line.sourceLine,
        line.bodyOffset + i,
        line.bodyOffset + i + 1,
      ),
    );
    return;
  }
}
