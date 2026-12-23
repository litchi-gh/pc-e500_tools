// PC-E500 が RAM に置いている BASIC のプログラムと変数を読む
// （docs/analysis/15_BASIC_INTERNALS.md、docs/analysis/03_MEMORY.md §3.3）。
// - 内蔵 RAM の下端 + 18h から、名前の付いたブロックが並ぶ。どれも FBh と 12 文字の名前で始まり、
//   +11h に大きさ、+16h に使っているバイト数を持つ。
// - プログラムのブロック（「TEXT    BAS 」）のアドレスは、ROM が内部 RAM の CBh〜CDh にも置く。
//   +22h からが保存したファイルと同じバイトで、行は +35h から。
// - 変数のブロック（「DATA    BAS 」）は、+22h が FF 00 01 00、その後に 3 バイトの区画の位置
//   （ブロックの先頭から）が 10 個、その後に各区画の記録が続く。

import { L } from "../l10n";

/** RAM に入った BASIC の行 1 つ。 */
export interface BasicLine {
  /** BASIC の行番号。 */
  readonly number: number;
  /** 行の先頭のアドレス。行番号の 2 バイト（上位が先）がある。 */
  readonly address: number;
  /** 最初の中間コードのアドレス。インタプリタは、行を始めるときに最初にここを読む。 */
  readonly first: number;
  /** 中間コードと、終わりの 0Dh を合わせたバイト数。 */
  readonly length: number;
}

/** 値のある場所。書き換えるときに使う。 */
export interface Place {
  /** 変数のブロックの先頭からの位置。 */
  readonly offset: number;
  /** バイト数。単精度は 7、倍精度は 12、文字列は文字の数（0 もある）。 */
  readonly length: number;
  /** 値の形。 */
  readonly type: "single" | "double" | "string";
}

/** BASIC の変数か配列 1 つ。 */
export interface BasicVariable {
  /** BASIC での書き方。A、AB、D#、B$、P()、R$() など。 */
  readonly name: string;
  /** 数値、文字列、配列のどれか。 */
  readonly kind: "number" | "string" | "array";
  /** A〜Z なら true。ROM はこの 26 個の場所をいつも取っているので、あってもプログラムが使っているとは限らない。 */
  readonly fixed?: boolean;
  /** 数値か文字列（引用符付き）の値。配列では最大の添字（「(1,2)」の形）。 */
  readonly value: string;
  /** 配列の要素。RAM と同じく、最後の添字がいちばん速く進む順。 */
  readonly elements?: ReadonlyArray<{ readonly index: string; readonly value: string; readonly place?: Place }>;
  /** 数値か文字列の値のある場所。配列の場所は要素のほうにある。 */
  readonly place?: Place;
}

// ---- RAM の形 ----

/** 内蔵 RAM の終わりの次のアドレス。 */
const RAM_END = 0xc0000;

/** ブロックの先頭の印。 */
const BLOCK_MARK = 0xfb;

/** ブロックのヘッダの大きさ。中身はこの後から。 */
const BLOCK_HEADER = 0x22;

/** プログラムの行が始まる位置（ブロックの先頭から）。 */
const LINES_OFFSET = 0x35;

/** 変数のブロックで、区画の位置の表がある所（ブロックの先頭から）。 */
const SECTION_TABLE = 0x26;

// 変数のブロックの区画の番号。2 は 3 と、7 は 8 と同じ位置なので読まない。
/** 単精度の配列の区画。 */
const SINGLE_ARRAYS = 0;
/** 倍精度の配列の区画。 */
const DOUBLE_ARRAYS = 1;
/** 文字列の配列の区画。 */
const STRING_ARRAYS = 3;
/** いつもある A〜Z の区画。 */
const LETTERS = 4;
/** そのほかの単精度の変数の区画。 */
const SINGLES = 5;
/** 倍精度の変数の区画。 */
const DOUBLES = 6;
/** 文字列の変数の区画。 */
const STRINGS = 8;
/** 文字列の中身の区画。 */
const STRING_DATA = 9;

/** 単精度の数値のバイト数（符号、指数、BCD 10 桁）。 */
const SINGLE_SIZE = 7;

