// アセンブリのソースを入力しているときの候補の一覧：命令、レジスタ、シンボル、IOCS の番号、ファイル名。
// どこで何を入力できるかは asm/completion.ts が決める。
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { CompletionContext, completionContext } from "./asm/completion";
import { Definition } from "./asm/definition";
import { callsFcs, Command, commandsOf, deviceBefore, FILE_COMMANDS, wantsCommand } from "./asm/iocs";
import { DIRECTIVE_INFO, INSTRUCTIONS } from "./asm/instructions";
import { commandMarkdown, directiveMarkdown, instructionMarkdown } from "./asmHover";
import { ownIncludeFolder } from "./emu/config";
import { registerText } from "./asm/hover";
import { AsmNames } from "./definitionProvider";
import { L } from "./l10n";
import { samePath } from "./samePath";

/** 分岐の命令。オペランドはまずラベルなので、ラベルを先に並べる。 */
const BRANCHES = /^(JP|JR|CALL)/;

/**
 * 1 バイトの数を、$ を付けた 2 桁の 16 進にする。
 * @param n 数（0〜255）。
 * @returns 「$0F」のような文字列。
 */
const hexByte = (n: number): string => "$" + n.toString(16).toUpperCase().padStart(2, "0");

/** アセンブリのソースの候補を VS Code に渡す。 */
export class AsmCompletionProvider implements vscode.CompletionItemProvider {
  /** 打つと候補の一覧が開く文字（空白で開くのは、命令の後ろだけ）。 */
  static readonly triggers = [" ", ",", "(", "[", '"'];

  /** @param names ソースで使える名前の一覧。 */
  constructor(private readonly names: AsmNames) {}

  /**
   * カーソルの場所の候補を返す。
   * @param document ソース。
   * @param position カーソルの位置。
   * @param token 取り消しの知らせ。
   * @param context 一覧を開いたきっかけ。
   * @returns 候補。出すものがなければ空。
   */
  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    context: vscode.CompletionContext,
  ): Promise<vscode.CompletionItem[]> {
    const before = document.lineAt(position.line).text.slice(0, position.character);
    const files = includeFiles(document, position, before);
    if (files) return files;
    const where = completionContext(before);
    if (!where) return [];
    // 字下げの空白を打っているだけのときは、命令の一覧を開かない。
    if (where.kind !== "operand" && context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter) return [];

    const list = new ItemList(new vscode.Range(position.line, where.start, position.line, position.character), where);
    if (where.kind === "equ") {
      list.addDirective("EQU");
      return list.items;
    }
    if (where.kind === "op") {
      list.addOperations();
      return list.items;
    }

    // 分岐ではラベル、ほかの命令ではレジスタと定数を先に並べる。
    const branch = BRANCHES.test(where.op ?? "");
    const calls = wantsCommand(before) ? commandsFor(document, position.line) : [];
    for (const call of calls) list.addCommand(call);
    for (const register of where.registers) {
      list.add(list.cased(register), vscode.CompletionItemKind.Variable, branch ? "3" : "1", registerText(register));
    }
    const listed = new Set(calls.map(call => call.constant));
    for (const places of (await this.names.all(document, token)).values()) {
      const definition = places[0];
      if (!listed.has(definition.name.toUpperCase())) list.addName(definition, document, branch);
    }
    return list.items;
  }
}

/** 候補の一覧。 */
class ItemList {
  /** 候補。 */
  readonly items: vscode.CompletionItem[] = [];
  /** 小文字で入力しているかどうか。命令とレジスタの候補を、それに合わせる。 */
  private readonly lower: boolean;

  /**
   * @param range 候補で置き換える範囲（入力中の語）。
   * @param where カーソルの場所に入力できるもの。
   */
  constructor(
    private readonly range: vscode.Range,
    { prefix }: CompletionContext,
  ) {
    this.lower = prefix !== "" && prefix === prefix.toLowerCase() && prefix !== prefix.toUpperCase();
  }

