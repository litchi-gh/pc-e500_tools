// PC-E500 の BASIC（.bas）のデバッガー。プログラムを CE-140F から LOAD し、BASIC の行の始まりで止める
// （src/emu/basicSession.ts）。呼び出し履歴は今の行 1 つで、変数は BASIC が RAM に置いているものを読む。
import * as path from "node:path";
import * as vscode from "vscode";
import { BasicVariable, isShown, sourceLineNumbers } from "../emu/basic";
import { BasicSession } from "../emu/basicSession";
import { EmulatorClient, Stopped } from "../emu/client";
import { machineConfig } from "../emu/config";
import { MachineHub } from "../emu/hub";
import { startMachine } from "../emu/prepare";
import { L } from "../l10n";
import { samePath } from "../samePath";

/** launch.json の項目（BASIC のデバッグ）。 */
export interface BasicLaunchArguments {
  /** 動かすソースのパス。 */
  program: string;
  /** RUN の後、最初の行で止めるなら true。既定は false で、最初のブレークポイントまで進む。 */
  stopOnEntry?: boolean;
  /** ROM のファイル。省くと設定のもの。 */
  rom?: string;
  /** 内蔵 RAM の大きさ（KB）。省くと設定のもの。 */
  ram?: number;
  /** 始めるときに読む、PC-E500 エミュレータの状態ファイル（*.e500state）。 */
  state?: string;
  /** 速さ。1 が実機と同じ、0 が最高速。 */
  speed?: number;
  /** 「デバッグなしで開始」なら true。VS Code が入れる。ブレークポイントを置かない。 */
  noDebug?: boolean;
}

/** DAP のメッセージ。要求、応答、通知のどれにも使うので、種類ごとの項目は省ける。 */
type Message = {
  /** 送った側の通し番号。 */
  seq: number;
  /** "request"、"response"、"event" のどれか。 */
  type: string;
  /** 要求の名前。応答にも同じものを付ける。 */
  command?: string;
  /** 要求の引数。形は command で決まる。 */
  arguments?: any;
  /** 通知の名前。 */
  event?: string;
  /** 応答か通知の中身。 */
  body?: unknown;
  /** 応答が答えている要求の seq。 */
  request_seq?: number;
};

/** スレッドの番号。プログラムは 1 つなので、いつも同じ。 */
const THREAD = 1;

/** 「変数」の組の番号（DAP の variablesReference）。 */
const VARIABLES = 1;

/** 配列の要素の組の番号の始まり。これに、変数の一覧での順番を足す。 */
const ARRAYS = 1000;

/** BASIC のデバッグ 1 回分。VS Code の要求を受けて、読み込み、RUN、停止、変数の表示をする。 */
export class BasicDebugAdapter implements vscode.DebugAdapter {
  /** VS Code へ送るメッセージの出口。 */
  private readonly sent = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  /** VS Code がメッセージを受け取る入り口。 */
  readonly onDidSendMessage = this.sent.event;
  /** 次に送るメッセージの通し番号。 */
  private seq = 1;
  /** 動かしている本体。起動が済むまでは undefined。 */
  private client?: EmulatorClient;
  /** 本体に読み込んだプログラム。LOAD が済むまでは undefined。 */
  private session?: BasicSession;
  /** launch の引数。 */
  private args?: BasicLaunchArguments;
  /** ソースの絶対パス。 */
  private file = "";
  /** ソースの各行の、先頭の行番号。行番号のない行は undefined。 */
  private numbers: Array<number | undefined> = [];
  /** LOAD が済むのを待つもの。失敗したときは undefined になる。 */
  private ready: Promise<BasicSession | undefined>;
  /** ready に答えを入れる。 */
  private setReady!: (s: BasicSession | undefined) => void;
  /** configurationDone（ブレークポイントを全部送り終えた知らせ）を待つもの。 */
  private configured: Promise<void>;
  /** configured を終わらせる。 */
  private setConfigured!: () => void;
  /** ブレークポイントを置きたい行番号。RUN の前に届いたものを覚えておく。 */
  private wanted: number[] = [];
  /** 始まりで止まっている行の番号。動いているときと、行の始まりでない所では undefined。 */
  private current?: number;
  /** ステップの途中なら true。 */
  private stepping = false;
  /** 一時停止を頼んで、まだ止まっていなければ true。 */
  private pausing = false;
  /** 止まってから読んだ変数。空なら、次に要るときに読み直す。 */
  private lastVariables: BasicVariable[] = [];
  /** lastVariables と一緒に読んだ、プログラムが使う A〜Z。 */
  private lastLetters: ReadonlySet<string> = new Set();
  /** 配列の名前。ARRAYS + 位置 が、その配列の variablesReference。読み直しで変数が増えても番号が変わらない。 */
  private readonly arrayNames: string[] = [];
  /** デバッグが終わったら true。 */
  private ended = false;

