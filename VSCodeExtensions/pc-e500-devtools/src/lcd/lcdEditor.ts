// .lcd と .pixels を、LCD の絵として見て描けるエディタ（カスタムエディタ）。INCBIN のファイル名のリンクもここにある。
import * as path from "node:path";
import * as vscode from "vscode";
import { AsmOptions, findFile } from "../asm/assembler";
import { fileNameAt } from "../asm/definition";
import { L } from "../l10n";
import { LcdFiles, LcdPicture } from "./lcdDocument";
import { encode, formatOf, HEIGHT, partnerPath, WIDTH } from "./lcdFile";
import { lcdPage } from "./lcdPage";
import { commonMessage, joinEditors, mayOverwrite, newNonce, PageMessage, readFile, sendClip } from "./shared";

/** 開いている絵 1 枚。同じ絵を、いくつものエディタで開ける。 */
class LcdDocument implements vscode.CustomDocument {
  /** 編集中の絵。 */
  readonly picture: LcdPicture;
  /** この絵を出しているページ。 */
  readonly panels = new Set<vscode.Webview>();
  /** 閉じるときに片付けるもの（ファイルの監視）。 */
  readonly disposables: vscode.Disposable[] = [];
  /** 保存している途中か。自分で書いた変更を、監視から読み直さないため。 */
  saving = false;
  /** ファイルを読み直した回数。元に戻す絵が、読み直す前のものかどうかを見分ける。 */
  generation = 0;
  /** ファイルがほかで変わっていれば読み直す。openCustomDocument が入れる。 */
  reload: () => Promise<void> = async () => undefined;

  /**
   * 空の絵で始める。
   * @param uri ファイルの場所。
   */
  constructor(readonly uri: vscode.Uri) {
    this.picture = new LcdPicture(uri.path);
  }

  /** 閉じるときに、監視をやめる。 */
  dispose(): void {
    this.disposables.forEach(d => d.dispose());
  }
}

/** .lcd と .pixels のカスタムエディタ。元に戻す、やり直す、保存は VS Code のしくみに乗せる。 */
export class LcdEditorProvider implements vscode.CustomEditorProvider<LcdDocument> {
  /** package.json の customEditors に書いた名前。 */
  static readonly viewType = "pcE500.lcd";
  /** 編集があったことを VS Code に知らせる。 */
  private readonly changed = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<LcdDocument>>();
  /** 1 回の編集ごとに、元に戻す処理とやり直す処理を VS Code に渡す。 */
  readonly onDidChangeCustomDocument = this.changed.event;

  /**
   * @param context 拡張のコンテキスト（media フォルダの場所に使う）。
   */
  constructor(private readonly context: vscode.ExtensionContext) {}

