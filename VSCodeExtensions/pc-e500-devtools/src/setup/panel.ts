// 「環境を確認」の画面。調べた結果（check.ts）を、直すボタンと一緒に出す。ページの中身は media/setup.js。
import { execFile } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import { newNonce } from "../lcd/shared";
import { assemblerInvocation } from "../asm/invocation";
import { EmulatorClient } from "../emu/client";
import { setupSettings, workspacePlaces } from "../emu/config";
import { isEnglish, L } from "../l10n";
import { Check, checkSetup, Fix, summary, Tools } from "./check";

/**
 * プログラムを動かして、標準出力を返す。15 秒で打ち切る。
 * @param file 動かすファイル。
 * @param args 引数。
 * @param verbatim 引数を引用符で囲まずにそのまま渡すか（cmd.exe の行を自分で組み立てたとき）。
 * @returns 標準出力。失敗しても何か出ていれば、それを返す。
 * @throws 何も出さずに失敗したとき。文は標準エラー出力か、起動できなかった理由。
 */
function run(file: string, args: readonly string[], verbatim = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { windowsHide: true, timeout: 15000, windowsVerbatimArguments: verbatim },
      (error, stdout, stderr) => {
        if (error && !stdout) {
          reject(new Error(stderr.trim() || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/** 確認で実際に動かす処理（中身は Tools の説明のとおり）。 */
const tools: Tools = {
  async assemblerVersion(file) {
    const invocation = assemblerInvocation(file, ["--version"]);
    return (await run(invocation.file, invocation.args, invocation.verbatim)).trim().split(/\r?\n/)[0];
  },
  async runtimes() {
    try {
      return await run("dotnet", ["--list-runtimes"]);
    } catch {
      // PATH になければ、いつものインストール先のものを使う。
      return run(path.join(process.env.ProgramFiles ?? "C:\\Program Files", "dotnet", "dotnet.exe"), [
        "--list-runtimes",
      ]);
    }
  },
  async start(server, core, rom, ram) {
    const began = Date.now();
    const client = new EmulatorClient({ server, core });
    try {
      const info = await Promise.race([
        client.open(rom, ram),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(L("応答がありません。", "It does not answer."))), 15000),
        ),
      ]);
      return { ...info, ms: Date.now() - began };
    } finally {
      client.dispose();
    }
  },
};

/** 「環境を確認」の画面。1 つだけ開く。 */
export class SetupPanel {
  /** 開いている画面。 */
  private static current: SetupPanel | undefined;
  /** ページを出すパネル。 */
  private readonly panel: vscode.WebviewPanel;
  /** 最後に出した結果。押されたボタンがどれかを、ここから探す。 */
  private checks: Check[] = [];
  /** 調べている途中か。 */
  private busy = false;
  /** 調べている間に、もう一度調べるように言われたか。 */
  private again = false;

  /**
   * 画面を開く。開いていれば前に出して、調べ直す。
   * @param context 拡張のコンテキスト。
   */
  static show(context: vscode.ExtensionContext): void {
    if (SetupPanel.current) {
      SetupPanel.current.panel.reveal();
      void SetupPanel.current.check();
    } else {
      SetupPanel.current = new SetupPanel(context);
    }
  }

  /**
   * 画面を作る。調べるのは、ページの用意ができた（ready）と言ってきてから。
   * @param context 拡張のコンテキスト。
   */
  private constructor(private readonly context: vscode.ExtensionContext) {
    const media = vscode.Uri.joinPath(context.extensionUri, "media");
    this.panel = vscode.window.createWebviewPanel(
      "pcE500.setup",
      L("PC-E500 の環境", "PC-E500 Setup"),
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true },
    );
    this.panel.iconPath = vscode.Uri.joinPath(media, "icon.png");
    const webview = this.panel.webview;
    const nonce = newNonce();
    webview.html = setupPage(
      name => webview.asWebviewUri(vscode.Uri.joinPath(media, name)).toString(),
      webview.cspSource,
      nonce,
    );

    const listeners = [
      webview.onDidReceiveMessage(
        async (message: { type: "ready" | "check" | "settings" | "fix"; id?: string; index?: number }) => {
          if (message.type === "ready" || message.type === "check") {
            await this.check();
          } else if (message.type === "settings") {
            await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:" + this.context.extension.id);
          } else {
            const fix = this.checks.find(c => c.id === message.id)?.fixes[message.index ?? 0];
            if (fix) await this.fix(fix);
          }
        },
      ),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration("pcE500")) void this.check();
      }),
    ];
    this.panel.onDidDispose(() => {
      SetupPanel.current = undefined;
      listeners.forEach(l => l.dispose());
    });
  }

  /** 調べて、結果をページに送る。途中で呼ばれたら、終わってからもう一度調べる（2 つを同時には動かさない）。 */
  private async check(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        void this.panel.webview.postMessage({ type: "busy" });
        this.checks = await checkSetup(setupSettings(this.context.extensionPath), workspacePlaces(), tools);
        void this.panel.webview.postMessage({ type: "checks", checks: this.checks, summary: summary(this.checks) });
      } while (this.again);
    } catch (error) {
      void this.panel.webview.postMessage({
        type: "checks",
        checks: [],
        summary: { state: "error", text: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      this.busy = false;
    }
  }

  /**
   * 押されたボタンのことをする。設定を変えたら調べ直す。
   * @param fix 押されたボタン。
   */
  private async fix(fix: Fix): Promise<void> {
    if (fix.kind === "open") {
      await vscode.commands.executeCommand("workbench.action.openSettings", fix.setting);
      return;
    }
    if (fix.kind === "link") {
      await vscode.env.openExternal(vscode.Uri.parse(fix.url));
      return;
    }
    if (fix.kind === "use") {
      await setSetting(fix.setting, fix.value);
      await this.check();
      return;
    }

    // pick: 選んでもらったものを設定に入れる。
    const folder = fix.what === "emulator" || fix.what === "disk";
    const picked = (
      await vscode.window.showOpenDialog({
        canSelectFolders: folder,
        canSelectFiles: !folder,
        openLabel: L("これを使う", "Use This"),
        title: pickTitle(fix.what),
        ...pickFilters(fix.what),
      })
    )?.[0]?.fsPath;
    if (!picked) return;
    await setSetting(
      {
        assembler: "pcE500.asm.assemblerPath",
        emulator: "pcE500.emulatorPath",
        rom: "pcE500.romPath",
        disk: "pcE500.diskFolder",
      }[fix.what],
      picked,
    );
    await this.check();
  }
}

/** 選んでもらうもの（pick のボタンの what）。 */
type Picked = Extract<Fix, { kind: "pick" }>["what"];

/**
 * ファイルかフォルダを選ぶ画面の題。
 * @param what 選んでもらうもの。
 * @returns 題。
 */
function pickTitle(what: Picked): string {
  switch (what) {
    case "assembler":
      return L("e500asm のファイル", "The e500asm file");
    case "rom":
      return L("ROM ファイル", "The ROM file");
    case "disk":
      return L("CE-140F の X: フォルダ", "The CE-140F's X: folder");
    case "emulator":
      return L(
        "PC-E500 エミュレータのフォルダ（e500core.dll と rom がある場所）",
        "The PC-E500 emulator's folder (with e500core.dll and rom)",
      );
  }
}

/**
 * ファイルを選ぶ画面に出す、ファイルの種類。
 * @param what 選んでもらうもの。
 * @returns showOpenDialog に足す設定。絞らないもの（フォルダ、Windows 以外の e500asm）では空。
 */
function pickFilters(what: Picked): Pick<vscode.OpenDialogOptions, "filters"> {
  if (what === "rom") return { filters: { ROM: ["rom", "bin"], [L("すべて", "All")]: ["*"] } };
  if (what === "assembler" && process.platform === "win32") return { filters: { e500asm: ["exe", "cmd", "bat"] } };
  return {};
}

/**
 * 設定を、いまその値がある場所に書く。ワークスペースにあればワークスペース、なければユーザー設定。
 * 書けなければエラーを画面に出す。
 * @param name 設定の名前。
 * @param value 書く値。
 */
async function setSetting(name: string, value: string): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  const now = config.inspect(name);
  // 1 つだけのフォルダの設定は、ワークスペースの設定と同じ場所（.vscode/settings.json）にある。
  const inWorkspace =
    (now?.workspaceFolderValue !== undefined && vscode.workspace.workspaceFolders?.length === 1) ||
    now?.workspaceValue !== undefined;
  const target = inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  try {
    await config.update(name, value, target);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

/**
 * 画面の HTML を返す。スクリプトは nonce 付きの media/setup.js だけを許す。
 * @param resource media の中のファイルの名前から、ページで使うアドレスを作る関数。
 * @param cspSource ウェブビューの中のファイルを表す、CSP の値。
 * @param nonce スクリプトを許す印。ページを作るたびに変える。
 * @returns HTML。
 */
export function setupPage(resource: (name: string) => string, cspSource: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="${isEnglish() ? "en" : "ja"}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource}; style-src ${cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${resource("setup.css")}" rel="stylesheet"><title>PC-E500</title></head>
<body>
<header><img src="${resource("icon.png")}" alt=""><div><h1>${L("PC-E500 の環境", "PC-E500 Setup")}</h1><p id="summary" role="status">${L("確認中…", "Checking…")}</p></div>
<span class="buttons"><button id="check" class="main">${L("再確認", "Check Again")}</button><button id="settings">${L("設定を開く", "Open Settings")}</button></span></header>
<main>
<section><h2>${L("アセンブラ", "Assembler")}</h2><div id="assembler" class="list"></div></section>
<section><h2>${L("エミュレータ", "Emulator")}</h2><div id="emulator" class="list"></div></section>
</main>
<script nonce="${nonce}" src="${resource("setup.js")}"></script>
</body></html>`;
}
