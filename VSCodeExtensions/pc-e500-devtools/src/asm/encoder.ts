// SC62015 の命令 1 つを機械語にする。
// Assembler/src/E500Assembler.Core/InstructionEncoder.cs の移植。
// 実際に符号化してみることで、e500asm が受けない命令を、診断でも同じように報告できる。
import { L } from "../l10n";
import { AssemblyError } from "./expression";

/** レジスタ。添字が機械語の中のレジスタの番号（0〜7）になる。 */
export const REGISTERS = ["A", "IL", "BA", "I", "X", "Y", "U", "S"] as const;

/** オペランドのない命令と、その 1 バイトの操作コード。 */
// prettier-ignore
export const FIXED_OPCODES: ReadonlyMap<string, number> = new Map([
  ["NOP", 0x00], ["RETI", 0x01], ["RET", 0x06], ["RETF", 0x07],
  ["SC", 0x97], ["RC", 0x9f], ["TCL", 0xce], ["HALT", 0xde], ["OFF", 0xdf],
  ["WAIT", 0xef], ["IR", 0xfe], ["INT", 0xfe], ["RESET", 0xff]
]);

/** エンコーダが知っているすべての命令（知らない命令の検査に使う）。 */
// prettier-ignore
export const MNEMONICS: ReadonlySet<string> = new Set([
  ...FIXED_OPCODES.keys(),
  "PRE",
  "JP", "JPZ", "JPNZ", "JPC", "JPNC", "CALL", "JPF", "CALLF",
  "JR", "JRZ", "JRNZ", "JRC", "JRNC",
  "PUSHU", "POPU", "PUSHS", "POPS",
  "INC", "DEC", "ROR", "ROL", "SHR", "SHL", "DSLL", "DSRL", "SWAP",
  "MV", "MVW", "MVP", "MVL",
  "ADD", "SUB", "ADC", "SBC",
  "CMP", "TEST", "XOR", "AND", "OR",
  "EX", "EXW", "EXP", "EXL", "ADCL", "SBCL", "DADL", "DSBL", "CMPW", "CMPP", "MVLD",
  "PMDF"
]);

/** 種類に分けたオペランド。 */
interface Operand {
  /**
   * 種類。"R"：レジスタ。"B" "F" "IMR"：その名前のもの。"M"：内部 RAM。"V"：値（即値、行き先）。
   * 外部メモリは "EA"：[lmn]、"ER"：[r] [r++] [--r] [r±n]、"EI"：[(n)] [(n)±n]。
   */
  readonly kind: string;
  /** 値かアドレスの式（"M" "EA" "V"）。ほかの種類では書いてある文字列。 */
  readonly text: string;
  /** レジスタの番号（"R" "ER"）。ほかの種類では -1。 */
  readonly reg: number;
  /** "M" のアドレスの指定。0：(n)、1：(BP+n)、2：(PX+n) (PY+n)、3：(BP+PX) (BP+PY)。PRE を決めるのに使う。 */
  readonly mode: number;
  /** "M" では 1：PX、2：PY、0：どちらでもない。"ER" "EI" ではモードバイトの上位 4 ビット。 */
  readonly index: number;
  /** 外部メモリの変位の式（符号から始まる）。変位がなければ undefined。 */
  readonly offset?: string;
  /** "EI" の、アドレスが入っている内部 RAM。 */
  readonly inner?: Operand;
}

/**
 * オペランドを作る。
 * @param kind 種類。
 * @param text 式か、書いてある文字列。
 * @param extra そのほかの項目。省いた項目は、使わないときの値になる。
 * @returns オペランド。
 */
function operand(kind: string, text: string, extra: Partial<Operand> = {}): Operand {
  return { kind, text, reg: -1, mode: 1, index: 0, ...extra };
}

/**
 * 内部 RAM のオペランドかどうか。
 * @param o オペランド。
 * @returns (n)、(BP+n) などなら true。
 */
const isMemory = (o: Operand): boolean => o.kind === "M";

/**
 * 外部メモリのオペランドかどうか。
 * @param o オペランド。
 * @returns [lmn]、[X]、[(n)] などなら true。
 */
const isExternal = (o: Operand): boolean => o.kind.startsWith("E");

/**
 * レジスタ（B、F、IMR を除く）かどうか。
 * @param o オペランド。
 * @returns REGISTERS のどれかなら true。
 */
const isRegister = (o: Operand): boolean => o.kind === "R";

/**
 * A レジスタかどうか。
 * @param o オペランド。
 * @returns A なら true。
 */
const isAccumulator = (o: Operand): boolean => isRegister(o) && o.reg === 0;

/**
 * 値のオペランドかどうか。
 * @param o オペランド。
 * @returns 即値か行き先の式なら true。
 */
const isImmediate = (o: Operand): boolean => o.kind === "V";

