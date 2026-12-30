// コマンドライン（bin/e500）を、使う人と同じように別のプロセスで動かして確かめる。
// エミュレータが要るテストは、ないときは飛ばす。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { lookup, words } from "../cli/lookup";
import { defines, parseArguments, UsageError } from "../cli/options";
import { lcdPng } from "../cli/png";
import { guideText, guideTopics, installSkill, installStub, skillFolder, STUB_MARK } from "../cli/skill";
import { decodeLcd, encodeLcd } from "../lcd/lcdFile";
import { decodeSpr } from "../lcd/sprFile";
import { parseTestFile } from "../emu/testfile";

/** 拡張機能のフォルダ（out/test から 2 つ上）。 */
const extensionRoot = path.resolve(__dirname, "..", "..");
/** リポジトリの親のフォルダ。エミュレータは別のリポジトリで、ここに並んでいる。 */
const workspace = path.resolve(extensionRoot, "..", "..", "..");
/** デバッグサーバー e500dbg（Windows は exe、ほかは dotnet で動かす dll）。 */
const server = path.join(extensionRoot, "out", "server", process.platform === "win32" ? "e500dbg.exe" : "e500dbg.dll");
/** エミュレータのコア。環境変数 E500_CORE で変えられる。 */
const core = process.env.E500_CORE ?? path.join(workspace, "Emulator", "bin", "e500core.dll");
/** 本体の ROM。環境変数 E500_ROM で変えられる。 */
const rom = process.env.E500_ROM ?? path.join(workspace, "Emulator", "app", "rom", "PC-E500(7.2).ROM");
/** 要るファイルがそろっているか。ないときは、エミュレータを動かすテストを飛ばす。 */
const available = [server, core, rom].every(f => fs.existsSync(f));

/** テストのファイルを置く一時フォルダ。コマンドは、ここをカレントフォルダにして動かす。 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "e500cli-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/**
 * 一時フォルダにファイルを書く。途中のフォルダも作る。
 * @param name 一時フォルダからの相対パス。
 * @param text 中身。
 * @returns ファイルの絶対パス。
 */
const put = (name: string, text: string): string => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

/**
 * e500 コマンドを動かす。メッセージは日本語にそろえる。
 * @param args コマンドの引数。
 * @returns 終了コード（シグナルで終わったときは null）と、標準出力、標準エラー出力。
 */
