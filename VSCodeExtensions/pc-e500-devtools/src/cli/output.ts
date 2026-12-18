// e500 asm がバイトのほかに書くもの: Intel HEX、リスト、シンボル。どれも e500asm（C#）と同じ形にする。
import * as path from "node:path";
import { AsmResult } from "../asm/assembler";

/**
 * 数を大文字の 16 進で書く。
 * @param value 0 以上の数。
 * @param width 桁数。足りなければ先頭を 0 で埋める。
 * @returns 記号の付かない 16 進。
 */
const hex = (value: number, width: number): string => value.toString(16).toUpperCase().padStart(width, "0");

/**
 * 機械語を Intel HEX の文字にする。
 * 1 レコードは 16 バイトまで。アドレスの上位 16 ビットが変わるところに、拡張リニアアドレス（種類 04）のレコードを入れる。
 * @param origin 先頭のアドレス。
 * @param binary 機械語。
 * @returns Intel HEX。行末は LF で、終わり（種類 01）のレコードまで含む。
 */
export function intelHex(origin: number, binary: Uint8Array): string {
  const records: string[] = [];
  /**
   * 1 レコードを作る。「: 長さ アドレス 種類 データ チェックサム」の形。
   * @param address アドレスの下位 16 ビット。
   * @param type 種類（0 = データ、1 = 終わり、4 = 上位 16 ビットのアドレス）。
   * @param data データのバイト。
   * @returns レコードの 1 行（改行なし）。
   */
  const record = (address: number, type: number, data: readonly number[]): string => {
    const bytes = [data.length, (address >> 8) & 255, address & 255, type, ...data];
    // チェックサムは、全部を足すと下位 8 ビットが 0 になる数。
    return ":" + bytes.map(b => hex(b, 2)).join("") + hex(-bytes.reduce((n, b) => n + b, 0) & 255, 2);
  };

  // いまのアドレスの上位 16 ビット。-1 なので、最初のデータの前に必ず種類 04 のレコードが入る。
  let bank = -1;
  for (let offset = 0; offset < binary.length;) {
    const address = origin + offset;
    if (address >> 16 !== bank) {
      bank = address >> 16;
      records.push(record(0, 4, [bank >> 8, bank & 255]));
    }
    // 1 レコードは 64 KB の境をまたがない。
    const size = Math.min(16, binary.length - offset, 0x10000 - (address & 0xffff));
    records.push(record(address & 0xffff, 0, [...binary.subarray(offset, offset + size)]));
    offset += size;
  }
  records.push(record(0, 1, []));
  return records.join("\n") + "\n";
}

/**
 * リスト（アドレス、機械語、ソースの行）を作る。
 * @param result アセンブルの結果。
 * @param text ファイルの名前を受け取り、その中身を返す関数。同じファイルは 1 度だけ呼ぶ。
 * @returns リスト。行末は LF。機械語は 1 行に 8 バイトまでで、続きの行にはソースを書かない。
 */
export function listingText(result: AsmResult, text: (file: string) => string): string {
  const files = new Map<string, string[]>();
  /**
   * ソースの 1 行を返す。
   * @param file ファイルの名前。
   * @param line 0 から数えた行。
   * @returns 行の文字。ファイルの終わりを過ぎていれば undefined。
   */
  const lineOf = (file: string, line: number): string | undefined => {
    if (!files.has(file)) files.set(file, text(file).replace(/\r\n?/g, "\n").split("\n"));
    const sourceLines = files.get(file)!;
    // 最後の改行の後の空文字は、行に数えない。
    return line === sourceLines.length - 1 && sourceLines[line] === "" ? undefined : sourceLines[line];
  };
  const lines = ["Address  Machine code              Source"];
  for (const listed of result.listing) {
    const line = lineOf(listed.file, listed.line);
    if (line === undefined) continue;
    const source = `${path.basename(listed.file)}(${listed.line + 1}): ${line}`;
    if (listed.data.length === 0) lines.push(`${hex(listed.address, 5)}                            ${source}`);
    for (let i = 0; i < listed.data.length; i += 8) {
      lines.push(
        `${hex(listed.address + i, 5)}    ${[...listed.data.subarray(i, i + 8)]
          .map(b => hex(b, 2))
          .join(" ")
          .padEnd(23)}   ${i === 0 ? source : ""}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * シンボルを「名前 EQU $値」の行にする。このまま INCLUDE できる。
 * @param result アセンブルの結果。
 * @returns 名前（大文字）の順に並べた行。名前はソースに最初に書かれたとおり。行末は LF。
 */
export function symbolText(result: AsmResult): string {
  // 負の値は、e500asm と同じく 64 ビットの 2 の補数で書く。
  return (
    [...result.symbols]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(
        ([key, value]) =>
          `${result.names.get(key) ?? key} EQU $${BigInt.asUintN(64, value).toString(16).toUpperCase()}`,
      )
      .join("\n") + "\n"
  );
}
