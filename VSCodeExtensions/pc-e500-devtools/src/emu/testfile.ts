// テストファイル（*.e500test.json）を読み、エミュレータで動かして確かめる。
// テスト 1 件は、アセンブリか BASIC のプログラムのルーチンを呼ぶか、BASIC の行を打ち、その後の
// レジスタ、メモリ、変数、画面を期待と比べる。VS Code の API は使わない。
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeLcd, HEIGHT, WIDTH } from "../lcd/lcdFile";
import { EmulatorClient, Registers } from "./client";
import { loadProgram } from "./prepare";
import { BuildOptions, hex5, parseNumber, Program } from "./program";
import { pcE500Dialect } from "../dialects/pcE500";
import { lint } from "../linter/parser";
import { encodeSource, findVariable, readBasicVariables, shownText, sourceLineNumbers } from "./basic";
import { BasicSession } from "./basicSession";
import { BasicWatch } from "./basicState";
import { plainJson } from "../jsonc";
import { L } from "../l10n";

// ---- テストファイルの形 ----

/** テストファイルに書く値。文字列は、ラベルや式、&H7B のような数、または BASIC の文字列。 */
export type Value = number | string;

/** 動かした後に期待すること。書いたものだけを確かめる。 */
export interface Expectations {
  /** レジスタの値。名前は A、IL、BA、I、X、Y、U、S、P、F と、フラグの C、Z（0 か 1）。 */
  readonly registers?: Readonly<Record<string, Value>>;
  /** メモリの中身。アドレス（ラベル、式、数。"(名前)" は内部 RAM）と、バイトの並びか文字（その文字コード）。 */
  readonly memory?: Readonly<Record<string, readonly number[] | string>>;
  /** 液晶に出ているはずの文字。一覧なら、その全部。 */
  readonly screen?: string | readonly string[];
  /** 液晶と 1 ドットも違わないはずの .lcd か .pixels のファイル。テストファイルからの相対パス。 */
  readonly picture?: string;
  /** BASIC の変数の値。名前は A、XY、B$、D#、P(1) の形。数は数、文字列は文字列として比べる。 */
  readonly variables?: Readonly<Record<string, Value>>;
  /** BASIC の終わり方。プロンプトに戻った、まだ実行中、エラー。書かなければ、エラーは失敗にする。 */
  readonly state?: "ended" | "running" | "error";
  /** エラーの文に含まれるはずの文字。 */
  readonly error?: string;
}

/** テスト 1 件。 */
export interface TestCase {
  /** 名前。1 つのファイルの中で重ならないもの。 */
  readonly name: string;
  /** 呼ぶルーチン。ラベルかアドレス。BASIC のプログラムでは、サブルーチンの行番号か *ラベル。 */
  readonly call?: string | number;
  /** ルーチンの戻り方。far は RETF（BASIC の CALL と同じ。既定）、near は RET。 */
  readonly return?: "far" | "near";
  /** ルーチンを呼ぶ代わりにプロンプトで打つ BASIC。改行で 1 行ずつ。BASIC のプログラムで call もあれば、その前の準備。 */
  readonly basic?: string;
  /** BASIC の行を打った後で、入力待ち（INPUT）などに打つ文字。改行で 1 行ずつ。 */
  readonly type?: string;
  /** 始める前に入れる BASIC の変数。 */
  readonly variables?: Readonly<Record<string, Value>>;
  /** BASIC が終わった後（時間内に終わらなければ、動いたまま）に順に押すキー。"wait:1" は 1 秒待つ。 */
  readonly keys?: readonly string[];
  /** 呼ぶ前に入れるレジスタの値。 */
  readonly registers?: Readonly<Record<string, Value>>;
  /** 始める前に書くメモリ。"(名前)" は内部 RAM（00h〜EEh）。 */
  readonly memory?: Readonly<Record<string, readonly number[] | string>>;
  /** 期待すること。なければ、終わるかどうかだけを見る。 */
  readonly expect?: Expectations;
  /** かけてよい CPU のサイクル数。1 秒が 768000 で、既定は 5 秒分。 */
  readonly maxCycles?: number;
}

/** テストファイルの中身。 */
export interface TestFile {
  /** アセンブリか BASIC のプログラム。テストファイルからの相対パス。 */
  readonly program: string;
  /** テストの一覧。上から順に動かす。 */
  readonly tests: readonly TestCase[];
}

/** テスト 1 件の結果。 */
export interface TestResult {
  /** テストの名前。 */
  readonly name: string;
  /** messages が空なら true。 */
  readonly passed: boolean;
  /** 期待と違ったこと。 */
  readonly messages: string[];
  /** かかった時間（ミリ秒）。 */
  readonly durationMs: number;
}

/** BASIC のプログラムとみなすファイル名。 */
const BASIC_FILE = /\.(?:bas|basic|e500)$/i;

/** CPU の 1 秒あたりのサイクル数。 */
const CPU_HZ = 768000;

// ---- テストファイルを読む ----

/**
 * テストファイルの JSON を読んで、書き方を確かめる。
 * @param text ファイルの文字。注釈（//、/* *\/）があってもよい。
 * @returns テストファイルの中身。
 * @throws JSON の間違いか、項目の間違いがあるとき。
 */
export function parseTestFile(text: string): TestFile {
  const spec = JSON.parse(plainJson(text)) as TestFile;
  if (typeof spec.program !== "string") {
    throw new Error(
      L('"program"（.asm か .bas のファイル）がありません。', '"program" (a .asm or .bas file) is missing.'),
    );
  }
  const isBasic = BASIC_FILE.test(spec.program);
  if (!Array.isArray(spec.tests)) throw new Error(L('"tests" の配列がありません。', 'The "tests" array is missing.'));
  checkKnown(L("テストのファイル", "The test file"), spec, ["$schema", "program", "tests"]);
  const names = new Set<string>();
  spec.tests.forEach((test, i) => checkTest(test, i, names, isBasic));
  return spec;
}

