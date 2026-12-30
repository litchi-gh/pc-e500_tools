#!/usr/bin/env node
// コマンド e500（bin/e500、bin/e500.cmd）。拡張のすることを、コマンドの行から使えるようにする。
// F5 を押せないもの（スクリプト、Claude Code や Codex など）のためのもの。
//
// 終了コード: 0 は成功、1 はプログラムの間違いかテストの失敗、2 はコマンドの書き方の間違いか、必要なものがないとき。
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { AsmHost, AsmResult, assemble, lintAsm } from "../asm/assembler";
import { disassemble, DisassemblyError, isSaveM, readImage } from "../asm/disassembler";
import { LintIssue } from "../core";
import { pcE500Dialect } from "../dialects/pcE500";
import { driveName, encodeSource } from "../emu/basic";
import { BasicSession } from "../emu/basicSession";
import { BasicWatch } from "../emu/basicState";
import { EmulatorClient, Registers } from "../emu/client";
import { basicCall, loadProgram, MachineConfig, startMachine } from "../emu/prepare";
import { hex5, parseNumber, Program } from "../emu/program";
import { parseTestFile, runTests, TestResult, testTarget } from "../emu/testfile";
import { L, setLanguage } from "../l10n";
import { lint } from "../linter/parser";
import { basicLines, binName, isProgramName, loadMFile, loadMOrigin, sharesName } from "../project/loadM";
import { templates } from "../project/templates";
import { samePath } from "../samePath";
import { lookup, words } from "./lookup";
import {
  addressOption,
  Arguments,
  defines,
  expressionValue,
  extensionRoot,
  find,
  last,
  machine,
  numberOption,
  parseArguments,
  UsageError,
} from "./options";
import { lcdPng } from "./png";
import { intelHex, listingText, symbolText } from "./output";
import * as os from "node:os";
import { guideText, guideTopics, installSkill, installStub } from "./skill";

/** 1 秒あたりの CPU のサイクル数。 */
const HZ = 768000;

/**
 * 結果を標準出力に 1 行出す。
 * @param text 出す文。
 */
const print = (text = ""): void => {
  process.stdout.write(text + "\n");
};

/**
 * 間違いや経過を標準エラー出力に 1 行出す。--json のときも、標準出力に混ざらない。
 * @param text 出す文。
 */
const note = (text: string): void => {
  process.stderr.write(text + "\n");
};

/** アセンブラが INCLUDE、INCBIN のファイルを読む方法。読めなければ undefined を返し、アセンブラが間違いとして出す。 */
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

/** エミュレータを動かすコマンドに共通のオプション。 */
const MACHINE = ["emulator", "rom", "ram", "core", "server"];
/** アセンブルするコマンドに共通のオプション。 */
const ASM = ["include", "define"];

/** e500 のコマンド 1 つ。 */
interface Command {
  /** 受け付けるオプションの長い名前。 */
  options: string[];
  /**
   * コマンドを実行する。
   * @param args コマンドの名前より後の引数。
   * @returns 終了コード。
   */
  run: (args: Arguments) => Promise<number> | number;
  /** 使い方の 1 行（e500 より後）。 */
  usage: string;
}

/** コマンドの名前と中身。使い方には、この順に並ぶ。 */
const COMMANDS: Record<string, Command> = {
  asm: {
    options: ["out", "format", "listing", "symbols", "org", "fill", ...ASM],
    run: asmCommand,
    usage:
      "asm FILE.asm [-o FILE] [-f bin|hex|ce140f] [-l LISTING] [-s SYMBOLS] [--org ADDRESS] [--fill N] [-I FOLDER] [-D NAME=VALUE]",
  },
  dis: {
    options: ["out", "format", "org", "force", "no-labels", "no-addresses", "no-bytes"],
    run: disCommand,
    usage:
      "dis FILE [-f raw|ce140f] [--org ADDRESS] [-o FILE.asm] [--force] [--no-labels] [--no-addresses] [--no-bytes]",
  },
  lint: { options: ["json", ...ASM], run: lintCommand, usage: "lint FILE|FOLDER..." },
  test: {
    options: ["json", "only", ...MACHINE, ...ASM],
    run: testCommand,
    usage: "test FILE|FOLDER... [--only NAME]",
  },
  run: {
    options: [
      "json",
      "seconds",
      "keys",
      "type",
      "type-file",
      "basic",
      "basic-file",
      "call",
      "png",
      "memory",
      "no-screen",
      ...MACHINE,
      ...ASM,
    ],
    run: runCommand,
    usage:
      "run FILE.asm|FILE.bas [--seconds N] [--keys A,B,wait:1] [--type TEXT|--type-file FILE] [--basic LINE|--basic-file FILE] [--png FILE] [--memory ADDRESS:LENGTH|(NAME):LENGTH]",
  },
  bin: {
    options: ["json", "out", "force", "ram", ...ASM],
    run: binCommand,
    usage: "bin FILE.asm|FILE.bas [-o FILE] [--force]",
  },
  help: { options: ["json"], run: helpCommand, usage: "help WORD..." },
  new: {
    options: ["force", "kind"],
    run: newCommand,
    usage: "new [KIND] NAME [FOLDER] [--kind basicapp|basicgame|app|game|screen|text|routine|minimal]",
  },
  skill: { options: ["force"], run: skillCommand, usage: "skill [FOLDER]" },
  setup: { options: ["force", "home"], run: setupCommand, usage: "setup [--force]" },
  guide: { options: [], run: guideCommand, usage: "guide [TOPIC]" },
  check: { options: ["json", ...MACHINE], run: checkCommand, usage: "check" },
};

/**
 * ソースなどの文字のファイルを読む。
 * @param file ファイルのパス。
 * @returns 中身（UTF-8）。先頭の BOM は除く。
 * @throws {UsageError} 読めないとき。.e500 のとき。
 */
const read = (file: string): string => {
  // .e500 は PC-E500 エミュレータの保存の形。0.4.1 までは BASIC のソースだったので、名前の変え方を出す。
  if (/\.e500$/i.test(file)) {
    throw new UsageError(
      L(
        `.e500 は BASIC のソースに使えなくなりました。.bas に名前を変えてください: ${file}`,
        `.e500 is no longer a BASIC source. Rename it to .bas: ${file}`,
      ),
    );
  }
  try {
    return fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    throw new UsageError(L(`ファイルを読めません: ${file}`, `Cannot read the file: ${file}`));
  }
};

/**
 * アセンブルの設定を、--include と --define から作る。拡張の inc フォルダは最後に探す。
 * @param args 分けた引数。
 * @returns アセンブラに渡す設定。
 * @throws {UsageError} --define の書き方が違うとき。
 */
const asmOptions = (
  args: Arguments,
): { host: AsmHost; includeDirectories: string[]; defines: Record<string, number> } => ({
  host,
  includeDirectories: [
    ...(args.options.get("include") ?? []).map(d => path.resolve(d)),
    path.join(extensionRoot, "inc"),
  ],
  defines: defines(args),
});

/**
 * 名指しされたファイルと、名指しされたフォルダの中のファイルを集める。
 * フォルダの中では、node_modules、.git、.vscode、out を見ない。
 * @param names ファイルかフォルダ。
 * @param wanted フォルダの中から選ぶファイルの名前。名指しされたファイルには使わない。
 * @returns ファイルのパス。フォルダの中は名前の順。
 * @throws {UsageError} 名指しされたものがないとき。
 */
function files(names: readonly string[], wanted: RegExp): string[] {
  const found: string[] = [];
  /**
   * フォルダの中を、下のフォルダまで調べる。
   * @param folder 調べるフォルダ。
   */
  const walk = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!/^(node_modules|\.git|\.vscode|out)$/.test(entry.name)) walk(file);
      } else if (wanted.test(entry.name)) {
        found.push(file);
      }
    }
  };
  for (const name of names) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(name);
    } catch {
      throw new UsageError(L(`ありません: ${name}`, `Not found: ${name}`));
    }
    if (stat.isDirectory()) {
      walk(name);
    } else {
      found.push(name);
    }
  }
  return found;
}

