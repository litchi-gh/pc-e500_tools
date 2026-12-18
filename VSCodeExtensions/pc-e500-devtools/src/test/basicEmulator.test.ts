// BASIC のデバッグを、本物の ROM で確かめる（サーバー、コア、ROM がなければ飛ばす。emulator.test.ts を参照）。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { findVariable } from "../emu/basic";
import { BasicSession } from "../emu/basicSession";
import { EmulatorClient, Stopped } from "../emu/client";
import { Inspector } from "../emu/inspector";
import { startMachine } from "../emu/prepare";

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

/** ROM のフォルダ。環境変数 E500_ROMS で変えられる。 */
const romFolder = process.env.E500_ROMS ?? path.join(workspace, "Emulator", "app", "rom");

/** 機種を選ばないテストで使う ROM。環境変数 E500_ROM を決めると、このファイルのテストはすべてその ROM で動く。 */
const oneRom = process.env.E500_ROM ?? path.join(romFolder, "PC-E500(7.2).ROM");
/** 要るファイルがそろっているか。ないときは、エミュレータを動かすテストを飛ばす。 */
const available = [server, core, romFolder].every(f => fs.existsSync(f));

/** 1 行ずつの実行で通す、ループ、サブルーチン、1 行の中の繰り返しを含むプログラム。 */
const PROGRAM = [
  '10 A=0:B$="HI"',
  "20 FOR I=1 TO 3",
  "30 A=A+I",
  "40 NEXT I",
  "50 GOSUB 100",
  "60 C=0",
  "65 C=C+1:IF C<3 THEN 65",
  "70 DIM P(2):P(1)=A:END",
  "100 A=A*2:IF A>0 THEN 110",
  "105 A=999",
  "110 RETURN",
].join("\r\n");

/**
 * 次に止まるのを待つ。動かす前に呼ぶこと（動かしたあとでは、知らせを取りこぼす）。
 * @param client エミュレータ。
 * @returns 止まった理由と場所。
 * @throws 20 秒待っても止まらないとき。
 */
function nextStop(client: EmulatorClient): Promise<Stopped> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no stop")), 20000);
    client.once("stopped", (s: Stopped) => {
      clearTimeout(timer);
      resolve(s);
    });
  });
}

