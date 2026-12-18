// RAM のスロットの中の区画を、動いている本体から読む。エミュレータのデバッグ画面と同じ分け方
// （Emulator/src/shared/RamLayout.cs）で、構造の説明は docs/analysis/03_MEMORY.md §3.2〜§3.4 にある。
// スロットのヘッダ、名前の付いたメモリブロックの並び、空き領域を調べ、内蔵 RAM ではさらに、BFCDEh のポインタの表から
// 作業域、スタック、機械語エリアを求める。BFC00h からはシステムが使う。

import { L } from "../l10n";

/** 区画の種類。メモリマップの色分けに使う。 */
export type RegionKind =
  "header" | "variables" | "program" | "block" | "ramdisk" | "free" | "stack" | "work" | "machinecode" | "system";

/** 区画 1 つ。 */
export interface Region {
  /** 先頭のアドレス。 */
  readonly start: number;
  /** 終わりの次のアドレス。 */
  readonly end: number;
  /** 種類。 */
  readonly kind: RegionKind;
  /** 表示する名前（今の言語）。 */
  readonly name: string;
}

/** メモリを読む関数。 */
type Read = (address: number, length: number) => Promise<Uint8Array>;

/**
 * 3 バイトの数を読む。
 * @param bytes 読むバイト列。
 * @param offset 数の先頭の位置。下位のバイトが先にある。
 * @returns 24 ビットの数。
 */
const le3 = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);

/** 作業域のポインタの表の先頭。 */
const TABLE_AT = 0xbfcde;

/** 表にあるポインタの数（1 つ 3 バイト）。 */
const TABLE_COUNT = 21;

/** システムの領域の先頭。 */
const SYSTEM_AT = 0xbfc00;

/** スロットのヘッダの大きさ（バイト）。最初のメモリブロックは、この後ろから始まる。 */
const SLOT_HEADER_SIZE = 0x18;

/** メモリブロックのヘッダの大きさ（バイト）。 */
const BLOCK_HEADER_SIZE = 0x22;

/** メモリブロックのヘッダのうち、ここで読む分（長さの欄まで）。 */
const BLOCK_HEADER_READ = 0x1c;

/**
 * メモリブロックの種類と、表示する名前を決める。
 * @param name ヘッダに書かれた名前。
 * @returns 種類と名前。BASIC と ROM が使う名前のほかは、書かれた名前のまま出す。
 */
function blockKind(name: string): [RegionKind, string] {
  switch (name) {
    case "DATA":
      return ["variables", L("変数", "Variables")];
    case "TEXT":
      return ["program", L("プログラム", "Program")];
    case "RAMFILE":
      return ["ramdisk", L("RAM ディスク", "RAM disk")];
    case "FUNCKEY":
      return ["block", L("PF キー", "PF keys")];
    default:
      return ["block", name];
  }
}

/**
 * スロットの先頭から、メモリブロックの並びをたどる。
 * @param read メモリを読む関数。
 * @param bottom スロットの先頭のアドレス。
 * @param limit ブロックがあってよい範囲の、終わりの次のアドレス。
 * @param regions 見つけた区画を足す配列。
 * @returns 最後のブロックの次のアドレス。
 */
async function chain(read: Read, bottom: number, limit: number, regions: Region[]): Promise<number> {
  regions.push({
    start: bottom,
    end: bottom + SLOT_HEADER_SIZE,
    kind: "header",
    name: L("スロットの見出し", "Slot header"),
  });
  let at = bottom + SLOT_HEADER_SIZE;
  // 壊れた並びをたどり続けないように、64 個までにする。
  for (let count = 0; count < 64 && at < limit - BLOCK_HEADER_SIZE; count++) {
    const header = await read(at, BLOCK_HEADER_READ);
    // ブロックの先頭は FBh。ほかの値（ふつうは FFh）なら並びの終わり。
    if (header[0] !== 0xfb) break;
    // +11h は次のブロックまでの長さ（空き領域を含む）、+16h は使っている長さ（ヘッダを含む）。
    const size = le3(header, 0x11);
    const used = le3(header, 0x16);
    if (size < used || used < BLOCK_HEADER_READ || at + size > limit) break;

    const [kind, name] = blockKind(String.fromCharCode(...header.subarray(1, 9)).trimEnd());
    regions.push({ start: at, end: at + used, kind, name });
    if (size > used) regions.push({ start: at + used, end: at + size, kind: "free", name: L("空き", "Free") });
    at += size;
  }
  return at;
}