/**
 * テスト 1 件の書き方を確かめる。
 * @param test 確かめるテスト。
 * @param index 何番目か（0 から）。名前がないときの表示に使う。
 * @param names それまでのテストの名前。この件の名前を足す。
 * @param isBasic BASIC のプログラムのテストなら true。使える項目が違う。
 * @throws 間違いがあるとき。最初の 1 つだけを知らせる。
 */
function checkTest(test: TestCase, index: number, names: Set<string>, isBasic: boolean): void {
  checkKnown(`tests[${index}]`, test, [
    "name",
    "call",
    "return",
    "basic",
    "type",
    "keys",
    "registers",
    "variables",
    "memory",
    "maxCycles",
    "expect",
  ]);
  if (typeof test.name !== "string") {
    throw new Error(L(`tests[${index}] に "name" がありません。`, `tests[${index}] has no "name".`));
  }
  if (names.has(test.name)) {
    throw new Error(L(`同じ名前のテストがあります: ${test.name}`, `Two tests have the name ${test.name}`));
  }
  names.add(test.name);
  const where = `"${test.name}"`;

  // プログラムの種類で、使える項目と "call" の書き方が違う。
  if (isBasic) {
    const unusable = ["return", "registers"].filter(key => key in test);
    if (unusable.length > 0) {
      throw new Error(
        L(
          `${where}: BASIC のプログラムには使えません: ${unusable.join("、")}`,
          `${where}: not for a BASIC program: ${unusable.join(", ")}`,
        ),
      );
    }
    if (test.call !== undefined && !/^\d+$|^\*[A-Z][A-Z0-9]*$/i.test(String(test.call))) {
      throw new Error(
        L(
          `${where}: "call" はサブルーチンの行番号か *ラベル です。`,
          `${where}: "call" is the line or *label of a subroutine.`,
        ),
      );
    }
  } else if (test.call !== undefined && typeof test.call !== "string") {
    throw new Error(L(`${where}: "call" はラベルか式です。`, `${where}: "call" is a label or an expression.`));
  } else if (test.basic === undefined && ("type" in test || "variables" in test)) {
    throw new Error(
      L(
        `${where}: "type" と "variables" は "basic" と一緒に使います。`,
        `${where}: "type" and "variables" go with "basic".`,
      ),
    );
  }

  // 項目ごとの値の形と、項目の組み合わせ。
  if (test.type !== undefined && typeof test.type !== "string") {
    throw new Error(L(`${where}: "type" は文字列です。`, `${where}: "type" is text.`));
  }
  checkVariables(`${where} "variables"`, test.variables);
  if (test.return !== undefined && test.return !== "far" && test.return !== "near") {
    throw new Error(L(`${where}: "return" は "far" か "near" です。`, `${where}: "return" is "far" or "near".`));
  }
  if (test.basic !== undefined && typeof test.basic !== "string") {
    throw new Error(L(`${where}: "basic" は文字列です。`, `${where}: "basic" is text.`));
  }
  if (!isBasic && test.basic !== undefined && test.call !== undefined) {
    throw new Error(
      L(`${where}: "basic" と "call" は一緒に書けません。`, `${where}: "basic" and "call" do not go together.`),
    );
  }
  if (!isBasic && test.basic === undefined && test.keys !== undefined) {
    throw new Error(L(`${where}: "keys" は "basic" と一緒に使います。`, `${where}: "keys" goes with "basic".`));
  }
  checkRegisters(`${where} "registers"`, test.registers);
  checkRegisters(`${where} "expect.registers"`, test.expect?.registers);
  if (test.maxCycles !== undefined && !(Number.isInteger(test.maxCycles) && test.maxCycles > 0)) {
    throw new Error(L(`${where}: "maxCycles" は 1 以上の数です。`, `${where}: "maxCycles" is a number above 0.`));
  }
  if (test.keys !== undefined && !(Array.isArray(test.keys) && test.keys.length === 0) && !isText(test.keys)) {
    throw new Error(L(`${where}: "keys" は文字列の配列です。`, `${where}: "keys" is a list of names.`));
  }
  checkBytes(`${where} "memory"`, test.memory);
  if (test.expect !== undefined) checkExpect(test, test.expect, where, isBasic);
}

/**
 * テスト 1 件の "expect" の書き方を確かめる。
 * @param test "expect" のあるテスト。
 * @param expect その "expect"。
 * @param where 間違いの表示に付けるテストの名前。
 * @param isBasic BASIC のプログラムのテストなら true。
 * @throws 間違いがあるとき。最初の 1 つだけを知らせる。
 */
function checkExpect(test: TestCase, expect: Expectations, where: string, isBasic: boolean): void {
  checkKnown(`${where} "expect"`, expect, ["registers", "memory", "screen", "picture", "variables", "state", "error"]);
  checkVariables(`${where} "expect.variables"`, expect.variables);
  if (expect.state !== undefined && !["ended", "running", "error"].includes(expect.state)) {
    throw new Error(
      L(
        `${where}: "state" は "ended"、"running"、"error" のどれかです。`,
        `${where}: "state" is "ended", "running" or "error".`,
      ),
    );
  }
  if (expect.error !== undefined && typeof expect.error !== "string") {
    throw new Error(L(`${where}: "error" は文字列です。`, `${where}: "error" is text.`));
  }
  if (!isBasic && test.basic === undefined && ["variables", "state", "error"].some(key => key in expect)) {
    throw new Error(
      L(
        `${where}: "variables"、"state"、"error" は "basic" のテストで調べます。`,
        `${where}: "variables", "state" and "error" are checked in tests with "basic".`,
      ),
    );
  }
  if (isBasic && expect.registers) {
    throw new Error(
      L(
        `${where}: BASIC のプログラムでは registers は調べられません。`,
        `${where}: registers cannot be checked in a BASIC program.`,
      ),
    );
  }
  checkBytes(`${where} "expect.memory"`, expect.memory);
  if (expect.screen !== undefined && !isText(expect.screen)) {
    throw new Error(
      L(`${where}: "screen" は文字列か文字列の配列です。`, `${where}: "screen" is text or a list of texts.`),
    );
  }
  if (expect.picture !== undefined && typeof expect.picture !== "string") {
    throw new Error(L(`${where}: "picture" はファイル名です。`, `${where}: "picture" is a file name.`));
  }
}

