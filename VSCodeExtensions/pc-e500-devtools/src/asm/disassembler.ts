// 逆アセンブラ。DisAssembler/src/E500Disassembler.Core の移植で、同じイメージから同じソースを作る。
// 1 命令ごとにアセンブラで符号化し直して照合するので、出したソースをアセンブルすると必ず元のイメージに戻る。
// しくみは docs/design/03_DISASSEMBLER.md。
import { InstructionEncoder } from "./encoder";
import { AssemblyError, evaluate } from "./expression";

/** 入力のファイルを逆アセンブルできないときのエラー。 */
export class DisassemblyError extends Error {}

/** 出力の 1 行にあたる、命令かデータ。 */
export interface DecodedLine {
  /** 先頭のアドレス。 */
  readonly address: number;
  /** 元のバイト列。 */
  readonly bytes: Uint8Array;
  /** 命令。データなら "DB"、単独の PRE なら "PRE"。 */
  readonly mnemonic: string;
  /** オペランド（アセンブラの書き方）。 */
  readonly operands: readonly string[];
  /** 行のコメントに付ける注記（DB にした理由など）。なければ ""。 */
  readonly note: string;
  /** 分岐の行き先のアドレス。分岐でないか、機械語だけでは決まらなければ undefined。 */
  readonly target?: number;
}

/** 逆アセンブルする中身。 */
export interface InputImage {
  /** ヘッダを除いたバイト列。 */
  readonly payload: Uint8Array;
  /** payload の先頭のアドレス。 */
  readonly origin: number;
  /** ファイルの形式。"raw"：中身だけ。"ce140f"：SAVE M の 16 バイトのヘッダ付き。 */
  readonly format: "raw" | "ce140f";
  /** 元のヘッダ（"raw" なら空）。 */
  readonly header: Uint8Array;
}

/** 出力の設定。どれも省くと true。 */
export interface DisassemblyOptions {
  /** 分岐の行き先にラベルを付けるかどうか。 */
  readonly labels?: boolean;
  /** 行のコメントにアドレスを書くかどうか。 */
  readonly addresses?: boolean;
  /** 行のコメントに元のバイト列を書くかどうか。 */
  readonly bytes?: boolean;
}

/** 逆アセンブルの結果。 */
export interface Disassembly {
  /** 入力。 */
  readonly image: InputImage;
  /** すべての行（アドレスの順）。 */
  readonly lines: readonly DecodedLine[];
  /** ソースの全体（改行は LF）。 */
  readonly source: string;
  /** 命令の数（DB と単独の PRE は数えない）。 */
  readonly instructions: number;
  /** DB にしたバイト数。 */
  readonly dataBytes: number;
}

/** SAVE M のヘッダの長さ（バイト）。 */
const HEADER_LENGTH = 16;
/** ヘッダの中の、中身の長さ（3 バイト）の位置。 */
const LENGTH_AT = 5;
/** ヘッダの中の、先頭アドレス（3 バイト）の位置。 */
const ORIGIN_AT = 8;
/** ヘッダの中の、実行アドレス（3 バイト）の位置。 */
const RUN_AT = 11;
/** 実行アドレスがないことを表す値（FF FF FF）。 */
const NO_RUN = 0xffffff;
/** 20 ビットのアドレス空間の大きさ（1 MB）。 */
const ADDRESS_SPACE = 0x100000;

/** SAVE M のヘッダの先頭の 5 バイト。 */
const HEAD = [0xff, 0x00, 0x06, 0x01, 0x10];
/** SAVE M のヘッダの最後の 2 バイト。 */
const TAIL = [0x00, 0x0f];

/**
 * 3 バイトの数を読む（下位が先）。
 * @param b バイト列。
 * @param at 読む位置。
 * @returns 0〜FFFFFFh。
 */
const read24 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);

/**
 * 中身が 20 ビットのアドレス空間に入ることを確かめる。
 * @param origin 先頭のアドレス。
 * @param length バイト数。
 * @throws {DisassemblyError} 入らないとき。
 */
function checkRange(origin: number, length: number): void {
  if (origin < 0 || origin >= ADDRESS_SPACE || origin + length > ADDRESS_SPACE) {
    throw new DisassemblyError("Image must fit in addresses 00000h..FFFFFh");
  }
}

/**
 * SAVE M の 16 バイトのヘッダが付いたファイルかどうか（先頭の 5 バイトで見分ける）。
 * @param file ファイルの中身。
 * @returns 付いていれば true。
 */
export const isSaveM = (file: Uint8Array): boolean =>
  file.length >= HEADER_LENGTH && HEAD.every((b, i) => file[i] === b);

