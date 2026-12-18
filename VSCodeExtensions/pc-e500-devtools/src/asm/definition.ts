// アセンブリのソースの名前が、どこで定義されているかを探す。
// 定義はラベル（「名前:」）、定数（「名前 EQU」「名前 =」）、INCLUDE のファイル。
// 大文字と小文字は、アセンブラと同じく区別しない。
import * as path from "node:path";
import { AsmOptions, findFile } from "./assembler";
import { parseString, stripComment } from "./expression";

/** 1 行の中の桁の範囲。 */
export interface Span {
  /** 最初の文字の桁（0 から）。 */
  readonly start: number;
  /** 最後の文字の次の桁。 */
  readonly end: number;
}

/** 名前が定義されている場所。 */
export interface Definition extends Span {
  /** ファイルの絶対パス。 */
  readonly file: string;
  /** 行番号（0 から）。 */
  readonly line: number;
  /** 定義に書いてあるとおりの名前（大文字小文字もそのまま）。 */
  readonly name: string;
  /** 定数の式。ラベルにはない。 */
  readonly value?: string;
  /** 同じ行のコメント（; を除く）。なければ undefined。 */
  readonly comment?: string;
}

/**
 * 文字列を行に分ける。改行は CRLF、CR、LF のどれでもよい。
 * @param text ファイルの中身。
 * @returns 改行を除いた行。
 */
const splitLines = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");

/**
 * 行からコメントを除く。
 * @param line 1 行。
 * @returns コメントを除いた行。文字列をまだ打っている途中（引用符が閉じていない）なら行の全体。
 */
function code(line: string): string {
  try {
    return stripComment(line);
  } catch {
    return line;
  }
}

/**
 * INCLUDE か INCBIN の行から、ファイル名とその場所を取り出す。
 * @param line 1 行。
 * @param directive 探す疑似命令。
 * @returns ファイル名と、引用符を含む範囲。その疑似命令の行でないか、文字列として読めなければ undefined。
 */
export function fileNameAt(line: string, directive: "INCLUDE" | "INCBIN"): (Span & { name: string }) | undefined {
  const m = /^\s*(?:[A-Za-z_.][A-Za-z_0-9.]*\s*:\s*)?\.?(INCLUDE|INCBIN)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/i.exec(
    code(line),
  );
  if (!m || m[1].toUpperCase() !== directive) return undefined;
  const start = m[0].length - m[2].length;
  try {
    return { name: parseString(m[2]), start, end: m[0].length };
  } catch {
    return undefined;
  }
}

/**
 * 行が定義しているラベルか定数を取り出す。
 * @param line 1 行。
 * @returns 名前とその範囲、定数なら式、コメント。何も定義していなければ undefined。
 */
function definedName(line: string): (Span & { name: string; value?: string; comment?: string }) | undefined {
  const text = code(line);
  const m = /^(\s*)([A-Za-z_.][A-Za-z_0-9.]*)(?:\s*:|\s+(?:\.?EQU\b|=)\s*(.*))/is.exec(text);
  if (!m) return undefined;
  const comment = line
    .slice(text.length)
    .replace(/^;+\s*/, "")
    .trim();
  return {
    name: m[2],
    start: m[1].length,
    end: m[1].length + m[2].length,
    value: m[3]?.trim(),
    comment: comment || undefined,
  };
}

/**
 * 行のある桁にある名前を返す。コメント、文字列、数（$BED00、&HBED00）の中は名前とみなさない。
 * @param line 1 行。
 * @param column 桁（0 から）。名前のすぐ後ろも名前の上とみなす。
 * @returns 名前とその範囲。なければ undefined。
 */
export function nameAt(line: string, column: number): (Span & { name: string }) | undefined {
  const text = code(line);
  // 前から順に、文字列、数（前置きのあるもの、数字で始まるもの）、名前に切り分ける。
  for (const m of text.matchAll(
    /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[$&]H?[0-9A-Fa-f]+(?![A-Za-z_0-9.])|[0-9][A-Za-z_0-9]*|[A-Za-z_.][A-Za-z_0-9.]*/g,
  )) {
    const start = m.index;
    const end = start + m[0].length;
    if (column < start) return undefined;
    if (column <= end && /^[A-Za-z_.]/.test(m[0])) return { name: m[0], start, end };
    if (column < end) return undefined;
  }
  return undefined;
}

/**
 * ファイルと、それが INCLUDE するファイルの定義を集める。
 * @param file ファイルのパス。
 * @param options ファイルの読み方（host）と、INCLUDE を探すフォルダ。
 * @param found 見つけた定義を足していく先。
 * @param seen もう読んだファイル（小文字にした絶対パス）。循環した INCLUDE を止め、64 個で打ち切る。
 * @returns 大文字にした名前 → 定義の場所（見つけた順）。found と同じもの。
 */
export function definitions(
  file: string,
  options: AsmOptions,
  found = new Map<string, Definition[]>(),
  seen = new Set<string>(),
): Map<string, Definition[]> {
  const key = path.resolve(file).toLowerCase();
  const text = seen.has(key) || seen.size >= 64 ? undefined : options.host?.readText(file);
  if (text === undefined) return found;
  seen.add(key);
  splitLines(text).forEach((line, n) => {
    const name = definedName(line);
    if (name) {
      const list = found.get(name.name.toUpperCase()) ?? [];
      list.push({ file: path.resolve(file), line: n, ...name });
      found.set(name.name.toUpperCase(), list);
    }
    const include = fileNameAt(line, "INCLUDE");
    const included = include && findFile(include.name, file, options);
    if (included) definitions(included, options, found, seen);
  });
  return found;
}

/**
 * ソースのある場所が何を指しているかを調べる。
 * @param file ソースのパス。
 * @param line 行番号（0 から）。
 * @param column 桁（0 から）。
 * @param options ファイルの読み方（host）と、INCLUDE を探すフォルダ。
 * @returns at：その場所の名前かファイル名の範囲。name：名前（INCLUDE のファイル名の上なら省く）。
 *   targets：定義の場所（ファイルにも INCLUDE 先にもなければ空）。指すものがなければ undefined。
 */
export function definitionAt(
  file: string,
  line: number,
  column: number,
  options: AsmOptions,
): { at: Span; name?: string; targets: Definition[] } | undefined {
  const text = options.host?.readText(file);
  const source = text === undefined ? undefined : splitLines(text)[line];
  if (source === undefined) return undefined;
  const include = fileNameAt(source, "INCLUDE");
  if (include && column >= include.start && column <= include.end) {
    const target = findFile(include.name, file, options);
    return { at: include, targets: target ? [{ file: target, line: 0, start: 0, end: 0, name: include.name }] : [] };
  }
  const name = nameAt(source, column);
  if (!name) return undefined;
  return { at: name, name: name.name, targets: definitions(file, options).get(name.name.toUpperCase()) ?? [] };
}