/** 行き先が式の分岐の操作コード。 */
const JUMP_OPCODES: Readonly<Record<string, number>> = {
  JP: 0x02,
  JPF: 0x03,
  CALL: 0x04,
  CALLF: 0x05,
  JPZ: 0x14,
  JPNZ: 0x15,
  JPC: 0x16,
  JPNC: 0x17,
};

/** 相対分岐の操作コード。後ろへ戻るときは 1 を足す。 */
const RELATIVE_JUMP_OPCODES: Readonly<Record<string, number>> = {
  JR: 0x12,
  JRZ: 0x18,
  JRNZ: 0x1a,
  JRC: 0x1c,
  JRNC: 0x1e,
};

/** 2 つの内部 RAM か、I バイトのまとまりを扱う命令の操作コード。 */
// prettier-ignore
const BLOCK_OPCODES: Readonly<Record<string, number>> = {
  EX: 0xc0, EXW: 0xc1, EXP: 0xc2, EXL: 0xc3,
  ADCL: 0x54, SBCL: 0x5c, DADL: 0xc4, DSBL: 0xd4,
  CMPW: 0xc6, CMPP: 0xc7, MVLD: 0xcf
};

/**
 * 内部 RAM の 1 つ目（行）と 2 つ目（列）の mode から決まる PRE。0 は PRE が要らない組。
 * 20h は予約なので使わない。
 */
// prettier-ignore
const PREFIXES = [
  [0x32, 0x30, 0x33, 0x31], // 1 つ目が (n)
  [0x22, 0x00, 0x23, 0x21], // (BP+n)
  [0x36, 0x34, 0x37, 0x35], // (PX+n)
  [0x26, 0x24, 0x27, 0x25], // (BP+PX)
];

/** 式の値を返す関数。 */
export type Evaluator = (expression: string) => bigint;

/** 命令 1 つを機械語にする。1 つの命令につき 1 つ作り、encode を 1 度だけ呼ぶ。 */
export class InstructionEncoder {
  /** 内部 RAM のオペランド。機械語に出した順（ソースの順とは限らない）。最後に PRE を決める。 */
  private readonly internalOperands: Operand[] = [];
  /** できた機械語（PRE を除く）。 */
  private readonly bytes: number[] = [];

  /**
   * @param evaluate 式の値を返す関数。
   * @param pc 命令のアドレス。
   * @param strict 値の範囲と分岐の距離を調べるかどうか。アドレスが決まるまでのパスでは false。
   * @param lowLabel 式が、最下位の 64 KB にあるラベルを使っているかどうか。10000h 未満の行き先が、
   *   今の 64 KB の中の位置なのか、00000h〜0FFFFh のアドレスなのかを見分ける。
   */
  constructor(
    private readonly evaluate: Evaluator,
    private readonly pc: number,
    private readonly strict: boolean,
    private readonly lowLabel: (expression: string) => boolean = () => false,
  ) {}

  /**
   * 機械語の後ろにバイトを足す。
   * @param values 足す値。下位 8 ビットだけを使う。
   */
  private emit(...values: number[]): void {
    for (const v of values) this.bytes.push(v & 0xff);
  }

  /**
   * 式を計算し、決まった幅に入ることを確かめる。
   * @param s 式。
   * @param bits 幅（ビット）。
   * @param signed 負の値も許すかどうか。
   * @returns 式の値（負なら負のまま）。
   * @throws {AssemblyError} 厳密なパスで、幅に入らないとき。
   */
  private value(s: string, bits: number, signed = false): bigint {
    const v = this.evaluate(s);
    const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
    if (this.strict && (v < min || v >= 1n << BigInt(bits))) {
      throw new AssemblyError(
        L(`値 ${v} は ${bits} ビットに収まりません。`, `The value ${v} does not fit in ${bits} bits.`),
        "ASM040",
      );
    }
    return v;
  }

  /**
   * 式の値を、下位のバイトから出す。
   * @param s 式。
   * @param bits 幅（ビット）。8 の倍数でなければ、出すバイト数は切り上げ（20 ビットは 3 バイト）。
   * @param signed 負の値も許すかどうか。
   */
  private immediate(s: string, bits: number, signed = false): void {
    let v = this.value(s, bits, signed);
    v &= (1n << BigInt(bits)) - 1n;
    for (let i = 0; i < Math.floor((bits + 7) / 8); i += 1) this.emit(Number((v >> BigInt(8 * i)) & 0xffn));
  }

