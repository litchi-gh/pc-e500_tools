// e500 の引数を読み、エミュレータと ROM の場所を決める。場所は、引数、環境変数、VS Code のユーザー設定、
// PATH、インストール先、このリポジトリの隣のエミュレータから探す。
// 作業フォルダの設定（.vscode/settings.json）は読まない。どんなプログラムでも名指しできてしまうため。
import * as fs from "node:fs";
import * as path from "node:path";
import { AssemblyError, evaluate } from "../asm/expression";
import { plainJson } from "../jsonc";
import { L } from "../l10n";
import {
  EmulatorFolder,
  coreName,
  emulatorInstalled,
  emulatorOnPath,
  hasDebugger,
  inEmulatorFolder,
  places,
} from "../setup/find";
import { MachineConfig } from "../emu/prepare";

/** コマンドの書き方の間違いか、必要なものがないことを表すエラー。終了コードは 2 になる。 */
export class UsageError extends Error {}

/** コマンドの名前より後の引数を分けたもの。 */
export interface Arguments {
  /** オプションでない語（ファイルなど）。書かれた順。 */
  readonly words: string[];
  /** オプションの長い名前と、その値。同じものを何度か書くと値が並ぶ。値を取らないものは空文字か true。 */
  readonly options: Map<string, string[]>;
}

/** 値を取らないオプション。ほかは値を取る（--ram 64 か --ram=64）。 */
const ALONE = new Set(["json", "help", "force", "no-screen", "no-labels", "no-addresses", "no-bytes"]);
/** 短いオプションと別名の、長い名前。e500asm、e500dasm に合わせてある。 */
const SHORT: Readonly<Record<string, string>> = {
  h: "help",
  o: "out",
  f: "format",
  l: "listing",
  s: "symbols",
  I: "include",
  D: "define",
  output: "out",
};

/**
 * 引数を、語とオプションに分ける。
 * -- より後はすべて語になる。「- と英字」で始まらないものも語（-1 は値や語に使える）。
 * @param args コマンドの名前より後の引数。
 * @param known そのコマンドが受け付けるオプションの長い名前。help はいつでも受け付ける。
 * @returns 分けた引数。
 * @throws {UsageError} 知らないオプション、値の要るオプションに値がない、値を取らないオプションに値があるとき。
 */
export function parseArguments(args: readonly string[], known: ReadonlySet<string>): Arguments {
  const words: string[] = [];
  const options = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    // -- より後は、- で始まるファイル名なども語にする。
    if (argument === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    if (!/^--?[a-z]/i.test(argument)) {
      words.push(argument);
      continue;
    }
    const match = /^--?([^=]+)(?:=(.*))?$/s.exec(argument)!;
    const name = SHORT[match[1]] ?? match[1];
    if (!known.has(name) && name !== "help") {
      throw new UsageError(L(`知らないオプションです: ${argument}`, `Unknown option: ${argument}`));
    }

    let value = match[2] ?? "";
    // 値を取らないオプション: --force=true は付けたのと同じ、--force=false は付けないのと同じ。
    if (match[2] !== undefined && ALONE.has(name)) {
      if (!/^(true|false)$/i.test(value)) {
        throw new UsageError(L(`--${name} に値は付きません: ${argument}`, `--${name} takes no value: ${argument}`));
      }
      if (/^false$/i.test(value)) continue;
    }
    // = がなければ、次の引数が値。次が知っているオプション（-l のような短いものも）なら、値の書き忘れとみなす。
    if (match[2] === undefined && !ALONE.has(name)) {
      const next = /^--?([a-z][a-z-]*)(?:=|$)/i.exec(args[i + 1] ?? "");
      const nextName = next && (SHORT[next[1]] ?? next[1]);
      if (i + 1 >= args.length || (nextName && (known.has(nextName) || ALONE.has(nextName)))) {
        throw new UsageError(L(`${argument} に値がありません。`, `${argument} has no value.`));
      }
      value = args[++i];
    }
    options.set(name, [...(options.get(name) ?? []), value]);
  }
  return { words, options };
}

