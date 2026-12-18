// コマンド「新しいプログラムを作成」「新しいドット絵を作成」「INCLUDE ファイルをコピー」「AI 用のスキルを置く」
// 「BIN を作成」の中身。
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AsmHost } from "../asm/assembler";
import { assemblerOptions, diskFolder, ownIncludeFolder } from "../emu/config";
import { hex5, Program } from "../emu/program";
import { installSkill } from "../cli/skill";
import { L } from "../l10n";
import { encodeLcd, HEIGHT, WIDTH } from "../lcd/lcdFile";
import { emptySprite, encodeSpr } from "../lcd/sprFile";
import { samePath } from "../samePath";
import { basicLines, binName, isProgramName, loadMFile, loadMOrigin, sharesName } from "./loadM";
import { templates } from "./templates";

/**
 * ファイルかフォルダがあるか。
 * @param uri 調べる場所。
 * @returns あれば true。読めないときも false。
 */
async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/**
 * 新しいファイルを置くフォルダを決める。
 * @param resource エクスプローラーで右クリックしたもの。ファイルなら、それがあるフォルダを使う。なければ選んでもらう。
 * @returns フォルダ。選ばずに閉じたときは undefined。
 */
async function newProgramFolder(resource: vscode.Uri | undefined): Promise<vscode.Uri | undefined> {
  if (resource?.scheme === "file") {
    const stat = await vscode.workspace.fs.stat(resource);
    return stat.type & vscode.FileType.Directory ? resource : vscode.Uri.joinPath(resource, "..");
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  const start =
    vscode.workspace.workspaceFolders?.[0]?.uri ??
    (active?.scheme === "file" ? vscode.Uri.joinPath(active, "..") : undefined);
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    defaultUri: start,
    title: L("作成先のフォルダ", "Folder for the new files"),
    openLabel: L("ここに作成", "Make It Here"),
  });
  return picked?.[0];
}

/**
 * テンプレートと名前を選んでもらい、新しいプログラムのファイルを作って開く。
 * @param resource エクスプローラーで右クリックしたもの。
 */