  /**
   * ファイルを読み、変わったら読み直すように監視する。
   * @param uri ファイルの場所。
   * @param open 自動退避したものから開くときは、その場所が入っている。
   * @returns 開いた絵。
   * @throws ファイルを読めないとき。
   */
  async openCustomDocument(uri: vscode.Uri, open: vscode.CustomDocumentOpenContext): Promise<LcdDocument> {
    const document = new LcdDocument(uri);
    // 退避した絵は、元のファイルの中身と一緒に入っている。ファイルがその後変わっていれば、保存するときに聞く。
    const backup = open.backupId ? await readFile(vscode.Uri.parse(open.backupId)) : undefined;
    if (!backup || !document.picture.restore(Buffer.from(backup).toString("utf8"))) {
      document.picture.load(await vscode.workspace.fs.readFile(uri));
    }

    // ビルドなどで作り直されたら読み直して見せる。編集の途中なら触らない（保存するときに聞く）。
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.joinPath(uri, ".."), path.basename(uri.path)),
    );
    /** ほかで変わったファイルを読み直して見せる。保存の途中、同じ中身、編集の途中なら何もしない。 */
    const reload = async (): Promise<void> => {
      if (document.saving) return;
      const bytes = await readFile(uri);
      if (document.saving || bytes === undefined || document.picture.isDisk(bytes) || document.picture.dirty) return;
      document.picture.load(bytes);
      document.generation++;
      this.show(document);
    };
    document.reload = reload;
    document.disposables.push(watcher, watcher.onDidChange(reload), watcher.onDidCreate(reload));
    return document;
  }

  /**
   * 開いた絵のページを作り、メッセージを受け取る。
   * @param document 開いている絵。
   * @param panel ページを出す場所。
   */
  resolveCustomEditor(document: LcdDocument, panel: vscode.WebviewPanel): void {
    const webview = panel.webview;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.html = lcdPage(
      "lcd",
      name => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString(),
      webview.cspSource,
      newNonce(),
    );

    document.panels.add(webview);
    const joined = joinEditors(webview);
    const messages = webview.onDidReceiveMessage(async (message: PageMessage) => {
      if (message.type === "ready") {
        this.show(document, webview);
        sendClip(webview);
      } else if (message.type === "edit" && message.data) {
        this.edit(document, Buffer.from(message.data, "base64"), message.label ?? "", webview);
      } else {
        await commonMessage(message, document.uri, webview);
      }
    });
    panel.onDidDispose(() => {
      document.panels.delete(webview);
      joined.dispose();
      messages.dispose();
    });
  }

  /**
   * いまの絵と、その説明をページに送る。
   * @param document 開いている絵。
   * @param only 送るページ。省略すると、この絵を出しているすべてのページ。
   * @param except 送らないページ（編集した本人は、もうその絵になっている）。
   */
  private show(document: LcdDocument, only?: vscode.Webview, except?: vscode.Webview): void {
    const picture = document.picture;
    const bytes = picture.format === "lcd" ? 1024 : WIDTH * HEIGHT;
    let about: string;
    if (picture.wrongSize !== undefined) {
      about = L(
        `LCD の画面ではありません（${picture.wrongSize} バイト。.lcd は 1024、.pixels は 7680 バイト）。`,
        `Not an LCD picture (${picture.wrongSize} bytes; .lcd has 1024, .pixels 7680).`,
      );
    } else if (picture.format === "lcd") {
      about = L(
        `240×32 ドット、表示 RAM の並び（${bytes} バイト）`,
        `240 x 32 dots, as in display RAM (${bytes} bytes)`,
      );
    } else {
      about = L(`240×32 ドット、1 ドット 1 バイト（${bytes} バイト）`, `240 x 32 dots, a byte a dot (${bytes} bytes)`);
    }
    const message = {
      type: "picture",
      dots: picture.wrongSize === undefined ? Buffer.from(picture.dots).toString("base64") : undefined,
      about,
      format: picture.format,
    };
    for (const target of only ? [only] : document.panels) {
      if (target !== except) void target.postMessage(message);
    }
  }

  /**
   * ページから来た編集後の絵を受け取り、1 回の編集として VS Code に伝える。大きさが違えば捨てる。
   * @param document 開いている絵。
   * @param data 編集後の絵の全部（1 ドット 1 バイト。0 以外は点灯）。
   * @param label 「元に戻す」に出す名前。
   * @param from 編集したページ。
   */
  private edit(document: LcdDocument, data: Uint8Array, label: string, from: vscode.Webview): void {
    const picture = document.picture;
    if (picture.wrongSize !== undefined || data.length !== picture.dots.length) return;
    const before = picture.dots;
    const after = Uint8Array.from(data, d => (d ? 1 : 0));
    if (before.every((d, i) => d === after[i])) return;

    const generation = document.generation;
    /**
     * 元に戻す、やり直すで、絵を入れ替える。
     * @param dots 入れ替える絵。
     */
    const set = (dots: Uint8Array): void => {
      picture.dots = Uint8Array.from(dots);
      if (generation !== document.generation) picture.forgetDisk();
      this.show(document);
      // 変更がなくなったら、その間に書き換えられていたファイルを読み直して見せる。
      void document.reload();
    };
    picture.dots = after;
    this.show(document, undefined, from);
    this.changed.fire({ document, label, undo: () => set(before), redo: () => set(after) });
  }

  /**
   * 保存する。開いた後にほかで変わっていれば、上書きしてよいか聞く。隣の .pixels（.lcd）をどうしたかも知らせる。
   * @param document 開いている絵。
   * @throws LCD の絵でないとき、書けないとき、上書きしないと答えたとき。
   */
  async saveCustomDocument(document: LcdDocument): Promise<void> {
    const picture = document.picture;
    if (picture.wrongSize !== undefined) {
      throw new Error(L("LCD の画面ではないので保存できません。", "It is not an LCD picture and cannot be saved."));
    }
    const now = await readFile(document.uri);
    if (now !== undefined && !picture.isDisk(now)) await mayOverwrite(document.uri);

    /**
     * 同じ場所（ローカル、リモート）の、別のパス。
     * @param filePath ファイルのパス。
     * @returns ファイルの場所。
     */
    const at = (filePath: string): vscode.Uri => document.uri.with({ path: filePath });
    const files: LcdFiles = {
      read: filePath => readFile(at(filePath)),
      write: async (filePath, bytes) => vscode.workspace.fs.writeFile(at(filePath), bytes),
    };
    document.saving = true;
    try {
      const result = await picture.save(files);
      const other = path.basename(partnerPath(document.uri.path)?.path ?? "");
      if (result === "written") {
        void vscode.window.setStatusBarMessage(
          L(`${other} も同じ絵にしました。`, `${other} has the same picture now.`),
          5000,
        );
      } else if (result === "different") {
        void vscode.window.showInformationMessage(
          L(`${other} は元の絵が違うので、書き換えませんでした。`, `${other} had another picture and was left alone.`),
        );
      }
    } finally {
      document.saving = false;
    }
  }

  /**
   * 名前を付けて保存する。形式は新しい名前の拡張子で決める。LCD の絵でなければ、ファイルをそのまま写す。
   * @param document 開いている絵。
   * @param destination 新しいファイルの場所。
   */
  async saveCustomDocumentAs(document: LcdDocument, destination: vscode.Uri): Promise<void> {
    const picture = document.picture;
    const format = formatOf(destination.path);
    let bytes: Uint8Array;
    if (picture.wrongSize !== undefined) {
      bytes = await vscode.workspace.fs.readFile(document.uri);
    } else if (format === picture.format) {
      bytes = picture.bytes();
    } else {
      bytes = encode(format, picture.dots);
    }
    await vscode.workspace.fs.writeFile(destination, bytes);
  }

  /**
   * 変更を捨てて、ファイルを読み直す。
   * @param document 開いている絵。
   */
  async revertCustomDocument(document: LcdDocument): Promise<void> {
    document.generation++;
    document.picture.load(await vscode.workspace.fs.readFile(document.uri));
    this.show(document);
  }

  /**
   * VS Code の自動退避のために、絵と元のファイルの中身を書く。
   * @param document 開いている絵。
   * @param context 書く場所。
   * @returns 退避したものの場所と、要らなくなったときに消す処理。
   */
  async backupCustomDocument(
    document: LcdDocument,
    context: vscode.CustomDocumentBackupContext,
  ): Promise<vscode.CustomDocumentBackup> {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(context.destination, ".."));
    await vscode.workspace.fs.writeFile(context.destination, Buffer.from(document.picture.backup(), "utf8"));
    return {
      id: context.destination.toString(),
      delete: () => {
        void vscode.workspace.fs.delete(context.destination).then(undefined, () => undefined);
      },
    };
  }
}

/** INCBIN のファイル名をリンクにする。Ctrl+クリックで開き、.lcd はドットエディタで開く。 */
export class IncbinLinkProvider implements vscode.DocumentLinkProvider {
  /**
   * @param options ソースから、INCBIN のファイルを探す場所などを返す関数。
   */
  constructor(private readonly options: (document: vscode.TextDocument) => AsmOptions) {}

  /**
   * ソースの中の INCBIN のファイル名を探す。
   * @param document アセンブリのソース。
   * @returns 実在するファイルへのリンク。保存していないソースでは空。
   */
  provideDocumentLinks(document: vscode.TextDocument): vscode.DocumentLink[] {
    const links: vscode.DocumentLink[] = [];
    if (document.uri.scheme !== "file") return links;
    const options = this.options(document);
    for (let line = 0; line < document.lineCount; line++) {
      const name = fileNameAt(document.lineAt(line).text, "INCBIN");
      const file = name && findFile(name.name, document.uri.fsPath, options);
      if (name && file) {
        links.push(new vscode.DocumentLink(new vscode.Range(line, name.start, line, name.end), vscode.Uri.file(file)));
      }
    }
    return links;
  }
}