/**
 * ファイルを、形式に合わせて読む。
 * ヘッダのある形式では、ヘッダを 1 つずつ調べる。誤ったアドレスから逆アセンブルしないため。
 * @param file ファイルの中身。
 * @param format ファイルの形式。
 * @param rawOrigin 先頭のアドレス。"raw" では必ず要り、"ce140f" では指定できない。
 * @returns ヘッダと中身。
 * @throws {DisassemblyError} アドレスの指定が形式に合わない、ヘッダがおかしい、アドレス空間に入らないとき。
 */
export function readImage(file: Uint8Array, format: "raw" | "ce140f", rawOrigin?: number): InputImage {
  if (file.length > ADDRESS_SPACE + HEADER_LENGTH) {
    throw new DisassemblyError("Input exceeds the SC62015 1 MiB address space plus header");
  }
  if (format === "raw") {
    if (rawOrigin === undefined) throw new DisassemblyError("RAW input requires a start address (--org)");
    checkRange(rawOrigin, file.length);
    return { payload: file.slice(), origin: rawOrigin, format, header: new Uint8Array() };
  }
  if (rawOrigin !== undefined) {
    throw new DisassemblyError("CE-140F input uses the header address; --org is for RAW only");
  }
  if (file.length < HEADER_LENGTH) throw new DisassemblyError("CE-140F file is shorter than its 16-byte header");
  if (!isSaveM(file)) throw new DisassemblyError("Not a CE-140F SAVE M machine-code header (expected FF 00 06 01 10)");
  // ヘッダの並び：印 5、長さ 3、先頭アドレス 3、実行アドレス 3（FF FF FF ならなし）、最後の印 00 0F。
  if (!TAIL.every((b, i) => file[HEADER_LENGTH - TAIL.length + i] === b)) {
    throw new DisassemblyError("Unsupported CE-140F header tail (expected 00 0F after the run address)");
  }
  const run = read24(file, RUN_AT);
  if (run !== NO_RUN && run >= ADDRESS_SPACE) {
    throw new DisassemblyError(
      `Run address ${run.toString(16).toUpperCase().padStart(6, "0")}h in the CE-140F header is beyond FFFFFh`,
    );
  }
  const length = read24(file, LENGTH_AT);
  const origin = read24(file, ORIGIN_AT);
  if (length !== file.length - HEADER_LENGTH) {
    throw new DisassemblyError(
      `Header length ${length} does not match payload length ${file.length - HEADER_LENGTH}; no data was discarded`,
    );
  }
  checkRange(origin, length);
  return { payload: file.slice(HEADER_LENGTH), origin, format, header: file.slice(0, HEADER_LENGTH) };
}

/**
 * SAVE M のヘッダの実行アドレス（11〜13 バイト目）を返す。
 * @param image 入力。
 * @returns 実行アドレス。ヘッダに入っていない（FF FF FF）か、ヘッダのない形式なら undefined。
 */
export function runAddress(image: InputImage): number | undefined {
  if (image.format !== "ce140f" || image.header.length < HEADER_LENGTH) return undefined;
  const run = read24(image.header, RUN_AT);
  return run === NO_RUN ? undefined : run;
}

/** レジスタ。添字が機械語の中のレジスタの番号になる。 */
const REGISTERS = ["A", "IL", "BA", "I", "X", "Y", "U", "S"];
/** 転送の命令。添字が操作コードの下位 2 ビットになる。 */
const MOVES = ["MV", "MVW", "MVP", "MVL"];
/**
 * PRE と、1 つ目と 2 つ目の内部 RAM のアドレスの指定。
 * 0：(n)、1：(BP+n)、2：(PX+n) か (PY+n)、3：(BP+PX) か (BP+PY)。encoder.ts の表の逆引き。
 */
// prettier-ignore
const MODES: Readonly<Record<number, readonly [number, number]>> = {
  0x21: [1, 3], 0x22: [1, 0], 0x23: [1, 2], 0x24: [3, 1], 0x25: [3, 3], 0x26: [3, 0], 0x27: [3, 2],
  0x30: [0, 1], 0x31: [0, 3], 0x32: [0, 0], 0x33: [0, 2], 0x34: [2, 1], 0x35: [2, 3], 0x36: [2, 0], 0x37: [2, 2]
};
/** アドレスの指定の名前（単独の PRE の注記に使う）。添字は MODES の値。 */
const MODE_NAMES = ["absolute", "BP+offset", "PX/PY+offset", "BP+PX/PY"];

/**
 * PRE のバイトかどうか。
 * @param op バイト。
 * @returns 21h〜27h か 30h〜37h なら true（20h は予約なので含まない）。
 */
const isPrefix = (op: number): boolean => (op >= 0x21 && op <= 0x27) || (op >= 0x30 && op <= 0x37);

/**
 * `$` を付けた 16 進の数にする。
 * @param n 数。
 * @param width 桁数。足りなければ 0 で埋める。
 * @returns 「$0F」のような文字列。
 */
