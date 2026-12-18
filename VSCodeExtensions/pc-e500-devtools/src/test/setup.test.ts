// 「セットアップの確認」（src/setup）を確かめる。道具とエミュレータの探し方と、足りないものの言い方。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { Check, checkSetup, Settings, summary, Tools } from "../setup/check";
import {
  assemblerInWorkspace,
  assemblerOnPath,
  emulatorByItself,
  emulatorInWorkspace,
  emulatorOnPath,
  hasRuntime,
  inEmulatorFolder,
  pathFolders,
  Places,
} from "../setup/find";

/** テストのファイルを置く一時フォルダ。 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "e500setup-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** 作ったフォルダの数（名前に使う）。 */
let count = 0;

/**
 * 空のフォルダを作る。
 * @returns フォルダの絶対パス。
 */
const folder = (): string => {
  const created = path.join(root, `d${count++}`);
  fs.mkdirSync(created);
  return created;
};

/**
 * ファイルを書く。途中のフォルダも作る。
 * @param file ファイルの絶対パス。
 * @param data 中身。
 * @returns file と同じ。
 */
const put = (file: string, data: string | Buffer = "x"): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};

/**
 * エミュレータのフォルダの代わりを作る（コア、ROM 2 つ、X: のフォルダ）。
 * @param withDebugger デバッグの関数があるコアにするか。コアにあるかは、ファイルの中の関数の名前で見分けられる。
 * @returns フォルダの絶対パス。
 */
const emulator = (withDebugger = true): string => {
  const created = folder();
  put(path.join(created, "bin", "e500core.dll"), withDebugger ? "..e500_debug_run.." : "..e500_run..");
  put(path.join(created, "app", "rom", "PC-E650(8.5).ROM"), Buffer.alloc(384 * 1024));
  put(path.join(created, "app", "rom", "PC-E500(7.2).ROM"), Buffer.alloc(256 * 1024));
  fs.mkdirSync(path.join(created, "app", "drive-x"));
  return created;
};

/**
 * フォルダを並べて、Windows の PATH の形にする。
 * @param dirs フォルダ。
 * @returns ; で区切った文字列。
 */
const pathOf = (...dirs: string[]): string => dirs.join(";");

/**
 * 探す場所を作る。
 * @param given 既定（Windows、空の PATH、ワークスペースなし）と変える項目。
 * @returns 探す場所。
 */
const places = (given: Partial<Places> = {}): Places => ({ path: "", platform: "win32", workspace: [], ...given });

/** 調べるための外のコマンドの代わり。どれも、うまくいったときの答えを返す。 */
const tools: Tools = {
  assemblerVersion: () => Promise.resolve("e500asm 0.2.0"),
  runtimes: () => Promise.resolve("Microsoft.NETCore.App 8.0.32 [C:\\x]\nMicrosoft.NETCore.App 10.0.13 [C:\\x]\n"),
  start: () => Promise.resolve({ romVersion: "7.2", romKB: 256, internalKB: 32, ms: 5 }),
};

/**
 * 拡張機能の設定を作る。
 * @param given 空（既定）と変える項目。
 * @returns 設定。
 */
const settings = (given: Partial<Settings> = {}): Settings => ({
  assembler: "",
  emulator: "",
  core: "",
  rom: "",
  server: "",
  disk: "",
  ram: 32,
  ownServer: put(path.join(root, "own", "e500dbg.exe")),
  ...given,
});

/**
 * 項目ごとの結果だけを取り出す。
 * @param checks 確認の結果。
 * @returns 項目の id と結果。
 */
const states = (checks: Check[]): Record<string, string> => Object.fromEntries(checks.map(c => [c.id, c.state]));

/**
 * 1 つの項目を取り出す。
 * @param checks 確認の結果。
 * @param id 項目の id（必ずあるもの）。
 * @returns その項目。
 */
const byId = (checks: Check[], id: string): Check => checks.find(c => c.id === id)!;

