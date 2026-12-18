// スプライトのファイル（src/lcd/sprFile.ts）を確かめる。読み書きと、付属の sprite.inc が描く並び。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLEAR,
  decodeSpr,
  emptySprite,
  encodeSpr,
  isSprite,
  OFF,
  ON,
  sameSprite,
  Sprite,
  withoutOff,
} from "../lcd/sprFile";

/**
 * 規則のない模様のスプライトを作る。
 * @param width 幅（ドット）。
 * @param height 高さ（ドット。8 の倍数）。
 * @param count コマ数。
 * @param mask マスクを持つか。持たないときは、消すドットを透明にする。
 * @returns スプライト。
 */
const sprite = (width: number, height: number, count: number, mask = true): Sprite => ({
  width,
  height,
  mask,
  frames: Array.from({ length: count }, (_, n) =>
    Uint8Array.from({ length: width * height }, (_, i) => {
      const dot = (i * 7 + n * 5 + (i >> 4)) % 3;
      return !mask && dot === OFF ? CLEAR : dot;
    }),
  ),
});

// 書いて読むと同じになること、バイトの並び、読めないもの
describe("sprite files", () => {
  it("reads what it writes", () => {
    for (const [width, height, count, mask] of [
      [8, 8, 1, true],
      [9, 16, 3, true],
      [64, 32, 2, true],
      [1, 8, 1, false],
      [12, 24, 4, false],
    ] as const) {
      const original = sprite(width, height, count, mask);
      const bytes = encodeSpr(original);
      // ヘッダー 4 バイトと、縦 8 ドットずつのデータ（マスクがあれば 2 倍）
      assert.equal(bytes.length, 4 + width * (height / 8) * (mask ? 2 : 1) * count);
      assert.ok(sameSprite(decodeSpr(bytes)!, original), `${width}x${height}`);
      assert.ok(isSprite(original));
    }
  });

  it("has the layout sprite.inc draws", () => {
    const dots = new Uint8Array(16 * 2);
    // 2×16 ドット: 左の列のいちばん上を点け、右の列の y = 9 を消す
    const source: Sprite = { width: 2, height: 16, mask: true, frames: [dots] };
    dots[0] = ON;
    dots[9 * 2 + 1] = OFF;
    assert.deepEqual([...encodeSpr(source)], [2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 2, 0]);
    assert.deepEqual([...encodeSpr({ ...source, mask: false })], [2, 2, 1, 0, 1, 0, 0, 0]);
  });

  it("takes an empty file as an empty sprite, and nothing that does not fit", () => {
    assert.ok(sameSprite(decodeSpr(new Uint8Array(0))!, emptySprite()));
    const good = encodeSpr(sprite(8, 8, 2));
    // 途中で切れたもの、幅 0、幅 65、高さ 40、コマ数 0、マスクの印が 2
    for (const bad of [
      good.slice(0, 3),
      good.slice(0, -1),
      Uint8Array.from([0, 1, 1, 1]),
      Uint8Array.from([65, 1, 1, 0, ...new Uint8Array(65)]),
      Uint8Array.from([8, 5, 1, 0, ...new Uint8Array(40)]),
      Uint8Array.from([8, 1, 0, 1]),
      Uint8Array.from([8, 1, 1, 2, ...new Uint8Array(16)]),
    ]) {
      assert.equal(decodeSpr(bad), undefined);
    }
    assert.ok(
      !isSprite({ ...emptySprite(), height: 12 }) &&
        !isSprite({ ...emptySprite(), width: 65 }) &&
        !isSprite({ ...emptySprite(), frames: [] }) &&
        !isSprite({ ...emptySprite(), frames: [new Uint8Array(3)] }),
    );
  });

  it("has no dots that are off without a mask", () => {
    const withOff = { width: 8, height: 8, mask: false, frames: [Uint8Array.from({ length: 64 }, (_, i) => i % 3)] };
    const clean = withoutOff(withOff);
    assert.ok(clean.frames[0].every(d => d !== OFF));
    assert.ok(sameSprite(decodeSpr(encodeSpr(withOff))!, clean));
  });
});
