// iocs.inc と、そのほかの付属の .inc を確かめる。一緒にアセンブルできることと、書いてあるとおりにエミュレータで動くこと。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { AsmHost } from "../asm/assembler";
import {
  COMMANDS,
  commandNamed,
  commandsAt,
  commandsOf,
  deviceBefore,
  DEVICES,
  FILE_COMMANDS,
  iocsInclude,
  literal,
  wantsCommand,
} from "../asm/iocs";
import { EmulatorClient } from "../emu/client";
import { loadProgram, startMachine } from "../emu/prepare";
import { Program } from "../emu/program";
import { encodeLcd, HEIGHT, WIDTH } from "../lcd/lcdFile";

/** 拡張機能のフォルダ（out/test から 2 つ上）。 */
const extensionRoot = path.resolve(__dirname, "..", "..");
/** リポジトリ pc-e500_tools のフォルダ。 */
const repo = path.resolve(extensionRoot, "..", "..");
/** リポジトリの親のフォルダ。エミュレータは別のリポジトリで、ここに並んでいる。 */
const workspace = path.dirname(repo);

/** 付属の .inc のフォルダ。 */
const inc = path.join(extensionRoot, "inc");
/** デバッグサーバー e500dbg（Windows は exe、ほかは dotnet で動かす dll）。 */
const server = path.join(extensionRoot, "out", "server", process.platform === "win32" ? "e500dbg.exe" : "e500dbg.dll");
/** エミュレータのコア。環境変数 E500_CORE で変えられる。 */
const core = process.env.E500_CORE ?? path.join(workspace, "Emulator", "bin", "e500core.dll");
/** 本体の ROM。環境変数 E500_ROM で変えられる。 */
const rom = process.env.E500_ROM ?? path.join(workspace, "Emulator", "app", "rom", "PC-E500(7.2).ROM");
/** 要るファイルがそろっているか。ないときは、エミュレータを動かすテストを飛ばす。 */
const available = [server, core, rom].every(f => fs.existsSync(f));

/** テストのファイルを置く一時フォルダ。 */
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "e500inc-"));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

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

/**
 * ソースをアセンブルする。誤りがないことも確かめる。
 * @param source アセンブラのソース（付属の .inc を INCLUDE できる）。
 * @returns プログラム。
 */
const build = (source: string): Program => {
  const file = path.join(folder, "t.asm");
  const program = Program.build(file, source, { host, includeDirectories: [inc] });
  assert.deepEqual(program.errors, []);
  return program;
};

/** 付属の .inc の、すべてのファイル。 */
const ALL = fs.readdirSync(inc).filter(f => f.endsWith(".inc"));

/** 名前だけを定義する .inc の読み込み（コードは出ない）。 */
const CONSTANTS = '        INCLUDE "hardware.inc"\n        INCLUDE "iocs.inc"\n        INCLUDE "keycode.inc"\n';

/** サブルーチンの入った .inc の読み込み。gray.inc は大きいので入れない。 */
const CODE = ["game", "screen", "sprite", "pad", "text", "random"].map(n => `        INCLUDE "${n}.inc"\n`).join("");

