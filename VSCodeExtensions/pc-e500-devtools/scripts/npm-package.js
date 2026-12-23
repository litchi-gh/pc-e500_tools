// npm パッケージ pc-e500-tools を作る。中身は、コマンド e500、スキル、INCLUDE ファイル、デバッグサーバー。
// 先に npm run compile、npm run build:server、npm run copy:skill を済ませておく。
//
//   node scripts/npm-package.js [フォルダ]   → フォルダ/pc-e500-tools-バージョン.tgz（省略すると npm-dist）
//
// 公開は別に行う: npm publish フォルダ/pc-e500-tools-バージョン.tgz
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

/** 拡張のフォルダ。 */
const root = path.resolve(__dirname, "..");
/** できた .tgz を置くフォルダ。 */
const out = path.resolve(process.argv[2] ?? path.join(root, "npm-dist"));
/** パッケージの中身を並べる、作業用のフォルダ。最後に消す。 */
const stage = path.join(out, "package");
/** 拡張の package.json。バージョンとライセンスをここから取る。 */
const extension = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

// 先に作っておくものがなければ、ここで止まる。
for (const need of ["out/cli/main.js", "out/server", "skills/pc-e500/SKILL.md", "inc"]) {
  if (!fs.existsSync(path.join(root, need))) {
    console.error(`${need} is missing: run npm run compile, npm run build:server and npm run copy:skill first.`);
    process.exit(2);
  }
}

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });

/**
 * 拡張のフォルダから、作業用のフォルダに写す。
 * @param {string} from 写すもの（拡張のフォルダからの相対パス）。
 * @param {string} [to] 写す先（作業用のフォルダからの相対パス）。省略すると from と同じ。
 * @param {(file: string) => boolean} [filter] 写すものを選ぶ関数。from からの相対パス（区切りは /）を受け取る。
 */
const copy = (from, to = from, filter = () => true) =>
  fs.cpSync(path.join(root, from), path.join(stage, to), {
    recursive: true,
    filter: file => filter(path.relative(path.join(root, from), file).replace(/\\/g, "/")),
  });

// JavaScript はテストとソースマップを、デバッグサーバーはデバッグ情報を除く。
copy("out", "out", f => !/^test(\/|$)/.test(f) && !f.endsWith(".map") && !f.endsWith(".pdb"));
for (const name of ["inc", "skills", "schemas", "LICENSE"]) copy(name);

// パッケージの package.json と README.md（npm のページに出る）を書く。
const repository = "https://github.com/litchi-gh/pc-e500_tools";
fs.writeFileSync(
  path.join(stage, "package.json"),
  JSON.stringify(
    {
      name: "pc-e500-tools",
      version: extension.version,
      description:
        "e500: write, check and run programs for the SHARP PC-E500 series (SC62015 assembler, BASIC, emulator tests) and the skill for AI assistants",
      keywords: ["pc-e500", "sc62015", "pocket-computer", "assembler", "basic", "claude-code", "codex", "agent-skills"],
      license: extension.license,
      repository: { type: "git", url: `git+${repository}.git` },
      homepage: repository,
      bin: { e500: "out/cli/main.js" },
      engines: { node: ">=18.17" }, // readdirSync の recursive
    },
    undefined,
    2,
  ) + "\n",
);
fs.writeFileSync(
  path.join(stage, "README.md"),
  `# pc-e500-tools

SHARP PC-E500 シリーズ（CPU は SC62015）のプログラムを、書く、確かめる、動かすコマンド \`e500\` と、AI（Claude Code、Codex）用のスキルです。シャープ株式会社とは関係のない、個人が作った非公式のツールです。

\`\`\`sh
npx -y pc-e500-tools@latest setup
\`\`\`

これで、Claude Code と Codex が、どのフォルダでも PC-E500 のプログラムを作れるようになります。スキルの本文は \`e500 guide\` が出すので、いつも最新の版を使います。

\`\`\`sh
npm install -g pc-e500-tools   # e500 をいつでも使えるようにする（更新も同じ）
e500 --help
\`\`\`

\`e500 run\` と \`e500 test\` には、PC-E500 エミュレータと ROM が要ります。説明は ${repository} にあります。

---

The command \`e500\` (write, check and run programs for the SHARP PC-E500 series) and the skill for Claude Code and Codex. It is an unofficial tool, not related to Sharp Corporation. \`npx -y pc-e500-tools@latest setup\` puts the skill's entry into your home folder; its text comes from \`e500 guide\`, so it is always the latest. \`e500 run\` and \`e500 test\` need the PC-E500 emulator and a ROM: see ${repository}.
`,
);

// Windows の npm は .cmd なので、シェルを通して動かす。引数は 1 つだけなので、引用符で囲めば足りる。
const file = execSync(`npm pack --silent --pack-destination "${out}"`, { cwd: stage, encoding: "utf8" })
  .trim()
  .split(/\r?\n/)
  .pop();
fs.rmSync(stage, { recursive: true, force: true });
console.log(path.join(out, file));
