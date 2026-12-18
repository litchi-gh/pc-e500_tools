// e500 help の中身。エディターの説明（ホバー）と同じ内容を、ふつうの文字にして返す（例: e500 help MV）。
import { DIRECTIVE_INFO, formLines, INSTRUCTIONS, legend } from "../asm/instructions";
import { OPERATIONS, REGISTERS } from "../asm/hover";
import { COMMANDS, commandLines, DEVICES, ENTRIES, ARGUMENTS, ERRORS, FILE_COMMANDS, FILE_ERRORS } from "../asm/iocs";
import { BASIC_HELP, forms, keywordOf, notes } from "../basic/help";
import * as fs from "node:fs";
import * as path from "node:path";
import { L } from "../l10n";
import { extensionRoot } from "./options";

/**
 * 数をアセンブラの 16 進（$0A）で書く。
 * @param value 0 以上の数。
 * @returns $ と、2 桁以上の大文字の 16 進。
 */
const hex = (value: number): string => "$" + value.toString(16).toUpperCase().padStart(2, "0");

/** INCLUDE ファイルが定義する名前 1 つ。 */
export interface IncludeName {
  /** ラベルか EQU の名前（ファイルに書かれたとおりの大文字、小文字）。 */
  readonly name: string;
  /** 定義しているファイルの名前（フォルダなし）。 */
  readonly file: string;
  /** 説明の行。直前のコメント（ラベルだけ）、定義の中身、ほかのコメントで名前に触れている行の順。 */
  readonly lines: string[];
}

/**
 * 定義の中身と、その行のコメントを返す。
 * @param equ 「名前 EQU 値 ; 説明」の行を分けたもの。EQU の行でなければ null。
 * @param label 「名前: DB … ; 説明」の行を分けたもの。ラベルの行でなければ null。
 * @returns 「EQU 値  ; 説明」か「DB …  ; 説明」。データのないラベルでは undefined。
 */
function definitionText(equ: RegExpExecArray | null, label: RegExpExecArray | null): string | undefined {
  if (equ) return `EQU ${equ[2]}${equ[3] ? `  ; ${equ[3]}` : ""}`;
  if (label?.[2]) return `${label[2].trim()}${label[3] ? `  ; ${label[3]}` : ""}`;
  return undefined;
}

/**
 * INCLUDE ファイルが定義する名前と、その説明を集める。
 * iocs.inc は見ない（IOCS の名前は iocs.ts の表にもっと詳しい説明がある）。
 * @param folder INCLUDE ファイルのフォルダ。省略すると拡張の inc。
 * @returns ファイル名の順、ファイルの中では書かれている順。説明が何もないラベルは含めない。
 * @throws フォルダかファイルを読めないとき。
 */
export function includeNames(folder = path.join(extensionRoot, "inc")): IncludeName[] {
  const found: IncludeName[] = [];
  for (const file of fs
    .readdirSync(folder)
    .filter(f => f.endsWith(".inc") && f !== "iocs.inc")
    .sort()) {
    const source = fs.readFileSync(path.join(folder, file), "utf8").split(/\r?\n/);
    // コメントだけの行の文。ほかの行は undefined。
    const notes = source.map(l => /^\s*;\s?(.*)$/.exec(l)?.[1]);
    // いまの行のすぐ上に続いているコメント。
    let comment: string[] = [];
    source.forEach((line, i) => {
      const note = notes[i];
      if (note !== undefined) {
        comment.push(note);
        return;
      }
      // 「名前: DB … ; 説明」と「名前 EQU 値 ; 説明」。
      const label = /^([A-Za-z_]\w*):\s*(?:(D[BWPS]\b[^;]*))?(?:;\s*(.*))?/.exec(line);
      const equ = /^([A-Za-z_]\w*)\s+EQU\s+([^;]+?)\s*(?:;\s*(.*))?$/i.exec(line);
      const name = (equ ?? label)?.[1];
      if (name !== undefined) {
        // 同じファイルの、離れた所のコメントで、この名前に触れているもの。
        const said = notes.filter(
          (n): n is string => n !== undefined && new RegExp(`\\b${name}\\b`).test(n) && !comment.includes(n),
        );
        const value = definitionText(equ, label);
        // 説明が何もないラベルは、ルーチンの途中の飛び先なので載せない。
        if (value || comment.length > 0 || said.length > 0) {
          found.push({ name, file, lines: [...(equ ? [] : comment), ...(value ? [value] : []), ...said] });
        }
      }
      comment = [];
    });
  }
  return found;
}

