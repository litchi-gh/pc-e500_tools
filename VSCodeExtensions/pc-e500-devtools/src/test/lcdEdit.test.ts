// 液晶の画像の編集と保存（src/lcd/lcdDocument.ts、lcdFile.ts）を確かめる。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LcdFiles, LcdPicture } from "../lcd/lcdDocument";
import { decodeLcd, dotPlace, encodeLcd, encodePixels, HEIGHT, partnerPath, WIDTH } from "../lcd/lcdFile";

/** ディスクの代わり。保存を、メモリの中で受ける。 */
class Files implements LcdFiles {
  /** ファイルの名前と中身。 */
  readonly all = new Map<string, Uint8Array>();

  /**
   * ファイルを読む。
   * @param file ファイルの名前。
   * @returns 中身。なければ undefined。
   */
  read(file: string): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.all.get(file));
  }

  /**
   * ファイルを書く。あとで変わらないように、写しを取る。
   * @param file ファイルの名前。
   * @param bytes 中身。
   */
  write(file: string, bytes: Uint8Array): Promise<void> {
    this.all.set(file, Uint8Array.from(bytes));
    return Promise.resolve();
  }
}

/**
 * 番号ごとに違う模様を作る。
 * @param n 模様の番号。
 * @returns 240×32 個のドット（0 か 1）。
 */
const pattern = (n: number): Uint8Array =>
  Uint8Array.from({ length: WIDTH * HEIGHT }, (_, i) => ((i * 7 + n) % 5 === 0 ? 1 : 0));

// 元のファイルの値を保つことと、.lcd と .pixels の組の保存
describe("LCD picture editing", () => {
  it("keeps the bits that are no dot of the screen", () => {
    // 画面のドットにあたるビット。1024 バイトのうち、画面にない列が残る
    const used = new Uint8Array(1024);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const place = dotPlace(x, y);
        used[place.offset] |= 1 << place.bit;
      }
    }

    const base = Uint8Array.from({ length: 1024 }, (_, i) => (i * 37 + 11) & 255);
    const out = encodeLcd(pattern(1), base);
    out.forEach((b, i) => assert.equal(b & ~used[i], base[i] & ~used[i]));
    assert.deepEqual([...decodeLcd(out)!.dots], [...pattern(1)]);

    // 何も変えなければ、元のファイルと同じになる
    assert.deepEqual([...encodeLcd(decodeLcd(base)!.dots, base)], [...base]);
  });

  it("writes .pixels with the value that file has for a dot", () => {
    // 点いたドットを 255 で書いてあるファイル
    const base = pattern(0).map(d => d * 255);
    const out = encodePixels(pattern(1), base);
    assert.deepEqual([...new Set(out)].sort(), [0, 255]);
    assert.deepEqual([...decodeLcd(out)!.dots], [...pattern(1)]);

    // 元のファイルがないときは 1 で書く
    assert.deepEqual([...new Set(encodePixels(pattern(1)))].sort(), [0, 1]);
  });

  it("takes the other file along when it has the same picture, and only then", async () => {
    assert.deepEqual(partnerPath("/a/title.LCD"), { path: "/a/title.pixels", format: "pixels" });
    assert.equal(partnerPath("/a/title.dat"), undefined);

    const files = new Files();
    files.all.set("/a.lcd", encodeLcd(pattern(0)));
    files.all.set("/a.pixels", encodePixels(pattern(0)));

    // 同じ画像だった .pixels は、一緒に書き直す
    const picture = new LcdPicture("/a.lcd");
    picture.load(files.all.get("/a.lcd")!);
    assert.equal(picture.dirty, false);
    picture.dots = pattern(1);
    assert.equal(picture.dirty, true);
    assert.equal(await picture.save(files), "written");
    assert.equal(picture.dirty, false);
    assert.ok(picture.isDisk(files.all.get("/a.lcd")));
    assert.deepEqual([...decodeLcd(files.all.get("/a.pixels")!)!.dots], [...pattern(1)]);

    // 違う画像になっていれば、そのまま残す
    const other = encodePixels(pattern(3));
    files.all.set("/a.pixels", other);
    picture.dots = pattern(2);
    assert.equal(await picture.save(files), "different");
    assert.deepEqual([...files.all.get("/a.pixels")!], [...other]);

    // .pixels から .lcd への向きと、相手のファイルがないとき
    const fromPixels = new LcdPicture("/a.pixels");
    fromPixels.load(files.all.get("/a.pixels")!);
    files.all.set("/a.lcd", encodeLcd(pattern(3)));
    fromPixels.dots = pattern(4);
    assert.equal(await fromPixels.save(files), "written");
    assert.deepEqual([...decodeLcd(files.all.get("/a.lcd")!)!.dots], [...pattern(4)]);
    files.all.delete("/a.pixels");
    const alone = new LcdPicture("/a.lcd");
    alone.load(files.all.get("/a.lcd")!);
    alone.dots = pattern(1);
    assert.equal(await alone.save(files), "none");
    assert.equal(files.all.has("/a.pixels"), false);
  });

  it("asks before saving over a file that changed behind a backup or an undo", () => {
    const picture = new LcdPicture("a.pixels");
    const old = new Uint8Array(7680);
    const now = new Uint8Array(7680).fill(1);
    picture.load(old);
    picture.dots[5] = 1;

    // 退避したものから戻すと、読んだときのファイルの中身も覚えている
    const backup = picture.backup();
    const again = new LcdPicture("a.pixels");
    assert.ok(again.restore(backup));
    assert.deepEqual([again.dots[5], again.dirty, again.isDisk(old), again.isDisk(now)], [1, true, true, false]);
    assert.ok(!again.restore("x"));

    // 読み直す前の絵に戻したあとは、今のファイルと同じとは見ない（保存の前に聞く）
    picture.load(now);
    picture.forgetDisk();
    assert.ok(!picture.isDisk(now));
  });

  it("takes an empty file as a blank picture, and no other size", async () => {
    const files = new Files();
    const picture = new LcdPicture("/new.lcd");
    picture.load(new Uint8Array(0));
    assert.equal(picture.wrongSize, undefined);
    picture.dots = pattern(1);
    await picture.save(files);
    assert.equal(files.all.get("/new.lcd")!.length, 1024);
    picture.load(new Uint8Array(1000));
    assert.equal(picture.wrongSize, 1000);
  });
});