/**
 * BASIC のソースか。拡張子で見分ける。
 * @param file ファイルのパス。
 * @returns BASIC なら true。ほかはアセンブリとして扱う。
 */
const isBasic = (file: string): boolean => /\.(bas|basic)$/i.test(file);

// --- asm, dis ----------------------------------------------------------------

/**
 * 出力がプログラムの材料（ソース、INCLUDE、INCBIN）を上書きしないか確かめる。
 * @param targets 出力のファイル。
 * @param sources 材料のファイル。
 * @throws {UsageError} 上書きになるとき。
 */
function keepSources(targets: readonly string[], sources: readonly string[]): void {
  const overwritten = targets.find(t => sources.some(s => samePath(s, t)));
  if (overwritten) {
    throw new UsageError(
      L(
        `プログラムが使うファイルを上書きします: ${overwritten}（-o で別の名前にしてください）`,
        `Would overwrite a file the program uses: ${overwritten} (name another with -o)`,
      ),
    );
  }
}

/**
 * ファイルをまとめて書く。いったん隣に .tmp で全部書き、そろってから名前を変える。
 * 本体（並びの先頭）は最後に置き換えるので、ほかを置き換えられなければ、本体は前のまま残る。
 * @param outputs [書くファイル, 中身] の並び。先頭が本体。フォルダがなければ作る。
 * @throws {UsageError} 出力がフォルダのとき。書けないときは、そのエラーをそのまま投げる。
 */