// 一時停止、読み込み、INPUT の待ち
describe(
  "pausing a BASIC program",
  { skip: available && fs.existsSync(oneRom) ? false : "server, core or ROM not found" },
  () => {
    /**
     * プログラムを読み込み、最初の行で止めておく。
     * @param program BASIC のソース。
     * @returns エミュレータと、BASIC のデバッグの相手。使い終わったら両方を dispose する。
     */
    const start = async (program: string): Promise<{ client: EmulatorClient; session: BasicSession }> => {
      const client = await startMachine({ server, core, rom: oneRom, ram: 32 });
      const session = await BasicSession.load(client, "pause.bas", program);
      await session.runToFirstLine();
      await session.setBreakpoints([]);
      return { client, session };
    };

    it("waits out a long line and stops at the next one; asked twice, stops at once", async () => {
      const { client, session } = await start("10 A=1\r\n20 WAIT 128:PRINT 1\r\n30 A=2\r\n40 GOTO 20");
      try {
        // 1 回目の一時停止は、WAIT の行が終わるのを待って次の行で止まる
        await session.continue(1);
        await new Promise(resolve => setTimeout(resolve, 300));
        let stop = nextStop(client);
        const asked = Date.now();
        await session.pause();
        assert.equal((await session.stopped(await stop))?.number, 30);
        assert.ok(Date.now() - asked > 700, `half a second does not cut the line short (${Date.now() - asked} ms)`);

        // 続けて 2 回頼むと、行の途中でもすぐ止まる
        await session.continue(1);
        await new Promise(resolve => setTimeout(resolve, 300));
        stop = nextStop(client);
        await session.pause();
        await session.pause();
        assert.equal(await session.stopped(await stop), undefined, "in the middle of line 20");
      } finally {
        session.dispose();
        client.dispose();
      }
    });

    it("loads a long program to its end, and says which line LOAD does not take", async () => {
      const client = await startMachine({ server, core, rom: oneRom, ram: 32 });
      try {
        const long = Array.from({ length: 200 }, (_, i) => `${(i + 1) * 10} A=A+1:B$="${"Z".repeat(50)}"`).join("\n");
        const session = await BasicSession.load(client, "long.bas", long);
        assert.equal(session.lines.length, 200);
        session.dispose();

        // 長すぎる 20 行と、番号だけの 15 行は、LOAD が受け取らない
        await assert.rejects(
          BasicSession.load(client, "cut.bas", `10 PRINT "A"\n20 ${"A=A+1:".repeat(36)}A=1\n30 PRINT "END"`),
          /20 行/,
        );
        await assert.rejects(BasicSession.load(client, "bare.bas", '10 PRINT "A"\n15\n30 PRINT "END"'), /15 行/);
      } finally {
        client.dispose();
      }
    });

    it("keeps what is written to X:", async () => {
      const client = await startMachine({ server, core, rom: oneRom, ram: 32 });
      const notes: string[] = [];
      try {
        const session = await BasicSession.load(
          client,
          "wr.bas",
          '10 OPEN "X:OUT.TXT" FOR OUTPUT AS #1\n20 PRINT #1,"HELLO"\n30 CLOSE\n',
          t => notes.push(t),
        );
        await client.tap("C-CE");
        await client.type("RUN\n");
        await client.run(768000 * 20, { untilTyped: true, settle: 768000 * 3 });
        session.dispose();
      } finally {
        client.dispose();
      }

      // 書いたファイルの場所は、知らせの最後に出る
      const folder = /: ((?:[A-Z]:|[/]).*pce500-basic-.*)$/.exec(notes.at(-1) ?? "")?.[1];
      assert.ok(folder, notes.join("\n"));
      assert.deepEqual(fs.readdirSync(folder), ["OUT.TXT"]);
      assert.match(fs.readFileSync(path.join(folder, "OUT.TXT"), "utf8"), /HELLO/);
      fs.rmSync(folder, { recursive: true });
    });

    it("waits for INPUT to be answered", async () => {
      const { client, session } = await start("10 INPUT A\r\n20 B=A*2\r\n30 END");
      try {
        await session.continue(0);
        await new Promise(resolve => setTimeout(resolve, 300));
        const stop = nextStop(client);
        await session.pause();
        await new Promise(resolve => setTimeout(resolve, 1000));
        assert.ok(client.running, "still waiting at the INPUT");
        await client.type("21\n");
        assert.equal((await session.stopped(await stop))?.number, 20);
      } finally {
        session.dispose();
        client.dispose();
      }
    });
  },
);

// 変数の変更が、動いているプログラムに効くこと
describe(
  "changing BASIC variables",
  { skip: available && fs.existsSync(oneRom) ? false : "server, core or ROM not found" },
  () => {
    it("is what the running program sees: a loop's counter, doubles, arrays, strings", async () => {
      const client = await startMachine({ server, core, rom: oneRom, ram: 32 });
      try {
        const session = await BasicSession.load(
          client,
          "edit.bas",
          [
            '10 DIM P(1,1),Q#(1),R$(1):D#=0:N=0:B$="HI":C$=B$:R$(1)="AB"',
            "20 FOR I=1 TO 100",
            "30 N=N+1",
            "40 NEXT I",
            "50 X=P(1,0)+2:Y#=D#*2+Q#(1):Z$=B$+C$+R$(1)",
            "60 END",
          ].join("\r\n"),
        );

        await session.runToFirstLine();

        /**
         * 行まで動かす。
         * @param line 止める行番号。
         */
        const runTo = async (line: number): Promise<void> => {
          await session.setBreakpoints([line]);
          const stop = nextStop(client);
          await session.continue(0);
          assert.equal((await session.stopped(await stop))?.number, line);
        };

        // ループの変数を変えると、残りの回数が変わる
        await runTo(30);
        await session.setVariable("I", "99");
        await runTo(50);

        /**
         * 変数の今の値を返す。
         * @param name 変数の名前。
         * @returns 値の文字列。ない変数なら undefined。
         */
        const value = async (name: string): Promise<string | undefined> =>
          findVariable(await session.variables(), name)?.value;
        assert.equal(await value("N"), "2", "99 and 100 are left of the loop");

        // 配列、倍精度、文字列、文字列の配列
        await session.setVariable("P(1,0)", "40");
        await session.setVariable("D#", "1.25");
        await session.setVariable("Q#(1)", "0.12345678901234567891");
        await session.setVariable("B$", "YO");
        await session.setVariable("R$(1)", '"cd"');
        await runTo(60);
        assert.equal(await value("X"), "42");
        assert.equal(await value("Y#"), "2.6234567890123456789");
        assert.equal(await value("Z$"), '"YOHIcd"');
        session.dispose();
      } finally {
        client.dispose();
      }
    });
  },
);

