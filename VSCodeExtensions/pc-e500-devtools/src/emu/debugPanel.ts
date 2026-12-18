// デバッグ画面のパネル。エミュレータのデバッグ画面と同じものを出す。レジスタ、内部 RAM、メモリマップ、
// 1 MB 全体の 16 進表示（RAM はその場で書き換えられる）、BIN の読み込みと書き出し。
// ページの側は media/debug.js。
import * as fs from "node:fs";
import * as vscode from "vscode";
import { newNonce } from "../lcd/shared";
import { Inspector } from "./inspector";
import { EmulatorClient } from "./client";
import { MachineHub } from "./hub";
import { hex5 } from "./program";
import { cardLayout, internalLayout } from "./ramLayout";
import { isEnglish, L } from "../l10n";

/** ページから届くメッセージ。 */
type FromView =
  /** ページの準備ができた。 */
  | { type: "ready" }
  /** 本体の値を聞く。address と length は、見えているメモリの範囲。layout が true なら、RAM の区画も調べ直す。 */
  | { type: "refresh"; address: number; length: number; layout: boolean }
  /** メモリを 1 バイト書き換える。 */
  | { type: "write"; address: number; value: number }
  /** レジスタを書き換える。name はタイルの名前、text は入力された値。 */
  | { type: "register"; name: string; text: string }
  /** CPU の内部 RAM を 1 バイト書き換える。 */
  | { type: "imem"; address: number; value: number }
  /** BIN を書き出す（save が true）か、読み込む。address はメモリの欄のカーソル。 */
  | { type: "bin"; save: boolean; address: number };

/** デバッグ画面のパネル。VS Code の中に 1 つだけ開く。出す本体は MachineHub が決める。 */
export class DebugPanel implements vscode.Disposable {
  /** 開いているパネル。なければ undefined。 */
  private static instance?: DebugPanel;
  /** パネルを閉じるときに片付けるもの。 */
  private readonly disposables: vscode.Disposable[] = [];
  /** 本体を読んでいる途中か。 */
  private busy = false;