function writeAll(outputs: ReadonlyArray<readonly [string, string | Uint8Array]>): void {
  // [一時ファイル, 書くファイル]。
  const staged: Array<[string, string]> = [];
  try {
    for (const [target, data] of outputs) {
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        throw new UsageError(L(`出力がフォルダです: ${target}`, `The output is a folder: ${target}`));
      }
      fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
      // NUL や /dev/null などのデバイスには、名前の変更で置き換えずに、直接書く。
      const device = process.platform === "win32" && /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(path.basename(target));
      if (device || (fs.existsSync(target) && !fs.statSync(target).isFile())) {
        fs.writeFileSync(device ? "\\\\.\\" + path.basename(target) : target, data);
        continue;
      }
      const temp = `${path.resolve(target)}.${process.pid}-${staged.length}.tmp`;
      staged.push([temp, target]);
      fs.writeFileSync(temp, data);
    }
    for (const [temp, target] of [...staged].reverse()) {
      try {
        fs.renameSync(temp, target);
      } catch (error) {
        throw new Error(
          L(`${target} を書けません: `, `Cannot write ${target}: `) +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  } finally {
    for (const [temp] of staged) fs.rmSync(temp, { force: true });
  }
}

/**
 * 置き換える前のファイルを「名前.bak」に写す。書けないファイルなら、.bak を書く前に止める。
 * 前の .bak が読み取り専用なら、自分が書ける権限だけを足してから上書きする（ほかの人の権限は変えない）。
 * @param file 置き換えるファイル。
 * @throws {UsageError} ファイルが読み取り専用のとき。
 */
function keepBackup(file: string): void {
  try {
    fs.accessSync(file, fs.constants.W_OK);
  } catch {
    throw new UsageError(
      L(`${file} は読み取り専用なので置き換えられません。`, `${file} is read-only and cannot be replaced.`),
    );
  }
  const backup = file + ".bak";
  if (fs.existsSync(backup)) fs.chmodSync(backup, fs.statSync(backup).mode | 0o200);
  fs.copyFileSync(file, backup);
}

/**
 * e500 asm: ソースをアセンブルして、機械語（とリスト、シンボル）のファイルを書く。
 * @param args 引数。語はソース 1 つ。
 * @returns 終了コード。ソースに間違いがあれば 1。
 * @throws {UsageError} 引数の間違い。
 */
function asmCommand(args: Arguments): number {
  if (args.words.length !== 1) throw new UsageError(L("ファイルを 1 つ指定してください。", "Name one file."));
  const file = args.words[0];

  // オプションを確かめる。
  const format = last(args, "format") ?? "bin";
  const fill = last(args, "fill") === undefined ? 0 : expressionValue(last(args, "fill")!, "--fill");
  if (!["bin", "hex", "ce140f"].includes(format)) {
    throw new UsageError(L("--format は bin、hex、ce140f のどれかです。", "--format is bin, hex or ce140f."));
  }
  if (!Number.isInteger(fill) || fill < 0 || fill > 255) {
    throw new UsageError(L("--fill は 0〜255 です。", "--fill is 0 to 255."));
  }
  const out = last(args, "out") ?? file.replace(/\.[^./\\]*$/, "") + ({ bin: ".bin", hex: ".hex" }[format] ?? ".BIN");
  const targets = [out, last(args, "listing"), last(args, "symbols")].filter((t): t is string => t !== undefined);
  if (targets.some((t, i) => targets.some((u, k) => k !== i && samePath(t, u)))) {
    throw new UsageError(
      L(
        "出力、リスト、シンボルは別のファイルにしてください。",
        "Output, listing and symbols must have different paths.",
      ),
    );
  }

  const result = assemble(read(file), {
    filePath: path.resolve(file),
    ...asmOptions(args),
    origin: addressOption(args, "org"),
    fill,
  });
  const errors = result.issues.filter(i => i.severity === "error");
  if (errors.length > 0) {
    for (const i of errors) note(`${file}:${i.range.line + 1}:${i.range.start + 1}: ${i.code}: ${i.message}`);
    return 1;
  }
  keepSources(targets, result.inputFiles);

  // 全部の中身を用意してから、まとめて書く。
  const listing = last(args, "listing");
  const symbols = last(args, "symbols");
  if (format === "ce140f" && result.origin + result.binary.length > 0x100000) {
    note(L("プログラムが FFFFFh を越えます。", "The program runs past FFFFFh."));
    return 1;
  }
  const outputs: Array<[string, string | Uint8Array]> = [[out, assembledFile(format, result)]];
  if (listing !== undefined) {
    outputs.push([listing, listingText(result, f => (samePath(f, file) ? read(file) : read(f)))]);
  }
  if (symbols !== undefined) outputs.push([symbols, symbolText(result)]);
  writeAll(outputs);
  print(`OK: ${result.binary.length} bytes, origin=${hex5(result.origin)}h -> ${path.resolve(out)}`);
  return 0;
}

/**
 * アセンブルした機械語を、ファイルの形式にする。
 * @param format 形式（bin、hex、ce140f）。
 * @param result アセンブルの結果。
 * @returns ファイルの中身。ce140f は LOAD M で読める形。
 */
function assembledFile(format: string, result: AsmResult): string | Uint8Array {
  if (format === "bin") return result.binary;
  if (format === "hex") return intelHex(result.origin, result.binary);
  return loadMFile(result.origin, result.binary, result.run);
}

/**
 * e500 dis: 機械語のファイルを逆アセンブルして、ソースを書く。
 * @param args 引数。語は機械語のファイル 1 つ。
 * @returns 終了コード。逆アセンブルできないファイルなら 1。
 * @throws {UsageError} 引数の間違いか、上書きしてはいけないファイルがあるとき。
 */
function disCommand(args: Arguments): number {
  if (args.words.length !== 1) throw new UsageError(L("ファイルを 1 つ指定してください。", "Name one file."));
  const file = args.words[0];
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch {
    throw new UsageError(L(`ファイルを読めません: ${file}`, `Cannot read the file: ${file}`));
  }

  // 形式。指定がなければ、SAVE M のヘッダーがあるかどうかで決める。save-m は ce140f の別名。
  const givenFormat = last(args, "format")?.toLowerCase();
  if (givenFormat !== undefined && !["raw", "ce140f", "save-m"].includes(givenFormat)) {
    throw new UsageError(L("--format は raw か ce140f です。", "--format is raw or ce140f."));
  }
  const hasHeader = givenFormat === undefined ? isSaveM(data) : givenFormat !== "raw";
  const format = hasHeader ? "ce140f" : "raw";

  const out = last(args, "out") ?? file.replace(/\.[^./\\]*$/, "") + ".asm";
  if (samePath(out, file)) {
    throw new UsageError(
      L("入力を上書きします。-o で出力を指定してください。", "Would overwrite the input: name the output with -o."),
    );
  }
  // hello.asm から作った HELLO.BIN は、既定の名前では hello.asm に戻る。元のソースを消さないよう、
  // 逆アセンブラが書いたものでなければ止まる。
  if (
    last(args, "out") === undefined &&
    last(args, "force") === undefined &&
    fs.existsSync(out) &&
    !read(out).startsWith("; Generated by e500dasm")
  ) {
    throw new UsageError(
      L(
        `${out} は逆アセンブラの出力ではないので上書きしません。-o で別の名前にするか、--force を付けてください。`,
        `${out} was not written by the disassembler. Name the output with -o, or replace it with --force.`,
      ),
    );
  }

  /**
   * 出力に入れる部分か。
   * @param name 部分の名前（labels、addresses、bytes）。
   * @returns --no-名前 が付いていなければ true。
   */
  const enabled = (name: string): boolean => last(args, `no-${name}`) === undefined;
  try {
    const result = disassemble(readImage(data, format, addressOption(args, "org")), {
      labels: enabled("labels"),
      addresses: enabled("addresses"),
      bytes: enabled("bytes"),
    });
    // 逆アセンブラの出力に書き足した注釈が消えないよう、前のファイルを .bak に残す（e500dasm と同じ）。
    if (fs.existsSync(out) && fs.statSync(out).isFile()) keepBackup(out);
    writeAll([[out, result.source]]);
    print(
      `OK: ${result.image.payload.length} bytes, origin=${hex5(result.image.origin)}h, ${result.instructions} instructions, ${result.dataBytes} DB bytes -> ${path.resolve(out)}`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof DisassemblyError)) throw error;
    note(error.message);
    return 1;
  }
}

// --- lint -------------------------------------------------------------------

/**
 * ソースを調べる。
 * @param file BASIC かアセンブリのソース。
 * @param args 引数（アセンブリの --include、--define）。
 * @returns 見つけた問題。行と桁は 0 から。
 * @throws {UsageError} ファイルを読めないとき。
 */
function issuesOf(file: string, args: Arguments): LintIssue[] {
  const text = read(file);
  return isBasic(file)
    ? lint(text, pcE500Dialect, { requireLineNumbers: true, checkMissingTargets: true })
    : lintAsm(text, { filePath: path.resolve(file), ...asmOptions(args) });
}

/**
 * e500 lint: ソースを調べて、見つけた問題を出す。
 * @param args 引数。語はファイルかフォルダ。
 * @returns 終了コード。エラーがあれば 1（警告だけなら 0）。
 * @throws {UsageError} 引数の間違い。
 */
function lintCommand(args: Arguments): number {
  if (args.words.length === 0) throw new UsageError(L("ファイルを指定してください。", "Name a file."));
  // .inc はプログラムの部品なので、フォルダの中では、プログラムそのものだけを見る。
  const sources = files(args.words, /\.(asm|e500asm|bas|basic)$/i);
  const found = sources.flatMap(f =>
    issuesOf(f, args).map(i => ({
      file: f,
      line: i.range.line + 1,
      column: i.range.start + 1,
      severity: i.severity,
      code: i.code,
      message: i.message,
    })),
  );
  const errors = found.filter(i => i.severity === "error").length;
  if (last(args, "json") !== undefined) {
    print(JSON.stringify({ files: sources.length, errors, issues: found }, undefined, 1));
  } else {
    for (const i of found) print(`${i.file}:${i.line}:${i.column}: ${i.severity} ${i.code}: ${i.message}`);
    print(
      L(
        `${sources.length} ファイル、エラー ${errors} 件、そのほか ${found.length - errors} 件`,
        `${sources.length} files, ${errors} errors, ${found.length - errors} others`,
      ),
    );
  }
  return errors > 0 ? 1 : 0;
}

// --- test -------------------------------------------------------------------

/** e500 test で、どのテストのファイルにも共通のもの。 */
interface TestRun {
  /** 引数（アセンブリの --include、--define）。 */
  readonly args: Arguments;
  /** エミュレータの場所と大きさ。 */
  readonly config: MachineConfig;
  /** 結果を最後に JSON で出すか。出すなら途中では何も出さない。 */
  readonly json: boolean;
  /** --only で選ばれたテストの名前。なければ全部動かす。 */
  readonly only: string[] | undefined;
  /** 結果。動かした順に足していく。 */
  readonly results: Array<TestResult & { file: string }>;
}

/**
 * e500 test: テストのファイル（*.e500test.json）を、エミュレータで動かす。
 * @param args 引数。語はファイルかフォルダ。なければいまのフォルダ。
 * @returns 終了コード。失敗したテストがあれば 1。
 * @throws {UsageError} 引数の間違いか、動かすテストがないとき。
 */
async function testCommand(args: Arguments): Promise<number> {
  const testFiles = files(args.words.length > 0 ? args.words : ["."], /\.e500test\.json$/i);
  if (testFiles.length === 0) {
    throw new UsageError(L("*.e500test.json がありません。", "There is no *.e500test.json."));
  }
  const config = machine(args);
  const json = last(args, "json") !== undefined;
  const only = args.options.get("only");

  const results: TestRun["results"] = [];
  for (const file of testFiles) await runTestFile(file, { args, config, json, only, results });
  if (results.length === 0) {
    throw new UsageError(L("--only の名前のテストがありません。", "There is no test of the name given with --only."));
  }

  const failedCount = results.filter(r => !r.passed).length;
  if (json) {
    print(JSON.stringify({ passed: results.length - failedCount, failed: failedCount, tests: results }, undefined, 1));
  } else {
    print(
      L(
        `成功 ${results.length - failedCount} 件、失敗 ${failedCount} 件`,
        `${results.length - failedCount} passed, ${failedCount} failed`,
      ),
    );
  }
  return failedCount > 0 ? 1 : 0;
}

/**
 * テストのファイル 1 つを、新しく起動したエミュレータで動かし、結果を run.results に足す。
 * ファイルの間違いや起動の失敗も、失敗したテスト 1 件として数える（ほかのファイルのテストは続ける）。
 * @param file テストのファイル。
 * @param run 共通のもの。
 */
async function runTestFile(file: string, run: TestRun): Promise<void> {
  const { args, config, json, only, results } = run;
  /**
   * ファイル全体の失敗を記録する。
   * @param messages 失敗の理由。
   */
  const failed = (messages: string[]): void => {
    results.push({ file, name: path.basename(file), passed: false, messages, durationMs: 0 });
    if (!json) print(`✕ ${file}\n    ${messages.join("\n    ")}`);
  };
  let client: EmulatorClient | undefined;
  try {
    // --only のテストがないファイルは、プログラムも見ずに飛ばす。
    const spec = parseTestFile(read(file));
    if (only && spec.tests.length > 0 && !spec.tests.some(t => only.includes(t.name))) return;

    const source = path.resolve(path.dirname(file), spec.program);
    if (!fs.existsSync(source)) {
      failed([L(`プログラムがありません: ${source}`, `The program is missing: ${source}`)]);
      return;
    }
    const program = testTarget(source, read(source), () => asmOptions(args));
    if (program.errors.length > 0) {
      failed([...program.errors]);
      return;
    }
    if (spec.tests.length === 0) {
      failed([L('テストがありません（"tests" が空）。', 'It has no tests ("tests" is empty).')]);
      return;
    }

    if (!json) print(file);
    client = await startMachine(config);
    await runTests(client, program, spec, {
      folder: path.dirname(file),
      only: only ? new Set(only) : undefined,
      onResult: r => {
        results.push({ ...r, file });
        if (!json) {
          print(
            `  ${r.passed ? "✓" : "✕"} ${r.name}${r.messages.map(m => `\n      ${m.replace(/\n/g, "\n      ")}`).join("")}`,
          );
        }
      },
    });
  } catch (error) {
    failed([error instanceof Error ? error.message : String(error)]);
  } finally {
    client?.dispose();
  }
}

// --- run --------------------------------------------------------------------

/**
 * 本体が忙しくなくなるか、時間が来るまで動かす。1/4 秒ずつ動かして調べる。
 * @param client エミュレータ。
 * @param seconds 動かす時間の上限（秒）。
 * @returns spent は動いた時間（秒）。fault は、未定義命令で止まったときの PC。
 */
async function settle(client: EmulatorClient, seconds: number): Promise<{ spent: number; fault?: number }> {
  let spent = 0;
  while (spent < seconds) {
    const run = await client.run(HZ / 4);
    spent += run.cycles / HZ;
    if (run.reason === "exception") return { spent, fault: run.pc };
    if (!(await client.mode()).busy) break;
  }
  return { spent };
}

/** e500 run で動かしているプログラム。打つ、押す、待つをしながら、止まり方を覚えておく。 */
class RunningProgram {
  /** 未定義命令で止まったときの PC。止まったら、あとの操作はしない。 */
  fault: number | undefined;
  /** 動かした時間（秒）。打っている時間は入らない。 */
  spent = 0;
  /** 最後に終わったプログラムの、BASIC のエラーの文。 */
  error: string | undefined;
  /** プログラムを始めてから、まだ終わりを見ていないか。 */
  private started = true;
  /** 画面から終わり方を読むもの。はじめて要るときに作る。 */
  private watch: BasicWatch | undefined;

  /**
   * @param client プログラムを動かすエミュレータ。
   * @param seconds 終わるのを待つ時間の上限（秒）。
   * @param keys 後で押すキー。ON/BRK があれば、Break をエラーとみなさない。
   */
  constructor(
    private readonly client: EmulatorClient,
    private readonly seconds: number,
    private readonly keys: readonly string[],
  ) {}

  /**
   * プログラムが終わっていれば、画面に出ているエラーを覚える。
   * 後から押すキーで画面が変わるので、終わるたびに調べる。
   */
  private async look(): Promise<void> {
    if (this.fault !== undefined) return;
    this.watch ??= await BasicWatch.create(this.client);
    const now = await this.watch.look(this.keys.some(k => /^ON\/BRK$/i.test(k)));
    if (now.state === "running") {
      this.started = true;
      return;
    }
    if (!this.started || now.state === "menu") return;
    this.started = false;
    this.error = now.error;
  }

  /**
   * 文字をキーで打つ。キーにない文字は省いて、そのことを知らせる。
   * @param text 打つ文字。改行は ENTER。
   */
  async type(text: string): Promise<void> {
    const typed = await this.client.type(text);
    if (typed.skipped) {
      note(
        L(
          `キーで入力できない文字を省きました: ${typed.skipped}`,
          `Left out characters that cannot be typed on the keys: ${typed.skipped}`,
        ),
      );
    }
    // 打ち終わるまで（長くて 60 秒）動かし、そのあと 1/20 秒だけ落ち着かせる。
    const run = await this.client.run(HZ * 60, { untilTyped: true, settle: HZ / 20 });
    if (run.reason === "exception") this.fault = run.pc;
  }

  /** プログラムが終わるか、時間が来るまで動かす。 */
  async wait(): Promise<void> {
    if (this.fault !== undefined) return;
    const more = await settle(this.client, this.seconds);
    this.spent += more.spent;
    this.fault = more.fault;
    // エラーの文や、暴走した後のメニューが画面に出るまで、もう少しかかる。
    if (this.fault === undefined && !(await this.client.mode()).busy) {
      const rest = await this.client.run(HZ / 4);
      if (rest.reason === "exception") this.fault = rest.pc;
    }
    await this.look();
  }

  /**
   * 動かした後に、続けて文字を打って待つ（--type）。
   * @param text 打つ文字。改行があれば、BASIC の行や INPUT の答えとして、また動き出すものとみなす。
   */
  async typeAfter(text: string): Promise<void> {
    await this.look();
    this.started = this.started || text.includes("\n");
    await this.type(text);
    await this.wait();
  }

  /**
   * キーを 1 つ押して離すか、wait:秒 なら待つ（--keys）。
   * @param key キーの名前（COMMA はコンマ）か、wait:秒。
   */
  async press(key: string): Promise<void> {
    if (/^ENTER$/i.test(key)) this.started = true;
    const pause = /^wait:([\d.]+)$/i.exec(key);
    const run = pause ? await this.client.run(HZ * Number(pause[1])) : undefined;
    if (!pause) {
      const name = key.toUpperCase() === "COMMA" ? "," : key;
      await this.client.key(name, true);
      await this.client.run(HZ / 5);
      await this.client.key(name, false);
    }
    const after = run ?? (await this.client.run(HZ / 2));
    this.spent += after.cycles / HZ;
    if (after.reason === "exception") this.fault = after.pc;
    await this.look();
  }

  /**
   * 終わり方を判断する前の仕上げ。
   * プロンプトがないときは、エラーか、暴走してメインメニューへ行く途中なので、2 秒ぶん余分に動かす。
   */
  async finish(): Promise<void> {
    if (
      this.fault === undefined &&
      !(await this.client.mode()).busy &&
      !/^\s*>/m.test((await this.client.screen()).text ?? "")
    ) {
      const more = await this.client.run(HZ * 2);
      if (more.reason === "exception") this.fault = more.pc;
    }
  }
}

/** プログラムの終わり方。fault は未定義命令で停止、menu は暴走して BASIC から出たか電源が切れた。 */
type RunState = "fault" | "menu" | "running" | "error" | "ended";

/** e500 run の結果。 */
interface RunReport {
  /** 終わり方。 */
  readonly state: RunState;
  /** BASIC のエラーの文。 */
  readonly error: string | undefined;
  /** 未定義命令で止まったときの PC。 */
  readonly fault: number | undefined;
  /** 動かした時間（秒）。 */
  readonly spent: number;
  /** 画面の文字（4 行）。 */
  readonly screenText: string;
  /** 最後のレジスタ。off なら電源が切れている。 */
  readonly registers: Registers;
  /** --memory に書かれたものと、その中身（16 進）。 */
  readonly memory: Record<string, string>;
  /** 0 でも空でもない BASIC の変数（名前=値）。機械語では undefined。 */
  readonly variables: string[] | undefined;
  /** 書いた PNG のファイル。 */
  readonly png: string | undefined;
  /** アセンブルしたプログラム。BASIC では undefined。 */
  readonly program: Program | undefined;
}

/**
 * e500 run: プログラムをエミュレータで動かし、終わり方、画面、メモリ、変数を出す。
 * @param args 引数。語はソース 1 つ。
 * @returns 終了コード。終わったか、まだ動いていれば 0。ソースの間違い、エラー、暴走なら 1。
 * @throws {UsageError} 引数の間違い。
 */
async function runCommand(args: Arguments): Promise<number> {
  if (args.words.length !== 1) throw new UsageError(L("ファイルを 1 つ指定してください。", "Name one file."));
  const file = args.words[0];
  const basic = isBasic(file);
  const seconds = numberOption(args, "seconds", 10);
  const json = last(args, "json") !== undefined;

  const mistakes = issuesOf(file, args).filter(i => i.severity === "error");
  if (mistakes.length > 0) {
    printMistakes(file, mistakes, json);
    return 1;
  }

  // コマンドの書き方の間違いは、プログラムを動かす前に言う。
  const png = last(args, "png");
  if (png) preparePng(png, file);
  typedText(args, "type");
  typedText(args, "basic");
  const keys = keysOption(args);
  const memorySpecs = args.options.get("memory") ?? [];
  for (const spec of memorySpecs) {
    if (!/^.+:\d+$|^[^:]+$/.test(spec)) throw memoryError(spec);
  }

  const client = await startMachine(machine(args), note);
  let session: BasicSession | undefined;
  try {
    // プログラムを本体に入れ、C-CE で入力の行を空にしてから、始める行を打つ。
    const run = new RunningProgram(client, seconds, keys);
    let program: Program | undefined;
    if (basic) {
      session = await BasicSession.load(client, path.basename(file), read(file), note);
      await client.tap("C-CE");
      await run.type((typedText(args, "basic") ?? "RUN") + "\n");
    } else {
      program = Program.build(path.resolve(file), read(file), asmOptions(args));
      await loadProgram(client, program, note);
      await client.tap("C-CE");
      await run.type((typedText(args, "basic") ?? `CLS:${basicCall(program.entry(last(args, "call")))}`) + "\n");
    }
    await run.wait();

    // 続けて打つ文字とキー。
    const text = typedText(args, "type");
    if (text !== undefined && run.fault === undefined) await run.typeAfter(text);
    for (const key of keys) {
      if (run.fault !== undefined) break;
      await run.press(key);
    }
    await run.finish();

    // 結果を集める。
    const screen = await client.screen();
    const mode = await client.mode();
    const registers = await client.registers();
    const bits = Buffer.from(screen.pixels, "base64");
    if (png) fs.writeFileSync(png, lcdPng(bits, 4, screen.shade ? Buffer.from(screen.shade, "base64") : undefined));
    const memory = await readMemory(client, program, memorySpecs);
    const variables = session
      ? (await session.variablesAndLetters()).variables
          .filter(v => v.value !== "0" && v.value !== '""')
          .map(v => `${v.name}=${v.value}`)
      : undefined;
    // 暴走すると、メインメニュー（BASIC のどのモードでもない）か、電源の切れる NO MEMORY に行き着く。
    const menu = (!mode.run && !mode.pro) || registers.off || (screen.text ?? "").trim() === "NO MEMORY";
    const state = runState(run, menu, mode.busy);

    const report: RunReport = {
      state,
      error: run.error,
      fault: run.fault,
      spent: run.spent,
      screenText: screen.text ?? "",
      registers,
      memory,
      variables,
      png,
      program,
    };
    if (json) {
      printRunJson(report);
    } else {
      printRun(report, last(args, "no-screen") === undefined);
    }
    return state === "running" || state === "ended" ? 0 : 1;
  } finally {
    session?.dispose();
    client.dispose();
  }
}

/**
 * ソースの間違いを出す。
 * @param file ソース。
 * @param mistakes 見つけた間違い。
 * @param json 標準出力に JSON も出すか。
 */
function printMistakes(file: string, mistakes: readonly LintIssue[], json: boolean): void {
  for (const i of mistakes) note(`${file}:${i.range.line + 1}:${i.range.start + 1}: ${i.code}: ${i.message}`);
  if (!json) return;
  print(
    JSON.stringify(
      {
        state: "mistakes",
        issues: mistakes.map(i => ({
          file,
          line: i.range.line + 1,
          column: i.range.start + 1,
          code: i.code,
          message: i.message,
        })),
      },
      undefined,
      1,
    ),
  );
}

/**
 * --png のファイルに書けることを確かめ、フォルダ（screens/title.png の screens）を作る。
 * @param png 書くファイル。
 * @param file 動かすソース。
 * @throws {UsageError} ソースを上書きするか、フォルダの名前か、フォルダを作れないとき。
 */
function preparePng(png: string, file: string): void {
  keepSources([png], [file]);
  if (fs.existsSync(png) && fs.statSync(png).isDirectory()) {
    throw new UsageError(L(`出力がフォルダです: ${png}`, `The output is a folder: ${png}`));
  }
  try {
    fs.mkdirSync(path.dirname(path.resolve(png)), { recursive: true });
  } catch (e) {
    throw new UsageError(
      L(
        `フォルダを作れません: ${path.dirname(png)}（${(e as Error).message}）`,
        `Cannot make the folder: ${path.dirname(png)} (${(e as Error).message})`,
      ),
    );
  }
}

/**
 * --type か --basic の、打つ文字を返す。シェルが変えてしまう文字（引用符、>、&）のために、ファイルからも読める。
 * @param args 引数。
 * @param name type か basic。ファイルから読むのは --type-file か --basic-file で、こちらを優先する。
 * @returns 打つ文字。改行は ENTER で、ファイルの type の終わりには必ず改行が付く。書かれていなければ undefined。
 * @throws {UsageError} ファイルを読めないとき。
 */
function typedText(args: Arguments, name: "type" | "basic"): string | undefined {
  const fromFile = last(args, `${name}-file`);
  if (fromFile === undefined) return last(args, name)?.replace(/\\n/g, "\n");
  return read(fromFile)
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, name === "basic" ? "" : "\n");
}

