// デバッグサーバー e500dbg（server/）との会話。標準入出力に 1 行 1 つの JSON を流す。
// コマンドと通知の一覧は docs/design/06_DEBUG_SERVER.md にある。
import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as readline from "node:readline";
import { isEnglish, L } from "../l10n";

/** CPU のレジスタと状態。 */
export interface Registers {
  /** A（8 ビット）。BA の下位。 */
  A: number;
  /** IL（8 ビット）。I の下位。 */
  IL: number;
  /** BA（16 ビット）。 */
  BA: number;
  /** I（16 ビット）。 */
  I: number;
  /** X（20 ビット）。 */
  X: number;
  /** Y（20 ビット）。 */
  Y: number;
  /** U（20 ビット）。 */
  U: number;
  /** S（20 ビット）。 */
  S: number;
  /** 次に実行する命令のアドレス（20 ビット）。 */
  P: number;
  /** フラグ。ビット 0 が C、ビット 1 が Z。 */
  F: number;
  /** 電源が OFF か。 */
  off: boolean;
  /** HALT で待っているか。 */
  halt: boolean;
  /** 未定義命令で止まっているか。 */
  fault: boolean;
  /** リセットからのサイクル数。 */
  cycles: number;
}

/** 呼び出し履歴の 1 段。 */
export interface Frame {
  /** 呼んだ命令のアドレス。割り込みなら、受けた所。 */
  site: number;
  /** 飛び先のアドレス。 */
  target: number;
  /** リターンアドレスを積んだ後の S。 */
  sp: number;
  /** 割り込みか。 */
  interrupt: boolean;
}

/** 液晶の画面。点の並びはどれも 240 × 32 を行ごとに左から。 */
export interface Screen {
  /** 点。8 点を 1 バイトに詰め、最上位ビットが左（base64）。 */
  pixels: string;
  /** シンボルの 4 バイト（コアの e500_symbols の 0、4、5、6 番）。 */
  symbols: number[];
  /** 画面の文字（40 × 4）。screen の応答だけに付く。 */
  text?: string;
  /** 点の濃さ（1 点 1 バイト、0〜255、base64）。灰色の点があるときだけ付く。 */
  shade?: string;
  /**
   * 前の画面から、液晶の走査でその行が選ばれたうち、点が点いていた割合（1 点 1 バイト、0〜255、base64）。
   * frame の通知だけに、点と違うときだけ付く。
   */
  scan?: string;
}

/** 止まったことの通知。 */
export interface Stopped {
  /** 止まった理由。"read" は、見張っているアドレスを命令が読んだ（その命令は実行した後で、pc はその次）。 */
  reason: "breakpoint" | "step" | "pause" | "exception" | "return" | "read";
  /** 次に実行する命令のアドレス。 */
  pc: number;
  /** 呼んだルーチンが残したレジスタ。"return" のときだけ。 */
  registers?: Registers;
  /** 読まれたアドレス。"read" のときだけ。 */
  address?: number;
}

/** run（最高速で動かす）の結果。 */
export interface RunResult {
  /** 止まった理由。"idle" はキーを打ち終えた、"timeout" はサイクルを使い切った。ほかは Stopped と同じ。 */
  reason: "return" | "breakpoint" | "exception" | "timeout" | "idle" | "read";
  /** 動いたサイクル数。 */
  cycles: number;
  /** 次に実行する命令のアドレス。 */
  pc: number;
  /** 呼んだルーチンが残したレジスタ。"return" のときだけ。 */
  registers?: Registers;
  /** 読まれたアドレス。"read" のときだけ。 */
  address?: number;
}

/** 逆アセンブルした 1 命令。 */
export interface Instruction {
  /** 先頭のアドレス。 */
  address: number;
  /** バイト列（大文字の 16 進を続けて書いたもの）。 */
  bytes: string;
  /** ニーモニックとオペランド。 */
  text: string;
  /** 分岐か呼び出しの行き先。なければ null。 */
  target?: number | null;
}