// アセンブルと、補完に使う IOCS の表
describe("include files", () => {
  it("has iocs.inc as the table says", () => {
    assert.equal(fs.readFileSync(path.join(inc, "iocs.inc"), "utf8").replace(/\r\n/g, "\n"), iocsInclude());
  });
  it("assembles all of them together, with no name twice", () => {
    // gray.inc（画面 3 枚で 3.8 KB）は大きいので、一緒にするのはここだけ。
    const all = build(`        ORG $BC000\n${CONSTANTS}start:  RETF\n${CODE}        INCLUDE "gray.inc"\n        END\n`);
    assert.deepEqual(all.result.issues, []);
    assert.equal(ALL.length, 11);

    // 自分の画面を持つプログラムが、screen_part.inc だけを使うとき
    const own = build(`        ORG $BE000
${CONSTANTS}start:  RETF
        INCLUDE "screen_part.inc"
screen: DS 960
        END
`);
    assert.deepEqual(own.result.issues, []);
    assert.ok(own.binary.length < 960 + 400, `${own.binary.length}`);

    // 名前だけの .inc は、場所を取らない（1 バイトは RETF）
    assert.equal(build(`        ORG $BE000\n${CONSTANTS}start:  RETF\n        END\n`).binary.length, 1);
  });

  it("knows the calls", () => {
    const names = [...COMMANDS, ...FILE_COMMANDS].map(c => c.constant);
    assert.equal(new Set(names).size, names.length);
    // 番号は、デバイスごとに重ならない。デバイスが負のものは、どのデバイスにも使える
    for (const device of DEVICES) {
      const numbers = COMMANDS.filter(c => c.device === device.number || c.device < 0).map(c => c.number);
      assert.equal(new Set(numbers).size, numbers.length, device.constant);
    }
    for (const command of COMMANDS) {
      assert.equal(command.inJa === undefined, command.inEn === undefined);
      assert.equal(command.outJa === undefined, command.outEn === undefined);
    }

    assert.equal(commandNamed("scrn_puts")?.number, 0x42);
    assert.ok(
      commandsOf(1).some(c => c.constant === "KYBD_READ") &&
        !commandsOf(1).some(c => c.constant === "SCRN_PUTS") &&
        commandsOf(1).some(c => c.constant === "IO_INIT"),
    );
  });

  it("has snippets that assemble", () => {
    const snippets = JSON.parse(fs.readFileSync(path.join(extensionRoot, "snippets", "asm.json"), "utf8")) as Record<
      string,
      { prefix: string; body: string[] }
    >;
    for (const { prefix, body } of Object.values(snippets)) {
      // game-loop は、それだけで 1 つのプログラムになっている
      const whole = prefix === "game-loop";
      // エディターの差し込みの印を、既定の値に置き換える: 選択肢は最初のもの、${n:値} は値、$n は空（iocs の $n は命令の名前）
      const text = body
        .join("\n")
        .replace(/\$\{\d+\|([^,|]*)[^}]*\}/g, "$1")
        .replace(/\$\{\d+:([^}]*)\}/g, "$1")
        .replace(/(\\)?\$(\d)/g, (m, escaped: string) => (escaped ? m : prefix === "iocs" ? "SCRN_CLEAR" : ""))
        .replace(/\\\$/g, "$");

      // 字下げのない命令の行は、ラベルと読まれないように字下げする
      const lines = text
        .replace(/SCRN_CLEAR$/, "")
        .split("\n")
        .map(l => (/^\w+:|^\s/.test(l) ? l : "        " + l))
        .join("\n");
      build(
        `        ORG $BD000\n${whole ? "" : CONSTANTS}${lines}\n${whole ? "" : "message: DB 1\nlength: DB 1\nplayer: DB 1\n" + CODE}        END\n`,
      );
    }
  });

  it("tells the device from the lines before", () => {
    const lines = ["        MV    (CL),DEV_KYBD", "        MV    (CH),0", "        MV    IL,$41"];
    assert.equal(deviceBefore(lines, 2), 1);
    assert.deepEqual(
      commandsAt(lines, 2, 0x41).map(c => c.constant),
      ["KYBD_MATRIX"],
    );

    // デバイスの番号の、いろいろな書き方
    assert.equal(deviceBefore(["start:  MV ($D6),0", "  MV IL,1"], 1), 0);
    assert.equal(deviceBefore(["  MVW (CX),$0003 ; printer", "  MV IL,1"], 1), 3);

    // RETF の前の設定は使わない。IOCS を呼ぶ前の設定は使う
    assert.equal(deviceBefore(["  MV (CL),1", "  RETF", "next: MV IL,1"], 2), undefined);
    assert.equal(deviceBefore(["  MV (CL),1", "  CALLF IOCS", "  MV IL,1"], 2), 1);
    assert.equal(deviceBefore(["  MV IL,1"], 0), undefined);
    assert.deepEqual(
      commandsAt(["  MV IL,1", "  CALLF FCS"], 0, 1).map(c => c.constant),
      ["FCS_OPEN"],
    );

    // デバイスが分からないときは、その番号を持つものをすべて挙げる
    assert.ok(commandsAt(["  MV IL,$41", "  CALLF IOCS"], 0, 0x41).length > 3);
    assert.deepEqual(["$42", "42h", "0x42", "66", "&H42", "x"].map(literal), [0x42, 0x42, 0x42, 66, 0x42, undefined]);
    assert.deepEqual(
      ["  MV IL,", "a: mv il, SC", "  MV IL,$4", "  MV A,", "  MV IL,1 ", "  MVW IL,"].map(wantsCommand),
      [true, true, true, false, false, false],
    );
  });
});