/** 倍精度の数値のバイト数（符号、指数、BCD 20 桁）。 */
const DOUBLE_SIZE = 12;

/** 一覧に出す配列の要素の数の上限。壊れた RAM を読んだときに止まらなくなるのを防ぐ。 */
const MAX_ELEMENTS = 100000;

// 中間コード。
/** 飛び先の場所を覚えた行番号。分岐が 1 度通ると 1Fh から変わる。2 バイトが続く。 */
const TOKEN_KNOWN_LINE = 0x00;
/** 飛び先のラベルの場所。2 バイトが続く。 */
const TOKEN_LABEL = 0x1c;
/** 数値。単精度か倍精度のバイトが続く。 */
const TOKEN_NUMBER = 0x1d;
/** 注釈。行の終わりまで続く。 */
const TOKEN_COMMENT = 0x1e;
/** 飛び先の行番号。2 バイトが続く。 */
const TOKEN_LINE = 0x1f;
/** キーワード。種類を表す 1 バイトが続く。 */
const TOKEN_KEYWORD = 0xfe;
/** キーワードの REM。 */
const KEYWORD_REM = 0x59;
/** キーワードの DATA。 */
const KEYWORD_DATA = 0x5e;

/** 文字列を囲む引用符（"）の文字コード。 */
const QUOTE = 0x22;

/** 文を区切る「:」の文字コード。 */
const COLON = 0x3a;

// 本体の文字と Unicode の対応。半角カナは並びが同じなので、差だけで変換できる。
/** 本体の「¥」。ASCII の「\」の場所にある。 */
const YEN = 0x5c;
/** 本体の半角カナの最初（「｡」）。終わりは DFh。 */
const KANA_FIRST = 0xa1;
/** 本体の半角カナの最後。 */
const KANA_LAST = 0xdf;
/** Unicode の半角カナの最初（「｡」）。終わりは FF9Fh。 */
const UNICODE_KANA_FIRST = 0xff61;
/** Unicode の半角カナの最後。 */
const UNICODE_KANA_LAST = 0xff9f;

/**
 * 3 バイトの数を読む。下位のバイトが先。
 * @param bytes バイト列。
 * @param at 読む位置。
 * @returns 0〜FFFFFFh。
 */
const le3 = (bytes: Uint8Array, at: number): number => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);

// ---- 値の表示 ----

/**
 * BASIC の数値を、PRINT に近い形の文字にする。
 * @param bytes 符号（00h か 08h が単精度、01h か 09h が倍精度。08h のビットが負）、10 進の指数
 *   （符号付きの 1 バイト）、BCD の桁（d.ddd…）の並び。
 * @returns 数の文字。ふつうの書き方で桁に収まらないときは「1.5E+20」の形。数値の形でなければ「?」。
 */
export function formatNumber(bytes: Uint8Array): string {
  if (bytes.length < 3) return "?";
  const negative = (bytes[0] & 8) !== 0;
  const exponent = bytes[1] > 127 ? bytes[1] - 256 : bytes[1];

  // BCD を 1 桁ずつの文字にし、後ろの 0 を除く。
  let digits = "";
  for (let i = 2; i < bytes.length; i++) digits += (bytes[i] >> 4).toString() + (bytes[i] & 15).toString();
  if (/[^0-9]/.test(digits)) return "?";
  digits = digits.replace(/0+$/, "");
  if (digits === "") return "0";

  const sign = negative ? "-" : "";
  const places = bytes.length >= DOUBLE_SIZE ? 20 : 10;
  if (exponent >= 0 && exponent < places) {
    const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
    const fraction = digits.slice(exponent + 1);
    return sign + whole + (fraction ? "." + fraction : "");
  }
  if (exponent < 0 && exponent >= -places) return sign + "0." + "0".repeat(-exponent - 1) + digits;

  const power = Math.abs(exponent).toString().padStart(2, "0");
  return `${sign}${digits[0]}${digits.length > 1 ? "." + digits.slice(1) : ""}E${exponent < 0 ? "-" : "+"}${power}`;
}