/**
 * オプションの値を返す。何度か書かれたときは最後のもの。
 * @param args 分けた引数。
 * @param name オプションの長い名前。
 * @returns 値。値を取らないオプションなら空文字か true。書かれていなければ undefined。
 */
export const last = (args: Arguments, name: string): string | undefined => args.options.get(name)?.at(-1);

/**
 * 数を取るオプションの値を返す。
 * @param args 分けた引数。
 * @param name オプションの長い名前。
 * @param fallback 書かれていないときの値。
 * @returns 0 以上の数（小数もある）。
 * @throws {UsageError} 数でないか、負のとき。
 */
export function numberOption(args: Arguments, name: string, fallback: number): number {
  const text = last(args, name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || value < 0) {
    throw new UsageError(L(`--${name} は 0 以上の数です: ${text}`, `--${name} takes a number: ${text}`));
  }
  return value;
}

/**
 * アドレスを取るオプションの値を返す。e500asm、e500dasm と同じく、いつも 16 進として読む
 * （B8000、$B8000、&HB8000、0xB8000、0B8000h）。
 * @param args 分けた引数。
 * @param name オプションの長い名前。
 * @returns 0〜FFFFFh。書かれていなければ undefined。
 * @throws {UsageError} 16 進でないか、FFFFFh を超えるとき。
 */
export function addressOption(args: Arguments, name: string): number | undefined {
  const text = last(args, name);
  if (text === undefined) return undefined;
  const match = /^(?:\$|&H?|0x)?([0-9A-F]{1,6})h?$/i.exec(text.trim());
  const value = match ? parseInt(match[1], 16) : NaN;
  if (!(value >= 0 && value <= 0xfffff)) {
    throw new UsageError(
      L(
        `--${name} は 16 進のアドレス（00000〜FFFFF）です: ${text}`,
        `--${name} takes a hexadecimal address (00000-FFFFF): ${text}`,
      ),
    );
  }
  return value;
}

/**
 * アセンブラの式（$FF、0FFh、'A'、1+2）で書かれた数を計算する。BASIC の &HFF も読む。
 * @param text 式。ラベルや定数の名前は使えない。
 * @param what エラーの文の先頭に付ける、オプションの名前。
 * @returns 式の値。
 * @throws {UsageError} 式として読めないか、名前を使っているとき。
 */