  /**
   * オペランドを種類に分ける。
   * @param text 書いてあるオペランド。
   * @returns オペランド。どの書き方にも当てはまらなければ値（"V"）とみなす。
   * @throws {AssemblyError} 角括弧の中が読めないとき。
   */
  private parse(text: string): Operand {
    const compact = text.toUpperCase().replace(/\s+/g, "");
    const register = (REGISTERS as readonly string[]).indexOf(compact);
    if (register >= 0) return operand("R", text, { reg: register });
    if (compact === "B" || compact === "F" || compact === "IMR") return operand(compact, text);
    if (compact.startsWith("(") && compact.endsWith(")")) {
      return InstructionEncoder.internal(text.trim().slice(1, -1));
    }
    if (compact.startsWith("[") && compact.endsWith("]")) return this.parseExternal(text, compact);
    // 値の前の # は、付けても付けなくてもよい。
    return operand("V", text.startsWith("#") ? text.slice(1) : text);
  }

  /**
   * 外部メモリのオペランド [...] を読む。
   * @param text 書いてあるオペランド。
   * @param compact 大文字にして空白を除いたもの。
   * @returns 種類が "ER"、"EI"、"EA" のどれかのオペランド。
   * @throws {AssemblyError} 自動増減と変位を両方書いたとき、添字に使えないレジスタのとき、間接アドレスが読めないとき。
   */
  private parseExternal(text: string, compact: string): Operand {
    const inside = text.trim().slice(1, -1).trim();

    // 組：1 = --、2 = レジスタ、3 = ++、4 = 変位の符号、5 = 変位
    const match = /^(--)?([XYUS])(\+\+)?(?:\s*([+-])\s*(.+))?$/i.exec(inside);
    if (match) {
      const [, decrement, name, increment, sign, displacement] = match;
      if ((decrement ? 1 : 0) + (increment ? 1 : 0) + (sign ? 1 : 0) > 1) {
        throw new AssemblyError(
          L(
            "自動増減と変位は同時に指定できません。",
            "Auto-increment/decrement and a displacement cannot be combined.",
          ),
          "ASM020",
        );
      }
      let index = 0; // モードバイトの上位 4 ビット
      if (decrement) {
        index = 0x30;
      } else if (increment) {
        index = 0x20;
      } else if (sign) {
        index = sign === "+" ? 0x80 : 0xc0;
      }
      return operand("ER", inside, {
        reg: (REGISTERS as readonly string[]).indexOf(name.toUpperCase()),
        index,
        offset: displacement === undefined ? undefined : sign + displacement,
      });
    }

    if (inside.startsWith("(")) return InstructionEncoder.parseIndirect(inside);

    // ここまでで読めないレジスタは、アドレスの式（名前）ではなく書き誤りとみなす。
    if (/^\[(?:A|IL|BA|I|B)(?:\]|[+-])/.test(compact)) {
      throw new AssemblyError(
        L(
          "外部メモリの添字レジスタは X, Y, U, S のいずれかです。",
          "An external memory index register must be X, Y, U or S.",
        ),
        "ASM020",
      );
    }
    return operand("EA", inside);
  }