/**
 * --keys を、1 つずつのキーに分ける。
 * @param args 引数。
 * @returns キーの名前か wait:秒。終わりの , は、区切りではなくキーの名前に残る。
 * @throws {UsageError} wait: の秒が数でないとき。
 */
function keysOption(args: Arguments): string[] {
  const keys = (last(args, "keys") ?? "")
    .split(/,(?!$)/)
    .map(x => x.trim())
    .filter(x => x);
  for (const key of keys) {
    if (/^wait:/i.test(key) && !/^wait:\d+(\.\d+)?$/i.test(key)) {
      throw new UsageError(L(`wait:秒 の秒が数ではありません: ${key}`, `wait:SECONDS needs a number: ${key}`));
    }
  }
  return keys;
}

/**
 * --memory の書き方の間違い。
 * @param spec 書かれたもの。
 * @returns 投げるエラー。
 */
const memoryError = (spec: string): UsageError =>
  new UsageError(L(`--memory は アドレス:バイト数 です: ${spec}`, `--memory is ADDRESS:BYTES: ${spec}`));

/**
 * --memory の範囲を読む。
 * @param client エミュレータ。
 * @param program アセンブルしたプログラム。あれば、アドレスにラベルや式も使える。
 * @param specs 「アドレス:バイト数」の並び。「(名前)」は、ソースと同じく内部 RAM。バイト数がなければ 1。
 * @returns 書かれたものと、その中身（2 桁の 16 進を空白で区切ったもの）。
 * @throws {UsageError} アドレスかバイト数が正しくないか、内部 RAM（256 バイト）からはみ出すとき。
 */
