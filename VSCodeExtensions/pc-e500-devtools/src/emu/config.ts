// 設定（pcE500.*）から、e500dbg、エミュレータのコア、ROM などの場所を決める。
// 設定がないときの探し方は setup/find.ts、探す順番の一覧は docs/design/05_VSCODE_EXTENSION.md §5.6 にある。
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { MachineConfig } from "./prepare";
import { Settings } from "../setup/check";
import { assemblerOnPath, emulatorByItself, EmulatorFolder, inEmulatorFolder, Places, places } from "../setup/find";
import { L } from "../l10n";

/** 起動に要るものが足りない、または見つからないことを表すエラー。どの設定を直せばよいかも持つ。 */
export class SetupError extends Error {
  /**
   * エラーを作る。
   * @param message 表示する文。
   * @param setting 直す設定の名前（"pcE500.romPath" など）。
   * @param pickFolder エミュレータのフォルダを選べば直せるか。true なら、選ぶボタンも出す。
   */
  constructor(
    message: string,
    readonly setting: string,
    readonly pickFolder = false,
  ) {
    super(message);
  }
}

/**
 * 設定に書かれたパスを絶対パスにする。${workspaceFolder} と先頭の ~ を展開し、相対パスはワークスペースからとする。
 * @param value 設定の値。
 * @param scope 対象のファイル。ワークスペースのフォルダが複数あるときに、どれを使うかを決める。
 * @returns 絶対パス。value が空なら空文字列。ワークスペースがなければ、相対パスはそのまま。
 */
function expand(value: string, scope?: vscode.Uri): string {
  if (!value) return value;
  const folder = (scope && vscode.workspace.getWorkspaceFolder(scope)) ?? vscode.workspace.workspaceFolders?.[0];
  let expanded = value.replace(/\$\{workspaceFolder\}/g, folder?.uri.fsPath ?? "");
  if (expanded.startsWith("~")) {
    expanded = path.join(process.env.USERPROFILE ?? process.env.HOME ?? "", expanded.slice(1));
  }
  if (!path.isAbsolute(expanded) && folder) expanded = path.join(folder.uri.fsPath, expanded);
  return expanded;
}

/**
 * ものを探す場所（PATH、インストール先、ワークスペース）を返す。
 * @returns 探す場所。信頼していないワークスペースは入れない。見つけたものはすぐに実行されることがあるため。
 */
export function workspacePlaces(): Places {
  return places(
    vscode.workspace.isTrusted === false ? [] : (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath),
  );
}

/**
 * エミュレータのフォルダを返す。設定になければ、PATH とインストール先から探す。
 * @param scope 設定を読む対象のファイル。
 * @returns フォルダ。見つからなければ undefined。
 */
function emulatorFolder(scope?: vscode.Uri): string | undefined {
  return (
    expand(vscode.workspace.getConfiguration("pcE500", scope).get<string>("emulatorPath", ""), scope) ||
    emulatorByItself(workspacePlaces())
  );
}

/**
 * CE-140F の X: ドライブにするフォルダを返す。設定になければ、エミュレータのものを使う。
 * @param scope 設定を読む対象のファイル。
 * @returns フォルダ。見つからなければ undefined。
 */
export function diskFolder(scope?: vscode.Uri): string | undefined {
  const set = expand(vscode.workspace.getConfiguration("pcE500", scope).get<string>("diskFolder", ""), scope);
  if (set) return set;
  const emulator = emulatorFolder(scope);
  return emulator ? inEmulatorFolder(emulator, workspacePlaces()).disk : undefined;
}

/**
 * 使う e500asm を返す。設定になければ、PATH から探す。
 * @param scope 設定を読む対象のファイル。
 * @returns ファイル。見つからなければ undefined。
 */
export function assemblerFile(scope?: vscode.Uri): string | undefined {
  return (
    expand(vscode.workspace.getConfiguration("pcE500.asm", scope).get<string>("assemblerPath", "").trim(), scope) ||
    assemblerOnPath(workspacePlaces())
  );
}

/**
 * 拡張に入っているデバッグサーバーの場所を返す。
 * @param extensionPath 拡張のフォルダ。
 * @returns e500dbg.exe のパス（ファイルがあるとは限らない）。
 */
const ownServer = (extensionPath: string): string => path.join(extensionPath, "out", "server", "e500dbg.exe");

/**
 * 「環境を確認」（setup/check.ts）に渡す設定を読む。
 * @param extensionPath 拡張のフォルダ。
 * @returns 展開した設定。書かれていないパスは空文字列。
 */
