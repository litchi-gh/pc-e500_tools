// LOAD M が読むファイル（16 バイトのヘッダーと機械語。SAVE M や e500asm -f ce140f が書くものと同じ）と、
// それを PC-E500 で使うために打つ行を作る。
import * as fs from "node:fs";
import * as path from "node:path";
import { hex5, Program } from "../emu/program";

/**
 * ヘッダーの長さ（バイト）。並びは、印 5、長さ 3、先頭アドレス 3、実行アドレス 3、終わりの印 2。
 * 実行アドレスは、SAVE M "X:…",先頭,終わり,実行 で書いたもの。なければ FF FF FF。
 */
export const HEADER = 16;
/** ヘッダーの先頭の印。 */
const HEAD = [0xff, 0x00, 0x06, 0x01, 0x10];
/** ヘッダーの終わりの印。 */
const TAIL = [0x00, 0x0f];

/**
 * 数を 3 バイトに分ける（下位から）。
 * @param value 分ける数。下位 24 ビットだけを使う。
 * @returns 3 つのバイト。
 */
const le24 = (value: number): number[] => [value & 255, (value >> 8) & 255, (value >> 16) & 255];

/**
 * LOAD M で読めるファイルの中身を作る。
 * @param origin 先頭のアドレス。
 * @param binary 機械語。
 * @param run 実行アドレス（END で指定したもの）。省略すると「なし」と書く。
 * @returns ヘッダーと機械語。
 * @throws {RangeError} 0〜FFFFFh に収まらないとき。
 */
export function loadMFile(origin: number, binary: Uint8Array, run?: number): Uint8Array {
  if (origin < 0 || origin + binary.length > 0x100000) throw new RangeError(`${hex5(origin)} + ${binary.length}`);
  return Uint8Array.from([
    ...HEAD,
    ...le24(binary.length),
    ...le24(origin),
    ...le24(run ?? 0xffffff),
    ...TAIL,
    ...binary,
  ]);
}

/**
 * LOAD M のファイルの、先頭アドレスを読む。
 * @param file ファイルの中身。
 * @returns 先頭アドレス。LOAD M のファイルでなければ undefined。
 */
export function loadMOrigin(file: Uint8Array): number | undefined {
  return file.length >= HEADER && HEAD.every((b, i) => file[i] === b) && TAIL.every((b, i) => file[14 + i] === b)
    ? file[8] | (file[9] << 8) | (file[10] << 16)
    : undefined;
}

/** Windows がデバイスのために取ってある名前。X: ドライブのフォルダにも、この名前のファイルは置けない。 */
const RESERVED = /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)$/i;

/**
 * ソースの名前と、X: ドライブに置く BIN の名前（8.3 形式）の両方に、そのまま使える名前か。
 * @param name 拡張子を除いた名前。
 * @returns 英字で始まる 8 文字までの英数字と _ で、デバイスの名前でなければ true。
 */
export function isProgramName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]{0,7}$/.test(name) && !RESERVED.test(name);
}

/**
 * ソースから作る BIN の名前を決める。大文字にし、X: ドライブで使えない文字を除いて 8 文字までにする。
 * @param source ソースのファイル。
 * @returns 名前.BIN。使える文字が残らないか、デバイスの名前になるときは PROGRAM.BIN。
 */
export function binName(source: string): string {
  const name = path
    .basename(source, path.extname(source))
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "")
    .slice(0, 8);
  return (!name || RESERVED.test(name) ? "PROGRAM" : name) + ".BIN";
}

/**
 * 同じフォルダの、出力が同じ名前になるほかのソースを返す。日本語の名前や、先頭の 8 文字が同じ名前で起こる。
 * @param source ソースのファイル。
 * @param nameOf ソースの名前から、出力の名前を決める関数。
 * @returns 拡張子の同じほかのソースの名前（フォルダなし）。フォルダを読めなければ空。
 */
export function sharesName(source: string, nameOf: (file: string) => string): string[] {
  const kind = path.extname(source).toLowerCase();
  const own = path.basename(source);
  const name = nameOf(source);
  try {
    return fs
      .readdirSync(path.dirname(path.resolve(source)))
      .filter(
        file =>
          file.toLowerCase() !== own.toLowerCase() &&
          path.extname(file).toLowerCase() === kind &&
          nameOf(file) === name &&
          file.toUpperCase() !== name,
      );
  } catch {
    return [];
  }
}

/**
 * PC-E500 で打つ行を返す。
 * 確保の行は、BFE03h に機械語エリアのポインタのアドレス（BFD1Ah）、続けて大きさ（3 バイト）を書いて FFFD8h を呼ぶ。
 * この呼び出しは BASIC に戻らず、メインメニューへ行く。
 * @param program アセンブルしたプログラム。
 * @param file X: ドライブでの BIN の名前。
 * @param internalKB 内蔵 RAM の大きさ（KB）。
 * @returns reserve は機械語エリアの確保（そこに収まらないプログラムでは undefined）、load は読み込み、call は実行。
 */
export function basicLines(
  program: Program,
  file: string,
  internalKB = 32,
): { reserve?: string; load: string; call: string } {
  const size = program.areaSize(internalKB);
  return {
    reserve:
      size === undefined
        ? undefined
        : `POKE &HBFE03,&H1A,&HFD,&H0B,${le24(size)
            .map(b => "&H" + b.toString(16).toUpperCase().padStart(2, "0"))
            .join(",")}:CALL &HFFFD8`,
    load: `LOAD M "X:${file}"`,
    call: `CALL &H${hex5(program.entry())}`,
  };
}
