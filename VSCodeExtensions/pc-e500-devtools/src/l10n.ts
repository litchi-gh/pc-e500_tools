// 日本語と英語の切り替え。VS Code の表示言語に合わせて、起動のときに一度だけ決める。
// 文は PC-E500 エミュレータと同じように、使う場所に L("日本語", "English") と 2 言語を並べて書く。
// VS Code なしで動くとき（単体テスト）は、日本語のまま。

/** 英語で出すなら true。 */
let english = false;

/**
 * メッセージの言語を決める。
 * @param language VS Code の言語の ID（"ja"、"en"、"en-us"、"de" など）。ja なら日本語、ほかはすべて英語にする。
 */
export function setLanguage(language: string): void {
  english = !/^ja(\b|-)/i.test(language);
}

/**
 * 今の言語が英語かを返す。
 * @returns 英語なら true。
 */
export function isEnglish(): boolean {
  return english;
}

/**
 * 今の言語の文を返す。
 * @param ja 日本語の文。
 * @param en 英語の文。
 * @returns 今の言語のほうの文。
 */
export function L(ja: string, en: string): string {
  return english ? en : ja;
}