export function setupSettings(extensionPath: string): Settings {
  const scope = vscode.window.activeTextEditor?.document.uri;
  const config = vscode.workspace.getConfiguration("pcE500", scope);
  const get = (key: string): string => expand(config.get<string>(key, "").trim(), scope);
  return {
    assembler: get("asm.assemblerPath"),
    emulator: get("emulatorPath"),
    core: get("corePath"),
    rom: get("romPath"),
    server: get("serverPath"),
    disk: get("diskFolder"),
    ram: config.get<number>("ramKB", 32),
    ownServer: ownServer(extensionPath),
  };
}

/** 設定の代わりに使う値（launch.json に書かれたもの）。 */
export interface Overrides {
  /** ROM のファイル。 */
  readonly rom?: string;
  /** 内蔵 RAM の容量（KB）。 */
  readonly ram?: number;
  /** 初期化して始める代わりに読み込む、エミュレータの状態ファイル。 */
  readonly state?: string;
}

/**
 * 使うコアを決める。
 * @param setting 設定 corePath を展開したもの。なければ空文字列。
 * @param emulator エミュレータのフォルダ。なければ undefined。
 * @param found エミュレータのフォルダで見つけたもの。
 * @returns コアのファイル。
 * @throws SetupError コアがないとき。
 */
function coreFile(setting: string, emulator: string | undefined, found: EmulatorFolder): string {
  const core = setting || found.core;
  if (!core || !fs.existsSync(core)) {
    throw new SetupError(
      emulator
        ? L(
            `e500core.dll が見つかりません（${emulator}）。設定 pcE500.corePath で指定してください。`,
            `e500core.dll was not found (${emulator}). Set it in the setting pcE500.corePath.`,
          )
        : L(
            "PC-E500 エミュレータのフォルダを設定 pcE500.emulatorPath に指定してください（e500core.dll と rom フォルダがある場所）。",
            "Set the PC-E500 emulator's folder (the one with e500core.dll and the rom folder) in the setting pcE500.emulatorPath.",
          ),
      emulator ? "pcE500.corePath" : "pcE500.emulatorPath",
      !setting,
    );
  }
  return core;
}

/**
 * 使う ROM を決める。
 * @param setting launch.json か設定 romPath のパスを展開したもの。なければ空文字列。
 * @param found エミュレータのフォルダで見つけたもの。
 * @returns ROM のファイル。
 * @throws SetupError ROM がないとき。
 */
function romFile(setting: string, found: EmulatorFolder): string {
  const rom = setting || found.rom;
  if (!rom || !fs.existsSync(rom)) {
    throw new SetupError(
      setting
        ? L(`ROM が見つかりません: ${setting}`, `The ROM was not found: ${setting}`)
        : L(
            "ROM ファイルを設定 pcE500.romPath に指定してください。",
            "Set the ROM file in the setting pcE500.romPath.",
          ),
      "pcE500.romPath",
      !setting,
    );
  }
  return rom;
}

/**
 * 本体を起動するのに要るものをそろえる。
 * @param extensionPath 拡張のフォルダ。
 * @param scope 設定を読む対象のファイル。
 * @param overrides 設定の代わりに使う値。
 * @returns 起動の設定。ファイルがあることは確かめてある。
 * @throws SetupError 足りないものか、見つからないファイルがあるとき。
 */
export function machineConfig(extensionPath: string, scope?: vscode.Uri, overrides: Overrides = {}): MachineConfig {
  const config = vscode.workspace.getConfiguration("pcE500", scope);
  const emulator = emulatorFolder(scope);
  const server = expand(config.get<string>("serverPath", ""), scope) || ownServer(extensionPath);
  if (process.platform !== "win32") {
    throw new SetupError(
      L("エミュレータとの連携は今のところ Windows だけで動きます。", "The emulator only works on Windows for now."),
      "pcE500.emulatorPath",
    );
  }
  if (!fs.existsSync(server)) {
    throw new SetupError(
      L(
        `デバッグサーバー e500dbg.exe が見つかりません: ${server}（拡張のフォルダで npm run build:server を実行してください）`,
        `The debug server e500dbg.exe was not found: ${server} (run npm run build:server in the extension's folder)`,
      ),
      "pcE500.serverPath",
    );
  }

  const coreSetting = expand(config.get<string>("corePath", ""), scope);
  const found: EmulatorFolder = emulator ? inEmulatorFolder(emulator, workspacePlaces()) : {};
  const core = coreFile(coreSetting, emulator, found);
  const romSetting = overrides.rom ? expand(overrides.rom, scope) : expand(config.get<string>("romPath", ""), scope);
  const rom = romFile(romSetting, found);

  const state = overrides.state ? expand(overrides.state, scope) : undefined;
  if (state && !fs.existsSync(state)) {
    throw new SetupError(
      L(`状態ファイルが見つかりません: ${state}`, `The state file was not found: ${state}`),
      "pcE500.emulatorPath",
    );
  }
  return { server, core, rom, ram: overrides.ram ?? config.get<number>("ramKB", 32), state };
}

