// 機械語のデバッガーが読み書きする値。VS Code のデバッグの画面、パネルの一覧とウォッチ、
// デバッグ画面のどこでも、同じ書き方で値を指せるようにする。
//   A IL BA I X Y U S P F と、フラグの C Z
//   [式]、[式]:2、[式]:3     メモリ（下位のバイトが先）
//   (式)、(式):2、(式):3     内部 RAM。アセンブラの書き方と同じで、(BP) (PX+1) (BP+PX) はポインタの指す先
//   BP、PX、PY              ポインタそのもの
// 式は、数、レジスタ、プログラムのシンボルからなる。
import { evaluate } from "../asm/expression";
import { L } from "../l10n";
import { EmulatorClient, Registers } from "./client";
import { parseNumber, Program } from "./program";

/** レジスタの名前とビット数。 */
// prettier-ignore
export const REGISTER_BITS: Readonly<Record<string, number>> = { A: 8, IL: 8, BA: 16, I: 16, X: 20, Y: 20, U: 20, S: 20, P: 20, F: 8 };

/** 内部 RAM のポインタの名前と、その内部 RAM でのアドレス。 */
export const POINTERS: Readonly<Record<string, number>> = { BP: 0xec, PX: 0xed, PY: 0xee };

/** アドレスの幅（20 ビット）。 */
const ADDRESS_MASK = 0xfffff;

/** 内部 RAM の大きさ（バイト）。 */
const INTERNAL_RAM_SIZE = 256;

/** F レジスタの C フラグのビット。 */
const FLAG_C = 1;

/** F レジスタの Z フラグのビット。 */
const FLAG_Z = 2;

/** 読み書きする相手。レジスタ（フラグを含む）か、メモリ（memory）、内部 RAM（imem）の 1〜3 バイト。 */
export type Target =
  | { readonly kind: "register"; readonly name: string }
  | { readonly kind: "memory" | "imem"; readonly address: number; readonly size: number };

/**
 * 16 進の表示を作る。8 ビットは 2 桁、16 ビットは 4 桁、20 ビットは 5 桁にそろえる。
 * @param value 0 以上の値。
 * @param bits 値のビット数。桁数を決める。
 * @returns 「0FFh」ではなく「FFh」の形。
 */
export function hexValue(value: number, bits: number): string {
  return (
    value
      .toString(16)
      .toUpperCase()
      .padStart(Math.ceil(bits / 4), "0") + "h"
  );
}

/**
 * 16 進と 10 進を並べた表示を作る。
 * @param value 0 以上の値。
 * @param bits 値のビット数。16 進の桁数を決める。
 * @returns 「1234h（4660）」。英語の表示では「1234h (4660)」。
 */
export function hexAndDecimal(value: number, bits: number): string {
  return L(`${hexValue(value, bits)}（${value}）`, `${hexValue(value, bits)} (${value})`);
}

/**
 * レジスタの値を名前で取り出す。
 * @param registers レジスタの値。
 * @param name REGISTER_BITS にある名前（大文字）。
 * @returns その値。
 */
const registerValue = (registers: Registers, name: string): number =>
  (registers as unknown as Record<string, number>)[name];

/**
 * 数、レジスタ、プログラムのシンボルからなる式を計算する。
 * @param text 式。アセンブラの式のほかに、BASIC の &H7B の形も読む。
 * @param registers レジスタの値。なければ、レジスタの名前はシンボルとして探す。
 * @param program シンボルを探すプログラム。なければシンボルは使えない。
 * @param pointer BP、PX、PY を値に読み替える関数。undefined を返した名前はシンボルとして探す。
 * @returns 計算した値。負になることもある。
 * @throws 式の間違いか、知らない名前があるとき。
 */
