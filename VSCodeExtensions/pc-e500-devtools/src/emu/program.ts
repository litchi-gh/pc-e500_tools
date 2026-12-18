// エミュレータで動かすためにアセンブルしたプログラム。バイト列と置く場所、アドレスとソースの行の対応
// （ブレークポイントと呼び出し履歴に使う）、ラベルを持つ。
import * as path from "node:path";
import { AsmHost, AsmLine, AsmResult, assemble } from "../asm/assembler";
import { evaluate } from "../asm/expression";
import { L } from "../l10n";
import { samePath } from "../samePath";

/** アセンブルの設定。 */
export interface BuildOptions {
  /** INCLUDE と INCBIN のファイルを、ソースのフォルダの次に探すフォルダ。 */
  readonly includeDirectories?: readonly string[];
  /** ソースの前に定義しておくシンボルと、その値。 */
  readonly defines?: Readonly<Record<string, number>>;
  /** ファイルを読む方法（保存していないエディターの中身を優先するときなどに差し替える）。 */
  readonly host: AsmHost;
}

/** 機械語エリアの終わりの次のアドレス。BFC00h からは ROM が自分で使う。 */
export const MACHINE_CODE_TOP = 0xbfc00;

/** アセンブルした結果。build で作る。誤りがあっても作れるので、使う前に errors を見る。 */
export class Program {
  /** バイトを出した行（ソースの順）。 */
  readonly lines: readonly AsmLine[];
  /** バイトを出した行（アドレスの順）。アドレスから行を探すのに使う。 */
  private readonly byAddress: AsmLine[];
  /** ラベルの名前とアドレス（アドレスの順）。 */
  private readonly labelList: Array<[string, number]>;

  /**
   * アセンブルの結果から作る。
   * @param file ソースの絶対パス。
   * @param result アセンブルの結果。
   */
  private constructor(
    readonly file: string,
    readonly result: AsmResult,
  ) {
    this.lines = result.lines;
    this.byAddress = [...result.lines].sort((a, b) => a.address - b.address);
    this.labelList = [...result.labels].sort((a, b) => a[1] - b[1]);
  }

  /**
   * ソースをアセンブルする。
   * @param file ソースのパス。
   * @param source ソースの中身。
   * @param options アセンブルの設定。
   * @returns プログラム。誤りは errors に入る。
   */
  static build(file: string, source: string, options: BuildOptions): Program {
    const result = assemble(source, {
      filePath: file,
      host: options.host,
      includeDirectories: options.includeDirectories,
      defines: options.defines,
    });
    return new Program(path.resolve(file), result);
  }

  /** アセンブルのエラー（「ファイル名(行): 内容」の形。行は 1 から）。なければ空。 */
  get errors(): string[] {
    return this.result.issues
      .filter(i => i.severity === "error")
      .map(i => `${path.basename(this.file)}(${i.range.line + 1}): ${i.message}`);
  }
  /** 読んだすべてのファイル（ソース、INCLUDE、INCBIN）。 */
  get inputFiles(): readonly string[] {
    return this.result.inputFiles;
  }
  /** 先頭のアドレス。 */
  get origin(): number {
    return this.result.origin;
  }
  /** 先頭のアドレスから置くバイト列。 */
  get binary(): Uint8Array {
    return this.result.binary;
  }
  /** 終わりの次のアドレス。 */
  get end(): number {
    return this.result.origin + this.result.binary.length;
  }

  /**
   * 文字列からアドレスを求める。
   * @param text ラベルかシンボル、数（123、&HB8000、$B8000、0xB8000、B8000h）、またはアセンブラの式。
   * @returns アドレス（下位 20 ビット）。
   * @throws 式の間違いか、プログラムにないシンボルがあるとき。
   */
  resolve(text: string): number {
    const value = evaluate(
      // BASIC の &H7B を、アセンブラの $7B の書き方にする。
      text.trim().replace(/&H(?=[0-9A-F])/gi, "$"),
      name => {
        const symbol = this.result.symbols.get(name.toUpperCase());
        if (symbol === undefined) {
          throw new Error(L(`シンボル ${name} はプログラムにありません。`, `The program has no symbol ${name}.`));
        }
        return symbol;
      },
      this.origin,
    );
    return Number(value) & 0xfffff;
  }

  /** END に書いた実行アドレス。なければ undefined。 */
  get run(): number | undefined {
    return this.result.run;
  }
  /**
   * 実行を始めるアドレスを決める。
   * @param given 指定されたアドレス（resolve の読める形）。省くか空なら、END のアドレス、
   *   ラベル START、ラベル MAIN、先頭のアドレスの順で、初めにあったものを使う。
   * @returns アドレス。
   * @throws given を読めないとき。
   */
  entry(given?: string): number {
    if (given !== undefined && given.trim() !== "") return this.resolve(given);
    if (this.result.run !== undefined) return this.result.run;
    for (const name of ["START", "MAIN"]) {
      const labelAddress = this.result.labels.get(name);
      if (labelAddress !== undefined) return labelAddress;
    }
    return this.origin;
  }

