// コマンド「e500asm でアセンブル」が、アセンブラをどう起動するかを決める。
// .cmd と .bat は cmd.exe が動かす。cmd.exe は引用符の外の & | < > ( ) ^ をコマンドの文法として読むので、
// a&calc&.asm という名前のファイルを渡すと calc が動いてしまう。% はさらに困る。引用符の中でも置き換えられ
// （%CMDCMDLINE:~-1% は引用符になる）、打ち消す書き方もない。
import * as fs from "node:fs";
import * as path from "node:path";
import { L } from "../l10n";

/** プロセスの起動のしかた。 */
export interface Invocation {
  /** 起動する実行ファイル。 */
  readonly file: string;
  /** 実行ファイルに渡す引数。 */
  readonly args: readonly string[];
  /** true なら引数に手を加えずに渡す（cmd.exe のコマンドラインは、もう引用符で囲んである）。 */
  readonly verbatim: boolean;
}

/**
 * アセンブラの起動のしかたを決める。
 * .cmd と .bat は、すぐ下の app フォルダに同じ名前の .exe があればそれを使い、なければ cmd.exe で動かす。
 * @param command 設定にあるアセンブラのパスか、コマンドの名前。
 * @param args アセンブラへの引数。
 * @param comSpec cmd.exe のパス。省くと環境変数 ComSpec。
 * @returns 起動のしかた。
 * @throws {Error} .cmd / .bat を通すと壊れる文字（" % 改行）が引数にあるとき。
 */
export function assemblerInvocation(
  command: string,
  args: readonly string[],
  comSpec = process.env.ComSpec,
): Invocation {
  if (!/\.(?:cmd|bat)$/i.test(command)) return { file: command, args: [...args], verbatim: false };
  // リポジトリの .cmd は app フォルダの .exe を起動するだけなので、.exe を直接使う。
  const own = path.join(path.dirname(command), "app", path.basename(command).replace(/\.(?:cmd|bat)$/i, ".exe"));
  if (path.isAbsolute(command) && fs.existsSync(own)) return { file: own, args: [...args], verbatim: false };
  const parts = [command, ...args];
  // 二重引用符と改行は、下で付ける引用符を終わらせてしまう。どちらも Windows のファイル名には使えない。
  const unsafe = parts.find(part => /["%\r\n]/.test(part));
  if (unsafe !== undefined) {
    throw new Error(
      L(
        `.cmd / .bat 経由では使用できない文字を含む引数があります: ${unsafe}`,
        `An argument contains a character that cannot go through a .cmd / .bat: ${unsafe}`,
      ),
    );
  }
  // /s を付けると外側の引用符だけが外れ、中の引数はそれぞれ引用符で囲まれたまま残る。
  const commandLine = parts.map(part => `"${part}"`).join(" ");
  return { file: comSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${commandLine}"`], verbatim: true };
}