async function readMemory(
  client: EmulatorClient,
  program: Program | undefined,
  specs: readonly string[],
): Promise<Record<string, string>> {
  const memory: Record<string, string> = {};
  for (const spec of specs) {
    const [where, length] = spec.split(":");
    const inside = /^\((.+)\)$/.exec(where.trim());
    const name = inside ? inside[1] : where;
    const address = program ? program.resolve(name) : parseNumber(name);
    const count = Number(length ?? "1");
    if (address === undefined || !Number.isInteger(count) || count < 1 || (inside && address + count > 256)) {
      throw memoryError(spec);
    }
    const bytes = inside
      ? (await client.internalMemory()).subarray(address, address + count)
      : await client.read(address, count);
    memory[spec] = [...bytes].map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  }
  return memory;
}

/**
 * プログラムの終わり方を決める。
 * @param run 動かしたプログラム。
 * @param menu BASIC から出ているか、電源が切れているか。
 * @param busy まだ動いているか。
 * @returns 終わり方。悪いものを優先する。
 */
function runState(run: RunningProgram, menu: boolean, busy: boolean): RunState {
  if (run.fault !== undefined) return "fault";
  if (menu) return "menu";
  if (busy) return "running";
  return run.error !== undefined ? "error" : "ended";
}

/**
 * e500 run の結果を JSON で出す。
 * @param report 結果。
 */