export function expressionValue(text: string, what: string): number {
  try {
    return Number(
      evaluate(
        text.replace(/&H(?=[0-9A-F])/gi, "$"),
        name => {
          throw new AssemblyError(L(`名前は使えません: ${name}`, `A name cannot be used: ${name}`));
        },
        0,
      ),
    );
  } catch (error) {
    throw new UsageError(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * --define（-D）の 名前=値 を集める。e500asm と同じく、値がなければ 1 とする。
 * @param args 分けた引数。
 * @returns 名前と値。
 * @throws {UsageError} 形が違う、同じ名前（大文字と小文字は区別しない）が 2 度ある、値が式として読めないとき。
 */
export function defines(args: Arguments): Record<string, number> {
  const values: Record<string, number> = {};
  for (const given of args.options.get("define") ?? []) {
    const match = /^([A-Za-z_.][A-Za-z_0-9.]*)(?:=(.+))?$/.exec(given);
    if (!match) throw new UsageError(L(`--define は 名前=値 です: ${given}`, `--define is name=value: ${given}`));
    if (Object.keys(values).some(k => k.toUpperCase() === match[1].toUpperCase())) {
      throw new UsageError(L(`--define の名前が重なっています: ${match[1]}`, `Duplicate --define name: ${match[1]}`));
    }
    values[match[1]] = expressionValue(match[2] ?? "1", `--define ${given}`);
  }
  return values;
}

/** 拡張のフォルダ。このファイルは、その中の out/cli/options.js として動く。 */
export const extensionRoot = path.resolve(__dirname, "..", "..");

/**
 * アプリの設定を置く、OS ごとのフォルダ。
 * @param env 環境変数。
 * @returns フォルダ。Windows で %APPDATA% がなければ undefined。
 */
function settingsBase(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === "win32") return env.APPDATA;
  if (process.platform === "darwin") return path.join(env.HOME ?? "", "Library", "Application Support");
  return path.join(env.HOME ?? "", ".config");
}

/**
 * VS Code のユーザー設定（settings.json）を読む。
 * @param env 環境変数。
 * @returns 設定の名前と値。ファイルがないか、読めないときは空。
 */
function userSettings(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const base = settingsBase(env);
  if (!base) return {};
  try {
    return JSON.parse(plainJson(fs.readFileSync(path.join(base, "Code", "User", "settings.json"), "utf8"))) as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}

/** エミュレータを動かすためのものの場所。e500 check がこのまま表示する。 */
export interface Found {
  /** デバッグサーバー（e500dbg）。ファイルがあるとは限らない。 */
  server: string;
  /** エミュレータのフォルダ。見つからなければ undefined。 */
  emulator?: string;
  /** e500core のファイル。 */
  core?: string;
  /** ROM のファイル。 */
  rom?: string;
  /** 内蔵 RAM の大きさ（KB）。 */
  ram: number;
  /** エミュレータのフォルダをどこで見つけたか（--emulator、PATH など）。見つからなければ空文字。 */
  from: string;
}

/** エミュレータのフォルダの候補。[どこで見つけたか, フォルダ（なければ undefined）]。 */
type Candidate = [string, string | undefined];

/**
 * エミュレータ、ROM、デバッグサーバーの場所を決める。あるかどうかは machine が確かめる。
 * @param args 分けた引数（--emulator、--core、--rom、--ram、--server を見る）。
 * @param env 環境変数。
 * @returns 決めた場所。
 * @throws {UsageError} --ram が数でないとき。
 */
export function find(args: Arguments, env: NodeJS.ProcessEnv = process.env): Found {
  const settings = userSettings(env);
  /**
   * ユーザー設定の pcE500.* を返す。
   * @param key pcE500. より後の名前。
   * @returns 設定の文字。空か、${workspaceFolder} などの変数を含むとき（ここでは展開できない）は undefined。
   */
  const set = (key: string): string | undefined => {
    const value = settings[`pcE500.${key}`];
    return typeof value === "string" && value.trim() && !value.includes("${") ? value.trim() : undefined;
  };
  const beside = path.resolve(extensionRoot, "..", "..", "..", "Emulator");
  const where = places([], env);

  // 指定されたものを先に使う。なければ、探した場所のうち、必要なものが全部あるところを選ぶ。
  const said: Candidate[] = [
    ["--emulator", last(args, "emulator")],
    ["PCE500_EMULATOR", env.PCE500_EMULATOR],
    [L("VS Code の設定", "VS Code's settings"), set("emulatorPath")],
  ];
  const looked: Candidate[] = [
    ["PATH", emulatorOnPath(where)],
    [L("インストール先", "installed"), emulatorInstalled(where)],
    [L("リポジトリの隣", "beside the repository"), fs.existsSync(beside) ? beside : undefined],
  ];
  /**
   * デバッグ用の関数がある e500core と、ROM の両方があるか。
   * @param candidate 調べる候補。
   * @returns 両方あれば true。
   */
  const whole = ([, folder]: Candidate): boolean => {
    const inside = folder ? inEmulatorFolder(folder, where) : {};
    return !!inside.core && hasDebugger(inside.core) && !!inside.rom;
  };
  const [from, emulator] = said.find(([, f]) => f) ??
    looked.find(whole) ??
    looked.find(([, f]) => f) ?? ["", undefined];
  const inside: EmulatorFolder = emulator ? inEmulatorFolder(path.resolve(emulator), where) : {};

  // 内蔵 RAM は、--ram、VS Code の設定（--rom で別の ROM を選んだときは使わない）、ROM の機種の順に決める。
  let ram: number | undefined;
  if (last(args, "ram") !== undefined) {
    ram = numberOption(args, "ram", 32);
  } else if (typeof settings["pcE500.ramKB"] === "number" && !last(args, "rom")) {
    ram = settings["pcE500.ramKB"];
  }
  const rom = romFile(last(args, "rom"), inside.rom) ?? env.PCE500_ROM ?? env.E500_ROM ?? set("romPath") ?? inside.rom;
  return {
    server:
      last(args, "server") ??
      set("serverPath") ??
      path.join(extensionRoot, "out", "server", process.platform === "win32" ? "e500dbg.exe" : "e500dbg.dll"),
    emulator,
    core: last(args, "core") ?? env.PCE500_CORE ?? env.E500_CORE ?? set("corePath") ?? inside.core,
    rom,
    // 64 KB の機種は、ROM のファイルの名前で見分ける。
    ram: ram ?? (rom && /E550|E650|1490|U6000/i.test(path.basename(rom)) ? 64 : 32),
    from,
  };
}

/**
 * --rom の値から ROM のファイルを決める。ファイルのほか、ふだんの ROM の隣にあるものの名前の一部（8.5、E650）でもよい。
 * @param given --rom の値。
 * @param usual エミュレータのフォルダで見つけた、ふだんの ROM。
 * @returns ROM のファイル。名前の一部に当たるものがいくつかあれば、名前の順で最初のもの。当たらなければ given のまま。
 */
function romFile(given: string | undefined, usual: string | undefined): string | undefined {
  if (!given || fs.existsSync(given) || !usual) return given;
  const folder = path.dirname(usual);
  const found = fs
    .readdirSync(folder)
    .filter(f => /\.rom$/i.test(f) && f.toUpperCase().includes(given.toUpperCase()))
    .sort();
  return found.length > 0 ? path.join(folder, found[0]) : given;
}

/**
 * エミュレータを起動するための場所と大きさを返す。足りないものがあれば、何を指定すればよいかを言って止まる。
 * @param args 分けた引数。
 * @returns startMachine に渡す設定。
 * @throws {UsageError} 対応していない OS か、デバッグサーバー、e500core、ROM のどれかがないとき。
 */
export function machine(args: Arguments): MachineConfig {
  const found = find(args);
  if (!["win32", "linux", "darwin"].includes(process.platform)) {
    throw new UsageError(
      L(
        "エミュレータとの連携は Windows、Linux、macOS で動きます（asm、dis、lint、bin、help、new は使えます）。",
        "The emulator works on Windows, Linux and macOS (asm, dis, lint, bin, help and new work).",
      ),
    );
  }
  if (!fs.existsSync(found.server)) {
    throw new UsageError(
      L(`デバッグサーバーがありません: ${found.server}`, `The debug server is missing: ${found.server}`),
    );
  }
  if (!found.core || !fs.existsSync(found.core)) {
    throw new UsageError(
      L(
        `エミュレータ（${coreName(process.platform)}）が見つかりません。--emulator フォルダ、環境変数 PCE500_EMULATOR、VS Code の設定 pcE500.emulatorPath のどれかで指定してください。`,
        `The emulator (${coreName(process.platform)}) was not found. Give --emulator FOLDER, PCE500_EMULATOR in the environment, or the VS Code setting pcE500.emulatorPath.`,
      ),
    );
  }
  if (!found.rom || !fs.existsSync(found.rom)) {
    throw new UsageError(
      found.rom
        ? L(`ROM が見つかりません: ${found.rom}`, `The ROM was not found: ${found.rom}`)
        : L(
            `${found.emulator ?? found.core} に ROM（*.ROM）がありません。ROM のあるエミュレータのフォルダを --emulator、環境変数 PCE500_EMULATOR、VS Code のユーザー設定 pcE500.emulatorPath のどれかで指定するか、--rom で ROM を指定してください。`,
            `${found.emulator ?? found.core} has no ROM (*.ROM). Name the folder of an emulator with ROMs by --emulator, PCE500_EMULATOR in the environment or the VS Code user setting pcE500.emulatorPath, or the ROM by --rom.`,
          ),
    );
  }
  return { server: found.server, core: found.core, rom: found.rom, ram: found.ram };
}
