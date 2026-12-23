// アセンブリのデバッグアダプターを、VS Code と同じ Debug Adapter Protocol のメッセージで動かす。
// vscode モジュールは、使う所だけの代わりを渡す。emulator.test.ts と同じサーバー、コア、ROM が要る（なければ飛ばす）。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import Module from "node:module";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

/** 拡張機能のフォルダ（out/test から 2 つ上）。 */
const extensionRoot = path.resolve(__dirname, "..", "..");
/** リポジトリ pc-e500_tools のフォルダ。 */
const repo = path.resolve(extensionRoot, "..", "..");
/** リポジトリの親のフォルダ。エミュレータは別のリポジトリで、ここに並んでいる。 */
const workspace = path.dirname(repo);
/** デバッグサーバー e500dbg（Windows は exe、ほかは dotnet で動かす dll）。 */
const server = path.join(extensionRoot, "out", "server", process.platform === "win32" ? "e500dbg.exe" : "e500dbg.dll");
/** エミュレータのコア。環境変数 E500_CORE で変えられる。 */
const core = process.env.E500_CORE ?? path.join(workspace, "Emulator", "bin", "e500core.dll");
/** 本体の ROM。環境変数 E500_ROM で変えられる。 */
const rom = process.env.E500_ROM ?? path.join(workspace, "Emulator", "app", "rom", "PC-E500(7.2).ROM");
/** 要るファイルがそろっているか。ないときは、エミュレータを動かすテストを飛ばす。 */
const available = process.platform === "win32" && [server, core, rom].every(f => fs.existsSync(f));

/** vscode.EventEmitter の代わり。 */
class Emitter<T> {
  /** 登録された受け手。 */
  private listeners: Array<(value: T) => void> = [];

  /** 受け手を登録する。外すことはないので、返す dispose は何もしない。 */
  readonly event = (listener: (value: T) => void) => {
    this.listeners.push(listener);
    return { dispose: () => undefined };
  };

  /**
   * 受け手を、登録された順に呼ぶ。
   * @param value 渡す値。
   */
  fire(value: T): void {
    this.listeners.forEach(l => l(value));
  }

  /** 受け手をすべて外す。 */
  dispose(): void {
    this.listeners = [];
  }
}

/** テストで使う設定。速さ 0 は、実機の速さに合わせず全速で動かす。 */
const settings: Record<string, unknown> = {
  "pcE500.corePath": core,
  "pcE500.romPath": rom,
  "pcE500.serverPath": server,
  "pcE500.openPanelOnDebug": false,
  "pcE500.speed": 0,
};

/** vscode モジュールの代わり。アダプターが使うものだけを持つ。 */
const fakeVscode = {
  EventEmitter: Emitter,
  Uri: { file: (p: string) => ({ fsPath: p, scheme: "file", toString: () => p }) },
  workspace: {
    openTextDocument: async (uri: { fsPath: string }) => ({ getText: () => fs.readFileSync(uri.fsPath, "utf8") }),
    getConfiguration: (section: string) => ({
      get: (key: string, fallback?: unknown) => settings[`${section}.${key}`] ?? fallback,
    }),
    getWorkspaceFolder: () => undefined,
    workspaceFolders: undefined,
  },
  window: {},
};

/** Node.js のモジュールの読み込み。アダプターの `import * as vscode from "vscode"` に、上の代わりを渡す。 */
const load = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };

/** もとの読み込みの関数。 */
const realLoad = load._load;
load._load = (request: string, ...rest: unknown[]) => (request === "vscode" ? fakeVscode : realLoad(request, ...rest));

/** DAP のメッセージのうち、テストで見る項目。 */
type Msg = {
  type: string;
  command?: string;
  event?: string;
  body?: any;
  success?: boolean;
  message?: string;
  request_seq?: number;
};

