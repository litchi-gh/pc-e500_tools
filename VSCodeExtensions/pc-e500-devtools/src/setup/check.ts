// 「環境を確認」の中身。拡張が使うものを一通り調べ、あるもの、足りないもの、直し方をまとめる。
import { L } from "../l10n";
import { samePath } from "../samePath";
import {
  assemblerInWorkspace,
  assemblerOnPath,
  EmulatorFolder,
  emulatorInstalled,
  emulatorInWorkspace,
  emulatorOnPath,
  hasDebugger,
  hasRuntime,
  inEmulatorFolder,
  Places,
} from "./find";
import * as fs from "node:fs";

/** 項目の状態。ok は使える、info はなくてもよい、error は直す必要がある。 */
export type State = "ok" | "error" | "info";

/**
 * 直すボタンがすること。pick はファイルやフォルダを選んで設定に入れる、use は見つけた value を設定に入れる、
 * open は設定の画面を開く、link はブラウザーでページを開く。label はボタンの文字。
 */
export type Fix =
  | { readonly kind: "pick"; readonly what: "assembler" | "emulator" | "rom" | "disk"; readonly label: string }
  | { readonly kind: "use"; readonly setting: string; readonly value: string; readonly label: string }
  | { readonly kind: "open"; readonly setting: string; readonly label: string }
  | { readonly kind: "link"; readonly url: string; readonly label: string };

/** 調べた項目 1 つの結果。画面では 1 つの枠になる。 */
export interface Check {
  /** 項目の名前。画面がボタンの押された項目を伝えるのに使う。 */
  readonly id: string;
  /** 画面のどちらの欄に出すか。 */
  readonly group: "assembler" | "emulator";
  /** 見出し。 */
  readonly title: string;
  /** 状態。 */
  readonly state: State;
  /** 見つけたものや足りないもの。1 行ずつ出す。 */
  readonly lines: readonly string[];
  /** 直すためのボタン。 */
  readonly fixes: readonly Fix[];
}

/** 拡張の設定。${workspaceFolder} などの変数は展開してある。設定していないものは空文字。 */
export interface Settings {
  /** e500asm のファイル（pcE500.asm.assemblerPath）。 */
  readonly assembler: string;
  /** エミュレータのフォルダ（pcE500.emulatorPath）。 */
  readonly emulator: string;
  /** e500core のファイル（pcE500.corePath）。 */
  readonly core: string;
  /** ROM のファイル（pcE500.romPath）。 */
  readonly rom: string;
  /** デバッグサーバーのファイル（pcE500.serverPath）。 */
  readonly server: string;
  /** CE-140F の X: ドライブになるフォルダ（pcE500.diskFolder）。 */
  readonly disk: string;
  /** 内蔵 RAM の大きさ（KB）。 */
  readonly ram: number;
  /** 拡張に入っているデバッグサーバー。設定がないときに使う。 */
  readonly ownServer: string;
}

/** 確認のために外のものを動かす処理。テストでは偽物に差し替える。 */
export interface Tools {
  /**
   * e500asm にバージョンを聞く。
   * @param file e500asm のファイル。
   * @returns e500asm --version の出力の 1 行目。
   */
  assemblerVersion(file: string): Promise<string>;
  /**
   * 入っている .NET ランタイムを調べる。
   * @returns dotnet --list-runtimes の出力。
   */
  runtimes(): Promise<string>;
  /**
   * 実際に起動してみる。
   * @param server デバッグサーバーのファイル。
   * @param core e500core のファイル。
   * @param rom ROM のファイル。
   * @param ram 内蔵 RAM の大きさ（KB）。
   * @returns ROM のバージョンと大きさ（KB）、内蔵 RAM の大きさ（KB）、起動にかかった時間（ミリ秒）。
   */
  start(
    server: string,
    core: string,
    rom: string,
    ram: number,
  ): Promise<{ romVersion: string; romKB: number; internalKB: number; ms: number }>;
}