/**
 * 本体の文字列を、変数の一覧に出すときの文字にする。
 * @param bytes 本体の文字コード。
 * @returns 表示する文字。画面に出せないコードは「\x0d」の形。
 */
export function shownText(bytes: Uint8Array): string {
  return text(bytes);
}

/**
 * 本体の文字コードを文字にする。
 * @param bytes 本体の文字コード。
 * @returns 文字。5Ch は本体では「¥」なので、結果の「\」はいつも \xNN の始まりになる。
 */
function text(bytes: Uint8Array): string {
  let shown = "";
  for (const byte of bytes) shown += shownCharacter(byte);
  return shown;
}

/**
 * 本体の 1 文字を表示の形にする。
 * @param code 本体の文字コード（0〜FFh）。
 * @returns ASCII、「¥」、半角カナのどれか。ほかのコードは「\x0d」の形。
 */
function shownCharacter(code: number): string {
  if (code === YEN) return "¥";
  if (code >= 0x20 && code < 0x7f) return String.fromCharCode(code);
  if (code >= KANA_FIRST && code <= KANA_LAST) return String.fromCharCode(UNICODE_KANA_FIRST + code - KANA_FIRST);
  return `\\x${code.toString(16).padStart(2, "0")}`;
}

// ---- プログラムと変数を読む ----

/**
 * プログラムのブロックから、行の一覧を作る。
 * @param block ブロック全体。使っている分だけでよい。
 * @param blockAddress ブロックの先頭のアドレス。
 * @returns 行の一覧。ブロックの形が違えば空。途中で長さがおかしくなったら、その前の行まで。
 */
export function parseProgram(block: Uint8Array, blockAddress: number): BasicLine[] {
  const lines: BasicLine[] = [];
  // ヘッダの後は、FF 00 00 00、先頭と終わりの位置、パスワードの 8 バイト、0D、行の並び、FF。
  if (block.length < 0x36 || block[BLOCK_HEADER] !== 0xff || block[0x34] !== 0x0d) return lines;

  let at = LINES_OFFSET;
  while (at + 3 <= block.length && block[at] !== 0xff) {
    // 行番号だけは上位のバイトが先。
    const number = (block[at] << 8) | block[at + 1];
    const length = block[at + 2];
    if (length < 1 || at + 3 + length > block.length) break;
    lines.push({ number, address: blockAddress + at, first: blockAddress + at + 3, length });
    at += 3 + length;
  }
  return lines;
}

/**
 * 配列の添字を RAM に並んでいる順に作る。最後の添字がいちばん速く進む。
 * @param maxima 各次元の最大の添字。
 * @returns 「(0,0)」「(0,1)」「(1,0)」… の並び。多すぎるときは MAX_ELEMENTS で打ち切る。
 */
function subscripts(maxima: number[]): string[] {
  const names: string[] = [];
  const index = maxima.map(() => 0);
  const total = maxima.reduce((product, max) => product * (max + 1), 1);
  for (let n = 0; n < total && n < MAX_ELEMENTS; n++) {
    names.push(`(${index.join(",")})`);
    // 最後の次元から 1 進め、最大を超えたら 0 に戻して 1 つ前の次元へ繰り上げる。
    for (let d = maxima.length - 1; d >= 0; d--) {
      if (++index[d] <= maxima[d]) break;
      index[d] = 0;
    }
  }
  return names;
}

/**
 * 変数のブロックから、変数の一覧を作る。
 * @param block ブロック全体。使っている分だけでよい。
 * @returns RAM に並んでいる順の変数。ブロックの形が違えば空。記録の長さがおかしい区画は、その前まで。
 */