  /**
   * 間接アドレス [(n)]、[(n)±n] を読む。
   * @param inside 角括弧の中の文字列（( で始まる）。
   * @returns 種類が "EI" のオペランド。
   * @throws {AssemblyError} 括弧が閉じていないか、変位が + か - で始まらないとき。
   */
  private static parseIndirect(inside: string): Operand {
    // 先頭の ( に対応する ) を探す。
    let depth = 0;
    let end = -1;
    for (let i = 0; i < inside.length; i += 1) {
      if (inside[i] === "(") depth += 1;
      if (inside[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) {
      throw new AssemblyError(L("間接アドレスの ')' がありません。", "Missing ')' in the indirect address."), "ASM010");
    }

    const inner = InstructionEncoder.internal(inside.slice(1, end));
    const tail = inside.slice(end + 1).trim();
    if (tail.length === 0) return operand("EI", inside, { index: 0, offset: undefined, inner });
    if (tail[0] !== "+" && tail[0] !== "-") {
      throw new AssemblyError(
        L("間接アドレスの変位が不正です。", "Invalid displacement in the indirect address."),
        "ASM020",
      );
    }
    return operand("EI", inside, { index: tail[0] === "+" ? 0x80 : 0xc0, offset: tail, inner });
  }

  /**
   * 内部 RAM のオペランドを読む。
   * @param text 括弧の中の文字列。
   * @returns 種類が "M" のオペランド。
   */
  private static internal(text: string): Operand {
    const compact = text.toUpperCase().replace(/\s+/g, "");
    if (compact === "BP+PX" || compact === "PX+BP") return operand("M", "0", { mode: 3, index: 1 });
    if (compact === "BP+PY" || compact === "PY+BP") return operand("M", "0", { mode: 3, index: 2 });
    const match = /^\s*(BP|PX|PY)\s*(?:([+-])\s*(.+))?$/i.exec(text);
    if (!match) return operand("M", text, { mode: 0 });
    const name = match[1].toUpperCase();
    const displacement = match[3] ? match[2] + match[3] : "0";
    if (name === "BP") return operand("M", displacement, { mode: 1, index: 0 });
    return operand("M", displacement, { mode: 2, index: name === "PX" ? 1 : 2 });
  }

  /**
   * 内部 RAM のオペランドのアドレスを 1 バイト出し、PRE を決めるために覚える。
   * @param o 種類が "M" のオペランド。ポインタからの変位のときだけ負の値を許す。
   */
  private mem(o: Operand): void {
    this.internalOperands.push(o);
    this.immediate(o.text, 8, o.mode === 1 || o.mode === 2);
  }

  /**
   * レジスタの幅を返す。
   * @param r レジスタの番号。
   * @returns A・IL は 8、BA・I は 16、X・Y・U・S は 20（ビット）。
   */
  private static width(r: number): number {
    if (r < 2) return 8;
    return r < 4 ? 16 : 20;
  }

  /**
   * 外部メモリを使う命令を出す。
   * 内部 RAM のバイトは読み出す側が先に並ぶので、書き込みと読み出しで順が変わる。
   * @param opcode 操作コード。
   * @param ext 外部メモリのオペランド（"EA" "ER" "EI"）。
   * @param memory 相手の内部 RAM。相手がレジスタなら undefined。
   * @param store 外部メモリへ書き込むなら true、読み出すなら false。
   * @throws {AssemblyError} 厳密なパスで、変位が 1 バイトに入らないとき。
   */
  private external(opcode: number, ext: Operand, memory?: Operand, store = false): void {
    this.emit(opcode);
    if (ext.kind === "EA") {
      if (memory && !store) this.mem(memory);
      this.immediate(ext.text, 20);
      if (memory && store) this.mem(memory);
      return;
    }
    // 変位は符号から始まる 1 つの式として計算するので、[X-1+2] は X+1。
    // 0 のときは書いた符号を残す（[X+0] と [X-0] は別の機械語）。
    const displacement = ext.offset === undefined ? 0n : this.evaluate(ext.offset);
    let index = ext.index;
    if (displacement !== 0n) index = displacement < 0n ? 0xc0 : 0x80;
    const magnitude = displacement < 0n ? -displacement : displacement;
    if (this.strict && magnitude > 255n) {
      throw new AssemblyError(
        L(`値 ${magnitude} は 8 ビットに収まりません。`, `The value ${magnitude} does not fit in 8 bits.`),
        "ASM040",
      );
    }
    this.emit(index | (ext.kind === "ER" ? ext.reg : 0));
    if (ext.kind === "EI" && store) this.mem(ext.inner!);
    if (memory) this.mem(memory);
    if (ext.kind === "EI" && !store) this.mem(ext.inner!);
    if (ext.offset !== undefined) this.emit(Number(magnitude & 0xffn));
  }

  /**
   * 命令を機械語にする。
   * @param mnemonic 命令（大文字小文字は問わない）。
   * @param args オペランド。
   * @returns 機械語。PRE が要るときは先頭に付く。
   * @throws {AssemblyError} 命令かオペランドの組み合わせが使えないとき、厳密なパスで値が範囲外のとき。
   */
  encode(mnemonic: string, args: readonly string[]): number[] {
    const m = mnemonic.toUpperCase();

    const fixed = FIXED_OPCODES.get(m);
    if (fixed !== undefined) {
      if (args.length !== 0) {
        throw new AssemblyError(L(`${m} にオペランドは指定できません。`, `${m} takes no operands.`), "ASM021");
      }
      return [fixed];
    }

    const operands = args.map(arg => this.parse(arg));
    if (m === "PRE") return this.explicitPrefix(operands);

    let encoded = false;
    if (operands.length === 1) {
      encoded = this.unary(m, operands[0]);
    } else if (operands.length === 2) {
      encoded = this.binary(m, operands[0], operands[1]);
    }
    if (!encoded) {
      throw new AssemblyError(
        L(
          `この命令またはオペランドの組み合わせは使用できません: ${m} ${args.join(", ")}`,
          `This instruction or combination of operands is not available: ${m} ${args.join(", ")}`,
        ),
        "ASM020",
      );
    }
    this.insertPrefix();
    return this.bytes.slice();
  }

  /**
   * ソースに書いた PRE を 1 バイトにする。
   * @param operands PRE のオペランド。
   * @returns PRE のバイト。
   * @throws {AssemblyError} オペランドが 1 つの値でないとき、厳密なパスで PRE にならない値のとき。
   */
  private explicitPrefix(operands: readonly Operand[]): number[] {
    if (operands.length !== 1 || !isImmediate(operands[0])) {
      throw new AssemblyError(L("PRE には 1 バイトの値を指定します。", "PRE takes one byte value."), "ASM021");
    }
    const prefix = Number(this.value(operands[0].text, 8));
    if (this.strict && !((prefix >= 0x21 && prefix <= 0x27) || (prefix >= 0x30 && prefix <= 0x37))) {
      throw new AssemblyError(
        L("PRE は 21h～27h または 30h～37h です（20h は予約）。", "PRE must be 21h-27h or 30h-37h (20h is reserved)."),
        "ASM040",
      );
    }
    return [prefix];
  }

  /**
   * 使った内部 RAM のオペランドから PRE を決め、要るときは機械語の先頭に付ける。
   * @throws {AssemblyError} 1 つ目に PY、2 つ目に PX を使っているとき（その組の PRE はない）。
   */
  private insertPrefix(): void {
    if (this.internalOperands.length === 0) return;
    for (let i = 0; i < this.internalOperands.length; i += 1) {
      const { index } = this.internalOperands[i];
      if (index !== 0 && index !== i + 1) {
        throw new AssemblyError(
          L(
            `${i + 1} 番目の内部 RAM オペランドは ${i === 0 ? "PX" : "PY"} を使用します。`,
            `Internal RAM operand ${i + 1} uses ${i === 0 ? "PX" : "PY"}.`,
          ),
          "ASM020",
        );
      }
    }
    // 内部 RAM が 1 つだけの命令では、2 つ目を (BP+n) とみなす。
    const first = this.internalOperands[0].mode;
    const second = this.internalOperands.length > 1 ? this.internalOperands[1].mode : 1;
    const prefix = PREFIXES[first][second];
    if (prefix !== 0) this.bytes.unshift(prefix);
  }

  // ---- オペランドが 1 つの命令 ----

  /**
   * オペランドが 1 つの命令を機械語にする。
   * @param m 命令（大文字）。
   * @param x オペランド。
   * @returns 使える形なら true。false のときは何も出していない。
   */
  private unary(m: string, x: Operand): boolean {
    switch (m) {
      case "JP":
      case "JPZ":
      case "JPNZ":
      case "JPC":
      case "JPNC":
      case "CALL":
      case "JPF":
      case "CALLF":
        return this.absoluteBranch(m, x);
      case "JR":
      case "JRZ":
      case "JRNZ":
      case "JRC":
      case "JRNC":
        return this.relativeBranch(m, x);
      case "PUSHU":
      case "POPU":
        return this.userStack(m, x);
      case "PUSHS":
      case "POPS":
        return this.systemStack(m, x);
      case "INC":
      case "DEC":
        return this.incrementDecrement(m, x);
      case "ROR":
      case "ROL":
      case "SHR":
      case "SHL":
        return this.shift(m, x);
      case "DSLL":
      case "DSRL":
        if (!isMemory(x)) return false;
        this.emit(m === "DSLL" ? 0xec : 0xfc);
        this.mem(x);
        return true;
      case "SWAP":
        if (!isAccumulator(x)) return false;
        this.emit(0xee);
        return true;
      default:
        return false;
    }
  }

  /**
   * JP、CALL の仲間を機械語にする。JP だけは、内部 RAM かレジスタに入っているアドレスへも飛べる。
   * @param m 命令。
   * @param x 行き先。
   * @returns 使える形なら true。
   * @throws {AssemblyError} 厳密なパスで、2 バイトの分岐が 64 KB のセグメントをまたぐとき。
   */
  private absoluteBranch(m: string, x: Operand): boolean {
    if (m === "JP" && isMemory(x)) {
      this.emit(0x10);
      this.mem(x);
      return true;
    }
    if (m === "JP" && isRegister(x) && x.reg >= 4) {
      this.emit(0x11, x.reg);
      return true;
    }
    if (!isImmediate(x)) return false;

    this.emit(JUMP_OPCODES[m]);
    if (m.endsWith("F")) {
      this.immediate(x.text, 20);
      return true;
    }
    // 機械語に入るのは下位 16 ビットだけ。10000h 未満の数は今のセグメントの中の位置とみなすが、
    // 最下位の 64 KB のラベルなら、その場所へは届かないのでエラーにする。
    const target = Number(this.value(x.text, 20));
    if (this.strict && target >> 16 !== this.pc >> 16 && (target > 0xffff || this.lowLabel(x.text))) {
      throw new AssemblyError(
        L(
          "近距離分岐が 64 KiB セグメントをまたいでいます。JPF/CALLF を使用してください。",
          "A near branch crosses a 64 KiB segment. Use JPF/CALLF.",
        ),
        "ASM041",
      );
    }
    this.emit(target, target >> 8);
    return true;
  }

  /**
   * JR の仲間を機械語にする。向きは操作コードの最下位ビット、距離は 1 バイトに入る。
   * @param m 命令。
   * @param x 行き先か、+ か - で始まる距離。
   * @returns 使える形なら true。
   * @throws {AssemblyError} 厳密なパスで、届かないか、64 KB のセグメントをまたぐとき。
   */
  private relativeBranch(m: string, x: Operand): boolean {
    if (!isImmediate(x)) return false;
    const expression = x.text.trim();
    let delta: number;
    if (expression.startsWith("+") || expression.startsWith("-")) {
      delta = Number(this.evaluate(expression));
    } else {
      let target = Number(this.value(expression, 20));
      // 10000h 未満の数は、今のセグメントの中の位置とみなす。
      if (target <= 0xffff && !this.lowLabel(expression)) target += this.pc & 0xf0000;
      if (this.strict && target >> 16 !== this.pc >> 16) {
        throw new AssemblyError(
          L("相対分岐が 64 KiB セグメントをまたいでいます。", "A relative branch crosses a 64 KiB segment."),
          "ASM041",
        );
      }
      // 距離は次の命令（この命令は 2 バイト）から数え、セグメントの中の 16 ビットで折り返す。
      delta = (target - (((this.pc + 2) & 0xffff) | (this.pc & 0xf0000))) & 0xffff;
      if (delta > 32767) delta -= 65536;
    }
    if (this.strict && Math.abs(delta) > 255) {
      throw new AssemblyError(
        L(
          `相対分岐の変位 ${delta} が範囲外です（-255～255）。`,
          `The relative branch displacement ${delta} is out of range (-255 to 255).`,
        ),
        "ASM041",
      );
    }
    this.emit(RELATIVE_JUMP_OPCODES[m] + (delta < 0 ? 1 : 0), Math.abs(delta));
    return true;
  }

  /**
   * PUSHU、POPU を機械語にする。
   * @param m 命令。
   * @param x U と S のほかのレジスタか、F、IMR。
   * @returns 使える形なら true。
   */
  private userStack(m: string, x: Operand): boolean {
    let code = -1; // 操作コードの下位 3 ビット
    if (x.kind === "F") {
      code = 6;
    } else if (x.kind === "IMR") {
      code = 7;
    } else if (isRegister(x) && x.reg < 6) {
      code = x.reg;
    }
    if (code < 0) return false;
    this.emit((m === "PUSHU" ? 0x28 : 0x38) + code);
    return true;
  }

  /**
   * PUSHS、POPS を機械語にする。専用の操作コードがあるのは F だけ。
   * ほかは MV [--S],x と MV x,[S++] として出す（ESR-L Instruction Manual の 67 ページ）。
   * @param m 命令。
   * @param x U と S のほかのレジスタか、F、IMR。
   * @returns 使える形なら true。
   */
  private systemStack(m: string, x: Operand): boolean {
    const push = m === "PUSHS";
    const mode = push ? 0x37 : 0x27; // モードバイト：[--S] か [S++]
    if (x.kind === "F") {
      this.emit(push ? 0x4f : 0x5f);
    } else if (x.kind === "IMR") {
      // IMR は内部 RAM の FBh にあるので、内部 RAM との MV になる。
      this.emit(push ? 0xe8 : 0xe0, mode);
      this.mem(operand("M", "0FBh", { mode: 0 }));
    } else if (isRegister(x) && x.reg < 6) {
      this.emit((push ? 0xb0 : 0x90) + x.reg, mode);
    } else {
      return false;
    }
    return true;
  }

  /**
   * INC、DEC を機械語にする。
   * @param m 命令。
   * @param x レジスタか内部 RAM。
   * @returns 使える形なら true。
   */
  private incrementDecrement(m: string, x: Operand): boolean {
    const op = m === "INC" ? 0x6c : 0x7c;
    if (isRegister(x)) {
      this.emit(op, x.reg);
    } else if (isMemory(x)) {
      this.emit(op + 1);
      this.mem(x);
    } else {
      return false;
    }
    return true;
  }

  /**
   * ROR、ROL、SHR、SHL を機械語にする。
   * @param m 命令。
   * @param x A か内部 RAM。
   * @returns 使える形なら true。
   */
  private shift(m: string, x: Operand): boolean {
    const op = { ROR: 0xe4, ROL: 0xe6, SHR: 0xf4 }[m] ?? 0xf6;
    if (isAccumulator(x)) {
      this.emit(op);
    } else if (isMemory(x)) {
      this.emit(op + 1);
      this.mem(x);
    } else {
      return false;
    }
    return true;
  }

  // ---- オペランドが 2 つの命令 ----

  /**
   * オペランドが 2 つの命令を機械語にする。
   * @param m 命令（大文字）。
   * @param d 1 つ目のオペランド（結果が入る側）。
   * @param s 2 つ目のオペランド。
   * @returns 使える形なら true。false のときは何も出していない。
   */
  private binary(m: string, d: Operand, s: Operand): boolean {
    switch (m) {
      case "MV":
        return this.moveRegister(d, s) || this.moveMemory(0, d, s);
      case "MVW":
        return this.moveMemory(1, d, s);
      case "MVP":
        return this.moveMemory(2, d, s);
      case "MVL":
        return this.moveMemory(3, d, s);
      case "ADD":
      case "SUB":
      case "ADC":
      case "SBC":
        return this.arithmetic(m, d, s);
      case "CMP":
      case "TEST":
      case "XOR":
      case "AND":
      case "OR":
        return this.compareOrLogic(m, d, s);
      case "EX":
      case "EXW":
      case "EXP":
      case "EXL":
      case "ADCL":
      case "SBCL":
      case "DADL":
      case "DSBL":
      case "CMPW":
      case "CMPP":
      case "MVLD":
        return this.memoryPair(m, d, s);
      case "PMDF":
        return this.modifyPointer(d, s);
      default:
        return false;
    }
  }

  /**
   * レジスタを使う MV を機械語にする。A と IL の間の MV は CPU にない。
   * @param d 転送先。
   * @param s 転送元。
   * @returns 使える形なら true。
   */
  private moveRegister(d: Operand, s: Operand): boolean {
    if (isAccumulator(d) && s.kind === "B") {
      this.emit(0x74);
      return true;
    }
    if (d.kind === "B" && isAccumulator(s)) {
      this.emit(0x75);
      return true;
    }
    if (isRegister(d) && isRegister(s) && d.reg >= 2 && s.reg >= 2) {
      this.emit(0xfd, (d.reg << 4) | s.reg);
      return true;
    }
    if (isRegister(d) && isImmediate(s)) {
      this.emit(0x08 + d.reg);
      this.immediate(s.text, InstructionEncoder.width(d.reg), true);
      return true;
    }
    if (isRegister(d) && isMemory(s)) {
      this.emit(0x80 + d.reg);
      this.mem(s);
      return true;
    }
    if (isMemory(d) && isRegister(s)) {
      this.emit(0xa0 + s.reg);
      this.mem(d);
      return true;
    }
    if (isRegister(d) && isExternal(s)) return this.moveExternal(d, s, false);
    if (isRegister(s) && isExternal(d)) return this.moveExternal(s, d, true);
    return false;
  }

  /**
   * レジスタと外部メモリの間の MV を機械語にする。
   * @param register レジスタ。S は直接のアドレス [lmn] とだけ転送できる。
   * @param ext 外部メモリ。
   * @param store 外部メモリへ書き込むなら true。
   * @returns 使える形なら true。
   */
  private moveExternal(register: Operand, ext: Operand, store: boolean): boolean {
    if (register.reg === 7 && ext.kind !== "EA") return false;
    let op = 0x98; // [(n)]
    if (ext.kind === "EA") {
      op = 0x88;
    } else if (ext.kind === "ER") {
      op = 0x90;
    }
    if (store) op += 0x20;
    this.external(op + register.reg, ext, undefined, store);
    return true;
  }

  /**
   * 内部 RAM を使う MV、MVW、MVP、MVL を機械語にする。
   * @param size 大きさ（操作コードの下位 2 ビット）。0〜2 は 1〜3 バイト、3 は I バイト。
   * @param d 転送先。
   * @param s 転送元。
   * @returns 使える形なら true。
   */
  private moveMemory(size: number, d: Operand, s: Operand): boolean {
    if (isMemory(d) && isMemory(s)) {
      this.emit(0xc8 + size);
      this.mem(d);
      this.mem(s);
      return true;
    }
    if (isMemory(d) && isImmediate(s) && size < 3) {
      this.emit(size === 2 ? 0xdc : 0xcc + size);
      this.mem(d);
      this.immediate(s.text, (size + 1) * 8, true);
      return true;
    }
    if (isMemory(d) && isExternal(s)) {
      this.transfer(size, d, s, false);
      return true;
    }
    if (isMemory(s) && isExternal(d)) {
      this.transfer(size, s, d, true);
      return true;
    }
    return false;
  }

  /**
   * 内部 RAM と外部メモリの間の転送を出す。
   * @param size 大きさ（moveMemory と同じ）。
   * @param memory 内部 RAM。
   * @param ext 外部メモリ。
   * @param store 外部メモリへ書き込むなら true。
   */
  private transfer(size: number, memory: Operand, ext: Operand, store: boolean): void {
    let source = ext;
    let op = 0xf0 + size; // [(n)]
    if (ext.kind === "EA") {
      op = 0xd0 + size;
    } else if (ext.kind === "ER") {
      op = 0xe0 + size;
      if (size === 3) {
        // MVL には [r] の形がないので、[r+0] として出す。変位のある MVL は操作コードが別にある。
        if (ext.index === 0) source = { ...ext, index: 0x80, offset: "0" };
        if (source.offset !== undefined) op = 0x56;
      }
    }
    if (store) op += 8;
    this.external(op, source, memory, store);
  }

  /**
   * ADD、SUB、ADC、SBC を機械語にする。
   * @param m 命令。
   * @param d 1 つ目のオペランド。
   * @param s 2 つ目のオペランド。
   * @returns 使える形なら true。
   */
  private arithmetic(m: string, d: Operand, s: Operand): boolean {
    const op = { ADD: 0x40, SUB: 0x48, ADC: 0x50 }[m] ?? 0x58;
    if (isAccumulator(d) && isImmediate(s)) {
      this.emit(op);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (isMemory(d) && isImmediate(s)) {
      this.emit(op + 1);
      this.mem(d);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (isAccumulator(d) && isMemory(s)) {
      this.emit(op + 2);
      this.mem(s);
      return true;
    }
    if (isMemory(d) && isAccumulator(s)) {
      this.emit(op + 3);
      this.mem(d);
      return true;
    }
    // レジスタどうしは ADD と SUB だけ。足される側の幅が、足す側以上でなければならない。
    const width = InstructionEncoder.width(d.reg);
    if ((m === "ADD" || m === "SUB") && isRegister(d) && isRegister(s) && width >= InstructionEncoder.width(s.reg)) {
      let form = 5; // 20 ビット
      if (width === 8) {
        form = 6;
      } else if (width === 16) {
        form = 4;
      }
      this.emit(op + form, (d.reg << 4) | s.reg);
      return true;
    }
    return false;
  }

  /**
   * CMP、TEST、XOR、AND、OR を機械語にする。
   * @param m 命令。
   * @param d 1 つ目のオペランド。
   * @param s 2 つ目のオペランド。
   * @returns 使える形なら true。
   */
  private compareOrLogic(m: string, d: Operand, s: Operand): boolean {
    const op = { CMP: 0x60, TEST: 0x64, XOR: 0x68, AND: 0x70 }[m] ?? 0x78;
    if (isAccumulator(d) && isImmediate(s)) {
      this.emit(op);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (isMemory(d) && isImmediate(s)) {
      this.emit(op + 1);
      this.mem(d);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (d.kind === "EA" && isImmediate(s)) {
      this.emit(op + 2);
      this.immediate(d.text, 20);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (isMemory(d) && isAccumulator(s)) {
      this.emit(op + 3);
      this.mem(d);
      return true;
    }
    if (isMemory(d) && isMemory(s) && m !== "TEST") {
      this.emit(m === "CMP" ? 0xb7 : op + 6);
      this.mem(d);
      this.mem(s);
      return true;
    }
    if (isAccumulator(d) && isMemory(s) && (m === "XOR" || m === "AND" || m === "OR")) {
      this.emit(op + 7);
      this.mem(s);
      return true;
    }
    return false;
  }

  /**
   * 交換、まとめての加減算、2〜3 バイトの比較、MVLD を機械語にする（BLOCK_OPCODES の命令）。
   * @param m 命令。
   * @param d 1 つ目のオペランド。
   * @param s 2 つ目のオペランド。
   * @returns 使える形なら true。
   */
  private memoryPair(m: string, d: Operand, s: Operand): boolean {
    const op = BLOCK_OPCODES[m];
    if (isMemory(d) && isMemory(s)) {
      this.emit(op);
      this.mem(d);
      this.mem(s);
      return true;
    }
    if (m === "EX" && ((isAccumulator(d) && s.kind === "B") || (d.kind === "B" && isAccumulator(s)))) {
      this.emit(0xdd);
      return true;
    }
    if (m === "EX" && isRegister(d) && isRegister(s) && d.reg >= 2 && s.reg >= 2) {
      this.emit(0xed, (d.reg << 4) | s.reg);
      return true;
    }
    if (["ADCL", "SBCL", "DADL", "DSBL"].includes(m) && isMemory(d) && isAccumulator(s)) {
      this.emit(op + 1);
      this.mem(d);
      return true;
    }
    if ((m === "CMPW" || m === "CMPP") && isMemory(d) && isRegister(s)) {
      // CMPW は 2 バイトのレジスタ（BA、I）、CMPP は 3 バイトのレジスタ（X、Y、U、S）と比べる。
      const fits = m === "CMPW" ? s.reg === 2 || s.reg === 3 : s.reg >= 4;
      if (!fits) return false;
      this.emit(op + 0x10, s.reg);
      this.mem(d);
      return true;
    }
    return false;
  }

  /**
   * PMDF を機械語にする。
   * @param d 内部 RAM。
   * @param s 1 バイトの値か A。
   * @returns 使える形なら true。
   */
  private modifyPointer(d: Operand, s: Operand): boolean {
    if (!isMemory(d)) return false;
    if (isImmediate(s)) {
      this.emit(0x47);
      this.mem(d);
      this.immediate(s.text, 8, true);
      return true;
    }
    if (isAccumulator(s)) {
      this.emit(0x57);
      this.mem(d);
      return true;
    }
    return false;
  }
}
