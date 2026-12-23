// BASIC のデバッグアダプターを、VS Code と同じ Debug Adapter Protocol のメッセージで動かす。
// vscode モジュールは、使う所だけの代わりを渡す。emulator.test.ts と同じサーバー、コア、ROM が要る（なければ飛ばす）。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import Module from "node:module";
import * as path from "node:path";
import { describe, it } from "node:test";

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

// 1 行目のブレークポイントと、大きい配列の分割した読み取り
describe(
  "BASIC debug adapter (DAP), at the first line",
  { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" },
  () => {
    it("stops at a breakpoint there, and shows a large array in parts", async () => {
      // vscode の代わりを差し込んだあとで読み込む
      const { BasicDebugAdapter } = require("../debug/basicAdapter") as typeof import("../debug/basicAdapter.js");
      const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
      const file = path.join(require("node:os").tmpdir(), `e500-dap1-${process.pid}.bas`);
      fs.writeFileSync(file, "10 DIM P(150)\r\n20 P(120)=7\r\n30 GOTO 30\r\n");

      const messages: Msg[] = [];
      const adapter = new BasicDebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
      adapter.onDidSendMessage(m => messages.push(m as Msg));
      let seq = 1;

      /**
       * 条件に合うメッセージが届くまで待ち、届いたものから取り除く。
       * @param match 待つメッセージの条件。
       * @returns 合った最初のメッセージ。
       * @throws 20 秒（25 ミリ秒 × 800 回）待っても来ないとき。
       */
      const until = async (match: (m: Msg) => boolean): Promise<Msg> => {
        for (let i = 0; i < 800; i++) {
          const index = messages.findIndex(match);
          if (index >= 0) return messages.splice(index, 1)[0];
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error("no answer");
      };

      /**
       * 要求を送り、その返事を待つ（成功したかは見ない）。
       * @param command 要求の名前。
       * @param args 要求の引数。
       * @returns 返事。
       */
      const request = async (command: string, args: unknown = {}): Promise<Msg> => {
        const id = seq++;
        adapter.handleMessage({ seq: id, type: "request", command, arguments: args });
        return until(m => m.type === "response" && m.request_seq === id);
      };

      /**
       * 止まるのを待ち、止まった所の名前を返す。
       * @returns いちばん上のフレームの名前（"10 行" など）。
       */
      const line = async (): Promise<string> => {
        await until(m => m.event === "stopped");
        return (await request("stackTrace", { threadId: 1 })).body.stackFrames[0].name;
      };

      try {
        await request("initialize");
        // launch の返事は configurationDone のあとに来るので、ここでは待たない
        adapter.handleMessage({
          seq: seq++,
          type: "request",
          command: "launch",
          arguments: { program: file, speed: 0 },
        });
        await request("setBreakpoints", { source: { path: file }, breakpoints: [{ line: 1 }, { line: 3 }] });
        await request("configurationDone");
        assert.equal(await line(), "10 行");
        await request("continue", { threadId: 1 });
        assert.equal(await line(), "30 行");

        // 151 個の配列から、100 番目からの 51 個だけを読む
        const array = (await request("variables", { variablesReference: 1 })).body.variables.find(
          (v: { name: string }) => v.name.startsWith("P"),
        );
        const part = (
          await request("variables", {
            variablesReference: array.variablesReference,
            filter: "indexed",
            start: 100,
            count: 51,
          })
        ).body.variables;
        assert.deepEqual([part.length, part[0].name, part[20].value], [51, "P(100)", "7"]);
      } finally {
        adapter.dispose();
        fs.rmSync(file, { force: true });
      }
    });
  },
);

// 起動から終了までの、ひととおりの操作
describe(
  "BASIC debug adapter (DAP)",
  { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" },
  () => {
    it("runs a .bas file, stops on entry, steps, breaks on a line and shows the variables", async () => {
      // vscode の代わりを差し込んだあとで読み込む
      const { BasicDebugAdapter } = require("../debug/basicAdapter") as typeof import("../debug/basicAdapter.js");
      const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
      const file = path.join(require("node:os").tmpdir(), `e500-dap-${process.pid}.bas`);
      fs.writeFileSync(
        file,
        ['10 A=0:B$="HI"', "20 FOR I=1 TO 3", "", "30 A=A+I", "40 NEXT I", "50 DIM P(2):P(1)=A", "60 GOTO 60"].join(
          "\r\n",
        ),
      );

      const messages: Msg[] = [];
      const adapter = new BasicDebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
      adapter.onDidSendMessage(m => messages.push(m as Msg));
      let seq = 1;

      /**
       * 条件に合うメッセージが届くまで待ち、届いたものから取り除く。
       * @param match 待つメッセージの条件。
       * @returns 合った最初のメッセージ。
       * @throws 20 秒（25 ミリ秒 × 800 回）待っても来ないとき。
       */
      const until = async (match: (m: Msg) => boolean): Promise<Msg> => {
        for (let i = 0; i < 800; i++) {
          const index = messages.findIndex(match);
          if (index >= 0) return messages.splice(index, 1)[0];
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error("no answer");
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
        const response = await until(m => m.type === "response" && m.request_seq === id);
        assert.ok(response.success, `${command}: ${response.message}`);
        return response;
      };

      /**
       * 止まった知らせを待つ。
       * @returns stopped イベント。
       */
      const stopped = () => until(m => m.type === "event" && m.event === "stopped");

      try {
        await request("initialize", {});
        adapter.handleMessage({
          seq: seq++,
          type: "request",
          command: "launch",
          arguments: { program: file, speed: 0, stopOnEntry: true },
        });
        // 空の行（3 行目）のブレークポイントは、次の 30 行（エディターの 4 行目）に移る
        const breakpoints = await request("setBreakpoints", { source: { path: file }, breakpoints: [{ line: 3 }] });
        assert.deepEqual(
          breakpoints.body.breakpoints.map((b: { verified: boolean; line: number }) => [b.verified, b.line]),
          [[true, 4]],
          JSON.stringify(breakpoints.body) + JSON.stringify(messages),
        );

        // 最初の行で止まり、1 行進む
        await request("configurationDone");
        assert.equal((await stopped()).body.reason, "entry");
        let trace = await request("stackTrace", { threadId: 1 });
        assert.equal(trace.body.stackFrames[0].name, "10 行");
        assert.equal(trace.body.stackFrames[0].line, 1);
        await request("next", { threadId: 1 });
        assert.equal((await stopped()).body.reason, "step");
        trace = await request("stackTrace", { threadId: 1 });
        assert.equal(trace.body.stackFrames[0].name, "20 行");

        // ブレークポイントまで。ループの 3 回目に止まるまで続ける
        await request("continue", { threadId: 1 });
        assert.equal((await stopped()).body.reason, "breakpoint");
        trace = await request("stackTrace", { threadId: 1 });
        assert.equal(trace.body.stackFrames[0].line, 4);
        await request("continue", { threadId: 1 });
        await stopped();
        await request("continue", { threadId: 1 });
        await stopped();

        // 変数の一覧
        const vars = await request("variables", { variablesReference: 1 });
        const byName = new Map(vars.body.variables.map((v: { name: string; value: string }) => [v.name, v.value]));
        assert.equal(byName.get("B$"), '"HI"');
        assert.equal(byName.has("Z"), false, "a letter the program does not use is not listed");
        assert.equal(byName.get("A"), "3");

        // 値の変更は、ウォッチにもすぐ出る。あとの計算のため、最後に 3 に戻す
        const set = await request("setVariable", { variablesReference: 1, name: "A", value: "10" });
        assert.equal(set.body.value, "10");
        assert.equal((await request("evaluate", { expression: "A", context: "watch" })).body.result, "10");
        assert.equal((await request("setExpression", { expression: "b$", value: "AB" })).body.value, '"AB"');
        await request("setVariable", { variablesReference: 1, name: "A", value: "3" });

        // ブレークポイントを外し、60 行の繰り返しまで走らせる
        await request("setBreakpoints", { source: { path: file }, breakpoints: [] });
        await request("continue", { threadId: 1 });
        await new Promise(r => setTimeout(r, 400));
        // 動いている間は、変数を変えられない
        const id = seq++;
        adapter.handleMessage({
          seq: id,
          type: "request",
          command: "setVariable",
          arguments: { variablesReference: 1, name: "A", value: "1" },
        });
        assert.equal((await until(m => m.type === "response" && m.request_seq === id)).success, false);

        // 一時停止して、配列の要素を見る
        await request("pause", { threadId: 1 });
        assert.equal((await stopped()).body.reason, "pause");
        trace = await request("stackTrace", { threadId: 1 });
        assert.equal(trace.body.stackFrames[0].name, "60 行");
        const element = await request("evaluate", { expression: "p(1)", context: "watch" });
        assert.equal(element.body.result, "6");

        // 終了
        await request("terminate", {});
        await until(m => m.type === "event" && m.event === "terminated");
      } finally {
        adapter.dispose();
        fs.rmSync(file, { force: true });
      }
    });
  },
);

// 本体も ROM も要らないもの
describe("BASIC debug adapter (DAP), without a machine", () => {
  it("says that it stopped even when a request to the machine fails at a stop", async () => {
    const { BasicDebugAdapter } = require("../debug/basicAdapter") as typeof import("../debug/basicAdapter.js");
    const { MachineHub } = require("../emu/hub") as typeof import("../emu/hub.js");
    const messages: Msg[] = [];
    const failing = new BasicDebugAdapter(new MachineHub() as never, extensionRoot, () => undefined);
    failing.onDidSendMessage(m => messages.push(m as Msg));

    // 要求がいつも失敗する本体の代わり
    const client = Object.assign(new EventEmitter(), {
      alive: true,
      dispose: () => undefined,
    });
    const inside = failing as unknown as { client: unknown; session: unknown; listen(client: unknown): void };
    inside.client = client;
    inside.session = { stopped: () => Promise.reject(new Error("no answer")), dispose: () => undefined };
    inside.listen(client);
    client.emit("stopped", { reason: "read" });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(
      messages.map(m => [m.event, m.body.category ?? m.body.reason]),
      [
        ["output", "stderr"],
        ["stopped", "pause"],
      ],
    );
    assert.match(messages[0].body.output, /no answer/);

    // 本体が終わったあとの失敗は、知らせない
    messages.length = 0;
    client.alive = false;
    client.emit("stopped", { reason: "read" });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(messages.length, 0);
    failing.dispose();
  });
});