/**
 * 知っている項目だけのオブジェクトかどうかを確かめる。書き間違えた項目をそのままにすると、
 * 何も調べずに合格してしまう。
 * @param where 間違いの表示に付ける場所。
 * @param value 確かめる値。
 * @param names 使える項目の名前。
 * @throws オブジェクトでないか、知らない項目があるとき。
 */
function checkKnown(where: string, value: object, names: readonly string[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(L(`${where} は { } で書きます。`, `${where} must be an object.`));
  }
  const wrong = Object.keys(value).filter(key => !names.includes(key));
  if (wrong.length > 0) {
    throw new Error(
      L(
        `${where} に知らない項目があります: ${wrong.join("、")}（使えるもの: ${names.join(" ")}）`,
        `${where} has unknown items: ${wrong.join(", ")} (known: ${names.join(" ")})`,
      ),
    );
  }
}

/**
 * メモリの項目（アドレスと、バイトの並びか文字）を確かめる。アドレスの書き方はここでは見ない。
 * @param where 間違いの表示に付ける場所。
 * @param value 確かめる値。undefined なら何もしない。
 * @throws 形が違うとき。
 */
function checkBytes(where: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(L(`${where} は { } で書きます。`, `${where} must be an object.`));
  }
  for (const [address, data] of Object.entries(value)) {
    if (typeof data === "string") continue;
    if (!Array.isArray(data) || data.length === 0 || data.some(b => !Number.isInteger(b) || b < -128 || b > 255)) {
      throw new Error(
        L(
          `${where} の ${address} は、0〜255 の数の配列か文字列です。`,
          `${where}: ${address} must be a list of numbers 0-255, or text.`,
        ),
      );
    }
  }
}

/**
 * BASIC の変数の項目（名前と値）を確かめる。
 * @param where 間違いの表示に付ける場所。
 * @param value 確かめる値。undefined なら何もしない。
 * @throws 名前の形が違うとき、値の型が名前（$ の有無）と合わないとき。
 */
function checkVariables(where: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(L(`${where} は { } で書きます。`, `${where} must be an object.`));
  }
  for (const [name, content] of Object.entries(value)) {
    if (!/^[A-Z][A-Z0-9]*[#$]?(?:\([0-9]+(?:,[0-9]+)?\))?$/i.test(name)) {
      throw new Error(
        L(`${where}: 変数の名前ではありません: ${name}`, `${where}: not the name of a variable: ${name}`),
      );
    }
    if (typeof content !== "string" && !Number.isFinite(content)) {
      throw new Error(L(`${where} の ${name} は、数か文字列です。`, `${where}: ${name} must be a number or text.`));
    }
    if (/\$/.test(name) !== (typeof content === "string")) {
      throw new Error(
        L(
          `${where} の ${name}: 文字変数（$）には文字列、ほかには数を書きます。`,
          `${where}: ${name}: text for $ variables, numbers for the others.`,
        ),
      );
    }
  }
}

/**
 * レジスタの項目の名前を確かめる。大文字と小文字は問わない。
 * @param where 間違いの表示に付ける場所。
 * @param value 確かめる値。undefined なら何もしない。
 * @throws オブジェクトでないか、知らないレジスタがあるとき。
 */
function checkRegisters(where: string, value: unknown): void {
  if (value !== undefined) {
    checkKnown(
      where,
      value as object,
      Object.keys(value as object).filter(key => /^(?:A|IL|BA|I|X|Y|U|S|P|F|C|Z)$/i.test(key)),
    );
  }
}

/**
 * 文字列か、文字列だけの空でない配列かどうかを調べる。
 * @param value 調べる値。
 * @returns そうなら true。
 */
function isText(value: unknown): boolean {
  return (
    typeof value === "string" || (Array.isArray(value) && value.length > 0 && value.every(x => typeof x === "string"))
  );
}

/**
 * テストの "name" がある行を探す。失敗をその行に表示するために使う。
 * @param text テストファイルの文字。
 * @param name テストの名前。
 * @returns 行（0 から）。見つからなければ 0。
 */
export function testLine(text: string, name: string): number {
  const lines = text.split(/\r?\n/);
  const quoted = JSON.stringify(name);
  const index = lines.findIndex(l => /"name"\s*:/.test(l) && l.includes(quoted));
  return Math.max(0, index);
}

// ---- テストするプログラム ----

/** テストする BASIC のプログラム。 */
export interface BasicTarget {
  /** ソースのパス。 */
  readonly file: string;
  /** ソースの中身。 */
  readonly source: string;
  /** プログラムの間違い。あればテストは動かせない。 */
  readonly errors: readonly string[];
}

/** テストするもの。アセンブルしたプログラムか、BASIC のソース。 */
export type TestTarget = Program | BasicTarget;

/**
 * テストするプログラムを、ファイル名で種類を見分けて用意する。
 * @param file ソースのパス。
 * @param source ソースの中身。
 * @param options アセンブルの設定を作る関数。BASIC なら呼ばない。
 * @returns 用意したプログラム。間違いは errors にある。
 */