const hex = (n: number, width = 2): string => "$" + n.toString(16).toUpperCase().padStart(width, "0");

/**
 * レジスタの名前を返す。
 * @param code レジスタの番号。下位 3 ビットだけを使う。
 * @returns レジスタの名前。
 */
const reg = (code: number): string => REGISTERS[code & 7];

/**
 * ビット演算の命令（60h〜7Bh）の名前を、操作コードから決める。
 * @param op 操作コード。
 * @returns 命令。
 */
function logicMnemonic(op: number): string {
  if (op < 0x64) return "CMP";
  if (op < 0x68) return "TEST";
  if (op < 0x70) return "XOR";
  return op < 0x78 ? "AND" : "OR";
}

/**
 * PUSHU、POPU で積むものを、操作コードから決める。
 * @param op 操作コード。下位 3 ビットが 6 なら F、7 なら IMR、ほかはレジスタの番号。
 * @returns オペランド。
 */
function stackOperand(op: number): string {
  if ((op & 7) === 6) return "F";
  return (op & 7) === 7 ? "IMR" : reg(op);
}

/** 命令の途中で入力が終わった。 */
class EndOfInput extends Error {}
/** 予約か、意味のない機械語。 */
class InvalidEncoding extends Error {}

/** 1 行（クラスの中で使う短い名前）。 */
type Line = DecodedLine;

/** バイト列を、先頭から順に命令とデータの行に分ける。 */
class Decoder {
  /** 次に読むバイトの位置。 */
  private cursor = 0;
  /** 今の命令の先頭の位置（PRE があれば PRE の位置）。 */
  private start = 0;
  /** 今の命令で読んだ、内部 RAM のオペランドの数。 */
  private memoryIndex = 0;
  /** 今の命令の、1 つ目と 2 つ目の内部 RAM のアドレスの指定（MODES の値）。 */
  private modes: readonly [number, number] = [1, 1];

  /**
   * @param data 逆アセンブルするバイト列。
   * @param origin 先頭のアドレス。
   */
  constructor(
    private readonly data: Uint8Array,
    private readonly origin: number,
  ) {}

  /**
   * 1 バイト読む。
   * @returns 読んだバイト。
   * @throws {EndOfInput} 入力が終わっているとき。
   */
  private byte(): number {
    if (this.cursor >= this.data.length) throw new EndOfInput();
    return this.data[this.cursor++];
  }

  /**
   * 下位のバイトから並んだ数を読む。
   * @param size バイト数。
   * @returns 読んだ数。
   */
  private value(size: number): number {
    let result = 0;
    for (let i = 0; i < size; i++) result += this.byte() * 2 ** (i * 8);
    return result;
  }

  /**
   * 即値を読む。
   * @param size バイト数。
   * @returns 16 進の数。
   */
  private immediate(size: number): string {
    return hex(this.value(size), size * 2);
  }

  /**
   * 3 バイトのアドレスを読む。
   * @returns 5 桁の 16 進の数。CPU と同じく、上位 4 ビットは捨てる。
   */
  private address20(): string {
    return hex(this.value(3) & 0xfffff, 5);
  }

  /**
   * 外部メモリの直接のアドレス [lmn] を読む。
   * @returns オペランド。
   */
  private memory20(): string {
    return `[${this.address20()}]`;
  }

  /**
   * 内部 RAM のオペランドを読む。1 つ目は PX、2 つ目からは PY を使う。
   * @returns オペランド。(BP+PX) の形でも、使わない 1 バイトを読む。
   */
  private memory(): string {
    const index = this.memoryIndex++;
    const mode = this.modes[index === 0 ? 0 : 1];
    const n = this.byte();
    const pointer = index === 0 ? "PX" : "PY";
    switch (mode) {
      case 0:
        return `(${hex(n)})`;
      case 1:
        return `(BP+${hex(n)})`;
      case 2:
        return `(${pointer}+${hex(n)})`;
      default:
        return `(BP+${pointer})`;
    }
  }

  /**
   * モードバイトの、レジスタと自動増減の部分を読む。
   * @param mode モードバイト。上位 4 ビットが 0：[r]、2：[r++]、3：[--r]、8：[r+n]、C：[r-n]。
   * @returns 角括弧の中のレジスタの書き方（変位は含まない）。
   * @throws {InvalidEncoding} 上位 4 ビットがほかの値のとき。
   */
  private static index(mode: number): string {
    const register = reg(mode);
    switch (mode & 0xf0) {
      case 0x00:
      case 0x80:
      case 0xc0:
        return register;
      case 0x20:
        return register + "++";
      case 0x30:
        return "--" + register;
      default:
        throw new InvalidEncoding("invalid index mode");
    }
  }

