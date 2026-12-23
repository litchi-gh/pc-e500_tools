// エミュレータのパネル。液晶、キー、実行と一時停止、リセット、速さ、変数とウォッチを出す。
// ページの側は media/emulator.js で、ここはページと本体のあいだを取り持つ。
import * as vscode from "vscode";
import { newNonce } from "../lcd/shared";
import { appearance } from "./appearance";
import { EmulatorClient, Screen, Stopped } from "./client";
import { Attached, MachineHub } from "./hub";
import { EditKind, Inspector } from "./inspector";
import { isEnglish, L } from "../l10n";

/** 上のボタンと速さの欄でできること。start は本体の起動、debugger はデバッグ画面を開く。 */
type ControlAction = "continue" | "pause" | "reset" | "speed" | "copy" | "start" | "debugger";

/** ページから届くメッセージ。 */
type FromView =
  /** ページの準備ができた。今の本体とウォッチの式を送り返す。 */
  | { type: "ready" }
  /** 本体のキーを押した、または離した。 */
  | { type: "key"; name: string; down: boolean }
  /** 文字列を打つ。 */
  | { type: "type"; text: string }
  /** 変数とウォッチの値を聞く。 */
  | { type: "inspect"; watches: string[] }
  /** ウォッチの式の一覧が変わった。ワークスペースごとに覚える。 */
  | { type: "watches"; list: string[] }
  /** 変数、レジスタ、メモリを書き換える。 */
  | { type: "set"; kind: EditKind; target: string; text: string }
  /** 上のボタンと速さの欄。value は速さ（0 は最高速）。 */
  | { type: "control"; action: ControlAction; value?: number };

/** エミュレータのパネル。VS Code の中に 1 つだけ開く。出す本体は MachineHub が決める。 */
export class EmulatorPanel implements vscode.Disposable {
  /** 開いているパネル。なければ undefined。 */
  private static instance?: EmulatorPanel;
  /** パネルを閉じるときに片付けるもの。 */
  private readonly disposables: vscode.Disposable[] = [];
  /** 今の本体のイベントを受け取るのをやめる。 */
  private unbind: () => void = () => undefined;

