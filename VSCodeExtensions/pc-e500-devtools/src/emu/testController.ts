// テスト エクスプローラー。*.e500test.json のテストを並べ、エミュレータで動かして結果を出す。
// テストの 1 件は、ルーチンの呼び出しか BASIC の行。中身を動かすのは testfile.ts。
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AsmHost } from "../asm/assembler";
import { EmulatorClient } from "./client";
import { assemblerOptions, machineConfig, showSetupError } from "./config";
import { startMachine } from "./prepare";
import { parseTestFile, runTests, TestFile, testLine, TestResult, TestTarget, testTarget } from "./testfile";
import { L } from "../l10n";

/** テストファイルの探し方。 */
const PATTERN = "**/*.e500test.json";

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
 * 例外を、表示する文にする。
 * @param error 捕まえたもの。
 * @returns Error ならその文。ほかは文字列にしたもの。
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * テストファイルを読んで、中身を確かめる。
 * @param uri テストファイル。
 * @returns text はファイルの文字、spec は中身。間違いがあれば spec はなく、error にその文がある。
 * @throws ファイルを読めないとき。
 */
async function readTestFile(uri: vscode.Uri): Promise<{ text: string; spec?: TestFile; error?: string }> {
  const text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  try {
    return { text, spec: parseTestFile(text) };
  } catch (error) {
    return { text, error: messageOf(error) };
  }
}

/**
 * テスト エクスプローラーに PC-E500 のテストを登録する。
 * @param context 拡張のコンテキスト。登録したものは、拡張の終わりに片付ける。
 */
