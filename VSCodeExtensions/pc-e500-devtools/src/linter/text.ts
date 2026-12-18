// BASIC の 1 行の文字列の扱い：文への分割と、文字列・コメントの塗りつぶし。
import { Dialect } from "../core";

/** 1 行の中の 1 つの文。 */
export interface Segment {
  /** 文の文字列（前後の空白もそのまま）。 */
  readonly text: string;
  /** 行の本体（行番号の後ろ）の中の、文の始まりの位置。 */
  readonly offset: number;
}

/**
 * 行を : で文に分ける。文字列と括弧の中の : では分けず、コメントが始まったらそこまでを見る。
 * @param body 行の本体（行番号を除いたもの）。
 * @param dialect BASIC の種類（コメントの始まりを決める）。
 * @returns 文。最後の文にはコメントも含まれる。空の行でも 1 つ返る。
 */
export function splitStatements(body: string, dialect: Dialect): Segment[] {
  const result: Segment[] = [];
  let start = 0;
  let inString = false;
  let depth = 0;

  for (let i = 0; i < body.length; i += 1) {
    const character = body[i];
    if (character === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (dialect.isCommentStart(body, i)) {
      break;
    }
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === ":" && depth === 0) {
      result.push({ text: body.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  result.push({ text: body.slice(start), offset: start });
  return result;
}

/**
 * 文字列（引用符も）とコメントを空白に置き換える。長さは変えないので、位置はそのまま使える。
 * @param text 行の本体。
 * @param dialect BASIC の種類（コメントの始まりを決める）。
 * @returns 置き換えた文字列。
 */
export function maskStringsAndComments(text: string, dialect: Dialect): string {
  let result = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '"') {
      inString = !inString;
      result += " ";
    } else if (!inString && dialect.isCommentStart(text, i)) {
      return result.padEnd(text.length, " ");
    } else {
      result += inString ? " " : text[i];
    }
  }
  return result;
}