  /**
   * @param hub パネルに出す本体を決めるもの。
   * @param extensionPath 拡張のフォルダ。
   * @param showPanel パネルを開く関数。
   */
  constructor(
    private readonly hub: MachineHub,
    private readonly extensionPath: string,
    private readonly showPanel: () => void,
  ) {
    this.ready = new Promise(resolve => {
      this.setReady = resolve;
    });
    this.configured = new Promise(resolve => {
      this.setConfigured = resolve;
    });
  }

  // ---- メッセージのやり取り ----

  /**
   * VS Code からのメッセージを受ける。要求でないものは無視し、処理の途中の例外は失敗の応答にする。
   * @param message DAP のメッセージ。
   */
  handleMessage(message: vscode.DebugProtocolMessage): void {
    const request = message as Message;
    if (request.type !== "request" || !request.command) return;
    void this.dispatch(request).catch(error =>
      this.respond(request, false, undefined, error instanceof Error ? error.message : String(error)),
    );
  }

  /**
   * 通し番号を付けて送る。
   * @param message 送るメッセージ。
   */
  private send(message: Omit<Message, "seq">): void {
    this.sent.fire({ ...message, seq: this.seq++ } as vscode.DebugProtocolMessage);
  }

  /**
   * 要求に応答する。
   * @param request 答える要求。
   * @param success 成功なら true。
   * @param body 応答の中身。
   * @param message 失敗の理由。VS Code が利用者に見せる。
   */
  private respond(request: Message, success = true, body?: unknown, message?: string): void {
    this.send({
      type: "response",
      request_seq: request.seq,
      command: request.command,
      success,
      body,
      ...(message ? { message } : {}),
    } as Omit<Message, "seq">);
  }

  /**
   * 通知を送る。
   * @param event 通知の名前（"stopped" など）。
   * @param body 通知の中身。
   */
  private event(event: string, body?: unknown): void {
    this.send({ type: "event", event, body });
  }

  /**
   * デバッグ コンソールに出す。
   * @param text 文。終わりに改行がなければ足す。
   * @param category 種類（"console"、"stderr" など）。色や目立ち方が変わる。
   */
  private log(text: string, category = "console"): void {
    this.event("output", { category, output: text.endsWith("\n") ? text : text + "\n" });
  }

  /**
   * 動いているプログラム。
   * @throws まだ読み込んでいないか、本体がもう終わっているとき。
   */
  private get basic(): BasicSession {
    if (!this.session || !this.client?.alive) {
      throw new Error(L("プログラムが動いていません。", "The program is not running."));
    }
    return this.session;
  }

  /** 動かす速さ。launch.json になければ設定のもの。 */
  private get speed(): number {
    return this.args?.speed ?? vscode.workspace.getConfiguration("pcE500").get<number>("speed", 1);
  }

  // ---- 要求 ----