  /**
   * モードバイトの付いた外部メモリと、相手の内部 RAM を読む。
   * 内部 RAM のバイトの順は、書き込みと読み出しで変わる（encoder.ts の external と同じ）。
   * @param indirect アドレスが内部 RAM に入っている形 [(n)] なら true、レジスタなら false。
   * @param hasMemory 相手が内部 RAM なら true、レジスタなら false。
   * @param store 外部メモリへ書き込む命令なら true。
   * @returns external：外部メモリのオペランド。internal：相手の内部 RAM（なければ ""）。
   */
  private indexed(indirect: boolean, hasMemory: boolean, store: boolean): { external: string; internal: string } {
    const mode = this.byte();
    let external: string | undefined;
    let internal = "";
    if (indirect && store) external = this.memory();
    if (hasMemory) internal = this.memory();
    if (indirect && !store) external = this.memory();
    external ??= Decoder.index(mode);
    // ビット 7 が変位の有無、ビット 6 がその符号。
    const displacement = (mode & 0x80) === 0 ? "" : ((mode & 0x40) === 0 ? "+" : "-") + this.immediate(1);
    return { external: `[${external}${displacement}]`, internal };
  }

  /**
   * 今の命令の行を作る。バイト列は、ここまでに読んだ分になる。
   * @param mnemonic 命令。
   * @param operands オペランド。
   * @returns 行。
   */
  private line(mnemonic: string, ...operands: string[]): Line {
    return {
      address: this.origin + this.start,
      bytes: this.data.slice(this.start, this.cursor),
      mnemonic,
      operands,
      note: "",
    };
  }

  /**
   * 行き先の決まった分岐の行を作る。
   * @param mnemonic 命令。
   * @param value 機械語に入っている値。
   * @param width 値の 16 進の桁数。
   * @param target 行き先のアドレス。
   * @returns 行。
   */
  private branch(mnemonic: string, value: number, width: number, target: number): Line {
    return { ...this.line(mnemonic, hex(value, width)), target };
  }

  /**
   * レジスタ 2 つの命令を読む。次の 1 バイトの上位 4 ビットが 1 つ目、下位が 2 つ目。
   * @param mnemonic 命令。
   * @param wide 8 ビットのレジスタのない命令（ED と FD）かどうか。番号の 0 と 2 が BA、1 と 3 が I になる。
   * @returns 行。
   */
  private pairRegisters(mnemonic: string, wide = false): Line {
    /** レジスタの番号を名前にする。 */
    const name = (code: number): string => (wide && (code & 7) < 2 ? reg((code & 7) + 2) : reg(code));
    const mode = this.byte();
    return this.line(mnemonic, name(mode >> 4), name(mode));
  }

  /**
   * 内部 RAM 2 つの命令を読む。バイトは、オペランドを書く順（左が先）に並んでいる。
   * @param mnemonic 命令。
   * @returns 行。
   */
  private pairMemory(mnemonic: string): Line {
    const first = this.memory();
    const second = this.memory();
    return this.line(mnemonic, first, second);
  }

  /**
   * 1 つの命令をデコードする。
   * @param offset 命令の先頭の位置（PRE があれば PRE の位置）。
   * @param prefix 先頭にある PRE。なければ undefined。
   * @returns 行。
   * @throws {EndOfInput} 命令の途中で入力が終わったとき。
   * @throws {InvalidEncoding} 予約か、意味のない機械語のとき。
   */
  private decodeAt(offset: number, prefix: number | undefined): Line {
    this.start = this.cursor = offset;
    this.memoryIndex = 0;
    this.modes = prefix === undefined ? [1, 1] : MODES[prefix];
    if (prefix !== undefined) this.byte();

    const at = this.origin + this.cursor; // 分岐の基準になるアドレス（PRE の後ろ）
    const op = this.byte();
    return this.decodeImplied(op) ?? this.decodeSingle(op, at) ?? this.decodeRange(op, at);
  }

  /**
   * 操作コードだけでオペランドまで決まる命令をデコードする。
   * @param op 操作コード。
   * @returns 行。そうした命令でなければ undefined。
   */
  private decodeImplied(op: number): Line | undefined {
    switch (op) {
      case 0x00:
        return this.line("NOP");
      case 0x01:
        return this.line("RETI");
      case 0x06:
        return this.line("RET");
      case 0x07:
        return this.line("RETF");
      case 0x4f:
        return this.line("PUSHS", "F");
      case 0x5f:
        return this.line("POPS", "F");
      case 0x74:
        return this.line("MV", "A", "B");
      case 0x75:
        return this.line("MV", "B", "A");
      case 0x97:
        return this.line("SC");
      case 0x9f:
        return this.line("RC");
      case 0xce:
        return this.line("TCL");
      case 0xdd:
        return this.line("EX", "A", "B");
      case 0xde:
        return this.line("HALT");
      case 0xdf:
        return this.line("OFF");
      case 0xe4:
        return this.line("ROR", "A");
      case 0xe6:
        return this.line("ROL", "A");
      case 0xee:
        return this.line("SWAP", "A");
      case 0xef:
        return this.line("WAIT");
      case 0xf4:
        return this.line("SHR", "A");
      case 0xf6:
        return this.line("SHL", "A");
      case 0xfe:
        return this.line("IR");
      case 0xff:
        return this.line("RESET");
      default:
        return undefined;
    }
  }

