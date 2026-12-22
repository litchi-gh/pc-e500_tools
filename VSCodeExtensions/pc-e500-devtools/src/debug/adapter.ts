// PC-E500 のアセンブリのデバッガー。Debug Adapter Protocol（DAP）の実装で、拡張の中で動き、
// EmulatorClient を通して e500dbg を動かす（docs/design/07_DEBUGGER.md）。
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AsmHost } from "../asm/assembler";
import {
  bitsOf,
  evaluateExpression,
  hexAndDecimal,
  hexValue,
  POINTERS,
  readTarget,
  REGISTER_BITS,
  Target,
  targetOf,
  writeLabel,
  writeTarget,
  writeTyped,
} from "../emu/asmValues";
import { EmulatorClient, Registers, Stopped } from "../emu/client";
import { assemblerOptions, machineConfig } from "../emu/config";
import { MachineHub } from "../emu/hub";
import { basicCall, loadProgram, startMachine } from "../emu/prepare";
import { hex5, parseNumber, Program } from "../emu/program";
import { bytesOf, writeBytes } from "../emu/testfile";
import { L } from "../l10n";

/** launch.json の項目（アセンブリのデバッグ）。 */
export interface LaunchArguments {
  /** アセンブルして動かすソースのパス。 */
  program: string;
  /** 始める場所。ラベルかアドレス。省くと END の指定、START、MAIN、先頭のバイトの順に探す。 */
  entry?: string;
  /** basic は BASIC のプロンプトで CALL を打つ（RETF で戻る）。direct はリターンアドレスを積んで直接飛ぶ。既定は basic。 */
  mode?: "basic" | "direct";
  /** direct で呼ぶルーチンの戻り方。far は RETF（既定）、near は RET。 */
  return?: "far" | "near";
  /** direct で呼ぶ前に入れるレジスタの値。 */
  registers?: Record<string, number | string>;
  /** 始める前に書くメモリ。アドレス（ラベル、式、数）と、バイトの並びか文字。 */
  memory?: Record<string, number[] | string>;
  /** 始める場所で止めるなら true。 */
  stopOnEntry?: boolean;
  /** direct のルーチンが戻ったときに止めるなら true。false なら、結果を出してそのまま続ける。 */
  stopOnReturn?: boolean;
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

/** スレッドの番号。CPU は 1 つなので、いつも同じ。 */
const THREAD = 1;

// 変数の一覧の組の番号（DAP の variablesReference）。
/** 「レジスタ」の組。 */
const REGISTERS = 1;
/** 「シンボル」の組。 */
const SYMBOLS = 2;
/** 「内部 RAM（I/O）」の組。 */
const PORTS = 3;

/** 一覧に出すレジスタの名前と順。 */
const REGISTER_NAMES = ["A", "IL", "BA", "I", "X", "Y", "U", "S", "P", "F"];

/** レジスタを 16 進で出すときの桁数。5 桁のものはアドレスとして使える。 */
const REGISTER_WIDTH: Record<string, number> = { A: 2, IL: 2, F: 2, BA: 4, I: 4, X: 5, Y: 5, U: 5, S: 5, P: 5 };

/** 一覧に出す内部 RAM の名前とアドレス。EFh から上は I/O のレジスタ。 */
// prettier-ignore
const PORT_NAMES: Array<[string, number]> = [
  ["BP", 0xec], ["PX", 0xed], ["PY", 0xee], ["AMC", 0xef], ["KOL", 0xf0], ["KOH", 0xf1], ["KI", 0xf2], ["EOL", 0xf3],
  ["EOH", 0xf4], ["EIL", 0xf5], ["EIH", 0xf6], ["UCR", 0xf7], ["USR", 0xf8], ["RXD", 0xf9], ["TXD", 0xfa], ["IMR", 0xfb],
  ["ISR", 0xfc], ["SCR", 0xfd], ["LCC", 0xfe], ["SSR", 0xff]
];

/** アドレスの幅（20 ビット）。 */
const ADDRESS_MASK = 0xfffff;

/** 一度の readMemory で返す最大のバイト数。 */
const MAX_READ = 0x10000;

/** 逆アセンブルで、基準のアドレスから前に探す最大の命令の数。 */
const MAX_BEFORE = 400;

/** アセンブラが INCLUDE などのファイルを読む方法。読めないファイルは undefined にする。 */
const fileHost: AsmHost = {
  readText: file => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
  readBinary: file => {
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  },
};

/**
 * 16 進の表示を、桁数を決めて作る。
 * @param value 0 以上の値。
 * @param width 最小の桁数。足りなければ前に 0 を付ける。
 * @returns 「0Ah」の形。
 */
const hexWidth = (value: number, width: number): string => value.toString(16).toUpperCase().padStart(width, "0") + "h";

/**
 * DAP でアドレスを渡すときの文字（memoryReference など）を作る。
 * @param address アドレス。20 ビットに収める。
 * @returns 「0xBEC00」の形。VS Code から戻ってきたものは Number() で読める。
 */
const reference = (address: number): string =>
  "0x" + (address & ADDRESS_MASK).toString(16).toUpperCase().padStart(5, "0");

/** アセンブリのデバッグ 1 回分。VS Code の要求を受けて、プログラムのアセンブル、起動、停止、値の表示をする。 */
export class E500DebugAdapter implements vscode.DebugAdapter {
  /** VS Code へ送るメッセージの出口。 */
  private readonly sent = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  /** VS Code がメッセージを受け取る入り口。 */
  readonly onDidSendMessage = this.sent.event;
  /** 次に送るメッセージの通し番号。 */
  private seq = 1;
  /** 動かしている本体。起動が済むまでは undefined。 */
  private client?: EmulatorClient;
  /** アセンブルしたプログラム。間違いなく済むまでは undefined。 */
  private program?: Program;
  /** launch の引数。 */
  private args?: LaunchArguments;
  /** アセンブルが済むのを待つもの。失敗したときは undefined になる。 */
  private programReady: Promise<Program | undefined>;
  /** programReady に答えを入れる。 */
  private setProgram!: (p: Program | undefined) => void;
  /** configurationDone（ブレークポイントを全部送り終えた知らせ）を待つもの。 */
  private configured: Promise<void>;
  /** configured を終わらせる。 */
  private setConfigured!: () => void;
  /** ソースのブレークポイント。ファイルのパス（小文字）と、アドレスの一覧。 */
  private readonly sourceBreakpoints = new Map<string, number[]>();
  /** 逆アセンブリの画面で置いたブレークポイントのアドレス。 */
  private instructionBreakpoints: number[] = [];
  /** ステップの途中なら true。 */
  private stepping = false;
  /** stopOnEntry のために置いたブレークポイントのアドレス。1 度止まったら外す。 */
  private entryBreakpoint?: number;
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
    this.programReady = new Promise(resolve => {
      this.setProgram = resolve;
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
   * @param category 種類。色や目立ち方が変わる。
   */
  private log(text: string, category: "console" | "stdout" | "stderr" | "important" = "console"): void {
    this.event("output", { category, output: text.endsWith("\n") ? text : text + "\n" });
  }

  /**
   * 動いている本体。
   * @throws まだ起動していないか、もう終わっているとき。
   */
  private get machine(): EmulatorClient {
    if (!this.client?.alive) throw new Error(L("マシンが動いていません。", "The machine is not running."));
    return this.client;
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
        this.initialize(request);
        return;
      case "launch":
        return this.launch(request, a as LaunchArguments);
      case "configurationDone":
        this.setConfigured();
        this.respond(request);
        return;
      case "setBreakpoints":
        return this.setBreakpoints(request, a);
      case "setInstructionBreakpoints": {
        // 逆アセンブリの画面のブレークポイント。アドレスは instructionReference に offset を足したもの。
        this.instructionBreakpoints = (a.breakpoints ?? []).map(
          (b: { instructionReference: string; offset?: number }) =>
            (Number(b.instructionReference) + (b.offset ?? 0)) & ADDRESS_MASK,
        );
        await this.applyBreakpoints();
        this.respond(request, true, { breakpoints: this.instructionBreakpoints.map(() => ({ verified: true })) });
        return;
      }
      case "setExceptionBreakpoints":
        this.respond(request, true, { breakpoints: [] });
        return;

      // 止まっているときの表示と書き換え。
      case "threads":
        this.respond(request, true, { threads: [{ id: THREAD, name: "SC62015" }] });
        return;
      case "stackTrace":
        return this.stackTrace(request, a);
      case "scopes":
        this.scopes(request);
        return;
      case "variables":
        return this.variables(request, a.variablesReference);
      case "setVariable":
        return this.setVariable(request, a);
      case "setExpression": {
        const value = await this.setTarget(String(a.expression ?? ""), String(a.value ?? ""));
        this.respond(request, true, { value });
        this.event("invalidated", { areas: ["variables", "stacks"] });
        return;
      }
      case "evaluate":
        return this.evaluate(request, a.expression, a.context);
      case "readMemory": {
        // メモリの終わりを越える分は読まず、読めなかったバイト数を知らせる。
        const address = (Number(a.memoryReference) + (a.offset ?? 0)) & ADDRESS_MASK;
        const count = Math.max(0, Math.min(a.count ?? 0, 0x100000 - address, MAX_READ));
        const data = await this.machine.read(address, count);
        this.respond(request, true, {
          address: reference(address),
          data: data.toString("base64"),
          unreadableBytes: (a.count ?? 0) - count,
        });
        return;
      }
      case "writeMemory": {
        const address = (Number(a.memoryReference) + (a.offset ?? 0)) & ADDRESS_MASK;
        const data = Buffer.from(a.data ?? "", "base64");
        await this.machine.write(address, data);
        this.respond(request, true, { bytesWritten: data.length });
        this.event("invalidated", { areas: ["variables", "stacks"] });
        return;
      }
      case "disassemble":
        return this.disassemble(request, a);

      // 動かす、止める。応答を先に返し、動き出した通知がその後になるようにする。
      case "continue":
        this.respond(request, true, { allThreadsContinued: true });
        this.stepping = false;
        await this.machine.continue();
        return;
      case "next":
        this.respond(request);
        this.stepping = true;
        await this.machine.stepOver();
        return;
      case "stepIn":
        this.respond(request);
        this.stepping = true;
        await this.machine.step();
        return;
      case "stepOut":
        this.respond(request);
        this.stepping = true;
        await this.machine.stepOut();
        return;
      case "pause":
        this.respond(request);
        await this.machine.pause();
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

  /**
   * initialize に、対応している機能を答える。続けて initialized を送ると、VS Code がブレークポイントを送ってくる。
   * @param request 答える要求。
   */
  private initialize(request: Message): void {
    this.respond(request, true, {
      supportsConfigurationDoneRequest: true,
      supportsSetVariable: true,
      supportsSetExpression: true,
      supportsEvaluateForHovers: true,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: true,
      supportsDisassembleRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      supportsTerminateRequest: true,
      supportsValueFormattingOptions: false,
    });
    this.event("initialized");
  }

  /**
   * scopes に、変数の一覧の組を答える。
   * @param request 答える要求。
   */
  private scopes(request: Message): void {
    this.respond(request, true, {
      scopes: [
        {
          name: L("レジスタ", "Registers"),
          variablesReference: REGISTERS,
          presentationHint: "registers",
          expensive: false,
        },
        { name: L("シンボル", "Symbols"), variablesReference: SYMBOLS, expensive: false },
        { name: L("内部 RAM（I/O）", "Internal RAM (I/O)"), variablesReference: PORTS, expensive: false },
      ],
    });
  }

  // ---- 始める ----

  /**
   * プログラムをアセンブルし、本体を起動して書き込み、動かし始める。
   * 応答を返すのは、ブレークポイントを置いた後。途中で失敗したら、失敗の応答を返して終わる。
   * @param request 答える要求。
   * @param args launch.json の項目。
   */
  private async launch(request: Message, args: LaunchArguments): Promise<void> {
    this.args = args;
    let program: Program | undefined;
    let answered = false; // launch に成功を答えたか
    try {
      // アセンブル。
      if (!args.program) {
        throw new Error(
          L(
            "launch.json の program にアセンブリのファイルを指定してください。",
            "Set program in launch.json to an assembly file.",
          ),
        );
      }
      const file = path.resolve(args.program);
      const uri = vscode.Uri.file(file);
      // エディタで開いている内容を使う。保存していなくてもよい。
      const document = await vscode.workspace.openTextDocument(uri);
      program = Program.build(file, document.getText(), { host: fileHost, ...assemblerOptions(uri) });
      this.checkAssembled(program);
      const entry = program.entry(args.entry);
      this.logProgram(file, program, entry);
      this.setProgram(program);
      this.program = program;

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

      // 書き込み。
      await loadProgram(client, program, text => this.log(text));
      // テストと同じ書き方（"(名前)" は内部 RAM）。
      for (const [where, data] of Object.entries(args.memory ?? {})) {
        await writeBytes(client, program, where, bytesOf(data));
      }
      if (this.ended) return;
      this.attachToPanel(client, program, file);

      // ブレークポイントが全部届くのを待ってから置く。
      await this.configured;
      if (args.stopOnEntry && !args.noDebug) this.entryBreakpoint = entry;
      await this.applyBreakpoints();
      this.respond(request);
      answered = true;

      // 実行。
      const speed = args.speed ?? vscode.workspace.getConfiguration("pcE500").get<number>("speed", 1);
      this.args.speed = speed;
      if ((args.mode ?? "basic") === "basic") {
        const mode = await client.mode();
        if (!mode.run) {
          // 状態ファイルから始めたときなど。CALL は利用者に打ってもらい、本体は動かし続ける。
          this.log(
            L(
              "BASIC の RUN モードではないため CALL を打てません。パネルで BASIC キーを押してから CALL してください。",
              "BASIC is not in RUN mode, so CALL cannot be typed. Press the BASIC key in the panel, then CALL.",
            ),
            "important",
          );
        } else {
          await client.tap("C-CE");
          await client.type(basicCall(entry) + "\n");
          this.log(
            L(
              `BASIC で ${basicCall(entry)} を実行します（RETF で BASIC に戻ります）。`,
              `Running ${basicCall(entry)} in BASIC (RETF returns to BASIC).`,
            ),
          );
        }
      } else {
        const registers: Record<string, number> = {};
        for (const [name, value] of Object.entries(args.registers ?? {})) {
          registers[name.toUpperCase()] =
            typeof value === "number" ? value : (parseNumber(value) ?? program.resolve(value));
        }
        await client.call(entry, args.return !== "near", registers);
        const back = args.return === "near" ? "RET" : "RETF";
        this.log(
          L(
            `${hex5(entry)} を直接呼び出します（${args.stopOnReturn ? `${back} で戻ると止まります` : `${back} で戻ります`}）。`,
            `Calling ${hex5(entry)} directly (${args.stopOnReturn ? `it stops when ${back} returns` : `${back} returns`}).`,
          ),
        );
      }
      await client.continue(speed);
    } catch (error) {
      // アセンブルを待っている setBreakpoints にも答えが行くようにする。もう答えてあれば、2 度目は何も起きない。
      this.setProgram(this.program);
      const message = error instanceof Error ? error.message : String(error);
      // 答えた後の 2 度目の答えは VS Code が捨てるので、デバッグ コンソールに出す。
      if (answered) this.log(message, "stderr");
      else this.respond(request, false, undefined, message);
      this.end(true);
    }
  }

  /**
   * アセンブルに間違いがないことを確かめる。間違いはデバッグ コンソールに並べる。
   * @param program アセンブルした結果。
   * @throws 間違いがあるとき。
   */
  private checkAssembled(program: Program): void {
    if (program.errors.length > 0) {
      for (const line of program.errors) this.log(line, "stderr");
      throw new Error(
        L(
          `アセンブルでエラーが ${program.errors.length} 件ありました（デバッグコンソールを見てください）。`,
          `Assembly found ${program.errors.length} error(s) (see the Debug Console).`,
        ),
      );
    }
  }

  /**
   * プログラムの範囲と始める場所を、デバッグ コンソールに出す。
   * @param file ソースのパス。
   * @param program アセンブルした結果。
   * @param entry 始めるアドレス。
   */
  private logProgram(file: string, program: Program, entry: number): void {
    this.log(
      L(
        `${path.basename(file)}: ${hex5(program.origin)}〜${hex5(program.end - 1)}（${program.binary.length} バイト）、開始 ${hex5(entry)}${program.symbolFor(entry) ? " " + program.symbolFor(entry) : ""}`,
        `${path.basename(file)}: ${hex5(program.origin)}-${hex5(program.end - 1)} (${program.binary.length} bytes), start ${hex5(entry)}${program.symbolFor(entry) ? " " + program.symbolFor(entry) : ""}`,
      ),
    );
  }

  /**
   * 本体の知らせを、VS Code への通知につなぐ。
   * @param client 起動した本体。
   */
  private listen(client: EmulatorClient): void {
    client.on("stopped", (stop: Stopped) => this.onStopped(stop).catch(error => this.stopFailed(error)));
    client.on("continued", () => this.event("continued", { threadId: THREAD, allThreadsContinued: true }));
    client.on("exit", () => this.end(true));
    client.on("log", (text: string) => this.log(text, "stderr"));
  }

  /**
   * 本体をパネルに出す。設定で切っていなければ、パネルも開く。
   * @param client 動かしている本体。
   * @param program アセンブルした結果。
   * @param file ソースのパス。
   */
  private attachToPanel(client: EmulatorClient, program: Program, file: string): void {
    this.hub.attach({
      client,
      label: L(`デバッグ: ${path.basename(file)}`, `Debugging: ${path.basename(file)}`),
      debugging: true,
      program,
      changed: () => this.event("invalidated", { areas: ["variables", "stacks"] }),
    });
    if (vscode.workspace.getConfiguration("pcE500").get<boolean>("openPanelOnDebug", true)) this.showPanel();
  }

  // ---- 止まったとき ----

  /**
   * 本体が止まった知らせを受けて、VS Code に伝えるか、そのまま続ける。
   * @param stop 本体の止まり方。
   */
  private async onStopped(stop: Stopped): Promise<void> {
    // direct で呼んだルーチンが戻った。
    if (stop.reason === "return") {
      const registers = stop.registers!;
      this.log(
        L("ルーチンから戻りました", "The routine returned") +
          `: A=${hexWidth(registers.A, 2)} IL=${hexWidth(registers.IL, 2)} BA=${hexWidth(registers.BA, 4)} X=${hexWidth(registers.X, 5)} Y=${hexWidth(registers.Y, 5)} C=${registers.F & 1} Z=${(registers.F >> 1) & 1}`,
        "important",
      );
      // ステップで戻ったときは、stopOnReturn がなくても止める。ステップの終わりの知らせが要るため。
      if (!this.args?.stopOnReturn && !this.stepping) {
        await this.machine.continue();
        return;
      }
      this.stepping = false;
      this.event("stopped", {
        reason: "step",
        description: L("ルーチンから戻りました", "The routine returned"),
        threadId: THREAD,
        allThreadsStopped: true,
      });
      return;
    }

    this.stepping = false;
    let reason: string = stop.reason;
    // stopOnEntry のブレークポイントは、1 度止まったら外す。
    if (stop.reason === "breakpoint" && this.entryBreakpoint === stop.pc) {
      reason = "entry";
      this.entryBreakpoint = undefined;
      await this.applyBreakpoints();
    }
    if (this.args?.noDebug && stop.reason === "breakpoint") {
      await this.machine.continue();
      return;
    }
    const description =
      stop.reason === "exception"
        ? L(`未定義命令で停止しました（${hex5(stop.pc)}）`, `Stopped on an undefined instruction (${hex5(stop.pc)})`)
        : undefined;
    this.event("stopped", { reason, description, text: description, threadId: THREAD, allThreadsStopped: true });
  }

  /**
   * 止まったあとの本体とのやり取りが失敗したときの後始末。デバッグ コンソールに理由を出し、止まっていると伝える。
   * 伝えないと、VS Code は動いていると思ったままになる。もう終わっていれば、何もしない。
   * @param error 失敗した理由。
   */
  private stopFailed(error: unknown): void {
    if (this.ended || !this.client?.alive) return;
    this.stepping = false;
    this.log(error instanceof Error ? error.message : String(error), "stderr");
    this.event("stopped", { reason: "pause", threadId: THREAD, allThreadsStopped: true });
  }

  // ---- ブレークポイント ----

  /** 今あるブレークポイントを全部、本体に伝える。本体がまだなければ何もしない（launch が後で呼ぶ）。 */
  private async applyBreakpoints(): Promise<void> {
    if (!this.client?.alive) return;
    const all = this.args?.noDebug
      ? []
      : [...[...this.sourceBreakpoints.values()].flat(), ...this.instructionBreakpoints];
    if (this.entryBreakpoint !== undefined) all.push(this.entryBreakpoint);
    await this.client.breakpoints([...new Set(all)]);
  }

  /**
   * ソース 1 つのブレークポイントを置き換える。命令のない行のものは、その後の最初の命令に移す。
   * launch より先に届くこともあるので、アセンブルが済むまで待って答える。
   * @param request 答える要求。
   * @param a source はファイル、breakpoints はそのファイルの全部（line は 1 から）。
   */
  private async setBreakpoints(
    request: Message,
    a: { source: { path?: string }; breakpoints?: Array<{ line: number }> },
  ): Promise<void> {
    const program = await this.programReady;
    const file = a.source.path ?? "";
    const result: unknown[] = [];
    const addresses: number[] = [];
    for (const breakpoint of a.breakpoints ?? []) {
      const lines = program?.hasFile(file) ? program.codeAtOrAfter(file, breakpoint.line - 1) : [];
      const line = lines[0];
      if (line) {
        // 2 回 INCLUDE したファイルでは、1 つの行に 2 つのアドレスがある。
        addresses.push(...lines.map(l => l.address));
        result.push({ verified: true, line: line.line + 1, instructionReference: reference(line.address) });
      } else {
        result.push({
          verified: false,
          line: breakpoint.line,
          message: program?.hasFile(file)
            ? L("この行より後に命令がありません。", "No instruction at or after this line.")
            : L(
                "デバッグ中のプログラムに含まれないファイルです。",
                "This file is not part of the program being debugged.",
              ),
        });
      }
    }
    this.sourceBreakpoints.set(path.resolve(file).toLowerCase(), addresses);
    await this.applyBreakpoints();
    this.respond(request, true, { breakpoints: result });
  }

  // ---- 呼び出し履歴 ----

  /**
   * 呼び出し履歴の 1 段の名前を作る。
   * @param address その段のアドレス。
   * @returns 「START+1Bh」のようなラベル。プログラムの外では「ROM C1234」か、アドレスだけ。
   */
  private frameName(address: number): string {
    const symbol = this.program?.symbolFor(address);
    if (symbol) return symbol;
    // ROM は C0000h からと、20000h〜3FFFFh。
    return address >= 0xc0000 || (address >= 0x20000 && address < 0x40000) ? `ROM ${hex5(address)}` : hex5(address);
  }

  /**
   * アドレスに当たるソースの行を、DAP の形で返す。
   * @param address 調べるアドレス。
   * @returns ファイルと行（1 から）。ソースの命令でなければ source はなく、行と桁は 0。
   */
  private source(address: number): { source?: unknown; line: number; column: number } {
    const line = this.program?.lineAt(address);
    if (!line || !line.code) return { line: 0, column: 0 };
    return { source: { name: path.basename(line.file), path: line.file }, line: line.line + 1, column: 1 };
  }

  /**
   * 呼び出し履歴を答える。
   * @param request 答える要求。
   * @param a startFrame は始める段（0 がいちばん内側）、levels は段の数（省くか 0 なら全部）。
   */
  private async stackTrace(request: Message, a: { startFrame?: number; levels?: number }): Promise<void> {
    const registers = await this.machine.registers();
    const frames = await this.machine.callstack();
    // いちばん内側が今の P。その後に、呼び出し元を内側から順に並べる。
    const addresses = [registers.P, ...frames.map(f => f.site).reverse()];
    const interrupts = [false, ...frames.map(f => f.interrupt).reverse()];

    const start = a.startFrame ?? 0;
    const count = a.levels ? Math.min(a.levels, addresses.length - start) : addresses.length - start;
    const stackFrames = addresses.slice(start, start + count).map((address, i) => {
      const index = start + i;
      const where = this.source(address);
      return {
        id: index + 1,
        name: this.frameName(address) + (interrupts[index] ? L("（割り込み）", " (interrupt)") : ""),
        ...where,
        instructionPointerReference: reference(address),
        presentationHint: where.source ? "normal" : "subtle",
      };
    });
    this.respond(request, true, { stackFrames, totalFrames: addresses.length });
  }

  // ---- 変数の一覧 ----

  /**
   * 変数の一覧の、1 つの組の中身を答える。
   * @param request 答える要求。
   * @param ref 組の番号（REGISTERS、SYMBOLS、PORTS）。ほかの番号なら空を返す。
   */
  private async variables(request: Message, ref: number): Promise<void> {
    const variables: unknown[] = [];
    if (ref === REGISTERS) {
      variables.push(...this.registerVariables(await this.machine.registers()));
    } else if (ref === SYMBOLS && this.program) {
      // ラベルはその場所のメモリ、ほかのシンボル（EQU など）は値を出す。
      const labels = new Set(this.program.labels.map(([name]) => name));
      for (const [name, address] of this.program.labels) {
        variables.push({
          name,
          value: await this.labelBytes(address),
          variablesReference: 0,
          memoryReference: reference(address),
        });
      }
      for (const [name, value] of this.program.symbols) {
        if (labels.has(name)) continue;
        variables.push({
          name,
          value: L(
            `${value}（${hexWidth(Number(value) & ADDRESS_MASK, 2)}）`,
            `${value} (${hexWidth(Number(value) & ADDRESS_MASK, 2)})`,
          ),
          variablesReference: 0,
          presentationHint: { kind: "property", attributes: ["constant", "readOnly"] },
        });
      }
    } else if (ref === PORTS) {
      const imem = await this.machine.internalMemory();
      for (const [name, at] of PORT_NAMES) {
        variables.push({
          name: L(`${name}（${at.toString(16).toUpperCase()}h）`, `${name} (${at.toString(16).toUpperCase()}h)`),
          value: hexWidth(imem[at], 2),
          variablesReference: 0,
          // 書き換えられるのはポインタ（BP、PX、PY）だけ。
          ...(name in POINTERS ? {} : { presentationHint: { attributes: ["readOnly"] } }),
        });
      }
    }
    this.respond(request, true, { variables });
  }

  /**
   * 「レジスタ」の組の中身を作る。レジスタ、フラグ、CPU の状態、サイクル数の順。
   * @param registers 今のレジスタの値。
   * @returns DAP の変数の一覧。
   */
  private registerVariables(registers: Registers): unknown[] {
    const variables: unknown[] = [];
    for (const name of REGISTER_NAMES) {
      const value = (registers as unknown as Record<string, number>)[name];
      variables.push({
        name,
        value: L(
          `${hexWidth(value, REGISTER_WIDTH[name])}（${value}）`,
          `${hexWidth(value, REGISTER_WIDTH[name])} (${value})`,
        ),
        variablesReference: 0,
        // 20 ビットのレジスタには「メモリを見る」のボタンを付ける。
        ...(REGISTER_WIDTH[name] === 5 ? { memoryReference: reference(value) } : {}),
      });
    }
    variables.push({ name: "C", value: String(registers.F & 1), variablesReference: 0 });
    variables.push({ name: "Z", value: String((registers.F >> 1) & 1), variablesReference: 0 });
    variables.push({
      name: L("状態", "State"),
      value:
        [
          registers.halt ? "HALT" : "",
          registers.off ? L("電源 OFF", "power off") : "",
          registers.fault ? L("未定義命令", "undefined instruction") : "",
        ]
          .filter(Boolean)
          .join(L("・", ", ")) || L("実行可", "runnable"),
      variablesReference: 0,
      presentationHint: { attributes: ["readOnly"] },
    });
    variables.push({
      name: L("サイクル", "Cycles"),
      value: String(registers.cycles),
      variablesReference: 0,
      presentationHint: { attributes: ["readOnly"] },
    });
    return variables;
  }

  /**
   * ラベルの場所のメモリを、一覧に出す形で読む。
   * @param address ラベルのアドレス。
   * @returns 「BEC00h: 03 04 FF 00」の形。4 バイト。
   */
  private async labelBytes(address: number): Promise<string> {
    const bytes = await this.machine.read(address, 4);
    return `${hex5(address)}h: ${[...bytes].map(b => hexWidth(b, 2).slice(0, 2)).join(" ")}`;
  }

  /**
   * レジスタ、[..]、(..) を書き換える。
   * @param name 書き換える相手。asmValues.ts の targetOf が読める形。
   * @param typed 入力された値。
   * @returns 書いた後の値の表示。
   * @throws 書き換えられない相手か、値の間違いのとき。
   */
  private async setTarget(name: string, typed: string): Promise<string> {
    const target = targetOf(name, await this.machine.registers(), this.program, await this.machine.internalMemory());
    if (!target) {
      throw new Error(
        L(
          `${name} は書き換えられません。メモリは [${name}] と書きます。`,
          `${name} cannot be changed. Write [${name}] for the memory there.`,
        ),
      );
    }
    const value = await writeTyped(this.machine, target, typed, this.program);
    return bitsOf(target) === 1 ? String(value) : hexAndDecimal(value, bitsOf(target));
  }

  /**
   * 変数の一覧で入力された値を書く。書けるのは、レジスタとフラグ、ラベルの場所のメモリ、BP、PX、PY。
   * @param request 答える要求。
   * @param a variablesReference は組の番号、name は一覧での名前、value は入力された値。
   * @throws 書き換えられない項目か、値の間違いのとき。
   */
  private async setVariable(
    request: Message,
    a: { variablesReference: number; name: string; value: string },
  ): Promise<void> {
    let shown: string;
    if (a.variablesReference === REGISTERS && (a.name in REGISTER_BITS || a.name === "C" || a.name === "Z")) {
      const target: Target = { kind: "register", name: a.name };
      const value = await writeTarget(this.machine, target, a.value, this.program);
      shown = bitsOf(target) === 1 ? String(value) : hexAndDecimal(value, bitsOf(target));
    } else if (a.variablesReference === SYMBOLS && this.program?.labels.some(([name]) => name === a.name)) {
      await writeLabel(this.machine, this.program, a.name, a.value);
      shown = await this.labelBytes(this.program.labels.find(([name]) => name === a.name)![1]);
    } else {
      // 一覧での名前は「BP（ECh）」の形。
      const pointer = /^(BP|PX|PY)\b/.exec(a.name)?.[1];
      if (a.variablesReference !== PORTS || !pointer) {
        throw new Error(L(`${a.name} は書き換えられません。`, `${a.name} cannot be changed.`));
      }
      shown = hexValue(
        await writeTarget(this.machine, { kind: "imem", address: POINTERS[pointer], size: 1 }, a.value, this.program),
        8,
      );
    }
    this.respond(request, true, { value: shown });
    this.event("invalidated", { areas: ["variables", "stacks"] });
  }

  // ---- 式 ----

  /**
   * ウォッチ、ホバー、デバッグ コンソールの式を計算する。レジスタ、メモリの [式]、内部 RAM の (式)
   * （src/emu/asmValues.ts）か、レジスタ、シンボル、数の式を読む。
   * @param request 答える要求。
   * @param expression 式。
   * @param context どこからの式か。"hover" のときは、間違いを文では返さない。
   * @throws 式の間違いのとき（ホバーを除く）。
   */
  private async evaluate(request: Message, expression: string, context?: string): Promise<void> {
    try {
      const registers = this.client?.alive ? await this.machine.registers() : undefined;
      const target = registers
        ? targetOf(expression, registers, this.program, await this.machine.internalMemory())
        : undefined;

      // 読み書きできる相手。
      if (registers && target) {
        const value = await readTarget(this.machine, target, registers);
        const at = addressOf(target, value);
        this.respond(request, true, {
          result: bitsOf(target) === 1 ? String(value) : hexAndDecimal(value, bitsOf(target)),
          variablesReference: 0,
          ...(at === undefined ? {} : { memoryReference: reference(at) }),
        });
        return;
      }

      // 値を計算するだけの式。負の値は、16 進では 32 ビットの 2 の補数で出す。
      const value = evaluateExpression(expression, registers, this.program);
      const number = Number(value);
      const isAddress = this.program?.labels.some(([name]) => name === expression.trim().toUpperCase());
      this.respond(request, true, {
        result: L(
          `${hexWidth(number < 0 ? number >>> 0 : number, 2)}（${value}）`,
          `${hexWidth(number < 0 ? number >>> 0 : number, 2)} (${value})`,
        ),
        variablesReference: 0,
        ...(isAddress ? { memoryReference: reference(number) } : {}),
      });
    } catch (error) {
      // シンボルでない語にマウスを重ねただけのときは、何も出さない。
      if (context === "hover") {
        this.respond(request, false);
        return;
      }
      throw error;
    }
  }

  // ---- 逆アセンブリ ----

  /**
   * 逆アセンブルする。頼まれた数に足りない分は「??」で埋める（00000h〜FFFFFh に入る分だけ）。
   * @param request 答える要求。
   * @param a memoryReference と offset の和が基準のアドレス、instructionOffset が基準からずらす命令の数
   *   （負なら前へ）、instructionCount が返す命令の数。
   */
  private async disassemble(
    request: Message,
    a: { memoryReference: string; offset?: number; instructionOffset?: number; instructionCount: number },
  ): Promise<void> {
    const base = (Number(a.memoryReference) + (a.offset ?? 0)) & ADDRESS_MASK;
    const count = a.instructionCount;
    const offset = a.instructionOffset ?? 0;
    let lines;
    let want = count; // 返す数。00000h より前に埋められない分だけ減る
    if (offset < 0) {
      const before = Math.min(-offset, MAX_BEFORE);
      lines = await this.machine.disassemble(base, Math.max(1, count - before), before);
      // さかのぼれるのは MAX_BEFORE 命令までで、それより少なく見つかることもある。
      // 1 行目が頼まれた位置（offset 命令前）になるように、足りない分を前に埋める。
      const found = lines.filter(l => l.address < base).length;
      // 埋める行は、見つかった最初の命令より前のアドレスにする。VS Code はアドレスの順に行を差し込むので、
      // 見つかった命令の範囲に入ると、本物の命令の行を置き換えてしまう。00000h より前には埋めない。
      const first = lines[0]?.address ?? base;
      const missing = Math.min(-offset - found, first);
      const pad = Array.from({ length: missing }, (_, i) => ({
        address: first - (missing - i),
        bytes: "",
        text: "??",
        target: null,
      }));
      lines = [...pad, ...lines];
      // 埋められなかった分は、頼まれた範囲の前の端が欠けたもの。後ろへずらして足すと、範囲の外の本物の命令と重なる。
      want = Math.max(0, count - (-offset - found - missing));
    } else {
      // 本体は 1 回に 2000 命令までしか返さないので、前の続きから分けて読む。初めの offset 命令は捨てる。
      lines = [];
      let at = base;
      let skip = offset;
      while (lines.length < count && at <= ADDRESS_MASK) {
        const chunk = await this.machine.disassemble(at, Math.min(1000, skip + count - lines.length));
        if (chunk.length === 0) break;
        lines.push(...chunk.slice(skip));
        skip = Math.max(0, skip - chunk.length);
        const last = chunk[chunk.length - 1];
        at = last.address + Math.max(1, last.bytes.length / 2);
      }
    }

    // ソースの行を付ける。ファイルの名前は、前の命令と変わったときだけ送る。
    let lastFile: string | undefined;
    const instructions = lines.slice(0, want).map(instruction => {
      const line = this.program?.lineAt(instruction.address);
      const symbol = this.program?.labels.find(([, at]) => at === instruction.address)?.[0];
      const show = line && line.code && line.address === instruction.address;
      const location =
        show && line.file !== lastFile ? { location: { name: path.basename(line.file), path: line.file } } : {};
      if (show) lastFile = line.file;
      return {
        address: reference(instruction.address),
        instructionBytes: instruction.bytes.replace(/(..)(?!$)/g, "$1 "),
        instruction: instruction.text,
        ...(symbol ? { symbol } : {}),
        ...(show ? { ...location, line: line.line + 1 } : {}),
        ...(instruction.text === "??" ? { presentationHint: "invalid" } : {}),
      };
    });
    // 後ろは、最後の命令の次から埋める。FFFFFh より後には埋めない。
    const last = lines[Math.min(want, lines.length) - 1];
    let next = last ? last.address + Math.max(1, last.bytes.length / 2) : base;
    while (instructions.length < want && next <= ADDRESS_MASK) {
      instructions.push({
        address: reference(next++),
        instructionBytes: "",
        instruction: "??",
        presentationHint: "invalid",
      } as never);
    }
    this.respond(request, true, { instructions });
  }

  // ---- 終わり ----

  /**
   * デバッグを終えて、本体を片付ける。2 度目からは何もしない。
   * @param notify VS Code に terminated を送るなら true。disconnect で終わるときは要らない。
   */
  private end(notify: boolean): void {
    if (this.ended) return;
    this.ended = true;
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
 * 式の結果から開けるメモリのアドレスを決める。
 * @param target 読んだ相手。
 * @param value その値。
 * @returns メモリならその場所、20 ビットのレジスタなら指しているアドレス。ほかは undefined。
 */
function addressOf(target: Target, value: number): number | undefined {
  if (target.kind === "memory") return target.address;
  return target.kind === "register" && bitsOf(target) === 20 ? value : undefined;
}

/** デバッグの構成を補う。launch.json がなくても、開いているファイルを F5 で動かせるようにする。 */
export class E500ConfigurationProvider implements vscode.DebugConfigurationProvider {
  /**
   * @param ensure そのファイルのために本体を起動できるかどうかを調べる関数。足りないものは利用者に尋ねる。
   */
  constructor(
    private readonly ensure: (scope: vscode.Uri | undefined, rom?: string) => Promise<boolean> = async () => true,
  ) {}

  /**
   * 始める直前に、本体を起動できるかどうかを確かめる。
   * @param _folder 使わない。
   * @param config 変数（${file} など）を置き換えた後の構成。
   * @returns 構成をそのまま。起動できなければ undefined で、デバッグは始まらない。
   */
  async resolveDebugConfigurationWithSubstitutedVariables(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): Promise<vscode.DebugConfiguration | undefined> {
    const scope = typeof config.program === "string" && config.program ? vscode.Uri.file(config.program) : undefined;
    return (await this.ensure(scope, typeof config.rom === "string" ? config.rom : undefined)) ? config : undefined;
  }

  /**
   * launch.json を新しく作るときの中身を返す。
   * @returns 開いているファイルをアセンブルして動かす構成。
   */
  provideDebugConfigurations(): vscode.DebugConfiguration[] {
    return [
      {
        type: "pc-e500",
        request: "launch",
        name: L("PC-E500: アセンブルして実行", "PC-E500: Assemble and run"),
        program: "${file}",
        mode: "basic",
        stopOnEntry: false,
      },
    ];
  }

  /**
   * 足りない構成を補う。launch.json がないときは、開いているファイルを動かす構成を作る。
   * @param _folder 使わない。
   * @param config 今の構成。launch.json がないときは空。
   * @returns 補った構成。
   */
  resolveDebugConfiguration(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): vscode.DebugConfiguration | undefined {
    // launch.json なしの F5。
    if (!config.type && !config.request && !config.name) {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.languageId === "pc-e500-basic") {
        return {
          type: "pc-e500",
          request: "launch",
          name: L("PC-E500: BASIC を実行", "PC-E500: Run BASIC"),
          program: editor.document.uri.fsPath,
          stopOnEntry: false,
        };
      }
      if (editor?.document.languageId !== "pc-e500-asm") return config;
      return {
        type: "pc-e500",
        request: "launch",
        name: L("PC-E500: アセンブルして実行", "PC-E500: Assemble and run"),
        program: editor.document.uri.fsPath,
        mode: "basic",
        stopOnEntry: false,
      };
    }

    // program のない構成には、開いているファイルを入れる。
    if (!config.program) {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.languageId === "pc-e500-asm" || editor?.document.languageId === "pc-e500-basic") {
        config.program = editor.document.uri.fsPath;
      }
    }
    return config;
  }
}