export async function newProgram(resource?: vscode.Uri): Promise<void> {
  const kind = await vscode.window.showQuickPick(
    templates().map(t => ({ label: `$(${t.icon}) ${t.label}`, detail: t.detail, template: t })),
    {
      title: L("新しいプログラム: テンプレート", "New program: template"),
    },
  );
  if (!kind) return;
  const folder = await newProgramFolder(resource);
  if (!folder) return;

  const name = await vscode.window.showInputBox({
    title: L("新しいプログラム: 名前", "New program: name"),
    prompt: L(
      "英字で始まる 8 文字までの英数字と _（X: のファイル名にも使います）",
      "Up to 8 letters, digits and _, a letter first (also used for the file on X:)",
    ),
    value: "game",
    validateInput: async value => {
      if (!isProgramName(value)) {
        return L(
          "英字で始まる 8 文字までの英数字と _ にしてください。",
          "Use up to 8 letters, digits and _, a letter first.",
        );
      }
      for (const file of kind.template.files(value)) {
        if (await exists(vscode.Uri.joinPath(folder, file.name))) {
          return L(`${file.name} は既に存在します。`, `${file.name} already exists.`);
        }
      }
      return undefined;
    },
  });
  if (!name) return;

  const files = kind.template.files(name);
  try {
    for (const file of files) {
      await vscode.workspace.fs.writeFile(
        vscode.Uri.joinPath(folder, file.name),
        typeof file.content === "string" ? Buffer.from(file.content, "utf8") : file.content,
      );
    }
    const source = vscode.Uri.joinPath(folder, files[0].name);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(source));
  } catch (error) {
    void vscode.window.showErrorMessage(
      L(
        `プログラムを作成できませんでした: ${error instanceof Error ? error.message : String(error)}`,
        `Could not make the program: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return;
  }

  // 作ったことを知らせ、「実行」が押されたら動かす。
  const run = L("実行", "Run");
  const where = vscode.Uri.joinPath(folder, files[0].name);
  const choice = await vscode.window.showInformationMessage(
    L(
      `${files.map(file => file.name).join("、")} を作成しました。F5 でデバッグできます。`,
      `Made ${files.map(file => file.name).join(", ")}. F5 debugs it.`,
    ),
    run,
  );
  if (choice === run) await vscode.commands.executeCommand("pcE500.runFile", where);
}

/**
 * 空のキャラクタ（.spr）か画面の絵（.lcd）を作り、ドットエディタで開く。
 * @param resource エクスプローラーで右クリックしたもの。
 */
export async function newPicture(resource?: vscode.Uri): Promise<void> {
  // 選べるキャラクタの大きさ（幅、高さ）。
  const sizes: Array<[number, number]> = [
    [8, 8],
    [12, 8],
    [16, 8],
    [16, 16],
    [24, 16],
    [24, 24],
    [32, 32],
  ];
  const kind = await vscode.window.showQuickPick(
    [
      ...sizes.map(([w, h]) => ({
        label: `$(person) ${L("キャラクタ", "Sprite")} ${w}×${h}`,
        description: ".spr",
        extension: "spr",
        bytes: encodeSpr(emptySprite(w, h)),
      })),
      {
        label: `$(device-mobile) ${L("画面の絵", "Screen picture")} 240×32`,
        description: ".lcd",
        extension: "lcd",
        bytes: encodeLcd(new Uint8Array(WIDTH * HEIGHT)),
      },
    ],
    {
      title: L("新しいドット絵（大きさは後で変えられます）", "New dot picture (a sprite's size can be changed later)"),
    },
  );
  if (!kind) return;
  const folder = await newProgramFolder(resource);
  if (!folder) return;
  const name = await vscode.window.showInputBox({
    title: L("新しいドット絵: 名前", "New dot picture: name"),
    value: kind.extension === "spr" ? "player" : "title",
    validateInput: async value => {
      if (!/^[A-Za-z0-9_-]+$/.test(value)) return L("英数字と _ - にしてください。", "Use letters, digits, _ and -.");
      return (await exists(vscode.Uri.joinPath(folder, `${value}.${kind.extension}`)))
        ? L(`${value}.${kind.extension} は既に存在します。`, `${value}.${kind.extension} already exists.`)
        : undefined;
    },
  });
  if (!name) return;
  const uri = vscode.Uri.joinPath(folder, `${name}.${kind.extension}`);
  await vscode.workspace.fs.writeFile(uri, kind.bytes);
  await vscode.commands.executeCommand("vscode.open", uri);
}

/**
 * 拡張の INCLUDE ファイルを、選んだフォルダにコピーする。e500asm で使うときや、書き換えたいときのため。
 * 同じ名前のファイルがあれば、コピーせずに知らせる。
 * @param resource エクスプローラーで右クリックしたもの。なければ開いているファイルのフォルダを使う。
 */
export async function copyIncludes(resource?: vscode.Uri): Promise<void> {
  const from = ownIncludeFolder();
  const names = (await fs.promises.readdir(from)).filter(f => f.endsWith(".inc")).sort();
  // 一覧に添える説明は、ファイルの 1 行目のコメント（「; 名前: 説明」の説明）。
  const firstLines = new Map<string, string>();
  for (const n of names) {
    firstLines.set(
      n,
      (await fs.promises.readFile(path.join(from, n), "utf8")).split(/\r?\n/, 1)[0].replace(/^;\s*[\w.]+:\s*/, ""),
    );
  }
  const picked = await vscode.window.showQuickPick(
    names.map(n => ({ label: n, description: firstLines.get(n), picked: false })),
    {
      canPickMany: true,
      title: L(
        "コピーする INCLUDE ファイル（コピーしなくても INCLUDE できます）",
        "Include files to copy (they can be included without copying)",
      ),
    },
  );
  if (!picked || picked.length === 0) return;

  const folder = await newProgramFolder(
    resource ??
      (vscode.window.activeTextEditor?.document.uri.scheme === "file"
        ? vscode.window.activeTextEditor.document.uri
        : undefined),
  );
  if (!folder) return;

  const copied: string[] = [];
  const kept: string[] = [];
  for (const { label } of picked) {
    const target = vscode.Uri.joinPath(folder, label);
    if (await exists(target)) {
      kept.push(label);
      continue;
    }
    await vscode.workspace.fs.writeFile(target, await fs.promises.readFile(path.join(from, label)));
    copied.push(label);
  }

  if (copied.length > 0) {
    void vscode.window.showInformationMessage(
      L(`コピーしました: ${copied.join("、")}`, `Copied: ${copied.join(", ")}`),
    );
  }
  if (kept.length > 0) {
    void vscode.window.showWarningMessage(
      L(
        `既に存在するためコピーしませんでした: ${kept.join("、")}`,
        `Not copied, as they are there already: ${kept.join(", ")}`,
      ),
    );
  }
}

/**
 * AI アシスタント用のスキルを、ワークスペースのフォルダに置く。中身の違うスキルがあれば、置き換えるか聞く。
 * @param extension 拡張のフォルダ。
 * @param resource エクスプローラーで右クリックしたフォルダ。なければワークスペースのフォルダを使う（いくつかあれば選んでもらう）。
 */
export async function placeSkill(extension: string, resource?: vscode.Uri): Promise<void> {
  let folder = resource;
  if (!folder) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) {
      folder = folders[0].uri;
    } else if (folders.length > 1) {
      folder = (await vscode.window.showWorkspaceFolderPick())?.uri;
    } else {
      void vscode.window.showInformationMessage(L("先にフォルダを開いてください。", "Open a folder first."));
    }
  }
  if (!folder || folder.scheme !== "file") return;
  try {
    const { written, kept } = installSkill(folder.fsPath, extension, false);
    const replace = L("置き換える", "Replace");
    if (
      kept.length > 0 &&
      (await vscode.window.showWarningMessage(
        L(
          "中身の違う AI 用スキルがあります（古い版か、書き換えたもの）。新しいものに置き換えますか？",
          "There is a skill for AI with other contents (an older one, or one you changed). Replace it with the new one?",
        ),
        { modal: true, detail: kept.map(f => path.relative(folder.fsPath, f)).join("\n") },
        replace,
      )) === replace
    ) {
      written.push(...installSkill(folder.fsPath, extension, true).written);
    }

    let result: string;
    if (written.length > 0) {
      result = L(
        `AI 用のスキルを置きました（${written.length} ファイル）。Claude Code、Codex を新しく始めると使えます。`,
        `Placed the skill for AI (${written.length} files). A new session of Claude Code or Codex uses it.`,
      );
    } else if (kept.length > 0) {
      result = L("AI 用のスキルはそのままです。", "The skill for AI is left as it was.");
    } else {
      result = L("AI 用のスキルは最新です。", "The skill for AI is up to date.");
    }
    void vscode.window.showInformationMessage(result);
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

/**
 * ソースをアセンブルして、LOAD M で読む BIN を隣に書き、PC-E500 で打つ行を出力の欄に出す。
 * @param resource エクスプローラーで右クリックしたソース。なければ開いているファイル。
 * @param host INCLUDE、INCBIN のファイルを読む関数。
 * @param output 「PC-E500」の出力の欄。
 */
export async function makeBin(
  resource: vscode.Uri | undefined,
  host: AsmHost,
  output: vscode.OutputChannel,
): Promise<void> {
  const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
  if (!uri || uri.scheme !== "file") {
    void vscode.window.showInformationMessage(
      L(
        "保存した PC-E500 アセンブリのファイルを開いてから実行してください。",
        "Open a saved PC-E500 assembly file first.",
      ),
    );
    return;
  }

  const document = await vscode.workspace.openTextDocument(uri);
  if (document.isDirty) await document.save();
  const program = Program.build(uri.fsPath, document.getText(), { ...assemblerOptions(uri), host });
  if (program.errors.length > 0) {
    const show = L("問題を開く", "Open Problems");
    if (
      await vscode.window.showErrorMessage(
        L(`アセンブルに失敗しました。${program.errors[0]}`, `Assembly failed. ${program.errors[0]}`),
        show,
      )
    ) {
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand("workbench.actions.view.problems");
    }
    return;
  }
  if (program.binary.length === 0) {
    void vscode.window.showErrorMessage(
      L("プログラムが空です（出力されるバイトがありません）。", "The program is empty (it puts out no bytes)."),
    );
    return;
  }

  const name = binName(uri.fsPath);
  const target = path.join(path.dirname(uri.fsPath), name);
  try {
    const bytes = loadMFile(program.origin, program.binary, program.run);
    if (program.inputFiles.some(f => samePath(f, target))) {
      throw new Error(L("プログラムが INCBIN などで使うファイルです。", "The program uses that file (INCBIN ...)."));
    }
    if (!(await mayReplace(target, program.origin, sharesName(uri.fsPath, binName)))) return;
    await fs.promises.writeFile(target, bytes);
    const internalKB = vscode.workspace.getConfiguration("pcE500", uri).get<number>("ramKB", 32);
    showBin(output, target, program, bytes.length, internalKB);
  } catch (error) {
    void vscode.window.showErrorMessage(
      L(
        `${name} を書き込めませんでした: ${error instanceof Error ? error.message : String(error)}`,
        `Could not write ${name}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return;
  }

  // 作ったことを知らせ、次にすることを選んでもらう。
  const toDisk = L("X: フォルダにコピー", "Copy to the X: Folder");
  const reveal = L("エクスプローラーで表示", "Show in Explorer");
  const choice = await vscode.window.showInformationMessage(
    L(`${name} を作成しました。`, `Made ${name}.`),
    toDisk,
    reveal,
  );
  if (choice === reveal) {
    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target));
  } else if (choice === toDisk) {
    await copyToDisk(target, name, program.origin, uri, sharesName(uri.fsPath, binName));
  }
}