/** 本体の情報。 */
export interface MachineInfo {
  /** ROM のバージョン（"7.2" など）。読み取れなければ "?"。 */
  romVersion: string;
  /** ROM の大きさ（KB）。256 か 384。 */
  romKB: number;
  /** 内蔵 RAM の容量（KB）。 */
  internalKB: number;
  /** RAM カードの容量（KB）。カードがなければ 0。 */
  cardKB: number;
  /** CPU の速さ（1 秒のサイクル数）。 */
  cpuHz: number;
}

/** 動かすもの。 */
export interface ClientOptions {
  /** e500dbg.exe か、dotnet で動かす e500dbg.dll。 */
  readonly server: string;
  /** エミュレータのコア e500core.dll（Linux は libe500core.so、macOS は libe500core.dylib）。デバッグ用の関数があるもの。 */
  readonly core: string;
}

/** 応答を待っている要求。 */
type Pending = { resolve: (body: unknown) => void; reject: (error: Error) => void; cmd: string };

/** e500dbg から届く 1 行。event があれば通知、なければ id の要求への応答。 */
type Message = { id?: number; ok?: boolean; body?: unknown; error?: string; event?: string };

/**
 * 動いている e500dbg（本体 1 台）との接続。
 *
 * イベント: "frame"（Screen。画面が変わった）、"stopped"（Stopped）、"continued"、
 * "exit"（終了コード。e500dbg が終わった）、"log"（文字列。標準エラーか、JSON でない行）。
 *
 * コマンドのメソッドは、e500dbg が失敗を答えたときと、e500dbg が終わっているときに、その理由の Error で失敗する。
 */
export class EmulatorClient extends EventEmitter {
  /** e500dbg のプロセス。 */
  private readonly process: ChildProcess;
  /** 応答を待っている要求（番号 → 要求）。 */
  private readonly pending = new Map<number, Pending>();
  /** 次の要求の番号。 */
  private nextId = 1;
  /** e500dbg が終わったか、終わらせたか。 */
  private exited = false;
  /** e500dbg の準備ができるのを待つ。コアを読み込めなければ失敗する。 */
  private readonly ready: Promise<void>;
  /** 本体の情報。open の前は undefined。 */
  info?: MachineInfo;
  /** 開いた ROM のファイル。エミュレータと同じく、名前から機種を決めるのに使う。 */
  romFile?: string;
  /** 実時間で動いているか。 */
  running = false;
  /** 実機に対する速さの倍率（0 は最高速）。どの画面からも同じ値を見る。 */
  currentSpeed = 1;
  /** e500dbg が標準エラーに書いたものの終わりの部分。起動できなかった理由を伝えるのに使う。 */
  private errors = "";

  /**
   * e500dbg を起動する。
   * @param options 動かすファイル。
   */
  constructor(options: ClientOptions) {
    super();
    const managed = /\.dll$/i.test(options.server);
    this.process = spawn(
      managed ? "dotnet" : options.server,
      [...(managed ? [options.server] : []), "--core", options.core, "--lang", isEnglish() ? "en" : "ja"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let readyResolve!: () => void, readyReject!: (error: Error) => void;
    this.ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // 準備を誰も待っていないときに、失敗が「処理されないエラー」にならないようにする。
    this.ready.catch(() => undefined);

    const lines = readline.createInterface({ input: this.process.stdout! });
    lines.on("line", line => this.received(line, readyResolve, readyReject));
    this.process.stderr!.on("data", (data: Buffer) => {
      this.errors = (this.errors + data.toString("utf8")).slice(-2000);
      this.emit("log", data.toString("utf8"));
    });

    // 終わった e500dbg への書き込みの失敗は、ここでは捨てる。待っている要求には、下の close で答える。
    this.process.stdin!.on("error", () => undefined);
    // 起動そのものに失敗したとき（ファイルがない、dotnet がない）。
    this.process.on("error", error => {
      readyReject(error);
      this.fail(error);
    });
    this.process.on("close", code => {
      const why = this.errors.trim();
      const error = new Error(
        L(`e500dbg が終了しました（${code}）。`, `e500dbg exited (${code}).`) + (why ? "\n" + why : ""),
      );
      readyReject(error);
      this.running = false;
      this.fail(error);
      this.emit("exit", code);
    });
  }

  /**
   * e500dbg から届いた 1 行を処理する。通知ならイベントにし、応答なら待っている要求に渡す。
   * @param line 届いた 1 行。JSON でなければ log のイベントにする。
   * @param readyResolve 準備ができたときに呼ぶ。
   * @param readyReject 準備に失敗したとき（コアを読み込めないなど）に呼ぶ。
   */
  private received(line: string, readyResolve: () => void, readyReject: (error: Error) => void): void {
    let message: Message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("log", line);
      return;
    }
    if (message.event) {
      if (message.event === "ready") {
        readyResolve();
      } else if (message.event === "fatal") {
        readyReject(new Error((message.body as { message: string }).message));
      } else {
        if (message.event === "stopped") this.running = false;
        if (message.event === "continued") this.running = true;
        this.emit(message.event, message.body);
      }
      return;
    }

    const waiting = message.id === undefined ? undefined : this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id!);
    if (message.ok) {
      waiting.resolve(message.body);
    } else {
      waiting.reject(new Error(message.error ?? L(`${waiting.cmd} に失敗しました。`, `${waiting.cmd} failed.`)));
    }
  }

