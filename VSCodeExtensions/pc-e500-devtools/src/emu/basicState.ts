// BASIC のプログラムや、プロンプトで打った行が、どう終わったかを調べる。
// 利用者が見るのと同じように、画面の文字から読み取る。
import { EmulatorClient } from "./client";

/** エラーメッセージの表を探すときに、一度に読む大きさ（64KB）。 */
const SEARCH_SIZE = 0x10000;

/** 表の先頭から読むバイト数。 */
const TABLE_SIZE = 1100;

/** 最後のエラーの行番号（ERL）を ROM が置くアドレス。2 バイトで、下位が先。 */
const ERROR_LINE_ADDRESS = 0xbf87c;

/**
 * BASIC のエラーメッセージを ROM から読む。ROM の中では、00h で終わる文字列の表になっている。
 * @param client 接続している本体。
 * @returns メッセージの一覧。先頭は必ず "Error"。表が見つからなければ "Error" だけ。
 */
async function errorTexts(client: EmulatorClient): Promise<string[]> {
  for (const [from, length] of [
    [0xe0000, SEARCH_SIZE],
    [0x30000, SEARCH_SIZE],
  ]) {
    const bytes = await client.read(from, length);
    const start = bytes.indexOf("Syntax error\0Direct command error\0", 0, "latin1");
    if (start < 0) continue;

    const texts = bytes
      .subarray(start, start + TABLE_SIZE)
      .toString("latin1")
      .split("\0");
    // ASCII でない文字列が出てきたら、そこで表は終わり。出てこなければ、途中で切れた最後の 1 つを除く。
    const end = texts.findIndex(t => !/^[ -~]*$/.test(t));
    return ["Error", ...texts.slice(0, end < 0 ? -1 : end).filter(t => t !== "")];
  }
  return ["Error"];
}

/**
 * BASIC の状態。running は実行中、ended はプロンプトに戻った、error はエラーで止まった、
 * menu は BASIC の外（暴走の後のメニュー、電源 OFF、NO MEMORY）。
 */
export type BasicState = "running" | "ended" | "error" | "menu";

/** BASIC の状態を調べる。ROM のメッセージを覚えておくので、起動した本体 1 台に 1 つ作る。 */
export class BasicWatch {
  /**
   * create から作る。
   * @param client 接続している本体。
   * @param texts この ROM のエラーメッセージ。
   */
  private constructor(
    private readonly client: EmulatorClient,
    private readonly texts: readonly string[],
  ) {}

  /**
   * ROM のエラーメッセージを読んで、調べる用意をする。
   * @param client 起動の済んだ本体。
   * @returns 状態を調べるオブジェクト。
   */
  static async create(client: EmulatorClient): Promise<BasicWatch> {
    return new BasicWatch(client, await errorTexts(client));
  }

  /**
   * 今の状態を調べる。
   * @param broken ON/BRK を押した後なら true。このときの Break は頼んだ結果なので、エラーにしない。
   * @returns 状態と、error のときはその文字（「Division by Zero in 30」など）。
   */
  async look(broken = false): Promise<{ state: BasicState; error?: string }> {
    const mode = await this.client.mode();
    const screen = (await this.client.screen()).text ?? "";
    if ((!mode.run && !mode.pro) || (await this.client.registers()).off || screen.trim() === "NO MEMORY") {
      return { state: "menu" };
    }
    if (mode.busy) return { state: "running" };
    const error = errorOnScreen(screen, this.texts, broken, await this.errorLine());
    return error === undefined ? { state: "ended" } : { state: "error", error };
  }

  /**
   * 最後のエラーの行番号（ERL）を ROM の作業域から読む。
   * @returns 行番号。置き場所の違う ROM 2.1 では undefined。
   */
  private async errorLine(): Promise<number | undefined> {
    if (this.client.info?.romVersion.startsWith("2.1")) return undefined;
    const bytes = await this.client.read(ERROR_LINE_ADDRESS, 2);
    return bytes[0] | (bytes[1] << 8);
  }
}

/**
 * 止まった本体の画面から、エラーの表示を探す。
 *
 * 「Division by Zero in 30」は、プログラムがカーソルをどこに残していても、右に何を描いていても見つける。
 * ただし行番号は、ROM が覚えているエラーの行と合うものだけを認める。行番号のない形は、プロンプトがない
 * ときだけ認める。「>」はプログラムが表示したものかもしれないが、文字のすぐ下に 1 つだけあれば
 * プロンプトなので、その上の文字はプログラムの表示とみなす。
 * @param screen 画面の文字。行は改行で区切る。
 * @param texts ROM のエラーメッセージの一覧。
 * @param broken ON/BRK を押した後なら true。Break をエラーにしない。
 * @param errorLine ROM が覚えているエラーの行番号。分からなければ undefined で、どの行番号も認める。
 * @returns エラーの文字。なければ undefined。
 */
export function errorOnScreen(
  screen: string,
  texts: readonly string[],
  broken: boolean,
  errorLine: number | undefined,
): string | undefined {
  const lines = screen.split("\n").map(l => l.trim());
  const prompt = lines.some(l => l.startsWith(">"));
  const found: string[] = [];

  // 「Error」はほかのメッセージの先頭にもなるので、長いものから比べる。
  const longest = [...texts].sort((a, b) => b.length - a.length);
  lines.forEach((line, row) => {
    if (/^Direct command error(?: {2}|$)/.test(line)) {
      found.push("Direct command error");
      return;
    }

    // すぐ下が「>」だけの行なら、この行はプログラムの表示。
    if (lines[row + 1] === ">") return;

    const broke = /^Break(?: in \d{1,5})?(?= |$)/.exec(line)?.[0];
    if (broke && !broken && (broke !== "Break" || !prompt)) {
      found.push(broke);
      return;
    }

    for (const text of longest) {
      if (!line.startsWith(text)) continue;
      const at = /^ in (\d{1,5})(?= |$)/.exec(line.slice(text.length));
      if (
        at
          ? errorLine === undefined || Number(at[1]) === errorLine
          : !prompt && /^(?: {2}|$)/.test(line.slice(text.length))
      ) {
        found.push(text + (at?.[0] ?? ""));
        return;
      }
    }
  });

  // 何のエラーか分かるものを、「Error」で始まるものより優先する。
  return found.find(e => !/^Error\b/.test(e)) ?? found[0];
}