  /**
   * 要求を 1 つ処理する。どの要求にも、応答を 1 回だけ返す。
   * @param request 要求。
   * @throws 処理の途中の間違い。handleMessage が失敗の応答にする。
   */
  private async dispatch(request: Message): Promise<void> {
    const a = request.arguments ?? {};
    switch (request.command) {
      // 始まりと設定。
      case "initialize":
        this.respond(request, true, {
          supportsConfigurationDoneRequest: true,
          supportsEvaluateForHovers: true,
          supportsTerminateRequest: true,
          supportsSetVariable: true,
          supportsSetExpression: true,
        });
        this.event("initialized");
        return;
      case "launch":
        return this.launch(request, a as BasicLaunchArguments);
      case "configurationDone":
        this.setConfigured();
        this.respond(request);
        return;
      case "setBreakpoints":
        return this.setBreakpoints(request, a);
      case "setExceptionBreakpoints":
        this.respond(request, true, { breakpoints: [] });
        return;

      // 止まっているときの表示と書き換え。
      case "threads":
        this.respond(request, true, { threads: [{ id: THREAD, name: "BASIC" }] });
        return;
      case "stackTrace":
        this.stackTrace(request);
        return;
      case "scopes":
        this.respond(request, true, {
          scopes: [
            {
              name: L("変数", "Variables"),
              variablesReference: VARIABLES,
              presentationHint: "locals",
              expensive: false,
            },
          ],
        });
        return;
      case "variables":
        return this.variables(request, a);
      case "setVariable": {
        const value = await this.setVariable(String(a.name ?? ""), String(a.value ?? ""));
        this.respond(request, true, { value });
        return;
      }
      case "setExpression": {
        const value = await this.setVariable(String(a.expression ?? ""), String(a.value ?? ""));
        this.respond(request, true, { value });
        return;
      }
      case "evaluate":
        return this.evaluate(request, String(a.expression ?? ""), a.context);

      // 動かす、止める。応答を先に返し、動き出した通知がその後になるようにする。
      case "continue":
        this.respond(request, true, { allThreadsContinued: true });
        this.stepping = false;
        await this.basic.continue();
        return;
      case "next":
      case "stepIn":
        this.respond(request);
        this.stepping = true;
        await this.basic.step();
        return;
      case "stepOut":
        // GOSUB から戻る所は追わないので、次のブレークポイントまで進める。
        this.respond(request);
        this.stepping = false;
        await this.basic.continue();
        return;
      case "pause":
        this.respond(request);
        await this.pause();
        return;

      // 終わり。
      case "terminate":
        // VS Code は terminated の通知を待つ。送らないと、もう一度止めるまでセッションが残る。
        this.respond(request);
        this.end(true);
        return;
      case "disconnect":
        this.end(false);
        this.respond(request);
        return;
      default:
        this.respond(
          request,
          false,
          undefined,
          L(`${request.command} には対応していません。`, `${request.command} is not supported.`),
        );
    }
  }

  // ---- 始める ----

  /**
   * 本体を起動してプログラムを LOAD し、RUN を打って動かし始める。
   * 応答を返すのは、ブレークポイントが全部届いた後。途中で失敗したら、失敗の応答を返して終わる。
   * @param request 答える要求。
   * @param args launch.json の項目。
   */
  private async launch(request: Message, args: BasicLaunchArguments): Promise<void> {
    this.args = args;
    let answered = false; // launch に成功を答えたか
    try {
      if (!args.program) {
        throw new Error(
          L(
            "launch.json の program に BASIC のファイルを指定してください。",
            "Set program in launch.json to a BASIC file.",
          ),
        );
      }
      this.file = path.resolve(args.program);
      const uri = vscode.Uri.file(this.file);
      // エディタで開いている内容を使う。保存していなくてもよい。
      const source = (await vscode.workspace.openTextDocument(uri)).getText();
      this.numbers = sourceLineNumbers(source);

      // 本体の起動。
      const config = machineConfig(this.extensionPath, uri, { rom: args.rom, ram: args.ram, state: args.state });
      const client = await startMachine(config, text => this.log(text));
      // 起動を待つ間に終わっていたら、ここで片付ける。ほかに止めるものはない。
      if (this.ended) {
        client.dispose();
        return;
      }
      this.client = client;
      this.listen(client);

      // 読み込み。
      const session = await BasicSession.load(client, path.basename(this.file), source, text => this.log(text));
      if (this.ended) {
        session.dispose();
        return;
      }
      this.session = session;
      this.setReady(session);
      this.attachToPanel(client);

      // ブレークポイントが全部届くのを待ってから RUN する。
      await this.configured;
      this.respond(request);
      answered = true;
      await client.speed(this.speed);
      const first = await session.runToFirstLine();
      this.log(
        L(
          `RUN しました（ROM の行の始まり ${session.dispatchAddress?.toString(16).toUpperCase()}h）。`,
          `RUN started (the ROM starts lines at ${session.dispatchAddress?.toString(16).toUpperCase()}h).`,
        ),
      );
      if (args.noDebug) {
        await session.setBreakpoints([]);
      } else {
        await session.setBreakpoints(this.wanted);
      }

      // ここでは最初の行の始まりで止まっている。止める理由がなければ続ける。
      if (args.stopOnEntry === true && !args.noDebug) {
        this.current = first.number;
        this.event("stopped", { reason: "entry", threadId: THREAD, allThreadsStopped: true });
      } else if (!args.noDebug && this.wanted.includes(first.number)) {
        this.current = first.number;
        this.event("stopped", { reason: "breakpoint", threadId: THREAD, allThreadsStopped: true });
      } else {
        await session.continue();
      }
    } catch (error) {
      // LOAD を待っている setBreakpoints にも答えが行くようにする。もう答えてあれば、2 度目は何も起きない。
      this.setReady(this.session);
      const message = error instanceof Error ? error.message : String(error);
      // 答えた後の 2 度目の答えは VS Code が捨てるので、デバッグ コンソールに出す。
      if (answered) this.log(message, "stderr");
      else this.respond(request, false, undefined, message);
      this.end(true);
    }
  }

