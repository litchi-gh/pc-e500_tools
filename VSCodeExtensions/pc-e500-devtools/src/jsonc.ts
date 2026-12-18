// VS Code の設定ファイルの形の JSON（注釈と、終わりの余分なカンマを許すもの）を読むための下ごしらえ。

/**
 * JSON から注釈（// と /* *\/）と、閉じ括弧の前の余分なカンマを除く。文字列の中はそのまま残す。
 * @param text VS Code の設定ファイルの形の JSON。
 * @returns JSON.parse で読める文字列。改行は残すので、エラーの行の番号は元の文字列と同じになる。
 */
export function plainJson(text: string): string {
  let out = "";

  let quote = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quote) {
      // 文字列の中。\ の次の文字は、引用符でも終わりとみなさない。
      out += character;
      if (character === "\\") {
        out += text[++i] ?? "";
      } else if (character === '"') {
        quote = false;
      }
    } else if (character === '"') {
      quote = true;
      out += character;
    } else if (character === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (character === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      // 終わりの * の上にいるので、/ まで進める。
      i++;
    } else if (character === "}" || character === "]") {
      // ここは文字列の外なので、直前のカンマは余分なものと分かる。
      out = out.replace(/,(\s*)$/, "$1") + character;
    } else {
      out += character;
    }
  }
  return out;
}
