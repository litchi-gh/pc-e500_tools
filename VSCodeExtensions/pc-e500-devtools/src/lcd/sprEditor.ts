// キャラクタのファイル（.spr）を、ドットエディタでコマごとに編集するカスタムエディタ。作りは lcdEditor.ts と同じ。
import * as path from "node:path";
import * as vscode from "vscode";
import { L } from "../l10n";
import { lcdPage } from "./lcdPage";
import { commonMessage, joinEditors, mayOverwrite, newNonce, PageMessage, readFile, sendClip } from "./shared";
import { decodeSpr, emptySprite, encodeSpr, isSprite, sameSprite, Sprite, withoutOff } from "./sprFile";

/** ページとやり取りする形のキャラクタ。 */
interface SentSprite {
  /** 幅（ドット）。 */
  width: number;
  /** 高さ（ドット）。 */
  height: number;
  /** マスクがあるか。 */
  mask: boolean;
  /** コマごとの絵（1 ドット 1 バイト）の base64。 */
  frames: string[];
}

/** キャラクタのエディタのページから来るメッセージ。 */
interface SpriteMessage extends PageMessage {
  /** 編集後のキャラクタ（editSprite のとき）。 */
  readonly sprite?: SentSprite;
}

/**
 * キャラクタを、ページに送る形にする。
 * @param sprite キャラクタ。
 * @returns ページに送る形。
 */
const toMessage = (sprite: Sprite): SentSprite => ({
  width: sprite.width,
  height: sprite.height,
  mask: sprite.mask,
  frames: sprite.frames.map(f => Buffer.from(f).toString("base64")),
});

/**
 * ページから来たものをキャラクタにする。正しい大きさかは、使う側が isSprite で確かめる。
 * @param sent ページから来たもの。
 * @returns キャラクタ。ドットの値は 0〜2 に収める。
 */
const fromMessage = (sent: SentSprite): Sprite => ({
  width: sent.width,
  height: sent.height,
  mask: sent.mask,
  frames: sent.frames.map(f => Uint8Array.from(Buffer.from(f, "base64"), d => Math.min(2, d))),
});

/** 開いているキャラクタ 1 つ。同じキャラクタを、いくつものエディタで開ける。 */
class SprDocument implements vscode.CustomDocument {
  /** いまのキャラクタ。編集のたびに新しいものに入れ替える。 */
  sprite: Sprite = emptySprite();
  /** キャラクタでないファイルを開いたときの、ファイルの大きさ（バイト）。このときは編集も保存もできない。 */
  wrongSize: number | undefined;
  /** 最後に読んだか書いたときの、ファイルの中身。 */
  disk: Uint8Array = new Uint8Array(0);
  /** そのファイルのキャラクタ。 */
  saved: Sprite = this.sprite;
  /** このキャラクタを出しているページ。 */
  readonly panels = new Set<vscode.Webview>();
  /** 閉じるときに片付けるもの（ファイルの監視）。 */
  readonly disposables: vscode.Disposable[] = [];
  /** 保存している途中か。自分で書いた変更を、監視から読み直さないため。 */
  saving = false;
  /** ファイルを読み直した回数。元に戻すものが、読み直す前のものかどうかを見分ける。 */
  generation = 0;
  /** いまのキャラクタが、ファイルを読み直す前のものか。true なら、保存するときに上書きしてよいか聞く。 */
  stale = false;
  /** ファイルがほかで変わっていれば読み直す。openCustomDocument が入れる。 */
  reload: () => Promise<void> = async () => undefined;

  /**
   * 空のキャラクタで始める。
   * @param uri ファイルの場所。
   */
  constructor(readonly uri: vscode.Uri) {}