export function testTarget(file: string, source: string, options: () => BuildOptions): TestTarget {
  if (!BASIC_FILE.test(file)) return Program.build(file, source, options());
  const errors = lint(source, pcE500Dialect, { requireLineNumbers: true, checkMissingTargets: true }).filter(
    i => i.severity === "error",
  );
  return { file, source, errors: errors.map(i => `${path.basename(file)}(${i.range.line + 1}): ${i.message}`) };
}

/**
 * サブルーチンが RETURN で戻ったときに印を書くアドレス。ROM がこのバイトを使うのは CALL &HFFFDC のときだけなので、
 * テストの邪魔にならない。
 */
const MARK_ADDRESS = 0xbfe02;

/** RETURN で戻った印の値。 */
const MARK = 165;

/**
 * BASIC のサブルーチンを呼ぶための行を、プログラムの終わりに足す。
 * @param source プログラムのソース。
 * @param spec テストファイルの中身。"call" に書かれたサブルーチンの分だけ足す。
 * @returns source は行を足したソース、lines は "call" の値と、それを呼ぶ行の番号。
 * @throws 行番号が足りないとき。
 */
function withCalls(source: string, spec: TestFile): { source: string; lines: Map<string, number> } {
  const lines = new Map<string, number>();
  const added: string[] = [];
  let next = Math.max(0, ...sourceLineNumbers(source).map(n => n ?? 0));
  // 最後の行まで動いたプログラムが、足した行に入り込まないようにする。
  if (spec.tests.some(t => t.call !== undefined)) added.push(`${++next} END`);
  for (const call of spec.tests
    .map(t => t.call)
    .filter(c => c !== undefined)
    .map(String)) {
    if (lines.has(call)) continue;
    if (++next > 65279) {
      throw new Error(
        L("行番号 65279 の後に、テスト用の行を足せません。", "There is no line number after 65279 for the test."),
      );
    }
    lines.set(call, next);
    // 戻った後に印を書いて、RETURN で戻ったのか、サブルーチンの中の END で終わったのかを見分ける。
    added.push(`${next} GOSUB ${call}:POKE ${MARK_ADDRESS},${MARK}:END`);
  }
  return {
    source:
      added.length > 0 ? `${source.replace(/\u001a\s*$/, "").replace(/\s*$/, "")}\n${added.join("\n")}\n` : source,
    lines,
  };
}

// ---- 値の変換 ----

/**
 * テストファイルに書いた値を数にする。
 * @param program シンボルを探すプログラム。BASIC なら undefined で、ラベルや式は使えない。
 * @param value 数、&H7B のような文字、ラベル、式。
 * @returns 数。
 * @throws 読めないとき。
 */
function valueOf(program: Program | undefined, value: Value): number {
  if (typeof value === "number") return value;
  const number = parseNumber(value);
  if (number === undefined && !program) {
    throw new Error(L(`アドレスではありません: ${value}`, `Not an address: ${value}`));
  }
  return number ?? program!.resolve(value);
}

/**
 * 変数を入れるためにプロンプトで打つ行を作る。
 * @param variables 変数の名前と値。
 * @returns 「A=1」「B$="X"」のような代入。1 つが 1 行で、終わりにも改行がある。
 */