  /**
   * 操作コード 1 つに 1 つの形が決まっている命令をデコードする。
   * @param op 操作コード。
   * @param at 命令のアドレス。
   * @returns 行。そうした命令でなければ undefined。
   * @throws {InvalidEncoding} 予約の操作コードのとき。
   */
  private decodeSingle(op: number, at: number): Line | undefined {
    switch (op) {
      case 0x20:
      case 0xbf:
        throw new InvalidEncoding("reserved opcode");

      // 分岐
      case 0x02:
        return this.nearBranch("JP", at);
      case 0x04:
        return this.nearBranch("CALL", at);
      case 0x14:
        return this.nearBranch("JPZ", at);
      case 0x15:
        return this.nearBranch("JPNZ", at);
      case 0x16:
        return this.nearBranch("JPC", at);
      case 0x17:
        return this.nearBranch("JPNC", at);
      case 0x03:
        return this.farBranch("JPF");
      case 0x05:
        return this.farBranch("CALLF");
      case 0x10:
        return this.one("JP", () => [this.memory()]);
      case 0x11:
        return this.one("JP", () => [reg(this.byte())]);

      // オペランドが 1 つ
      case 0x6c:
        return this.one("INC", () => [reg(this.byte())]);
      case 0x7c:
        return this.one("DEC", () => [reg(this.byte())]);
      case 0x6d:
        return this.one("INC", () => [this.memory()]);
      case 0x7d:
        return this.one("DEC", () => [this.memory()]);
      case 0xe5:
        return this.one("ROR", () => [this.memory()]);
      case 0xe7:
        return this.one("ROL", () => [this.memory()]);
      case 0xf5:
        return this.one("SHR", () => [this.memory()]);
      case 0xf7:
        return this.one("SHL", () => [this.memory()]);
      case 0xec:
        return this.one("DSLL", () => [this.memory()]);
      case 0xfc:
        return this.one("DSRL", () => [this.memory()]);

      // (n) と値
      case 0x47:
        return this.one("PMDF", () => [this.memory(), this.immediate(1)]);
      case 0xcc:
        return this.one("MV", () => [this.memory(), this.immediate(1)]);
      case 0xcd:
        return this.one("MVW", () => [this.memory(), this.immediate(2)]);
      case 0xdc:
        return this.one("MVP", () => [this.memory(), this.immediate(3)]);

      // (n) とレジスタ
      case 0x57:
        return this.one("PMDF", () => [this.memory(), "A"]);
      case 0x55:
        return this.one("ADCL", () => [this.memory(), "A"]);
      case 0x5d:
        return this.one("SBCL", () => [this.memory(), "A"]);
      case 0xc5:
        return this.one("DADL", () => [this.memory(), "A"]);
      case 0xd5:
        return this.one("DSBL", () => [this.memory(), "A"]);
      case 0x6f:
        return this.one("XOR", () => ["A", this.memory()]);
      case 0x77:
        return this.one("AND", () => ["A", this.memory()]);
      case 0x7f:
        return this.one("OR", () => ["A", this.memory()]);
      case 0xd6:
        return this.compareRegister("CMPW");
      case 0xd7:
        return this.compareRegister("CMPP");

      // (m) と (n)
      case 0x54:
        return this.pairMemory("ADCL");
      case 0x5c:
        return this.pairMemory("SBCL");
      case 0x6e:
        return this.pairMemory("XOR");
      case 0x76:
        return this.pairMemory("AND");
      case 0x7e:
        return this.pairMemory("OR");
      case 0xb7:
        return this.pairMemory("CMP");
      case 0xc4:
        return this.pairMemory("DADL");
      case 0xc6:
        return this.pairMemory("CMPW");
      case 0xc7:
        return this.pairMemory("CMPP");
      case 0xcf:
        return this.pairMemory("MVLD");
      case 0xd4:
        return this.pairMemory("DSBL");

      // レジスタとレジスタ
      case 0xed:
        return this.pairRegisters("EX", true);
      case 0xfd:
        return this.pairRegisters("MV", true);

      // 変位のある MVL
      case 0x56: {
        const { external, internal } = this.indexed(false, true, false);
        return this.line("MVL", internal, external);
      }
      case 0x5e: {
        const { external, internal } = this.indexed(false, true, true);
        return this.line("MVL", external, internal);
      }
      default:
        return undefined;
    }
  }

