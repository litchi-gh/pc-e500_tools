// BASIC のプログラムをエミュレータで動かし、行ごとに止める。
//
// プログラムは、本体が読むときと同じように CE-140F から LOAD "X:名前.BAS" で読み込むので、
// 中間コードにするのは ROM 自身である。行は、インタプリタがその行を始めるところでとらえる。
// インタプリタは最初に行の先頭の中間コードを読み、その命令は ROM の決まった 1 か所にある
// （読み出した後のアドレスは、ROM 7.2 で F5EDAh、PC-E650 の 8.5 で F5778h）。この場所を RUN の
// 最初の行で学び、以後はそこからの読み出しだけで止める。文の残りの読み出し、DATA を探す READ、
// LIST などは止まらずに通り過ぎる。プログラムには手を加えず、液晶にも何も出さない。
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  BasicLine,
  BasicVariable,
  driveName,
  encodeSource,
  encodeValue,
  findVariable,
  parseProgram,
  readBasicVariables,
  sourceLineNumbers,
} from "./basic";
import { EmulatorClient, Stopped } from "./client";
import { L } from "../l10n";

/** CPU の 1 秒あたりのサイクル数。 */
const CPU_HZ = 768000;

/** 一時停止を待つ間に BUSY を見る間隔（ミリ秒）。 */
const BUSY_CHECK_MS = 200;

/**
 * LOAD の後の画面に、エラーの表示がないことを確かめる。打った LOAD の行を除いた、最後の 2 行を見る。
 * @param screen 画面の文字。行は改行で区切る。
 * @throws エラーの表示があるとき。
 */