  /**
   * アドレスを含む行を探す。
   * @param address 調べるアドレス。
   * @returns その行。プログラムの外か、どの行のバイトでもなければ undefined。
   */
  lineAt(address: number): AsmLine | undefined {
    // アドレスの順に並んでいるので、二分探索で探す。
    let low = 0;

    let high = this.byAddress.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const line = this.byAddress[middle];
      if (address < line.address) {
        high = middle - 1;
      } else if (address >= line.address + line.length) {
        low = middle + 1;
      } else {
        return line;
      }
    }
    return undefined;
  }

  /**
   * ブレークポイントを置く命令を探す。指定した行か、それより後の、命令のある最初の行になる。
   * @param file ソースのファイル。
   * @param line 行（0 から）。
   * @returns その行の命令。何度も INCLUDE されるファイルなら、その回数だけある。後ろに命令がなければ空。
   */
  codeAtOrAfter(file: string, line: number): AsmLine[] {
    let best: AsmLine | undefined;
    for (const candidate of this.lines) {
      if (!candidate.code || candidate.line < line || !samePath(candidate.file, file)) continue;
      if (best === undefined || candidate.line < best.line) best = candidate;
    }
    return best ? this.lines.filter(l => l.code && l.line === best.line && samePath(l.file, file)) : [];
  }

  /**
   * そのファイルの行がプログラムにあるかを調べる。
   * @param file ソースのファイル。
   * @returns バイトを出した行が 1 つでもあれば true。
   */
  hasFile(file: string): boolean {
    return this.lines.some(l => samePath(l.file, file));
  }

  /**
   * アドレスを、その手前（か同じ所）のラベルで表す。
   * @param address 調べるアドレス。
   * @returns 「LABEL」か「LABEL+3h」の形。プログラムの外か、手前にラベルがなければ undefined。
   */
  symbolFor(address: number): string | undefined {
    if (address < this.origin || address >= this.end) return undefined;
    let found: [string, number] | undefined;
    for (const entry of this.labelList) {
      if (entry[1] > address) break;
      found = entry;
    }
    if (!found) return undefined;
    return address === found[1] ? found[0] : `${found[0]}+${(address - found[1]).toString(16).toUpperCase()}h`;
  }

  /** ラベルの名前とアドレス（アドレスの順）。 */
  get labels(): ReadonlyArray<[string, number]> {
    return this.labelList;
  }
  /** すべてのシンボル（大文字の名前）とその値。EQU の定数も入る。 */
  get symbols(): ReadonlyMap<string, bigint> {
    return this.result.symbols;
  }

  /**
   * プログラムに要る機械語エリアの大きさを求める。エリアは、先頭のアドレスから BFBFFh まで。
   * @param internalKB 内蔵 RAM の容量（KB）。
   * @returns 大きさ（バイト）。プログラムが空か、BFC00h より下の内蔵 RAM に収まらなければ undefined（確保せずにそのまま置く）。
   */
  areaSize(internalKB: number): number | undefined {
    const bottom = 0xc0000 - internalKB * 1024;
    if (this.binary.length === 0 || this.origin < bottom || this.end > MACHINE_CODE_TOP) return undefined;
    return MACHINE_CODE_TOP - this.origin;
  }
}

/**
 * アドレスを 5 桁の 16 進にする。
 * @param address アドレス（下位 20 ビットを使う）。
 * @returns 大文字の 16 進 5 桁。h は付けない。
 */
export function hex5(address: number): string {
  return (address & 0xfffff).toString(16).toUpperCase().padStart(5, "0");
}

/** 16 進の数の書き方（BASIC の &H7B、アセンブラの $7B、0x7B、7Bh）。 */
const HEX_FORMS = [/^&H([0-9A-F]+)$/i, /^\$([0-9A-F]+)$/i, /^0x([0-9A-F]+)$/i, /^([0-9][0-9A-F]*)H$/i];

/**
 * PC-E500 の BASIC かアセンブラの書き方の数を読む。
 * @param text 123、&H7B、$7B、0x7B、7Bh のどれかの形。10 進だけは負の数も読む。
 * @returns 数。数でなければ undefined（名前や式かもしれない）。
 */
export function parseNumber(text: string): number | undefined {
  const trimmed = text.trim();
  for (const form of HEX_FORMS) {
    const digits = form.exec(trimmed);
    if (digits) return parseInt(digits[1], 16);
  }
  if (/^-?[0-9]+$/.test(trimmed)) return parseInt(trimmed, 10);
  return undefined;
}
