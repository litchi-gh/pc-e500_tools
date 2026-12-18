// プレイ動画のひな形（skills/pc-e500/scripts/record_video.js）に入れる、液晶の表示シンボルの字を描き、その LABELS に書き込む。
// 字はエミュレータのパネル（media/emulator.js）と同じ描き方で、ひな形がガラスを置く位置（SHAPES と frameOf）に合わせ、
// 画面を出さない Chrome で描く。シンボル、ガラスの形、画面への収め方を変えたら、もう一度動かす:
//   node scripts/video-labels.js        （Chrome の場所は環境変数 CHROME、なければよくある所から探す）
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const zlib = require("zlib");
const { execFileSync } = require("child_process");

/** 拡張機能のフォルダ。 */
const root = path.resolve(__dirname, "..");

/** 書き換えるひな形。 */
const template = path.resolve(root, "..", "..", "skills", "pc-e500", "scripts", "record_video.js");

/** エミュレータのパネルのソース。字の描き方と、シンボルの一覧をここから切り出す。 */
const panel = fs.readFileSync(path.join(root, "media", "emulator.js"), "utf8");

/** ひな形のソース。 */
let video = fs.readFileSync(template, "utf8");

/** ひな形の改行。書き込む行も、これに合わせる。 */
const eol = video.includes("\r\n") ? "\r\n" : "\n";

/**
 * 2 つの印の間の文字列を切り出す。始まりの印のある行は入らない。
 * @param {string} text 切り出す元。
 * @param {string} start 始まりの印。
 * @param {string} end 終わりの印。
 * @returns {string} 始まりの印の次の行から、終わりの印の前まで。
 * @throws {Error} どちらかの印がないとき。
 */
function between(text, start, end) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`"${start}" ... "${end}" not found`);
  return text.slice(text.indexOf("\n", from) + 1, to);
}

/** 字を描く関数（lettering など）。 */
const helpers = between(panel, "// ---- Drawing helpers (Paint) ----", "// ---- The case (PocketView.DrawBody) ----");

/** シンボルの一覧（LEGENDS）と、その位置と大きさの定数。 */
const legends = between(panel, "// The legends: name, left and right edges", "  function drawSymbols");

/** ひな形の、画面の大きさ、液晶の形、画面への収め方（VW、VH、SHAPES、frameOf）。 */
const shapes = between(video, "// <shapes>", "// </shapes>");

/**
 * Chrome で開くページ。切り出した 3 つをそのまま動かし、形（narrow と wide）ごとにシンボルを 1 つずつ描いて、
 * インクのある四角だけを [名前, シンボルの番号, ビット, x, y, 幅, 高さ, 濃さの並び] にし、JSON で #out に書く。
 * 番号は、3 が BATT の枠、-1 はガラスの色で抜く BATT の字、-2 は PC-U6000 の本体の印刷（wide だけ）。
 */