/**
 * エラーを表示する。SetupError には、環境を確認するボタンと、フォルダを選べば直せるときは選ぶボタンを付ける。
 * @param error 起きたエラー。
 * @returns エミュレータのフォルダを選び直したので、もう一度試すとよければ true。
 */
export async function showSetupError(error: unknown): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof SetupError)) {
    void vscode.window.showErrorMessage(message);
    return false;
  }
  const check = L("環境を確認", "Check the Setup");

  const pick = L("フォルダを選択", "Pick the Folder");
  const choice = error.pickFolder
    ? await vscode.window.showErrorMessage(message, pick, check)
    : await vscode.window.showErrorMessage(message, check);
  if (choice === check) void vscode.commands.executeCommand("pcE500.checkSetup");
  return choice === pick && (await pickEmulatorFolder());
}

/**
 * エミュレータのフォルダを選んでもらい、利用者の設定（emulatorPath）に書く。
 * @returns 設定したら true。選ばなかったか、コアか ROM のないフォルダなら false（後のほうはエラーを出す）。
 */
async function pickEmulatorFolder(): Promise<boolean> {
  const picked = (
    await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      title: L(
        "PC-E500 エミュレータのフォルダ（e500core.dll と rom がある場所）",
        "The PC-E500 emulator's folder (with e500core.dll and rom)",
      ),
      openLabel: L("このフォルダを使う", "Use This Folder"),
    })
  )?.[0]?.fsPath;
  if (!picked) return false;

  const found = inEmulatorFolder(picked, workspacePlaces());
  const missing = [
    found.core ? "" : "e500core.dll",
    found.rom ? "" : L("ROM（rom フォルダの *.ROM）", "a ROM (*.ROM in the rom folder)"),
  ].filter(m => m);
  if (missing.length > 0) {
    void vscode.window.showErrorMessage(
      L(`${picked} に ${missing.join(" と ")} が見つかりません。`, `${picked} does not have ${missing.join(" and ")}.`),
    );
    return false;
  }
  await vscode.workspace.getConfiguration("pcE500").update("emulatorPath", picked, vscode.ConfigurationTarget.Global);
  return true;
}

/**
 * 起動に要るものがそろうまで、エミュレータのフォルダを選んでもらう。
 * @param extensionPath 拡張のフォルダ。
 * @param scope 設定を読む対象のファイル。
 * @param overrides 設定の代わりに使う値。
 * @returns 起動に進んでよければ true。利用者がやめたら false。
 */
export async function ensureSetup(
  extensionPath: string,
  scope: vscode.Uri | undefined,
  overrides: Overrides = {},
): Promise<boolean> {
  for (;;) {
    try {
      machineConfig(extensionPath, scope, overrides);
      return true;
    } catch (error) {
      // フォルダを選んでも直らないエラーは、この後の起動の処理が知らせる。
      if (!(error instanceof SetupError) || !error.pickFolder) return true;
      if (!(await showSetupError(error))) return false;
    }
  }
}

/** 拡張に入っているインクルードファイルのフォルダ（inc/）。拡張が起動するまでは空文字列。 */
let includeFolder = "";
/**
 * 拡張に入っているインクルードファイルのフォルダを覚える。
 * @param folder フォルダ。INCLUDE を探すとき、いちばん後に見る。
 */
export function setIncludeFolder(folder: string): void {
  includeFolder = folder;
}
/**
 * 拡張に入っているインクルードファイルのフォルダを返す。
 * @returns フォルダ。まだ決まっていなければ空文字列。
 */
export function ownIncludeFolder(): string {
  return includeFolder;
}

/**
 * アセンブラの設定（pcE500.asm.*）を読む。
 * @param resource アセンブルするファイル。
 * @returns includeDirectories（INCLUDE を探すフォルダ。最後は拡張のもの）と、defines（定義しておくシンボル）。
 */
export function assemblerOptions(resource: vscode.Uri): {
  includeDirectories: string[];
  defines: Record<string, number>;
} {
  const config = vscode.workspace.getConfiguration("pcE500.asm", resource);
  return {
    includeDirectories: [
      ...config.get<string[]>("includeDirectories", []).map(dir => expand(dir, resource)),
      ...(includeFolder ? [includeFolder] : []),
    ],
    defines: config.get<Record<string, number>>("defines", {}),
  };
}
