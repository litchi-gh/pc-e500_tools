// アセンブラとエミュレータの場所を探す: PATH のフォルダ、インストール先、ワークスペースのフォルダ。
import * as fs from "node:fs";
import * as path from "node:path";

/** 探すときに見る環境。テストでは偽物を渡す。 */
export interface Places {
  /** 環境変数 PATH の値そのまま。 */
  readonly path: string;
  /** OS の名前（process.platform と同じ: win32、linux、darwin）。 */
  readonly platform: string;
  /** Windows の %ProgramFiles%。ほかの OS では undefined。 */
  readonly programFiles?: string;
  /** 利用者ごとのデータのフォルダ（Windows は %LocalAppData%、ほかは ~/.local/share）。 */
  readonly localAppData?: string;
  /** ワークスペースで開いているフォルダ。 */
  readonly workspace: readonly string[];
}

/**
 * 環境変数から Places を作る。
 * @param workspace ワークスペースで開いているフォルダ。
 * @param env 環境変数。
 * @returns 探すときに見る環境。
 */
export function places(workspace: readonly string[], env: NodeJS.ProcessEnv = process.env): Places {
  return {
    path: env.PATH ?? env.Path ?? "",
    platform: process.platform,
    programFiles: env.ProgramFiles,
    localAppData:
      process.platform === "win32"
        ? env.LOCALAPPDATA
        : env.XDG_DATA_HOME || (env.HOME && path.join(env.HOME, ".local", "share")),
    workspace,
  };
}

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
 * PATH のフォルダを順に返す。
 * 相対パスは除く。カレントのフォルダ（開いたフォルダ）を指すことがあり、その中のものを動かしてしまうため。
 * @param where 探すときに見る環境。
 * @returns フォルダの絶対パス。囲みの引用符は外す。
 */
