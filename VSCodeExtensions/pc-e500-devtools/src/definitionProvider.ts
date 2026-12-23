// アセンブリのソースの「定義へ移動」（Ctrl+クリック、F12）と、ソースで使える名前の一覧。
import * as path from "node:path";
import * as vscode from "vscode";
import { AsmHost, AsmOptions } from "./asm/assembler";
import { Definition, definitionAt, definitions } from "./asm/definition";
import { samePath } from "./samePath";

/** ワークスペースで探すソース。 */
const SOURCES = "**/*.{asm,inc,e500asm}";
/** ファイルを INCLUDE しているソースの名前を、覚えておく時間（ミリ秒）。 */
const KEEP = 5000;

/** ソースで使える名前を集める。ソースとその INCLUDE 先、それにワークスペースでそれを INCLUDE しているソースの定義。 */
export class AsmNames {
  /** INCLUDE しているソースの名前。文書の URI → 調べ始めた時刻（ミリ秒）と、その結果。 */
  private readonly kept = new Map<string, { at: number; names: Promise<Map<string, Definition[]>> }>();

  /**
   * @param fileHost ディスクのファイルの読み方。
   * @param settings ファイルごとの設定（INCLUDE を探すフォルダ）を返す関数。
   */
  constructor(
    private readonly fileHost: AsmHost,
    private readonly settings: (resource: vscode.Uri) => Pick<AsmOptions, "includeDirectories">,
  ) {}

  /**
   * 名前を調べるための設定を作る。エディタで開いているファイルは、未保存の中身を使う。
   * @param document 調べている文書。ファイルでなくてもよい。
   * @param resource 設定を読むファイル。省くと document。
   * @returns アセンブルの設定。
   */
  options(document: vscode.TextDocument, resource: vscode.Uri = document.uri): AsmOptions {
    return {
      host: {
        readText: file =>
          vscode.workspace.textDocuments
            .find(opened => (opened === document || opened.uri.scheme === "file") && samePath(file, opened.uri.fsPath))
            ?.getText() ?? this.fileHost.readText(file),
        readBinary: file => this.fileHost.readBinary(file),
      },
      ...this.settings(resource),
    };
  }

  /**
   * この文書を INCLUDE しているソースの定義を返す。INCLUDE されるファイルは、する側の名前も使うため。
   * 探すのに時間がかかるので、しばらく覚えておく。
   * @param document 文書。
   * @param token 取り消しの知らせ。
   * @returns 大文字の名前 → 定義の場所。保存していない文書なら空。
   */
  includers(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<Map<string, Definition[]>> {
    if (document.uri.scheme !== "file") return Promise.resolve(new Map());
    const key = document.uri.toString();
    const kept = this.kept.get(key);
    if (kept && Date.now() - kept.at < KEEP) return kept.names;
    const names = this.search(document, token);
    this.kept.set(key, { at: Date.now(), names });
    return names;
  }

  /**
   * ワークスペースから、この文書を INCLUDE しているソースを探し、その定義を集める。
   * @param document 文書。
   * @param token 取り消しの知らせ。途中でやめたときは、結果を覚えておかない。
   * @returns 大文字の名前 → 定義の場所（同じ場所は 1 つにまとめる）。
   */
  private async search(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<Map<string, Definition[]>> {
    const file = path.resolve(document.uri.fsPath).toLowerCase();
    const all = new Map<string, Definition[]>();
    for (const uri of await vscode.workspace.findFiles(SOURCES, "**/node_modules/**", 500)) {
      if (token.isCancellationRequested) {
        this.kept.delete(document.uri.toString());
        break;
      }
      if (samePath(uri.fsPath, file)) continue;
      // 読んだファイルの中にこの文書があれば、（直接でなくても）INCLUDE している。
      const seen = new Set<string>();
      const names = definitions(uri.fsPath, this.options(document, uri), new Map(), seen);
      if (!seen.has(file)) continue;
      for (const [name, places] of names) {
        const list = all.get(name) ?? [];
        for (const place of places) {
          if (!list.some(known => known.line === place.line && samePath(known.file, place.file))) list.push(place);
        }
        all.set(name, list);
      }
    }
    return all;
  }

  /**
   * ソースで使えるすべての名前を返す。同じ名前では、ソース自身とその INCLUDE 先の定義を使う。
   * @param document ソース。
   * @param token 取り消しの知らせ。
   * @returns 大文字の名前 → 定義の場所。
   */
  async all(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<Map<string, Definition[]>> {
    return new Map([
      ...(await this.includers(document, token)),
      ...definitions(document.uri.fsPath, this.options(document)),
    ]);
  }
}

/** 定義の場所を VS Code に渡す。 */
export class AsmDefinitionProvider implements vscode.DefinitionProvider {
  /** @param names ソースで使える名前の一覧。 */
  constructor(private readonly names: AsmNames) {}

  /**
   * カーソルの下の名前の定義か、INCLUDE のファイルを返す。
   * @param document ソース。
   * @param position カーソルの位置。
   * @param token 取り消しの知らせ。
   * @returns 定義の場所。同じ名前が複数あれば、すべて。なければ空。
   */
  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.LocationLink[]> {
    const file = document.uri.fsPath;
    const found = definitionAt(file, position.line, position.character, this.names.options(document));
    if (!found) return [];
    let targets: Definition[] = found.targets;
    // ソースにも INCLUDE 先にもなければ、このファイルを INCLUDE しているソースを見る。
    if (targets.length === 0 && found.name) {
      targets = (await this.names.includers(document, token)).get(found.name.toUpperCase()) ?? [];
    }
    const origin = new vscode.Range(position.line, found.at.start, position.line, found.at.end);
    return targets.map(target => ({
      originSelectionRange: origin,
      targetUri: samePath(target.file, file) ? document.uri : vscode.Uri.file(target.file),
      targetRange: new vscode.Range(target.line, target.start, target.line, target.end),
      targetSelectionRange: new vscode.Range(target.line, target.start, target.line, target.end),
    }));
  }
}
