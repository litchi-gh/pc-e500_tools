// BASIC のプログラムの、ある場所に何を書けるか、そこの語が何かを調べる。VS Code の API は使わない。
import { pcE500Dialect } from "../dialects/pcE500";
import { BASIC_HELP, keywordOf } from "./help";

/** カーソルの位置に何を書けるか。 */
export interface BasicContext {
  /** statement は文の始まり、value は文の途中、target は行番号かラベルを書く所。 */
  readonly kind: "statement" | "value" | "target";
  /** 打っている途中の語が始まる桁（0 から）。 */
  readonly start: number;
  /** 打っている途中の語。まだ何も打っていなければ空。 */
  readonly prefix: string;
}

/**
 * 文の前に書けるラベルと、後ろの空白。「*名前」（後ろに空白が要る）か、文字列の「"名前"」。リンターと同じ。
 */
const LABEL = String.raw`(?:\*[A-Z][A-Z0-9]*\s+|"[^"]*"\s*)`;

/**
 * 次に行番号かラベルが来るコード（GOTO などの直後）。
 * 「GOTO 10, *A,」のように、カンマで並べた途中も含む。
 */
const TARGET =
  /(?:^|[^A-Z0-9$#])(?:GOTO|GOSUB|THEN|ELSE|RESTORE|RESUME|RUN|ARUN|AUTOGOTO|LIST|LLIST)\s*(?:(?:\d+|\*[A-Z][A-Z0-9]*)\s*,\s*)*$/i;

/**
 * 文字列の外で注釈が始まる桁を探す。判定はリンターと同じ（THEN と ELSE の後ろの REM も注釈）。
 * @param text 行か、行の一部。
 * @returns 注釈の始まりの桁。なければ -1。
 */
function commentStart(text: string): number {
  let quote = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      quote = !quote;
    } else if (!quote && pcE500Dialect.isCommentStart(text, i)) {
      return i;
    }
  }
  return -1;
}

/**
 * カーソルより前が、コードとして書かれているかどうかを調べる。
 * @param before 行の先頭からカーソルまで。
 * @returns コードなら before をそのまま、文字列や注釈の中なら undefined。
 */
function codeBefore(before: string): string | undefined {
  const quotes = before.split('"').length - 1;
  return commentStart(before) >= 0 || quotes % 2 === 1 ? undefined : before;
}

/**
 * コードの最後の文を取り出す。文は、文字列の外の「:」で区切る。
 * @param code 行の先頭からのコード。
 * @returns 最後の文。「:」がなければ、行番号を除いた全体。
 */
function lastStatement(code: string): string {
  let quote = false;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '"') {
      quote = !quote;
    } else if (code[i] === ":" && !quote) {
      start = i + 1;
    }
  }
  return start === 0 ? code.replace(/^\s*\d+(?=\s|[A-Z*?]|$)/i, "") : code.slice(start);
}

/**
 * カーソルの位置に何を書けるかを調べる。
 * @param before 行の先頭からカーソルまで。
 * @returns 書けるもの。行番号、文字列、注釈、DATA の項目、数の途中など、候補を出さない所では undefined。
 */