  /**
   * 終わった印を付けて、待っている要求をすべて失敗にする。
   * @param error 要求に返す理由。
   */
  private fail(error: Error): void {
    this.exited = true;
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
  }

  /** e500dbg がまだ使えるか。 */
  get alive(): boolean {
    return !this.exited;
  }

  /**
   * 要求を送って、応答を待つ。
   * @param cmd コマンドの名前。
   * @param args コマンドの引数。
   * @returns 応答の body。
   * @throws e500dbg が失敗を答えたか、終わっているとき。
   */
  async request<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.ready;
    if (this.exited) throw new Error(L("e500dbg は終了しています。", "e500dbg has exited."));
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve: body => resolve(body as T), reject, cmd });
      this.process.stdin!.write(JSON.stringify({ id, cmd, args }) + "\n");
    });
  }

  // ---- 本体 ----

  /**
   * ROM を読み込んで本体を作る。info と romFile も決まる。
   * @param rom ROM のファイル。
   * @param ram 内蔵 RAM の容量（KB）。64 KB が標準の機種では、64 未満は 64 になる。
   * @param card RAM カードの容量（KB。0 ならカードなし）。
   * @returns 本体の情報。
   */
  async open(rom: string, ram: number, card = 0): Promise<MachineInfo> {
    this.info = await this.request<MachineInfo>("open", { rom, ram, card });
    this.romFile = rom;
    return this.info;
  }
  /**
   * RAM を消してリセットし、BASIC の RUN モードの入力待ちまで動かす。
   * @returns 着いたときの画面の文字。
   */
  boot(): Promise<{ screen: string }> {
    return this.request("boot");
  }
  /**
   * リセットする。動いていれば、初めから動き続ける。
   * @param clear true なら内蔵 RAM も消す。
   */
  reset(clear = false): Promise<void> {
    return this.request("reset", { clear });
  }
  /**
   * モードのランプを読む。
   * @returns busy（プログラムの実行中）、run、pro。
   */
  mode(): Promise<{ busy: boolean; run: boolean; pro: boolean }> {
    return this.request("mode");
  }

  // ---- レジスタとメモリ ----

  /**
   * レジスタと CPU の状態を読む。
   * @returns 今の値。
   */
  registers(): Promise<Registers> {
    return this.request("registers");
  }
  /**
   * レジスタを書き換える。
   * @param name レジスタの名前（A、IL、BA、I、X、Y、U、S、P、F）。
   * @param value 書く値。レジスタの幅に切り詰められる。
   * @returns 書いた後のレジスタ。
   */
  setRegister(name: string, value: number): Promise<Registers> {
    return this.request("setRegister", { name, value });
  }
  /**
   * メモリを読む。
   * @param address 先頭のアドレス。
   * @param length 読むバイト数。
   * @returns 読んだバイト列。メモリの終わり（FFFFFh）を超える分は入らない。
   */
  async read(address: number, length: number): Promise<Buffer> {
    const body = await this.request<{ data: string }>("read", { address, length });
    return Buffer.from(body.data, "base64");
  }
  /**
   * RAM に書く。RAM でないバイトが 1 つでもあれば、何も書かずに失敗する。
   * @param address 先頭のアドレス。
   * @param data 書く中身。
   */
  write(address: number, data: Uint8Array): Promise<void> {
    return this.request("write", { address, data: Buffer.from(data).toString("base64") });
  }
  /**
   * CPU の内部 RAM を読む。
   * @returns 256 バイト（00h〜FFh の順）。
   */
  async internalMemory(): Promise<Buffer> {
    return Buffer.from((await this.request<{ data: string }>("imem")).data, "base64");
  }
  /**
   * CPU の内部 RAM に書く。書けるのは 00h〜EEh だけ（EFh からは、書くと動作が変わるため）。
   * @param address 先頭のアドレス。
   * @param data 書く中身。
   */
  writeInternalMemory(address: number, data: Uint8Array): Promise<void> {
    return this.request("imem.write", { address, data: Buffer.from(data).toString("base64") });
  }
  /**
   * 逆アセンブルする。
   * @param address 基準のアドレス。
   * @param count address からの命令の数。
   * @param before address より前の命令の数。切れ目が見つからなければ、これより少なくなる。
   * @returns アドレスの順の命令。
   */
  disassemble(address: number, count: number, before = 0): Promise<Instruction[]> {
    return this.request("disassemble", { address, count, before });
  }
  /**
   * 機械語エリアの場所を読む。
   * @returns 先頭と大きさ（確保していなければ 0）。RAM の準備ができていなければ null。
   */
  area(): Promise<{ start: number; size: number } | null> {
    return this.request("area");
  }
  /**
   * 機械語エリアを確保する。BASIC の RUN か PRO モードで、プログラムを実行していないときだけできる。
   * @param size 大きさ（バイト）。
   * @returns 確保した先頭と大きさ。
   */
  reserve(size: number): Promise<{ start: number; size: number }> {
    return this.request("reserve", { size });
  }

  // ---- 実行 ----

  /**
   * ブレークポイントを、渡したものに置き換える。
   * @param addresses 止まるアドレス。空なら全部外す。
   */
  breakpoints(addresses: number[]): Promise<void> {
    return this.request("breakpoints", { addresses });
  }
  /**
   * 命令がこのアドレスのどれかを読んだら止まるようにする。前に渡したものは置き換わる。
   * @param addresses 見張るアドレス。空なら全部外す。
   * @param after 読んだ命令の後の P がこのアドレスのときだけ止まる。省くと絞らない。
   */
  watchReads(addresses: number[], after?: number): Promise<void> {
    return this.request("watchReads", { addresses, after: after ?? -1 });
  }
  /**
   * 呼び出し履歴を読む。
   * @returns 古い順の履歴。
   */
  callstack(): Promise<Frame[]> {
    return this.request("callstack");
  }
  /**
   * ルーチンを呼ぶ準備をする。動かすのは、この後の continue か run。戻ると、CPU は呼ぶ前の状態に戻る。
   * @param entry ルーチンの先頭のアドレス。
   * @param far true なら CALLF の形（RETF で戻る）、false なら CALL の形（RET で戻る）。
   * @param registers 呼ぶときに入れておくレジスタ。P と S は無視される。
   * @returns ルーチンが戻るアドレス。
   */
  call(entry: number, far: boolean, registers?: Record<string, number>): Promise<{ returnAddress: number }> {
    return this.request("call", { entry, far, registers });
  }
  /**
   * 時計を見ずに最高速で動かし、止まるのを待つ。
   * @param cycles 動かすサイクル数の上限。
   * @param options untilTyped が true なら、待っているキーを打ち終えて settle サイクルたったら終わる。
   * @returns 止まった理由など。
   */
  run(cycles: number, options: { settle?: number; untilTyped?: boolean } = {}): Promise<RunResult> {
    return this.request("run", { cycles, ...options });
  }
  /**
   * 実時間で動かし始める。止まるのは待たない。
   * @param speed 実機に対する倍率（0 は最高速）。省くと、今の速さのまま。
   */
  continue(speed?: number): Promise<void> {
    if (speed !== undefined) this.currentSpeed = speed;
    return this.request("continue", speed === undefined ? {} : { speed });
  }
  /**
   * 速さを変える。
   * @param speed 実機に対する倍率（0 は最高速）。
   */
  speed(speed: number): Promise<void> {
    this.currentSpeed = speed;
    return this.request("speed", { speed });
  }
  /** 止める。止まっていれば何もしない。 */
  pause(): Promise<void> {
    return this.request("pause");
  }
  /** 1 命令だけ動かす。 */
  step(): Promise<void> {
    return this.request("step");
  }
  /** 1 命令を動かす。呼び出しなら、戻るまで動かし始める（止まるのは待たない）。 */
  stepOver(): Promise<void> {
    return this.request("stepOver");
  }
  /** 今のルーチンから戻るまで動かし始める（止まるのは待たない）。 */
  stepOut(): Promise<void> {
    return this.request("stepOut");
  }

  // ---- 画面とキー ----

  /**
   * 今の画面を読む。
   * @returns 点、シンボル、文字。
   */
  screen(): Promise<Screen> {
    return this.request("screen");
  }
  /**
   * 文字列を打つ（改行は ENTER）。キーは待ちの列に入り、本体が動いているあいだに押される。
   * @param text 打つ文字列。
   * @returns skipped はキーで打てなかった文字。
   */
  type(text: string): Promise<{ skipped: string }> {
    return this.request("type", { text });
  }
  /**
   * キーを 1 回押す。type と同じ待ちの列に入る。
   * @param name キーの名前（"C-CE"、"BASIC"、"ON/BRK" など、本体に印刷されたもの）。
   */
  tap(name: string): Promise<void> {
    return this.request("tap", { name });
  }
  /**
   * キーをすぐに押す、または離す。
   * @param name キーの名前。
   * @param down true なら押す、false なら離す。
   */
  key(name: string, down: boolean): Promise<void> {
    return this.request("key", { name, down });
  }
  /** 待っているキーを捨て、押しているキーをすべて離す。 */
  releaseKeys(): Promise<void> {
    return this.request("releaseKeys");
  }

  // ---- 状態とディスク ----

  /**
   * 本体の状態を保存する。
   * @returns 状態のデータ（base64）。
   */
  async saveState(): Promise<string> {
    return (await this.request<{ data: string }>("state.save")).data;
  }
  /**
   * saveState の状態に戻す。
   * @param data 状態のデータ（base64）。
   */
  loadState(data: string): Promise<void> {
    return this.request("state.load", { data });
  }
  /**
   * エミュレータの状態ファイルを読み込む。RAM の容量も、その状態のものになる。
   * @param file 状態ファイル（*.e500state）。
   * @returns 読み込んだ後の本体の情報。
   */
  async loadStateFile(file: string): Promise<MachineInfo> {
    this.info = await this.request<MachineInfo>("state.loadFile", { path: file });
    return this.info;
  }
  /**
   * CE-140F をつなぎ、フォルダをそのディスク（X:）にする。
   * @param folder フォルダ。undefined なら取り外す。
   * @param readOnly true なら書き込み禁止にする。
   * @returns status は CE-140F の状態のビット（1 は接続中）。
   */
  diskMount(folder: string | undefined, readOnly = false): Promise<{ status: number }> {
    return this.request("disk.mount", { folder: folder ?? null, readOnly });
  }

  /** e500dbg を終わらせる。標準入力を閉じて自分で終わるのを待ち、1 秒たっても残っていれば止める。 */
  dispose(): void {
    if (this.exited) return;
    this.exited = true;
    try {
      this.process.stdin!.end();
    } catch {
      // もう終わっている。
    }
    const server = this.process;
    setTimeout(() => {
      if (server.exitCode === null) server.kill();
    }, 1000);
  }
}