  /**
   * 操作コードの下位のビットに、レジスタや大きさが入っている命令をデコードする。
   * decodeImplied と decodeSingle の操作コードは、範囲に入っていてもここへは来ない。
   * @param op 操作コード。
   * @param at 命令のアドレス。
   * @returns 行。
   * @throws {InvalidEncoding} どの範囲にも入らないとき。
   */
  private decodeRange(op: number, at: number): Line {
    /** 操作コードが a〜b に入るかどうか。 */
    const between = (a: number, b: number): boolean => op >= a && op <= b;

    // 値の転送。幅は A・IL が 1、BA・I が 2、ほかは 3 バイト
    if (between(0x08, 0x0f)) {
      return this.one("MV", () => {
        if (op < 0x0a) return [reg(op), this.immediate(1)];
        return [reg(op), op < 0x0c ? this.immediate(2) : this.address20()];
      });
    }
    if (op === 0x12 || op === 0x13 || between(0x18, 0x1f)) return this.relativeBranch(op, at);
    if (between(0x28, 0x2f)) return this.line("PUSHU", stackOperand(op));
    if (between(0x38, 0x3f)) return this.line("POPU", stackOperand(op));

    // 計算。44h〜46h と 4Ch〜4Eh はレジスタどうし
    if (between(0x44, 0x46)) return this.pairRegisters("ADD");
    if (between(0x4c, 0x4e)) return this.pairRegisters("SUB");
    if (between(0x40, 0x5b)) return this.accumulatorForms(["ADD", "SUB", "ADC", "SBC"][(op - 0x40) >> 3], op);
    if (between(0x60, 0x7b)) {
      const mnemonic = logicMnemonic(op);
      return (op & 3) === 2
        ? this.one(mnemonic, () => [this.memory20(), this.immediate(1)])
        : this.accumulatorForms(mnemonic, op);
    }

    // レジスタと、内部 RAM、[lmn]、[r]・[(n)] の間の転送（読み出しは 80h から、書き込みは A0h から）
    if (between(0x80, 0x87)) return this.one("MV", () => [reg(op), this.memory()]);
    if (between(0x88, 0x8f)) return this.one("MV", () => [reg(op), this.memory20()]);
    if (between(0x90, 0x9e)) return this.one("MV", () => [reg(op), this.indexed(op >= 0x98, false, false).external]);
    if (between(0xa0, 0xa7)) return this.one("MV", () => [this.memory(), reg(op)]);
    if (between(0xa8, 0xaf)) return this.one("MV", () => [this.memory20(), reg(op)]);
    if (between(0xb0, 0xbe)) return this.one("MV", () => [this.indexed(op >= 0xb8, false, true).external, reg(op)]);

    // 内部 RAM と、内部 RAM、[lmn]、[r]・[(n)] の間。下位 2 ビットが大きさ
    if (between(0xc0, 0xc3)) return this.pairMemory(["EX", "EXW", "EXP", "EXL"][op - 0xc0]);
    if (between(0xc8, 0xcb)) return this.pairMemory(MOVES[op - 0xc8]);
    if (between(0xd0, 0xd3)) return this.one(MOVES[op - 0xd0], () => [this.memory(), this.memory20()]);
    if (between(0xd8, 0xdb)) return this.one(MOVES[op - 0xd8], () => [this.memory20(), this.memory()]);
    if (between(0xe0, 0xfb)) {
      const store = (op & 8) !== 0;
      const { external, internal } = this.indexed(op >= 0xf0, true, store);
      return store ? this.line(MOVES[op & 3], external, internal) : this.line(MOVES[op & 3], internal, external);
    }
    throw new InvalidEncoding("standalone PRE");
  }

  /**
   * 2 バイトの行き先の分岐を読む。
   * @param mnemonic 命令。
   * @param at 命令のアドレス。行き先はこれと同じ 64 KB の中になる。
   * @returns 行。
   */
  private nearBranch(mnemonic: string, at: number): Line {
    const value = this.value(2);
    return this.branch(mnemonic, value, 4, (at & 0xf0000) | value);
  }

  /**
   * 3 バイトの行き先の分岐を読む。
   * @param mnemonic 命令。
   * @returns 行。
   */
  private farBranch(mnemonic: string): Line {
    const value = this.value(3) & 0xfffff;
    return this.branch(mnemonic, value, 5, value);
  }