export function basicContext(before: string): BasicContext | undefined {
  const code = codeBefore(before);
  if (code === undefined) return undefined;
  // 行番号を打っている途中か、まだ行番号のない行。
  if (/^\s*\d*$/.test(code)) return undefined;

  // 分岐先のラベル（「*」だけのときも）。
  const label = /\*[A-Z][A-Z0-9]*$|\*$/i.exec(code);
  if (label && TARGET.test(code.slice(0, label.index))) return { kind: "target", start: label.index, prefix: label[0] };

  const prefix = /(?:[A-Z][A-Z0-9]*[$#]?|\d+)$/i.exec(code)?.[0] ?? "";
  const start = code.length - prefix.length;
  const ahead = code.slice(0, start);
  const statement = lastStatement(ahead);
  if (new RegExp(String.raw`^\s*(?:${LABEL})?DATA\b`, "i").test(statement)) return undefined;
  if (TARGET.test(ahead) && !/^[A-Z]/i.test(prefix)) return { kind: "target", start, prefix };

  if (/^\d/.test(prefix) || /&H?[0-9A-F]*$/i.test(ahead) || /[0-9.]$/.test(ahead)) {
    // 数の途中では出さない。ただし「10PRINT」のように、行番号のすぐ後に空白なしで書いた語には出す。
    if (!/^\s*\d+$/.test(ahead)) return undefined;
  }

  // 文の始まりは、文の先頭かラベルの後と、THEN と ELSE の後。
  const begins =
    new RegExp(String.raw`^\s*(?:${LABEL})?$`, "i").test(statement) ||
    /(?:^|[^A-Z0-9$#])(?:THEN|ELSE)\s*$/i.test(statement);
  return { kind: begins ? "statement" : "value", start, prefix };
}

/** プログラムにある名前。 */
export interface BasicNames {
  /** 行番号と、その行の残り。同じ番号が 2 つあれば先のもの。 */
  readonly lines: Map<number, string>;
  /** ラベル（「*」を除いた大文字）と、それのあるソースの行（0 から）。 */
  readonly labels: Map<string, number>;
  /** 変数の名前。"A"、"B$"、"P#" の形で、配列は "T(" や "N$("。 */
  readonly variables: Set<string>;
}

/**
 * プログラムの行番号、ラベル、変数を集める。
 * @param source プログラムのソース。
 * @returns 集めた名前。
 */
export function basicNames(source: string): BasicNames {
  const names: BasicNames = { lines: new Map(), labels: new Map(), variables: new Set() };
  source.split(/\r\n?|\n/).forEach((text, row) => {
    const numbered = /^\s*(\d+)\s*(.*)$/.exec(text);
    const body = numbered ? numbered[2] : text;
    if (numbered && !names.lines.has(Number(numbered[1]))) names.lines.set(Number(numbered[1]), body.trim());
    const label = /^\s*\*([A-Z][A-Z0-9]*)/i.exec(body);
    if (label && !names.labels.has(label[1].toUpperCase())) names.labels.set(label[1].toUpperCase(), row);

    // 変数を探す前に、変数でない文字（注釈、文字列、DATA の項目、ラベル）を取り除く。
    const comment = commentStart(body);
    let code = (comment < 0 ? body : body.slice(0, comment))
      .replace(/"[^"]*"?/g, '""')
      .replace(new RegExp(String.raw`(^|:)\s*(?:${LABEL})?DATA\b.*$`, "i"), "$1");
    code = code.replace(/\*[A-Z][A-Z0-9]*/gi, (word, at: number) =>
      // 分岐先でも行の先頭でもない「*」は掛け算なので、残す。
      TARGET.test(code.slice(0, at)) || /^\s*$/.test(code.slice(0, at)) ? " " : word,
    );

    // 16 進と 10 進の数も一緒に読んで、「&HAB」の AB や「1E5」の E5 を変数と間違えないようにする。
    for (const match of code.matchAll(/&H[0-9A-F]+|\d+(?:\.\d*)?(?:E[+-]?\d+)?|([A-Z][A-Z0-9]*[$#]?)(\s*\()?/gi)) {
      if (!match[1] || keywordOf(match[1])) continue;
      names.variables.add(match[1].toUpperCase() + (match[2] ? "(" : ""));
    }
  });
  return names;
}

/**
 * ある桁にある語を、文字列と注釈の外で探す。
 * @param line 行の全体。
 * @param column 桁（0 から）。語のすぐ後ろでもよい。
 * @returns word は "CHR$"、"INPUT#"、"100"、"*LOOP" など、start と end はその範囲、ahead はその前のコード。
 *   語がなければ undefined。
 */
export function basicWordAt(
  line: string,
  column: number,
): { word: string; start: number; end: number; ahead: string } | undefined {
  for (const match of line.matchAll(/\*?[A-Z][A-Z0-9]*[$#?]?|\d+/gi)) {
    const start = match.index;
    const end = start + match[0].length;
    if (column < start) return undefined;
    if (column > end || codeBefore(line.slice(0, start)) === undefined) continue;

    const ahead = line.slice(0, start);
    // 「*」は、分岐先か行の先頭でだけラベルの一部。ほかでは掛け算なので語から外す。
    if (match[0].startsWith("*") && !TARGET.test(ahead) && !/^\s*\d*\s*$/.test(ahead)) {
      return { word: match[0].slice(1), start: start + 1, end, ahead: ahead + "*" };
    }
    // 後ろの記号を除くとキーワードになる語は、記号を外す。
    if (
      !match[0].startsWith("*") &&
      /[$#?]$/.test(match[0]) &&
      !keywordOf(match[0]) &&
      keywordOf(match[0].slice(0, -1))
    ) {
      return { word: match[0].slice(0, -1), start, end: end - 1, ahead };
    }
    return { word: match[0], start, end, ahead };
  }
  return undefined;
}

/**
 * コードの次に、行番号かラベルが来るかどうかを調べる。
 * @param ahead 行の先頭からのコード。
 * @returns 来るなら true。
 */
export function isTargetPlace(ahead: string): boolean {
  return TARGET.test(ahead);
}

/**
 * 候補に出すキーワードを集める。
 * @param kind statement なら文を始めるもの、value なら文の途中に書くもの（関数、演算子など）。
 * @returns キーワード（大文字）。両方に当たるものは、どちらでも返す。
 */
export function keywordsFor(kind: "statement" | "value"): string[] {
  return Object.keys(BASIC_HELP).filter(keyword =>
    BASIC_HELP[keyword].kinds.some(k => (k === "statement") === (kind === "statement")),
  );
}