/**
 * 作業域のポインタの番号から、その区画の種類と名前を決める。
 * @param index ポインタの番号（0 から）。区画は、このポインタから次のポインタまで。
 * @returns 種類と名前。
 */
function workKind(index: number): [RegionKind, string] {
  switch (index) {
    case 0:
      return ["stack", L("U スタック", "U stack")];
    case 1:
      return ["stack", L("S スタック", "S stack")];
    case 16:
      return ["work", L("BASIC 作業域", "BASIC work")];
    case 19:
      return ["work", L("IOCS 作業域", "IOCS work")];
    default:
      return ["work", L("作業域", "Work area")];
  }
}

/**
 * 内蔵 RAM の区画を調べる。
 * @param read メモリを読む関数。
 * @param internalKB 内蔵 RAM の容量（KB）。
 * @returns アドレスの順の区画。ポインタの表がおかしければ（RAM の準備ができていないなど）、ブロックの後ろを「不明」にする。
 */
export async function internalLayout(read: Read, internalKB: number): Promise<Region[]> {
  const bottom = 0xc0000 - internalKB * 1024;
  const regions: Region[] = [];
  const chainEnd = await chain(read, bottom, SYSTEM_AT, regions);

  const table = await read(TABLE_AT, TABLE_COUNT * 3);
  const pointers = Array.from({ length: TABLE_COUNT }, (_, i) => le3(table, i * 3));
  // 正しい表なら、ブロックの終わりからシステムの領域までのあいだに、小さい順に並んでいる。
  const ordered =
    pointers[0] >= chainEnd &&
    pointers[TABLE_COUNT - 1] <= SYSTEM_AT &&
    pointers.every((pointer, i) => i === 0 || pointers[i - 1] <= pointer);
  if (!ordered) {
    regions.push({ start: chainEnd, end: SYSTEM_AT, kind: "header", name: L("不明", "Unknown") });
  } else {
    if (pointers[0] > chainEnd) {
      regions.push({
        start: chainEnd,
        end: pointers[0],
        kind: "header",
        name: L("ブロックの終わり", "End of blocks"),
      });
    }
    for (let i = 0; i < TABLE_COUNT - 1; i++) {
      // 予約のポインタは次と同じ値なので、区画にならない。
      if (pointers[i + 1] <= pointers[i]) continue;
      const [kind, name] = workKind(i);
      regions.push({ start: pointers[i], end: pointers[i + 1], kind, name });
    }
    // 最後のポインタは機械語エリアの先頭。確保していなければ、システムの領域の先頭と同じ。
    regions.push({
      start: pointers[TABLE_COUNT - 1],
      end: SYSTEM_AT,
      kind: "machinecode",
      name: L("機械語エリア", "Machine code"),
    });
  }
  regions.push({ start: SYSTEM_AT, end: 0xc0000, kind: "system", name: L("システム", "System") });
  return regions.filter(r => r.end > r.start);
}

/**
 * RAM カードの区画を調べる。
 * @param read メモリを読む関数。
 * @param cardKB RAM カードの容量（KB）。
 * @returns アドレスの順の区画。カードの準備ができていなければ、全体を「未初期化」の 1 つにする。
 */
export async function cardLayout(read: Read, cardKB: number): Promise<Region[]> {
  const bottom = 0x40000;

  const top = bottom + cardKB * 1024;
  // 使えるようにしたスロットは、10h 12h で始まる。
  const head = await read(bottom, 2);
  if (head[0] !== 0x10 || head[1] !== 0x12) {
    return [{ start: bottom, end: top, kind: "free", name: L("未初期化", "Not set up") }];
  }
  const regions: Region[] = [];
  const end = await chain(read, bottom, top, regions);
  if (end < top) regions.push({ start: end, end: top, kind: "free", name: L("使っていない", "Unused") });
  return regions;
}