function assignments(variables: Readonly<Record<string, Value>>): string {
  return Object.entries(variables)
    .map(([name, value]) => {
      /**
       * 文字列を BASIC の式にする。キーで打てない文字（矢印の 0Eh、0Fh など）は CHR$ で書き、
       * 打てる部分と + でつなぐ。
       * @param content 文字列。
       * @returns 「"AB"+CHR$ 14」のような式。空の文字列は「""」。
       */
      const expression = (content: string): string =>
        content
          .split(/([^ -!#-~])/)
          .filter(part => part !== "")
          .map(part => (/^[^ -!#-~]$/.test(part) ? `CHR$ ${codesOf(part)[0]}` : `"${part}"`))
          .join("+") || '""';
      return `${name.toUpperCase()}=${typeof value === "string" ? expression(value) : value}\n`;
    })
    .join("");
}

/**
 * メモリの項目の値をバイトにする。
 * @param data バイトの並び（負の数は 2 の補数）か文字。
 * @returns 0〜255 の並び。
 */
function bytesOf(data: readonly number[] | string): number[] {
  return typeof data === "string" ? [...data].map(c => c.charCodeAt(0) & 0xff) : data.map(b => b & 0xff);
}

/**
 * メモリの項目の場所を調べる。
 * @param program シンボルを探すプログラム。
 * @param where アドレス。アセンブラの書き方と同じで、"(名前)" は内部 RAM。
 * @returns address はアドレス、inside は内部 RAM なら true。
 */
function placeOf(program: Program | undefined, where: string): { address: number; inside: boolean } {
  const bracketed = /^\s*\((.+)\)\s*$/.exec(where);
  return { address: valueOf(program, bracketed ? bracketed[1] : where), inside: !!bracketed };
}

/**
 * テストの "memory" の 1 つを書く。
 * @param client 接続している本体。
 * @param program シンボルを探すプログラム。
 * @param where 書く場所。
 * @param data 書くバイト。
 * @throws 書けない場所のとき。内部 RAM は 00h〜EEh だけ（EFh から上は I/O のレジスタ）。
 */
async function writeBytes(
  client: EmulatorClient,
  program: Program | undefined,
  where: string,
  data: number[],
): Promise<void> {
  const { address, inside } = placeOf(program, where);
  if (inside && (address < 0 || address + data.length > 0xef)) {
    throw new Error(
      L(
        `${where} は書ける内部 RAM（00h〜EEh）の外です。`,
        `${where} is outside the internal RAM that can be written, 00h-EEh.`,
      ),
    );
  }
  if (inside) {
    await client.writeInternalMemory(address, Uint8Array.from(data));
  } else {
    await client.write(address, Uint8Array.from(data));
  }
}

/**
 * 16 進の表示を作る。
 * @param value 値。
 * @param width 最小の桁数。
 * @returns 「05h」の形。
 */
const hex = (value: number, width = 2): string => value.toString(16).toUpperCase().padStart(width, "0") + "h";

/**
 * バイトの並びの表示を作る。
 * @param bytes バイトの並び。
 * @returns 「03 04 FF」の形。
 */
const hexBytes = (bytes: readonly number[]): string => bytes.map(b => hex(b, 2).slice(0, 2)).join(" ");

/**
 * レジスタかフラグの値を名前で取り出す。
 * @param registers レジスタの値。
 * @param name 名前。大文字と小文字は問わない。
 * @returns 値。知らない名前なら undefined。
 */
function register(registers: Registers, name: string): number | undefined {
  const key = name.toUpperCase();
  if (key === "C") return registers.F & 1;
  if (key === "Z") return (registers.F >> 1) & 1;
  const value = (registers as unknown as Record<string, number>)[key];
  return typeof value === "number" ? value : undefined;
}

/**
 * 変数が期待の値かどうかを調べる。
 * @param got 変数の表示（findVariable の value）。変数がなければ undefined。
 * @param want 期待の値。数は、丸めの違いだけなら同じとみなす。文字列は本体の文字コードで比べる。
 * @returns 同じなら true。
 * @throws 期待の文字列に、本体にない文字があるとき。
 */
function hasValue(got: string | undefined, want: Value): boolean {
  if (got === undefined) return false;
  if (typeof want === "number") return Number(got) === want || Math.abs(Number(got) - want) <= Math.abs(want) * 1e-9;
  return got === JSON.stringify(shownText(Buffer.from(codesOf(want))));
}

/**
 * 文字列を本体の文字コードにする。
 * @param text 文字列。半角カナと ¥ は本体のコードに直し、制御文字と 7Fh〜FFh はそのままのコードにする。
 * @returns 本体の文字コード。
 * @throws 本体にない文字があるとき。
 */
function codesOf(text: string): number[] {
  return [...text].flatMap(character => {
    const code = character.charCodeAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0xff && character !== "¥")) return [code];
    // encodeSource は行番号で始まる行だけを変換するので、前に「1」を付けて 2 バイト目を取る。
    const { bytes, unsupported } = encodeSource(`1${character}`);
    if (unsupported) {
      throw new Error(L(`本体にない文字です: ${character}`, `Not a character of the machine: ${character}`));
    }
    return [bytes[1]];
  });
}

// ---- テストを動かす ----

/**
 * テストファイル 1 つのテストを動かす。プログラムを入れた直後の本体の状態を 1 度だけ保存し、
 * どの件もそこから始める。
 * @param client BASIC のプロンプトで待っている本体。
 * @param target テストするプログラム。間違い（errors）のないもの。
 * @param spec テストファイルの中身。
 * @param options folder は "picture" のファイルを探すフォルダ（省くとプログラムのフォルダ）、
 *   only は動かすテストの名前（省くと全部）、log は知らせを出す先、onResult は 1 件終わるたびに呼ぶ関数、
 *   cancelled は取り消されたかどうかを返す関数（1 件ごとに見る）。
 * @returns 動かした件の結果。
 * @throws プログラムを本体に入れられないとき。
 */
export async function runTests(
  client: EmulatorClient,
  target: TestTarget,
  spec: TestFile,
  options: {
    folder?: string;
    only?: ReadonlySet<string>;
    log?: (text: string) => void;
    onResult?: (result: TestResult) => void;
    cancelled?: () => boolean;
  } = {},
): Promise<TestResult[]> {
  const program = target instanceof Program ? target : undefined;
  let session: BasicSession | undefined;
  let calls = new Map<string, number>();
  if (program) {
    await loadProgram(client, program, options.log);
  } else {
    const { source, lines } = withCalls((target as BasicTarget).source, spec);
    calls = lines;
    session = await BasicSession.load(client, path.basename(target.file), source, options.log);
  }
  try {
    return await runEach(client, target, program, calls, spec, options, session);
  } finally {
    session?.dispose();
  }
}

/** runTests の options。 */
type RunOptions = Parameters<typeof runTests>[3] & object;

/**
 * プログラムの入った本体で、テストを 1 件ずつ動かす。1 件の失敗は、ほかの件に影響しない。
 * @param client プログラムを入れた本体。
 * @param target テストするプログラム。
 * @param program アセンブリのプログラム。BASIC なら undefined。
 * @param calls BASIC の "call" の値と、それを呼ぶ行の番号。
 * @param spec テストファイルの中身。
 * @param options runTests の options。
 * @param session 読み込んだ BASIC のプログラム。アセンブリなら undefined。
 * @returns 動かした件の結果。
 */
async function runEach(
  client: EmulatorClient,
  target: TestTarget,
  program: Program | undefined,
  calls: ReadonlyMap<string, number>,
  spec: TestFile,
  options: RunOptions,
  session?: BasicSession,
): Promise<TestResult[]> {
  const base = await client.saveState();
  const watch = await BasicWatch.create(client);
  const pictureFolder = options.folder ?? path.dirname(target.file);
  const results: TestResult[] = [];
  for (const test of spec.tests) {
    if (options.only && !options.only.has(test.name)) continue;
    if (options.cancelled?.()) break;
    const started = Date.now();
    const runner = new CaseRunner(client, program, calls, watch, test, pictureFolder);
    try {
      await client.loadState(base);
      session?.restoreDisk();
      await runner.run();
      await runner.check();
    } catch (error) {
      runner.messages.push(error instanceof Error ? error.message : String(error));
    }
    const result: TestResult = {
      name: test.name,
      passed: runner.messages.length === 0,
      messages: runner.messages,
      durationMs: Date.now() - started,
    };
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}

/** テスト 1 件を動かして（run）、期待と比べる（check）。違ったことは messages にためる。 */
class CaseRunner {
  /** 期待と違ったこと。空なら合格。 */
  readonly messages: string[] = [];
  /** 終わったときのレジスタの値。ルーチンが戻らなかったときは undefined で、レジスタは比べない。 */
  private registers?: Registers;
  /** 時間内に終わらなかったときの注釈。画面の文字が見つからないときの文に付ける。 */
  private running = "";
  /** 最初に見つけた BASIC のエラー。その後に画面から消えても覚えておく。 */
  private error?: string;
  /** "keys" で ON/BRK を押したら true。その後の Break はエラーにしない。 */
  private broken = false;
  /** BASIC のサブルーチンを呼ぶ行。BASIC の "call" がなければ undefined。 */
  private readonly call?: string;
  /** プロンプトで打つ行。undefined なら、機械語のルーチンを直接呼ぶ。 */
  private readonly line?: string;

  /**
   * @param client 接続している本体。
   * @param program アセンブリのプログラム。BASIC なら undefined。
   * @param calls BASIC の "call" の値と、それを呼ぶ行の番号。
   * @param watch BASIC の状態を調べるもの。
   * @param test 動かすテスト。
   * @param pictureFolder "picture" のファイルを探すフォルダ。
   */
  constructor(
    private readonly client: EmulatorClient,
    private readonly program: Program | undefined,
    calls: ReadonlyMap<string, number>,
    private readonly watch: BasicWatch,
    private readonly test: TestCase,
    private readonly pictureFolder: string,
  ) {
    this.call = !program && test.call !== undefined ? `GOTO ${calls.get(String(test.call))}` : undefined;
    // BASIC のプログラムで "call" も "basic" もなければ RUN。両方あれば "basic" は準備（DIM など）で、先に打つ。
    this.line = this.call ?? test.basic ?? (program ? undefined : "RUN");
  }

  /**
   * "memory" を書いて、ルーチンか BASIC を動かす。
   * @throws 準備ができず、動かせないとき。
   */
  async run(): Promise<void> {
    for (const [where, data] of Object.entries(this.test.memory ?? {})) {
      await writeBytes(this.client, this.program, where, bytesOf(data));
    }
    const limit = this.test.maxCycles ?? CPU_HZ * 5;
    if (this.line !== undefined) {
      await this.runBasic(this.line, limit);
    } else {
      await this.runRoutine(this.program!, limit);
    }
  }

  // ---- 動かす ----

  /**
   * BASIC の行を打って、終わるか時間が来るまで動かし、"keys" を押す。
   * @param line 打つ行。
   * @param limit かけてよいサイクル数。
   * @throws 準備の "basic" が終わらないか、変数を入れられないとき。
   */
  private async runBasic(line: string, limit: number): Promise<void> {
    const { client, test } = this;
    await client.tap("C-CE");
    if (this.call !== undefined && test.basic !== undefined) await this.prepare(test.basic);
    if (test.variables) await this.setVariables(test.variables);
    if (this.call !== undefined) await client.write(MARK_ADDRESS, Uint8Array.of(0));

    await this.typeText(line.endsWith("\n") ? line : line + "\n");
    // 行を打つ間の時間は、上限に数えない。
    const run = await client.run(CPU_HZ * 120, { untilTyped: true, settle: CPU_HZ / 2 });
    if (run.reason === "exception") this.messages.push(undefinedInstruction(run.pc));

    // "type" を 1 行ずつ打つ。最後の行は、改行で終わっていなければ Enter を押さない。
    let spent = CPU_HZ / 2;
    for (const [i, answer] of (test.type ?? "").split("\n").entries()) {
      const more = i < (test.type ?? "").split("\n").length - 1;
      if (answer === "" && !more) break;
      await this.enter(answer + (more ? "\n" : ""));
    }

    // 打った行で始まったプログラムが終わる（BUSY が消える）まで、上限の中で待つ。
    while ((await client.mode()).busy && spent < limit) spent += (await client.run(CPU_HZ / 4)).cycles;
    // エラーの文が出るのは、BUSY が消えた少し後。
    if (!(await client.mode()).busy) await client.run(CPU_HZ / 4);
    await this.look();
    if (spent >= limit && !test.keys && (await client.mode()).busy) {
      this.running = L(`（まだ実行中です。maxCycles ${limit}）`, ` (still running: maxCycles ${limit})`);
    }

    await this.pressKeys(test.keys ?? []);
    this.registers = await client.registers();
  }

  /**
   * "call" の前の準備の BASIC を打って、終わるのを確かめる。
   * @param basic 打つ行。
   * @throws エラーになったか、まだ動いているとき。
   */
  private async prepare(basic: string): Promise<void> {
    await this.enter(basic.endsWith("\n") ? basic : basic + "\n");
    const ready = await this.watch.look();
    if (ready.state !== "ended") {
      throw new Error(
        L(
          `準備の "basic" が終わりません（${ready.error ?? ready.state}）。`,
          `The "basic" before the call did not end (${ready.error ?? ready.state}).`,
        ),
      );
    }
  }

  /**
   * 変数を、プロンプトで代入を打って入れ、入ったことを確かめる。
   * @param variables 変数の名前と値。
   * @throws 入らなかったとき（DIM していない配列など）。
   */
  private async setVariables(variables: Readonly<Record<string, Value>>): Promise<void> {
    await this.enter(assignments(variables));
    const now = await this.readVariables();
    for (const [name, value] of Object.entries(variables)) {
      if (!hasValue(findVariable(now, name)?.value, value)) {
        throw new Error(
          L(
            `変数 ${name} に ${JSON.stringify(value)} を入れられません（今の値 ${findVariable(now, name)?.value ?? "なし"}）。`,
            `The variable ${name} cannot be set to ${JSON.stringify(value)} (it is ${findVariable(now, name)?.value ?? "not there"}).`,
          ),
        );
      }
    }
  }

  /**
   * キーを順に押す。1 つは 0.2 秒押して、離してから 1 秒待つ。押すたびにエラーの表示を見る。
   * @param keys キーの名前。"wait:秒" は押さずに待つ。
   */
  private async pressKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const pause = /^wait:(\d+(?:\.\d+)?)$/i.exec(key);
      if (pause) {
        await this.client.run(CPU_HZ * Number(pause[1]));
      } else {
        this.broken = this.broken || key.toUpperCase() === "ON/BRK";
        await this.client.key(key, true);
        await this.client.run(CPU_HZ / 5);
        await this.client.key(key, false);
        await this.client.run(CPU_HZ);
      }
      await this.look();
    }
  }

  /**
   * 機械語のルーチンを直接呼んで、戻るまで動かす。戻らなければ、その理由を失敗にする。
   * @param program ルーチンのあるプログラム。
   * @param limit かけてよいサイクル数。
   */
  private async runRoutine(program: Program, limit: number): Promise<void> {
    const entry = program.entry(this.test.call as string | undefined);
    const registers: Record<string, number> = {};
    for (const [name, value] of Object.entries(this.test.registers ?? {})) {
      registers[name.toUpperCase()] = valueOf(program, value);
    }
    await this.client.call(entry, this.test.return !== "near", registers);
    const run = await this.client.run(limit);
    if (run.reason === "return") {
      this.registers = run.registers;
    } else if (run.reason === "timeout") {
      const at = `PC=${hex5(run.pc)}${program.symbolFor(run.pc) ? " " + program.symbolFor(run.pc) : ""}`;
      this.messages.push(
        L(`${limit} サイクル以内に戻りませんでした（${at}）。`, `Did not return within ${limit} cycles (${at}).`),
      );
    } else if (run.reason === "exception") {
      this.messages.push(undefinedInstruction(run.pc));
    } else {
      this.messages.push(
        L(`ブレークポイントで止まりました（PC=${hex5(run.pc)}）。`, `Stopped at a breakpoint (PC=${hex5(run.pc)}).`),
      );
    }
  }

  // ---- 本体とのやり取り ----

  /**
   * 今の BASIC の状態を見る。エラーがあれば、最初の 1 つを覚える。
   * @returns "running"、"ended"、"error"、"menu" のどれか。
   */
  private async look(): Promise<string> {
    const now = await this.watch.look(this.broken);
    this.error ??= now.error;
    return now.state;
  }

  /**
   * 文字をキーで打つ予約をする。打てない文字があれば失敗にする。実際に打たれるのは、次に動かしたとき。
   * @param text 打つ文字。改行は Enter。
   */
  private async typeText(text: string): Promise<void> {
    const typed = await this.client.type(text);
    if (typed.skipped) {
      this.messages.push(
        L(
          `キーで入力できない文字を省きました: ${typed.skipped}`,
          `Left out characters that cannot be typed on the keys: ${typed.skipped}`,
        ),
      );
    }
  }

  /**
   * 文字を打って、打ち終わって 0.5 秒たつまで動かす。
   * @param text 打つ文字。改行は Enter。
   */
  private async enter(text: string): Promise<void> {
    await this.typeText(text);
    await this.client.run(CPU_HZ * 120, { untilTyped: true, settle: CPU_HZ / 2 });
  }

  /**
   * 今の BASIC の変数を RAM から読む。
   * @returns 変数の一覧。
   */
  private async readVariables(): ReturnType<BasicSession["variables"]> {
    const { variables } = await readBasicVariables(
      (at, n) => this.client.read(at, n),
      this.client.info?.internalKB ?? 32,
    );
    return variables;
  }

  // ---- 期待と比べる ----

  /**
   * "expect" に書かれたことを全部確かめる。"expect" がなくても、BASIC の終わり方は見る。
   * @throws "expect" の値を読めないとき。
   */
  async check(): Promise<void> {
    const expect = this.test.expect ?? {};
    if (this.registers) this.checkRegisters(this.registers, expect.registers ?? {});
    for (const [where, data] of Object.entries(expect.memory ?? {})) await this.checkMemory(where, bytesOf(data));
    if (this.line !== undefined) await this.checkState(expect);
    if (expect.variables) await this.checkVariables(expect.variables);
    if (expect.screen !== undefined) await this.checkScreen(expect.screen);
    if (expect.picture !== undefined) await this.checkPicture(expect.picture);
  }

  /**
   * レジスタを比べる。
   * @param registers 終わったときの値。
   * @param expected 期待の名前と値。
   */
  private checkRegisters(registers: Registers, expected: Readonly<Record<string, Value>>): void {
    for (const [name, value] of Object.entries(expected)) {
      const got = register(registers, name);
      const want = valueOf(this.program, value);
      if (got === undefined) {
        this.messages.push(L(`レジスタ ${name} はありません。`, `There is no register ${name}.`));
      } else if (got !== want) {
        this.messages.push(
          L(
            `${name.toUpperCase()}: 期待 ${want}（${hex(want)}）、実際 ${got}（${hex(got)}）`,
            `${name.toUpperCase()}: expected ${want} (${hex(want)}), got ${got} (${hex(got)})`,
          ),
        );
      }
    }
  }

  /**
   * メモリの 1 か所を比べる。
   * @param where 場所。"(名前)" は内部 RAM（読むだけなので FFh まで）。
   * @param want 期待のバイト。
   */
  private async checkMemory(where: string, want: number[]): Promise<void> {
    const { address, inside } = placeOf(this.program, where);
    if (inside && (address < 0 || address + want.length > 256)) {
      this.messages.push(
        L(
          `${where} は内部 RAM（00h〜FFh）の外です（${hex5(address)}）。外部メモリなら括弧を付けません。`,
          `${where} is outside internal RAM, 00h-FFh (${hex5(address)}). Memory is written without the brackets.`,
        ),
      );
      return;
    }
    const got = [
      ...(inside
        ? (await this.client.internalMemory()).subarray(address, address + want.length)
        : await this.client.read(address, want.length)),
    ];
    if (got.length !== want.length || got.some((b, i) => b !== want[i])) {
      const wanted = hexBytes(want);
      const actual = hexBytes(got);
      this.messages.push(
        L(
          `${where}（${inside ? hex(address) : hex5(address)}）: 期待 ${wanted}、実際 ${actual}`,
          `${where} (${inside ? hex(address) : hex5(address)}): expected ${wanted}, got ${actual}`,
        ),
      );
    }
  }

  /**
   * BASIC の終わり方と、エラーの文を比べる。
   *
   * 期待がなければ、BASIC の外に出たとき（暴走）は失敗にする。BASIC のプログラムのテストでは、
   * エラーも失敗で、サブルーチンは RETURN で戻ることまで確かめる。プログラムは動き続けていてもよい。
   * @param expect 期待すること。
   */
  private async checkState(expect: Expectations): Promise<void> {
    const now = await this.look();
    let state = this.error !== undefined ? "error" : "ended";
    if (now === "menu" || now === "running") state = now;
    const wanted = expect.state ?? (expect.error !== undefined ? "error" : undefined);
    const shown = ((await this.client.screen()).text ?? "").trim();

    const wrong =
      wanted !== undefined
        ? state !== wanted
        : state === "menu" ||
          // BASIC の行を打ったテストでは、エラーで止まったら、アセンブリのプログラムでも失敗にする。
          (state === "error" && (!this.program || this.line !== undefined)) ||
          (!this.program && this.call !== undefined && state === "running");
    if (wrong) {
      const error = this.error;
      this.messages.push(
        L(
          `状態: 期待 ${wanted ?? "ended か running"}、実際 ${state === "menu" ? L("BASIC の外（暴走）", "") : state}${error ? `（${error}）` : ""}。画面:\n${shown}`,
          `State: expected ${wanted ?? "ended or running"}, got ${state === "menu" ? "out of BASIC (a crash)" : state}${error ? ` (${error})` : ""}. Screen:\n${shown}`,
        ),
      );
    }

    if (
      this.call !== undefined &&
      wanted === undefined &&
      state === "ended" &&
      (await this.client.read(MARK_ADDRESS, 1))[0] !== MARK
    ) {
      this.messages.push(
        L(
          "RETURN で戻りませんでした（サブルーチンの中で終わっています）。",
          "It did not RETURN: the program ended inside the subroutine.",
        ),
      );
    }

    if (expect.error !== undefined && !(this.error ?? "").includes(expect.error)) {
      this.messages.push(
        L(
          `エラー: 期待「${expect.error}」、実際「${this.error ?? "なし"}」`,
          `Error: expected "${expect.error}", got "${this.error ?? "none"}"`,
        ),
      );
    }
  }

  /**
   * BASIC の変数を比べる。
   * @param expected 期待の名前と値。
   */
  private async checkVariables(expected: Readonly<Record<string, Value>>): Promise<void> {
    const variables = await this.readVariables();
    for (const [name, want] of Object.entries(expected)) {
      const got = findVariable(variables, name)?.value;
      if (!hasValue(got, want)) {
        this.messages.push(
          L(
            `${name}: 期待 ${JSON.stringify(want)}、実際 ${got ?? "（変数がない）"}`,
            `${name}: expected ${JSON.stringify(want)}, got ${got ?? "(no such variable)"}`,
          ),
        );
      }
    }
  }

  /**
   * 液晶に文字が出ているかどうかを確かめる。
   * @param expected 期待の文字。一覧なら、その全部。
   */
  private async checkScreen(expected: string | readonly string[]): Promise<void> {
    const text = (await this.client.screen()).text ?? "";
    for (const want of typeof expected === "string" ? [expected] : expected) {
      if (!text.includes(want)) {
        this.messages.push(
          L(
            `画面に「${want}」がありません${this.running}。画面:\n${text}`,
            `"${want}" is not on the screen${this.running}. Screen:\n${text}`,
          ),
        );
      }
    }
  }

  /**
   * 液晶の全部のドットを、絵のファイルと比べる。
   * @param picture .lcd か .pixels のファイル。テストファイルからの相対パス。
   * @throws ファイルを読めないとき。
   */
  private async checkPicture(picture: string): Promise<void> {
    const want = decodeLcd(fs.readFileSync(path.resolve(this.pictureFolder, picture)));
    const shown = Buffer.from((await this.client.screen()).pixels, "base64");
    if (!want) {
      this.messages.push(L(`${picture} は LCD の絵ではありません。`, `${picture} is not an LCD picture.`));
      return;
    }
    // 画面は 1 ドット 1 ビットで、左のドットが上位のビット。
    const wrong = [...want.dots.keys()].filter(i => ((shown[i >> 3] >> (7 - (i & 7))) & 1) !== want.dots[i]);
    if (wrong.length > 0) {
      this.messages.push(
        L(
          `${picture} と ${wrong.length} ドット違います（最初は x=${wrong[0] % WIDTH}, y=${Math.floor(wrong[0] / WIDTH)}。全部で ${WIDTH * HEIGHT} ドット）。`,
          `${wrong.length} of ${WIDTH * HEIGHT} dots differ from ${picture} (the first at x=${wrong[0] % WIDTH}, y=${Math.floor(wrong[0] / WIDTH)}).`,
        ),
      );
    }
  }
}

/**
 * 未定義命令で止まったときの文を作る。
 * @param pc 止まったアドレス。
 * @returns 失敗の文。
 */
function undefinedInstruction(pc: number): string {
  return L(`未定義命令で止まりました（PC=${hex5(pc)}）。`, `Stopped on an undefined instruction (PC=${hex5(pc)}).`);
}