// examples/hello.asm の起動から終了までと、アセンブルに失敗したとき
describe("debug adapter (DAP)", { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" }, () => {
  /** 動かすプログラム。 */
  const program = path.join(extensionRoot, "examples", "hello.asm");

  /** プログラムの行（行番号を数えるのに使う）。 */
  const lines = fs.readFileSync(program, "utf8").split(/\r?\n/);

  /**
   * 文字列を含む最初の行の番号を返す。
   * @param text 探す文字列。
   * @returns 行番号（1 から）。なければ 0。
   */
  const lineOf = (text: string): number => lines.findIndex(l => l.includes(text)) + 1;

  /** 調べるアダプター。vscode の代わりを差し込んだあと、before で作る。 */
  let adapter: {
    handleMessage(m: unknown): void;
    onDidSendMessage: (l: (m: unknown) => void) => unknown;
    dispose(): void;
  };

  /** 届いて、まだだれも取っていないメッセージ。 */
  const received: Msg[] = [];

  /** 次に送る要求の番号。 */
  let seq = 1;

  /** 待っているもの。届いたメッセージは、条件に合う最初の 1 つに渡す。 */
  const waiters: Array<{ match: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];

  /**
   * 条件に合うメッセージを待つ。もう届いていれば、それを取り出す。
   * @param match 待つメッセージの条件。
   * @param timeout 待つ長さ（ミリ秒）。
   * @returns 合ったメッセージ。
   * @throws timeout までに来ないとき。
   */
  const waitFor = (match: (m: Msg) => boolean, timeout = 20000): Promise<Msg> => {
    const index = received.findIndex(match);
    if (index >= 0) return Promise.resolve(received.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting")), timeout);
      waiters.push({
        match,
        resolve: m => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };

  /**
   * 要求を送り、成功の返事を待つ。
   * @param command 要求の名前。
   * @param args 要求の引数。
   * @returns 返事。
   */
  const request = async (command: string, args: unknown = {}): Promise<Msg> => {
    const id = seq++;
    adapter.handleMessage({ seq: id, type: "request", command, arguments: args });
    const response = await waitFor(m => m.type === "response" && m.request_seq === id);
    assert.ok(response.success, `${command}: ${response.message}`);
    return response;
  };

  /**
   * 止まった知らせを待つ。
   * @returns stopped イベント。
   */
  const stopped = () => waitFor(m => m.type === "event" && m.event === "stopped");

  before(async () => {
    // vscode の代わりを差し込んだあとで読み込む
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { E500DebugAdapter } = require("../debug/adapter") as typeof import("../debug/adapter.js");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
    adapter = new E500DebugAdapter(new MachineHub() as never, extensionRoot, () => undefined) as never;
    adapter.onDidSendMessage(message => {
      const msg = message as Msg;
      const waiter = waiters.findIndex(x => x.match(msg));
      if (waiter >= 0) {
        waiters.splice(waiter, 1)[0].resolve(msg);
      } else {
        received.push(msg);
      }
    });
  });
  after(() => adapter?.dispose());

  it("launches, stops on entry, steps, breaks on a line and shows the machine", async () => {
    await request("initialize", { adapterID: "pc-e500", linesStartAt1: true });
    await waitFor(m => m.event === "initialized");

    const launched = (async () => {
      adapter.handleMessage({
        seq: seq++,
        type: "request",
        command: "launch",
        arguments: { program, mode: "basic", stopOnEntry: true },
      });
    })();
    // VS Code と同じく、起動の途中でブレークポイントと configurationDone を送る。命令のない行（データ）には付かない
    const breakpoints = await request("setBreakpoints", {
      source: { path: program },
      breakpoints: [{ line: lineOf("CALLF IOCS") }, { line: lineOf("msg:") + 1 }],
    });
    assert.equal(breakpoints.body.breakpoints[0].verified, true);
    assert.equal(breakpoints.body.breakpoints[0].line, lineOf("CALLF IOCS"));
    assert.equal(breakpoints.body.breakpoints[1].verified, false);
    await request("configurationDone");
    await launched;
    await waitFor(m => m.type === "response" && m.command === "launch");

    // 入口で止まる。呼び出しの並びには、下に ROM のフレームも出る
    const entry = await stopped();
    assert.equal(entry.body.reason, "entry");
    let trace = await request("stackTrace", { threadId: 1 });
    assert.equal(trace.body.stackFrames[0].name, "START");
    assert.equal(trace.body.stackFrames[0].line, lineOf("start:"));
    assert.ok(trace.body.stackFrames.length > 2, "the ROM's frames under the program");

    // 1 命令進む
    await request("next", { threadId: 1 });
    await stopped();
    trace = await request("stackTrace", { threadId: 1 });
    assert.equal(trace.body.stackFrames[0].line, lineOf("MV    (CL),0"));

    // ブレークポイントまで進み、レジスタとラベルを見る
    await request("continue", { threadId: 1 });
    const hit = await stopped();
    assert.equal(hit.body.reason, "breakpoint");
    trace = await request("stackTrace", { threadId: 1 });
    assert.equal(trace.body.stackFrames[0].line, lineOf("CALLF IOCS"));

    const scopes = await request("scopes", { frameId: 1 });
    const registers = await request("variables", { variablesReference: scopes.body.scopes[0].variablesReference });
    const il = registers.body.variables.find((v: { name: string }) => v.name === "IL");
    assert.match(il.value, /^42h/);
    const symbols = await request("variables", { variablesReference: scopes.body.scopes[1].variablesReference });
    assert.ok(symbols.body.variables.some((v: { name: string }) => v.name === "ADD2"));

    // 式: レジスタ、ラベルの差、メモリ
    await request("setVariable", { variablesReference: 1, name: "A", value: "&H5A" });
    const accumulator = await request("evaluate", { expression: "A", context: "watch" });
    assert.match(accumulator.body.result, /^5Ah/);
    const y = await request("evaluate", { expression: "msg_end-msg", context: "watch" });
    assert.match(y.body.result, /（15）/);
    const byte = await request("evaluate", { expression: "[msg]", context: "watch" });
    assert.match(byte.body.result, /^48h/);
    const memory = await request("readMemory", { memoryReference: "0xBEC00", count: 4 });
    // 先頭の命令 PUSHU IMR は 2Fh
    assert.equal(Buffer.from(memory.body.data, "base64")[0], 0x2f);

    // 止まっている間は、どのレジスタもフラグも RAM も変えられる（ROM は変えられない）

    /**
     * レジスタの一覧に出ている値を返す。
     * @param name レジスタかフラグの名前。
     * @returns 表示のとおりの文字列（"5Ah（90）" など）。
     */
    const value = async (name: string): Promise<string> =>
      (await request("variables", { variablesReference: 1 })).body.variables.find(
        (v: { name: string }) => v.name === name,
      ).value;
    // あとで戻すための、今の値（16 進の所だけ）
    const before = new Map<string, string>();
    for (const name of ["A", "IL", "BA", "I", "X", "Y", "U", "S", "F"]) {
      before.set(name, (await value(name)).replace(/h.*/, "h"));
    }

    for (const [name, typed, want] of [
      ["BA", "&H1234", "1234h"],
      ["I", "0A0Bh", "0A0Bh"],
      ["X", "msg+1", "BEC"],
      ["Y", "0x12345", "12345h"],
      ["U", "$BE123", "BE123h"],
      ["S", "780000", "BE6E0h"],
      ["IL", "7", "07h"],
      ["C", "1", "1"],
      ["Z", "0", "0"],
    ]) {
      await request("setVariable", { variablesReference: 1, name, value: typed });
      assert.ok((await value(name)).startsWith(want), `${name}: ${await value(name)}`);
    }

    for (const [name, shown] of before) {
      await request("setVariable", { variablesReference: 1, name, value: "0" + shown });
    }

    // 一覧に出た形のままでも打てる。入らない値と、ない名前は断る

    /**
     * 要求を送り、断られることを確かめる。
     * @param command 要求の名前。
     * @param args 要求の引数。
     * @returns 断る理由のメッセージ。
     */
    const refuse = async (command: string, args: unknown): Promise<string> => {
      const id = seq++;
      adapter.handleMessage({ seq: id, type: "request", command, arguments: args });
      const response = await waitFor(m => m.type === "response" && m.request_seq === id);
      assert.equal(response.success, false, `${command} ${JSON.stringify(args)}`);
      return response.message ?? "";
    };
    await request("setVariable", { variablesReference: 1, name: "A", value: "FFh（64）" });
    assert.match(await value("A"), /^FFh/);
    await request("setVariable", { variablesReference: 1, name: "A", value: "-1" });
    assert.match(await value("A"), /^FFh/);
    assert.match(await refuse("setVariable", { variablesReference: 1, name: "A", value: "256" }), /8 ビット/);
    await refuse("setVariable", { variablesReference: 1, name: "C", value: "2" });
    await refuse("setVariable", { variablesReference: 1, name: "X", value: "nosuch" });

    // 実行中のアドレス。移して、戻す
    const pc = await value("P");
    await request("setVariable", { variablesReference: 1, name: "P", value: "add2" });
    assert.equal((await request("stackTrace", { threadId: 1 })).body.stackFrames[0].name, "ADD2");
    await request("setVariable", { variablesReference: 1, name: "P", value: pc });

    // ラベル（バイトの並びか文字列）、[メモリ]、(内部 RAM)、BP

    /**
     * ラベルの一覧に出ている値を返す。
     * @param name ラベルの名前（大文字）。
     * @returns 表示のとおりの文字列。
     */
    const label = async (name: string): Promise<string> =>
      (await request("variables", { variablesReference: 2 })).body.variables.find(
        (v: { name: string }) => v.name === name,
      ).value;

    const msg = await label("MSG");
    assert.match(
      (await request("setVariable", { variablesReference: 2, name: "MSG", value: '"JELL"' })).body.value,
      /: 4A 45 4C 4C$/,
    );
    await request("setVariable", { variablesReference: 2, name: "MSG", value: msg });
    assert.equal(await label("MSG"), msg, "the shown text can be put back");
    await refuse("setVariable", { variablesReference: 2, name: "MSG", value: "123" });
    await refuse("setVariable", { variablesReference: 2, name: "WORK", value: "1" });

    // 式で場所を指して変える。2 バイトの値は、下の桁から並ぶ
    assert.match((await request("setExpression", { expression: "[WORK]:2", value: "&H1234" })).body.value, /^1234h/);
    assert.equal(
      Buffer.from((await request("readMemory", { memoryReference: "0xBED00", count: 2 })).body.data, "base64").toString(
        "hex",
      ),
      "3412",
    );
    assert.match((await request("setExpression", { expression: "(BL)", value: "5" })).body.value, /^05h/);
    assert.match(
      (await request("evaluate", { expression: "($D4):2", context: "watch" })).body.result,
      /^0305h/,
      "BL=5, BH=3",
    );
    await request("setExpression", { expression: "(BL)", value: "0" });
    assert.match(await refuse("setExpression", { expression: "($F0)", value: "0" }), /00h〜EEh/);
    await refuse("setExpression", { expression: "[$C0000]", value: "0" });
    await refuse("setExpression", { expression: "WORK", value: "0" });
    assert.match((await request("evaluate", { expression: "(1+2)*3", context: "watch" })).body.result, /（9）/);

    // 入出力のレジスタの一覧。BP は変えられ、IMR は変えられない
    const ports = (await request("variables", { variablesReference: 3 })).body.variables;
    const pointer = ports.find((v: { name: string }) => v.name.startsWith("BP"));
    assert.equal(pointer.presentationHint, undefined);
    assert.equal(
      (await request("setVariable", { variablesReference: 3, name: pointer.name, value: "7Ah" })).body.value,
      "7Ah",
    );
    await request("setVariable", { variablesReference: 3, name: pointer.name, value: pointer.value });
    await refuse("setVariable", {
      variablesReference: 3,
      name: ports.find((v: { name: string }) => v.name.startsWith("IMR")).name,
      value: "0",
    });

    // メモリの書き込み。ROM には書けない
    await request("writeMemory", { memoryReference: "0xBED00", data: Buffer.from([1, 2, 0xfe]).toString("base64") });
    assert.equal(
      Buffer.from((await request("readMemory", { memoryReference: "0xBED00", count: 3 })).body.data, "base64").toString(
        "hex",
      ),
      "0102fe",
    );
    const refused = seq++;
    adapter.handleMessage({
      seq: refused,
      type: "request",
      command: "writeMemory",
      arguments: { memoryReference: "0xC0000", data: "AA==" },
    });
    assert.equal((await waitFor(m => m.type === "response" && m.request_seq === refused)).success, false);

    // 逆アセンブル。前へ 2 命令さかのぼって 6 命令
    const dis = await request("disassemble", {
      memoryReference: "0xBEC00",
      instructionOffset: -2,
      instructionCount: 6,
    });
    assert.equal(dis.body.instructions.length, 6);
    assert.ok(dis.body.instructions.some((i: { symbol?: string }) => i.symbol === "START"));
    // さかのぼれる 400 命令より前を頼まれても、基準の命令は頼まれた位置（500 行目）に来る
    const far = await request("disassemble", {
      memoryReference: "0xBEC00",
      instructionOffset: -500,
      instructionCount: 501,
    });
    assert.equal(far.body.instructions.length, 501);
    assert.equal(far.body.instructions[500].address, "0xBEC00");
    // 2 バイト以上の命令が並ぶ ROM でも、埋めた行は見つかった命令より前のアドレスで、順に並ぶ
    const rom = await request("disassemble", {
      memoryReference: "0xF8000",
      instructionOffset: -450,
      instructionCount: 451,
    });
    const addresses = rom.body.instructions.map((i: { address: string }) => Number(i.address));
    assert.ok(
      addresses.every((a: number, i: number) => i === 0 || a > addresses[i - 1]),
      addresses.join(","),
    );
    // 本体が 1 回に返す 2000 命令を超えて先へ頼んでも、行はアドレスの順に並ぶ
    const ahead = await request("disassemble", {
      memoryReference: "0xBEC00",
      instructionOffset: 1500,
      instructionCount: 1000,
    });
    const forward = ahead.body.instructions.map((i: { address: string }) => Number(i.address));
    assert.equal(forward.length, 1000);
    assert.ok(forward[0] > 0xbec00 && forward.every((a: number, i: number) => i === 0 || a > forward[i - 1]));
    // 00000h の前と FFFFFh の後には埋めない
    for (const [at, offset] of [
      ["0x3", -10],
      ["0xFFFFE", 0],
    ] as const) {
      const edge = await request("disassemble", {
        memoryReference: at,
        instructionOffset: offset,
        instructionCount: 12,
      });
      const all = edge.body.instructions.map((i: { address: string }) => Number(i.address));
      assert.ok(
        all.every((a: number, i: number) => a >= 0 && a <= 0xfffff && (i === 0 || a > all[i - 1])),
        `${at}: ${all.join(",")}`,
      );
    }
    // 前を埋めきれないときも、頼まれた範囲（8h から 30 命令前〜19 命令後）の外には行を出さない
    const after = await request("disassemble", { memoryReference: "0x8", instructionOffset: 0, instructionCount: 21 });
    const end = Number(after.body.instructions[20].address);
    const near = await request("disassemble", { memoryReference: "0x8", instructionOffset: -30, instructionCount: 50 });
    const shown = near.body.instructions.map((i: { address: string }) => Number(i.address));
    assert.ok(shown.length < 50 && shown.every((a: number) => a < end), `${end}: ${shown.join(",")}`);

    // IOCS の呼び出しをまたいで進む（液晶に文字が出る）
    await request("next", { threadId: 1 });
    await stopped();
    trace = await request("stackTrace", { threadId: 1 });
    assert.equal(trace.body.stackFrames[0].line, lineOf("POPU  IMR"));

    // プログラムから出ると、ROM の中で止まる
    await request("setBreakpoints", { source: { path: program }, breakpoints: [] });
    await request("stepOut", { threadId: 1 });
    const out = await stopped();
    assert.equal(out.body.reason, "step");
    trace = await request("stackTrace", { threadId: 1 });
    assert.match(trace.body.stackFrames[0].name, /^ROM /);

    // 止まっていても、終了の要求でセッションが終わる
    await request("terminate", {});
    await waitFor(m => m.type === "event" && m.event === "terminated");
  });

  it("fails the launch on an assembly error and still answers the breakpoints", async () => {
    const { E500DebugAdapter } = require("../debug/adapter") as typeof import("../debug/adapter.js");
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");

    const bad = path.join(require("node:os").tmpdir(), `e500-bad-${process.pid}.asm`);
    fs.writeFileSync(bad, "        ORG &BEC00\nstart:  NOSUCH A\n");
    const messages: Msg[] = [];
    const second = new E500DebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
    second.onDidSendMessage(m => messages.push(m as Msg));

    /**
     * 2 つ目のアダプターから、条件に合うメッセージを待つ（取り除かない）。
     * @param match 待つメッセージの条件。
     * @returns 合った最初のメッセージ。
     * @throws 5 秒（25 ミリ秒 × 200 回）待っても来ないとき。
     */
    const until = async (match: (m: Msg) => boolean): Promise<Msg> => {
      for (let i = 0; i < 200; i++) {
        const message = messages.find(match);
        if (message) return message;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error("no answer");
    };

    // 返事を待たずに、起動とブレークポイントを続けて送る
    second.handleMessage({ seq: 1, type: "request", command: "initialize", arguments: {} });
    second.handleMessage({ seq: 2, type: "request", command: "launch", arguments: { program: bad } });
    second.handleMessage({
      seq: 3,
      type: "request",
      command: "setBreakpoints",
      arguments: { source: { path: bad }, breakpoints: [{ line: 2 }] },
    });

    const launch = await until(m => m.request_seq === 2);
    assert.equal(launch.success, false);
    assert.match(launch.message ?? "", /アセンブルでエラー/);
    const bps = await until(m => m.request_seq === 3);
    assert.equal(bps.success, true);
    second.dispose();
    fs.rmSync(bad, { force: true });
  });

  it("writes launch memory like a test: (name) is the internal RAM", async () => {
    const { E500DebugAdapter } = require("../debug/adapter") as typeof import("../debug/adapter.js");
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
    const messages: Msg[] = [];
    const fourth = new E500DebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
    fourth.onDidSendMessage(m => messages.push(m as Msg));

    // (F0h) は I/O のレジスタなので、内部 RAM として書こうとして断られる（外部の F0h には書かない）
    fourth.handleMessage({ seq: 1, type: "request", command: "initialize", arguments: {} });
    fourth.handleMessage({
      seq: 2,
      type: "request",
      command: "launch",
      arguments: { program, mode: "direct", memory: { "($F0)": [0] } },
    });
    fourth.handleMessage({ seq: 3, type: "request", command: "configurationDone", arguments: {} });
    let launch: Msg | undefined;
    for (let i = 0; i < 400 && !(launch = messages.find(m => m.request_seq === 2)); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    fourth.dispose();
    assert.equal(launch?.success, false);
    assert.match(launch?.message ?? "", /00h〜EEh/);
  });

  it("shows a failure that comes after the launch was answered", async () => {
    const { E500DebugAdapter } = require("../debug/adapter") as typeof import("../debug/adapter.js");
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
    const messages: Msg[] = [];
    const third = new E500DebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
    third.onDidSendMessage(m => messages.push(m as Msg));

    // レジスタの値の名前を書き間違えると、launch に答えた後で失敗する
    third.handleMessage({ seq: 1, type: "request", command: "initialize", arguments: {} });
    third.handleMessage({
      seq: 2,
      type: "request",
      command: "launch",
      arguments: { program, mode: "direct", registers: { X: "NOSUCHNAME" } },
    });
    third.handleMessage({ seq: 3, type: "request", command: "configurationDone", arguments: {} });
    for (let i = 0; i < 400 && !messages.some(m => m.event === "terminated"); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    third.dispose();
    assert.ok(
      messages.some(m => m.event === "output" && m.body?.category === "stderr" && /NOSUCHNAME/.test(m.body.output)),
      JSON.stringify(messages.filter(m => m.event === "output")),
    );
  });
});

// 本体も ROM も要らないもの
describe("debug adapter (DAP), without a machine", () => {
  it("says that it stopped even when a request to the machine fails at a stop", async () => {
    const { E500DebugAdapter } = require("../debug/adapter") as typeof import("../debug/adapter.js");
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
    const messages: Msg[] = [];
    const failing = new E500DebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
    failing.onDidSendMessage(m => messages.push(m as Msg));

    // 要求がいつも失敗する本体の代わり
    const client = Object.assign(new EventEmitter(), {
      alive: true,
      continue: () => Promise.reject(new Error("no answer")),
      dispose: () => undefined,
    });
    const inside = failing as unknown as { client: unknown; listen(client: unknown): void };
    inside.client = client;
    inside.listen(client);
    client.emit("stopped", { reason: "return", registers: { A: 0, IL: 0, BA: 0, X: 0, Y: 0, F: 0 } });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(
      messages.map(m => [m.event, m.body.category ?? m.body.reason]),
      [
        // 「ルーチンから戻りました」のあとに、失敗した理由
        ["output", "important"],
        ["output", "stderr"],
        ["stopped", "pause"],
      ],
    );
    assert.match(messages[1].body.output, /no answer/);

    // 本体が終わったあとの失敗は、知らせない（戻った知らせだけ）
    messages.length = 0;
    client.alive = false;
    client.emit("stopped", { reason: "return", registers: { A: 0, IL: 0, BA: 0, X: 0, Y: 0, F: 0 } });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(
      messages.map(m => m.body.category),
      ["important"],
    );
    failing.dispose();
  });
});