// 探す順番、フォルダの中の見分け、結果のまとめ
describe("setup check", () => {
  it("looks on PATH, in quotes and order, not in relative folders", () => {
    const folderA = folder();
    const folderB = folder();
    const first = put(path.join(folderA, "e500asm.cmd"));
    const second = put(path.join(folderB, "e500asm.exe"));

    assert.equal(assemblerOnPath(places({ path: pathOf("", ".", `"${folderA}"`, folderB) })), first);
    assert.equal(assemblerOnPath(places({ path: pathOf(folderB, folderA) })), second);
    assert.equal(assemblerOnPath(places({ path: pathOf("relative", folder()) })), undefined);
    assert.deepEqual(pathFolders(places({ path: pathOf("x", ` ${folderA} `, "..\\y") })), [folderA]);

    const emulatorFolder = emulator();
    assert.equal(
      emulatorOnPath(places({ path: pathOf(folderA, path.join(emulatorFolder, "bin")) })),
      path.join(emulatorFolder, "bin"),
    );
  });

  it("finds what a folder of the emulator has", () => {
    const emulatorFolder = emulator();
    const found = inEmulatorFolder(emulatorFolder, { platform: "win32" });
    assert.equal(found.core, path.join(emulatorFolder, "bin", "e500core.dll"));
    assert.equal(path.basename(found.rom!), "PC-E500(7.2).ROM");
    assert.equal(found.disk, path.join(emulatorFolder, "app", "drive-x"));

    // デバッグの関数があるコアを選ぶ（先に見つかるものになくても）
    const both = emulator(false);
    put(path.join(both, "app", "e500core.dll"), "e500_debug_run");
    assert.equal(inEmulatorFolder(both, { platform: "win32" }).core, path.join(both, "app", "e500core.dll"));

    // インストールしたもの: ROM は利用者のデータのフォルダにある
    const local = folder();
    const programs = folder();
    const installed = path.join(programs, "PockeComE500");
    put(path.join(installed, "e500core.dll"), "e500_debug_run");
    put(path.join(installed, "PockeComE500.installed"));

    const rom = put(path.join(local, "PockeComE500", "rom", "A.ROM"));
    assert.equal(inEmulatorFolder(installed, { platform: "win32", localAppData: local }).rom, rom);
    assert.equal(emulatorByItself(places({ programFiles: programs })), installed);
    assert.equal(emulatorByItself(places({ programFiles: folder() })), undefined);

    // macOS と Linux では、コアは OS ごとの名前のライブラリ。.deb で入れたときの ROM も、利用者のフォルダにある
    const mac = folder();
    const dylib = put(path.join(mac, "libe500core.dylib"), "e500_debug_run");
    const macRom = put(path.join(mac, "rom", "B.ROM"));
    assert.deepEqual(
      [inEmulatorFolder(mac, { platform: "darwin" }).core, inEmulatorFolder(mac, { platform: "darwin" }).rom],
      [dylib, macRom],
    );

    // .deb で入れたもの
    const deb = folder();
    const so = put(path.join(deb, "libe500core.so"), "e500_debug_run");
    put(path.join(deb, "PockeComE500.installed"));
    assert.deepEqual(
      [
        inEmulatorFolder(deb, { platform: "linux", localAppData: local }).core,
        inEmulatorFolder(deb, { platform: "linux", localAppData: local }).rom,
      ],
      [so, rom],
    );
  });

  it("says everything is there", async () => {
    const emulatorFolder = emulator();
    const tool = put(path.join(folder(), "e500asm.exe"));
    const checks = await checkSetup(settings({ emulator: emulatorFolder, assembler: tool }), places(), tools);
    assert.deepEqual(new Set(Object.values(states(checks))), new Set(["ok"]), JSON.stringify(checks));
    assert.equal(summary(checks).state, "ok");
    assert.ok(byId(checks, "assembler").lines.some(l => l.includes("0.2.0")));
    assert.ok(byId(checks, "start").lines[0].includes("7.2"));
  });

  it("uses PATH when the settings are empty, and says where", async () => {
    const emulatorFolder = emulator();
    const dir = folder();
    const tool = put(path.join(dir, "e500asm.exe"));
    const onPath = path.join(emulatorFolder, "bin");
    const checks = await checkSetup(settings(), places({ path: pathOf(dir, onPath) }), tools);
    assert.equal(summary(checks).state, "ok", JSON.stringify(checks));
    assert.ok(byId(checks, "assembler").lines.includes(`PATH: ${tool}`));
    assert.ok(byId(checks, "folder").lines.includes(`PATH: ${onPath}`));
  });

  it("asks for nothing that is not needed, and suggests what the workspace has", async () => {
    // 開いているフォルダの中に、道具もエミュレータもある
    const work = folder();
    const tool = put(path.join(work, "Assembler", "app", "e500asm.exe"));
    put(path.join(work, "Emulator", "bin", "e500core.dll"), "e500_debug_run");
    put(path.join(work, "Emulator", "rom", "A.ROM"), Buffer.alloc(256 * 1024));
    const where = places({ workspace: [work] });
    assert.equal(assemblerInWorkspace(where), tool);
    assert.equal(emulatorInWorkspace(where), path.join(work, "Emulator"));

    // 設定が空なら、見つけたものを勧める。アセンブラはなくてもよいので info、エミュレータは error
    const checks = await checkSetup(settings(), where, tools);
    assert.equal(byId(checks, "assembler").state, "info");
    assert.deepEqual(byId(checks, "assembler").fixes[0], {
      kind: "use",
      setting: "pcE500.asm.assemblerPath",
      value: tool,
      label: "これを設定に入れる",
    });
    assert.equal(byId(checks, "folder").state, "error");
    assert.ok(byId(checks, "folder").fixes.some(f => f.kind === "use" && f.value === path.join(work, "Emulator")));
    assert.equal(byId(checks, "start").state, "info");
    assert.equal(summary(checks).state, "error");
  });

  it("says what is wrong", async () => {
    // すべてが間違っているとき
    const old = emulator(false);
    const good = emulator();
    const checks = await checkSetup(
      settings({
        emulator: old,
        assembler: path.join(root, "none.exe"),
        rom: put(path.join(root, "short.rom"), Buffer.alloc(1000)),
        disk: path.join(root, "none"),
      }),
      places({ path: path.join(good, "bin") }),
      {
        ...tools,
        runtimes: () => Promise.resolve("Microsoft.NETCore.App 8.0.1 [x]"),
        start: () => Promise.reject(new Error("no such function\nmore")),
      },
    );

    assert.deepEqual(states(checks), {
      builtin: "ok",
      assembler: "error",
      folder: "ok",
      core: "error",
      rom: "error",
      server: "ok",
      runtime: "error",
      disk: "error",
      start: "error",
    });

    // デバッグの関数があるエミュレータが PATH にあれば、それを勧める
    assert.ok(byId(checks, "folder").fixes.some(f => f.kind === "use" && f.value === path.join(good, "bin")));
    assert.deepEqual(byId(checks, "start").lines, ["no such function"]);

    // 設定したフォルダがなく、.NET も入っていないとき
    const gone = await checkSetup(
      settings({ emulator: path.join(root, "gone"), ownServer: path.join(root, "none.exe") }),
      places(),
      { ...tools, runtimes: () => Promise.reject(new Error("ENOENT")) },
    );
    assert.deepEqual(states(gone), {
      builtin: "ok",
      assembler: "info",
      folder: "error",
      core: "error",
      rom: "error",
      server: "error",
      runtime: "error",
      disk: "info",
      start: "info",
    });

    // e500asm が動かないとき
    const broken = await checkSetup(settings({ assembler: put(path.join(root, "bad.exe")) }), places(), {
      ...tools,
      assemblerVersion: () => Promise.reject(new Error("bad")),
    });
    assert.equal(byId(broken, "assembler").state, "error");

    // エミュレータの動かない組み合わせでは、起動を試さない
    const linux = await checkSetup(settings({ emulator: good }), places({ platform: "linux" }), tools);
    assert.equal(byId(linux, "platform").state, "error");
    assert.ok(!linux.some(c => c.id === "start"));
  });

  it("reads the list of runtimes", () => {
    assert.ok(hasRuntime("Microsoft.AspNetCore.App 10.0.1 [x]\r\nMicrosoft.NETCore.App 10.0.13 [x]\r\n"));
    assert.ok(!hasRuntime("Microsoft.AspNetCore.App 10.0.1 [x]\nMicrosoft.NETCore.App 8.0.13 [x]"));
  });
});
