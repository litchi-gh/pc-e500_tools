// アセンブリのソースの語の上に出す説明（ホバー）。文は asm/ の表から作り、ここでは Markdown にする。
import * as path from "node:path";
import * as vscode from "vscode";
import { Definition } from "./asm/definition";
import { asmWordAt, OPERATIONS, registerText } from "./asm/hover";
import { Command, commandLines, commandNamed, commandsAt, literal } from "./asm/iocs";
import { DIRECTIVE_INFO, formLines, INSTRUCTIONS, legend } from "./asm/instructions";
import { AsmNames } from "./definitionProvider";
import { L } from "./l10n";
import { samePath } from "./samePath";

/**
 * Markdown の記号になる文字の前に \ を付ける。
 * @param s そのまま表示したい文。
 * @returns Markdown の文。
 */
const escape = (s: string): string => s.replace(/[\\[\]*_<>|]/g, "\\$&");

/**
 * 命令の説明を作る：何をするか、動作、使える形、変わるフラグ。
 * @param name 命令（大文字。INSTRUCTIONS にあるもの）。
 * @returns 説明。
 */
export function instructionMarkdown(name: string): vscode.MarkdownString {
  const i = INSTRUCTIONS[name];
  const doc = new vscode.MarkdownString();
  doc.appendMarkdown(escape(L(i.ja, i.en)));
  if (OPERATIONS[name]) doc.appendMarkdown(`  \n\`${OPERATIONS[name]}\``);
  doc.appendCodeblock(formLines(name).join("\n"), "pc-e500-asm");
  const notes = legend(name);
  if (notes) doc.appendMarkdown(`\n\n${notes.split("  \n").map(escape).join("  \n")}`);
  doc.appendMarkdown(`\n\n${L("フラグ", "Flags")}: ${i.flags || L("変わらない", "unchanged")}`);
  return doc;
}

/**
 * 疑似命令の説明を作る：何をするかと、書き方の例。
 * @param name 疑似命令（大文字。DIRECTIVE_INFO にあるもの）。
 * @returns 説明。
 */
export function directiveMarkdown(name: string): vscode.MarkdownString {
  const d = DIRECTIVE_INFO[name];
  const doc = new vscode.MarkdownString();
  doc.appendMarkdown(escape(L(d.ja, d.en)));
  doc.appendCodeblock(d.form, "pc-e500-asm");
  return doc;
}

/**
 * 1 バイトの数を、末尾に h を付けた 2 桁の 16 進にする。
 * @param n 数（0〜255）。
 * @returns 「0Fh」のような文字列。
 */
const hexByte = (n: number): string => n.toString(16).toUpperCase().padStart(2, "0") + "h";

/**
 * IOCS か FCS の呼び出しの説明を作る：定数、何をするか、引数、戻り値。
 * @param c 呼び出し。
 * @returns 説明。
 */
export function commandMarkdown(c: Command): vscode.MarkdownString {
  const doc = new vscode.MarkdownString();
  doc.appendCodeblock(`${c.constant} EQU $${hexByte(c.number).slice(0, 2)}`, "pc-e500-asm");
  doc.appendMarkdown(commandLines(c).map(escape).join("  \n"));
  return doc;
}

/** アセンブリのソースの説明を VS Code に渡す。 */
export class AsmHoverProvider implements vscode.HoverProvider {
  /** @param names ソースで使える名前の一覧。 */
  constructor(private readonly names: AsmNames) {}

  /**
   * カーソルの下の語の説明を返す。
   * @param document ソース。
   * @param position カーソルの位置。
   * @param token 取り消しの知らせ。
   * @returns 説明。説明するものがなければ undefined。
   */
  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Hover | undefined> {
    const text = document.lineAt(position.line).text;

    // CALLF IOCS の前の「MV IL,$42」の数。
    const number = /^\s*(?:[A-Za-z_.][\w.]*\s*:)?\s*MV\s+IL\s*,\s*([\w$&]+)/i.exec(text);
    if (number) {
      const end = number[0].length;
      const start = end - number[1].length;
      const value = literal(number[1]);
      if (value !== undefined && position.character >= start && position.character <= end) {
        return numberHover(document, new vscode.Range(position.line, start, position.line, end), value);
      }
    }

    const at = asmWordAt(text, position.character);
    if (!at) return undefined;
    const range = new vscode.Range(position.line, at.start, position.line, at.end);
    switch (at.kind) {
      case "instruction":
        return new vscode.Hover(instructionMarkdown(at.name), range);
      case "directive":
        return new vscode.Hover(directiveMarkdown(at.name), range);
      case "register":
        return new vscode.Hover(new vscode.MarkdownString(escape(`${at.name}: ${registerText(at.name)}`)), range);
    }

    // プログラムの名前：iocs.inc の定数なら呼び出しの説明、ほかは定義の内容と場所。
    const call = commandNamed(at.name);
    if (call) return new vscode.Hover(commandMarkdown(call), range);
    const definition = (await this.names.all(document, token)).get(at.name.toUpperCase())?.[0];
    return definition && new vscode.Hover(definitionMarkdown(definition, document), range);
  }
}

/**
 * 「MV IL,数」の数が表す呼び出しの説明を作る。
 * @param document ソース。
 * @param range 数の範囲。
 * @param value 数の値。
 * @returns 説明。8 行先までに CALLF がないか、その番号の呼び出しがなければ undefined。
 */
function numberHover(document: vscode.TextDocument, range: vscode.Range, value: number): vscode.Hover | undefined {
  const { line } = range.start;
  const lines = Array.from({ length: Math.min(document.lineCount, line + 9) }, (_, n) => document.lineAt(n).text);
  if (!lines.slice(line).some(code => /\bCALLF\b/i.test(code))) return undefined;
  const found = commandsAt(lines, line, value);
  return found.length === 0 ? undefined : new vscode.Hover(found.map(commandMarkdown), range);
}

/**
 * ラベルか定数の説明を作る：定義、その行のコメント、定義の場所。
 * @param definition 定義。
 * @param document 説明を出すソース。定義が同じファイルなら、ファイル名を省く。
 * @returns 説明。
 */
function definitionMarkdown(definition: Definition, document: vscode.TextDocument): vscode.MarkdownString {
  const { file, line, name, value, comment } = definition;
  const here = samePath(file, document.uri.fsPath);
  const doc = new vscode.MarkdownString();
  doc.appendCodeblock(value !== undefined ? `${name} EQU ${value}` : `${name}:`, "pc-e500-asm");
  if (comment) doc.appendText(comment + "\n\n");
  doc.appendText(here ? L(`${line + 1} 行`, `Line ${line + 1}`) : `${path.basename(file)}:${line + 1}`);
  return doc;
}
