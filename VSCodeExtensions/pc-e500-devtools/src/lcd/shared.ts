// 絵（.lcd）とキャラクタ（.spr）のエディタが共に使うもの: ページからの共通のメッセージ、エディタの間のコピー、
// 画像の読み込み、上書きの確認。
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { L } from "../l10n";

/** 読み込める画像の拡張子と、MIME の種類。 */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
};

/** エディタのページから来るメッセージ。どの項目が入るかは type で決まる。 */
export interface PageMessage {
  /** 種類（ready、edit、clip、undo など）。 */
  readonly type: string;
  /** 絵、コピーした範囲、PNG の中身（base64）。 */
  readonly data?: string;
  /** 「元に戻す」に出す、編集の名前。 */
  readonly label?: string;
  /** コピーした範囲の幅（ドット）。 */
  readonly w?: number;
  /** コピーした範囲の高さ（ドット）。 */
  readonly h?: number;
  /** クリップボードに入れる文字。 */
  readonly text?: string;
}

/** 開いているすべてのエディタ。コピーしたものを配る相手。 */
const webviews = new Set<vscode.Webview>();
/** 最後にコピーされた範囲。 */
let clip: { type: "clip"; w: number; h: number; data: string } | undefined;

/**
 * エディタを、コピーしたものを配る相手に加える。
 * @param webview エディタのページ。
 * @returns dispose すると相手から外れる。
 */
export function joinEditors(webview: vscode.Webview): vscode.Disposable {
  webviews.add(webview);
  return {
    dispose: () => {
      webviews.delete(webview);
    },
  };
}

/**
 * スクリプトを許す印（CSP の nonce）を作る。
 * @returns 暗号用の乱数 24 バイトの 16 進。
 */
export function newNonce(): string {
  return randomBytes(24).toString("hex");
}

/**
 * ファイルを読む。
 * @param uri ファイルの場所。
 * @returns 中身。読めなければ undefined。
 */
export const readFile = async (uri: vscode.Uri): Promise<Uint8Array | undefined> => {
  try {
    return await vscode.workspace.fs.readFile(uri);
  } catch {
    return undefined;
  }
};

/**
 * 2 つのエディタに共通のメッセージを処理する。
 * @param message ページから来たメッセージ。
 * @param uri 開いているファイル。
 * @param webview メッセージを送ってきたページ。
 * @returns 処理したら true。共通のものでなければ false。
 */
export async function commonMessage(message: PageMessage, uri: vscode.Uri, webview: vscode.Webview): Promise<boolean> {
  if (message.type === "undo" || message.type === "redo") {
    await vscode.commands.executeCommand(message.type);
  } else if (message.type === "other") {
    await vscode.commands.executeCommand("workbench.action.reopenWithEditor");
  } else if (message.type === "text" && message.text) {
    await vscode.env.clipboard.writeText(message.text);
  } else if (message.type === "clip" && message.data && message.w && message.h) {
    clip = { type: "clip", w: message.w, h: message.h, data: message.data };
    for (const other of webviews) {
      if (other !== webview) void other.postMessage(clip);
    }
  } else if (message.type === "png" && message.data) {
    const target = await vscode.window.showSaveDialog({
      defaultUri: uri.with({ path: uri.path.replace(/\.[^./]*$/, "") + ".png" }),
      filters: { PNG: ["png"] },
    });
    if (target) await vscode.workspace.fs.writeFile(target, Buffer.from(message.data, "base64"));
  } else if (message.type === "import") {
    await importImage(uri, webview);
  } else {
    return false;
  }
  return true;
}

/**
 * ほかのエディタでコピーされたものを、開いたばかりのエディタに送る。
 * @param webview 送る相手のページ。
 */
export function sendClip(webview: vscode.Webview): void {
  if (clip) void webview.postMessage(clip);
}

/**
 * 画像を選んでもらい、エディタのページに送る。白黒にして置くのはページの側。
 * @param near 選ぶ画面を開く場所の手がかり（編集中のファイル）。
 * @param webview 送る相手のページ。
 */
async function importImage(near: vscode.Uri, webview: vscode.Webview): Promise<void> {
  const picked = (
    await vscode.window.showOpenDialog({
      defaultUri: vscode.Uri.joinPath(near, ".."),
      filters: { [L("画像", "Images")]: Object.keys(IMAGE_TYPES) },
      openLabel: L("読み込む", "Import"),
    })
  )?.[0];
  if (!picked) return;
  const bytes = await vscode.workspace.fs.readFile(picked);
  const type = IMAGE_TYPES[path.extname(picked.path).slice(1).toLowerCase()] ?? "image/png";
  void webview.postMessage({ type: "image", data: `data:${type};base64,${Buffer.from(bytes).toString("base64")}` });
}

/**
 * 開いた後にほかで書き換えられたファイルを、上書きしてよいか聞く。
 * @param uri ファイルの場所。
 * @throws {vscode.CancellationError} 上書きしないと答えたとき（保存が取り消しになる）。
 */
export async function mayOverwrite(uri: vscode.Uri): Promise<void> {
  const overwrite = L("上書き", "Overwrite");
  const choice = await vscode.window.showWarningMessage(
    L(
      `${path.basename(uri.path)} は、開いた後にほかで書き換えられています。上書きしますか？`,
      `${path.basename(uri.path)} was changed by something else since it was opened. Overwrite it?`,
    ),
    { modal: true },
    overwrite,
  );
  if (choice !== overwrite) throw new vscode.CancellationError();
}