  /**
   * 自動退避したキャラクタを戻す。
   * @param text backupCustomDocument が書いた JSON。
   * @returns 戻せたら true。形が違うか、元のファイルがキャラクタでなければ false。
   */
  restore(text: string): boolean {
    try {
      const kept = JSON.parse(text) as SentSprite & { disk: string };
      const sprite = fromMessage(kept);
      if (!isSprite(sprite)) return false;
      this.load(Uint8Array.from(Buffer.from(kept.disk, "base64")));
      if (this.wrongSize !== undefined) return false;
      this.sprite = sprite;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * ファイルの中身を受け取る。キャラクタでなければ、wrongSize に大きさを入れ、キャラクタは変えない。
   * @param bytes ファイルの中身。
   */
  load(bytes: Uint8Array): void {
    const sprite = decodeSpr(bytes);
    this.disk = Uint8Array.from(bytes);
    this.stale = false;
    this.wrongSize = sprite ? undefined : bytes.length;
    if (sprite) {
      this.saved = sprite;
      this.sprite = sprite;
    }
  }

  /** 保存していない変更があるか。 */
  get dirty(): boolean {
    return !sameSprite(this.sprite, this.saved);
  }

  /**
   * ファイルが、最後に読んだか書いたときのままか。
   * @param bytes いまのファイルの中身。
   * @returns 同じなら true。いまのキャラクタが読み直す前のものに戻っているときは false。
   */
  isDisk(bytes: Uint8Array): boolean {
    return !this.stale && bytes.length === this.disk.length && bytes.every((b, i) => b === this.disk[i]);
  }

  /** 閉じるときに、監視をやめる。 */
  dispose(): void {
    this.disposables.forEach(d => d.dispose());
  }
}

/** .spr のカスタムエディタ。元に戻す、やり直す、保存は VS Code のしくみに乗せる。 */
export class SprEditorProvider implements vscode.CustomEditorProvider<SprDocument> {
  /** package.json の customEditors に書いた名前。 */
  static readonly viewType = "pcE500.spr";
  /** 編集があったことを VS Code に知らせる。 */
  private readonly changed = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<SprDocument>>();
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
   * @returns 開いたキャラクタ。
   * @throws ファイルを読めないとき。
   */
  async openCustomDocument(uri: vscode.Uri, open: vscode.CustomDocumentOpenContext): Promise<SprDocument> {
    const document = new SprDocument(uri);
    // 退避したものは、元のファイルの中身と一緒に入っている。ファイルがその後変わっていれば、保存するときに聞く。
    const backup = open.backupId ? await readFile(vscode.Uri.parse(open.backupId)) : undefined;
    if (!backup || !document.restore(Buffer.from(backup).toString("utf8"))) {
      document.load(await vscode.workspace.fs.readFile(uri));
    }

    // ほかで作り直されたら読み直して見せる。編集の途中なら触らない（保存するときに聞く）。
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.joinPath(uri, ".."), path.basename(uri.path)),
    );
    /** ほかで変わったファイルを読み直して見せる。保存の途中、同じ中身、編集の途中なら何もしない。 */
    const reload = async (): Promise<void> => {
      if (document.saving) return;
      const bytes = await readFile(uri);
      if (document.saving || bytes === undefined || document.isDisk(bytes) || document.dirty) return;
      document.load(bytes);
      document.generation++;
      this.show(document);
    };
    document.reload = reload;
    document.disposables.push(watcher, watcher.onDidChange(reload), watcher.onDidCreate(reload));
    return document;
  }

