// キャラクタのファイル（.spr）。inc/sprite.inc が描く形。
// 先頭の 4 バイトは、幅、高さ/8、コマ数、フラグ（1 = マスクあり）。そのあとにコマが並ぶ。
// 1 コマは、縦 8 ドットの段ごとに、左から 1 桁 1 バイト（ビット 0 が上）。マスクがあるときは 1 桁が 2 バイトで、
// マスク（描くところが 1）、絵の順。

/** ヘッダーの長さ（バイト）。 */
export const SPR_HEADER = 4;
/** 幅の上限（ドット）。 */
export const MAX_WIDTH = 64;
/** 縦 8 ドットの段の数の上限（高さ 32 ドット）。 */
export const MAX_ROWS = 4;
/** コマ数の上限。 */
export const MAX_FRAMES = 255;

/** ドットの値: 透明（下の絵が残る）。 */
export const CLEAR = 0;
/** ドットの値: 点灯にする。 */
export const ON = 1;
/** ドットの値: 消灯にする（下の絵を隠す）。マスクのあるキャラクタだけで使える。 */
export const OFF = 2;

/** キャラクタの絵。 */
export interface Sprite {
  /** 幅（1〜64 ドット）。 */
  readonly width: number;
  /** 高さ（8、16、24、32 ドットのどれか）。 */
  readonly height: number;
  /** マスクがあるか。なければ、点灯していないドットはすべて透明になる。 */
  readonly mask: boolean;
  /** コマごとの絵。1 ドット 1 バイト（CLEAR、ON、OFF）で、上の行から順。 */
  readonly frames: readonly Uint8Array[];
}

/**
 * すべて透明のキャラクタ（マスクあり）を作る。
 * @param width 幅（ドット）。
 * @param height 高さ（ドット）。
 * @param frames コマ数。
 * @returns 空のキャラクタ。
 */
export function emptySprite(width = 8, height = 8, frames = 1): Sprite {
  return { width, height, mask: true, frames: Array.from({ length: frames }, () => new Uint8Array(width * height)) };
}

/**
 * .spr のファイルを読む。
 * @param bytes ファイルの中身。空のファイルは、8×8 の空のキャラクタとして読む。
 * @returns キャラクタ。ヘッダーの値か、ファイルの大きさが合わなければ undefined。
 */
export function decodeSpr(bytes: Uint8Array): Sprite | undefined {
  if (bytes.length === 0) return emptySprite();
  if (bytes.length < SPR_HEADER) return undefined;
  const [width, rows, count, flags] = bytes;
  if (width < 1 || width > MAX_WIDTH || rows < 1 || rows > MAX_ROWS || count < 1 || flags > 1) return undefined;

  const mask = flags === 1;
  const step = mask ? 2 : 1; // 1 桁のバイト数
  const size = width * rows * step; // 1 コマのバイト数
  if (bytes.length !== SPR_HEADER + size * count) return undefined;
  const height = rows * 8;
  const frames = Array.from({ length: count }, (_, index) => {
    const dots = new Uint8Array(width * height);
    for (let row = 0; row < rows; row++) {
      for (let x = 0; x < width; x++) {
        const at = SPR_HEADER + index * size + (row * width + x) * step;
        // 絵は 1 桁の最後のバイト。マスクがなければ、点灯のドットだけを描く。
        const bits = bytes[at + step - 1];
        const covered = mask ? bytes[at] : bits;
        for (let bit = 0; bit < 8; bit++) {
          let dot = CLEAR;
          if ((bits >> bit) & 1) {
            dot = ON;
          } else if ((covered >> bit) & 1) {
            dot = OFF;
          }
          dots[(row * 8 + bit) * width + x] = dot;
        }
      }
    }
    return dots;
  });
  return { width, height, mask, frames };
}

/**
 * キャラクタを .spr のファイルにする。マスクがなければ、消灯のドットは透明と同じになる。
 * @param sprite キャラクタ。
 * @returns ファイルの中身。
 */
export function encodeSpr(sprite: Sprite): Uint8Array {
  const { width, height, mask, frames } = sprite;
  const rows = height / 8;
  const step = mask ? 2 : 1; // 1 桁のバイト数
  const bytes = new Uint8Array(SPR_HEADER + width * rows * step * frames.length);
  bytes.set([width, rows, frames.length, mask ? 1 : 0]);
  frames.forEach((dots, index) => {
    for (let row = 0; row < rows; row++) {
      for (let x = 0; x < width; x++) {
        let bits = 0; // 絵
        let covered = 0; // マスク
        for (let bit = 0; bit < 8; bit++) {
          const dot = dots[(row * 8 + bit) * width + x];
          if (dot !== CLEAR) covered |= 1 << bit;
          if (dot === ON) bits |= 1 << bit;
        }
        const at = SPR_HEADER + (index * width * rows + row * width + x) * step;
        if (mask) bytes[at] = covered;
        bytes[at + step - 1] = bits;
      }
    }
  });
  return bytes;
}

/**
 * ファイルに保存したときの絵を返す。マスクがなければ、消灯のドットを透明に変える。
 * @param sprite キャラクタ。
 * @returns 変えたキャラクタ。マスクがあれば、渡したものをそのまま返す。
 */
export function withoutOff(sprite: Sprite): Sprite {
  return sprite.mask ? sprite : { ...sprite, frames: sprite.frames.map(f => f.map(d => (d === OFF ? CLEAR : d))) };
}

/**
 * エディタのページから来た値が、キャラクタとして正しいか。
 * @param sprite 調べる値。
 * @returns 幅、高さ、コマ数が範囲の中で、どのコマの大きさも合っていれば true。
 */
export function isSprite(sprite: Sprite): boolean {
  return (
    Number.isInteger(sprite.width) &&
    sprite.width >= 1 &&
    sprite.width <= MAX_WIDTH &&
    [8, 16, 24, 32].includes(sprite.height) &&
    sprite.frames.length >= 1 &&
    sprite.frames.length <= MAX_FRAMES &&
    sprite.frames.every(f => f.length === sprite.width * sprite.height)
  );
}

/**
 * 同じキャラクタか。
 * @param a 比べるキャラクタ。
 * @param b 比べるキャラクタ。
 * @returns 大きさ、マスク、コマ数、絵がすべて同じなら true。
 */
export function sameSprite(a: Sprite, b: Sprite): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.mask === b.mask &&
    a.frames.length === b.frames.length &&
    a.frames.every((f, n) => f.every((d, i) => d === b.frames[n][i]))
  );
}