/**
 * 作った BIN の大きさと場所、PC-E500 で打つ行を、出力の欄に出す。
 * @param output 「PC-E500」の出力の欄。
 * @param target 書いた BIN。
 * @param program アセンブルしたプログラム。
 * @param fileSize BIN の大きさ（ヘッダーも含むバイト数）。
 * @param internalKB 内蔵 RAM の大きさ（KB）。機械語エリアに収まるかの判断に使う。
 */
function showBin(
  output: vscode.OutputChannel,
  target: string,
  program: Program,
  fileSize: number,
  internalKB: number,
): void {
  const basic = basicLines(program, path.basename(target), internalKB);
  const size = program.areaSize(internalKB);
  output.clear();
  output.appendLine(target);
  output.appendLine(
    L(
      `${fileSize} バイト（ヘッダー 16 ＋ 本体 ${program.binary.length}）、${hex5(program.origin)}〜${hex5(program.end - 1)}、開始 ${hex5(program.entry())}`,
      `${fileSize} bytes (16 of header, ${program.binary.length} of program), ${hex5(program.origin)}-${hex5(program.end - 1)}, starts at ${hex5(program.entry())}`,
    ),
  );
  output.appendLine("");
  if (basic.reserve) {
    output.appendLine(
      L(
        `機械語エリアの確保（${size!.toString(16).toUpperCase()}h バイト。最初に 1 回だけ。メインメニューに戻るので BASIC に入り直す）`,
        `Reserve the machine-code area (${size!.toString(16).toUpperCase()}h bytes, once; it goes to the main menu, so enter BASIC again)`,
      ),
    );
    output.appendLine(`  ${basic.reserve}`);
  } else {
    output.appendLine(
      L(
        "内蔵 RAM の機械語エリア（BFBFF まで）に収まらないアドレスなので、確保の行はありません。",
        "It does not lie in the machine-code area of internal RAM (up to BFBFF), so there is no line to reserve it.",
      ),
    );
  }
  output.appendLine(L("読み込みと実行（RUN モードで）", "Load and run (in RUN mode)"));
  output.appendLine(`  ${basic.load}`);
  output.appendLine(`  ${basic.call}`);
  output.show(true);
}