function checkNoLoadError(screen: string): void {
  if (
    /error/i.test(
      screen
        .split("\n")
        .filter(l => !/LOAD "X:/.test(l))
        .slice(-2)
        .join(" "),
    )
  ) {
    throw new Error(L(`LOAD でエラーになりました。画面:\n${screen}`, `LOAD failed with an error. Screen:\n${screen}`));
  }
}

/**
 * ソースの行が全部、本体に入ったことを確かめる。
 * @param source プログラムのソース。
 * @param lines RAM に入った行の一覧。
 * @param screen 画面の文字。エラーの文に付ける。
 * @throws 1 行も入っていないか、入らなかった行があるとき。
 */
function checkAllLoaded(source: string, lines: readonly BasicLine[], screen: string): void {
  if (lines.length === 0) {
    throw new Error(
      L(`プログラムを読み込めませんでした。画面:\n${screen}`, `The program could not be loaded. Screen:\n${screen}`),
    );
  }

  // LOAD は、読めない行（長すぎる、文がないなど）で止まり、その前の行だけを残す。
  const have = new Set(lines.map(l => l.number));
  const missing = sourceLineNumbers(source).find(n => n !== undefined && !have.has(n));
  if (missing !== undefined) {
    throw new Error(
      L(
        `${missing} 行を読み込めませんでした（行が長すぎる、文がないなど。その後の行も入っていません）。画面:\n${screen}`,
        `Line ${missing} could not be loaded (too long, nothing after its number ...), nor what follows it. Screen:\n${screen}`,
      ),
    );
  }
}

/** 本体に読み込んだ BASIC のプログラム 1 つ。行でのブレークポイント、ステップ、変数の読み書きを受け持つ。 */
export class BasicSession {
  /** インタプリタが行を始める場所（先頭の中間コードを読む命令の、次のアドレス）。学ぶまでは undefined。 */
  private dispatch?: number;
  /** 全部の行の先頭で止めるとき（ステップと一時停止）は true。 */
  private stepping = false;
  /** 頼まれて、まだ止まっていない一時停止。どの依頼かを見分けるための空のオブジェクト。 */
  private pausing?: object;
  /** ブレークポイントを置いた BASIC の行番号。 */
  private breakAt = new Set<number>();
  /** X: としてつないでいる一時フォルダ。片付けた後は undefined。 */
  private folder?: string;
  /** 一時フォルダに置いたプログラムの中身。書き換えられたかどうかを見るために覚える。 */
  private source: Buffer = Buffer.alloc(0);
  /** 知らせを出す先。 */
  private log: (text: string) => void = () => undefined;

  /**
   * load から作る。
   * @param client 接続している本体。
   * @param name CE-140F でのファイル名（「SUM.BAS」など）。
   * @param lines RAM に入った行の一覧。
   */
  private constructor(
    readonly client: EmulatorClient,
    readonly name: string,
    readonly lines: BasicLine[],
  ) {}

  /**
   * BASIC のプロンプトで、ソースを CE-140F から LOAD し、ROM が各行を置いた場所を読む。
   * CE-140F のディスクには、このプログラムだけの一時フォルダを使う。
   * @param client プロンプトで待っている本体。
   * @param fileName PC でのファイル名。CE-140F の 8.3 形式に直して使う。
   * @param source プログラムのソース。
   * @param log 知らせを出す先。
   * @returns 読み込んだプログラム。
   * @throws LOAD が終わらない、エラーになった、または入らなかった行があるとき。一時フォルダは消してある。
   */
  static async load(
    client: EmulatorClient,
    fileName: string,
    source: string,
    log: (text: string) => void = () => undefined,
  ): Promise<BasicSession> {
    const { bytes, unsupported, skipped } = encodeSource(source);
    if (unsupported) {
      log(
        L(
          `本体の文字にない文字があるため省きました: ${unsupported}`,
          `Left out characters the machine does not have: ${unsupported}`,
        ),
      );
    }
    if (skipped) {
      log(L(`行番号のない行を ${skipped} 行省きました。`, `Left out ${skipped} line(s) with no line number.`));
    }

    const name = driveName(fileName);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pce500-basic-"));
    fs.writeFileSync(path.join(folder, name), bytes);
    try {
      await client.diskMount(folder);
      await client.tap("C-CE");
      await client.type(`LOAD "X:${name}"\n`);
      await client.run(CPU_HZ * 30, { untilTyped: true, settle: CPU_HZ });

      // BUSY が消えるまで待つ。LOAD は 1 秒に 160 バイトほど読むので、上限（秒）はその 3 倍あまりに 60 秒を足す。
      const limit = 60 + bytes.length / 50;
      let spent = 0;
      for (; spent < limit && (await client.mode()).busy; spent += 0.5) await client.run(CPU_HZ / 2);

      const screen = (await client.screen()).text ?? "";
      if (spent >= limit) {
        throw new Error(L(`LOAD が終わりません。画面:\n${screen}`, `LOAD does not end. Screen:\n${screen}`));
      }
      checkNoLoadError(screen);

      const lines = await BasicSession.readLines(client);
      checkAllLoaded(source, lines, screen);

      const session = new BasicSession(client, name, lines);
      session.folder = folder;
      session.source = bytes;
      session.log = log;
      log(
        L(
          `${name} を CE-140F から読み込みました（${lines.length} 行）。`,
          `Loaded ${name} from the CE-140F (${lines.length} lines).`,
        ),
      );
      return session;
    } catch (error) {
      fs.rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * RAM にあるプログラムの行を、ROM の指しているプログラムのブロックから読む。
   * @param client 接続している本体。
   * @returns 行の一覧。ブロックの形が違う、または空のときは空の配列。
   */
  static async readLines(client: EmulatorClient): Promise<BasicLine[]> {
    // ROM は、プログラムのブロックのアドレスを内部 RAM の CBh〜CDh に置く。
    const imem = await client.internalMemory();
    const block = imem[0xcb] | (imem[0xcc] << 8) | (imem[0xcd] << 16);

    // ブロックのヘッダ（22h バイト）: 先頭が FBh、+16h の 3 バイトが使っている大きさ。
    const head = await client.read(block, 0x22);
    const used = head[0x16] | (head[0x17] << 8) | (head[0x18] << 16);
    if (head[0] !== 0xfb || used < 0x36 || used > 0x40000) return [];
    return parseProgram(await client.read(block, used), block);
  }

  /**
   * 今の変数を RAM から読む。
   * @returns 名前の順に並べた変数。使っていない A〜Z も含む。
   */
  async variables(): Promise<BasicVariable[]> {
    return (await this.variablesAndLetters()).variables;
  }

  /**
   * 今の変数と、プログラムが使う A〜Z を読む。一覧に出す変数は isShown で選ぶ。
   * @returns variables は名前の順の変数、letters はプログラムが使う A〜Z、address は変数のブロックのアドレス。
   */
  variablesAndLetters(): Promise<{ variables: BasicVariable[]; letters: Set<string>; address: number }> {
    return readBasicVariables((a, n) => this.client.read(a, n), this.client.info?.internalKB ?? 32);
  }

  /**
   * 変数か配列の要素を、RAM の今ある場所で書き換える。行の始まりで止まっているときだけ使う。
   * ほかの所では、インタプリタがその変数を使っている途中かもしれない。
   * @param name BASIC での名前（S、B$、P(1) など）。
   * @param typed 入力された値。
   * @returns 書いた後に読み直した値の表示。
   * @throws 変数がまだないとき、値を入れられないとき。
   */
  async setVariable(name: string, typed: string): Promise<string> {
    const { variables, address } = await this.variablesAndLetters();
    const found = findVariable(variables, name);
    if (!found?.place) throw new Error(L(`変数 ${name} はまだありません。`, `There is no variable ${name} yet.`));
    const bytes = encodeValue(found.place, typed);
    if (bytes.length) await this.client.write(address + found.place.offset, bytes);
    return findVariable((await this.variablesAndLetters()).variables, name)?.value ?? "";
  }

  /**
   * 先頭の中間コードがそのアドレスにある行を探す。
   * @param address 読み出しで止まったアドレス。
   * @returns その行。アドレスがないか、行の先頭でなければ undefined。
   */
  lineAt(address: number | undefined): BasicLine | undefined {
    return address === undefined ? undefined : this.lines.find(l => l.first === address);
  }

  /**
   * 行番号で行を探す。
   * @param number BASIC の行番号。
   * @returns その行。プログラムになければ undefined。
   */
  lineNumbered(number: number): BasicLine | undefined {
    return this.lines.find(l => l.number === number);
  }

  /**
   * ブレークポイントを置き換える。
   * @param numbers 止めたい BASIC の行番号。プログラムにない番号は除く。
   * @returns 実際に置いた行番号。
   */
  async setBreakpoints(numbers: Iterable<number>): Promise<number[]> {
    this.breakAt = new Set([...numbers].filter(n => this.lineNumbered(n)));
    if (!this.stepping) await this.arm();
    return [...this.breakAt];
  }

  /** 読み出しで止める場所を本体に伝える。ステップ中は全部の行の先頭、ほかはブレークポイントの行だけ。 */
  private async arm(): Promise<void> {
    const lines = this.stepping ? this.lines : this.lines.filter(l => this.breakAt.has(l.number));
    await this.client.watchReads(
      lines.map(l => l.first),
      this.dispatch,
    );
  }

  /**
   * RUN を打ち、最初の行の始まりまで最高速で動かして、ROM が行を始める場所を学ぶ。本体はそこで止まっている。
   * @returns 最初の行。
   * @throws 20 秒分動かしても最初の行に着かないとき。
   */
  async runToFirstLine(): Promise<BasicLine> {
    const first = this.lines[0];
    // 行を始める場所をまだ知らないので、どこからの読み出しでも止める。
    await this.client.watchReads([first.first]);
    await this.client.tap("C-CE");
    await this.client.type("RUN\n");
    const result = await this.client.run(CPU_HZ * 20);
    if (result.reason !== "read" || result.address !== first.first) {
      const screen = (await this.client.screen()).text ?? "";
      throw new Error(
        L(
          `RUN で最初の行 ${first.number} に着きませんでした（${result.reason}）。画面:\n${screen}`,
          `RUN did not reach the first line ${first.number} (${result.reason}). Screen:\n${screen}`,
        ),
      );
    }
    this.dispatch = result.pc;
    await this.arm();
    return first;
  }

  /** ROM が行を始める場所（読み出した命令の次のアドレス）。runToFirstLine で学ぶまでは undefined。 */
  get dispatchAddress(): number | undefined {
    return this.dispatch;
  }

  /**
   * 続ける。次のブレークポイントの行で止まり、client が "stopped" を知らせる。
   * @param speed 速さ（1 が実機と同じ、0 が最高速）。省くと今の速さのまま。
   */
  async continue(speed?: number): Promise<void> {
    this.pausing = undefined;
    this.stepping = false;
    await this.arm();
    await this.client.continue(speed);
  }

  /**
   * 次に始まる行まで動かす。それがどの行でも止まる。
   * @param speed 速さ（1 が実機と同じ、0 が最高速）。省くと今の速さのまま。
   */
  async step(speed?: number): Promise<void> {
    this.pausing = undefined;
    this.stepping = true;
    await this.arm();
    await this.client.continue(speed);
  }

  /**
   * 本体が止まったときに呼ぶ。ステップのために止める場所を広げていたら、ブレークポイントだけに戻す。
   * @param stop 本体の止まり方。
   * @returns 始まりで止まった行。行の始まりでなければ undefined。
   */
  async stopped(stop: Stopped): Promise<BasicLine | undefined> {
    const wasStepping = this.stepping;
    this.pausing = undefined;
    this.stepping = false;
    if (wasStepping) await this.arm();
    return stop.reason === "read" ? this.lineAt(stop.address) : undefined;
  }

  /**
   * 次の行の始まりで止める。プログラムの実行中（BUSY の点いている間。長い BEEP、WAIT、INPUT も含む）は
   * 次の行まで待ち、実行中でなければその場で止める。待っている間にもう一度呼ぶと、行の途中でもすぐ止める。
   */
  async pause(): Promise<void> {
    const client = this.client;
    if (this.pausing) {
      await client.pause();
      return;
    }
    const asked = (this.pausing = {});
    this.stepping = true;
    await this.arm();

    // BUSY が 2 回続けて消えていたら、動いていないとみなす。1 回だけなら、行と行の間の一瞬かもしれない。
    let idleCount = 0;
    /** BUSY を 1 回見て、動いていなければ止め、まだ動いていれば次の回を予約する。 */
    const watch = async (): Promise<void> => {
      // 待つ間に止まったか、続けられたか、別の一時停止になったら、この見張りは終わる。
      if (this.pausing !== asked || !client.alive || !client.running) return;
      idleCount = (await client.mode()).busy ? 0 : idleCount + 1;
      if (this.pausing !== asked || !client.running) return;
      if (idleCount >= 2) {
        await client.pause();
      } else {
        setTimeout(() => void watch().catch(() => undefined), BUSY_CHECK_MS);
      }
    };
    setTimeout(() => void watch().catch(() => undefined), BUSY_CHECK_MS);
  }

  /** X: を読み込んだときの中身に戻す。プログラムだけを残し、ほかのファイルは消す。 */
  restoreDisk(): void {
    if (!this.folder) return;
    for (const entry of fs.readdirSync(this.folder)) {
      if (entry !== this.name) {
        try {
          fs.rmSync(path.join(this.folder, entry), { recursive: true, force: true });
        } catch {
          /* 本体が開いているファイルは消せないので、残す */
        }
      }
    }
    fs.writeFileSync(path.join(this.folder, this.name), this.source);
  }

  /** 一時フォルダを片付ける。プログラムか利用者が X: に書いたファイルがあれば、フォルダを残して場所を知らせる。 */
  dispose(): void {
    const folder = this.folder;
    this.folder = undefined;
    if (!folder) return;
    // 同じ名前でも、SAVE で書き換えられたプログラムは利用者のものなので消さない。
    const own = path.join(folder, this.name);
    try {
      if (fs.existsSync(own) && fs.readFileSync(own).equals(this.source)) fs.rmSync(own);
      if (fs.readdirSync(folder).length > 0) {
        this.log(L(`X: に書かれたファイルを残しました: ${folder}`, `Kept the files written to X: ${folder}`));
      } else {
        fs.rmdirSync(folder);
      }
    } catch {
      /* e500dbg がまだ開いているときは、一時フォルダに残す */
    }
  }
}