export function registerTests(context: vscode.ExtensionContext): void {
  const controller = vscode.tests.createTestController("pcE500.tests", "PC-E500");
  context.subscriptions.push(controller);

  // ---- 並び: ファイルごとに 1 つの項目、その下にテスト 1 件ごとの項目 ----

  /**
   * ファイルの項目を作るか、今の中身に合わせて作り直す。
   * @param uri テストファイル。
   * @returns ファイルの項目。中身に間違いがあれば、項目の error にその文が入る。
   */
  const refreshFile = async (uri: vscode.Uri): Promise<vscode.TestItem | undefined> => {
    const id = uri.toString();
    let file = controller.items.get(id);
    if (!file) {
      file = controller.createTestItem(id, path.basename(uri.fsPath), uri);
      controller.items.add(file);
    }
    const { text, spec, error } = await readTestFile(uri);
    file.error = error;
    const children: vscode.TestItem[] = [];
    for (const test of spec?.tests ?? []) {
      const item = controller.createTestItem(`${id}#${test.name}`, test.name, uri);
      const line = testLine(text, test.name);
      item.range = new vscode.Range(line, 0, line, 0);
      item.description = test.basic !== undefined ? "BASIC" : String(test.call ?? "");
      children.push(item);
    }
    file.children.replace(children);
    return file;
  };

  /** ワークスペースのテストファイルを全部探して並べる。 */
  const discover = async (): Promise<void> => {
    for (const uri of await vscode.workspace.findFiles(PATTERN, "**/node_modules/**")) await refreshFile(uri);
  };
  controller.resolveHandler = async item => {
    // 項目のない呼び出しは、最初に一覧を開いたとき。
    if (!item) {
      await discover();
    } else if (item.uri) {
      await refreshFile(item.uri);
    }
  };
  controller.refreshHandler = async () => {
    controller.items.replace([]);
    await discover();
  };

  const watcher = vscode.workspace.createFileSystemWatcher(PATTERN);
  watcher.onDidCreate(uri => void refreshFile(uri));
  watcher.onDidChange(uri => void refreshFile(uri));
  watcher.onDidDelete(uri => controller.items.delete(uri.toString()));
  context.subscriptions.push(watcher);

  // ---- 実行 ----

  /**
   * 「実行」で選ばれたテストを動かす。
   * @param request 選ばれた項目と、除く項目。
   * @param token 取り消しの知らせ。
   */
  const run = async (request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> => {
    const testRun = controller.createTestRun(request);
    for (const [file, only] of wantedTests(controller, request)) {
      if (token.isCancellationRequested) break;
      if (!file.uri) continue;
      await refreshFile(file.uri);
      const items = itemsToRun(testRun, request, file, only);
      await runFile(context.extensionPath, testRun, file.uri, items, token);
    }
    testRun.end();
  };

  controller.createRunProfile(
    L("実行", "Run"),
    vscode.TestRunProfileKind.Run,
    (request, token) => run(request, token),
    true,
  );
  controller.createRunProfile(
    L("デバッグ", "Debug"),
    vscode.TestRunProfileKind.Debug,
    request => debugTest(request),
    true,
  );
}

/**
 * どのファイルのどのテストを動かすかをまとめる。
 * @param controller テストの一覧。
 * @param request 選ばれた項目。なければ全部のファイル。
 * @returns ファイルの項目と、動かすテストの名前。名前の集まりが undefined なら、ファイルの全部。
 */
function wantedTests(
  controller: vscode.TestController,
  request: vscode.TestRunRequest,
): Map<vscode.TestItem, Set<string> | undefined> {
  const wanted = new Map<vscode.TestItem, Set<string> | undefined>();
  const roots: vscode.TestItem[] = [];
  if (request.include) {
    roots.push(...request.include);
  } else {
    controller.items.forEach(i => roots.push(i));
  }
  for (const item of roots) {
    if (item.parent) {
      // ファイル全体がもう選ばれていれば、その中の 1 件を足すことはない。
      if (wanted.has(item.parent) && wanted.get(item.parent) === undefined) continue;
      const names = wanted.get(item.parent) ?? new Set<string>();
      names.add(item.label);
      wanted.set(item.parent, names);
    } else {
      wanted.set(item, undefined);
    }
  }
  return wanted;
}

/**
 * ファイルの中の、動かすテストの項目を集めて、実行待ちの印を付ける。
 * @param testRun 今の実行。
 * @param request 除く項目のある依頼。
 * @param file ファイルの項目。
 * @param only 動かすテストの名前。undefined なら全部。
 * @returns テストの名前と項目。
 */
function itemsToRun(
  testRun: vscode.TestRun,
  request: vscode.TestRunRequest,
  file: vscode.TestItem,
  only: Set<string> | undefined,
): Map<string, vscode.TestItem> {
  const items = new Map<string, vscode.TestItem>();
  file.children.forEach(child => {
    if (!only || only.has(child.label)) {
      items.set(child.label, child);
      testRun.enqueued(child);
    }
  });
  if (request.exclude) {
    for (const excluded of request.exclude) {
      if (excluded === file) {
        items.clear();
      } else if (excluded.parent === file) {
        items.delete(excluded.label);
      }
    }
  }
  return items;
}

/**
 * ファイル 1 つのテストを、起動したばかりの本体 1 台で動かして、結果を出す。
 * プログラムを読めない、本体を起動できないなど、始められないときは全部の件をその理由で失敗にする。
 * @param extensionPath 拡張のフォルダ。
 * @param testRun 今の実行。
 * @param uri テストファイル。
 * @param items 動かすテストの名前と項目。
 * @param token 取り消しの知らせ。
 */
async function runFile(
  extensionPath: string,
  testRun: vscode.TestRun,
  uri: vscode.Uri,
  items: Map<string, vscode.TestItem>,
  token: vscode.CancellationToken,
): Promise<void> {
  /**
   * 動かすはずだった全部の件を、同じ理由で失敗にする。
   * @param message 失敗の理由。
   */
  const failAll = (message: string): void => {
    for (const item of items.values()) testRun.errored(item, new vscode.TestMessage(message));
  };

  const { spec, error } = await readTestFile(uri);
  if (!spec) {
    failAll(error ?? L("テストファイルを読めません。", "Cannot read the test file."));
    return;
  }

  // プログラム。開いているエディタの、まだ保存していない内容も使う。
  const programPath = path.resolve(path.dirname(uri.fsPath), spec.program);
  let program: TestTarget;
  try {
    const programUri = vscode.Uri.file(programPath);
    const document = await vscode.workspace.openTextDocument(programUri);
    program = testTarget(programPath, document.getText(), () => ({
      host: fileHost,
      ...assemblerOptions(programUri),
    }));
    if (program.errors.length) {
      failAll(L("プログラムの間違い:", "Mistakes in the program:") + `\n${program.errors.join("\n")}`);
      return;
    }
  } catch (e) {
    const why = messageOf(e);
    failAll(L(`プログラム ${spec.program} を読めません: ${why}`, `Cannot read the program ${spec.program}: ${why}`));
    return;
  }

  let client: EmulatorClient;
  try {
    client = await startMachine(machineConfig(extensionPath, uri), text => testRun.appendOutput(text + "\r\n"));
  } catch (e) {
    failAll(messageOf(e));
    void showSetupError(e);
    return;
  }

  // 取り消されたら本体を止める。長い実行の途中でも、待っている要求がそこで終わる。
  const stop = token.onCancellationRequested(() => client.dispose());
  try {
    for (const item of items.values()) testRun.started(item);
    await runTests(client, program, spec, {
      folder: path.dirname(uri.fsPath),
      only: new Set(items.keys()),
      cancelled: () => token.isCancellationRequested,
      log: text => testRun.appendOutput(text + "\r\n"),
      onResult: result => showResult(testRun, items.get(result.name), result),
    });
  } catch (e) {
    // 取り消したときの失敗は、テストの結果ではない。
    if (!token.isCancellationRequested) failAll(messageOf(e));
  } finally {
    stop.dispose();
    client.dispose();
  }
}

/**
 * テスト 1 件の結果を出す。失敗の文は、テストファイルの "name" の行に付ける。
 * @param testRun 今の実行。
 * @param item テストの項目。なければ何もしない。
 * @param result 結果。
 */
function showResult(testRun: vscode.TestRun, item: vscode.TestItem | undefined, result: TestResult): void {
  if (!item) return;
  if (result.passed) {
    testRun.passed(item, result.durationMs);
  } else {
    const message = new vscode.TestMessage(result.messages.join("\n"));
    if (item.uri && item.range) message.location = new vscode.Location(item.uri, item.range);
    testRun.failed(item, message, result.durationMs);
  }
}

/**
 * 「デバッグ」で選ばれたテスト 1 件を、デバッガーで始める。レジスタとメモリをテストのとおりに置き、
 * ルーチンの先頭で止める。BASIC のテストはデバッグできないので、そう知らせる。
 * @param request 選ばれた項目。
 */
async function debugTest(request: vscode.TestRunRequest): Promise<void> {
  const item = request.include?.find(i => i.parent);
  if (!item?.uri || !item.parent) {
    void vscode.window.showInformationMessage(L("デバッグするテストを1つ選んでください。", "Pick one test to debug."));
    return;
  }

  const { spec } = await readTestFile(item.uri);
  const test = spec?.tests.find(t => t.name === item.label);
  if (!spec || !test) return;
  if (test.basic !== undefined || !/\.asm$|\.s$|\.e500asm$/i.test(spec.program)) {
    void vscode.window.showInformationMessage(
      L(
        "BASIC のテストはデバッグできません。ブレークポイントを置いて通常のデバッグで CALL してください。",
        "A BASIC test cannot be debugged. Set a breakpoint and CALL it in a normal debug session.",
      ),
    );
    return;
  }

  await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(item.uri), {
    type: "pc-e500",
    request: "launch",
    name: L(`テスト: ${test.name}`, `Test: ${test.name}`),
    program: path.resolve(path.dirname(item.uri.fsPath), spec.program),
    mode: "direct",
    entry: test.call,
    return: test.return ?? "far",
    registers: test.registers,
    memory: test.memory,
    stopOnEntry: true,
    stopOnReturn: true,
  });
}