  /**
   * 大文字小文字を、入力中の語に合わせる。
   * @param s 大文字の語。
   * @returns 小文字で入力していれば小文字、ほかは大文字。
   */
  cased(s: string): string {
    return this.lower ? s.toLowerCase() : s;
  }

  /**
   * 候補を 1 つ足す。
   * @param label 表示し、入力する語。
   * @param kind アイコンの種類。
   * @param sort 並べ替えの組（文字列の順に並ぶ。同じ組の中は label の順）。
   * @param detail 一覧に出す説明。
   * @param documentation 選んでいるときに出す説明。
   */
  add(
    label: string,
    kind: vscode.CompletionItemKind,
    sort: string,
    detail: string,
    documentation?: vscode.MarkdownString,
  ): void {
    // description に入れた説明は、選んでいる行だけでなく、一覧のすべての行に出る。
    const item = new vscode.CompletionItem({ label, description: detail }, kind);
    item.range = this.range;
    item.filterText = label;
    item.sortText = sort + label;
    item.documentation = documentation;
    this.items.push(item);
  }

  /**
   * 疑似命令を足す。
   * @param name 疑似命令（大文字）。
   */
  addDirective(name: string): void {
    const { ja, en } = DIRECTIVE_INFO[name];
    this.add(this.cased(name), vscode.CompletionItemKind.Keyword, "2", L(ja, en), directiveMarkdown(name));
  }

  /** すべての命令と疑似命令を足す。EQU は名前の後ろに書くものなので除く。 */
  addOperations(): void {
    for (const [name, { ja, en }] of Object.entries(INSTRUCTIONS)) {
      this.add(this.cased(name), vscode.CompletionItemKind.Function, "1", L(ja, en), instructionMarkdown(name));
    }
    for (const name of Object.keys(DIRECTIVE_INFO)) {
      if (name !== "EQU") this.addDirective(name);
    }
  }

  /**
   * IOCS か FCS の番号を足す。デバイスの決まったものを、どのデバイスにもあるものより先に並べる。
   * @param call 呼び出し。
   */
  addCommand(call: Command): void {
    this.add(
      call.constant,
      vscode.CompletionItemKind.EnumMember,
      call.device < 0 ? "0b" : "0a",
      `${hexByte(call.number)} ${L(call.ja, call.en)}`,
      commandMarkdown(call),
    );
  }

  /**
   * プログラムのラベルか定数を足す。
   * @param definition 定義。
   * @param document 入力しているソース。定義が同じファイルなら、ファイル名を省く。
   * @param branch 分岐の行き先かどうか。分岐ではラベル、ほかでは定数を先に並べる。
   */
  addName(definition: Definition, document: vscode.TextDocument, branch: boolean): void {
    const { file, line, name, value, comment } = definition;
    const documentation = comment ? new vscode.MarkdownString().appendText(comment) : undefined;
    if (value !== undefined) {
      this.add(name, vscode.CompletionItemKind.Constant, branch ? "2b" : "2a", `= ${value}`, documentation);
      return;
    }
    const here = samePath(file, document.uri.fsPath);
    const at = here ? L(`${line + 1} 行`, `line ${line + 1}`) : `${path.basename(file)}:${line + 1}`;
    const detail = L(`ラベル（${at}）`, `Label (${at})`);
    this.add(name, vscode.CompletionItemKind.Reference, branch ? "2a" : "2b", detail, documentation);
  }
}

/**
 * 「MV IL,」の後ろに書ける、IOCS か FCS の番号を返す。
 * @param document ソース。
 * @param line カーソルの行番号（0 から）。
 * @returns 後ろで FCS を呼んでいれば FCS のもの。ほかは IOCS のもので、前の行からデバイスが分かれば絞る。
 */