const page = `<!DOCTYPE html><meta charset="utf-8"><body><pre id="out"></pre><script>
${helpers}
${legends}
${shapes}
const WHITE = [255, 255, 255];
const out = {};
for (const [name, shape] of Object.entries(SHAPES)) {
  const fr = frameOf(shape), d = shape.dots, dotW = d.w / 240, dotH = d.h / 32, cap = CAP_DOTS * dotH;
  const items = [];
  const grab = (label, page, bit, draw) => {
    const c = document.createElement("canvas"); c.width = VW; c.height = VH;
    const g = c.getContext("2d");
    g.setTransform(fr.S, 0, 0, fr.S, fr.TX, fr.TY);
    draw(g);
    const a = g.getImageData(0, 0, VW, VH).data;
    let x0 = VW, y0 = VH, x1 = -1, y1 = -1;
    for (let y = 0; y < VH; y++) for (let x = 0; x < VW; x++) if (a[(y * VW + x) * 4 + 3]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const w = x1 - x0 + 1, h = y1 - y0 + 1, alpha = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) alpha.push(a[(y * VW + x) * 4 + 3]);
    items.push([label, page, bit, x0, y0, w, h, alpha]);
  };
  let previousFrom = 0, previousAt = 0;
  for (const [text, from, to, row, page, mask, joined] of LEGENDS) {
    const at = joined ? previousAt + (from - previousFrom) * dotW : d.x + from * dotW, middle = d.y + row * dotH;
    grab(text, page, mask, g => lettering(g, text, at, at + (to - from) * dotW, middle - cap / 2, middle + cap / 2, WHITE));
    previousFrom = from; previousAt = at;
  }
  const battX = d.x + 219.7 * dotW, battMiddle = d.y + LOWER * dotH;
  grab("BATT", 3, 1, g => {
    g.fillStyle = "#fff";
    g.fillRect(battX, battMiddle - 1.6 * dotH, 15.9 * dotW, 3.2 * dotH);
    g.fillRect(battX - 1.3 * dotW, battMiddle - 0.67 * dotH, 1.3 * dotW + 0.6, 1.34 * dotH);
  });
  grab("BATT_TEXT", -1, 0, g => lettering(g, "BATT", battX + 2.4 * dotW, battX + 14.2 * dotW, battMiddle - cap / 2, battMiddle + cap / 2, WHITE));
  if (name === "wide") grab("UNIV.TOOL", -2, 0, g => lettering(g, "UNIV.TOOL", 445, 487, 75, 80.5, WHITE, false));
  out[name] = items;
}
document.getElementById("out").textContent = JSON.stringify(out);
</script>`;

/**
 * Chrome か Edge、Chromium を探す。
 * @returns {string} 実行ファイルのパス。
 * @throws {Error} 見つからないとき。
 */
function findChrome() {
  const list = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = list.find(f => f && fs.existsSync(f));
  if (!found) throw new Error("Chrome not found: set CHROME to its path");
  return found;
}

/** ページを置く一時フォルダ。終わったら消す。 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-labels-"));
try {
  const file = path.join(dir, "labels.html");
  fs.writeFileSync(file, page);

  // 描き終わったあとの DOM を出させて、そこから結果を取り出す
  const dom = execFileSync(
    findChrome(),
    [
      "--headless=new",
      "--allow-file-access-from-files",
      "--dump-dom",
      "--virtual-time-budget=10000",
      "file:///" + file.replace(/\\/g, "/"),
    ],
    { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] },
  );
  const json = /<pre id="out">([\s\S]*?)<\/pre>/.exec(dom)?.[1];
  if (!json) throw new Error("Chrome drew nothing (a script error in the page?)");
  const out = JSON.parse(json.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));

  // LABELS の行を作る。濃さは、形ごとに 1 つにまとめて圧縮し、200 文字ずつの行に分ける
  const lines = ["const LABELS = {"];
  for (const [name, items] of Object.entries(out)) {
    const data = zlib.deflateSync(Buffer.from(items.flatMap(i => i[7])), { level: 9 }).toString("base64");
    lines.push(`  ${name}: {`, "    head: [");
    for (const [label, page, bit, x, y, width, height] of items) {
      lines.push(`      ${JSON.stringify([label, page, bit, x, y, width, height]).replace(/,/g, ", ")},`);
    }
    lines.push("    ],", "    data:");
    const parts = data.match(/.{1,200}/g) ?? [];
    parts.forEach((p, i) => lines.push(`      "${p}"${i + 1 < parts.length ? " +" : ""}`));
    lines.push("  },");
  }
  lines.push("};");

  // ひな形の LABELS の所を入れ替える
  const start = video.indexOf("const LABELS = {");
  const end = video.indexOf("// </labels>");
  if (start < 0 || end < start) throw new Error("LABELS not found in " + template);
  video = video.slice(0, start) + lines.join(eol) + eol + video.slice(end);
  fs.writeFileSync(template, video);
  for (const [name, items] of Object.entries(out)) console.log(`${name}: ${items.map(i => i[0]).join(" ")}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