export function evaluateExpression(
  text: string,
  registers: Registers | undefined,
  program: Program | undefined,
  pointer: (name: string) => number | undefined = () => undefined,
): bigint {
  // 数だけなら、アセンブラの式にない書き方（123、&H7B、7Bh）もここで読める。
  const plain = parseNumber(text);
  if (plain !== undefined) return BigInt(plain);

  return evaluate(
    // BASIC の &H7B は、アセンブラの $7B。
    text.trim().replace(/&H(?=[0-9A-F])/gi, "$"),
    name => {
      const key = name.toUpperCase();
      if (registers && key in REGISTER_BITS) return BigInt(registerValue(registers, key));
      const pointed = pointer(key);
      if (pointed !== undefined) return BigInt(pointed);
      const symbol = program?.symbols.get(key);
      if (symbol === undefined) {
        throw new Error(
          L(
            `${name} は変数でもレジスタでもシンボルでもありません。`,
            `${name} is not a variable, a register or a symbol.`,
          ),
        );
      }
      return symbol;
    },
    registers?.P ?? 0,
  );
}

/**
 * 全体が 1 組の括弧に入っている文字列から、中身と、後ろの大きさの指定を取り出す。
 * @param text 調べる文字列。「[式]」「(式):2」など。
 * @param open 開く括弧。
 * @param close 閉じる括弧。
 * @returns 括弧の中身と大きさ（1〜3 バイト。指定がなければ 1）。「(1)+(2)」のように、
 *   全体を囲んでいないときは undefined。
 */
function enclosed(text: string, open: string, close: string): { inner: string; size: number } | undefined {
  const match = /^(.*?)\s*(?::\s*([123]))?$/s.exec(text.trim())!;
  const body = match[1];
  if (!body.startsWith(open) || !body.endsWith(close) || body.length < 3) return undefined;

  // 最後の文字より前で括弧が閉じきるなら、外側の括弧は全体を囲んでいない。
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === open) {
      depth++;
    } else if (body[i] === close && --depth === 0 && i < body.length - 1) {
      return undefined;
    }
  }
  return depth === 0 ? { inner: body.slice(1, -1), size: Number(match[2] ?? 1) } : undefined;
}

/**
 * 名前、[..]、(..) が指す相手を調べる。
 * @param text 入力された文字列。
 * @param registers 今のレジスタの値。括弧の中の式に使う。
 * @param program シンボルを探すプログラム。
 * @param imem 内部 RAM の中身（256 バイト）。なければ、BP、PX、PY の値を 0 とする。
 * @returns 読み書きできる相手。値を計算するだけの式なら undefined。
 * @throws 括弧の中の式の間違いか、内部 RAM の範囲（00h〜FFh）を外れたとき。
 */
export function targetOf(
  text: string,
  registers: Registers,
  program: Program | undefined,
  imem?: Uint8Array,
): Target | undefined {
  const key = text.trim().toUpperCase();
  if (key in REGISTER_BITS) return { kind: "register", name: key };

  // C、Z、BP、PX、PY はアセンブラの予約語ではないので、プログラムに同じ名前のシンボルがあればそちらを優先する。
  if (!program?.symbols.has(key)) {
    if (key === "C" || key === "Z") return { kind: "register", name: key };
    if (key in POINTERS) return { kind: "imem", address: POINTERS[key], size: 1 };
  }

  const memory = enclosed(text, "[", "]");
  if (memory) {
    return {
      kind: "memory",
      address: Number(evaluateExpression(memory.inner, registers, program)) & ADDRESS_MASK,
      size: memory.size,
    };
  }

  const internal = enclosed(text, "(", ")");
  if (internal) {
    let pointed = false;
    const value = Number(
      evaluateExpression(internal.inner, registers, program, name => {
        if (!(name in POINTERS) || program?.symbols.has(name)) return undefined;
        pointed = true;
        return imem === undefined ? 0 : imem[POINTERS[name]];
      }),
    );
    // ポインタを使った式は、CPU の足し算と同じように 256 バイトの中で回る。
    const address = pointed ? value & 0xff : value;
    if (address < 0 || address + internal.size > INTERNAL_RAM_SIZE) {
      throw new Error(L("内部 RAM は 00h〜FFh です。", "Internal RAM is 00h-FFh."));
    }
    return { kind: "imem", address, size: internal.size };
  }
  return undefined;
}

/**
 * 相手の大きさをビット数で返す。
 * @param target 読み書きする相手。
 * @returns ビット数。フラグの C と Z は 1。
 */
export function bitsOf(target: Target): number {
  return target.kind !== "register" ? target.size * 8 : (REGISTER_BITS[target.name] ?? 1);
}