/** エミュレータの最新版のページ（Windows の zip とインストーラー、Linux、macOS）。 */
export const EMULATOR_DOWNLOAD = "https://github.com/litchi-gh/pc-e500_emulator_pockecom/releases/latest";

/**
 * エミュレータのダウンロードのページを開くボタン。
 * @returns ボタン。
 */
const download = (): Fix => ({
  kind: "link",
  url: EMULATOR_DOWNLOAD,
  label: L("エミュレータのダウンロード", "Download the Emulator"),
});

/**
 * ふつうのファイルがあるか。
 * @param file 調べるパス。
 * @returns あれば true。フォルダや、読めないものは false。
 */
const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * フォルダがあるか。
 * @param folder 調べるパス。
 * @returns あれば true。
 */
const isFolder = (folder: string): boolean => {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

/**
 * エラーの文の 1 行目を返す。
 * @param error 投げられたもの。
 * @returns 1 行の文。
 */
const message = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim().split(/\r?\n/)[0];

/**
 * 設定の画面を開くボタン。
 * @param setting 設定の名前。
 * @returns ボタン。
 */
const open = (setting: string): Fix => ({ kind: "open", setting, label: L("設定を開く", "Open Settings") });

/**
 * 見つけたものを設定に入れるボタン。
 * @param setting 設定の名前。
 * @param value 入れる値（見つけたパス）。
 * @returns ボタン。
 */
const use = (setting: string, value: string): Fix => ({
  kind: "use",
  setting,
  value,
  label: L("これを設定に入れる", "Put This in the Settings"),
});

/**
 * PATH で探した結果の行。
 * @param found 見つけたパス。なければ undefined。
 * @returns 画面に出す行。
 */
const fromPath = (found: string | undefined): string =>
  found ? `PATH: ${found}` : L("PATH: ありません", "PATH: not there");

/**
 * 拡張が使うものを一通り調べる。
 * @param settings 拡張の設定。
 * @param where 探すときに見る環境。
 * @param tools 外のものを動かす処理。
 * @returns 項目ごとの結果。画面に出す順。Windows 以外では、エミュレータとの連携が使えないと言うところで終わる。
 */
export async function checkSetup(settings: Settings, where: Places, tools: Tools): Promise<Check[]> {
  const checks: Check[] = [];

  // ---- アセンブラ ----
  checks.push({
    id: "builtin",
    group: "assembler",
    title: L("内蔵アセンブラ", "Built-in assembler"),
    state: "ok",
    lines: [
      L(
        "診断、F5、テスト、「BIN を作成」に使います（設定は不要）",
        "Used for the checks, F5, tests and Make BIN (nothing to set)",
      ),
    ],
    fixes: [],
  });
  checks.push(await checkAssembler(settings, where, tools));

  // ---- エミュレータ ----
  const { check: folderCheck, found } = checkFolder(settings, where);
  checks.push(folderCheck);
  const core = settings.core || found.core;
  checks.push(checkCore(core));
  const rom = settings.rom || found.rom;
  checks.push(checkRom(rom));
  const server = settings.server || settings.ownServer;
  if (where.platform !== "win32") {
    checks.push({
      id: "platform",
      group: "emulator",
      title: L("動作環境", "System"),
      state: "error",
      lines: [L("エミュレータとの連携は Windows だけで動きます。", "The emulator only works on Windows.")],
      fixes: [],
    });
    return checks;
  }
  const serverOk = isFile(server);
  checks.push({
    id: "server",
    group: "emulator",
    title: L("デバッグサーバー", "Debug server"),
    state: serverOk ? "ok" : "error",
    lines: serverOk ? [server] : [L(`ありません: ${server}`, `Not there: ${server}`)],
    fixes: serverOk ? [] : [open("pcE500.serverPath")],
  });
  checks.push(await checkRuntime(tools));
  checks.push(checkDisk(settings, found));

  // 最後に、全部を組み合わせて実際に起動する。これが通れば使える。
  if (core && isFile(core) && rom && isFile(rom) && serverOk) {
    checks.push(await checkStart(tools, server, core, rom, settings.ram));
  } else {
    checks.push({
      id: "start",
      group: "emulator",
      title: L("起動の確認", "Starting it"),
      state: "info",
      lines: [L("足りないものがあるので、試していません。", "Not tried, as something is missing.")],
      fixes: [],
    });
  }
  return checks;
}

/**
 * e500asm を調べる。「e500asm でアセンブル」だけが使うので、なくてもよい（info）。設定したファイルがなければ error。
 * @param settings 拡張の設定。
 * @param where 探すときに見る環境。
 * @param tools バージョンを聞く処理。
 * @returns 結果。
 */
async function checkAssembler(settings: Settings, where: Places, tools: Tools): Promise<Check> {
  const onPath = assemblerOnPath(where);
  const near = assemblerInWorkspace(where);
  const file = settings.assembler || onPath;
  const lines = [
    settings.assembler
      ? L(`設定: ${settings.assembler}`, `Setting: ${settings.assembler}`)
      : L("設定: 空（PATH から探します）", "Setting: empty (looked for on PATH)"),
    fromPath(onPath),
  ];
  const fixes: Fix[] = [];
  let state: State = "ok";
  if (!file) {
    state = "info";
    lines.push(L("「e500asm でアセンブル」を使うときだけ必要です。", "Only needed for “Assemble with e500asm”."));
    if (near) {
      lines.push(L(`ワークスペース: ${near}`, `Workspace: ${near}`));
      fixes.push(use("pcE500.asm.assemblerPath", near));
    }
  } else if (!isFile(file)) {
    state = "error";
    lines.push(L("設定のファイルがありません。", "The file of the setting does not exist."));
    const other = onPath ?? near;
    if (other) {
      if (other === near) lines.push(L(`ワークスペース: ${near}`, `Workspace: ${near}`));
      fixes.push(use("pcE500.asm.assemblerPath", other));
    }
  } else {
    try {
      lines.push(await tools.assemblerVersion(file));
    } catch (error) {
      state = "error";
      lines.push(L(`実行できません: ${message(error)}`, `Cannot be run: ${message(error)}`));
    }
  }
  fixes.push({ kind: "pick", what: "assembler", label: L("ファイルを選択", "Pick the File") });
  if (state === "error") fixes.push(open("pcE500.asm.assemblerPath"));
  return { id: "assembler", group: "assembler", title: "e500asm", state, lines, fixes };
}

/**
 * エミュレータのフォルダを調べる。e500core と ROM を別々に設定してあれば、なくてもよい（info）。
 * @param settings 拡張の設定。
 * @param where 探すときに見る環境。
 * @returns check は結果。found は、使うフォルダで見つけたもの（あとの項目が使う）。
 */
function checkFolder(settings: Settings, where: Places): { check: Check; found: EmulatorFolder } {
  const onPath = emulatorOnPath(where);
  const installed = emulatorInstalled(where);
  const near = emulatorInWorkspace(where);
  const folder = settings.emulator || onPath || installed || "";
  const found: EmulatorFolder = folder ? inEmulatorFolder(folder, where) : {};

  const lines = [
    settings.emulator
      ? L(`設定: ${settings.emulator}`, `Setting: ${settings.emulator}`)
      : L(
          "設定: 空（PATH とインストール先から探します）",
          "Setting: empty (looked for on PATH and where it is installed)",
        ),
    fromPath(onPath),
  ];
  if (installed) lines.push(L(`インストール先: ${installed}`, `Installed: ${installed}`));

  const fixes: Fix[] = [];
  let state: State = "ok";
  if (!folder) {
    state = settings.core && settings.rom ? "info" : "error";
    if (state === "error") {
      lines.push(L("エミュレータのフォルダが見つかりません。", "The emulator's folder was not found."));
    }
  } else if (!isFolder(folder)) {
    state = "error";
    lines.push(L("設定のフォルダがありません。", "The folder of the setting does not exist."));
  } else if (!found.core && !settings.core) {
    state = "error";
    lines.push(L("このフォルダに e500core.dll がありません。", "This folder has no e500core.dll."));
  } else if (!settings.emulator) {
    lines.push(L(`使うフォルダ: ${folder}`, `Used: ${folder}`));
  }

  // 使うフォルダに問題があれば、ほかに使えるものを示す。
  const suggestion = [near, onPath, installed].find(
    candidate =>
      !!candidate &&
      (!folder || !samePath(candidate, folder)) &&
      hasDebugger(inEmulatorFolder(candidate, where).core ?? ""),
  );
  if (suggestion && (state === "error" || !hasDebugger(settings.core || found.core || ""))) {
    lines.push(L(`使えるフォルダ: ${suggestion}`, `One that would do: ${suggestion}`));
    fixes.push(use("pcE500.emulatorPath", suggestion));
  }
  fixes.push({ kind: "pick", what: "emulator", label: L("フォルダを選択", "Pick the Folder") });
  if (state === "error") {
    fixes.push(open("pcE500.emulatorPath"));
    fixes.push(download());
  }
  const check: Check = {
    id: "folder",
    group: "emulator",
    title: L("エミュレータのフォルダ", "Emulator folder"),
    state,
    lines,
    fixes,
  };
  return { check, found };
}

/**
 * e500core.dll を調べる。デバッグ用の関数がないものは使えない。
 * @param core 使うファイル。見つかっていなければ undefined。
 * @returns 結果。
 */
function checkCore(core: string | undefined): Check {
  const lines: string[] = [];
  let state: State = "ok";
  if (!core || !isFile(core)) {
    state = "error";
    lines.push(core ? L(`ありません: ${core}`, `Not there: ${core}`) : L("見つかりません。", "Not found."));
  } else {
    lines.push(core);
    if (!hasDebugger(core)) {
      state = "error";
      lines.push(
        L(
          "デバッグ用の関数がない古いものです。新しいエミュレータの e500core.dll が必要です。",
          "An old one without the debugger functions: a newer emulator's e500core.dll is needed.",
        ),
      );
    }
  }
  return {
    id: "core",
    group: "emulator",
    title: "e500core.dll",
    state,
    lines,
    fixes: state === "ok" ? [] : [open("pcE500.corePath"), download()],
  };
}

/**
 * ROM のファイルを調べる。大きさは 256 KB か 384 KB。
 * @param rom 使うファイル。見つかっていなければ undefined。
 * @returns 結果。
 */
function checkRom(rom: string | undefined): Check {
  const lines: string[] = [];
  let state: State = "ok";
  if (!rom || !isFile(rom)) {
    state = "error";
    lines.push(
      rom
        ? L(`ありません: ${rom}`, `Not there: ${rom}`)
        : L("ROM が見つかりません（rom フォルダの *.ROM）。", "No ROM was found (*.ROM in the rom folder)."),
    );
  } else {
    // SAVE M で吸い出したファイルは、先頭に 16 バイトのヘッダーがある。
    const size = fs.statSync(rom).size;
    const kilobytes = (size % 1024 === 16 ? size - 16 : size) / 1024;
    lines.push(rom);
    if (kilobytes !== 256 && kilobytes !== 384) {
      state = "error";
      lines.push(
        L(
          `大きさが違います（${kilobytes} KB。256 か 384 KB）。`,
          `The size is wrong (${kilobytes} KB; 256 or 384 KB).`,
        ),
      );
    }
  }
  return {
    id: "rom",
    group: "emulator",
    title: "ROM",
    state,
    lines,
    fixes: [{ kind: "pick", what: "rom", label: L("ファイルを選択", "Pick the File") }],
  };
}

/**
 * デバッグサーバーを動かす .NET ランタイムを調べる。
 * @param tools ランタイムを調べる処理。
 * @returns 結果。
 */
async function checkRuntime(tools: Tools): Promise<Check> {
  let state: State = "ok";
  let line = "";
  try {
    const list = await tools.runtimes();
    if (hasRuntime(list)) {
      line = (/^Microsoft\.NETCore\.App 10\.\S+/m.exec(list) ?? [""])[0];
    } else {
      state = "error";
      line = L(".NET 10 のランタイムが入っていません。", "The .NET 10 runtime is not installed.");
    }
  } catch {
    state = "error";
    line = L(
      "dotnet が見つかりません（.NET 10 のランタイムが必要です）。",
      "dotnet was not found (the .NET 10 runtime is needed).",
    );
  }
  const fixes: Fix[] =
    state === "ok"
      ? []
      : [
          {
            kind: "link",
            url: "https://dotnet.microsoft.com/download/dotnet/10.0",
            label: L("ダウンロード ページを開く", "Open the Download Page"),
          },
        ];
  return {
    id: "runtime",
    group: "emulator",
    title: L(".NET ランタイム", ".NET runtime"),
    state,
    lines: [line],
    fixes,
  };
}

/**
 * CE-140F の X: フォルダを調べる。なくてもよい（info）が、設定したフォルダがなければ error。
 * @param settings 拡張の設定。
 * @param found エミュレータのフォルダで見つけたもの。
 * @returns 結果。
 */
function checkDisk(settings: Settings, found: EmulatorFolder): Check {
  const disk = settings.disk || found.disk;
  let state: State;
  let line: string;
  if (!!disk && isFolder(disk)) {
    state = "ok";
    line = disk;
  } else if (settings.disk) {
    state = "error";
    line = L(`ありません: ${settings.disk}`, `Not there: ${settings.disk}`);
  } else {
    state = "info";
    line = L("「BIN を作成」でコピーするときに選べます。", "Can be picked when Make BIN copies there.");
  }
  return {
    id: "disk",
    group: "emulator",
    title: L("X: フォルダ（CE-140F）", "X: folder (CE-140F)"),
    state,
    lines: [line],
    fixes: [{ kind: "pick", what: "disk", label: L("フォルダを選択", "Pick the Folder") }],
  };
}

/**
 * 実際に起動してみる。
 * @param tools 起動する処理。
 * @param server デバッグサーバーのファイル。
 * @param core e500core のファイル。
 * @param rom ROM のファイル。
 * @param ram 内蔵 RAM の大きさ（KB）。
 * @returns 結果。起動できなければ error で、その理由。
 */
async function checkStart(tools: Tools, server: string, core: string, rom: string, ram: number): Promise<Check> {
  const title = L("起動の確認", "Starting it");
  try {
    const machine = await tools.start(server, core, rom, ram);
    return {
      id: "start",
      group: "emulator",
      title,
      state: "ok",
      lines: [
        L(
          `起動しました: ROM Ver.${machine.romVersion}（${machine.romKB}KB）、内蔵 RAM ${machine.internalKB}KB（${machine.ms} ms）`,
          `It started: ROM Ver.${machine.romVersion} (${machine.romKB}KB), internal RAM ${machine.internalKB}KB (${machine.ms} ms)`,
        ),
      ],
      fixes: [],
    };
  } catch (error) {
    return { id: "start", group: "emulator", title, state: "error", lines: [message(error)], fixes: [] };
  }
}

/**
 * 結果を 1 行にまとめる。
 * @param checks 項目ごとの結果。
 * @returns error の項目がなければ ok。あれば error で、文にその見出しを並べる。
 */
export function summary(checks: readonly Check[]): { state: State; text: string } {
  const bad = checks.filter(c => c.state === "error");
  return bad.length === 0
    ? { state: "ok", text: L("すべて使えます", "Everything can be used") }
    : {
        state: "error",
        text: L(
          `直すところがあります: ${bad.map(c => c.title).join("、")}`,
          `To be fixed: ${bad.map(c => c.title).join(", ")}`,
        ),
      };
}
