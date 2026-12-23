// 2 つのパスが同じファイルを指すか。大文字と小文字の扱いを、OS に合わせる。
import * as path from "node:path";

/**
 * 同じファイルを指すパスかを調べる。Linux のほか（Windows、macOS）では、大文字と小文字を区別しない。
 * @param a 比べるパス。
 * @param b 比べるパス。
 * @returns 同じなら true。
 */
export function samePath(a: string, b: string): boolean {
  const [left, right] = [path.resolve(a), path.resolve(b)];
  return process.platform === "linux" ? left === right : left.toLowerCase() === right.toLowerCase();
}