  /**
   * 本体の知らせを、VS Code への通知につなぐ。
   * @param client 起動した本体。
   */
  private listen(client: EmulatorClient): void {
    client.on("stopped", (stop: Stopped) => this.onStopped(stop).catch(error => this.stopFailed(error)));
    client.on("continued", () => {
      this.current = undefined;
      this.lastVariables = [];
    });
    client.on("continued", () => this.event("continued", { threadId: THREAD, allThreadsContinued: true }));
    client.on("exit", () => this.end(true));
    client.on("log", (text: string) => this.log(text, "stderr"));
  }

  /**
   * 本体をパネルに出す。パネルの一時停止と変数の書き換えは、このアダプターを通す。
   * 設定で切っていなければ、パネルも開く。
   * @param client 動かしている本体。
   */
  private attachToPanel(client: EmulatorClient): void {
    this.hub.attach({
      client,
      label: L(`デバッグ: ${path.basename(this.file)}`, `Debugging: ${path.basename(this.file)}`),
      debugging: true,
      pause: () => this.pause(),
      changed: () => {
        this.lastVariables = [];
        this.event("invalidated", { areas: ["variables"] });
      },
      editor: {
        canEdit: () => this.canEdit(),
        set: async (name, typed) => {
          const value = await this.setVariable(name, typed);
          // パネルで書き換えた値を、VS Code の変数の一覧にも出す。
          this.event("invalidated", { areas: ["variables"] });
          return value;
        },
      },
    });
    if (vscode.workspace.getConfiguration("pcE500").get<boolean>("openPanelOnDebug", true)) this.showPanel();
  }

  // ---- 止まったとき ----

  /**
   * 本体が止まった知らせを受けて、止まった行を調べ、VS Code に伝える。
   * @param stop 本体の止まり方。
   */
  private async onStopped(stop: Stopped): Promise<void> {
    if (!this.session) return;
    const line = await this.session.stopped(stop);
    const stepping = this.stepping;
    const pausing = this.pausing;
    this.stepping = false;
    this.pausing = false;
    this.lastVariables = [];
    this.current = line?.number;
    if (stop.reason === "exception") {
      this.event("stopped", {
        reason: "exception",
        description: L("未定義命令で停止しました", "Stopped on an undefined instruction"),
        threadId: THREAD,
        allThreadsStopped: true,
      });
      return;
    }
    if (stop.reason === "pause" || !line) {
      this.event("stopped", { reason: "pause", threadId: THREAD, allThreadsStopped: true });
      return;
    }
    this.event("stopped", {
      reason: stopReason(pausing, stepping),
      threadId: THREAD,
      allThreadsStopped: true,
    });
  }

  /**
   * 止まったあとの本体とのやり取りが失敗したときの後始末。デバッグ コンソールに理由を出し、止まっていると伝える。
   * 伝えないと、VS Code は動いていると思ったままになる。もう終わっていれば、何もしない。
   * @param error 失敗した理由。
   */
  private stopFailed(error: unknown): void {
    if (this.ended || !this.client?.alive) return;
    this.pausing = false;
    this.stepping = false;
    this.log(error instanceof Error ? error.message : String(error), "stderr");
    this.event("stopped", { reason: "pause", threadId: THREAD, allThreadsStopped: true });
  }