// .inc の定数とサブルーチンが、本物の ROM で書いてあるとおりに動くこと
describe(
  "include files in the emulator",
  { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" },
  () => {
    /** テストで共用する本体と、起動した直後の状態。 */
    let client: EmulatorClient, base: string;
    before(async () => {
      client = await startMachine({ server, core, rom, ram: /E650|U6000/i.test(rom) ? 64 : 32 });
      base = await client.saveState();
    });

    after(() => client?.dispose());

    /** 今、本体に入れてあるプログラム。 */
    let program: Program;

    /**
     * 本体を起動した直後に戻し、プログラムを入れる。
     * @param source ソース。前に定数、後ろにサブルーチンの .inc を付けて、BE000h に置く。
     */
    const use = async (source: string): Promise<void> => {
      await client.loadState(base);
      program = build(`        ORG $BE000\n${CONSTANTS}${source}\n${CODE}        END\n`);
      await loadProgram(client, program);
    };

    /**
     * ラベルから動かし、RETF で戻るまで待つ。
     * @param label 呼ぶラベル。
     * @param seconds 待つ長さ（本体の時間の秒）。
     * @param registers 呼ぶ前に入れるレジスタ。
     * @returns 戻ったときの A と F、かかったサイクル数。
     */
    const call = async (
      label: string,
      seconds = 3,
      registers: Record<string, number> = {},
    ): Promise<{ A: number; F: number; cycles: number }> => {
      await client.call(program.entry(label), true, registers);
      const stop = await client.run(768000 * seconds);
      assert.equal(stop.reason, "return", `${label} at ${stop.pc.toString(16)}`);
      return { A: stop.registers!.A, F: stop.registers!.F, cycles: stop.cycles };
    };

    /**
     * 今の画面のドット。
     * @returns 左上から横に並べた 240×32 個。1 が点いている。
     */
    const shown = async (): Promise<Uint8Array> => {
      const packed = Buffer.from((await client.screen()).pixels, "base64");
      return Uint8Array.from({ length: WIDTH * HEIGHT }, (_, i) => (packed[i >> 3] >> (7 - (i & 7))) & 1);
    };

    /**
     * 点いているドットの位置。
     * @param dots 画面のドット。
     * @returns `x,y` の並び（上の行から、左から）。
     */
    const lit = (dots: Uint8Array): string[] =>
      [...dots.keys()].filter(i => dots[i]).map(i => `${i % WIDTH},${Math.floor(i / WIDTH)}`);

    /**
     * ラベルの所のメモリを読む。
     * @param name ラベル。
     * @param length バイト数。
     * @returns バイトの並び。
     */
    const bytesOf = async (name: string, length: number): Promise<number[]> => [
      ...(await client.read(program.resolve(name), length)),
    ];

    /** 画面とキーの IOCS を、iocs.inc の名前で 1 つずつ呼ぶルーチン。 */
    const IOCS_SOURCE = `
screen_: MV   (CL),DEV_SCRN
        MV    (CH),0
        MV    IL,SCRN_CLEAR
        CALLF IOCS
        MV    (CL),DEV_SCRN
        MV    (CH),0
        MV    (BL),3
        MV    (BH),1
        MV    X,message
        MV    Y,5
        MV    IL,SCRN_PUTS
        CALLF IOCS
        MV    A,'!'
        MV    (CL),DEV_SCRN
        MV    (CH),0
        MV    IL,SCRN_PUTC
        CALLF IOCS
        RETF
message: DB   "HELLO"
clear:  MVW   (CX),DEV_SCRN
        MV    IL,SCRN_CLEAR
        CALLF IOCS
        RETF
dot:    MVW   (CX),DEV_SCRN
        MV    X,100
        MV    Y,20
        MV    A,0
        MV    IL,SCRN_PSET
        CALLF IOCS
        MVW   (CX),DEV_SCRN
        MV    X,100
        MV    Y,20
        MV    IL,SCRN_POINT
        CALLF IOCS
        RETF
line:   MVW   (CX),DEV_SCRN
        MV    A,0
        MV    [DOTSOP],A
        MV    BA,$FFFF
        MV    [LINPTN],BA
        MV    X,10
        MV    Y,5
        MVW   (BX),13
        MVW   (DX),5
        MV    IL,SCRN_LINE
        CALLF IOCS
        RETF
box:    MVW   (CX),DEV_SCRN
        MV    A,0
        MV    [DOTSOP],A
        MV    BA,$FFFF
        MV    [LINPTN],BA
        MV    X,50
        MV    Y,10
        MVW   (BX),52
        MVW   (DX),11
        MV    IL,SCRN_BOX
        CALLF IOCS
        RETF
dots:   MVW   (CX),DEV_SCRN
        MV    A,0
        MV    [DOTSOP],A
        MV    A,$81
        MV    X,200
        MV    Y,8
        MV    IL,SCRN_DOTS_WRITE
        CALLF IOCS
        MVW   (CX),DEV_SCRN
        MV    X,200
        MV    Y,8
        MV    IL,SCRN_DOTS_READ
        CALLF IOCS
        RETF
row:    MVW   (CX),DEV_SCRN
        MV    (BH),2
        MV    X,row_data
        MV    IL,SCRN_ROW_WRITE
        CALLF IOCS
        MVW   (CX),DEV_SCRN
        MV    (BH),2
        MV    X,row_back
        MV    IL,SCRN_ROW_READ
        CALLF IOCS
        RETF
row_data: DB  1,2,4,8
        DS    232,0
        DB    16,32,64,128
row_back: DS  240,0
peek:   MVW   (CX),DEV_KYBD
        MV    IL,KYBD_PEEK
        CALLF IOCS
        MV    [key_a],BA
        RETF
key:    MVW   (CX),DEV_KYBD
        MV    A,0
        MV    IL,KYBD_READ
        CALLF IOCS
        MV    [key_a],BA
        MV    [key_i],I
        RETF
flush:  MVW   (CX),DEV_KYBD
        MV    IL,KYBD_CLEAR
        CALLF IOCS
        RETF
key_a:  DB    0,0
key_i:  DB    0,0
`;

    it("calls the screen by the names of iocs.inc", async () => {
      await use(IOCS_SOURCE);
      await call("screen_");
      assert.match((await client.screen()).text ?? "", /^\s*\n? {3}HELLO!/m);

      // 点を打って、その点を読む（点いていれば A が 1）
      await call("clear");
      assert.deepEqual(lit(await shown()), []);
      assert.equal((await call("dot")).A, 1);
      assert.deepEqual(lit(await shown()), ["100,20"]);

      // 線、四角、縦 8 ドット、1 行分の書き込み。どれも、前に画面を消しておく
      await call("clear");
      await call("line");
      assert.deepEqual(lit(await shown()), ["10,5", "11,5", "12,5", "13,5"]);
      await call("clear");
      await call("box");
      assert.deepEqual(lit(await shown()), ["50,10", "51,10", "52,10", "50,11", "51,11", "52,11"]);
      await call("clear");
      assert.equal((await call("dots")).A, 0x81);
      assert.deepEqual(lit(await shown()), ["200,8", "200,15"]);
      await call("clear");
      await call("row");
      assert.deepEqual(lit(await shown()), ["0,16", "1,17", "2,18", "3,19", "123,20", "122,21", "121,22", "120,23"]);

      // 1 行分を読み戻す
      assert.deepEqual(await bytesOf("row_back", 240), [
        1,
        2,
        4,
        8,
        ...new Array<number>(232).fill(0),
        16,
        32,
        64,
        128,
      ]);
    });

    it("reads keys by the names of iocs.inc and keycode.inc", async () => {
      await use(IOCS_SOURCE);

      /**
       * キーを押したままにし、本体が気付くまで進める。
       * @param key キーの名前。
       */
      const press = async (key: string): Promise<void> => {
        await client.key(key, true);
        await client.run(768000 / 5);
      };
      // [キーの名前, マトリクスの番号, 文字のコード。F1 は文字にならないので空]
      for (const [key, matrix, code] of [
        ["A", "MTX_A", "'A'"],
        ["SPACE", "MTX_SPACE", "KEY_SPACE"],
        ["ENTER", "MTX_ENTER", "KEY_ENTER"],
        ["LEFT", "MTX_LEFT", "KEY_LEFT"],
        ["UP", "MTX_UP", "KEY_UP"],
        ["5", "MTX_0+5", "'5'"],
        ["BS", "MTX_BS", "KEY_BS"],
        ["F1", "MTX_F1", ""],
      ] as const) {
        await client.loadState(base);
        await loadProgram(client, program);
        await call("flush");
        // キーを押す間は、割り込みを許した待ちのルーチンを動かす。計算中のプログラムにあたる
        await client.call(program.entry("flush"), true);
        await client.run(768000);
        const busy = build(
          `        ORG $BE000\n${CONSTANTS}wait:   PUSHU IMR\n        MV (IMR),IRM+MTI+KEYI\n        MV I,$FFFF\nw1:     DEC I\n        JRNZ w1\n        MV I,$FFFF\nw2:     DEC I\n        JRNZ w2\n        POPU IMR\n        RETF\n${IOCS_SOURCE}\n        END\n`,
        );
        await loadProgram(client, busy);
        program = busy;
        await client.call(busy.entry("wait"), true);
        await client.run(100);
        await press(key);
        const stop = await client.run(768000 * 4);
        await client.key(key, false);
        assert.equal(stop.reason, "return");
        await call("peek");

        // 押されたキーの、マトリクスの番号と、読み出した文字のコード
        const [keyCode, valid] = await bytesOf("key_a", 2);
        assert.equal(valid, 1, `${key}: a key`);
        assert.equal(keyCode, busy.resolve(matrix), key);
        if (code) {
          await call("key");
          assert.deepEqual([await bytesOf("key_i", 1), await bytesOf("key_a", 1)], [[1], [busy.resolve(code)]], key);
        }
      }
    });

    /** ゲーム用の .inc のサブルーチンを、テストから呼べる形にしたルーチンと、そのデータ。 */
    const GAME_SOURCE = `
load:   CALL  game_start
        MV    X,picture
        CALL  screen_load
        CALL  screen_keep
        CALL  screen_show
        JP    leave_
show:   CALL  screen_show
        RETF
clear:  CALL  screen_clear
        RETF
restore: CALL screen_restore
        RETF
part:   PUSHU IMR                 ; no timer in the count
        AND   (IMR),$7F
        MV    A,[part_arg]
        MV    (screen_part_x),A
        MV    A,[part_arg+1]
        MV    (screen_part_w),A
        MV    A,[part_arg+2]
        CALL  screen_part
        POPU  IMR
        RETF
part_arg: DS  3,0
leave_: MV    I,$C0             ; as game_end, without its clearing of the screen
        MVL   ($00),[game_saved]
        POPU  IMR
        RETF
draw:   MV    X,[arg_x]
        MV    ($24),X
        MV    A,[arg_y]
        MV    (sprite_y),A
        MV    X,sprite_file
        MV    A,[arg_frame]
        CALL  sprite_draw
        RETF
hit:    MV    I,8
        MVL   (hit_ax),[boxes]
        CALL  box_hit
        RETF
write:  MV    (text_x),6
        MV    (text_row),1
        MV    X,text_
        CALL  text_draw
        MV    I,[value]
        CALL  number_draw
        MV    A,(text_x)
        RETF
rnd:    CALL  random
        RETF
rnd10:  MV    IL,10
        CALL  random_below
        RETF
wait:   PUSHU IMR
        AND   (ISR),$FE
        MV    A,10
        CALL  game_wait
        POPU  IMR
        RETF
pads:   PUSHU IMR
        MV    (pad_now),0
        CALL  pad_read
        MV    [pad_out],A
        MV    A,(pad_new)
        MV    [pad_out+1],A
        CALL  pad_read
        MV    A,(pad_new)
        MV    [pad_out+2],A
        POPU  IMR
        RETF
whole:  CALL  game_start
        CALL  screen_clear
        CALL  screen_show
        CALL  game_end
        RC
        RETF
arg_x:  DB    0,0,0
arg_y:  DB    0
arg_frame: DB 0
boxes:  DS    8,0
pad_out:  DS    3,0
value:  DW    0
text_:  DB    "ab~",0
picture: INCBIN "pic.lcd"
sprite_file: INCBIN "s.spr"
`;

    /** 試す画像。1 ドットずつ試すと長くかかるので、代わりに規則のない模様を使う。 */
    const pattern = Uint8Array.from({ length: WIDTH * HEIGHT }, (_, i) => ((i * 2654435761) >>> 13) & 1);

    /** 試すスプライト。9×16 ドットの 2 コマで、0 は透明、1 は点ける、2 は消す。 */
    const frames = [0, 1].map(f => Uint8Array.from({ length: 9 * 16 }, (_, i) => (i * 7 + f * 5 + (i >> 3)) % 3));

    /**
     * 試すスプライトを .spr の形にする。
     * @param mask マスクを入れるか。入れないと、消すドットは透明と同じになる。
     * @returns ファイルの中身。幅、高さ（8 ドット単位）、コマ数、マスクの有無、縦 8 ドットずつのデータの順。
     */
    const spr = (mask: boolean): Uint8Array => {
      const out = [9, 2, 2, mask ? 1 : 0];
      for (const frame of frames) {
        for (let row = 0; row < 2; row++) {
          for (let x = 0; x < 9; x++) {
            let maskBits = 0;
            let dotBits = 0;
            for (let y = 0; y < 8; y++) {
              const dot = frame[(row * 8 + y) * 9 + x];
              if (dot) maskBits |= 1 << y;
              if (dot === 1) dotBits |= 1 << y;
            }
            // マスクがあるときは、列ごとにマスク、ドットの順
            if (mask) out.push(maskBits);
            out.push(dotBits);
          }
        }
      }
      return Uint8Array.from(out);
    };

    /**
     * 画像とスプライトのファイルを書き、GAME_SOURCE を本体に入れる。
     * @param mask スプライトにマスクを入れるか。
     */
    const useGame = async (mask = true): Promise<void> => {
      fs.writeFileSync(path.join(folder, "pic.lcd"), encodeLcd(pattern));
      fs.writeFileSync(path.join(folder, "s.spr"), spr(mask));
      await use(GAME_SOURCE);
    };

    /**
     * 今の画面が、期待したドットと同じことを確かめる。
     * @param want 期待するドット（240×32 個）。
     * @param what 失敗したときのメッセージに出す、場面の名前。
     */
    const expectDots = async (want: Uint8Array, what: string): Promise<void> => {
      const got = await shown();
      const wrong = [...want.keys()].filter(i => want[i] !== got[i]);

      assert.equal(
        wrong.length,
        0,
        `${what}: ${wrong.length} wrong, first ${wrong[0] % WIDTH},${Math.floor(wrong[0] / WIDTH)}`,
      );
    };

    it("loads, keeps and shows a picture, fast enough", async () => {
      await useGame();
      await call("load");
      await expectDots(pattern, "picture");

      // 裏の画面を消して、写して、取っておいた画像に戻す
      const showing = await call("show");
      await call("clear");
      await call("show");
      await expectDots(new Uint8Array(WIDTH * HEIGHT), "cleared");
      const restoring = await call("restore");
      await call("show");
      await expectDots(pattern, "restored");

      // 1 秒のコマ数。スプライトが数個のゲームなら、15 コマより多く出せる速さ
      if (process.env.E500_TIMES) console.log(`show ${showing.cycles}, restore ${restoring.cycles}`);
      assert.ok(showing.cycles < 768000 / 35, `show ${showing.cycles}`);
      assert.ok(restoring.cycles < 768000 / 100, `restore ${restoring.cycles}`);
    });

    it("shows a part of the screen, a byte no faster than the LCD takes it", async () => {
      await useGame();
      await call("load");

      /**
       * screen_part で、画面の一部だけを写す。
       * @param x 左の端（ドット）。
       * @param width 幅（ドット）。
       * @param rows 写す段（縦 8 ドットずつ）のビット。ビット 0 がいちばん上。
       * @returns かかったサイクル数。
       */
      const part = async (x: number, width: number, rows: number): Promise<number> => {
        await client.write(program.resolve("part_arg"), Uint8Array.from([x, width, rows]));
        return (await call("part")).cycles;
      };

      // 液晶のコントローラの境目（64、120、176）をまたぐ所と、端
      for (const [x, width, rows] of [
        [0, 240, 15],
        [0, 1, 1],
        [63, 2, 2],
        [119, 2, 4],
        [175, 2, 8],
        [239, 1, 15],
        [43, 154, 14],
        [43, 154, 1],
        [43, 155, 1],
        [10, 100, 5],
        [120, 56, 15],
        [100, 140, 9],
        [64, 56, 3],
        [176, 64, 12],
        [50, 50, 0],
      ]) {
        // 画面に画像、裏の画面は空にしておく。写した所だけが消える
        await call("restore");
        await call("show");
        await call("clear");
        await part(x, width, rows);

        const want = Uint8Array.from(pattern);
        for (let i = 0; i < want.length; i++) {
          const column = i % WIDTH;
          const row = Math.floor(i / WIDTH / 8);
          if (column >= x && column < x + width && (rows >> row) & 1) want[i] = 0;
        }
        await expectDots(want, `part ${x},${width},${rows}`);
      }
      // 実機の液晶は、前のデータから 14 サイクルたたないうちに来たデータを落とす。エミュレータは落とさないので、間隔を計る
      for (const x of [0, 64, 120, 176]) {
        /**
         * 同じ x と幅の、2 回目の呼び出し（表を作る時間が入らない）。
         * @param width 幅（ドット）。
         * @returns かかったサイクル数。
         */
        const again = async (width: number): Promise<number> => {
          await part(x, width, 1);
          return part(x, width, 1);
        };
        // 幅の差の 40 バイトで割ると、1 バイトの間隔になる
        const gap = ((await again(41)) - (await again(1))) / 40;
        assert.ok(gap >= 14, `part at ${x}: ${gap} cycles a byte`);
      }

      // 全体を写しても、35 コマ/秒に間に合う
      const whole = await part(0, 240, 15);
      if (process.env.E500_TIMES) console.log(`part, the whole screen ${whole}`);
      assert.ok(whole < 768000 / 35, `part ${whole}`);
    });

    it("draws sprites at every edge and shift, with and without a mask", async () => {
      for (const mask of [true, false]) {
        await useGame(mask);
        await call("load");
        // 画面の中、角、上下のはみ出し、左右のはみ出し（256 を超える所と、コントローラの境目）
        const places: Array<[number, number]> = [
          [100, 8],
          [0, 0],
          [231, 16],
        ];
        for (let y = -18; y <= 34; y++) places.push([50 + y, y]);
        for (const x of [
          -10, -9, -8, -5, -1, 1, 60, 63, 119, 120, 175, 176, 230, 232, 236, 239, 240, 245, 255, 256, 300, -255, -256,
          -300,
        ]) {
          places.push([x, 5]);
        }
        let cycles = 0;
        for (const [index, [x, y]] of places.entries()) {
          await call("restore");
          const arguments_ = program.resolve("arg_x");
          await client.write(arguments_, Uint8Array.from([x & 255, (x >> 8) & 255, 0, y & 255, index & 1]));
          cycles = Math.max(cycles, (await call("draw")).cycles);
          await call("show");

          // 同じ重ね方を、こちらでも計算して比べる
          const want = Uint8Array.from(pattern);
          frames[index & 1].forEach((dot, i) => {
            const column = x + (i % 9);
            const line = y + Math.floor(i / 9);
            if (column < 0 || line < 0 || column >= WIDTH || line >= HEIGHT || dot === 0) return;
            if (mask) {
              want[line * WIDTH + column] = dot === 1 ? 1 : 0;
            } else if (dot === 1) {
              want[line * WIDTH + column] = 1;
            }
          });
          await expectDots(want, `${mask ? "mask" : "no mask"} ${x},${y}`);
        }
        if (process.env.E500_TIMES) console.log(`sprite 9x16 ${mask} ${cycles}`);
        assert.ok(cycles < 768000 / 150, `sprite ${cycles}`);
      }
    });

    it("says whether boxes touch", async () => {
      await useGame();

      /**
       * 2 つの四角が重なるか（辺が接するだけなら重ならない）。
       * @param a [x, y, 幅, 高さ]。
       * @param b [x, y, 幅, 高さ]。
       * @returns 重なれば true。
       */
      const overlap = (a: number[], b: number[]): boolean =>
        a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
      // 左右、上下の、1 ドット重なる所と接する所。順番を入れ替えた組もある
      for (const [a, b] of [
        [
          [10, 10, 8, 8],
          [17, 10, 8, 8],
        ],
        [
          [10, 10, 8, 8],
          [18, 10, 8, 8],
        ],
        [
          [17, 10, 8, 8],
          [10, 10, 8, 8],
        ],
        [
          [18, 10, 8, 8],
          [10, 10, 8, 8],
        ],
        [
          [10, 0, 8, 8],
          [10, 7, 1, 1],
        ],
        [
          [10, 0, 8, 8],
          [10, 8, 1, 1],
        ],
        [
          [10, 9, 8, 8],
          [12, 1, 4, 8],
        ],
        [
          [10, 9, 8, 8],
          [12, 2, 4, 8],
        ],
        [
          [230, 24, 8, 8],
          [237, 31, 8, 8],
        ],
        [
          [0, 0, 240, 32],
          [100, 10, 1, 1],
        ],
        [
          [100, 10, 1, 1],
          [0, 0, 240, 32],
        ],
      ]) {
        await client.write(program.resolve("boxes"), Uint8Array.from([...a, ...b]));
        // 重なるかどうかは、キャリーフラグで返る
        assert.equal((await call("hit")).F & 1, overlap(a, b) ? 1 : 0, JSON.stringify([a, b]));
      }
    });

    it("writes text and numbers as the ROM shows them", async () => {
      await useGame();
      for (const [value, text] of [
        [0, "    0"],
        [7, "    7"],
        [40, "   40"],
        [12345, "12345"],
        [65535, "65535"],
        [10000, "10000"],
        [909, "  909"],
      ] as const) {
        await client.write(program.resolve("value"), Uint8Array.from([value & 255, value >> 8]));
        await call("clear");
        // A は書き終わりの x。3 文字と 5 桁で 8 文字、1 文字 6 ドット
        assert.equal((await call("write")).A, 6 + 8 * 6);
        await call("show");
        assert.ok(
          ((await client.screen()).text ?? "").split("\n")[1]?.startsWith(` ab~${text}`),
          `${value}: ${(await client.screen()).text}`,
        );
      }
    });

    it("makes numbers at random", async () => {
      await useGame();
      const seen = new Set<number>();
      const counts = new Array<number>(10).fill(0);
      // random は 0〜255、random_below(10) は 0〜9。かたよりが大きすぎないこと
      for (let i = 0; i < 200; i++) seen.add((await call("rnd")).A);
      for (let i = 0; i < 300; i++) counts[(await call("rnd10")).A]++;
      assert.ok(seen.size > 100, String(seen.size));
      assert.equal(counts.length, 10);
      assert.ok(Math.min(...counts) > 10 && Math.max(...counts) < 60, counts.join());
    });

    it("waits, and reads the pad", async () => {
      await useGame();
      // game_wait の 10 は、約 0.16 秒
      const seconds = (await call("wait")).cycles / 768000;
      assert.ok(seconds > 0.13 && seconds < 0.18, String(seconds));

      // [押すキー, pad_read の値]。3 つ目の 0 は、押し続けているキーが「新しく押した」にならないこと
      for (const [keys, want] of [
        [[], 0],
        [["LEFT"], 1],
        [["RIGHT"], 2],
        [["UP"], 4],
        [["DOWN"], 8],
        [["SPACE"], 16],
        [["ENTER"], 32],
        [["Z"], 64],
        [["ON/BRK"], 128],
        [["LEFT", "SPACE"], 17],
      ] as Array<[string[], number]>) {
        for (const key of keys) await client.key(key, true);
        await call("pads");
        for (const key of keys) await client.key(key, false);
        assert.deepEqual(await bytesOf("pad_out", 3), [want, want, 0], keys.join());
      }
    });

    it("starts and ends a game, leaving the machine as it was", async () => {
      await useGame();
      await client.type(`CALL ${program.entry("whole")}\n`);
      await client.run(768000 * 4, { untilTyped: true, settle: 768000 });
      assert.ok(!(await client.mode()).busy);

      // 終わったあと、BASIC がふつうに使えること
      await client.type("PRINT 6*7\n");
      await client.run(768000 * 3, { untilTyped: true, settle: 768000 });
      const text = (await client.screen()).text ?? "";
      assert.match(text, /42/);
      assert.doesNotMatch(text, /ERROR|BREAK/i);
    });
  },
);