export function pathFolders(where: Places): string[] {
  return where.path
    .split(where.platform === "win32" ? ";" : ":")
    .map(d => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(d => path.isAbsolute(d));
}

/**
 * e500asm のファイルの名前。
 * @param where 探すときに見る環境。
 * @returns その OS での名前。先にあるものを優先する。
 */
const assemblerNames = (where: Places): string[] =>
  where.platform === "win32" ? ["e500asm.exe", "e500asm.cmd", "e500asm.bat"] : ["e500asm"];

/**
 * コマンドとして打ったときに動く e500asm を、PATH から探す。
 * @param where 探すときに見る環境。
 * @returns ファイルのパス。なければ undefined。
 */
export function assemblerOnPath(where: Places): string | undefined {
  for (const folder of pathFolders(where)) {
    for (const name of assemblerNames(where)) {
      if (isFile(path.join(folder, name))) return path.join(folder, name);
    }
  }
  return undefined;
}

/**
 * ワークスペースの中の e500asm を、このリポジトリの置き方で探す。候補として示すだけで、自動では動かさない
 * （開いたフォルダの中身が、利用者の意思なしに実行されないようにするため）。
 * @param where 探すときに見る環境。
 * @returns ファイルのパス。なければ undefined。
 */
export function assemblerInWorkspace(where: Places): string | undefined {
  for (const folder of where.workspace) {
    for (const sub of ["Assembler/app", "pc-e500_tools/Assembler/app", "Assembler", "."]) {
      for (const name of assemblerNames(where)) {
        const file = path.join(folder, sub, name);
        if (isFile(file)) return file;
      }
    }
  }
  return undefined;
}

/**
 * エミュレータの本体（e500core）のファイルの名前。
 * @param platform OS の名前（process.platform と同じ）。
 * @returns その OS での名前。
 */
export const coreName = (platform: string): string => {
  if (platform === "win32") return "e500core.dll";
  return platform === "darwin" ? "libe500core.dylib" : "libe500core.so";
};

/**
 * e500core に、この拡張が使うデバッグ用の関数があるか。
 * 読み込むとその中身が動いてしまうので、ファイルの中に関数の名前があるかどうかだけを見る。
 * @param core e500core のファイル。
 * @returns あれば true。ファイルを読めなければ false。
 */
export function hasDebugger(core: string): boolean {
  try {
    return fs.readFileSync(core).includes("e500_debug_run");
  } catch {
    return false;
  }
}

/**
 * フォルダの中の ROM のファイルを返す。
 * @param folder 調べるフォルダ。
 * @returns パス。PC-E500(7.2) で始まるものを先に、あとは名前の順。フォルダがなければ空。
 */
function romsIn(folder: string): string[] {
  try {
    const files = fs
      .readdirSync(folder)
      .filter(f => /\.rom$/i.test(f))
      .sort();
    const preferred = files.filter(f => /^PC-E500\(7\.2\)/i.test(f));
    return [...preferred, ...files.filter(f => !preferred.includes(f))].map(f => path.join(folder, f));
  } catch {
    return [];
  }
}

/** エミュレータのフォルダで見つけたもの。ないものは undefined。 */
export interface EmulatorFolder {
  /** e500core のファイル。デバッグ用の関数があるものを優先する。 */
  readonly core?: string;
  /** 使う ROM のファイル。 */
  readonly rom?: string;
  /** CE-140F の X: ドライブになるフォルダ（drive-x）。 */
  readonly disk?: string;
}

/**
 * エミュレータのフォルダの中身を調べる。
 * インストールしたものは、ROM とディスクを %LocalAppData%\PockeComE500 に置くので、そこも見る。
 * @param folder エミュレータのフォルダ。
 * @param where 利用者ごとのデータのフォルダと、OS の名前（省略するといまの OS）。
 * @returns 見つけたもの。
 */
export function inEmulatorFolder(
  folder: string,
  where: Pick<Places, "localAppData"> & { readonly platform?: string },
): EmulatorFolder {
  const cores = ["bin", ".", "app"]
    .map(d => path.join(folder, d, coreName(where.platform ?? process.platform)))
    .filter(isFile);
  const data = [folder, path.join(folder, "app")];
  // PATH のフォルダは、DLL だけがある bin や app のことがある。そのときは 1 つ上も見る。
  if (/^(bin|app)$/i.test(path.basename(folder))) {
    data.push(path.dirname(folder), path.join(path.dirname(folder), "app"));
  }
  // インストーラーが置く目印のファイル。
  if (where.localAppData && isFile(path.join(folder, "PockeComE500.installed"))) {
    data.push(path.join(where.localAppData, "PockeComE500"));
  }
  return {
    core: cores.find(hasDebugger) ?? cores[0],
    rom: data.flatMap(d => romsIn(path.join(d, "rom")))[0],
    disk: data.map(d => path.join(d, "drive-x")).find(isFolder),
  };
}

/**
 * PATH からエミュレータのフォルダを探す。
 * @param where 探すときに見る環境。
 * @returns e500core か PC-E500.exe のあるフォルダ。なければ undefined。
 */
export function emulatorOnPath(where: Places): string | undefined {
  return pathFolders(where).find(
    d => isFile(path.join(d, coreName(where.platform))) || isFile(path.join(d, "PC-E500.exe")),
  );
}

/**
 * インストール先からエミュレータのフォルダを探す。
 * @param where 探すときに見る環境。
 * @returns フォルダ。なければ undefined。
 */
export function emulatorInstalled(where: Places): string | undefined {
  if (where.platform === "linux") return ["/opt/pc-e500"].find(isFolder);
  return (
    [
      where.programFiles && path.join(where.programFiles, "PockeComE500"),
      where.localAppData && path.join(where.localAppData, "Programs", "PockeComE500"),
    ].find(d => !!d && isFolder(d)) || undefined
  );
}

/**
 * ワークスペースの中のエミュレータを探す。候補として示すだけで、自動では使わない。
 * @param where 探すときに見る環境。
 * @returns e500core のあるフォルダ。なければ undefined。
 */
export function emulatorInWorkspace(where: Places): string | undefined {
  return where.workspace
    .flatMap(f => [path.join(f, "Emulator"), f])
    .find(d => ["bin", ".", "app"].some(s => isFile(path.join(d, s, coreName(where.platform)))));
}

/**
 * 設定がないときに使うエミュレータのフォルダを返す。PATH、インストール先の順に探す。
 * @param where 探すときに見る環境。
 * @returns フォルダ。なければ undefined。
 */
export function emulatorByItself(where: Places): string | undefined {
  return emulatorOnPath(where) ?? emulatorInstalled(where);
}

/**
 * e500dbg を動かせる .NET ランタイム（10.x）が入っているか。
 * @param list dotnet --list-runtimes の出力。
 * @returns 入っていれば true。
 */
export function hasRuntime(list: string): boolean {
  return /^Microsoft\.NETCore\.App 10\./m.test(list);
}