function commandsFor(document: vscode.TextDocument, line: number): readonly Command[] {
  const lines = Array.from({ length: document.lineCount }, (_, n) => document.lineAt(n).text);
  return callsFcs(lines, line) ? FILE_COMMANDS : commandsOf(deviceBefore(lines, line));
}

/**
 * INCLUDE と INCBIN のファイル名の候補を作る。INCLUDE ではソースのそばと拡張に付いているソース、
 * INCBIN ではソースのそばの画像やデータを出す。
 * @param document ソース。
 * @param position カーソルの位置。
 * @param before カーソルまでの行。
 * @returns 候補。ファイル名を書く場所でないか、保存していないソースなら undefined。
 */
function includeFiles(
  document: vscode.TextDocument,
  position: vscode.Position,
  before: string,
): vscode.CompletionItem[] | undefined {
  const match = /^\s*(?:[A-Za-z_.][\w.]*\s*:)?\s*\.?(INCLUDE|INCBIN)\s+(["'])([^"']*)$/i.exec(before);
  if (!match || document.uri.scheme !== "file") return undefined;
  const typed = match[3];
  // もう打ってあるフォルダ（最後の / か \ まで）
  const folder = typed.slice(0, Math.max(typed.lastIndexOf("/"), typed.lastIndexOf("\\")) + 1);
  const include = match[1].toUpperCase() === "INCLUDE";
  const range = new vscode.Range(
    position.line,
    position.character - (typed.length - folder.length),
    position.line,
    position.character,
  );

  const items: vscode.CompletionItem[] = [];
  const seen = new Set<string>(); // もう出した名前（小文字）。ソースのそばのものを優先する
  /** フォルダの中身を候補に足す。own は、拡張に付いているソースのフォルダかどうか。 */
  const list = (directory: string, own: boolean): void => {
    for (const entry of readFolder(directory)) {
      const file = path.join(directory, entry.name);
      if (seen.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !fitsDirective(entry.name, include)) continue;
      if (samePath(file, document.uri.fsPath)) continue;
      seen.add(entry.name.toLowerCase());

      const item = new vscode.CompletionItem(
        { label: entry.name, description: own ? firstComment(file) : "" },
        entry.isDirectory() ? vscode.CompletionItemKind.Folder : vscode.CompletionItemKind.File,
      );
      item.insertText = entry.isDirectory() ? entry.name + "/" : entry.name;
      item.range = range;
      item.sortText = (own ? "2" : "1") + entry.name;
      items.push(item);
    }
  };
  // Windows の区切りの \ も、ほかの OS で開けるようにする（findFile と同じ）。
  list(path.join(path.dirname(document.uri.fsPath), path.sep === "/" ? folder.replace(/\\/g, "/") : folder), false);
  if (include && folder === "" && ownIncludeFolder()) list(ownIncludeFolder(), true);
  return items;
}

/**
 * ファイルが疑似命令に合うかどうかを、拡張子で決める。
 * @param name ファイル名。
 * @param include INCLUDE なら true、INCBIN なら false。
 * @returns INCLUDE ではアセンブリのソース、INCBIN ではソースと文書のほかなら true。
 */
function fitsDirective(name: string, include: boolean): boolean {
  return include ? /\.(inc|asm|e500asm)$/i.test(name) : !/\.(asm|inc|e500asm|md|json|ts|js|ps1)$/i.test(name);
}

/**
 * フォルダの中身を読む。
 * @param folder フォルダのパス。
 * @returns ファイルとフォルダ。読めなければ空。
 */
function readFolder(folder: string): fs.Dirent[] {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * INCLUDE するファイルの、最初の行に書いてある説明を読む（「; 名前.inc: 説明」の説明）。
 * @param file ファイルのパス。
 * @returns 説明。ファイルが読めなければ ""。
 */
function firstComment(file: string): string {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r\n?|\n/, 1)[0]
      .replace(/^;\s*[\w.]+:\s*/, "");
  } catch {
    return "";
  }
}
