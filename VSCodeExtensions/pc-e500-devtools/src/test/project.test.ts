// 「新しいプログラム」のひな形を、エミュレータで動かして確かめる。LOAD M 用の BIN ファイルも確かめる。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { AsmHost } from "../asm/assembler";
import { EmulatorClient } from "../emu/client";
import { basicCall, loadProgram, startMachine } from "../emu/prepare";
import { Program } from "../emu/program";
import { parseTestFile, runTests } from "../emu/testfile";
import { setLanguage } from "../l10n";
import { decodeLcd, encodeLcd, HEIGHT, WIDTH } from "../lcd/lcdFile";
import { basicLines, binName, isProgramName, loadMFile, loadMOrigin } from "../project/loadM";
import { templates } from "../project/templates";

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

/** C# 版のアセンブラ e500asm。あれば、出力を比べる。 */
const assembler = path.join(repo, "Assembler", "app", "e500asm.exe");
/** 要るファイルがそろっているか。ないときは、エミュレータを動かすテストを飛ばす。 */
const available = [server, core, rom].every(f => fs.existsSync(f));

/** ディスクから読むアセンブラのホスト。読めないファイルは undefined を返す。 */
const host: AsmHost = {
  readText: f => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return undefined;
    }
  },
  readBinary: f => {
    try {
      return fs.readFileSync(f);
    } catch {
      return undefined;
    }
  },
};

/** テストのファイルを置く一時フォルダ。 */
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "e500new-"));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

/**
 * ひな形からプログラムを作り、一時フォルダに書いてアセンブルする。誤りがないことも確かめる。
 * @param id ひな形の id（"minimal"、"game" など）。
 * @param name プログラムの名前。
 * @returns プログラム。
 */
function make(id: string, name: string): Program {
  const files = templates()
    .find(t => t.id === id)!
    .files(name);
  for (const made of files) fs.writeFileSync(path.join(folder, made.name), made.content);
  const file = path.join(folder, files[0].name);
  const program = Program.build(file, fs.readFileSync(file, "utf8"), {
    host,
    includeDirectories: [path.join(extensionRoot, "inc")],
  });
  assert.deepEqual(program.errors, []);
  return program;
}