function printRunJson(report: RunReport): void {
  const { state, error, fault, spent, screenText, registers, memory, variables, png } = report;
  print(
    JSON.stringify(
      {
        state,
        error,
        pc: hex5(fault ?? registers.P),
        seconds: Math.round(spent * 100) / 100,
        screen: screenText,
        registers,
        memory,
        variables,
        png,
      },
      undefined,
      1,
    ),
  );
}

/**
 * e500 run の結果を文で出す。最後の行は必ず「state: 終わり方」。
 * @param report 結果。
 * @param showScreen 画面も枠で囲んで出すか。
 */
function printRun(report: RunReport, showScreen: boolean): void {
  const { state, error, spent, screenText, registers, memory, variables, png, program } = report;
  const fault = report.fault ?? 0;
  const label = program?.symbolFor(fault);
  const at = `PC=${hex5(fault)}${label ? " " + label : ""}`;
  const texts: Record<RunState, string> = {
    fault: L(`未定義命令で停止（${at}）`, `Stopped on an undefined instruction (${at})`),
    running: L(`実行中（${spent.toFixed(1)} 秒）`, `Still running (${spent.toFixed(1)} s)`),
    ended: L(`終了（${spent.toFixed(1)} 秒）`, `Ended (${spent.toFixed(1)} s)`),
    error: L(`BASIC のエラー: ${error}`, `BASIC error: ${error}`),
    menu: L(
      `${registers.off ? "電源が切れました" : "BASIC から出ました"}。暴走したようです（RET で戻った、スタックの数が合わないなど）`,
      `${registers.off ? "The machine is off" : "Left BASIC"}: it seems to have crashed (RET instead of RETF, an unbalanced stack ...)`,
    ),
  };
  print(texts[state]);

  if (showScreen) {
    // 画面は 40 桁 × 4 行。
    const columns = 40;
    const rows = 4;
    const edge = "+" + "-".repeat(columns) + "+";
    const lines = screenText.split("\n").slice(0, rows);
    print([edge, ...lines.map(l => `|${l.padEnd(columns)}|`), edge].join("\n"));
  }
  for (const [spec, bytes] of Object.entries(memory)) print(`${spec} = ${bytes}`);
  if (variables && variables.length > 0) print(variables.join("  "));
  if (png) print(png);
  print(`state: ${state}`);
}

// --- bin, help, new, skill, check --------------------------------------------

/**
 * 既定の名前の出力で、ほかのファイルを消さないか確かめる。
 * このコマンドが前に作ったものだけを、黙って置き換えてよい。-o か --force があれば確かめない。
 * @param args 引数。
 * @param target 出力のファイル。
 * @param own 中身が、このコマンドの作ったものか調べる関数。
 * @param others 出力が同じ名前になるほかのソース。あれば、その出力かもしれないので止まる。
 * @throws {UsageError} 置き換えてはいけないとき。
 */
function mayReplace(
  args: Arguments,
  target: string,
  own: (bytes: Buffer) => boolean,
  others: readonly string[] = [],
): void {
  if (last(args, "out") !== undefined || last(args, "force") !== undefined || !fs.existsSync(target)) return;
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(target);
  } catch {
    throw new UsageError(L(`出力先に書けません: ${target}`, `Cannot write to ${target}`));
  }
  if (others.length > 0) {
    throw new UsageError(
      L(
        `${target} は ${others.join("、")} の出力かもしれないので上書きしません（同じ名前になるため。-o で別の名前にするか、--force を付けてください）`,
        `${target} may be made from ${others.join(", ")}, which gets the same name (name another with -o, or replace it with --force)`,
      ),
    );
  }
  if (!own(bytes)) {
    throw new UsageError(
      L(
        `別のファイルがあるので上書きしません: ${target}（-o で別の名前にするか、--force を付けてください）`,
        `Another file is there: ${target} (name another with -o, or replace it with --force)`,
      ),
    );
  }
}

/**
 * e500 bin: X: ドライブから読めるファイル（機械語は LOAD M、BASIC は LOAD）を作り、本体で打つ行を出す。
 * @param args 引数。語はソース 1 つ。
 * @returns 終了コード。ソースに間違いがあるか、空なら 1。
 * @throws {UsageError} 引数の間違いか、上書きしてはいけないファイルがあるとき。
 */
function binCommand(args: Arguments): number {
  if (args.words.length !== 1) throw new UsageError(L("ファイルを 1 つ指定してください。", "Name one file."));
  const file = args.words[0];
  const json = last(args, "json") !== undefined;
  if (isBasic(file)) return basicFile(args, file);

  const program = Program.build(path.resolve(file), read(file), asmOptions(args));
  if (program.errors.length > 0) {
    for (const message of program.errors) note(message);
    if (json) print(JSON.stringify({ errors: program.errors }, undefined, 1));
    return 1;
  }
  if (program.binary.length === 0) {
    note(L("プログラムが空です（出力されるバイトがありません）。", "The program is empty (it puts out no bytes)."));
    return 1;
  }

  const target = last(args, "out") ?? path.join(path.dirname(file), binName(file));
  keepSources([target], program.inputFiles);
  mayReplace(args, target, bytes => loadMOrigin(bytes) !== undefined, sharesName(file, binName));
  const lines = basicLines(program, path.basename(target), numberOption(args, "ram", 32));
  if (program.end > 0x100000) {
    note(L("プログラムが FFFFFh を越えます。", "The program runs past FFFFFh."));
    return 1;
  }
  const outside = lines.reserve === undefined;
  if (outside) {
    note(
      L(
        `${hex5(program.origin)}〜${hex5(program.end - 1)} は機械語エリア（BFBFFh まで）ではありません。ORG を確かめてください。`,
        `${hex5(program.origin)}-${hex5(program.end - 1)} is not in the machine-code area (up to BFBFFh). Check the ORG.`,
      ),
    );
  }
  writeAll([[target, loadMFile(program.origin, program.binary, program.run)]]);
  if (json) {
    print(
      JSON.stringify(
        {
          file: target,
          outside,
          origin: hex5(program.origin),
          end: hex5(program.end - 1),
          bytes: program.binary.length,
          entry: hex5(program.entry()),
          ...lines,
        },
        undefined,
        1,
      ),
    );
  } else {
    print(
      L(
        `${target}: ${program.binary.length} バイト、${hex5(program.origin)}〜${hex5(program.end - 1)}、開始 ${hex5(program.entry())}`,
        `${target}: ${program.binary.length} bytes, ${hex5(program.origin)}-${hex5(program.end - 1)}, starts at ${hex5(program.entry())}`,
      ),
    );
    for (const line of [lines.reserve, lines.load, lines.call]) {
      if (line) print(`  ${line}`);
    }
  }
  return 0;
}

/**
 * BASIC のソースを、CE-140F から LOAD で読めるファイルにする（本体の文字で、行末は CR LF）。
 * 本体にない文字と、行番号のない行は省き、そのことを知らせる。
 * @param args 引数。
 * @param file BASIC のソース。
 * @returns 終了コード。行番号のある行がなければ 1。
 * @throws {UsageError} 上書きしてはいけないファイルがあるとき。
 */