// ROM ごとに、ひととおりのデバッグ（E500_ROM を決めたときは、その 1 つだけ）
for (const file of process.env.E500_ROM
  ? [oneRom]
  : ["PC-E500(7.2).ROM", "PC-E650(8.5).ROM"].map(f => path.join(romFolder, f))) {
  const rom = path.basename(file);
  describe(
    `BASIC debugging on ${rom}`,
    { skip: available && fs.existsSync(file) ? false : "server, core or ROM not found" },
    () => {
      it("steps line by line, stops at breakpoints and reads the variables", async () => {
        const client = await startMachine({ server, core, rom: file, ram: 64 });
        try {
          const session = await BasicSession.load(client, "test.bas", PROGRAM);
          assert.deepEqual(
            session.lines.map(l => l.number),
            [10, 20, 30, 40, 50, 60, 65, 70, 100, 105, 110],
          );
          const first = await session.runToFirstLine();
          assert.equal(first.number, 10);
          assert.ok(session.dispatchAddress! >= 0xc0000, "the line start is in the ROM");

          // 1 行ずつ。70 行に着くまで進める（20 回は、着かないときの歯止め）
          const order: number[] = [10];
          for (let i = 0; i < 20 && order.at(-1) !== 70; i++) {
            const stop = nextStop(client);
            await session.step(0);
            order.push((await session.stopped(await stop))!.number);
          }
          assert.deepEqual(order, [10, 20, 30, 40, 30, 40, 30, 40, 50, 100, 110, 60, 65, 65, 65, 70]);

          // もう一度はじめから。今度はブレークポイントまで動かし、そこで変数を見る
          await client.run(768000, { untilTyped: false });
          await session.runToFirstLine();
          await session.setBreakpoints([110, 105]);
          let stop = nextStop(client);
          await session.continue(0);
          assert.equal((await session.stopped(await stop))?.number, 110);
          let vars = new Map((await session.variables()).map(v => [v.name, v]));
          assert.equal(vars.get("A")?.value, "12");
          assert.equal(vars.get("I")?.value, "4");
          assert.equal(vars.get("B$")?.value, '"HI"');

          // 変数を今の場所で書き換える。あとのプログラムは、新しい値で動く
          assert.equal(await session.setVariable("b$", '"OK"'), '"OK"');
          await assert.rejects(session.setVariable("B$", "LONG"), /同じ長さだけ/);
          await assert.rejects(session.setVariable("Z9", "1"), /まだありません/);
          assert.equal(await session.setVariable("A", "-1.5E3"), "-1500");
          vars = new Map((await session.variables()).map(v => [v.name, v]));
          assert.equal(vars.get("B$")?.value, '"OK"');
          assert.equal(vars.get("I")?.value, "4", "the others are as they were");
          assert.equal(await session.setVariable("A", "12"), "12");

          // 最後まで動かす。終わったあとの一時停止は、始まる行がないので、CPU をその場で止める
          await session.setBreakpoints([]);
          await session.continue(0);
          await new Promise(resolve => setTimeout(resolve, 500));
          stop = nextStop(client);
          await session.pause();
          const paused = await stop;
          assert.equal(paused.reason, "pause");
          assert.equal(await session.stopped(paused), undefined);
          vars = new Map((await session.variables()).map(v => [v.name, v]));
          assert.deepEqual(
            vars.get("P()")?.elements?.map(e => e.value),
            ["0", "12", "0"],
          );

          // パネルの一覧とウォッチ（デバッガーなし）
          const inspector = new Inspector(client);
          const groups = await inspector.groups();
          assert.deepEqual(
            groups.map(g => g.title),
            ["BASIC の変数", "レジスタ"],
          );
          assert.deepEqual(
            groups[0].rows.map(r => r.name),
            ["A", "B$", "C", "I", "P()"],
          );
          assert.ok(groups[0].rows.some(r => r.name === "P()" && r.children?.[1].value === "12"));
          assert.equal(await inspector.evaluate("b$"), '"OK"');
          assert.equal(await inspector.evaluate("P(1)"), "12");
          assert.equal(await inspector.evaluate("A"), "12");
          assert.match(await inspector.evaluate("[&HB0000]"), /@B0000$/);
          await assert.rejects(inspector.evaluate("Q$"), /まだありません/);
          session.dispose();
        } finally {
          client.dispose();
        }
      });
    },
  );
}