// 本体なしで分かること（アセンブル、ファイルの名前、BIN のヘッダー）
describe("new programs and BIN files", () => {
  it("assembles every template, in both languages", () => {
    for (const language of ["en", "ja"]) {
      setLanguage(language);
      // BASIC のひな形は、アセンブルしない
      for (const template of templates().filter(t => !t.id.startsWith("basic"))) {
        const program = make(template.id, template.id);
        assert.equal(program.result.issues.length, 0, `${template.id} ${JSON.stringify(program.result.issues)}`);
        assert.ok(program.end <= 0xbfc00);
      }
    }
  });

  it("names the BIN so that the drive takes it", () => {
    // 8 文字までの英数字にする。使えない名前は PROGRAM
    assert.equal(binName("c:/a/game.asm"), "GAME.BIN");
    assert.equal(binName("c:/a/my-long program.asm"), "MYLONGPR.BIN");
    assert.equal(binName("c:/a/ゲーム.asm"), "PROGRAM.BIN");
    assert.equal(binName("c:/a/con.asm"), "PROGRAM.BIN");
    assert.deepEqual(["game", "A_1", "nine_char", "1st", "a-b", "", "nul"].map(isProgramName), [
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("writes the header of LOAD M, and reads it", () => {
    const file = loadMFile(0xbec00, new Uint8Array(46));
    assert.deepEqual(
      [...file.slice(0, 16)],
      [0xff, 0, 6, 1, 0x10, 0x2e, 0, 0, 0, 0xec, 0x0b, 0xff, 0xff, 0xff, 0, 0x0f],
    );
    assert.equal(file.length, 62);
    assert.equal(loadMOrigin(file), 0xbec00);
    assert.equal(loadMOrigin(new Uint8Array(40)), undefined);

    // 終わりが FFFFFh を超えるもの
    assert.throws(() => loadMFile(0xfff00, new Uint8Array(0x101)), RangeError);
  });

  it(
    "writes the same file as e500asm -f ce140f",
    { skip: fs.existsSync(assembler) && process.platform === "win32" ? false : "no e500asm here" },
    () => {
      const program = make("screen", "conv");
      const out = path.join(folder, "conv.out");
      execFileSync(
        assembler,
        [path.join(folder, "conv.asm"), "-I", path.join(extensionRoot, "inc"), "-f", "ce140f", "-o", out],
        { stdio: "ignore" },
      );
      assert.deepEqual(Buffer.from(loadMFile(program.origin, program.binary)), fs.readFileSync(out));
    },
  );
  it(
    "makes the same bytes as e500asm",
    { skip: fs.existsSync(assembler) && process.platform === "win32" ? false : "no e500asm here" },
    () => {
      for (const template of templates().filter(t => !t.id.startsWith("basic"))) {
        const program = make(template.id, "same");
        const out = path.join(folder, "same.out");
        execFileSync(assembler, [path.join(folder, "same.asm"), "-I", path.join(extensionRoot, "inc"), "-o", out], {
          stdio: "ignore",
        });
        assert.deepEqual(Buffer.from(program.binary), fs.readFileSync(out), template.id);
      }
    },
  );

  it("says what to type", () => {
    assert.deepEqual(basicLines(make("text", "hi"), "HI.BIN"), {
      reserve: "POKE &HBFE03,&H1A,&HFD,&H0B,&H00,&H10,&H00:CALL &HFFFD8",
      load: 'LOAD M "X:HI.BIN"',
      call: "CALL &HBEC00",
    });
    // routine は、先頭にデータがあるので、呼ぶアドレスが BEC00h ではない
    assert.equal(basicLines(make("routine", "r"), "R.BIN").call, "CALL &HBEC04");
  });

  it("makes an .lcd file that reads back", () => {
    const dots = Uint8Array.from({ length: WIDTH * HEIGHT }, (_, i) => ((i * 7 + (i >> 3)) % 3 === 0 ? 1 : 0));
    assert.deepEqual([...decodeLcd(encodeLcd(dots))!.dots], [...dots]);
  });
});

// ひな形のプログラムを、本物の ROM で動かす
describe(
  "new programs in the emulator",
  { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" },
  () => {
    /** テストで共用する本体と、起動した直後の状態。 */
    let client: EmulatorClient, base: string;
    before(async () => {
      client = await startMachine({ server, core, rom, ram: /E650|U6000/i.test(rom) ? 64 : 32 });
      base = await client.saveState();
    });

    after(() => client?.dispose());

    /**
     * しばらく動かして、画面の文字を読む。
     * @param seconds 動かす長さ（本体の時間の秒）。
     * @returns 画面の文字。
     */
    const settle = async (seconds = 1): Promise<string> => {
      await client.run(768000 * seconds);
      return (await client.screen()).text ?? "";
    };

    /**
     * 起動した直後に戻し、プログラムを入れて、BASIC の CALL で動かす。
     * @param program プログラム。
     */
    const call = async (program: Program): Promise<void> => {
      await client.loadState(base);
      await loadProgram(client, program);
      await client.type(`CLS:${basicCall(program.entry())}\n`);
      await client.run(768000 * 4, { untilTyped: true, settle: 768000 });
    };

    it("minimal: comes back to the prompt", async () => {
      await call(make("minimal", "min"));
      const text = await settle();
      assert.match(text, />/);
      assert.doesNotMatch(text, /ERROR/i);
    });

    it("text: shows its line", async () => {
      await call(make("text", "txt"));
      assert.match(await settle(), /HELLO!/);
    });

    it("routine: passes its tests", async () => {
      await client.loadState(base);
      const program = make("routine", "rout");
      const spec = parseTestFile(fs.readFileSync(path.join(folder, "rout.e500test.json"), "utf8"));
      for (const result of await runTests(client, program, spec)) {
        assert.ok(result.passed, `${result.name}: ${result.messages.join(" ")}`);
      }
    });

    it("BIN: the lines it gives reserve, load and run it", async () => {
      await client.loadState(base);
      const program = make("text", "bin");
      const file = binName(program.file);
      const disk = path.join(folder, "x");
      fs.mkdirSync(disk, { recursive: true });
      fs.writeFileSync(path.join(disk, file), loadMFile(program.origin, program.binary));
      const lines = basicLines(program, file);

      /**
       * 1 行を打って ENTER を押し、しばらく待つ。
       * @param line 打つ行。
       * @param seconds 待つ長さ（本体の時間の秒）。
       * @returns 画面の文字。
       */
      const enter = async (line: string, seconds: number): Promise<string> => {
        const typed = await client.type(line + "\n");
        assert.equal(typed.skipped, "");
        await client.run(768000 * seconds, { untilTyped: true, settle: 768000 * 2 });
        return settle(2);
      };

      // POKE の行は、サーバーの reserve と同じ確保をする。終わるとメインメニューになる
      await client.reserve(program.areaSize(32)!);
      const reserved = await client.area();
      await client.loadState(base);
      await enter(lines.reserve!, 8);
      assert.deepEqual(await client.area(), reserved);
      assert.equal(reserved?.start, program.origin);

      // BASIC に戻り、フォルダを X: として読み込んで動かす
      await client.tap("BASIC");
      await settle(2);
      assert.ok((await client.mode()).run);
      await client.diskMount(disk);
      try {
        await enter(lines.load, 10);
        // 読み込みが終わるまで
        for (let i = 0; i < 20 && (await client.mode()).busy; i++) await settle(1);
        assert.deepEqual(await client.read(program.origin, program.binary.length), Buffer.from(program.binary));
        assert.match(await enter("CLS:" + lines.call, 4), /HELLO!/);
      } finally {
        await client.diskMount(undefined);
      }
    });

    it("tests compare the LCD with a picture, and press keys", async () => {
      const program = make("screen", "pic");
      // ひな形の画像に、プログラムが描く 8×8 の四角を足したものが、はじめの画面
      const dots = decodeLcd(fs.readFileSync(path.join(folder, "pic.lcd")))!.dots;
      fs.writeFileSync(path.join(folder, "blank.lcd"), encodeLcd(dots));
      for (let y = 12; y < 20; y++) {
        for (let x = 116; x < 124; x++) dots[y * WIDTH + x] = 1;
      }
      fs.writeFileSync(path.join(folder, "start.lcd"), encodeLcd(dots));
      const basic = `CLS:${basicCall(program.entry())}`;
      const maxCycles = 768000 * 3;

      await client.loadState(base);
      const results = await runTests(
        client,
        program,
        {
          program: "pic.asm",
          tests: [
            { name: "same", basic, maxCycles, expect: { picture: "start.lcd" } },
            { name: "other", basic, maxCycles, expect: { picture: "blank.lcd" } },
            { name: "missing", basic, maxCycles, expect: { picture: "none.lcd" } },
            { name: "leaves", basic, maxCycles, keys: ["LEFT", "ON/BRK"], expect: { screen: ">" } },
          ],
        },
        { folder },
      );
      assert.deepEqual(
        results.map(r => r.passed),
        [true, false, false, true],
        JSON.stringify(results),
      );

      // 違うドットの数（8×8）を言う
      assert.match(results[1].messages[0], /64/);
    });

    it("game: the face moves, takes a star, and goes back to BASIC", async () => {
      const program = make("game", "g");
      await call(program);

      /**
       * ラベルの名前で、内部 RAM を読む。
       * @param name ラベル（大文字小文字は問わない）。
       * @param n バイト数。
       * @returns バイトの並び。
       */
      const imem = async (name: string, n = 1): Promise<number[]> => [
        ...(await client.internalMemory()).subarray(
          Number(program.symbols.get(name.toUpperCase())),
          Number(program.symbols.get(name.toUpperCase())) + n,
        ),
      ];

      /**
       * キーを押したままにして動かし、離して少し待つ。
       * @param key キーの名前。
       * @param seconds 押す長さ（本体の時間の秒）。
       */
      const hold = async (key: string, seconds: number): Promise<void> => {
        await client.key(key, true);
        await settle(seconds);
        await client.key(key, false);
        await settle(0.3);
      };

      /**
       * 顔の位置。
       * @returns [x, y]（左上のドット）。
       */
      const where = async (): Promise<number[]> => imem("face_x", 2);

      // まん中から始まり、4 つの端で止まる
      assert.deepEqual(await where(), [116, 12]);
      await hold("RIGHT", 10);
      assert.deepEqual(await where(), [232, 12]);
      await hold("DOWN", 2);
      assert.deepEqual(await where(), [232, 24]);
      await hold("LEFT", 12);
      assert.deepEqual(await where(), [0, 24]);
      await hold("UP", 2);
      assert.deepEqual(await where(), [0, 0]);

      // 星の方へ動かす。取ると点が 1 増える（40 回は、取れないときの歯止め）
      const before = (await imem("score", 2))[0];
      for (let turn = 0; turn < 40 && (await imem("score", 2))[0] === before; turn++) {
        const [x, y] = await where();
        const [starX, starY] = await imem("star_x", 2);
        await hold(Math.abs(starX - x) > 6 ? (starX > x ? "RIGHT" : "LEFT") : starY > y ? "DOWN" : "UP", 0.3);
      }
      assert.equal((await imem("score", 2))[0], before + 1);

      // 1 秒に何回進むか（count は 1 回ごとに増える 1 バイト）
      const from = (await imem("count"))[0];
      await settle(3);
      const turns = (((await imem("count"))[0] - from) & 255) / 3;
      assert.ok(turns > 13 && turns < 22, `${turns} turns a second`);
      if (process.env.E500_TIMES) console.log(`game ${turns.toFixed(1)} turns a second`);

      // ON/BRK で終わり、そのあと BASIC がふつうに使えること
      await client.key("ON/BRK", true);
      await settle();
      await client.key("ON/BRK", false);
      await settle(2);
      assert.ok(!(await client.mode()).busy);
      await client.type("PRINT 6*7\n");
      await client.run(768000 * 3, { untilTyped: true, settle: 768000 / 2 });
      const text = await settle();
      assert.match(text, /42/);
      assert.doesNotMatch(text, /BREAK|ERROR/i);
    });

    it("screen: draws the picture and the square, moves it, and goes back to BASIC", async () => {
      const program = make("screen", "scr");
      await call(program);

      /**
       * ひな形の画像の上に、四角を描いた画面。
       * @param x 四角の左の端。
       * @param y 四角の上の端。
       * @returns 240×32 個のドットを 16 進にしたもの。
       */
      const expected = (x: number, y: number): string => {
        const dots = decodeLcd(fs.readFileSync(path.join(folder, "scr.lcd")))!.dots;
        for (let row = 0; row < 8; row++) {
          for (let column = 0; column < 8; column++) dots[(y + row) * WIDTH + x + column] = 1;
        }
        return Buffer.from(dots).toString("hex");
      };

      /**
       * 今の画面。
       * @returns expected と同じ形の文字列。
       */
      const shown = async (): Promise<string> => {
        const pixels = Buffer.from((await client.screen()).pixels, "base64");
        // サーバーの返す画面は、1 ドット 1 ビット。1 ドット 1 バイトの形も読める
        return Buffer.from(
          Uint8Array.from({ length: WIDTH * HEIGHT }, (_, i) =>
            pixels.length === WIDTH * HEIGHT ? (pixels[i] ? 1 : 0) : (pixels[i >> 3] >> (7 - (i & 7))) & 1,
          ),
        ).toString("hex");
      };

      /**
       * 四角の位置。
       * @returns [x, y]（左上のドット）。
       */
      const position = async (): Promise<[number, number]> => [
        (await client.read(program.resolve("sq_x"), 1))[0],
        (await client.read(program.resolve("sq_y"), 1))[0],
      ];

      /**
       * キーを押したままにして動かし、離して待つ。
       * @param key キーの名前。
       * @param seconds 押す長さ（本体の時間の秒）。
       * @returns そのあとの四角の位置。
       */
      const hold = async (key: string, seconds: number): Promise<[number, number]> => {
        await client.key(key, true);
        await settle(seconds);
        await client.key(key, false);
        await settle();
        return position();
      };

      assert.deepEqual(await position(), [116, 12]);
      assert.equal(await shown(), expected(116, 12));

      // 4 つの端まで。そこから先へは行かない。SPACE でまん中に戻る
      assert.equal((await hold("RIGHT", 12))[0], 232);
      assert.equal(await shown(), expected(232, 12));
      assert.equal((await hold("LEFT", 20))[0], 0);
      assert.equal((await hold("DOWN", 4))[1], 24);
      assert.equal(await shown(), expected(0, 24));
      assert.equal((await hold("UP", 6))[1], 0);
      assert.deepEqual(await hold("SPACE", 1), [116, 12]);
      assert.equal(await shown(), expected(116, 12));

      // ON/BRK で終わり、そのあと BASIC がふつうに使えること
      await client.key("ON/BRK", true);
      await settle();
      await client.key("ON/BRK", false);
      await settle(2);
      assert.ok(!(await client.mode()).busy);
      await client.type("PRINT 6*7\n");
      await client.run(768000 * 3, { untilTyped: true, settle: 768000 / 2 });
      const text = await settle();
      assert.match(text, /42/);
      assert.doesNotMatch(text, /BREAK|ERROR/i);
    });
  },
);