export function parseVariables(block: Uint8Array): BasicVariable[] {
  if (
    block.length < 0x40 ||
    block[BLOCK_HEADER] !== 0xff ||
    block[BLOCK_HEADER + 1] !== 0 ||
    block[BLOCK_HEADER + 2] !== 1
  ) {
    return [];
  }
  /**
   * 区画の始まりの位置を表から読む。
   * @param index 区画の番号。
   * @returns ブロックの先頭からの位置。次の番号の始まりが、その区画の終わりになる。
   */
  const sectionStart = (index: number): number => le3(block, SECTION_TABLE + index * 3);
  const strings = sectionStart(STRING_DATA);

  const variables: BasicVariable[] = [];
  for (const section of [SINGLE_ARRAYS, DOUBLE_ARRAYS, STRING_ARRAYS, LETTERS, SINGLES, DOUBLES, STRINGS]) {
    const end = sectionStart(section + 1);
    let record = sectionStart(section);
    while (record + 4 < end && record < block.length) {
      // 記録は、名前の長さ（1 バイト）、記録全体の大きさ（3 バイト）、名前、値。
      const nameLength = block[record];
      const size = le3(block, record + 1);
      if (nameLength < 1 || size < 4 + nameLength || record + size > end) break;
      const name = text(block.subarray(record + 4, record + 4 + nameLength));
      const valueAt = record + 4 + nameLength;
      variables.push(readVariable(block, section, name, valueAt, record + size, strings));
      record += size;
    }
  }
  return variables;
}

/**
 * 変数の記録 1 つを読む。
 * @param block 変数のブロック。
 * @param section 記録のある区画の番号。名前には # や $ が入っていないので、型は区画で決まる。
 * @param name 記録にある名前。
 * @param valueAt 値の始まる位置（ブロックの先頭から）。
 * @param recordEnd 記録の終わりの次の位置。
 * @param strings 文字列の中身の区画の位置。
 * @returns 変数。
 */
function readVariable(
  block: Uint8Array,
  section: number,
  name: string,
  valueAt: number,
  recordEnd: number,
  strings: number,
): BasicVariable {
  switch (section) {
    case LETTERS:
    case SINGLES:
      return {
        name,
        kind: "number",
        fixed: section === LETTERS,
        value: formatNumber(block.subarray(valueAt, valueAt + SINGLE_SIZE)),
        place: { offset: valueAt, length: SINGLE_SIZE, type: "single" },
      };
    case DOUBLES:
      return {
        name: name + "#",
        kind: "number",
        value: formatNumber(block.subarray(valueAt, valueAt + DOUBLE_SIZE)),
        place: { offset: valueAt, length: DOUBLE_SIZE, type: "double" },
      };
    case STRINGS:
      // 値の代わりに、中身の位置（3 バイト）と長さ（1 バイト）がある。
      return {
        name: name + "$",
        kind: "string",
        ...readString(block, strings + le3(block, valueAt), block[valueAt + 3]),
      };
    default:
      return readArray(block, section, name, valueAt, recordEnd, strings);
  }
}

/**
 * 文字列の中身を読む。
 * @param block 変数のブロック。
 * @param offset 中身の位置（ブロックの先頭から）。
 * @param length 文字の数。
 * @returns 引用符を付けた表示と、書き換えるときの場所。
 */
function readString(block: Uint8Array, offset: number, length: number): { value: string; place: Place } {
  return {
    value: JSON.stringify(text(block.subarray(offset, offset + length))),
    place: { offset, length, type: "string" },
  };
}

/**
 * 配列の記録を読む。値の所には、次元の数、各次元の最大の添字（2 バイトずつ）、要素が並ぶ。
 * @param block 変数のブロック。
 * @param section 区画の番号。SINGLE_ARRAYS、DOUBLE_ARRAYS、STRING_ARRAYS のどれか。
 * @param name 記録にある名前。
 * @param valueAt 次元の数のある位置（ブロックの先頭から）。
 * @param recordEnd 記録の終わりの次の位置。要素はここまで。
 * @param strings 文字列の中身の区画の位置。
 * @returns 配列。記録に入りきらない要素は含まない。
 */