function basicFile(args: Arguments, file: string): number {
  const { bytes, unsupported, skipped } = encodeSource(read(file));
  if (bytes.length === 0) {
    note(L("行番号のある行がありません。", "No line has a number."));
    return 1;
  }

  const target = last(args, "out") ?? path.join(path.dirname(file), driveName(path.basename(file)));
  if (samePath(file, target)) {
    throw new UsageError(
      L(
        `出力がソースと同じファイルになります（${target}）。-o で別の名前を指定してください。`,
        `The output would be the source itself (${target}). Give another name with -o.`,
      ),
    );
  }
  if (unsupported) {
    note(
      L(
        `本体の文字にない文字があるため省きました: ${unsupported}`,
        `Left out characters the machine does not have: ${unsupported}`,
      ),
    );
  }
  if (skipped) {
    note(L(`行番号のない行を ${skipped} 行省きました。`, `Left out ${skipped} line(s) with no line number.`));
  }
  // このコマンドが書いた BASIC は、どの行も行番号で始まり、CR LF で終わる。
  mayReplace(
    args,
    target,
    old => /^(?:\d[^\r\n]*\r\n)+$/.test(old.toString("latin1")),
    sharesName(file, f => driveName(path.basename(f))),
  );
  writeAll([[target, bytes]]);

  const load = `LOAD "X:${path.basename(target)}"`;
  if (last(args, "json") !== undefined) {
    print(JSON.stringify({ file: target, bytes: bytes.length, unsupported, skipped, load }, undefined, 1));
  } else {
    print(L(`${target}: ${bytes.length} バイト`, `${target}: ${bytes.length} bytes`));
    print(`  ${load}`);
    print("  RUN");
  }
  return 0;
}

/**
 * e500 help: 命令、IOCS、INCLUDE ファイルの名前、BASIC の説明を出す。語がなければ、調べられる語の一覧を出す。
 * @param args 引数。語は調べるもの（いくつでも）。
 * @returns 終了コード。見つからない語があれば 1。
 */
function helpCommand(args: Arguments): number {
  if (args.words.length === 0 && last(args, "json") !== undefined) {
    print(JSON.stringify(Object.fromEntries(words()), undefined, 1));
    return 0;
  }
  if (args.words.length === 0) {
    for (const [kind, list] of words()) print(`${kind}: ${list.join(" ")}`);
    return 0;
  }
  let missing = 0;
  const found: Record<string, string[]> = {};
  for (const word of args.words) {
    const lines = lookup(word);
    found[word] = lines;
    if (lines.length === 0) missing++;
    if (last(args, "json") === undefined) {
      print(lines.length > 0 ? lines.join("\n") : L(`${word}: ありません`, `${word}: not found`));
    }
  }
  if (last(args, "json") !== undefined) print(JSON.stringify(found, undefined, 1));
  return missing > 0 ? 1 : 0;
}

/**
 * 使うテンプレートを決める。
 * --kind、ファイルの拡張子、選んでもらったもの（端末から打ったとき）、いちばんよく使うもの、の順。名前に game があればゲームにする。
 * @param name プログラムの名前。
 * @param extension 名前に付いていた拡張子（asm か bas）。なければ undefined。
 * @param kind --kind の値。実在するかは呼び出し元が確かめる。
 * @returns テンプレートの名前。
 * @throws {UsageError} 選ぶ途中で入力が終わったとき。
 */
async function newKind(name: string, extension: string | undefined, kind: string | undefined): Promise<string> {
  const list = templates();
  if (kind !== undefined) return kind;
  const game = /game/i.test(name);
  if (extension) return (extension === "bas" ? "basic" : "") + (game ? "game" : "app");
  const own = game ? "basicgame" : "basicapp";
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    note(
      L(
        `種類は ${own} にしました。変えるには --kind を付けます（${list.map(t => t.id).join(" ")}）。`,
        `Took ${own}. --kind chooses another (${list.map(t => t.id).join(" ")}).`,
      ),
    );
    return own;
  }
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  /**
   * 番号で 1 つ選んでもらう。正しい番号が来るまで繰り返し聞く。
   * @param title 問いの文。
   * @param choices [画面に出す文, 選んだときの値] の並び。
   * @param usual ENTER だけを押したときに選ぶもの（0 から）。
   * @returns 選ばれた値。
   */
  const choose = async <T>(title: string, choices: ReadonlyArray<readonly [string, T]>, usual: number): Promise<T> => {
    print(title);
    choices.forEach(([label], index) =>
      print(`  ${index + 1}  ${label}${index === usual ? L("（ENTER）", " (ENTER)") : ""}`),
    );
    for (;;) {
      const text = await new Promise<string>((resolve, reject) => {
        // 答える前に入力が終わった（Ctrl+C、Ctrl+D）。
        const gone = (): void => reject(new UsageError(L("やめました。", "Cancelled.")));
        ask.once("close", gone);
        ask.question("> ", t => {
          ask.off("close", gone);
          resolve(t.trim());
        });
      });
      const picked = choices[text === "" ? usual : Number(text) - 1];
      if (picked) return picked[1];
    }
  };
  try {
    const basic = await choose(
      L("何で作りますか？", "Made in what?"),
      [
        [
          L(
            "BASIC: 計算、一覧、記録、文字のゲーム。読んで直しやすい",
            "BASIC: sums, lists, records, games of text; easy to read and change",
          ),
          true,
        ],
        [L("機械語: 速い。絵を動かす、大量の処理", "Machine code: fast; moving pictures, a lot to do"), false],
      ],
      0,
    );
    const choices = list.filter(t => t.id.startsWith("basic") === basic);
    return await choose(
      L("何を作りますか？", "What is it?"),
      choices.map(t => [`${t.label}${L("：", ": ")}${t.detail}`, t.id as string] as const),
      Math.max(
        0,
        choices.findIndex(t => game && t.id.endsWith("game")),
      ),
    );
  } finally {
    ask.close();
    process.stdin.pause();
  }
}

/**
 * e500 new: テンプレートから、新しいプログラムのファイルを作る。
 * @param args 引数。語は名前と、置くフォルダ（省略できる）。
 * @returns 終了コード（0）。
 * @throws {UsageError} 引数の間違いか、同じ名前のファイルがあるとき（--force がなければ）。
 */
async function newCommand(args: Arguments): Promise<number> {
  // 「new 名前 [フォルダ]」のほか、種類を名前の前に書く「new 種類 名前 [フォルダ]」も受け付ける。
  const kindFirst =
    args.words.length >= 2 && last(args, "kind") === undefined && templates().some(t => t.id === args.words[0]);
  if (args.words.length > (kindFirst ? 3 : 2)) {
    throw new UsageError(L("名前とフォルダのほかに言葉があります。", "There is more than a name and a folder."));
  }
  const [word, where] = kindFirst ? args.words.slice(1) : args.words;
  if (word === undefined) throw new UsageError(L("名前を書いてください。", "Give a name."));

  // 名前には、フォルダと拡張子（.asm、.bas）を付けてもよい。
  const file = /^(.*)\.(asm|bas)$/i.exec(word);
  const stem = file ? file[1] : word;
  const name = path.basename(stem);
  const folder = where === undefined ? path.dirname(stem) : path.join(where, path.dirname(stem));
  if (fs.existsSync(folder) && !fs.statSync(folder).isDirectory()) {
    throw new UsageError(L(`フォルダではありません: ${folder}`, `Not a folder: ${folder}`));
  }
  if (!isProgramName(name)) {
    throw new UsageError(
      L(
        "名前は、英字で始まる 8 文字までの英数字と _ です。",
        "The name: up to 8 letters, digits and _, a letter first.",
      ),
    );
  }

  // テンプレートを決める。拡張子と --kind が食い違っていれば止まる。
  const given = last(args, "kind");
  if (file && given !== undefined && given.startsWith("basic") !== (file[2].toLowerCase() === "bas")) {
    throw new UsageError(
      L(`${word} と --kind ${given} が合いません。`, `${word} and --kind ${given} do not go together.`),
    );
  }
  const kind = await newKind(name, file?.[2].toLowerCase(), given ?? (kindFirst ? args.words[0] : undefined));
  const template = templates().find(t => t.id === kind);
  if (!template) {
    throw new UsageError(
      L(
        `テンプレートは次のどれかです: ${templates()
          .map(t => `${t.id}（${t.label}）`)
          .join("、")}`,
        `Templates: ${templates()
          .map(t => `${t.id} (${t.label})`)
          .join(", ")}`,
      ),
    );
  }

  // 1 つでも同じ名前のファイルがあれば、どれも書かない。
  const outputs = template.files(name).map(f => ({ ...f, to: path.join(folder, f.name) }));
  const existing = outputs.filter(f => fs.existsSync(f.to));
  if (existing.length > 0 && last(args, "force") === undefined) {
    throw new UsageError(
      L(
        `既に存在します: ${existing.map(f => f.to).join("、")}（--force で上書き）`,
        `Already there: ${existing.map(f => f.to).join(", ")} (--force replaces)`,
      ),
    );
  }
  fs.mkdirSync(folder, { recursive: true });
  for (const f of outputs) {
    fs.writeFileSync(f.to, f.content);
    print(f.to);
  }
  return 0;
}