  /**
   * 呼び出し履歴を答える。今の行 1 つだけで、GOSUB の段は追わない。
   * @param request 答える要求。
   */
  private stackTrace(request: Message): void {
    const editorLine = this.current === undefined ? -1 : this.numbers.indexOf(this.current);
    const frame =
      this.current === undefined
        ? {
            id: 1,
            name: L(
              "BASIC の行の外（プロンプトや入力待ちなど）",
              "Outside BASIC lines (prompt, waiting for input ...)",
            ),
            line: 0,
            column: 0,
            presentationHint: "subtle",
          }
        : {
            id: 1,
            name: L(`${this.current} 行`, `Line ${this.current}`),
            line: editorLine + 1,
            column: 1,
            ...(editorLine >= 0 ? { source: { name: path.basename(this.file), path: this.file } } : {}),
          };
    this.respond(request, true, { stackFrames: [frame], totalFrames: 1 });
  }

  // ---- ブレークポイントと一時停止 ----

  /**
   * ブレークポイントを置き換える。エディタのその行か、それより下で最初に始まる BASIC の行に置く。
   * launch より先に届くこともあるので、LOAD が済むまで待って答える。
   * @param request 答える要求。
   * @param a source はファイル、breakpoints はそのファイルの全部（line は 1 から）。
   */
  private async setBreakpoints(
    request: Message,
    a: { source: { path?: string }; breakpoints?: Array<{ line: number }> },
  ): Promise<void> {
    const session = await this.ready;
    const same = !!a.source.path && !!this.file && samePath(a.source.path, this.file);
    const result: unknown[] = [];
    const numbers: number[] = [];
    for (const breakpoint of a.breakpoints ?? []) {
      let at = breakpoint.line - 1;
      while (at < this.numbers.length && this.numbers[at] === undefined) at++;
      const number = this.numbers[at];
      const known = number !== undefined && (!session || session.lineNumbered(number));
      if (same && known) {
        numbers.push(number!);
        result.push({ verified: true, line: at + 1 });
      } else {
        result.push({
          verified: false,
          line: breakpoint.line,
          message: same
            ? L("この行より後に BASIC の行がありません。", "No BASIC line at or after this line.")
            : L(
                "デバッグ中のプログラムのファイルではありません。",
                "This is not the file of the program being debugged.",
              ),
        });
      }
    }
    if (same) {
      this.wanted = numbers;
      // 最初の行に着く前は覚えておくだけにする。launch が RUN の後に置く。
      if (session && this.client?.alive && session.dispatchAddress !== undefined && !this.args?.noDebug) {
        await session.setBreakpoints(numbers);
      }
    }
    this.respond(request, true, { breakpoints: result });
  }

  /** 次の行で止める。デバッガーとパネルの、どちらの一時停止でも使う。 */
  private async pause(): Promise<void> {
    this.pausing = true;
    await this.basic.pause();
  }

  // ---- 変数 ----

  /**
   * 変数を書き換えられるかどうかを調べる。
   * @returns 行の始まりで止まっているときだけ true。ほかの所では、インタプリタが変数を使っている途中かもしれない。
   */
  private canEdit(): boolean {
    return !!this.client?.alive && !this.client.running && this.current !== undefined;
  }

  /**
   * 変数か配列の要素を書き換える。
   * @param name BASIC での名前（S、B$、P(1) など）。
   * @param typed 入力された値。
   * @returns 書いた後の値の表示。
   * @throws 行の始まりで止まっていない、変数がない、値を入れられないとき。
   */
  private async setVariable(name: string, typed: string): Promise<string> {
    if (!this.canEdit()) {
      throw new Error(
        L(
          "変数は、ブレークポイント・ステップ・一時停止で BASIC の行の直前に止まっているときだけ書き換えられます。",
          "A variable can only be changed while stopped at the start of a BASIC line.",
        ),
      );
    }
    const value = await this.basic.setVariable(name, typed);
    this.lastVariables = [];
    return value;
  }

  /**
   * 配列の名前の番号を返す。初めての名前なら、新しい番号を付ける。
   * @param name 配列の名前（「A()」の形）。
   * @returns arrayNames の中の位置。
   */
  private arrayReference(name: string): number {
    const index = this.arrayNames.indexOf(name);
    return index >= 0 ? index : this.arrayNames.push(name) - 1;
  }

  /**
   * 変数を返す。止まっている間は、1 度読んだものを使い回す。
   * @returns 名前の順の変数。使っていない A〜Z も含む。
   */
  private async readVariables(): Promise<BasicVariable[]> {
    if (this.lastVariables.length === 0 || this.client?.running) {
      const { variables, letters } = await this.basic.variablesAndLetters();
      this.lastVariables = variables;
      this.lastLetters = letters;
    }
    return this.lastVariables;
  }