function readArray(
  block: Uint8Array,
  section: number,
  name: string,
  valueAt: number,
  recordEnd: number,
  strings: number,
): BasicVariable {
  const dimensions = block[valueAt];
  const maxima: number[] = [];
  for (let d = 0; d < dimensions; d++) {
    maxima.push(block[valueAt + 1 + d * 2] | (block[valueAt + 2 + d * 2] << 8));
  }

  let at = valueAt + 1 + dimensions * 2;
  const elements: Array<{ index: string; value: string; place: Place }> = [];
  if (section === STRING_ARRAYS) {
    // 配列ごとの基準の位置（3 バイト）の後に、要素ごとの「基準からの位置（2 バイト）、長さ（1 バイト）」。
    const base = le3(block, at);
    at += 3;
    for (const index of subscripts(maxima)) {
      if (at + 3 > recordEnd) break;
      const offset = base + (block[at] | (block[at + 1] << 8));
      elements.push({ index, ...readString(block, strings + offset, block[at + 2]) });
      at += 3;
    }
  } else {
    const size = section === DOUBLE_ARRAYS ? DOUBLE_SIZE : SINGLE_SIZE;
    for (const index of subscripts(maxima)) {
      if (at + size > recordEnd) break;
      elements.push({
        index,
        value: formatNumber(block.subarray(at, at + size)),
        place: { offset: at, length: size, type: size === DOUBLE_SIZE ? "double" : "single" },
      });
      at += size;
    }
  }

  let suffix = "";
  if (section === DOUBLE_ARRAYS) suffix = "#";
  if (section === STRING_ARRAYS) suffix = "$";
  return { name: name + suffix + "()", kind: "array", value: `(${maxima.join(",")})`, elements };
}

/**
 * プログラムが単精度の変数として使っている A〜Z を、中間コードから集める。
 *
 * ROM は行を次の形で持つ（ROM 7.2 で確かめたもの）。キーワードは FE xx、数値は 1D と 7 か 12 バイト、
 * 行番号は 1F と 2 バイト、ラベルの場所は 1C と 2 バイト、注釈は 1E から行の終わりまで。
 * 変数の名前は、打ったとおりの大文字。
 * @param block プログラムのブロック。
 * @returns 使っている文字。A$、A#、A( は別の変数なので含まない。
 */
export function usedLetters(block: Uint8Array): Set<string> {
  const used = new Set<string>();
  for (const line of parseProgram(block, 0)) {
    // 終わりの 0Dh は見ない。
    const end = line.first + line.length - 1;
    let i = line.first;
    while (i < end) {
      const token = block[i];
      if (token === TOKEN_COMMENT) break;
      if (token === TOKEN_NUMBER) {
        // 数値の最初のバイトのビット 0 が、倍精度の印。
        i += 1 + (block[i + 1] & 1 ? DOUBLE_SIZE : SINGLE_SIZE);
      } else if (token === TOKEN_LINE || token === TOKEN_LABEL || token === TOKEN_KNOWN_LINE) {
        i += 3;
      } else if (token === QUOTE) {
        i = endOfString(block, i, end);
      } else if (token === TOKEN_KEYWORD) {
        const keyword = block[i + 1];
        i += 2;
        if (keyword === KEYWORD_REM) break;
        // DATA の項目は変数ではない。
        if (keyword === KEYWORD_DATA) i = endOfData(block, i, end);
      } else if (token === 0x26) {
        // 「&HEF」のような 16 進は、文字のまま入っている。
        i++;
        while (i < end && /[0-9A-FH]/.test(String.fromCharCode(block[i]))) i++;
      } else if (isLetter(token)) {
        const nameEnd = endOfName(block, i, end);
        // 1 文字の名前で、後ろが $、#、( でないもの。
        if (nameEnd === i + 1 && ![0x24, 0x23, 0x28].includes(block[nameEnd])) used.add(String.fromCharCode(token));
        i = nameEnd;
      } else {
        i++;
      }
    }
  }
  return used;
}

/**
 * 英大文字かどうかを調べる。
 * @param code 文字コード。
 * @returns A〜Z なら true。
 */