/**
 * e500 skill: AI アシスタント用のスキルを、フォルダに置く。
 * @param args 引数。語は置くフォルダ（なければいまのフォルダ）。
 * @returns 終了コード（0）。
 */
function skillCommand(args: Arguments): number {
  const { written, kept } = installSkill(
    path.resolve(args.words[0] ?? "."),
    extensionRoot,
    last(args, "force") !== undefined,
  );
  for (const f of written) print(f);
  for (const f of kept) print(L(`残しました（--force で上書き）: ${f}`, `Kept (--force replaces): ${f}`));
  if (written.length + kept.length === 0) print(L("既に最新です。", "It is up to date."));
  return 0;
}

/**
 * e500 setup: AI アシスタント用のスキルの入口を、ホームのフォルダに置く。
 * @param args 引数。--home で、ホームの代わりのフォルダを指定できる。
 * @returns 終了コード（0）。
 * @throws {UsageError} フォルダが書かれているとき（e500 skill と取り違えている）。
 */
function setupCommand(args: Arguments): number {
  if (args.words.length > 0) {
    throw new UsageError(
      L(
        "setup はフォルダを取りません（ホームに置きます）。フォルダに置くのは e500 skill です。",
        "setup takes no folder (it uses your home folder). e500 skill puts the skill into a folder.",
      ),
    );
  }
  const home = last(args, "home") ?? os.homedir();
  const { written, kept } = installStub(path.resolve(home), extensionRoot, last(args, "force") !== undefined);
  for (const f of written) print(f);
  for (const f of kept) {
    print(
      L(`残しました（別のスキルです。--force で置き換え）: ${f}`, `Kept (another skill; --force replaces it): ${f}`),
    );
  }
  if (written.length + kept.length === 0) print(L("既に置いてあります。", "It is in place."));
  if (kept.length === 0) {
    print(
      L(
        "Claude Code と Codex は、どのフォルダでも、このスキルを使います。本文は e500 guide が出します（いつも最新）。",
        "Claude Code and Codex use the skill in every folder. e500 guide prints its text (always the latest).",
      ),
    );
  }
  return 0;
}

/**
 * e500 guide: AI アシスタント用のスキルの本文を出す。
 * @param args 引数。語は references の名前（なければ SKILL.md の本文と、名前の一覧）。
 * @returns 終了コード（0）。
 * @throws {UsageError} その名前がないとき。
 */
function guideCommand(args: Arguments): number {
  if (args.words.length > 1) throw new UsageError(L("名前は 1 つだけです。", "Give one name."));
  const text = guideText(extensionRoot, args.words[0]);
  if (text === undefined) {
    throw new UsageError(
      L(
        `ありません: ${args.words[0]}（${guideTopics(extensionRoot).join("、")}）`,
        `No such topic: ${args.words[0]} (${guideTopics(extensionRoot).join(", ")})`,
      ),
    );
  }

  const version = (JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8")) as { version: string })
    .version;
  print(text.replace(/\n+$/, ""));
  if (args.words.length === 0) {
    print(
      `\n(e500 ${version}: ${guideTopics(extensionRoot)
        .map(t => `e500 guide ${t}`)
        .join(", ")})`,
    );
  }
  return 0;
}

/**
 * e500 check: エミュレータと ROM の場所を出し、実際に起動してみる。
 * @param args 引数。
 * @returns 終了コード。起動できなければ 2。
 */
async function checkCommand(args: Arguments): Promise<number> {
  const found = find(args);
  const state: Record<string, unknown> = { ...found, node: process.version };
  let ok = true;
  try {
    const started = Date.now();
    const client = await startMachine(machine(args));
    state.started = `ROM Ver.${client.info?.romVersion}, ${client.info?.internalKB} KB, ${Date.now() - started} ms`;
    client.dispose();
  } catch (error) {
    ok = false;
    state.error = error instanceof Error ? error.message : String(error);
  }
  if (last(args, "json") !== undefined) {
    print(JSON.stringify(state, undefined, 1));
  } else {
    for (const [key, value] of Object.entries(state)) print(`${key}: ${value ?? "-"}`);
  }
  return ok ? 0 : 2;
}

/**
 * 使い方の全文を返す。
 * @returns 使い方。
 */
function usage(): string {
  return [
    L(
      "e500: PC-E500 シリーズのプログラムを、書く、確かめる、動かす",
      "e500: write, check and run programs for the PC-E500 series",
    ),
    "",
    ...Object.values(COMMANDS).map(c => `  e500 ${c.usage}`),
    "",
    L(
      "  結果を JSON で: --json（lint、test、run、bin、help、check）、アセンブリ: --include フォルダ --define 名前=値",
      "  results as JSON: --json (lint, test, run, bin, help, check); assembly: --include FOLDER --define NAME=VALUE",
    ),
    L(
      "  エミュレータ: --emulator フォルダ --rom ファイルか名前の一部（8.5 など） --ram KB",
      "  emulator: --emulator FOLDER --rom FILE or part of its name (8.5) --ram KB",
    ),
    L(
      "  終了コード: 0 成功、1 間違い・テストの失敗、2 使い方・環境",
      "  exit code: 0 done, 1 mistakes or a failed test, 2 usage or setup",
    ),
  ].join("\n");
}

/**
 * e500 を実行する。エラーは文にして標準エラー出力に出し、外へは投げない。
 * --json のときは、{ error } の JSON も標準出力に出す。
 * @param args コマンドの名前からの引数。
 * @returns 終了コード。
 */
export async function main(args: readonly string[]): Promise<number> {
  // 言語は、環境変数 E500_LANG か、OS のもの。
  const language = process.env.E500_LANG ?? Intl.DateTimeFormat().resolvedOptions().locale;
  setLanguage(/^ja/i.test(language) ? "ja" : "en");
  const [name, ...rest] = args;
  if (!name || name === "--help" || name === "-h") {
    print(usage());
    return name ? 0 : 2;
  }
  if (name === "--version") {
    print(
      (JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8")) as { version: string }).version,
    );
    return 0;
  }

  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  try {
    if (!command) throw new UsageError(L(`知らないコマンドです: ${name}`, `Unknown command: ${name}`));
    const parsed = parseArguments(rest, new Set(command.options));
    if (parsed.options.has("help")) {
      print(`e500 ${command.usage}`);
      return 0;
    }
    return await command.run(parsed);
  } catch (error) {
    note(error instanceof Error ? error.message : String(error));
    // parseArguments と同じく、-json と --json=true も --json。-- より後ろは語なので見ない。
    const end = rest.indexOf("--");
    if (rest.slice(0, end < 0 ? undefined : end).some(a => /^--?json(?:=true)?$/i.test(a))) {
      print(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, undefined, 1));
    }
    if (error instanceof UsageError && command) note(`e500 ${command.usage}`);
    return 2;
  }
}

// 「e500 … | head」では、パイプが先に閉じる。間違いではないので、静かに終わる。
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") {
    process.exit(0);
  } else {
    throw error;
  }
});

if (require.main === module) {
  void main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
