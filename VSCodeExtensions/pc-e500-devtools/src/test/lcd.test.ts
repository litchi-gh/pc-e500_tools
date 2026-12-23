// 液晶の画像ファイル（src/lcd/lcdFile.ts）の読み取りと、INCBIN の行からのファイル名の拾い出しを確かめる。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileNameAt } from "../asm/definition";
import { decodeLcd, dotPlace, HEIGHT, WIDTH } from "../lcd/lcdFile";

// ドットの位置の対応と、ファイルの大きさによる見分け
describe("LCD picture files", () => {
  it("puts every dot in a place of its own", () => {
    const seen = new Set<number>();
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const place = dotPlace(x, y);
        assert.ok(place.offset >= 0 && place.offset < 1024 && place.column >= 0 && place.column < 64);
        seen.add(place.offset * 8 + place.bit);
      }
    }
    assert.equal(seen.size, WIDTH * HEIGHT);

    // 左右の半分の、角にあたるドット
    assert.deepEqual(
      [dotPlace(0, 0).offset, dotPlace(64, 0).offset, dotPlace(120, 0).offset, dotPlace(239, 31).offset],
      [512, 0, 4 * 64 + 55, 512 + 7 * 64],
    );
  });

  it("reads .lcd and .pixels by their size, and no other", () => {
    // 同じ 8 ドットを、2 つの形で作る
    const lcd = new Uint8Array(1024);
    const pixels = new Uint8Array(WIDTH * HEIGHT);
    for (const [x, y] of [
      [0, 0],
      [63, 31],
      [64, 7],
      [119, 8],
      [120, 0],
      [175, 31],
      [176, 16],
      [239, 31],
    ]) {
      const place = dotPlace(x, y);
      lcd[place.offset] |= 1 << place.bit;
      pixels[y * WIDTH + x] = 255;
    }

    const fromLcd = decodeLcd(lcd)!;
    const fromPixels = decodeLcd(pixels)!;
    assert.deepEqual([fromLcd.format, fromPixels.format], ["lcd", "pixels"]);
    assert.deepEqual([...fromLcd.dots], [...fromPixels.dots]);
    assert.equal(
      fromLcd.dots.reduce((n, d) => n + d, 0),
      8,
    );

    // どちらの大きさでもないもの
    assert.equal(decodeLcd(new Uint8Array(1000)), undefined);
  });

  it("finds the file name of an INCBIN", () => {
    assert.deepEqual(fileNameAt('logo: INCBIN "assets/title.lcd" ; x', "INCBIN"), {
      name: "assets/title.lcd",
      start: 13,
      end: 31,
    });
    assert.equal(fileNameAt("  incbin 'a.bin',16,32", "INCBIN")?.name, "a.bin");
    assert.equal(fileNameAt('  .INCBIN "a.bin"', "INCBIN")?.name, "a.bin");
    assert.equal(fileNameAt('; INCBIN "a.bin"', "INCBIN"), undefined);
    assert.equal(fileNameAt('  DB "INCBIN "', "INCBIN"), undefined);
  });
});