function isLetter(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

/**
 * 文字列の終わりを探す。
 * @param block プログラムのブロック。
 * @param start 始まりの引用符の位置。
 * @param end 行の終わり。
 * @returns 閉じる引用符の次の位置。閉じていなければ、行の終わりの次。
 */
function endOfString(block: Uint8Array, start: number, end: number): number {
  let i = start + 1;
  while (i < end && block[i] !== QUOTE) i++;
  return i + 1;
}

/**
 * DATA の項目の終わりを探す。
 * @param block プログラムのブロック。
 * @param start DATA の次の位置。
 * @param end 行の終わり。
 * @returns 引用符の外の「:」の位置か、行の終わり。
 */
function endOfData(block: Uint8Array, start: number, end: number): number {
  let quote = false;
  let i = start;
  while (i < end && (quote || block[i] !== COLON)) {
    if (block[i] === QUOTE) quote = !quote;
    i++;
  }
  return i;
}

/**
 * 変数の名前の終わりを探す。
 * @param block プログラムのブロック。
 * @param start 名前の 1 文字目の位置。
 * @param end 行の終わり。
 * @returns 英大文字と数字が続く所の、次の位置。
 */
function endOfName(block: Uint8Array, start: number, end: number): number {
  let i = start + 1;
  while (i < end && (isLetter(block[i]) || (block[i] >= 0x30 && block[i] <= 0x39))) i++;
  return i;
}

/**
 * 変数を一覧に出すかどうかを決める。
 * @param v 調べる変数。
 * @param letters プログラムが使っている A〜Z。
 * @returns A〜Z は、プログラムが使っているか 0 でないものだけ true。ほかはいつも true。
 */
export function isShown(v: BasicVariable, letters: ReadonlySet<string>): boolean {
  return !v.fixed || letters.has(v.name) || v.value !== "0";
}

/**
 * RAM の変数と、プログラムが使う A〜Z を読む。
 * @param read メモリを読む関数。アドレスとバイト数を受け取る。
 * @param internalKB 内蔵 RAM の大きさ（KB）。ブロックの並びの始まりを決める。
 * @returns variables は名前の順の変数、letters はプログラムが使う A〜Z、address は変数のブロックのアドレス
 *   （なければ 0）。
 */
export async function readBasicVariables(
  read: (address: number, length: number) => Promise<Uint8Array>,
  internalKB: number,
): Promise<{ variables: BasicVariable[]; letters: Set<string>; address: number }> {
  const chain = await readChain(read, internalKB);
  const data = chain.find(b => b.name.startsWith("DATA"));
  const program = chain.find(b => b.name.startsWith("TEXT"));
  const variables = data ? parseVariables(await read(data.address, data.used)) : [];
  variables.sort((a, b) => {
    if (a.name < b.name) return -1;
    return a.name > b.name ? 1 : 0;
  });
  return {
    variables,
    letters: program ? usedLetters(await read(program.address, program.used)) : new Set(),
    address: data?.address ?? 0,
  };
}

// ---- 値を書く ----

/**
 * 入力された数を、BASIC の数値のバイトにする。
 * @param typed 入力された数。12、-1.5、1E10、&HFF など。後ろの # は無視する。
 * @param double 倍精度にするなら true。
 * @returns 単精度は 10 桁で 7 バイト、倍精度は 20 桁で 12 バイト。入りきらない桁は四捨五入する。
 * @throws 数でないか、1E-99〜9.99E+99 を外れるとき。
 */
export function encodeNumber(typed: string, double: boolean): Uint8Array {
  let decimal = typed.trim().replace(/#$/, "");
  const hex = /^&H?([0-9A-F]+)$/i.exec(decimal);
  if (hex) decimal = BigInt("0x" + hex[1]).toString();

  // 符号、整数部、小数部、指数。
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:[ED]([+-]?\d{1,4}))?$/i.exec(decimal);
  if (!parts || parts[2] + (parts[3] ?? "") === "") {
    throw new Error(L(`数値ではありません: ${typed}`, `Not a number: ${typed}`));
  }
  const places = double ? 20 : 10;
  const out = new Uint8Array(double ? DOUBLE_SIZE : SINGLE_SIZE);
  out[0] = double ? 1 : 0;

  // 先頭の 0 を除き、d.ddd × 10^exponent の形にそろえる。
  let digits = parts[2] + (parts[3] ?? "");
  let exponent = parts[2].length - 1 + Number(parts[4] ?? 0);
  const leading = /^0*/.exec(digits)![0].length;
  digits = digits.slice(leading);
  exponent -= leading;
  if (digits === "") return out;

  // 入りきらない桁を四捨五入する。999… が繰り上がって 1 桁増えたら、指数を 1 つ上げる。
  if (digits.length > places) {
    const up = digits[places] >= "5";
    digits = digits.slice(0, places);
    if (up) {
      digits = (BigInt(digits) + 1n).toString();
      if (digits.length > places) {
        digits = digits.slice(0, places);
        exponent++;
      }
    }
  }
  if (exponent > 99 || exponent < -99) {
    throw new Error(
      L(`大きすぎるか小さすぎます（1E-99〜9.99E+99）: ${typed}`, `Out of range (1E-99 to 9.99E+99): ${typed}`),
    );
  }

  digits = digits.padEnd(places, "0");
  if (parts[1] === "-") out[0] |= 8;
  out[1] = exponent & 0xff;
  for (let i = 0; i < places / 2; i++) out[2 + i] = (Number(digits[i * 2]) << 4) | Number(digits[i * 2 + 1]);
  return out;
}

/**
 * 入力された文字列を、本体の文字コードにする。
 * @param typed 引用符はあってもなくてもよい。\xNN は、そのコードの 1 バイトになる。
 * @returns 本体の文字コード。
 * @throws 本体にない文字があるとき。
 */
export function encodeString(typed: string): Uint8Array {
  let content = typed;
  const trimmed = typed.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    // 一覧の表示のまま（JSON の形）か、ただ引用符で囲んだだけのもの。
    try {
      content = String(JSON.parse(trimmed));
    } catch {
      content = trimmed.slice(1, -1);
    }
  }

  const out: number[] = [];
  for (let i = 0; i < content.length; i++) {
    const escape = /^\\x([0-9a-f]{2})/i.exec(content.slice(i, i + 4));
    if (escape) {
      out.push(parseInt(escape[1], 16));
      i += 3;
      continue;
    }
    const code = content.charCodeAt(i);
    if (code >= 0x20 && code < 0x7f) {
      out.push(code);
    } else if (code >= UNICODE_KANA_FIRST && code <= UNICODE_KANA_LAST) {
      out.push(KANA_FIRST + code - UNICODE_KANA_FIRST);
    } else if (content[i] === "¥") {
      out.push(YEN);
    } else {
      throw new Error(L(`本体にない文字です: ${content[i]}`, `Not a character of the machine: ${content[i]}`));
    }
  }
  return Uint8Array.from(out);
}

