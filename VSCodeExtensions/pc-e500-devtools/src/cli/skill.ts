// AI アシスタント用のスキル（skills/pc-e500）を置く、本文を出す。
// 置く場所は、Claude Code が .claude/skills、Codex が .agents/skills。
import * as fs from "node:fs";
import * as path from "node:path";

/** スキルを置く場所（Claude Code は .claude/skills、Codex は .agents/skills）。プロジェクトのフォルダでも、ホームのフォルダでも同じ。 */
const PLACES = [".claude/skills/pc-e500", ".agents/skills/pc-e500"];

/** スキルを置いた結果。どちらもファイルのフルパスで、中身が同じだったファイルは入らない。 */
export interface Placed {
  /** 書いたファイル。 */
  written: string[];
  /** 中身が違うので、そのまま残したファイル。 */
  kept: string[];
}

/**
 * スキルの元のフォルダを返す。
 * リポジトリの中で動いているときは先頭の skills、インストールした拡張では npm run copy:skill が作った写し。
 * @param extension 拡張のフォルダ。
 * @returns スキルのフォルダ。
 */
export function skillFolder(extension: string): string {
  const repository = path.resolve(extension, "..", "..", "skills", "pc-e500");
  return path.basename(path.dirname(extension)) === "VSCodeExtensions" && fs.existsSync(repository)
    ? repository
    : path.join(extension, "skills", "pc-e500");
}

/**
 * SKILL.md を、先頭のフロントマター（名前と説明）と本文に分ける。
 * @param text SKILL.md の中身。
 * @returns head は --- の行も含むフロントマター、body は本文。どちらも行末を LF にそろえる。
 * @throws フロントマターがないとき。
 */
function split(text: string): { head: string; body: string } {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (!match) throw new Error("SKILL.md has no front matter");
  return { head: match[0].replace(/\r\n/g, "\n"), body: text.slice(match[0].length).replace(/\r\n/g, "\n") };
}

/**
 * e500 guide 名前 で読める名前（references/ のファイル）を返す。
 * @param extension 拡張のフォルダ。
 * @returns 拡張子を除いたファイル名。名前の順。
 */
export function guideTopics(extension: string): string[] {
  return fs
    .readdirSync(path.join(skillFolder(extension), "references"))
    .filter(f => f.endsWith(".md"))
    .map(f => f.slice(0, -3))
    .sort();
}

/**
 * e500 guide が出す、スキルの本文を返す。references/ へのリンクは、それを出すコマンドに直す。
 * @param extension 拡張のフォルダ。
 * @param topic references/ の名前。省略すると SKILL.md の本文（フロントマターは除く）。
 * @returns 本文。その名前がなければ undefined。
 */
export function guideText(extension: string, topic?: string): string | undefined {
  const folder = skillFolder(extension);
  if (topic !== undefined && !guideTopics(extension).includes(topic)) return undefined;
  const file = topic === undefined ? path.join(folder, "SKILL.md") : path.join(folder, "references", `${topic}.md`);
  let text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (topic === undefined) text = split(text).body.replace(/^\n+/, "");
  return text.replace(
    /\[([^\]]*)\]\((?:references\/)?([a-z]+)\.md(#[^)]*)?\)/g,
    (all, label: string, name: string, at: string | undefined) =>
      guideTopics(extension).includes(name)
        ? `\`e500 guide ${name}\`${at ? `（${at.slice(1)}）` : ""}${label.includes(".md") ? "" : `（${label}）`}`
        : all,
  );
}

/** e500 setup が置いた SKILL.md の印。これがないものは、使う人が置いた別のスキルとみなす。 */
export const STUB_MARK = "<!-- e500 setup -->";

/**
 * e500 setup がホームに置く SKILL.md の中身を返す。
 * スキルの名前と説明に、本文を出すコマンドの案内だけを付ける。本文を写さないので、古くならない。
 * @param extension 拡張のフォルダ。
 * @returns SKILL.md の中身。
 */
export function stubText(extension: string): string {
  return (
    split(fs.readFileSync(path.join(skillFolder(extension), "SKILL.md"), "utf8")).head +
    `
# PC-E500 シリーズのプログラム

${STUB_MARK}
このスキルの本文は、コマンドが出す（いつも最新の版）。**作業を始める前に、次を実行して出力を全部読み、その指示に従う。**

1. \`npx -y pc-e500-tools@latest guide\` を実行する（いつも最新の版が出る）。npx がないか、ネットにつながらずに失敗したときだけ、\`e500 guide\` を実行する。
2. 本文の \`e500 guide 名前\`（basic、assembly、game など）は、その作業になったときに実行して読む。
3. 本文の \`e500 …\` は、\`e500\` があればそれで、なければ \`npx -y pc-e500-tools@latest …\` で実行する。

このファイルは \`e500 setup\` が置いた入口で、書き換えない。
`
  );
}

/**
 * ホームのフォルダに、スキルの入口（stubText）を置く。
 * @param home ホームのフォルダ。
 * @param extension 拡張のフォルダ。
 * @param force 入口ではない SKILL.md（使う人が置いたもの）も置き換えるか。false なら残す。
 * @returns 書いたファイルと、残したファイル。
 */
export function installStub(home: string, extension: string, force: boolean): Placed {
  const text = stubText(extension);
  const written: string[] = [];
  const kept: string[] = [];
  for (const place of PLACES) {
    const to = path.join(home, place, "SKILL.md");
    const old = fs.existsSync(to) ? fs.readFileSync(to, "utf8") : undefined;
    if (old === text) continue;
    if (old !== undefined && !old.includes(STUB_MARK) && !force) {
      kept.push(to);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // スキルを丸ごと写したものがあった場合、その references と scripts は古いので消す。
    if (force) {
      for (const old of ["references", "scripts"]) {
        fs.rmSync(path.join(home, place, old), { recursive: true, force: true });
      }
    }
    fs.writeFileSync(to, text);
    written.push(to);
  }
  return { written, kept };
}

/**
 * プロジェクトのフォルダに、スキルを丸ごと写す。
 * @param project プロジェクトのフォルダ。
 * @param extension 拡張のフォルダ。
 * @param force 中身の違うファイルも置き換えるか。false なら残す。
 * @returns 書いたファイルと、残したファイル。
 */
export function installSkill(project: string, extension: string, force: boolean): Placed {
  const from = skillFolder(extension);
  const written: string[] = [];
  const kept: string[] = [];
  const names = fs
    .readdirSync(from, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    // parentPath は Node 18.20 と 20.12 から。それより前は path（Node 24 でなくなった）。
    .map(e => path.relative(from, path.join(e.parentPath ?? e.path, e.name)));
  for (const place of PLACES) {
    for (const name of names) {
      const to = path.join(project, place, name);
      const text = fs.readFileSync(path.join(from, name), "utf8");
      const old = fs.existsSync(to) ? fs.readFileSync(to, "utf8") : undefined;
      if (old === text) continue;
      if (old !== undefined && !force) {
        kept.push(to);
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, text);
      written.push(to);
    }
  }
  return { written, kept };
}