/**
 * 1 つの語について分かることを全部返す。
 * 命令、疑似命令、レジスタ、IOCS の名前、INCLUDE ファイルの名前、BASIC のキーワードを順に調べ、当たったものをすべて並べる
 * （AND のように、命令でも BASIC の語でもあるものがある）。
 * @param word 調べる語。大文字と小文字は区別しない。疑似命令は先頭の . を付けてもよい。
 * @returns 説明の行。見出しは [命令] などの種類で始まり、続きは 2 文字下げる。知らない語なら空。
 */
export function lookup(word: string): string[] {
  const upper = word.toUpperCase();
  const lines: string[] = [];

  // 命令: 動作、書ける形、形の記号の意味、フラグ。
  const instruction = Object.hasOwn(INSTRUCTIONS, upper) ? INSTRUCTIONS[upper] : undefined;
  if (instruction) {
    lines.push(L(`[命令] ${upper}: ${instruction.ja}`, `[instruction] ${upper}: ${instruction.en}`));
    if (OPERATIONS[upper]) lines.push(`  ${OPERATIONS[upper]}`);
    lines.push(...formLines(upper).map(f => `  ${f}`));
    const symbols = legend(upper);
    if (symbols) lines.push(...symbols.split("\n").map(x => `  ${x}`));
    lines.push(L(`  フラグ: ${instruction.flags || "変わらない"}`, `  Flags: ${instruction.flags || "not changed"}`));
  }

  // 疑似命令とレジスタ。
  const bare = upper.replace(/^\./, "");
  if (Object.hasOwn(DIRECTIVE_INFO, bare)) {
    lines.push(
      L(
        `[疑似命令] ${DIRECTIVE_INFO[bare].form}: ${DIRECTIVE_INFO[bare].ja}`,
        `[directive] ${DIRECTIVE_INFO[bare].form}: ${DIRECTIVE_INFO[bare].en}`,
      ),
    );
  }
  if (Object.hasOwn(REGISTERS, upper)) {
    lines.push(L(`[レジスタ] ${upper}: ${REGISTERS[upper].ja}`, `[register] ${upper}: ${REGISTERS[upper].en}`));
  }

  // IOCS: 処理の番号、デバイス（その処理の一覧も）、エントリと引数とエラーの値。
  for (const c of [...COMMANDS, ...FILE_COMMANDS]) {
    if (c.constant === upper) {
      lines.push(`[IOCS] ${c.constant} EQU ${hex(c.number)}`, ...commandLines(c).map(x => `  ${x}`));
    }
  }
  for (const device of Object.values(DEVICES)) {
    if (device.constant === upper) {
      lines.push(
        `[IOCS] ${device.constant}: ${L(device.ja, device.en)}`,
        ...COMMANDS.filter(c => DEVICES[c.device] === device).map(
          c => `  ${c.constant} (${hex(c.number)}) ${L(c.ja, c.en)}`,
        ),
      );
    }
  }
  for (const n of [...ENTRIES, ...ARGUMENTS, ...ERRORS, ...FILE_ERRORS]) {
    if (n.constant === upper) lines.push(`[IOCS] ${n.constant} EQU ${hex(n.value)}: ${L(n.ja, n.en)}`);
  }
  for (const n of includeNames()) {
    if (n.name.toUpperCase() === upper) lines.push(`[${n.file}] ${n.name}`, ...n.lines.map(x => `  ${x}`));
  }

  // BASIC: 書ける形と説明。
  const keyword = keywordOf(upper);
  if (keyword) {
    const help = BASIC_HELP[keyword];
    lines.push(
      `[BASIC] ${keyword}`,
      ...forms(help).map(f => `  ${f}`),
      ...notes(help)
        .split("\n")
        .filter(x => x)
        .map(x => `  ${x}`),
    );
  }
  return lines;
}

/**
 * 調べられる語を種類ごとに返す（語を付けない e500 help の一覧）。
 * @returns [種類の名前, 語の並び] の並び。
 */
export function words(): Array<[string, string[]]> {
  return [
    [L("命令", "Instructions"), Object.keys(INSTRUCTIONS)],
    [L("疑似命令", "Directives"), Object.keys(DIRECTIVE_INFO)],
    [L("IOCS のデバイス", "IOCS devices"), Object.values(DEVICES).map(d => d.constant)],
    ["IOCS", COMMANDS.map(c => c.constant)],
    ["FCS", FILE_COMMANDS.map(c => c.constant)],
    ["INCLUDE", includeNames().map(n => n.name)],
    ["BASIC", Object.keys(BASIC_HELP)],
  ];
}
