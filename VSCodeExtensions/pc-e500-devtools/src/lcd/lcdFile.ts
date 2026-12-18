// 240×32 ドットの LCD の絵のファイル。
// - .lcd（1024 バイト）: 2 つのコントローラの表示 RAM をそのまま並べたもの。コントローラ 0 の 512 バイト、
//   コントローラ 1 の 512 バイトの順。それぞれ 8 ページ × 64 桁で、1 バイトが縦 8 ドット（ビット 0 が上）。
// - .pixels（7680 バイト）: 1 ドット 1 バイト。上の行から順に、0 が消灯。

/** 画面の幅（ドット）。 */
export const WIDTH = 240;
/** 画面の高さ（ドット）。 */
export const HEIGHT = 32;
/** .lcd のファイルの大きさ（バイト）。 */
export const LCD_BYTES = 1024;

/** 絵のファイルの形式。 */
export type LcdFormat = "lcd" | "pixels";

/** 1 つのドットの、表示 RAM での場所。 */
export interface DotPlace {
  /** 0 は 2008h、1 は 2004h のコントローラ。 */
  readonly controller: 0 | 1;
  /** ページ（0〜7）。1 ページが縦 8 ドット。 */
  readonly page: number;
  /** 桁（0〜63）。 */
  readonly column: number;
  /** バイトの中のビット（0 が上）。 */
  readonly bit: number;
  /** .lcd のファイルの先頭から数えたバイト。 */
  readonly offset: number;
}

/**
 * 画面のドットが、表示 RAM のどこにあるかを返す。表示開始ラインは 0 とする（.lcd のファイルの並び）。
 * @param x 左から数えた位置（0〜239）。
 * @param y 上から数えた位置（0〜31）。
 * @returns 表示 RAM での場所。
 */
export function dotPlace(x: number, y: number): DotPlace {
  // 画面は x = 64、120、176 で 4 つに分かれ、外側の 2 つがコントローラ 1、内側の 2 つがコントローラ 0。
  const controller = x < 64 || x >= 176 ? 1 : 0;
  let column: number;
  if (x < 64) {
    column = x;
  } else if (x < 120) {
    column = x - 64;
  } else if (x < 176) {
    column = 175 - x;
  } else {
    column = 239 - x;
  }
  // 画面の右半分は、コントローラの下の 32 行に、桁を逆向きにして配線されている。
  const row = y + (x >= 120 ? 32 : 0);
  const page = row >> 3;
  return { controller, page, column, bit: row & 7, offset: controller * 512 + page * 64 + column };
}

/**
 * 絵のファイルを読む。形式は大きさで見分ける。
 * @param bytes ファイルの中身。
 * @returns 形式と、1 ドット 1 バイト（0 か 1）の絵。どちらの大きさでもなければ undefined。
 */
export function decodeLcd(bytes: Uint8Array): { format: LcdFormat; dots: Uint8Array } | undefined {
  const dots = new Uint8Array(WIDTH * HEIGHT);
  if (bytes.length === LCD_BYTES) {
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const place = dotPlace(x, y);
        dots[y * WIDTH + x] = (bytes[place.offset] >> place.bit) & 1;
      }
    }
    return { format: "lcd", dots };
  }
  if (bytes.length === dots.length) return { format: "pixels", dots: dots.map((_, i) => (bytes[i] ? 1 : 0)) };
  return undefined;
}

/**
 * 絵を .lcd のファイルにする。
 * @param dots 1 ドット 1 バイトの絵（0 が消灯）。
 * @param base 元のファイルの中身。画面のドットにないビット（シンボル、隠れた桁）の値をここから取る。
 *   省略するか、大きさが違えば 0 にする。
 * @returns ファイルの中身。
 */
export function encodeLcd(dots: Uint8Array, base?: Uint8Array): Uint8Array {
  const bytes = base?.length === LCD_BYTES ? Uint8Array.from(base) : new Uint8Array(LCD_BYTES);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const place = dotPlace(x, y);
      if (dots[y * WIDTH + x]) {
        bytes[place.offset] |= 1 << place.bit;
      } else {
        bytes[place.offset] &= ~(1 << place.bit);
      }
    }
  }
  return bytes;
}

/**
 * 絵を .pixels のファイルにする。
 * @param dots 1 ドット 1 バイトの絵（0 が消灯）。
 * @param base 元のファイルの中身。点灯のままのドットは元の値を残し、新しく点いたドットには、元のファイルで
 *   最初に見つかった点灯の値（なければ 1）を使う。
 * @returns ファイルの中身。
 */
export function encodePixels(dots: Uint8Array, base?: Uint8Array): Uint8Array {
  const old = base?.length === dots.length ? base : undefined;
  const onValue = old?.find(b => b !== 0) ?? 1;
  return Uint8Array.from(dots, (d, i) => (d ? old?.[i] || onValue : 0));
}

/**
 * 絵を、指定した形式のファイルにする。
 * @param format ファイルの形式。
 * @param dots 1 ドット 1 バイトの絵（0 が消灯）。
 * @param base 元のファイルの中身（encodeLcd、encodePixels を参照）。
 * @returns ファイルの中身。
 */
export function encode(format: LcdFormat, dots: Uint8Array, base?: Uint8Array): Uint8Array {
  return format === "lcd" ? encodeLcd(dots, base) : encodePixels(dots, base);
}

/**
 * 同じ絵か。
 * @param a 比べる絵。
 * @param b 比べる絵。
 * @returns 大きさも中身も同じなら true。
 */
export function sameDots(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * 「名前.lcd」と「名前.pixels」の、もう片方を返す。拡張子はいつも小文字にする。
 * @param path ファイルのパス。
 * @returns もう片方のパスと形式。どちらの拡張子でもなければ undefined。
 */
export function partnerPath(path: string): { path: string; format: LcdFormat } | undefined {
  const match = /^(.*)\.(lcd|pixels)$/i.exec(path);
  if (!match) return undefined;
  return match[2].toLowerCase() === "lcd"
    ? { path: match[1] + ".pixels", format: "pixels" }
    : { path: match[1] + ".lcd", format: "lcd" };
}

/**
 * ファイルの名前から形式を決める。
 * @param path ファイルのパス。
 * @returns .pixels なら pixels、ほかはすべて lcd。
 */
export function formatOf(path: string): LcdFormat {
  return /\.pixels$/i.test(path) ? "pixels" : "lcd";
}