  /**
   * パネルを開く。もう開いていれば前に出す。
   * @param context 拡張のコンテキスト。
   * @param hub 今の本体を持つもの。
   */
  static show(context: vscode.ExtensionContext, hub: MachineHub): void {
    if (DebugPanel.instance) {
      DebugPanel.instance.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "pcE500.debug",
      L("PC-E500 デバッグ", "PC-E500 Debug"),
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")],
      },
    );
    DebugPanel.instance = new DebugPanel(panel, context, hub);
  }

  /**
   * ウェブビューにページを入れ、本体とページのイベントをつなぐ。
   * @param panel ウェブビューのパネル。
   * @param context 拡張のコンテキスト。
   * @param hub 今の本体を持つもの。
   */
  private constructor(
    private readonly panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    private readonly hub: MachineHub,
  ) {
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.svg");
    panel.webview.html = this.html(context);
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage(
        (message: FromView) =>
          void this.received(message).catch(error => this.note(error instanceof Error ? error.message : String(error))),
      ),
      hub.onDidChange(() => void this.post({ type: "machine", attached: !!hub.current })),
    );
  }

  /**
   * ページにメッセージを送る。
   * @param message 送るもの（type で種類を分ける）。
   * @returns 届いたかどうか。
   */
  private post(message: unknown): Thenable<boolean> {
    return this.panel.webview.postMessage(message);
  }
  /**
   * ページの下の欄に、結果やエラーを出す。
   * @param text 出す文。
   */
  private note(text: string): void {
    void this.post({ type: "note", text });
  }
  /**
   * ページの HTML を作る。
   * @param context 拡張のコンテキスト。
   * @returns HTML。動かせるスクリプトは、nonce の付いた media/debug.js だけ。
   */
  private html(context: vscode.ExtensionContext): string {
    const webview = this.panel.webview;
    const nonce = newNonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "media", "debug.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "media", "debug.css"));
    return `<!DOCTYPE html>
<html lang="${isEnglish() ? "en" : "ja"}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet"><title>${L("PC-E500 デバッグ", "PC-E500 Debug")}</title></head>
<body>
<header class="bar">
  <label>${L("アドレス", "Address")} <input id="address" value="B0000" spellcheck="false"></label>
  <button data-jump="P">PC</button><button data-jump="S">S</button><button data-jump="X">X</button><button data-jump="Y">Y</button><button data-jump="U">U</button>
  <button data-jump="internal">${L("内蔵RAM", "Internal RAM")}</button><button data-jump="card">${L("カード", "Card")}</button><button data-jump="rom">ROM</button>
  <button id="refresh" class="gap">${L("更新", "Refresh")}</button><label class="check"><input type="checkbox" id="live" checked>${L("自動更新", "Auto refresh")}</label>
  <button id="load" class="gap">${L("BIN書込み", "Load BIN")}</button><button id="save">${L("BIN書出し", "Save BIN")}</button>
  <select id="columns" class="gap"><option value="16">${L("16 バイト/行", "16 bytes/row")}</option><option value="8">${L("8 バイト/行", "8 bytes/row")}</option></select>
</header>
<section class="card">
  <h2>${L("メモリマップ（押すとその区画へ）", "Memory map (click to go there)")}</h2>
  <div class="map" id="internalMap"></div>
  <div class="map" id="cardMap" hidden></div>
</section>
<div class="panes">
  <section class="card cpu">
    <h2>CPU</h2>
    <div class="state"><span id="badge" class="badge">—</span><span id="cycles" class="sub"></span></div>
    <div class="registers" id="registers"></div>
    <div class="flags"><span id="flagC" class="lamp">${L("C（キャリー）", "C (carry)")}</span><span id="flagZ" class="lamp">${L("Z（ゼロ）", "Z (zero)")}</span></div>
    <h3>${L("内部 RAM のポインタ・I/O と 256 バイト", "Internal RAM pointers, I/O and its 256 bytes")}</h3>
    <pre id="imem" class="imem" tabindex="0"></pre>
  </section>
  <section class="card memory">
    <h2>${L("メモリ", "Memory")}</h2>
    <div class="hex" id="hex" tabindex="0"><div id="hexSpacer"></div><pre id="hexRows"></pre></div>
  </section>
</div>
<footer>
  <div id="note" class="note">${L("メモリ欄をクリックして16進を入力すると、その場で書き換えます（内蔵RAM・RAMカードのみ）。灰色は未定義、青はROM、「:」の右は8バイトのチェックサムです。", 'Click a byte and type hex digits to edit it in place (internal RAM and RAM card only). Grey is unmapped, blue is ROM; after each ":" is the checksum of eight bytes.')}</div>
  <div id="region" class="sub"></div>
</footer>
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
  }

  /** 今の本体との接続。なければ undefined。 */
  private get client(): EmulatorClient | undefined {
    const client = this.hub.current?.client;
    return client?.alive ? client : undefined;
  }

  /**
   * ページから届いたメッセージを処理する。
   * @param message メッセージ。
   * @throws 本体が断ったか、入力の間違いのとき（呼び出し元が note に出す）。
   */
  private async received(message: FromView): Promise<void> {
    const client = this.client;
    if (message.type === "ready") {
      void this.post({ type: "machine", attached: !!client });
      return;
    }
    if (!client) {
      void this.post({ type: "machine", attached: false });
      return;
    }
    switch (message.type) {
      case "refresh":
        return this.refresh(client, message.address, message.length, message.layout);
      case "write":
        return this.writeMemory(client, message.address, message.value);
      case "register": {
        await this.setRegister(client, message.name, message.text);
        this.note(L(`${message.name} を書き換えました。`, `Changed ${message.name}.`));
        this.hub.current?.changed?.();
        void this.post({ type: "changed" });
        return;
      }
      case "imem":
        return this.writeInternalMemory(client, message.address, message.value);
      case "bin":
        return message.save ? this.saveBin(client, message.address) : this.loadBin(client, message.address);
    }
  }

  /**
   * 本体の値を読んで、ページに送る。前の分を読んでいる途中なら何もしない。
   * @param client 本体との接続。
   * @param address 見えているメモリの先頭のアドレス。
   * @param length 見えているメモリのバイト数。
   * @param withLayout true なら、RAM の区画も調べて付ける。
   */
  private async refresh(client: EmulatorClient, address: number, length: number, withLayout: boolean): Promise<void> {
    // 一度に読むのは 1 回分だけ。読むのが遅くても、ページの自動更新の分がたまらないようにする。
    if (this.busy) return;
    this.busy = true;
    try {
      const info = client.info!;
      const [registers, imem, data] = await Promise.all([
        client.registers(),
        client.internalMemory(),
        client.read(address, length),
      ]);
      const read = (at: number, count: number) => client.read(at, count);
      const layout = withLayout
        ? {
            internal: await internalLayout(read, info.internalKB),
            card: info.cardKB > 0 ? await cardLayout(read, info.cardKB) : [],
          }
        : undefined;
      void this.post({
        type: "snapshot",
        running: client.running,
        registers,
        imem: imem.toString("base64"),
        memory: { address, data: data.toString("base64") },
        info: { internalKB: info.internalKB, cardKB: info.cardKB, e650: info.romKB === 384 },
        layout,
      });
    } finally {
      this.busy = false;
    }
  }

  /**
   * メモリを 1 バイト書き換える。RAM でなければ、書かずにそのことを伝える。
   * @param client 本体との接続。
   * @param address アドレス。
   * @param value 書く値（下位 8 ビットを使う）。
   */
  private async writeMemory(client: EmulatorClient, address: number, value: number): Promise<void> {
    const internalBottom = 0xc0000 - client.info!.internalKB * 1024;
    const ram =
      (address >= internalBottom && address < 0xc0000) ||
      (client.info!.cardKB > 0 && address >= 0x40000 && address < 0x80000) ||
      (address >= 0x80000 && address < 0xc0000);
    if (!ram) {
      this.note(
        L(
          `${hex5(address)} は RAM ではないため書き換えられません。`,
          `${hex5(address)} is not RAM and cannot be changed.`,
        ),
      );
      return;
    }
    await client.write(address, Uint8Array.of(value & 0xff));
    const shown = (value & 0xff).toString(16).toUpperCase().padStart(2, "0");
    this.note(L(`${hex5(address)} を ${shown} にしました。`, `Set ${hex5(address)} to ${shown}.`));
    this.hub.current?.changed?.();
  }

  /**
   * CPU の内部 RAM を 1 バイト書き換える。
   * @param client 本体との接続。
   * @param address アドレス（00h〜EEh）。
   * @param value 書く値（下位 8 ビットを使う）。
   * @throws 本体が動いているか、書けないアドレスのとき。
   */
  private async writeInternalMemory(client: EmulatorClient, address: number, value: number): Promise<void> {
    if (client.running) {
      throw new Error(
        L("内部 RAM は、止めているときに書き換えられます。", "Internal RAM can be changed while stopped."),
      );
    }
    await client.writeInternalMemory(address, Uint8Array.of(value & 0xff));
    const shownAddress = address.toString(16).toUpperCase().padStart(2, "0");

    const shown = (value & 0xff).toString(16).toUpperCase().padStart(2, "0");
    this.note(
      L(`内部 RAM (${shownAddress}) を ${shown} にしました。`, `Set internal RAM (${shownAddress}) to ${shown}.`),
    );
    this.hub.current?.changed?.();
    void this.post({ type: "changed" });
  }

  /**
   * 画面のタイルの値を、レジスタに書く。
   * @param client 本体との接続。
   * @param name タイルの名前。PC はレジスタ P、B と IH は BA と I の上位バイト。ほかはレジスタと同じ。
   * @param text 入力された値。B と IH は 2 桁までの 16 進だけ。
   * @throws 値を読めないか、本体が動いているとき。
   */
  private async setRegister(client: EmulatorClient, name: string, text: string): Promise<void> {
    const inspector = new Inspector(client, this.hub.current?.program);
    const whole = name === "B" ? "BA" : name === "IH" ? "I" : undefined;
    if (!whole) {
      await inspector.set(name === "PC" ? "P" : name, text);
      return;
    }
    const bytes = /^\s*(?:\$|&H?|0x)?([0-9A-F]{1,2})h?\s*$/i.exec(text);
    if (!bytes) throw new Error(L(`${name} は 2 桁の 16 進で書きます。`, `Write ${name} as two hexadecimal digits.`));
    // 下位のバイトは今の値のままにして、16 ビットのレジスタ全体を書く。
    const registers = await client.registers();
    await inspector.set(
      whole,
      String((parseInt(bytes[1], 16) << 8) | ((whole === "BA" ? registers.BA : registers.I) & 0xff)),
    );
  }

  /**
   * BIN ファイルを選んでもらい、メモリに書き込む。SAVE M のヘッダーがあればそのアドレスに、なければ聞いたアドレスに書く。
   * @param client 本体との接続。
   * @param caret メモリの欄のカーソルのアドレス。聞くときの初めの値にする。
   * @throws ファイルがヘッダーの長さに足りないか、書き込む所が RAM でないとき。
   */
  private async loadBin(client: EmulatorClient, caret: number): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { BIN: ["bin", "BIN"], [L("すべて", "All files")]: ["*"] },
      title: L("メモリに書き込む BIN", "BIN to write into memory"),
    });
    if (!picked?.length) return;
    const file = fs.readFileSync(picked[0].fsPath);
    let address: number, data: Uint8Array;
    // SAVE M のヘッダー（16 バイト）: FF 00 06 01 10、長さ 3 バイト、アドレス 3 バイト（どちらも下位が先）。
    if (file.length >= 16 && file[0] === 0xff && file[1] === 0 && file[2] === 6 && file[3] === 1 && file[4] === 0x10) {
      address = file[8] | (file[9] << 8) | (file[10] << 16);
      // 読むのはヘッダーの長さまで。その後ろは転送のときの埋め草などで、プログラムではない。
      const length = file[5] | (file[6] << 8) | (file[7] << 16);
      if (file.length < 16 + length) {
        throw new Error(
          L(
            `ファイルが途中で切れています（${length} バイトのはずが ${file.length - 16} バイト）。`,
            `The file is cut short (${file.length - 16} of ${length} bytes).`,
          ),
        );
      }
      data = file.subarray(16, 16 + length);
    } else {
      const text = await vscode.window.showInputBox({
        title: L("書き込む先頭アドレス（16進）", "Address to write at (hex)"),
        value: hex5(caret),
        validateInput: v =>
          /^(&H|0x|\$)?[0-9A-F]{1,5}$/i.test(v.trim()) ? undefined : L("16進で入力してください", "Enter a hex address"),
      });
      if (text === undefined) return;
      address = parseInt(text.trim().replace(/^(&H|0x|\$)/i, ""), 16);
      data = file;
    }
    await client.write(address, data);
    this.note(
      L(`${hex5(address)} へ ${data.length} バイト書き込みました。`, `Wrote ${data.length} bytes at ${hex5(address)}.`),
    );
    void this.post({ type: "jump", address });
  }

  /**
   * 範囲と保存先を聞いて、メモリをファイルに書き出す（ヘッダーは付けない）。
   * @param client 本体との接続。
   * @param caret メモリの欄のカーソルのアドレス。範囲の初めの値を、ここから 256 バイトにする。
   */
  private async saveBin(client: EmulatorClient, caret: number): Promise<void> {
    const text = await vscode.window.showInputBox({
      title: L("書き出す範囲（16進、開始-終了）", "Range to save (hex, start-end)"),
      value: `${hex5(caret)}-${hex5(Math.min(0xfffff, caret + 0xff))}`,
      validateInput: v =>
        /^[0-9A-F]{1,5}\s*-\s*[0-9A-F]{1,5}$/i.test(v.trim())
          ? undefined
          : L("例: B8000-B80FF", "For example B8000-B80FF"),
    });
    if (text === undefined) return;
    const [start, end] = text.split("-").map(s => parseInt(s.trim(), 16));
    if (end < start) {
      this.note(L("終了が開始より前です。", "The end is before the start."));
      return;
    }
    const target = await vscode.window.showSaveDialog({
      filters: { BIN: ["bin"] },
      title: L("BIN の保存先", "Save the BIN as"),
    });
    if (!target) return;
    fs.writeFileSync(target.fsPath, await client.read(start, end - start + 1));
    this.note(L(`${hex5(start)}〜${hex5(end)} を書き出しました。`, `Saved ${hex5(start)}-${hex5(end)}.`));
  }

  /** パネルを閉じる。本体は動き続ける。 */
  dispose(): void {
    if (DebugPanel.instance === this) DebugPanel.instance = undefined;
    this.disposables.forEach(d => d.dispose());
    this.panel.dispose();
  }
}