/**
 * 相手の今の値を読む。
 * @param client 接続している本体。
 * @param target 読む相手。
 * @param registers 今のレジスタの値。レジスタとフラグはここから取り、本体には問い合わせない。
 * @returns 0 以上の値。メモリと内部 RAM は下位のバイトを先として数にする。
 */
export async function readTarget(client: EmulatorClient, target: Target, registers: Registers): Promise<number> {
  if (target.kind === "register") {
    if (target.name === "C") return registers.F & FLAG_C;
    if (target.name === "Z") return (registers.F >> 1) & 1;
    return registerValue(registers, target.name);
  }
  const bytes =
    target.kind === "memory"
      ? await client.read(target.address, target.size)
      : (await client.internalMemory()).subarray(target.address, target.address + target.size);
  return [...bytes].reduce((value, byte, i) => value + byte * 2 ** (8 * i), 0);
}

/**
 * 一覧の値に上書きで入力された文字列を数にする。
 * @param text 数、「FFh」、一覧の表示のままの「40h（64）」、または式。
 * @param registers 式に使うレジスタの値。
 * @param program 式に使うシンボルのあるプログラム。
 * @returns 入力された値。負や、相手の大きさに入らない値のこともある。
 * @throws 空のときと、式の間違いのとき。
 */
function typedValue(text: string, registers: Registers, program: Program | undefined): number {
  // 「40h（64）」のように表示のまま残っていたら、先頭の数だけを使う。
  const shown = /^\s*([0-9A-F]+h|\d+)\s*[（(]-?\d+[）)].*$/i.exec(text);
  const typed = (shown ? shown[1] : text).trim();
  if (typed === "") throw new Error(L("値がありません。", "There is no value."));

  const plain = parseNumber(typed);
  if (plain !== undefined) return plain;

  // parseNumber は数字で始まる 16 進しか読まない。「FFh」は、同じ名前のシンボルがなければ 16 進とする。
  const hex = /^([0-9A-F]+)h$/i.exec(typed);
  if (hex && !program?.symbols.has(typed.toUpperCase())) return parseInt(hex[1], 16);
  return Number(evaluateExpression(typed, registers, program));
}

/**
 * 値を決まったビット数に収める。
 * @param value 収める値。
 * @param bits ビット数。
 * @returns 0 以上の値。負の値は 2 の補数にする。
 * @throws 整数でないか、そのビット数に入らないとき。
 */
function fit(value: number, bits: number): number {
  const limit = 2 ** bits;
  if (!Number.isInteger(value) || value >= limit || value < -limit / 2) {
    throw new Error(
      L(
        `${bits} ビットに入りません（0〜${hexValue(limit - 1, bits)}）: ${value}`,
        `Does not fit in ${bits} bits (0 to ${hexValue(limit - 1, bits)}): ${value}`,
      ),
    );
  }
  return value < 0 ? value + limit : value;
}

/**
 * 本体が止まっていることを確かめる。
 * @param client 接続している本体。
 * @throws 動いているとき。
 */
function mustBeStopped(client: EmulatorClient): void {
  if (client.running) {
    throw new Error(L("止めているときだけ書き換えられます。", "Values can be changed only while it is stopped."));
  }
}

/**
 * 入力された文字列を相手に書く。大きさの指定のない [式] には、ラベルと同じように
 * バイトの並び（03 04 FF や "ABC"）も書ける。
 * @param client 接続している本体。
 * @param target 書く相手。
 * @param typed 入力された文字列。
 * @param program 式に使うシンボルのあるプログラム。
 * @returns 書いた後に読み直した値。バイトの並びを書いたときは先頭の 1 バイト。
 * @throws 本体が動いているとき、入力の間違い、書けない場所のとき。
 */