  /**
   * 相対分岐を読む。操作コードの最下位ビットが向き（1 なら後ろへ戻る）、次の 1 バイトが距離。
   * @param op 操作コード。
   * @param at 命令のアドレス。行き先は、次の命令から数えて 64 KB の中で折り返す。
   * @returns 行。オペランドは符号付きの距離になる。
   */
  private relativeBranch(op: number, at: number): Line {
    const delta = this.byte();
    const negative = (op & 1) !== 0;
    const target = (at & 0xf0000) | ((at + 2 + (negative ? -delta : delta)) & 0xffff);
    const mnemonic = op < 0x18 ? "JR" : ["JRZ", "JRNZ", "JRC", "JRNC"][(op - 0x18) >> 1];
    return { ...this.line(mnemonic, (negative ? "-" : "+") + hex(delta)), target };
  }

  /**
   * 計算の命令に共通の 4 つの形（A,n、(m),n、A,(n)、(n),A）を、操作コードの下位 2 ビットで読み分ける。
   * @param mnemonic 命令。
   * @param op 操作コード。
   * @returns 行。
   */
  private accumulatorForms(mnemonic: string, op: number): Line {
    switch (op & 3) {
      case 0:
        return this.one(mnemonic, () => ["A", this.immediate(1)]);
      case 1:
        return this.one(mnemonic, () => [this.memory(), this.immediate(1)]);
      case 2:
        return this.one(mnemonic, () => ["A", this.memory()]);
      default:
        return this.one(mnemonic, () => [this.memory(), "A"]);
    }
  }

  /**
   * 内部 RAM とレジスタの比較を読む。機械語では、書く順と逆にレジスタが先に来る。
   * @param mnemonic 命令。
   * @returns 行。
   */
  private compareRegister(mnemonic: string): Line {
    const register = reg(this.byte());
    return this.one(mnemonic, () => [this.memory(), register]);
  }

  /**
   * オペランドを読んでから行を作る。行のバイト列は読み終えた所までなので、この順でなければならない。
   * @param mnemonic 命令。
   * @param operands オペランドを読む関数。
   * @returns 行。
   */
  private one(mnemonic: string, operands: () => string[]): Line {
    const list = operands();
    return this.line(mnemonic, ...list);
  }

  /**
   * 行をアセンブルし直すと、元のバイト列に戻るかどうか。
   * 同じ意味の機械語が 2 つある命令では、戻らないことがある。
   * @param line デコードした行。
   * @returns 同じなら true。違うか、アセンブラが受けない形なら false。
   */
  private static matches(line: Line): boolean {
    try {
      const pc = line.address;
      const bytes = new InstructionEncoder(
        text =>
          evaluate(
            text,
            name => {
              throw new AssemblyError(name, "ASM031");
            },
            pc,
          ),
        pc,
        true,
      ).encode(line.mnemonic, [...line.operands]);
      return (
        (pc & 0xffff) + bytes.length <= 0x10000 &&
        bytes.length === line.bytes.length &&
        line.bytes.every((b, i) => b === bytes[i])
      );
    } catch {
      return false;
    }
  }

  /**
   * バイト列をそのまま DB の行にする。
   * @param offset 先頭の位置。
   * @param count バイト数。
   * @param note 注記（DB にした理由）。
   * @returns 行。
   */
  private raw(offset: number, count: number, note: string): Line {
    const bytes = this.data.slice(offset, offset + count);
    return { address: this.origin + offset, bytes, mnemonic: "DB", operands: [...bytes].map(b => hex(b)), note };
  }

  /**
   * 入力の全体を行に分ける。デコードできない所は DB にするので、すべてのバイトがどれかの行に入る。
   * @returns 行（アドレスの順）。
   */
  decode(): Line[] {
    const out: Line[] = [];
    for (let offset = 0; offset < this.data.length;) {
      const line = isPrefix(this.data[offset]) ? this.decodePrefixed(offset) : this.decodeOrRaw(offset);
      out.push(line);
      offset += line.bytes.length;
    }
    return out;
  }

  /**
   * PRE から始まる所を読む。
   * 後ろの命令とまとめるのは、アセンブラがちょうど同じ PRE を選び、オペランドのバイトもすべて同じになるときだけ。
   * @param offset PRE の位置。
   * @returns 後ろの命令とまとめた行か、PRE だけの行。
   */
  private decodePrefixed(offset: number): Line {
    const op = this.data[offset];
    if (offset + 1 < this.data.length && !isPrefix(this.data[offset + 1])) {
      try {
        const combined = this.decodeAt(offset, op);
        if (Decoder.matches(combined)) return combined;
      } catch (error) {
        if (!(error instanceof EndOfInput || error instanceof InvalidEncoding)) throw error;
      }
    }
    const [first, second] = MODES[op];
    return {
      address: this.origin + offset,
      bytes: Uint8Array.of(op),
      mnemonic: "PRE",
      operands: [hex(op)],
      note: `explicit PRE: internal operand 1=${MODE_NAMES[first]}, 2=${MODE_NAMES[second]}`,
    };
  }