const e500 = (...args: string[]): { code: number | null; out: string; err: string } => {
  const result = spawnSync(process.execPath, [path.join(extensionRoot, "out", "cli", "main.js"), ...args], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, E500_LANG: "ja", E500_CORE: core, E500_ROM: rom },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

/**
 * --json の出力を読む。
 * @param result e500 の結果。
 * @returns 読んだ値。
 */
const json = (result: { out: string }): any => JSON.parse(result.out);

// 本体なしで動くコマンド
describe("command line", () => {
  it("takes options with and without values, and refuses unknown ones", () => {
    const parsed = parseArguments(
      ["a.asm", "--ram", "64", "--rom=8.5", "--json", "-o", "x.BIN", "--define", "N=$10", "--", "--b"],
      new Set(["ram", "rom", "json", "out", "define"]),
    );
    assert.deepEqual(parsed.words, ["a.asm", "--b"]);
    assert.deepEqual(
      [...parsed.options],
      [
        ["ram", ["64"]],
        ["rom", ["8.5"]],
        ["json", [""]],
        ["out", ["x.BIN"]],
        ["define", ["N=$10"]],
      ],
    );

    // --define の値は、$10、&H10 のどちらの書き方でも 16 進
    assert.deepEqual(defines(parsed), { N: 16 });
    assert.deepEqual(defines(parseArguments(["-D", "N=&H10"], new Set(["define"]))), { N: 16 });

    // 知らないオプション、値のないオプションは断る。--type だけは、-- で始まる値も取る
    assert.throws(() => parseArguments(["--nope"], new Set()), UsageError);
    assert.throws(() => parseArguments(["--ram"], new Set(["ram"])), UsageError);
    assert.throws(() => parseArguments(["--ram", "--json"], new Set(["ram", "json"])), UsageError);
    // 短いオプションも、値の書き忘れとみなす（-l という名前のファイルを書かない）
    assert.throws(() => parseArguments(["a.asm", "-o", "-l"], new Set(["out", "listing"])), UsageError);
    assert.deepEqual([...parseArguments(["--type", "--x"], new Set(["type"])).options], [["type", ["--x"]]]);
    assert.throws(() => defines(parseArguments(["--define", "N=x"], new Set(["define"]))), UsageError);
  });

  it("says what is wrong with the command itself with code 2", () => {
    // コマンドの使い方の間違いは 2（ソースのエラーは 1）
    for (const args of [
      [],
      ["nope"],
      ["lint"],
      ["lint", "missing.asm"],
      ["new", "a", "--kind", "nope"],
      ["new", "minimal", "9a"],
      ["lint", "--nope", "a.asm"],
      ["bin"],
    ]) {
      assert.equal(e500(...args).code, 2, args.join(" "));
    }
    // 0.4.1 までの BASIC の .e500 は、名前の変え方を出して止まる
    put("old.e500", "10 PRINT 1\n");
    const old = e500("lint", "old.e500");
    assert.equal(old.code, 2);
    assert.match(old.err, /\.bas/);
    assert.equal(e500("--help").code, 0);
    assert.match(e500("--version").out, /^\d+\.\d+\.\d+/);
  });

  it("finds mistakes in assembly and BASIC, of files and folders", () => {
    put("lint/ok.asm", '        ORG $BEC00\n        INCLUDE "iocs.inc"\nstart:  MV IL,SCRN_CLEAR\n        RETF\n');
    put("lint/bad.asm", "        ORG $BEC00\nstart:  MV A,IL\n");
    put("lint/node_modules/x.asm", "nonsense");
    put("lint/bad.bas", "10 PRNT 1\n");

    // フォルダを渡すと、中の .asm と .bas を調べる。node_modules は見ない
    const result = e500("lint", "lint", "--json");
    assert.equal(result.code, 1);
    const { files, errors, issues } = json(result);
    assert.deepEqual([files, errors], [3, 2]);
    assert.deepEqual(
      issues.map((i: any) => [path.basename(i.file), i.line, i.code]),
      [
        ["bad.asm", 2, "ASM020"],
        ["bad.bas", 1, "E500021"],
      ],
    );

    // 1 つのファイル
    const one = e500("lint", "lint/ok.asm");
    assert.equal(one.code, 0);
    assert.match(one.out, /1 ファイル、エラー 0 件/);
    assert.match(e500("lint", "lint/bad.bas").out, /bad\.bas:1:4: error E500021/);
  });

  it(
    "has a batch file that takes parentheses and gives the exit code on",
    { skip: process.platform !== "win32" },
    () => {
      // PowerShell が動かす形。要らないと見た引用符は取られている。PATH に Node.js があるときとないときを試す
      const system = process.env.SystemRoot ?? "C:\\Windows";

      /**
       * e500.cmd を cmd.exe で動かす。
       * @param line コマンドに続ける引数（そのまま渡す）。
       * @param env 環境変数。
       * @returns 終了コード。
       */
      const batch = (line: string, env: NodeJS.ProcessEnv): number | null =>
        spawnSync(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/c", `""${path.join(extensionRoot, "bin", "e500.cmd")}" ${line}"`],
          { cwd: root, windowsVerbatimArguments: true, env },
        ).status;

      put("batch/ok.asm", "        ORG $BEC00\nstart:  RETF\n");
      put("batch/bad.bas", "10 PRNT 1\n");

      // Windows の環境変数 PATH は綴りが 2 通りありうるので、両方を消してから入れる
      const base = { ...process.env, E500_LANG: "ja", Path: undefined, PATH: undefined };
      const withNode = { ...base, PATH: `${path.dirname(process.execPath)};${path.join(system, "System32")}` };
      const without = { ...base, PATH: path.join(system, "System32") };
      // Node.js がないときは、VS Code の中の Node.js を使う。VS Code がなければ、その場合は試さない
      const code = [
        process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"),
        process.env.ProgramFiles,
      ].some(d => d && fs.existsSync(path.join(d, "Microsoft VS Code", "Code.exe")));
      for (const env of code ? [withNode, without] : [withNode]) {
        assert.equal(batch("lint batch/ok.asm", env), 0);
        assert.equal(batch("lint batch/bad.bas", env), 1);
        assert.equal(batch("lint missing.asm", env), 2);
        assert.equal(batch("lint (x):2", env), 2);
        assert.equal(batch("lint batch/ok.asm --define (x):2", env), 2);
      }
    },
  );

  it("makes programs from the templates and BIN files, and does not write over them", () => {
    assert.equal(e500("new", "game", "mygame", "made").code, 0);
    assert.deepEqual(fs.readdirSync(path.join(root, "made")).sort(), [
      "mygame.asm",
      "mygame.lcd",
      "mygamep.spr",
      "mygames.spr",
    ]);
    assert.equal(e500("new", "game", "mygame", "made").code, 2);
    // --force なら書き直す
    assert.equal(e500("new", "game", "mygame", "made", "--force").code, 0);

    // BIN の中身は、16 バイトのヘッダーとプログラム
    const made = json(e500("bin", "made/mygame.asm", "--json"));
    assert.deepEqual([made.origin, made.load, made.call], ["BE000", 'LOAD M "X:MYGAME.BIN"', "CALL &HBE000"]);
    assert.equal(fs.statSync(path.join(root, "made", "MYGAME.BIN")).size, made.bytes + 16);
    assert.equal(e500("bin", "lint/bad.asm").code, 1);
  });

  it("assembles as e500asm does, and disassembles back to the same bytes", () => {
    put("asm/inc.inc", "twice:  ADD A,A\n        RET\n");
    const source = put(
      "asm/a.asm",
      '        ORG $BEC00\nStart:  MV A,N\n        CALL twice\n        RC\n        RETF\n        INCLUDE "inc.inc"\ndata:   DB "HELLO",0\n        END\n',
    );

    // BIN、リスト、シンボルの 3 つを作る
    const result = e500("asm", source, "-o", "asm/a.bin", "-l", "asm/a.lst", "-s", "asm/a.sym", "-D", "N=$21");
    assert.equal(result.code, 0, result.err);
    const bytes = fs.readFileSync(path.join(root, "asm", "a.bin"));
    assert.equal(bytes.subarray(0, 5).toString("hex"), "08210407ec");
    assert.match(
      fs.readFileSync(path.join(root, "asm", "a.lst"), "utf8"),
      /^Address  Machine code              Source\n[\s\S]*\nBEC00    08 21                     a\.asm\(2\): Start:  MV A,N\n/,
    );
    assert.match(
      fs.readFileSync(path.join(root, "asm", "a.sym"), "utf8"),
      /^data EQU \$BEC[0-9A-F]{2}\nN EQU \$21\nStart EQU \$BEC00\ntwice EQU \$BEC07\n$/,
    );

    // 逆アセンブルしたソースから、同じバイト列に戻る
    assert.equal(e500("dis", "asm/a.bin", "--org", "BEC00", "-o", "asm/d.asm").code, 0);
    assert.equal(e500("asm", "asm/d.asm", "-o", "asm/d.bin").code, 0);
    assert.deepEqual(fs.readFileSync(path.join(root, "asm", "d.bin")), bytes);

    // SAVE M の形のファイルは、置くアドレスを自分で持っている
    assert.equal(e500("bin", source, "-D", "N=1", "-o", "asm/S.BIN").code, 0);
    assert.match(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").out, /origin=BEC00h/);
    // もう一度逆アセンブルしても、書き足した注釈は .bak に残る
    fs.appendFileSync(path.join(root, "asm", "s.asm"), "; my note\n");
    assert.equal(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").code, 0);
    assert.match(fs.readFileSync(path.join(root, "asm", "s.asm.bak"), "utf8"), /; my note/);
    // 読み取り専用の出力は置き換えず、.bak も書かない。書けるようにすれば、また置き換えられる
    const sAsm = path.join(root, "asm", "s.asm");
    fs.chmodSync(sAsm, 0o444);
    fs.writeFileSync(sAsm + ".bak", "old bak");
    assert.equal(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").code, 2);
    assert.equal(fs.readFileSync(sAsm + ".bak", "utf8"), "old bak");
    fs.chmodSync(sAsm, 0o644);
    assert.equal(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").code, 0);
    assert.equal(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").code, 0);
    // 前の .bak が読み取り専用でも、上書きできる
    fs.appendFileSync(sAsm, "; second note\n");
    fs.chmodSync(sAsm + ".bak", 0o444);
    assert.equal(e500("dis", "asm/S.BIN", "-o", "asm/s.asm").code, 0);
    assert.match(fs.readFileSync(sAsm + ".bak", "utf8"), /; second note/);
    // リストを書けなければ、BIN は前のまま
    fs.mkdirSync(path.join(root, "asm", "busy.lst"));
    assert.notEqual(e500("asm", source, "-D", "N=2", "-o", "asm/a.bin", "-l", "asm/busy.lst").code, 0);
    assert.deepEqual(fs.readFileSync(path.join(root, "asm", "a.bin")), bytes);

    // 出力の形（Intel HEX、CE-140F）。CE-140F の形は、bin コマンドの BIN と同じ
    assert.match(e500("asm", source, "-D", "N=1", "-f", "hex").out, /^OK: /);
    assert.match(fs.readFileSync(path.join(root, "asm", "a.hex"), "utf8"), /^:02000004000BEF\n:[\s\S]*:00000001FF\n$/);
    assert.equal(e500("asm", source, "-D", "N=1", "-f", "ce140f", "-o", "asm/M.BIN").code, 0);
    assert.deepEqual(
      fs.readFileSync(path.join(root, "asm", "M.BIN")),
      fs.readFileSync(path.join(root, "asm", "S.BIN")),
    );

    // BASIC は、本体の文字コードと改行にして、行番号のない行を除く
    const bas = put("asm/kana.bas", '10 PRINT "ｱｲ¥"\n\nno number\n20 END');
    const made = e500("bin", bas, "-o", "asm/K.BAS");
    assert.equal(made.code, 0, made.err);
    assert.match(made.out, /LOAD "X:K\.BAS"/);
    assert.equal(
      fs.readFileSync(path.join(root, "asm", "K.BAS")).toString("hex"),
      Buffer.from('10 PRINT "').toString("hex") + "b1b25c22" + "0d0a" + Buffer.from("20 END\r\n").toString("hex"),
    );

    // ソースを出力で上書きしない。ソースの誤りは 1
    assert.equal(e500("bin", bas, "-o", bas).code, 2);
    assert.equal(e500("asm", source, "-D", "N=1", "-o", source).code, 2);
    assert.equal(e500("asm", "lint/bad.asm").code, 1);
    assert.equal(e500("dis", "asm/a.bin").code, 2); // 既定の出力の asm/a.asm はソースなので書かない
    assert.equal(e500("dis", "asm/a.bin", "--force").code, 1); // ヘッダーがないので、--org なしでは置く所が分からない
    assert.equal(e500("dis", "asm/a.bin", "--org", "FFFFFF").code, 2);
  });

  it("never loses a file of the user's", () => {
    const main = put(
      "keep/main.asm",
      '        ORG $BEC00\nstart:  RC\n        RETF\n        INCLUDE "part.inc"\n        INCBIN "MAIN.BIN"\n        INCBIN "pic.dat"\n',
    );

    put("keep/part.inc", "part:   NOP\n");
    put("keep/MAIN.BIN", "data");
    put("keep/pic.dat", "pic");

    /**
     * keep フォルダの、すべてのファイルの名前と中身。
     * @returns `名前=中身` の並び。前と比べて、変わっていないことを見る。
     */
    const all = (): string[] =>
      fs
        .readdirSync(path.join(root, "keep"))
        .sort()
        .map(f => f + "=" + fs.readFileSync(path.join(root, "keep", f), "latin1"));
    const before = all();
    // プログラムが使うファイルは、どの出力の名前にしても断る
    for (const target of ["keep/part.inc", "keep/pic.dat", "keep/main.asm"]) {
      assert.equal(e500("asm", main, "-o", target).code, 2, target);
      assert.equal(e500("asm", main, "-o", "keep/x.bin", "-l", target).code, 2, target);
      assert.equal(e500("bin", main, "-o", target).code, 2, target);
    }
    assert.equal(e500("bin", main).code, 2); // 既定の名前の MAIN.BIN は、プログラムが読み込んでいる
    assert.equal(e500("bin", main, "--force").code, 2);
    assert.deepEqual(all(), before);

    // 既定の名前では、このコマンドが作ったのでないファイルを書き換えない
    const own = put("keep2/game.asm", "        ORG $BEC00\nstart:  RC\n        RETF\n");
    put("keep2/GAME.BIN", "mine");
    assert.equal(e500("bin", own).code, 2);
    assert.equal(e500("bin", own, "--force").code, 0);
    assert.equal(e500("bin", own).code, 0); // 自分が作ったものなら書き直す
    put("keep2/game.asm", "        ORG $BE000\nstart:  RC\n        RETF\n");
    assert.equal(e500("bin", own).code, 0); // 置くアドレスが変わっても同じ

    // 2 つのソースの既定の名前が同じになるとき（日本語の名前は、どれも PROGRAM.BIN）
    const kanji = put("keep3/迷路.asm", "        ORG $BE000\nstart:  RC\n        RETF\n");
    assert.equal(e500("bin", kanji).code, 0);
    assert.equal(e500("bin", kanji).code, 0);
    put("keep3/時計.asm", "        ORG $BE000\nstart:  NOP\n        RC\n        RETF\n");
    const first = fs.readFileSync(path.join(root, "keep3", "PROGRAM.BIN"));
    assert.equal(e500("bin", "keep3/時計.asm").code, 2);
    assert.deepEqual(fs.readFileSync(path.join(root, "keep3", "PROGRAM.BIN")), first);
    assert.equal(e500("bin", "keep3/時計.asm", "-o", "keep3/CLOCK.BIN").code, 0);

    // BASIC も、自分が作ったものなら書き直す
    const text = put("keep2/my_long_program.bas", "10 END\n");
    assert.equal(e500("bin", text).code, 0);
    put("keep2/my_long_program.bas", "10 PRINT 1\n20 END\n");
    assert.equal(e500("bin", text).code, 0);

    put("keep2/GAME.asm", fs.readFileSync(own, "utf8")); // 大文字小文字を区別しない所では、game.asm と同じファイル
    assert.equal(e500("dis", "keep2/GAME.BIN").code, 2);
    assert.match(fs.readFileSync(own, "utf8"), /start:/);

    // 出力は、全部書くか、1 つも書かないか。一時ファイルも残さない
    fs.mkdirSync(path.join(root, "keep2", "dir"));
    assert.equal(e500("asm", own, "-o", "keep2/new.bin", "-l", "keep2/dir").code, 2);
    assert.ok(!fs.existsSync(path.join(root, "keep2", "new.bin")));
    assert.ok(!fs.readdirSync(path.join(root, "keep2")).some(f => f.endsWith(".tmp")));
  });

  it("warns of a program that is not in the machine-code area, and answers in JSON when it fails", () => {
    put("out/low.asm", "start:  RC\n        RETF\n");
    const low = e500("bin", "out/low.asm", "--json");
    assert.match(low.err, /機械語エリア/);
    assert.equal(json(low).outside, true);

    // 失敗したときも、--json なら JSON で答える
    assert.ok(json(e500("bin", "missing.asm", "--json")).error);
    assert.ok(json(e500("bin", "missing.asm", "--json=true")).error);
    assert.ok(json(e500("bin", "missing.asm", "-json")).error);
    assert.equal(e500("bin", "missing.asm", "--", "--json").out, "");
    assert.ok(Array.isArray(json(e500("run", put("out/bad.asm", "        MV A,IL\n"), "--json")).issues));
    assert.equal(e500("asm", "out/low.asm", "--out", "--force").code, 2); // オプションは、ほかのオプションの値にならない
  });

  it("refuses test files that would check nothing", () => {
    /**
     * .asm のプログラムのテストファイルを作る。
     * @param body テスト（JSON のオブジェクト）。複数ならコンマで区切る。
     * @returns テストファイルの中身。
     */
    const withAsm = (body: string): string => `{ "program": "x.asm", "tests": [ ${body} ] }`;
    parseTestFile(withAsm('{ "name": "a", "call": "x", "expect": { "memory": { "x": [1, 255], "y": "AB" } } }'));
    parseTestFile(withAsm('{ "name": "a", "basic": "PRINT 1", "keys": [] }'));

    /**
     * .bas のプログラムのテストファイルを作る。
     * @param body テスト（JSON のオブジェクト）。
     * @returns テストファイルの中身。
     */
    const withBasic = (body: string): string => `{ "program": "x.bas", "tests": [ ${body} ] }`;
    parseTestFile(
      withBasic(
        '{ "name": "a", "call": 100, "variables": { "A": 1, "B$": "x", "P(1)": 2 }, "expect": { "variables": { "D#": 1.5 }, "state": "ended" } }',
      ),
    );

    // BASIC のテストでは使えない項目と、読めない値
    for (const bad of [
      '{ "name": "a", "registers": { "A": 1 } }',
      '{ "name": "a", "return": "near" }',
      '{ "name": "a", "call": "x+1" }',
      '{ "name": "a", "variables": { "A": "x" } }',
      '{ "name": "a", "variables": { "A B": 1 } }',
      '{ "name": "a", "expect": { "state": "done" } }',
      '{ "name": "a", "expect": { "registers": { "A": 1 } } }',
    ]) {
      assert.throws(() => parseTestFile(withBasic(bad)), Error, bad);
    }

    // アセンブリのテストの、値の間違い
    for (const bad of [
      '{ "name": "a", "registers": 5 }',
      '{ "name": "a", "expect": { "registers": { "Q": 1 } } }',
      '{ "name": "a", "keys": ["A"] }',
      '{ "name": "a", "basic": "CLS", "call": "x" }',
      '{ "name": "a", "basic": 5 }',
      '{ "name": "a", "maxCycles": 1.5 }',
    ]) {
      assert.throws(() => parseTestFile(withAsm(bad)), Error, bad);
    }

    // BASIC のテストだけの項目
    for (const bad of [
      '{ "name": "a", "call": 100 }',
      '{ "name": "a", "type": "x" }',
      '{ "name": "a", "call": "x", "expect": { "variables": { "A": 1 } } }',
    ]) {
      assert.throws(() => parseTestFile(withAsm(bad)), Error, bad);
    }

    // 綴りの間違い、空の期待値、同じ名前のテスト
    for (const bad of [
      '{ "name": "a", "expects": {} }',
      '{ "name": "a", "expect": { "register": {} } }',
      '{ "name": "a", "expect": { "memory": { "x": [256] } } }',
      '{ "name": "a", "expect": { "memory": { "x": [] } } }',
      '{ "name": "a", "return": "long" }',
      '{ "name": "a" }, { "name": "a" }',
      '{ "name": "a", "maxCycles": 0 }',
      '{ "name": "a", "expect": { "screen": 5 } }',
    ]) {
      assert.throws(() => parseTestFile(withAsm(bad)), Error, bad);
    }
  });

  it("makes a program from its name, of the kind that fits or the one named", () => {
    /**
     * プログラムを作り、できたファイルの名前を返す。
     * @param args e500 new に渡す引数。
     * @returns ファイルの名前（フォルダは除く）。
     */
    const made = (...args: string[]): string[] => {
      const result = e500("new", ...args);
      assert.equal(result.code, 0, result.err);
      return result.out
        .trim()
        .split(/\r?\n/)
        .map(f => path.basename(f));
    };

    fs.mkdirSync(path.join(root, "nw"));
    // 種類を書かないときは、名前から選ぶ（game が付けばゲーム、ほかは計算の道具）
    assert.deepEqual(made("mytool"), ["mytool.bas", "mytool.e500test.json"]);
    assert.match(fs.readFileSync(path.join(root, "mytool.bas"), "utf8"), /MENU/);
    assert.deepEqual(made("mygame"), ["mygame.bas", "mygame.e500test.json"]);
    assert.match(fs.readFileSync(path.join(root, "mygame.bas"), "utf8"), /CATCH/);
    // 種類の名前と同じ綴りでも、1 つだけなら名前として扱う
    assert.deepEqual(made("text"), ["text.bas", "text.e500test.json"]);
    assert.deepEqual(made("fast", "--kind", "app"), ["fast.asm", "fast.e500test.json"]);
    assert.deepEqual(made("nw/tool.asm"), ["tool.asm", "tool.e500test.json"]);
    assert.deepEqual(made("list", "nw"), ["list.bas", "list.e500test.json"]);
    assert.deepEqual(made("minimal", "mini", "nw"), ["mini.asm"]);

    // 足りない、すでにある、長すぎる、知らない種類、拡張子と種類が合わない、多すぎる
    assert.equal(e500("new").code, 2);
    assert.equal(e500("new", "text").code, 2); // 同じ名前がもうある
    assert.equal(e500("new", "toolongname").code, 2);
    assert.equal(e500("new", "abc", "--kind", "nope").code, 2);
    assert.deepEqual(made("game", "nw", "--kind", "app"), ["game.asm", "game.e500test.json"]);
    assert.ok(fs.existsSync(path.join(root, "nw", "game.asm")));
    assert.equal(e500("new", "x.bas", "--kind", "app").code, 2);
    assert.equal(e500("new", "a", "b", "c").code, 2);
    assert.equal(e500("new", "a", "mytool.bas").code, 2);
  });

  it("looks words up", () => {
    assert.match(lookup("mvl").join("\n"), /MVL \(m\),\(n\)/);
    assert.match(lookup("SCRN_PUTS").join("\n"), /EQU \$42[\s\S]*\(BL\)/);
    assert.match(lookup("DEV_SCRN").join("\n"), /SCRN_CLEAR/);
    assert.match(lookup("WHILE").join("\n"), /ROM 8\.3/);
    assert.match(lookup(".ORG").join("\n"), /ORG/);
    assert.match(lookup("sprite_draw").join("\n"), /sprite\.inc[\s\S]*コマ/);
    assert.match(lookup("random_seed").join("\n"), /random\.inc/);
    assert.match(lookup("PAD_LEFT").join("\n"), /EQU/);

    // 付属の .inc の、利用者が呼ぶ名前
    for (const name of [
      "game_start",
      "game_end",
      "game_wait",
      "sound_on",
      "sound_off",
      "screen_load",
      "screen_keep",
      "screen_restore",
      "screen_clear",
      "screen_show",
      "screen_part",
      "sprite_draw",
      "box_hit",
      "pad_read",
      "text_draw",
      "text_put",
      "number_draw",
      "random",
      "random_below",
    ]) {
      assert.ok(lookup(name).length > 0, name);
    }

    assert.deepEqual(lookup("NOSUCH"), []);
    // words が並べる語は、どれも引ける
    for (const [kind, list] of words()) {
      for (const word of list) assert.ok(lookup(word).length > 0, `${kind} ${word}`);
    }
    assert.equal(e500("help", "NOSUCH").code, 1);
  });

  it("writes PNG files of the screen", () => {
    const bits = new Uint8Array(960);
    bits[0] = 0x80;
    const png = lcdPng(bits, 2);
    // PNG の先頭の印、幅と高さ（倍率 2）
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [480, 64]);
    assert.equal(png[24], 1); // 1 ドット 1 ビット

    // 濃さがあるとき（ちらつきで見せる灰色）は、1 ドット 1 バイト、ガラスの色からインクの色までの 256 色
    const shade = new Uint8Array(240 * 32);
    shade[0] = 128;
    const grey = lcdPng(bits, 2, shade);
    assert.equal(grey[24], 8);

    const plte = grey.indexOf("PLTE");
    assert.equal(grey.readUInt32BE(plte - 4), 256 * 3);
    assert.deepEqual([...grey.subarray(plte + 4, plte + 7)], [175, 201, 158]);
    assert.deepEqual([...grey.subarray(plte + 4 + 255 * 3, plte + 4 + 256 * 3)], [48, 74, 60]);
  });

  it("prints the skill, its links turned into commands", () => {
    const text = guideText(extensionRoot) ?? "";
    assert.ok(!text.startsWith("---") && text.includes("BASIC か機械語か"));
    assert.ok(!/\]\((references\/)?[a-z]+\.md/.test(text), "a link to a reference is left");

    // 参考の文書へのリンクは、e500 guide のコマンドになる
    assert.ok(text.includes("`e500 guide basic`"));
    assert.deepEqual(guideTopics(extensionRoot), [
      "app",
      "assembly",
      "basic",
      "game",
      "hardware",
      "manual",
      "testing",
      "video",
    ]);
    for (const topic of guideTopics(extensionRoot)) {
      assert.ok(!/\]\([a-z]+\.md/.test(guideText(extensionRoot, topic) ?? "x"), topic);
    }

    // フォルダの外は読まない
    assert.equal(guideText(extensionRoot, "../SKILL"), undefined);
    const result = e500("guide", "basic");
    assert.equal(result.code, 0);
    assert.match(result.out, /DATA/);
    assert.equal(e500("guide", "nothing").code, 2);
  });

  it("puts the entry of the skill into a home folder", () => {
    const home = path.join(root, "home");
    const result = e500("setup", "--home", home);
    assert.equal(result.code, 0, result.err);

    // 置くのは本体ではなく入口で、説明は SKILL.md と同じ
    const description = /description: .*/.exec(
      fs.readFileSync(path.join(skillFolder(extensionRoot), "SKILL.md"), "utf8"),
    )?.[0];
    for (const place of [".claude", ".agents"]) {
      const stub = fs.readFileSync(path.join(home, place, "skills", "pc-e500", "SKILL.md"), "utf8");
      assert.match(stub, /^---\nname: pc-e500\ndescription: \S/);
      assert.ok(
        description &&
          stub.includes(description) &&
          stub.includes(STUB_MARK) &&
          stub.includes("npx -y pc-e500-tools@latest guide"),
      );
    }

    assert.deepEqual(installStub(home, extensionRoot, false), { written: [], kept: [] });

    // ほかの人が置いたスキルの全体は、--force でなければ残す
    const other = path.join(home, ".agents", "skills", "pc-e500");
    fs.writeFileSync(path.join(other, "SKILL.md"), "---\nname: pc-e500\n---\nmine");
    fs.mkdirSync(path.join(other, "references"));
    fs.writeFileSync(path.join(other, "references", "old.md"), "old");
    assert.deepEqual(installStub(home, extensionRoot, false).kept, [path.join(other, "SKILL.md")]);
    installStub(home, extensionRoot, true);
    assert.ok(
      fs.readFileSync(path.join(other, "SKILL.md"), "utf8").includes(STUB_MARK) &&
        !fs.existsSync(path.join(other, "references")),
    );
    assert.equal(e500("setup", "somewhere").code, 2);
  });

  it("puts the skill into a project, keeping files that were changed", () => {
    const project = path.join(root, "project");
    const done = installSkill(project, extensionRoot, false);
    assert.ok(done.written.length >= 10);
    for (const place of [".claude", ".agents"]) {
      assert.match(
        fs.readFileSync(path.join(project, place, "skills", "pc-e500", "SKILL.md"), "utf8"),
        /^---\r?\nname: pc-e500\r?\ndescription: \S/,
      );
    }

    // 変わっていなければ書かない。変えられたファイルは残し、--force でだけ戻す
    assert.deepEqual(installSkill(project, extensionRoot, false), { written: [], kept: [] });
    const mine = path.join(project, ".claude", "skills", "pc-e500", "SKILL.md");
    fs.writeFileSync(mine, "mine");
    assert.deepEqual(installSkill(project, extensionRoot, false), { written: [], kept: [mine] });
    assert.equal(fs.readFileSync(mine, "utf8"), "mine");
    installSkill(project, extensionRoot, true);
    assert.notEqual(fs.readFileSync(mine, "utf8"), "mine");
  });
});

// AI に渡すスキル（skills/pc-e500）の文書が、今のツールと合っていること
describe("skill", () => {
  /** スキルのフォルダ。 */
  const skill = skillFolder(extensionRoot);

  /**
   * スキルのファイルを読む。
   * @param name スキルのフォルダからの相対パス。
   * @returns 中身。
   */
  const text = (name: string): string => fs.readFileSync(path.join(skill, name), "utf8");

  it("links to files it has, and names commands there are", () => {
    // 文書の中の相対リンクの先があること
    for (const document of [
      "SKILL.md",
      "references/assembly.md",
      "references/game.md",
      "references/basic.md",
      "references/testing.md",
      "references/hardware.md",
      "references/app.md",
      "references/manual.md",
      "references/video.md",
    ]) {
      for (const [, target] of text(document).matchAll(/\]\((?!https?:)([^)#]+)\)/g)) {
        assert.ok(fs.existsSync(path.join(skill, path.dirname(document), target)), `${document}: ${target}`);
      }
    }

    // リポジトリの文書の名前と見出し。節の番号は変わるので、書いていないことも見る
    const repository = path.resolve(extensionRoot, "..", "..");
    let named = 0;
    for (const document of [
      "SKILL.md",
      "references/assembly.md",
      "references/game.md",
      "references/basic.md",
      "references/testing.md",
      "references/hardware.md",
      "references/app.md",
      "references/manual.md",
      "references/video.md",
    ]) {
      assert.doesNotMatch(text(document), /§/, document);
      for (const [, target, headings] of text(document).matchAll(/`((?:docs|Samples)\/[\w\/.-]+)`((?:「[^」]+」)*)/g)) {
        const file = path.join(repository, target);
        assert.ok(fs.existsSync(file), `${document}: ${target}`);
        named++;
        for (const [, heading] of headings.matchAll(/「([^」]+)」/g)) {
          assert.ok(
            fs
              .readFileSync(file, "utf8")
              .split(/\r?\n/)
              .some(l => /^#+ /.test(l) && l.includes(heading)),
            `${document}: ${target} ${heading}`,
          );
        }
      }
    }
    assert.ok(named > 40);

    // SKILL.md に出てくるコマンドが、ヘルプにあること
    const usage = e500("--help").out;
    for (const [, command] of text("SKILL.md").matchAll(/`e500 (\w+)/g)) {
      assert.ok(usage.includes(`e500 ${command}`), command);
    }
  });

  it("has a video template that Node can read", () => {
    const file = path.join(skill, "scripts", "record_video.js");
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    // references/video.md が「ここを直す」と言っている所が、ひな形にあること
    for (const name of [
      "const SETTINGS",
      "async function bot(m)",
      "async function until(m)",
      "==== ここを書き換える ====",
      "const LABELS",
    ]) {
      assert.ok(text("scripts/record_video.js").includes(name), name);
    }
  });

  it("has examples without mistakes", () => {
    let count = 0;
    for (const topic of ["assembly", "basic", "app"]) {
      for (const [, kind, code] of text(`references/${topic}.md`).matchAll(/```(asm|basic)\r?\n([\s\S]*?)```/g)) {
        if (code.includes("…")) continue; // 省略のある例は、そのままでは通らない
        const file = put(`skill/${topic}${count++}.${kind === "asm" ? "asm" : "bas"}`, code);
        const result = e500("lint", file);
        assert.equal(result.code, 0, result.out);
      }
    }
    assert.ok(count >= 6);
  });

  it("describes the pictures as they are", () => {
    // references/game.md の Python と同じ計算を、TypeScript で行う
    const dots = Uint8Array.from({ length: 7680 }, (_, i) => ((i * 7919) >> 5) & 1);
    const packed = new Uint8Array(1024);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 240; x++) {
        if (dots[y * 240 + x]) {
          // half: 液晶コントローラの番号（左右の端が 1、中の 2 つが 0）。右半分は、左右が逆で下の 4 段に入る
          const half = x < 64 || x >= 176 ? 1 : 0;
          const col = x < 64 ? x : x < 120 ? x - 64 : x < 176 ? 175 - x : 239 - x;
          const row = y + (x >= 120 ? 32 : 0);
          packed[half * 512 + (row >> 3) * 64 + col] |= 1 << (row & 7);
        }
      }
    }
    assert.deepEqual(decodeLcd(Buffer.from(packed))?.dots, dots);
    assert.deepEqual(Buffer.from(encodeLcd(dots)), Buffer.from(packed));
    assert.deepEqual(
      [...decodeSpr(Buffer.from([2, 1, 1, 1, 0x01, 0x01, 0x82, 0x80]))!.frames[0]].slice(0, 4),
      [1, 0, 0, 2],
    );
  });
});

// エミュレータで動かすコマンド
describe(
  "command line with the emulator",
  { skip: available ? false : "e500dbg, e500core.dll or the ROM not found" },
  () => {
    it("runs assembly programs and says how they ended", () => {
      /**
       * ソースを書いて e500 run で動かす。
       * @param name ファイルの名前（拡張子なし）。
       * @param body BEC00h から置くソース。
       * @param more 追加のオプション。
       * @returns --json の結果に、終了コード code を足したもの。
       */
      const run = (name: string, body: string, ...more: string[]): any => {
        const result = e500("run", put(`run/${name}.asm`, `        ORG $BEC00\n${body}`), "--json", ...more);
        return { ...json(result), code: result.code };
      };

      const ended = run(
        "ok",
        "start:  MV A,5\n        MV [$BEC20],A\n        RC\n        RETF\n",
        "--memory",
        "$BEC20:1",
        "--png",
        path.join(root, "screens", "a", "s.png"),
      );
      assert.deepEqual([ended.state, ended.code, ended.memory], ["ended", 0, { "$BEC20:1": "05" }]);
      assert.ok(fs.statSync(path.join(root, "screens", "a", "s.png")).size > 60);
      // 終わらないプログラムは、時間が来たら running で、失敗にはしない
      const loop = run("loop", "start:  MV ($00),7\n        JR start\n", "--seconds", "1", "--memory", "($00):1");
      assert.deepEqual([loop.state, loop.code, loop.memory], ["running", 0, { "($00):1": "07" }]);
      // キャリーを立てて RETF すると、A の番号の BASIC のエラーになる
      const error = run("error", "start:  MV A,$15\n        SC\n        RETF\n");
      assert.deepEqual([error.state, error.code, error.error], ["error", 1, "Division by Zero"]);
      const menu = run("ret", "start:  RC\n        RET\n");
      assert.deepEqual([menu.state, menu.code], ["menu", 1]);
      // 近い RET で戻るとどこへ行くかは、RAM の大きさで変わる（メインメニューか NO MEMORY）。どちらも menu とする
      for (const ram of ["32", "256"]) {
        assert.equal(run("ret" + ram, "start:  RC\n        RET\n", "--ram", ram).state, "menu");
      }
    });

    it("runs BASIC programs: errors, input, variables", () => {
      const error = e500("run", put("run/e.bas", "10 A=3\n20 PRINT 1/0\n"));
      assert.equal(error.code, 1);
      assert.match(error.out, /Division by Zero in 20[\s\S]*state: error\s*$/);

      // INPUT への答えと、終わったあとの変数
      const input = json(
        e500("run", put("run/i.bas", '10 INPUT "N=";N\n20 PRINT N*2\n'), "--type", "21\\n", "--seconds", "2", "--json"),
      );
      assert.equal(input.state, "ended");
      assert.match(input.screen, /42/);
      assert.ok(input.variables.includes("N=21"));

      /**
       * BASIC を 2 秒動かし、終わり方を返す。
       * @param name ファイルの名前（拡張子なし）。
       * @param text ソース。
       * @param more 追加のオプション。
       * @returns "ended"、"running"、"error" など。
       */
      const state = (name: string, text: string, ...more: string[]): string =>
        json(e500("run", put(`run/${name}.bas`, text), "--seconds", "2", "--json", ...more)).state;

      // 画面の ">" や MAIN MENU の文字だけで、終わったと見ないこと
      assert.equal(state("go", '10 PRINT "> GO":GOTO 10\n'), "running");
      assert.equal(state("mm", '10 PRINT "MAIN MENU"\n20 GOTO 20\n'), "running");
      assert.equal(state("goerr", '10 CLS:PRINT "> GO":PRINT 1/0\n'), "error");
      assert.equal(state("below", '10 LOCATE 0,3:PRINT "ABC";:LOCATE 0,0\n'), "ended");

      // エラーに似ているだけの文字、プログラムが処理したエラー、終わったあとに打った計算
      assert.equal(state("text", '10 PRINT "BOUGHT 5 in 10"\n'), "ended");
      assert.equal(
        state("handled", '10 ON ERROR GOTO 100\n20 PRINT 1/0\n30 END\n100 PRINT "ERR";ERN;" in";ERL\n110 RESUME 30\n'),
        "ended",
      );
      assert.equal(state("calc", "10 END\n", "--type", "1+2\\n"), "ended");

      put("run/keys.txt", 'PRINT "a>b&c"\n');
      assert.match(
        json(e500("run", put("run/f.bas", "10 END\n"), "--type-file", "run/keys.txt", "--seconds", "2", "--json"))
          .screen,
        /^a>b&c$/m,
      );

      // ON/BRK での中断は終わり、STOP はエラー
      assert.equal(state("break", "10 GOTO 10\n", "--keys", "ON/BRK"), "ended");
      assert.equal(state("stop", '10 PRINT "A":STOP\n'), "error");
      // Break は反転文字で出る。この ROM には、全部黒の文字がある
      if (fs.existsSync(path.join(path.dirname(rom), "PC-E500S(8.3).ROM"))) {
        assert.equal(state("stop", "10 STOP\n", "--rom", path.join(path.dirname(rom), "PC-E500S(8.3).ROM")), "error");
      }
      assert.equal(state("key", "10 INPUT A\n20 PRINT 1/A\n", "--keys", "0,ENTER"), "error");
      // プログラムが、液晶の表示シンボルの所にも描くとき
      assert.equal(e500("new", "screen", "DRAW", "run/draw").code, 0);
      assert.equal(json(e500("run", "run/draw/DRAW.asm", "--seconds", "2", "--json")).state, "running");
    });

    it("runs the tests of a folder", () => {
      put("tests/add.asm", "        ORG $BEC00\nadd2:   ADD A,IL\n        RET\n");

      /**
       * add2（1+2）のテストファイルを作る。
       * @param a 期待する A の値。3 なら成功し、ほかは失敗する。
       * @returns テストファイルの中身。
       */
      const spec = (a: number): string =>
        `{ "program": "add.asm", "tests": [ { "name": "one", "call": "add2", "return": "near", "registers": { "A": 1, "IL": 2 }, "expect": { "registers": { "A": ${a} } } }, { "name": "two", "call": "add2", "return": "near" } ] }`;

      put("tests/add.e500test.json", spec(3));
      const good = e500("test", "tests");
      assert.equal(good.code, 0);
      assert.match(good.out, /成功 2 件、失敗 0 件/);
      put("tests/add.e500test.json", spec(4));

      // 失敗したときは、期待した値と実際の値を言う
      const bad = json(e500("test", "tests", "--json"));
      assert.deepEqual([bad.passed, bad.failed], [1, 1]);
      assert.match(bad.tests[0].messages[0], /A: 期待 4/);

      // --only は名前で選ぶ。1 つも合わなければ使い方の間違い
      assert.equal(e500("test", "tests", "--only", "two").code, 0);
      assert.equal(e500("test", "tests", "--only", "nope").code, 2);

      // 内部 RAM の読み書きと、5 秒では打ち終わらない長い行
      put(
        "tests/in.asm",
        "        ORG $BEC00\nv       EQU $20\ntwice:  MV A,(v)\n        ADD A,A\n        MV (v+1),A\n        RET\n",
      );
      put(
        "tests/in.e500test.json",
        `{ "program": "in.asm", "tests": [ { "name": "in", "call": "twice", "return": "near", "memory": { "(v)": [21] }, "expect": { "memory": { "(v+1)": [42] } } },
      { "name": "long", "basic": "CLS:A=0:B=1:${"A=A+B:".repeat(20)}PRINT \\"N=\\";A", "expect": { "screen": "N= 20" } },
      { "name": "busy", "basic": "CLS:FOR I=1 TO 1E9:NEXT I", "maxCycles": 768000, "expect": { "screen": "nope" } } ] }`,
      );
      const more = json(e500("test", "tests/in.e500test.json", "--json"));
      assert.deepEqual(
        more.tests.map((t: any) => t.passed),
        [true, true, false],
      );
      assert.match(more.tests[2].messages[0], /まだ実行中/);

      // BASIC: ひな形に付いてくるテストが通ること
      for (const kind of ["app", "basicapp", "basicgame"]) {
        assert.equal(e500("new", "T" + kind.slice(-6), "bastests", "--kind", kind).code, 0);
        assert.equal(e500("lint", "bastests").code, 0);
      }
      const bas = json(e500("test", "bastests", "--json"));
      assert.deepEqual(
        [bas.failed, bas.passed >= 28],
        [0, true],
        JSON.stringify(bas.tests.filter((t: any) => !t.passed)),
      );

      // BASIC のテストの、成功と失敗の見分け方と、失敗したときの言い方
      put(
        "bas/p.bas",
        '10 INPUT "N=";N\n20 GOSUB 100\n30 PRINT "R=";R\n40 END\n100 R=N*2:B$="hi":RETURN\n200 PRINT 1/0\n210 RETURN\n',
      );
      put(
        "bas/p.e500test.json",
        JSON.stringify({
          program: "p.bas",
          tests: [
            { name: "ok", type: "21\n", expect: { state: "ended", screen: "R= 42", variables: { R: 42, B$: "hi" } } },
            { name: "wrong", call: 100, variables: { N: 4 }, expect: { variables: { R: 9 } } },
            { name: "error", call: "200" },
            { name: "error wanted", call: 200, expect: { error: "Division by Zero" } },
            { name: "waits", expect: { state: "running" } },
            { name: "wrong state", expect: { state: "ended" } },
            { name: "no such", call: 100, expect: { variables: { Q1: 1 } } },
          ],
        }),
      );

      const own = json(e500("test", "bas", "--json"));
      assert.deepEqual(
        own.tests.map((t: any) => t.passed),
        [true, false, false, true, true, false, false],
        JSON.stringify(own.tests),
      );
      assert.match(own.tests[1].messages[0], /R: 期待 9、実際 8/);

      /**
       * 1 つの BASIC プログラムを、並べたテストで確かめる。
       * @param name ファイルの名前（拡張子なし）。
       * @param program BASIC のソース。
       * @param tests テスト。名前は並びの番号になる。
       * @returns テストごとの成功と失敗。
       */
      const one = (name: string, program: string, ...tests: object[]): boolean[] => {
        put(`one/${name}.bas`, program);
        put(
          `one/${name}.e500test.json`,
          JSON.stringify({ program: `${name}.bas`, tests: tests.map((t, i) => ({ name: String(i), ...t })) }),
        );
        return json(e500("test", `one/${name}.e500test.json`, "--json")).tests.map((t: any) => t.passed);
      };

      // call のために足した行は、プログラムからは実行されない
      assert.deepEqual(
        one(
          "noend",
          "10 S=0:GOTO 100\n20 S=S+1:RETURN\n100 GOSUB 20\n110 PRINT S\n",
          { expect: { variables: { S: 1 } } },
          { call: 20, variables: { S: 4 }, expect: { variables: { S: 5 } } },
        ),
        [true, true],
      );

      // エラーは、プログラムが描いた文字の横に出ても見つける。似た文字はエラーにしない
      assert.deepEqual(
        one(
          "drawn",
          '10 CLS:LOCATE 0,1:PRINT "HP 100 LEVEL 5 ENEMY 33 GOLD 1234 XYZ":LOCATE 0,1\n20 A=1/0\n',
          { expect: { state: "ended" } },
          { expect: { error: "Division by Zero in 20" } },
        ),
        [false, true],
      );
      assert.deepEqual(one("like", '10 CLS:PRINT "Verify error in 10":END\n', { expect: { state: "ended" } }), [true]);

      // 入れられない変数（範囲の外の数、予約語を含む名前、ない要素）は失敗にする。カナ、引用符、制御文字は入れられる
      assert.deepEqual(
        one(
          "vars",
          "10 END\n100 REM\n110 S=0:IF X=10 THEN S=1\n120 RETURN\n",
          { call: 100, variables: { X: 1e100 }, expect: {} },
          { call: 100, variables: { TOTAL: 99 } },
          { call: 100, variables: { "P(30)": 7 } },
          {
            call: 100,
            variables: { C$: 'ｱ"\u000eb', X: -1.5 },
            expect: { variables: { C$: 'ｱ"\u000eb', X: -1.5, S: 0 } },
          },
        ),
        [false, false, false, true],
      );

      // 暴走と、戻ってこないサブルーチン
      assert.deepEqual(
        one(
          "crash",
          "10 CALL &HBEC00\n100 GOTO 100\n",
          { memory: { "&HBEC00": [0x9f, 6] }, maxCycles: 7680000, expect: {} },
          { call: 100, maxCycles: 768000 },
        ),
        [false, false],
      );

      // サブルーチンの中でプログラムが終わるもの、処理して表示しただけのエラー、機械語のプログラムの暴走
      assert.deepEqual(one("ends", "10 END\n100 END\n200 RETURN\n", { call: 100 }, { call: 200 }), [false, true]);
      assert.deepEqual(
        one("shown", '10 ON ERROR GOTO 30\n20 A=1/0\n30 CLS:PRINT "Division by Zero in";ERL:END\n', {
          expect: { state: "ended" },
        }),
        [true],
      );
      put("one/c.asm", "        ORG $BE000\nstart:  RC\n        RET\n");
      put(
        "one/c.e500test.json",
        JSON.stringify({ program: "c.asm", tests: [{ name: "crash", basic: "CALL &HBE000" }] }),
      );
      assert.equal(json(e500("test", "one/c.e500test.json", "--json")).failed, 1);

      // X: ドライブの中身は、テストごとにもとに戻る
      assert.deepEqual(
        one(
          "disk",
          '10 OPEN "X:T.DAT" FOR APPEND AS #1:PRINT #1,"A":CLOSE\n20 N=0:OPEN "X:T.DAT" FOR INPUT AS #1\n30 IF EOF 1 THEN 50\n40 INPUT #1,A$:N=N+1:GOTO 30\n50 CLOSE:END\n',
          { expect: { variables: { N: 1 } } },
          { expect: { variables: { N: 1 } } },
        ),
        [true, true],
      );

      // INPUT への答えは、大文字小文字も書いたとおりに打つ
      assert.deepEqual(
        one(
          "type",
          '10 INPUT "N=";N$\n',
          { type: "Hello World\n", expect: { variables: { N$: "Hello World" } } },
          { type: "ｱ\n" },
        ),
        [true, false],
      );

      // ソースに誤りがあるとき
      put("bas/p.bas", "10 PRNT 1\n");
      assert.match(json(e500("test", "bas", "--json")).tests[0].messages[0], /PRNT/);

      // 動かせないテストファイルは、そのファイルの失敗とし、コマンド全体の失敗にはしない
      put("tests/none.e500test.json", `{ "program": "gone.asm", "tests": [ { "name": "x", "call": "y" } ] }`);
      put("tests/empty.e500test.json", `{ "program": "in.asm", "tests": [] }`);
      for (const name of ["none", "empty"]) {
        const result = json(e500("test", `tests/${name}.e500test.json`, "--json"));
        assert.deepEqual([result.passed, result.failed], [0, 1], name);
      }
    });
  },
);
