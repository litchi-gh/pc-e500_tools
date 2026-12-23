// BASIC のプログラムの候補と説明を VS Code に渡す。中身は completion.ts と help.ts が作る。
import * as vscode from "vscode";
import { L } from "../l10n";
import { basicContext, basicNames, basicWordAt, isTargetPlace, keywordsFor } from "./completion";
import { BASIC_HELP, forms, keywordOf, notes } from "./help";

/**
 * キーワードの書き方と説明を Markdown にする。
 * @param keyword BASIC_HELP にあるキーワード（大文字）。
 * @returns 書き方のコードと、その下に説明を並べたもの。
 */
export function keywordMarkdown(keyword: string): vscode.MarkdownString {
  const help = BASIC_HELP[keyword];
  const doc = new vscode.MarkdownString();
  doc.appendCodeblock(forms(help).join("\n"), "pc-e500-basic");
  // 説明の中の「*」が Markdown の強調にならないようにする。
  doc.appendMarkdown("\n\n" + notes(help).replace(/\*/g, "\\*"));
  return doc;
}

/**
 * Markdown のコードの印を取る。候補の名前の横の説明は、Markdown ではなくただの文字で出るため。
 * @param text 説明の文。
 * @returns 「`」を除いた文。
 */
const plain = (text: string): string => text.replace(/`/g, "");

/** BASIC の候補。キーワード、プログラムの変数、分岐先の行番号とラベルを出す。 */
export class BasicCompletionProvider implements vscode.CompletionItemProvider {
  /** 打つと候補の一覧を開く文字。「*」はラベル、空白は GOTO などの後の行番号のため。 */
  static readonly triggers = ["*", " "];

  /**
   * カーソルの位置に入る候補を返す。
   * @param document 編集中のプログラム。
   * @param position カーソルの位置。
   * @param _token 使わない。
   * @param context 一覧が開いたきっかけ。
   * @returns 候補の一覧。文字列や注釈の中など、何も出さない所では空。
   */
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
    context: vscode.CompletionContext,
  ): vscode.CompletionItem[] {
    const where = basicContext(document.lineAt(position.line).text.slice(0, position.character));
    if (!where) return [];
    // 空白を打つたびに開かないように、文字をきっかけに開くのは分岐先の所だけにする。
    if (where.kind !== "target" && context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter) return [];

    const names = basicNames(document.getText());
    const range = new vscode.Range(position.line, where.start, position.line, position.character);
    // 小文字で打ち始めていたら、キーワードも小文字で出す。
    const lower =
      where.prefix !== "" && where.prefix === where.prefix.toLowerCase() && where.prefix !== where.prefix.toUpperCase();

    const items: vscode.CompletionItem[] = [];
    /**
     * 候補を 1 つ足す。
     * @param label 候補の名前。そのまま入力される。
     * @param description 名前の横に出す短い説明。
     * @param kind アイコンの種類。
     * @param sort 並べる順の組。小さいものほど上に出て、同じ組の中は名前の順。
     * @param documentation 選んだときに出す詳しい説明。
     */
    const add = (
      label: string,
      description: string,
      kind: vscode.CompletionItemKind,
      sort: string,
      documentation?: vscode.MarkdownString,
    ): void => {
      const item = new vscode.CompletionItem({ label, description }, kind);
      item.range = range;
      item.filterText = label;
      item.sortText = sort + label;
      item.documentation = documentation;
      items.push(item);
    };

    // 分岐先: ラベル、行番号の順。
    if (where.kind === "target") {
      for (const [name, line] of names.labels) {
        add("*" + name, L(`${line + 1} 行目`, `row ${line + 1}`), vscode.CompletionItemKind.Reference, "1");
      }
      for (const [number, text] of names.lines) {
        // 文字の順に並べても番号の順になるように、5 桁にそろえる。
        add(String(number), text, vscode.CompletionItemKind.Value, "2" + String(number).padStart(5, "0"));
      }
      // THEN と ELSE の後には文も書けるので、キーワードへ続ける。
      if (
        where.prefix !== "" ||
        !/(?:THEN|ELSE)\s*$/i.test(document.lineAt(position.line).text.slice(0, where.start))
      ) {
        return items;
      }
    }

    // キーワード: 文の始まりなら文、途中なら関数や演算子など。
    const kinds = where.kind === "value" ? (["value"] as const) : (["statement"] as const);
    for (const kind of kinds) {
      for (const keyword of keywordsFor(kind)) {
        const help = BASIC_HELP[keyword];
        add(
          lower ? keyword.toLowerCase() : keyword,
          plain(L(help.ja, help.en)),
          kind === "statement" || !help.kinds.includes("function")
            ? vscode.CompletionItemKind.Keyword
            : vscode.CompletionItemKind.Function,
          kind === "statement" ? "3" : "4",
          keywordMarkdown(keyword),
        );
      }
    }

    // 変数。文の途中ではキーワードより上、文の始まりでは下に出す。
    for (const variable of names.variables) {
      // 打っている途中の語も変数として拾われているので、除く。
      if (variable.replace(/\($/, "") === where.prefix.toUpperCase()) continue;
      add(
        variable.replace(/\($/, ""),
        variableDescription(variable),
        vscode.CompletionItemKind.Variable,
        where.kind === "value" ? "3" : "4",
      );
    }
    return items;
  }
}

/**
 * 変数の種類を、候補の横に出す言葉にする。
 * @param variable basicNames の返す変数の名前（"A"、"B$"、"T("）。
 * @returns 「配列」「文字列の変数」「変数」のどれか。
 */
function variableDescription(variable: string): string {
  if (variable.endsWith("(")) return L("配列", "Array");
  if (variable.includes("$")) return L("文字列の変数", "String variable");
  return L("変数", "Variable");
}

/** BASIC の説明。キーワードの書き方と、GOTO などの行き先の行を出す。 */
export class BasicHoverProvider implements vscode.HoverProvider {
  /**
   * マウスの下の語の説明を返す。
   * @param document 表示しているプログラム。
   * @param position マウスの位置。
   * @returns 説明。キーワードでも分岐先でもなければ undefined。
   */
  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const at = basicWordAt(document.lineAt(position.line).text, position.character);
    if (!at) return undefined;
    const range = new vscode.Range(position.line, at.start, position.line, at.end);
    const keyword = keywordOf(at.word);
    if (keyword) return new vscode.Hover(keywordMarkdown(keyword), range);

    // 分岐先の行番号かラベルなら、行き先の行を見せる。
    if (!isTargetPlace(at.ahead)) return undefined;
    const names = basicNames(document.getText());
    let text: string | undefined;
    if (/^\d+$/.test(at.word)) {
      const line = names.lines.get(Number(at.word));
      text = line === undefined ? undefined : `${Number(at.word)} ${line}`;
    } else if (at.word.startsWith("*")) {
      const line = names.labels.get(at.word.slice(1).toUpperCase());
      text = line === undefined ? undefined : document.lineAt(line).text;
    }
    return text === undefined
      ? undefined
      : new vscode.Hover(new vscode.MarkdownString().appendCodeblock(text, "pc-e500-basic"), range);
  }
}