  /**
   * PRE のない命令を読む。
   * @param offset 命令の位置。
   * @returns 命令の行。読めないか、アセンブルし直しても元に戻らなければ DB の行。
   */
  private decodeOrRaw(offset: number): Line {
    try {
      const line = this.decodeAt(offset, undefined);
      if (Decoder.matches(line)) return line;
      return this.raw(
        offset,
        line.bytes.length,
        `byte-preserving fallback; decoded: ${line.mnemonic} ${line.operands.join(", ")}`,
      );
    } catch (error) {
      if (error instanceof EndOfInput) {
        return this.raw(offset, this.data.length - offset, "truncated instruction at end of input");
      }
      if (error instanceof InvalidEncoding) {
        return this.raw(offset, Math.max(1, this.cursor - offset), error.message);
      }
      throw error;
    }
  }
}

/**
 * 2 桁の 16 進にする（$ は付けない）。
 * @param b バイト。
 * @returns 「0F」のような文字列。
 */
const two = (b: number): string => b.toString(16).toUpperCase().padStart(2, "0");

/**
 * 5 桁の 16 進にする（$ は付けない）。
 * @param a アドレス。
 * @returns 「BE000」のような文字列。
 */
const five = (a: number): string => a.toString(16).toUpperCase().padStart(5, "0");

/**
 * ラベルを付けるアドレスを集める：分岐の行き先と、ヘッダの実行アドレス（END で指すため）。
 * 行の先頭でないアドレスには付けられない。
 * @param lines すべての行。
 * @param run 実行アドレス。なければ undefined。
 * @returns アドレス → ラベルの名前（L と 5 桁の 16 進）。アドレスの順。
 */
function collectLabels(lines: readonly DecodedLine[], run: number | undefined): Map<number, string> {
  const starts = new Set(lines.map(line => line.address));
  const targets = lines.flatMap(line => (line.target !== undefined && starts.has(line.target) ? [line.target] : []));
  if (run !== undefined && starts.has(run)) targets.push(run);
  const labels = new Map<number, string>();
  for (const target of [...new Set(targets)].sort((a, b) => a - b)) labels.set(target, `L${five(target)}`);
  return labels;
}

/**
 * イメージを逆アセンブルし、アセンブルし直せるソースにする。
 * @param image 入力（readImage の結果）。
 * @param options 出力の設定。
 * @returns 行とソース。
 */
export function disassemble(image: InputImage, options: DisassemblyOptions = {}): Disassembly {
  const { labels: wantLabels = true, addresses = true, bytes = true } = options;
  const lines = new Decoder(image.payload, image.origin).decode();
  const run = runAddress(image);
  const labels = wantLabels ? collectLabels(lines, run) : new Map<number, string>();

  // 入力についてのコメントと ORG
  const out = [
    "; Generated by e500dasm for SHARP PC-E500 series / SC62015",
    image.format === "ce140f"
      ? `; Input: CE-140F SAVE M, 16-byte header removed, ${image.payload.length} payload bytes`
      : `; Input: RAW, ${image.payload.length} bytes`,
  ];
  if (image.format === "ce140f") out.push("; CE-140F header: " + [...image.header].map(two).join(" "));
  if (run !== undefined) {
    out.push(`; Run address: ${five(run)}h (CALL &H${five(run)}); END names it, so the header comes out the same`);
  }
  out.push(`        ORG $${five(image.origin)}`, "");

  for (const line of lines) {
    const label = labels.get(line.address);
    if (label) out.push(label + ":");
    const target = line.target === undefined ? undefined : labels.get(line.target);
    let text = "        " + line.mnemonic.padEnd(7) + (target ?? line.operands.join(","));

    // コメントは 42 桁目からそろえる。はみ出した行では空白を 1 つ空ける。
    const comments: string[] = [];
    if (addresses) comments.push(five(line.address));
    if (bytes) comments.push([...line.bytes].map(two).join(" "));
    if (line.note) comments.push(line.note);
    if (comments.length > 0) text = text.padEnd(42) + (text.length >= 42 ? " " : "") + "; " + comments.join(" | ");
    out.push(text.trimEnd());
  }

  // END に実行アドレスを書いておくと、e500asm -f ce140f が同じヘッダを作る。
  out.push(run === undefined ? "        END" : "        END    " + (labels.get(run) ?? "$" + five(run)), "");

  return {
    image,
    lines,
    source: out.join("\n"),
    instructions: lines.filter(line => line.mnemonic !== "DB" && line.mnemonic !== "PRE").length,
    dataBytes: lines.filter(line => line.mnemonic === "DB").reduce((sum, line) => sum + line.bytes.length, 0),
  };
}