  /**
   * パネルを開く。もう開いていれば前に出す。
   * @param context 拡張のコンテキスト。
   * @param hub 今の本体を持つもの。
   * @param start 本体がないときに、ページの「エミュレータを起動」で呼ぶ処理。
   * @param focus true なら、入力の対象もパネルに移す。
   * @returns 開いているパネル。
   */
  static show(
    context: vscode.ExtensionContext,
    hub: MachineHub,
    start: () => Promise<void>,
    focus = false,
  ): EmulatorPanel {
    if (EmulatorPanel.instance) {
      EmulatorPanel.instance.panel.reveal(undefined, !focus);
      return EmulatorPanel.instance;
    }
    const panel = vscode.window.createWebviewPanel(
      "pcE500.emulator",
      "PC-E500",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: !focus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")],
      },
    );
    EmulatorPanel.instance = new EmulatorPanel(panel, context, hub, start);
    return EmulatorPanel.instance;
  }

  /** パネルが開いているか。 */
  static get isOpen(): boolean {
    return EmulatorPanel.instance !== undefined;
  }

  /** 変数とウォッチを読んでいる途中か。 */
  private inspecting = false;

  /**
   * ウェブビューにページを入れ、本体とページのイベントをつなぐ。
   * @param panel ウェブビューのパネル。
   * @param context 拡張のコンテキスト。
   * @param hub 今の本体を持つもの。
   * @param start 本体を起動する処理。
   */
  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly hub: MachineHub,
    private readonly start: () => Promise<void>,
  ) {
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.svg");
    panel.webview.html = this.html(context);
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((message: FromView) => void this.received(message)),
      hub.onDidChange(attached => this.bind(attached)),
    );
  }

  /**
   * ページにメッセージを送る。
   * @param message 送るもの（type で種類を分ける）。
   */
  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  /**
   * 出す本体を替える。前の本体のイベントを外し、新しい本体の状態と画面をページに送る。
   * @param attached 新しい本体。なければ undefined（「マシンなし」と出す）。
   */
  private bind(attached: Attached | undefined): void {
    this.unbind();
    this.unbind = () => undefined;
    if (!attached) {
      this.post({ type: "state", attached: false, title: L("マシンなし", "No machine"), running: false });
      return;
    }
    const client = attached.client;
    const onFrame = (screen: Screen): void =>
      this.post({
        type: "frame",
        pixels: screen.pixels,
        shade: screen.shade,
        scan: screen.scan,
        symbols: screen.symbols,
      });
    const model = appearance(client.info, client.romFile);
    const onStopped = (stop: Stopped): void =>
      this.post({
        type: "state",
        attached: true,
        title: attached.label,
        running: false,
        model,
        speed: client.currentSpeed,
        message: stopText(stop),
      });
    const onContinued = (): void =>
      this.post({
        type: "state",
        attached: true,
        title: attached.label,
        running: true,
        model,
        speed: client.currentSpeed,
      });
    const onExit = (): void =>
      this.post({ type: "state", attached: false, title: L("終了しました", "Ended"), running: false });
    client.on("frame", onFrame).on("stopped", onStopped).on("continued", onContinued).on("exit", onExit);
    this.unbind = () => {
      client.off("frame", onFrame).off("stopped", onStopped).off("continued", onContinued).off("exit", onExit);
    };
    this.post({
      type: "state",
      attached: true,
      title: attached.label,
      running: client.running,
      model,
      speed: client.currentSpeed,
    });
    // frame は変わったときにしか届かないので、今の画面を 1 回読む。
    void client.screen().then(onFrame, () => undefined);
  }

  /**
   * ページから届いたメッセージを処理する。失敗は、エラーの表示にする。
   * @param message メッセージ。
   */
  private async received(message: FromView): Promise<void> {
    if (message.type === "ready") {
      this.bind(this.hub.current);
      this.post({ type: "watches", list: this.context.workspaceState.get<string[]>("pcE500.watches", []) });
      return;
    }
    if (message.type === "watches") {
      await this.context.workspaceState.update("pcE500.watches", message.list);
      return;
    }
    if (message.type === "set") {
      await this.setValue(message.kind, message.target, message.text);
      return;
    }
    if (message.type === "inspect") {
      await this.inspect(message.watches);
      return;
    }
    if (message.type === "control" && message.action === "debugger") {
      void vscode.commands.executeCommand("pcE500.openDebugger");
      return;
    }
    if (message.type === "control" && message.action === "start") {
      try {
        await this.start();
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    // ここからは、動いている本体への操作。
    const client: EmulatorClient | undefined = this.hub.current?.client;
    if (!client?.alive) return;
    try {
      switch (message.type) {
        case "key":
          await client.key(message.name, message.down);
          break;
        case "type": {
          const result = await client.type(message.text);
          if (result.skipped) {
            void vscode.window.showWarningMessage(
              L(
                `キーで入力できない文字を省きました: ${result.skipped}`,
                `Left out characters that have no key: ${result.skipped}`,
              ),
            );
          }
          break;
        }
        case "control":
          await this.control(client, message.action, message.value);
          break;
      }
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * 上のボタンと速さの欄の操作をする。
   * @param client 今の本体との接続。
   * @param action 操作。start と debugger は、呼ぶ前に済んでいる。
   * @param speed 実機に対する速さの倍率（0 は最高速）。speed のときだけ使う。
   */
  private async control(client: EmulatorClient, action: ControlAction, speed?: number): Promise<void> {
    switch (action) {
      case "continue":
        await client.continue();
        break;
      case "pause":
        await this.pause(client);
        break;
      case "reset":
        await client.reset(false);
        if (!client.running) await client.continue();
        break;
      case "speed":
        await client.speed(speed ?? 1);
        break;
      case "copy": {
        const text = (await client.screen()).text ?? "";
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage(L("LCD の文字をコピーしました。", "Copied the LCD text."));
        break;
      }
    }
  }

  /**
   * 本体を止める。BASIC のデバッグでは次の行まで動くので、まだ動いていれば、止めている途中だとページに伝える。
   * @param client 今の本体との接続。
   */
  private async pause(client: EmulatorClient): Promise<void> {
    const attached = this.hub.current!;
    if (!attached.pause) {
      await client.pause();
      return;
    }
    await attached.pause();
    if (client.running) {
      this.post({
        type: "state",
        attached: true,
        title: attached.label,
        running: true,
        model: appearance(client.info, client.romFile),
        pausing: true,
      });
    }
  }

  /**
   * 今、何を書き換えられるかを返す（条件は EditKind のとおり）。
   * @param attached 今の本体。
   * @returns 種類ごとに、書き換えられれば true。
   */
  private can(attached: Attached): Record<EditKind, boolean> {
    const stopped = attached.client.alive && !attached.client.running;
    return { basic: attached.editor?.canEdit() ?? false, asm: stopped && !attached.editor, memory: stopped };
  }

  /**
   * 変数、レジスタ、メモリを書き換え、結果をページに返す。
   * @param kind 書き換え方の種類。
   * @param target 書き換えるものの名前（BASIC の変数か、Inspector.set の読める形）。
   * @param text 入力された値。
   */
  private async setValue(kind: EditKind, target: string, text: string): Promise<void> {
    const attached = this.hub.current;
    let error = "";
    try {
      if (!attached || !this.can(attached)[kind]) {
        throw new Error(L("いまは書き換えられません。", "It cannot be changed now."));
      }
      if (kind === "basic") {
        await attached.editor!.set(target, text);
      } else {
        await new Inspector(attached.client, attached.program).set(target, text);
        attached.changed?.();
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    this.post({ type: "edited", error });
  }

  /**
   * 変数とウォッチの式を本体から読んで、ページに送る。前の分を読んでいる途中なら何もしない。
   * @param watches ウォッチの式。読めない式には、値の代わりに理由を付ける。
   */
  private async inspect(watches: string[]): Promise<void> {
    const attached = this.hub.current;
    if (!attached?.client.alive || this.inspecting) return;
    this.inspecting = true;
    try {
      const inspector = new Inspector(attached.client, attached.program);
      const groups = await inspector.groups();
      const values = [];
      for (const expression of watches) {
        try {
          values.push({ expression, ...(await inspector.watch(expression)) });
        } catch (error) {
          values.push({ expression, error: error instanceof Error ? error.message : String(error) });
        }
      }
      this.post({ type: "inspection", groups, watches: values, can: this.can(attached) });
    } catch {
      // 読んでいる途中で本体が終わった。次の本体がつながれば、ページがまた聞いてくる。
    } finally {
      this.inspecting = false;
    }
  }

  /**
   * ページの HTML を作る。
   * @param context 拡張のコンテキスト。
   * @returns HTML。動かせるスクリプトは、nonce の付いた media/emulator.js だけ。
   */
  private html(context: vscode.ExtensionContext): string {
    const webview = this.panel.webview;
    const nonce = newNonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "media", "emulator.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "media", "emulator.css"));
    return `<!DOCTYPE html>
<html lang="${isEnglish() ? "en" : "ja"}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet">
<title>PC-E500</title>
</head>
<body>
<header class="bar">
  <span id="title" class="title">PC-E500</span>
  <span id="status" class="status"></span>
  <button id="run" title="${L("実行 / 一時停止", "Run / pause")}">${L("▶ 実行", "▶ Run")}</button>
  <button id="reset" title="${L("RESET（RAM は残ります）", "RESET (RAM is kept)")}">${L("リセット", "Reset")}</button>
  <select id="speed" title="${L("速度", "Speed")}">
    <option value="1">${L("1倍", "1x")}</option><option value="2">${L("2倍", "2x")}</option><option value="4">${L("4倍", "4x")}</option><option value="0">${L("最高速", "Fastest")}</option>
  </select>
  <select id="view" title="${L("表示（エミュレータの「本体」「画面だけ」と同じ）", "View (as the emulator's Body / Screen only)")}"><option value="screen">${L("画面だけ", "Screen only")}</option><option value="body">${L("本体", "Body")}</option></select>
  <label class="check" title="${L("ドットの間をあけて、実機の液晶のように表示する", "Space the dots apart, like the real LCD")}"><input type="checkbox" id="real">${L("リアル表示", "Real LCD")}</label>
  <label class="check" title="${L("液晶の残像を実機に近く出す（エミュレータの「実機に近い残像」と同じ）", "Show the LCD's afterimage as the real one (as the emulator's Afterimage like the real LCD)")}"><input type="checkbox" id="afterimage">${L("残像", "Afterimage")}</label>
  <label class="check" title="${L("パネルの下に変数とウォッチを出す（実行中も更新）", "Show variables and watches under the panel (updated while running)")}"><input type="checkbox" id="showInspect">${L("変数・ウォッチ", "Variables & watch")}</label>
  <button id="copy" title="${L("LCD の文字をクリップボードへ", "Copy the LCD text to the clipboard")}">${L("文字をコピー", "Copy text")}</button>
  <button id="debugger" title="${L("レジスタ・内部 RAM・メモリマップ・メモリ（エミュレータのデバッグ画面と同じ）", "Registers, internal RAM, memory map and memory (as the emulator's debug window)")}">${L("デバッグ画面", "Debug window")}</button>
</header>
<main>
  <section class="stage">
    <canvas id="device" tabindex="0" title="${L("クリックすると PC のキーボードで入力できます", "Click to type with the PC keyboard")}"></canvas>
    <div id="empty" class="empty" hidden>
      <p>${L("マシンが動いていません。", "No machine is running.")}</p>
      <button id="start">${L("エミュレータを起動", "Start the emulator")}</button>
    </div>
  </section>
  <section class="inspect" id="inspect">
    <div class="pane">
      <h2>${L("変数", "Variables")}</h2>
      <div id="vars" class="tree"></div>
      <div id="varsNote" class="varsnote"></div>
    </div>
    <div class="pane">
      <h2>${L("ウォッチ", "Watch")}</h2>
      <div id="watchList" class="tree"></div>
      <input id="watchInput" spellcheck="false" placeholder="${L("式を追加して Enter（A、B$、P(1)、X、[WORK]:2、(BP) など）", "Add an expression and press Enter (A, B$, P(1), X, [WORK]:2, (BP) ...)")}">
    </div>
  </section>
  <section class="paste">
    <textarea id="text" rows="2" placeholder="${L("BASIC の行などを入力して「送る」（改行は ENTER、Ctrl+Enter でも送る）", "Type BASIC lines etc. and press Send (a new line is ENTER; Ctrl+Enter also sends)")}"></textarea>
    <button id="send">${L("送る", "Send")}</button>
  </section>
  <p class="hint">${L("液晶か本体をクリックすると PC のキーボードで入力できます: Enter / BS / Del / Ins / 矢印 / Esc=ON/BRK / F1〜F5 / F6=MENU / F7=BASIC / F8=2ndF。SHIFT・CTRL はクリックすると次のキーまで押したままになります。", "Click the LCD or the body to type with the PC keyboard: Enter / BS / Del / Ins / arrows / Esc=ON/BRK / F1-F5 / F6=MENU / F7=BASIC / F8=2ndF. A clicked SHIFT or CTRL stays down for the next key.")}</p>
</main>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  /** パネルを閉じる。本体は動き続ける。 */
  dispose(): void {
    if (EmulatorPanel.instance === this) EmulatorPanel.instance = undefined;
    this.unbind();
    this.disposables.forEach(d => d.dispose());
    this.panel.dispose();
  }
}

/**
 * 止まった理由を、見出しに出す文にする。
 * @param stop 止まったことの通知。
 * @returns 今の言語の文。
 */
function stopText(stop: Stopped): string {
  const pc = stop.pc.toString(16).toUpperCase().padStart(5, "0");
  switch (stop.reason) {
    case "breakpoint":
      return L(`ブレークポイント（${pc}）`, `Breakpoint (${pc})`);
    case "step":
      return L(`ステップ（${pc}）`, `Step (${pc})`);
    case "pause":
      return L(`一時停止（${pc}）`, `Paused (${pc})`);
    case "exception":
      return L(`未定義命令で停止（${pc}）`, `Stopped on an undefined instruction (${pc})`);
    case "return":
      return L("ルーチンから戻りました", "Returned from the routine");
    case "read":
      return L("BASIC の行で停止", "Stopped at a BASIC line");
  }
}
