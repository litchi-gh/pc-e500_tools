// LCD の画面を PNG にする（e500 run --png）。プログラムの画面を目で見て確かめるため。
import * as zlib from "node:zlib";

/** PNG のチャンクに付ける CRC-32 の表（多項式 EDB88320h）。 */
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

/**
 * CRC-32 を計算する。
 * @param data 対象のバイト。
 * @returns 符号なし 32 ビットの値。
 */
const crc = (data: Uint8Array): number =>
  (data.reduce((c, b) => TABLE[(c ^ b) & 255] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

/**
 * PNG のチャンク（長さ、種類、データ、CRC）を作る。
 * @param type 種類を表す 4 文字（IHDR など）。
 * @param data データ。
 * @returns チャンクのバイト。長さはデータだけ、CRC は種類とデータが対象。
 */
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const bytes = Buffer.alloc(body.length + 8);
  bytes.writeUInt32BE(data.length, 0);
  body.copy(bytes, 4);
  bytes.writeUInt32BE(crc(body), body.length + 4);
  return bytes;
}

/** 液晶の地の色（R、G、B）。VS Code のパネルが描く色に合わせる。 */
const GLASS = [175, 201, 158];
/** 点灯したドットの色（R、G、B）。 */
const INK = [48, 74, 60];

/**
 * LCD の画面を、パレット形式の PNG にする。
 * shade がなければ 2 色、あれば地の色から点灯の色までの 256 段階で描く。
 * @param bits 240×32 ドット。1 ドット 1 ビットで、左のドットが上位ビット（デバッグサーバーの screen の pixels）。
 * @param scale 1 ドットを何ピクセル四方にするか。
 * @param shade 1 ドット 1 バイトの濃さ（0〜255）。点滅で灰色に見せる画面のとき、デバッグサーバーが返す。
 * @returns PNG ファイルの中身。
 */
export function lcdPng(bits: Uint8Array, scale = 4, shade?: Uint8Array): Buffer {
  const width = 240;
  const height = 32;
  const imageWidth = width * scale;
  const imageHeight = height * scale;

  // PNG の画像データ。各行の先頭に、フィルターの種類（0 = なし）の 1 バイトが付く。
  const depth = shade ? 8 : 1;
  const rowBytes = Math.ceil((imageWidth * depth) / 8) + 1;
  const raw = Buffer.alloc(rowBytes * imageHeight);
  for (let y = 0; y < imageHeight; y++) {
    for (let x = 0; x < imageWidth; x++) {
      const dot = Math.floor(y / scale) * width + Math.floor(x / scale);
      if (shade) {
        raw[y * rowBytes + 1 + x] = shade[dot];
      } else if ((bits[dot >> 3] >> (7 - (dot & 7))) & 1) {
        raw[y * rowBytes + 1 + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  // IHDR: 幅、高さ、色の深さ、色の種類。残りの圧縮、フィルター、インターレースはどれも 0。
  const header = Buffer.alloc(13);
  header.writeUInt32BE(imageWidth, 0);
  header.writeUInt32BE(imageHeight, 4);
  header[8] = depth; // 1 ピクセルのビット数
  header[9] = 3; // パレット形式

  // パレット: 0 が地の色、最後が点灯の色で、間は等分する。
  const colours = shade ? 256 : 2;
  const palette = Buffer.alloc(colours * 3);
  for (let level = 0; level < colours; level++) {
    for (let channel = 0; channel < 3; channel++) {
      palette[level * 3 + channel] = Math.round(
        GLASS[channel] + ((INK[channel] - GLASS[channel]) * level) / (colours - 1),
      );
    }
  }

  return Buffer.concat([
    // PNG のファイルの印。
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("PLTE", palette),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