/**
 * 名前で、変数か配列の要素を探す。
 * @param variables 今の変数。
 * @param name S、B$、P(1) など。大文字と小文字、空白は問わない。
 * @returns 値と場所。なければ undefined。配列そのもの（P()）は見つからない。
 */
export function findVariable(
  variables: readonly BasicVariable[],
  name: string,
): { value: string; place?: Place } | undefined {
  const key = name.toUpperCase().replace(/\s+/g, "");
  const element = /^([A-Z][A-Z0-9]*[#$]?)(\(.+\))$/.exec(key);
  return element
    ? variables
        .find(v => v.kind === "array" && v.name === element[1] + "()")
        ?.elements?.find(e => e.index === element[2])
    : variables.find(v => v.kind !== "array" && v.name === key);
}

/**
 * 値を今の場所で書き換えるためのバイトを作る。
 * @param place 今の値のある場所。
 * @param typed 入力された値。
 * @returns 場所と同じ長さのバイト。
 * @throws 値の間違いか、文字列の長さが今と違うとき。長さが変わると、後ろの文字列を全部ずらすことになる。
 */
export function encodeValue(place: Place, typed: string): Uint8Array {
  if (place.type !== "string") return encodeNumber(typed, place.type === "double");
  const bytes = encodeString(typed);
  if (bytes.length !== place.length) {
    throw new Error(
      L(
        `文字列は同じ長さだけ書き換えられます（今は ${place.length} 文字、入力は ${bytes.length} 文字）。`,
        `A string can only be changed to one of the same length (it has ${place.length} characters, ${bytes.length} were entered).`,
      ),
    );
  }
  return bytes;
}

// ---- ブロックの並び ----

/** RAM に並んでいるブロック 1 つ。 */
export interface Block {
  /** 名前と拡張子（「TEXT    BAS」）。後ろの空白は除く。 */
  readonly name: string;
  /** 先頭のアドレス。 */
  readonly address: number;
  /** ブロックの大きさ。次のブロックはこの分だけ後ろにある。 */
  readonly size: number;
  /** 使っているバイト数。ヘッダを含む。 */
  readonly used: number;
}

/**
 * 内蔵 RAM に並んでいるブロックをたどる。
 * @param read メモリを読む関数。アドレスとバイト数を受け取る。
 * @param internalKB 内蔵 RAM の大きさ（KB）。
 * @returns 下のアドレスからの順。ブロックの形でない所に来たら、そこまで。
 */
export async function readChain(
  read: (address: number, length: number) => Promise<Uint8Array>,
  internalKB: number,
): Promise<Block[]> {
  const blocks: Block[] = [];
  let at = RAM_END - internalKB * 1024 + 0x18;
  // 壊れた並びをたどり続けないように、64 個で打ち切る。
  for (let n = 0; n < 64 && at < RAM_END - BLOCK_HEADER; n++) {
    const header = await read(at, 0x1c);
    if (header[0] !== BLOCK_MARK) break;
    const size = le3(header, 0x11);
    const used = le3(header, 0x16);
    if (size < used || used < 0x1c || at + size > RAM_END) break;
    blocks.push({ name: text(header.subarray(1, 13)).trim(), address: at, size, used });
    at += size;
  }
  return blocks;
}

// ---- ソースと CE-140F ----

/**
 * ソースを、CE-140F から LOAD するときのバイトにする。行末は CR LF、タブは空白、半角カナは A1h〜DFh、
 * 「¥」は 5Ch にする。LOAD は空の行で終わってしまうので、空の行は除く。行番号のない行も除く。
 * @param source プログラムのソース。
 * @returns bytes はファイルの中身、unsupported は本体にないので省いた文字（同じ文字は 1 つ）、
 *   skipped は行番号がないので省いた行の数。
 */
export function encodeSource(source: string): { bytes: Buffer; unsupported: string; skipped: number } {
  const out: number[] = [];
  let unsupported = "";
  let skipped = 0;
  // 先頭の BOM を除き、改行を LF にそろえてから分ける。
  const lines = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    if (line.trim() === "") continue;
    if (!/^\s*\d/.test(line)) {
      skipped++;
      continue;
    }
    for (const character of line) {
      const code = character.codePointAt(0)!;
      if (code === 9) {
        out.push(0x20);
      } else if (code >= 0x20 && code < 0x7f) {
        out.push(code);
      } else if (code >= UNICODE_KANA_FIRST && code <= UNICODE_KANA_LAST) {
        out.push(KANA_FIRST + code - UNICODE_KANA_FIRST);
      } else if (character === "¥") {
        out.push(YEN);
      } else if (!unsupported.includes(character)) {
        unsupported += character;
      }
    }
    out.push(0x0d, 0x0a);
  }
  return { bytes: Buffer.from(out), unsupported, skipped };
}

/**
 * ソースの各行の、先頭の行番号を調べる。
 * @param source プログラムのソース。
 * @returns ソースの行と同じ並び。行番号のない行は undefined。
 */
export function sourceLineNumbers(source: string): Array<number | undefined> {
  return source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => {
      const number = /^\s*(\d+)/.exec(line);
      return number ? Number(number[1]) : undefined;
    });
}

/**
 * PC のファイル名から、CE-140F で使える 8.3 形式の名前を作る。
 * @param fileName PC のファイル名。
 * @returns A〜Z、0〜9、_、- の 8 文字までに「.BAS」を付けた名前。使える文字がなければ「PROGRAM.BAS」。
 */
export function driveName(fileName: string): string {
  /**
   * CE-140F の名前に使える文字だけを残す。
   * @param name もとの名前。
   * @param max 残す文字の数の上限。
   * @returns 大文字にした名前。使える文字がなければ空。
   */
  const keep = (name: string, max: number): string =>
    name
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "")
      .slice(0, max);
  const dot = fileName.lastIndexOf(".");
  const stem = keep(dot > 0 ? fileName.slice(0, dot) : fileName, 8) || "PROGRAM";
  return `${stem}.BAS`;
}