/**
 * ファイルを書いてよいか確かめる。ないときと、同じ先頭アドレスの LOAD M のファイルのときは聞かずに書く。ほかは聞く。
 * @param target 書くファイル。
 * @param origin 書くプログラムの先頭アドレス。
 * @param others 出力が同じ名前になるほかのソース。あれば、その出力かもしれないので必ず聞く。
 * @returns 書いてよければ true。
 */
async function mayReplace(target: string, origin: number, others: readonly string[] = []): Promise<boolean> {
  let old: Buffer;
  try {
    old = await fs.promises.readFile(target);
  } catch {
    return true;
  }
  if (loadMOrigin(old) === origin && others.length === 0) return true;
  const replace = L("上書き", "Replace");
  return (
    (await vscode.window.showWarningMessage(
      others.length > 0
        ? L(
            `${target} は、${others.join("、")} から作ったものかもしれません（同じ名前になります）。上書きしますか？`,
            `${target} may be made from ${others.join(", ")}, which gets the same name. Replace it?`,
          )
        : L(
            `${target} は、別の形式か別のアドレスのファイルです。上書きしますか？`,
            `${target} is in another format or for another address. Replace it?`,
          ),
      { modal: true },
      replace,
    )) === replace
  );
}

/**
 * 作った BIN を CE-140F の X: フォルダにコピーする。フォルダが決まっていなければ選んでもらい、ユーザー設定に入れる。
 * @param file コピーする BIN。
 * @param name X: フォルダでの名前。
 * @param origin プログラムの先頭アドレス（上書きしてよいかの判断に使う）。
 * @param scope 設定を読むときの対象（ソースのファイル）。
 * @param others 出力が同じ名前になるほかのソース。
 */
async function copyToDisk(
  file: string,
  name: string,
  origin: number,
  scope: vscode.Uri,
  others: readonly string[],
): Promise<void> {
  let folder = diskFolder(scope);
  if (!folder) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      title: L("CE-140F の X: フォルダ（drive-x）", "The CE-140F's X: folder (drive-x)"),
      openLabel: L("選ぶ", "Select"),
    });
    if (!picked?.[0]) return;
    folder = picked[0].fsPath;
    await vscode.workspace.getConfiguration("pcE500").update("diskFolder", folder, vscode.ConfigurationTarget.Global);
  }
  const target = path.join(folder, name);
  try {
    if (!(await mayReplace(target, origin, others))) return;
    await fs.promises.copyFile(file, target);
    void vscode.window.showInformationMessage(L(`コピーしました: ${target}`, `Copied: ${target}`));
  } catch (error) {
    void vscode.window.showErrorMessage(
      L(
        `コピーできませんでした: ${error instanceof Error ? error.message : String(error)}`,
        `Could not copy: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}