  /**
   * 変数の一覧か、配列 1 つの要素を答える。
   * @param request 答える要求。
   * @param a variablesReference は組の番号。start と count は、配列の要素のうち今ほしい範囲。
   */
  private async variables(
    request: Message,
    a: { variablesReference: number; filter?: string; start?: number; count?: number },
  ): Promise<void> {
    const ref = a.variablesReference;
    const all = await this.readVariables();
    let variables: unknown[];
    if (ref >= ARRAYS) {
      // 配列の要素。
      const name = this.arrayNames[ref - ARRAYS];
      const array = all.find(v => v.kind === "array" && v.name === name);
      const start = a.start ?? 0;
      variables = (array?.elements ?? [])
        .slice(start, a.count ? start + a.count : undefined)
        .map(e => ({ name: name.replace("()", "") + e.index, value: e.value, variablesReference: 0 }));
    } else {
      variables = all
        .filter(variable => isShown(variable, this.lastLetters))
        .map(variable => ({
          name: variable.name,
          value:
            variable.kind === "array"
              ? L(
                  `${variable.name.replace("()", "")}${variable.value}（${variable.elements?.length ?? 0} 個）`,
                  `${variable.name.replace("()", "")}${variable.value} (${variable.elements?.length ?? 0} elements)`,
                )
              : variable.value,
          type: variable.kind,
          variablesReference: variable.kind === "array" ? ARRAYS + this.arrayReference(variable.name) : 0,
          indexedVariables: variable.elements?.length,
        }));
    }
    this.respond(request, true, { variables });
  }

  /**
   * ウォッチ、ホバー、デバッグ コンソールで打った変数の値を答える。式は計算しない。
   * @param request 答える要求。
   * @param expression BASIC での名前。A、XY、D#、B$、P(1)、S(1,2)、R$(0) など。
   * @param context どこからのものか。"hover" のときは、見つからなくても文では返さない。
   * @throws 変数がまだないとき（ホバーを除く）。
   */
  private async evaluate(request: Message, expression: string, context?: string): Promise<void> {
    const text = expression.trim().toUpperCase().replace(/\s+/g, "");
    const all = await this.readVariables();
    const element = /^([A-Z][A-Z0-9]*[#$]?)\((.+)\)$/.exec(text);
    let value: string | undefined;
    if (element) {
      const array = all.find(v => v.kind === "array" && v.name === element[1] + "()");
      value = array?.elements?.find(e => e.index === `(${element[2]})`)?.value;
    } else {
      value = all.find(v => v.name === text && v.kind !== "array")?.value;
    }
    if (value === undefined) {
      if (context === "hover") {
        this.respond(request, false);
        return;
      }
      throw new Error(L(`${expression} という変数はまだありません。`, `There is no variable ${expression} yet.`));
    }
    this.respond(request, true, { result: value, variablesReference: 0 });
  }

  // ---- 終わり ----

  /**
   * デバッグを終えて、一時フォルダと本体を片付ける。2 度目からは何もしない。
   * @param notify VS Code に terminated を送るなら true。disconnect で終わるときは要らない。
   */
  private end(notify: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.session?.dispose();
    if (this.client) {
      this.hub.detach(this.client);
      this.client.dispose();
    }
    if (notify) this.event("terminated");
  }

  /** VS Code がアダプターを捨てるときに呼ぶ。 */
  dispose(): void {
    this.end(false);
    this.sent.dispose();
  }
}

/**
 * 行の始まりで止まった理由を、DAP の言葉で返す。
 * @param pausing 一時停止を頼んでいたなら true。
 * @param stepping ステップの途中だったなら true。
 * @returns "pause"、"step"、"breakpoint" のどれか。
 */
function stopReason(pausing: boolean, stepping: boolean): string {
  if (pausing) return "pause";
  return stepping ? "step" : "breakpoint";
}

/**
 * デバッグの構成の program が BASIC かどうかを、ファイル名で調べる。
 * @param program 構成の program の値。文字列でなければ false。
 * @returns 拡張子が .bas、.basic なら true（.e500 はエミュレータの保存の形）。
 */
export function isBasicProgram(program: unknown): boolean {
  return typeof program === "string" && /\.(bas|basic)$/i.test(program);
}