export async function writeTyped(
  client: EmulatorClient,
  target: Target,
  typed: string,
  program: Program | undefined,
): Promise<number> {
  if (
    target.kind === "memory" &&
    target.size === 1 &&
    (/^\s*"/.test(typed) || /^\s*[0-9A-F]{2}(\s+[0-9A-F]{2})+\s*$/i.test(typed))
  ) {
    mustBeStopped(client);
    await client.write(target.address, parseBytes(typed));
    return readTarget(client, target, await client.registers());
  }
  return writeTarget(client, target, typed, program);
}

/**
 * レジスタ、フラグ、メモリ、内部 RAM に値を 1 つ書く。
 * @param client 接続している本体。
 * @param target 書く相手。
 * @param typed 入力された値。typedValue の読める形。
 * @param program 式に使うシンボルのあるプログラム。
 * @returns 書いた後に読み直した値。
 * @throws 本体が動いているとき、入力の間違い、値が入らないとき、書けない場所のとき。
 */
export async function writeTarget(
  client: EmulatorClient,
  target: Target,
  typed: string,
  program: Program | undefined,
): Promise<number> {
  mustBeStopped(client);
  const registers = await client.registers();
  const bits = bitsOf(target);
  const value = typedValue(typed, registers, program);

  if (target.kind === "register") {
    if (target.name === "C" || target.name === "Z") {
      // フラグは F レジスタの 1 ビットだけを変えて書き戻す。
      const flag = target.name === "C" ? FLAG_C : FLAG_Z;
      if (value !== 0 && value !== 1) throw new Error(L("フラグは 0 か 1 です。", "A flag is 0 or 1."));
      await client.setRegister("F", value ? registers.F | flag : registers.F & ~flag);
    } else {
      await client.setRegister(target.name, fit(value, bits));
    }
  } else {
    // 下位のバイトから順に並べる。
    let rest = fit(value, bits);
    const bytes = new Uint8Array(target.size);
    for (let i = 0; i < target.size; i++) {
      bytes[i] = rest & 0xff;
      rest = Math.floor(rest / 256);
    }
    if (target.kind === "memory") {
      await client.write(target.address, bytes);
    } else {
      await client.writeInternalMemory(target.address, bytes);
    }
  }
  return readTarget(client, target, await client.registers());
}

/**
 * ラベルの値に上書きで入力された文字列をバイトの並びにする。
 * @param typed 16 進の「03 04 FF」か、引用符で囲んだ「"ABC"」。一覧の表示の「BEC00h: 」が先頭に残っていてもよい。
 * @returns 1 バイト以上の並び。
 * @throws 空のとき、16 進でないとき、文字が半角の英数字と記号でないとき。
 */
export function parseBytes(typed: string): Uint8Array {
  const body = typed.trim().replace(/^[0-9A-F]{5}h:\s*/i, "");

  const quoted = /^"(.*)"$/s.exec(body);
  if (quoted) {
    const codes = [...quoted[1]].map(c => c.charCodeAt(0));
    if (codes.length === 0 || codes.some(c => c < 0x20 || c > 0x7e)) {
      throw new Error(L("文字列は半角の英数字と記号だけです。", "Text must be printable ASCII."));
    }
    return Uint8Array.from(codes);
  }

  const parts = body
    .split(/[\s,]+/)
    .filter(p => p !== "")
    .map(p => /^(?:\$|&H?|0x)?([0-9A-F]{1,2})h?$/i.exec(p));
  if (parts.length === 0 || parts.some(p => !p)) {
    throw new Error(
      L(
        'バイトは 03 04 FF のように 16 進で、文字は "ABC" のように書きます。',
        'Write bytes in hexadecimal, 03 04 FF, or text as "ABC".',
      ),
    );
  }
  return Uint8Array.from(parts.map(p => parseInt(p![1], 16)));
}

/**
 * プログラムのラベルの場所にバイトの並びを書く。
 * @param client 接続している本体。
 * @param program ラベルのあるプログラム。
 * @param name ラベルの名前。大文字と小文字は区別しない。
 * @param typed 入力された文字列。parseBytes の読める形。
 * @throws 本体が動いているとき、ラベルがないとき、入力の間違い、書けない場所のとき。
 */
export async function writeLabel(client: EmulatorClient, program: Program, name: string, typed: string): Promise<void> {
  mustBeStopped(client);
  const label = program.labels.find(([labelName]) => labelName === name.toUpperCase());
  if (!label) throw new Error(L(`ラベル ${name} はありません。`, `There is no label ${name}.`));
  await client.write(label[1], parseBytes(typed));
}