  /**
   * 開いたキャラクタのページを作り、メッセージを受け取る。
   * @param document 開いているキャラクタ。
   * @param panel ページを出す場所。
   */
  resolveCustomEditor(document: SprDocument, panel: vscode.WebviewPanel): void {
    const webview = panel.webview;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.html = lcdPage(
      "spr",
      name => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString(),
      webview.cspSource,
      newNonce(),
    );

    document.panels.add(webview);
    const joined = joinEditors(webview);
    const messages = webview.onDidReceiveMessage(async (message: SpriteMessage) => {
      if (message.type === "ready") {
        this.show(document, webview);
        sendClip(webview);
      } else if (message.type === "editSprite" && message.sprite) {
        this.edit(document, message.sprite, message.label ?? "", webview);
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
   * いまのキャラクタをページに送る。キャラクタでないファイルなら、その説明だけを送る。
   * @param document 開いているキャラクタ。
   * @param only 送るページ。省略すると、このキャラクタを出しているすべてのページ。
   * @param except 送らないページ（編集した本人は、もうその絵になっている）。
   */
  private show(document: SprDocument, only?: vscode.Webview, except?: vscode.Webview): void {
    const sprite = document.sprite;
    const message =
      document.wrongSize !== undefined
        ? {
            type: "sprite",
            about: L(
              `キャラクタ（.spr）ではありません（${document.wrongSize} バイト）。`,
              `Not a sprite (.spr) (${document.wrongSize} bytes).`,
            ),
          }
        : { type: "sprite", about: path.basename(document.uri.path), sprite: toMessage(sprite) };
    for (const target of only ? [only] : document.panels) {
      if (target !== except) void target.postMessage(message);
    }
  }

  /**
   * ページから来た編集後のキャラクタを受け取り、1 回の編集として VS Code に伝える。値が正しくなければ捨てる。
   * @param document 開いているキャラクタ。
   * @param sent 編集後のキャラクタ（全部のコマ）。
   * @param label 「元に戻す」に出す名前。
   * @param from 編集したページ。
   */
  private edit(document: SprDocument, sent: SentSprite, label: string, from: vscode.Webview): void {
    const got = fromMessage(sent);
    if (document.wrongSize !== undefined || !isSprite(got)) return;

    // マスクのないファイルには消灯のドットがないので、透明に変える。変えたときは、編集したページにも送り返して見せる。
    const after = withoutOff(got);
    const before = document.sprite;
    if (sameSprite(before, after)) {
      if (!sameSprite(got, after)) this.show(document, from);
      return;
    }

    const generation = document.generation;
    /**
     * 元に戻す、やり直すで、キャラクタを入れ替える。
     * @param sprite 入れ替えるキャラクタ。
     */
    const set = (sprite: Sprite): void => {
      document.sprite = sprite;
      if (generation !== document.generation) document.stale = true;
      this.show(document);
      // 変更がなくなったら、その間に書き換えられていたファイルを読み直して見せる。
      void document.reload();
    };
    document.sprite = after;
    this.show(document, undefined, sameSprite(got, after) ? from : undefined);
    this.changed.fire({ document, label, undo: () => set(before), redo: () => set(after) });
  }

  /**
   * 保存する。開いた後にほかで変わっていれば、上書きしてよいか聞く。
   * @param document 開いているキャラクタ。
   * @throws キャラクタでないとき、書けないとき、上書きしないと答えたとき。
   */
  async saveCustomDocument(document: SprDocument): Promise<void> {
    if (document.wrongSize !== undefined) {
      throw new Error(
        L("キャラクタ（.spr）ではないので保存できません。", "It is not a sprite (.spr) and cannot be saved."),
      );
    }
    const now = await readFile(document.uri);
    if (now !== undefined && !document.isDisk(now)) await mayOverwrite(document.uri);

    // 書いている間に編集されてもよいように、いまのキャラクタを取っておく。
    const sprite = document.sprite;
    const bytes = encodeSpr(sprite);
    document.saving = true;
    try {
      await vscode.workspace.fs.writeFile(document.uri, bytes);
      document.disk = bytes;
      document.stale = false;
      document.saved = sprite;
    } finally {
      document.saving = false;
    }
  }

  /**
   * 名前を付けて保存する。キャラクタでなければ、読んだファイルの中身をそのまま書く。
   * @param document 開いているキャラクタ。
   * @param destination 新しいファイルの場所。
   */
  async saveCustomDocumentAs(document: SprDocument, destination: vscode.Uri): Promise<void> {
    await vscode.workspace.fs.writeFile(
      destination,
      document.wrongSize !== undefined ? document.disk : encodeSpr(document.sprite),
    );
  }

  /**
   * 変更を捨てて、ファイルを読み直す。
   * @param document 開いているキャラクタ。
   */
  async revertCustomDocument(document: SprDocument): Promise<void> {
    document.generation++;
    document.load(await vscode.workspace.fs.readFile(document.uri));
    this.show(document);
  }

  /**
   * VS Code の自動退避のために、キャラクタと元のファイルの中身を JSON で書く。
   * @param document 開いているキャラクタ。
   * @param context 書く場所。
   * @returns 退避したものの場所と、要らなくなったときに消す処理。
   */
  async backupCustomDocument(
    document: SprDocument,
    context: vscode.CustomDocumentBackupContext,
  ): Promise<vscode.CustomDocumentBackup> {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(context.destination, ".."));
    await vscode.workspace.fs.writeFile(
      context.destination,
      Buffer.from(
        JSON.stringify({ ...toMessage(document.sprite), disk: Buffer.from(document.disk).toString("base64") }),
        "utf8",
      ),
    );
    return {
      id: context.destination.toString(),
      delete: () => {
        void vscode.workspace.fs.delete(context.destination).then(undefined, () => undefined);
      },
    };
  }
}
