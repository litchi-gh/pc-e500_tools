// PC-E500 のプログラムを動かして、プレイ動画（1920×1080、30 コマ/秒、MP4）を撮るひな形。
// 液晶はエミュレータのリアル表示と同じ（機種の色の枠、ガラス、表示シンボル、ドットの残像）、音はブザーの音。
// 使い方は、スキルの references/video.md（e500 guide video）。このファイルを作業フォルダにコピーし、
// 「ここを書き換える」の所を直してから実行する:
//   node record_video.js
// 要るもの: Node.js 18 以上、e500 のツール（e500 check が通ること）、ffmpeg。
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const zlib = require("zlib");
const { spawn, spawnSync } = require("child_process");

// ==== ここを書き換える ====
// 下の SETTINGS、bot、until の 3 つだけを直す。時刻はどれも動画の始めからの秒で、小数も使える。
// undefined の項目は、書かなければ自動で決まる。

/** 撮り方の設定。 */
const SETTINGS = {
  // ---- 何を撮るか（パスは、このファイルのフォルダから） ----
  /** 動かすプログラム（.asm か .bas）。 */
  program: "game.asm",
  /** できる動画のファイル（.mp4）。 */
  out: "play.mp4",
  /** 最長の秒。until が true を返したら、その前でも止める。試し撮りは 20 くらいにする。 */
  seconds: 60,

  // ---- どの本体で撮るか ----
  /** ROM。e500 run の --rom と同じ（"8.5" など）。undefined は、いつもの ROM。 */
  rom: undefined,
  /** 内蔵 RAM の KB（32 か 64）。undefined は、e500 run と同じ決め方。 */
  ram: undefined,
  /** 液晶のまわりの枠の機種（"PC-E650" など。下の LOOKS にある名前）。undefined は、ROM に合わせる。 */
  look: undefined,
  /** 残像。"smooth" はエミュレータの「見やすい残像」、"real" は「実機に近い残像」（遅い液晶の尾を引く）。 */
  afterimage: "smooth",

  // ---- 操作 ----
  /** 最初に打つ行（"\n" で区切れば複数行）。undefined なら、.asm は "CLS:CALL 開始"、.bas は "RUN"。 */
  basic: undefined,
  /** 決まった時刻に押すキー。1 つを [押し始める秒, キーの名前, 押している秒] と書く。 */
  keys: [
    // 例: 3 秒の所で SPACE を 0.15 秒押す
    // [3.0, "SPACE", 0.15],
  ],
  /** bot を 1 秒に何回呼ぶか（30、60、120、240 のどれか）。速いゲームは 60 以上。 */
  botHz: 60,

  // ---- 終わり方と仕上げ ----
  /** until が true を返してから、撮り続ける秒。 */
  tail: 1,
  /** 動画を分ける秒。[120] なら、全体のほかに play_1.mp4（0〜2:00）と play_2.mp4（2:00〜最後）も作る。 */
  split: [],
  /** 最後と、分けた所の終わりの、フェードアウトの秒（分けた所の始まりは、0.5 秒のフェードイン）。 */
  fade: 1,
  /** 音の大きさ（LUFS。0 に近いほど大きい）。null なら変えない。 */
  loudness: -18,
};

/**
 * 自動で操作する。要らなければ、このまま（null を返す）にする。
 * 返している間は押したままになり、返さなくなると離す。SETTINGS.keys のキーも合わせて押す。
 *
 * 例（プレイ中だけ、x を目標の tx に近づける）:
 *   if ((await m.u8("scene")) !== 2) return [];
 *   return (await m.s16("px")) < (await m.s16("tx")) ? ["RIGHT"] : ["LEFT"];
 * @param {object} m ゲームの様子を読む道具（下の「m の中身」）。
 * @returns {Promise<string[] | null>} 押しておくキーの名前。何も押さないなら [] か null。
 */
async function bot(m) {
  return null;
}

/**
 * 撮り終える条件。1 コマ（1/30 秒）に 1 回呼ぶ。
 * 例（エンディングになったら終える）: return (await m.u8("scene")) === 5;
 * @param {object} m ゲームの様子を読む道具（下の「m の中身」）。
 * @returns {Promise<boolean>} true を返すと、SETTINGS.tail 秒撮って止める。false のままなら SETTINGS.seconds まで撮る。
 */
async function until(m) {
  return false;
}

// m の中身（「名前」は、.asm のラベルか、数のアドレス）:
//   m.t                       動画の始めからの秒
//   await m.u8("名前")        1 バイトの値（0〜255）。m.s8 は符号付き
//   await m.u16("名前")       2 バイトの値。m.s16 は符号付き、m.u24 は 3 バイト
//   await m.read("名前", 長さ)  バイトの配列
//   m.addr("名前")            ラベルのアドレス（.asm のとき）。m.u8(m.addr("tbl") + 1) のように使う
//   await m.basic("A")        BASIC の変数の値（文字列。.bas のとき）。重いので 1 秒に数回まで
//   m.text                    画面の文字（IOCS で書いた文字だけ。直接描いた絵は入らない）
// ==== ここまで ====

/** 本体の CPU が 1 秒に進むサイクル数。 */
const HZ = 768000;

/** 動画の 1 秒のコマ数。 */
const FPS = 30;
/** 1 コマを何回に分けて進めるか（1 回が 1/240 秒）。ちらつきで見せる灰色を、点いていた割合として取るため。 */
const SUB = 8;

/** このファイルのフォルダ。 */
const here = path.dirname(path.resolve(__filename));

/** 動かすプログラムの絶対パス。 */
const programFile = path.resolve(here, SETTINGS.program);

/** できる動画の絶対パス。 */
const out = path.resolve(here, SETTINGS.out);

// ---- e500 のツールの場所（pc-e500-devtools 拡張機能か pc-e500-tools パッケージ）----

/**
 * e500 のツールのフォルダを探す。環境変数 E500_TOOLS、このファイルの近く、PATH（install.sh のコマンド e500 も）、VS Code の拡張機能、npx の順。
 * install.sh で入れたものなら、そのコマンド e500 と同じ環境変数も決める（useInstalled）。
 * @returns {string} 見つかった最初のフォルダ（この中の out/ を読み込む）。
 * @throws {Error} どこにもないとき。
 */
function findTools() {
  /**
   * ツールのフォルダか（ビルドした out/ があるか）。
   * @param {string | undefined} folder 調べるフォルダ。
   * @returns {boolean} 要るファイルがあれば true。
   */
  const isTools = folder =>
    folder &&
    fs.existsSync(path.join(folder, "out", "emu", "prepare.js")) &&
    fs.existsSync(path.join(folder, "out", "cli", "options.js"));

  const list = [process.env.E500_TOOLS];

  // スキルのフォルダの中から動かしたとき（拡張機能の skills/pc-e500/scripts、リポジトリの skills/pc-e500/scripts）
  list.push(
    path.resolve(here, "..", "..", ".."),
    path.resolve(here, "..", "..", "..", "VSCodeExtensions", "pc-e500-devtools"),
  );

  // PATH の e500
  let installed;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const name of ["e500", "e500.cmd"]) {
      const command = path.join(dir, name);
      if (!fs.existsSync(command)) continue;
      // install.sh が書いた ~/.local/bin/e500（入れた先 base の devtools/extension を呼ぶ）
      const base = installBase(command);
      if (base) {
        const tools = path.join(base, "devtools", "extension");
        installed ??= { base, tools };
        list.push(tools);
      }
      try {
        // npm のパッケージ（Windows は PATH のフォルダの中、ほかは ../lib の中）
        list.push(path.resolve(path.dirname(fs.realpathSync(command)), ".."));
      } catch {
        /* 読めない */
      }
      list.push(
        path.join(dir, "node_modules", "pc-e500-tools"),
        path.resolve(dir, "..", "lib", "node_modules", "pc-e500-tools"),
      );
    }
  }

  // VS Code の拡張機能（新しい版から）と、npx が置いた所
  const home = os.homedir();
  for (const base of [path.join(home, ".vscode", "extensions"), path.join(home, ".vscode-server", "extensions")]) {
    try {
      list.push(
        ...fs
          .readdirSync(base)
          .filter(n => n.startsWith("litchi-gh.pc-e500-devtools-"))
          // 0.10.0 が 0.9.0 より先になるよう、数として比べる
          .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
          .map(n => path.join(base, n)),
      );
    } catch {
      /* ない */
    }
  }
  for (const cache of [
    path.join(home, ".npm", "_npx"),
    path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx"),
  ]) {
    try {
      for (const name of fs.readdirSync(cache)) list.push(path.join(cache, name, "node_modules", "pc-e500-tools"));
    } catch {
      /* ない */
    }
  }

  const found = list.find(isTools);
  if (!found) {
    throw new Error(
      "e500 のツールが見つかりません。環境変数 E500_TOOLS に、bin/e500 があるフォルダ（pc-e500-devtools か pc-e500-tools）を入れてください。",
    );
  }
  if (installed && found === installed.tools) useInstalled(installed.base);
  return found;
}

/**
 * install.sh が書いたコマンド e500 なら、その中の入れた先（base='...' の行）を返す。
 * @param {string} command PATH にあった e500。
 * @returns {string | undefined} 入れた先のフォルダ。install.sh のものでなければ undefined。
 */
function installBase(command) {
  try {
    const text = fs.readFileSync(command, "utf8");
    if (!text.includes("# Written by install.sh")) return undefined;
    const line = /^base='(.*)'$/m.exec(text);
    // install.sh は ' を '\'' と書く
    return line ? line[1].replace(/'\\''/g, "'") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * install.sh のコマンド e500 と同じに、入れた先の .NET とエミュレータを使うよう、この処理の環境変数を決める。
 * すでに決まっているものは変えない。
 * @param {string} base 入れた先のフォルダ（~/pockecom など）。
 */
function useInstalled(base) {
  const env = process.env;
  env.E500_TOOLS ??= path.join(base, "devtools", "extension");
  const dotnet = path.join(base, "dotnet");
  if (fs.existsSync(path.join(dotnet, "dotnet"))) {
    env.DOTNET_ROOT ??= dotnet;
    if (!(env.PATH || "").split(path.delimiter).includes(dotnet)) env.PATH = dotnet + path.delimiter + (env.PATH || "");
    // ランタイムだけでは、言葉ごとのライブラリが入らない
    env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT ??= "1";
  }
  const emulator = path.join(base, "Emulator");
  if (!env.PCE500_EMULATOR && fs.existsSync(emulator)) env.PCE500_EMULATOR = emulator;
}

// ---- ffmpeg ----

/**
 * ffmpeg を探す。環境変数 FFMPEG、なければ PATH から。
 * @returns {string} 動かす名前かパス。
 * @throws {Error} 動かないとき。
 */
function findFfmpeg() {
  const command = process.env.FFMPEG || "ffmpeg";
  const result = spawnSync(command, ["-version"], { stdio: "ignore" });
  if (result.status === 0) return command;
  throw new Error(
    "ffmpeg が見つかりません。入れてから（Windows: winget install Gyan.FFmpeg、Ubuntu: sudo apt install ffmpeg、macOS: brew install ffmpeg）" +
      "もう一度実行するか、環境変数 FFMPEG に ffmpeg のパスを入れてください。",
  );
}

// ---- ケース、枠、ガラス、表示シンボル（エミュレータの PocketLayout、PocketView.DrawBody、LcdGlass と同じ形と色）----
// <shapes>（pc-e500_tools の VSCodeExtensions/pc-e500-devtools/scripts/video-labels.js もここを読む）

/** 動画の幅（ドット）。 */
const VW = 1920;

/** 動画の高さ（ドット）。 */
const VH = 1080;

/**
 * 液晶のまわりの形: PC-E500 型（narrow）と PC-E650 型（wide）。座標はエミュレータの仮想の座標。
 * outline は本体、bezel は枠、glass はガラス、dots は 240×32 ドットの範囲、markGap はガラスの下の印までの間。
 */
const SHAPES = {
  narrow: {
    outline: { x: 8, y: 13, w: 759, h: 374 },
    bezel: { x: 33, y: 77, w: 456, h: 118 },
    glass: { x: 72, y: 89, w: 381, h: 95 },
    dots: { x: 79.3, y: 112.5, w: 367.7, h: 67 },
    markGap: 3.8,
  },
  wide: {
    outline: { x: 22.5, y: 3, w: 793, h: 376 },
    bezel: { x: 52, y: 70.4, w: 488.4, h: 117 },
    glass: { x: 91.5, y: 82.7, w: 402.5, h: 96.3 },
    dots: { x: 98, y: 100.5, w: 392, h: 65 },
    markGap: 2.4,
  },
};

/**
 * 枠を幅 1800 ドットにして、画面の真ん中に置く。
 * @param {object} shape SHAPES の 1 つ。
 * @returns {{ S: number, TX: number, TY: number }} 仮想の座標から動画の座標への倍率とずらし（x * S + TX、y * S + TY）。
 */
function frameOf(shape) {
  const bezel = shape.bezel;
  const S = 1800 / bezel.w;
  return { S, TX: (VW - bezel.w * S) / 2 - bezel.x * S, TY: (VH - bezel.h * S) / 2 - bezel.y * S };
}

// </shapes>

// 機種ごとの色（PocketLayout.Looks）: [PC-E650 型か, 本体, 本体の下, 枠, 枠の線（ないときは null）, 印刷]。色は [赤, 緑, 青]
const LOOKS = {
  "PC-E500": [false, [109, 113, 119], [97, 100, 105], [100, 97, 98], [165, 170, 176], [228, 228, 224]],
  "PC-E500BL(PJ)": [false, [125, 144, 177], [113, 131, 162], [84, 69, 66], [175, 185, 205], [228, 230, 236]],
  "PC-E550": [false, [226, 221, 206], [210, 205, 190], [159, 150, 154], [226, 223, 216], [62, 57, 52]],
  "PC-1480U": [false, [116, 113, 124], [106, 103, 113], [85, 72, 69], [170, 172, 180], [228, 228, 230]],
  "PC-1490U": [false, [56, 58, 71], [48, 48, 59], [99, 100, 115], [152, 156, 166], [226, 226, 226]],
  "PC-1490UII": [false, [80, 86, 97], [70, 76, 87], [95, 94, 102], [160, 165, 172], [228, 228, 226]],
  "PC-E500S": [true, [142, 137, 132], [130, 125, 120], [53, 48, 45], null, [234, 234, 230]],
  "PC-E650": [true, [111, 117, 122], [101, 106, 111], [114, 114, 115], null, [228, 228, 224]],
  "PC-U6000": [true, [150, 148, 153], [138, 136, 141], [112, 98, 93], null, [236, 236, 232]],
};

/** ガラスの上の端の色。 */
const GLASS_TOP = [185, 211, 164];

/** ガラスの下の端の色。 */
const GLASS_BOTTOM = [158, 186, 146];

/** ガラスの下の、小さな印の色。 */
const MARK_DOTS = [196, 198, 194];

/** 点いたドットと表示シンボルの色。 */
const INK = [48, 74, 60];

/** 消えている表示シンボルの色（うっすら見える）。 */
const GHOST = [138, 167, 132];

/** ガラスの真ん中あたりの色。BATT の枠の中の字と、残像の計算に使う。 */
const GLASS = [175, 201, 158];

// <labels> 表示シンボルの字の濃さ。pc-e500_tools の VSCodeExtensions/pc-e500-devtools/scripts/video-labels.js が作る。手で直さない
// [名前, 表示シンボルの番号（screen().symbols の何番目。-1 はガラスの色、-2 は PC-U6000 の印刷）, ビット, x, y, 幅, 高さ]
// prettier-ignore
const LABELS = {
  narrow: {
    head: [
      ["BUSY", 0, 1, 267, 420, 81, 20],
      ["DBL", 0, 8, 389, 420, 59, 20],
      ["RUN", 0, 2, 480, 420, 61, 20],
      ["PRO", 0, 4, 570, 420, 63, 20],
      ["DE", 2, 16, 933, 379, 40, 20],
      ["G", 2, 8, 975, 379, 23, 20],
      ["RAD", 2, 4, 1002, 379, 60, 20],
      ["HYP", 1, 4, 1093, 379, 61, 20],
      ["2ndF", 1, 16, 964, 420, 74, 20],
      ["CAPS", 1, 8, 1068, 420, 84, 20],
      ["PRINT", 2, 1, 1367, 379, 94, 20],
      ["カナ", 1, 2, 1338, 418, 47, 23],
      ["小文字", 1, 1, 1405, 417, 83, 25],
      ["E", 2, 2, 1501, 420, 23, 20],
      ["BATT", 3, 1, 1563, 416, 105, 28],
      ["BATT_TEXT", -1, 0, 1585, 420, 73, 20],
    ],
    data:
      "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"
  },
  wide: {
    head: [
      ["BUSY", 0, 1, 254, 411, 81, 17],
      ["DBL", 0, 8, 375, 411, 59, 17],
      ["RUN", 0, 2, 465, 411, 61, 17],
      ["PRO", 0, 4, 556, 411, 62, 17],
      ["DE", 2, 16, 917, 375, 39, 17],
      ["G", 2, 8, 958, 375, 23, 17],
      ["RAD", 2, 4, 986, 375, 59, 17],
      ["HYP", 1, 4, 1076, 375, 61, 17],
      ["2ndF", 1, 16, 948, 411, 73, 17],
      ["CAPS", 1, 8, 1051, 411, 84, 17],
      ["PRINT", 2, 1, 1348, 375, 94, 17],
      ["カナ", 1, 2, 1320, 408, 46, 21],
      ["小文字", 1, 1, 1387, 407, 82, 23],
      ["E", 2, 2, 1482, 411, 23, 17],
      ["BATT", 3, 1, 1544, 407, 104, 25],
      ["BATT_TEXT", -1, 0, 1566, 411, 72, 17],
      ["UNIV.TOOL", -2, 0, 1508, 342, 156, 20],
    ],
    data:
      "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"
  },
};
// </labels>

/**
 * 相補誤差関数（影のぼかしに使う）。多項式による近似で、誤差は 1.5e-7 以下。
 * @param {number} x 値。
 * @returns {number} 0〜2。x が大きいほど 0 に近い。
 */
function erfc(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
    Math.exp(-x * x);
  return x >= 0 ? y : 2 - y;
}

/**
 * 角の丸い四角までの距離を計る関数を作る。四角は仮想の座標、計る点と距離は動画のドット。
 * @param {{ S: number, TX: number, TY: number }} frame frameOf の結果。
 * @param {number} x 四角の左の端。
 * @param {number} y 四角の上の端。
 * @param {number} width 幅。
 * @param {number} height 高さ。
 * @param {number} radius 角の半径。
 * @returns {(px: number, py: number) => number} 点からの距離（四角の中は負）。
 */
function roundRect(frame, x, y, width, height, radius) {
  const centerX = (x + width / 2) * frame.S + frame.TX;
  const centerY = (y + height / 2) * frame.S + frame.TY;
  const halfWidth = (width / 2 - radius) * frame.S;
  const halfHeight = (height / 2 - radius) * frame.S;
  const corner = radius * frame.S;
  return (px, py) => {
    const outX = Math.abs(px - centerX) - halfWidth;
    const outY = Math.abs(py - centerY) - halfHeight;
    return Math.hypot(Math.max(outX, 0), Math.max(outY, 0)) + Math.min(Math.max(outX, outY), 0) - corner;
  };
}

/**
 * 1 ドットの色を、別の色に近づける。
 * @param {Float32Array} pixels 画像（赤、緑、青の順に並ぶ）。書き換える。
 * @param {number} at ドットの赤の位置。
 * @param {number[]} color 近づける色。
 * @param {number} amount 割合。0 以下なら何もせず、1 を超えたら 1 にする。
 */
const mix = (pixels, at, color, amount) => {
  if (amount <= 0) return;
  if (amount > 1) amount = 1;
  for (let channel = 0; channel < 3; channel++) {
    pixels[at + channel] += (color[channel] - pixels[at + channel]) * amount;
  }
};

/**
 * 2 つの色の間の色。
 * @param {number[]} a はじめの色。
 * @param {number[]} b 終わりの色。
 * @param {number} ratio 位置（0〜1。外れたら端に寄せる）。
 * @returns {number[]} 色。
 */
const lerp = (a, b, ratio) => {
  ratio = Math.max(0, Math.min(1, ratio));
  return [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * ratio);
};

/**
 * 明るくか暗くした色（エミュレータの Paint.Shade）。
 * @param {number[]} color もとの色。
 * @param {number} amount 正なら白へ、負なら黒へ近づける割合（-1〜1）。
 * @returns {number[]} 色（整数）。
 */
const shadeOf = (color, amount) =>
  color.map(v => Math.trunc(Math.max(0, Math.min(255, amount >= 0 ? v + (255 - v) * amount : v * (1 + amount)))));

/**
 * 四角を、ドットにかかる面積の割合で塗る。
 * @param {Float32Array} pixels 画像。書き換える。
 * @param {{ S: number, TX: number, TY: number }} frame frameOf の結果。
 * @param {number} x 左の端（仮想の座標。下の 3 つも）。
 * @param {number} y 上の端。
 * @param {number} width 幅。
 * @param {number} height 高さ。
 * @param {number[]} color 塗る色。
 */
function fillRect(pixels, frame, x, y, width, height, color) {
  const left = x * frame.S + frame.TX;
  const right = (x + width) * frame.S + frame.TX;
  const top = y * frame.S + frame.TY;
  const bottom = (y + height) * frame.S + frame.TY;
  for (let py = Math.floor(top); py < Math.ceil(bottom); py++) {
    for (let px = Math.floor(left); px < Math.ceil(right); px++) {
      const cover =
        Math.max(0, Math.min(py + 1, bottom) - Math.max(py, top)) *
        Math.max(0, Math.min(px + 1, right) - Math.max(px, left));
      mix(pixels, (py * VW + px) * 3, color, cover);
    }
  }
}

/**
 * 背景、影、本体、枠を、画面全体に描く。
 * @param {Float32Array} pixels 画像。書き換える。
 * @param {{ S: number, TX: number, TY: number }} frame frameOf の結果。
 * @param {Array} look 機種の色（LOOKS の 1 つ）。
 * @param {object} shape 液晶のまわりの形（SHAPES の 1 つ）。
 */
function drawCase(pixels, frame, look, shape) {
  const [, body, low, bezelColor] = look;
  const outline = shape.outline;
  const bezelRect = shape.bezel;

  // 枠のまわりの本体（ケースの一部を切り出したもの）。色はケース全体の上から下へのグラデーション
  const shell = roundRect(frame, bezelRect.x - 12, bezelRect.y - 12, bezelRect.w + 24, bezelRect.h + 24, 9);
  const rim = roundRect(frame, bezelRect.x - 0.6, bezelRect.y - 0.6, bezelRect.w + 1.2, bezelRect.h + 1.8, 5);
  const bezel = roundRect(frame, bezelRect.x, bezelRect.y, bezelRect.w, bezelRect.h, 4.5);
  const edge = shadeOf(low, -0.4);
  const middle = shadeOf(body, -0.03);
  const light = shadeOf(body, 0.12);
  const bezelTop = shadeOf(bezelColor, -0.1);
  const bezelPen = shadeOf(bezelColor, -0.55);

  // 影のぼけ方とずれ、本体の縁の太さ、枠の縁の線の太さの半分（どれも動画のドット）
  const sigma = (18 * frame.S) / 2;
  const shadowDy = 4 * frame.S;
  const inset = 0.8 * frame.S;
  const pen = (0.8 * frame.S) / 2;

  for (let y = 0; y < VH; y++) {
    const py = y + 0.5;
    const caseY = (py - frame.TY) / frame.S;
    const ratio = (caseY - outline.y) / outline.h;
    const bodyColor = ratio < 0.6 ? lerp(body, middle, ratio / 0.6) : lerp(middle, low, (ratio - 0.6) / 0.4);
    const bezelFill = lerp(bezelTop, bezelColor, (caseY - bezelRect.y) / bezelRect.h);
    for (let x = 0; x < VW; x++) {
      const px = x + 0.5;
      const i = (y * VW + x) * 3;

      // 背景は、真ん中から外へ暗くなる。その上に本体の影
      const fromCenter = Math.hypot(px - VW / 2, py - VH / 2);
      const background = lerp([46, 47, 44], [14, 15, 14], (fromCenter - 100) / (VW * 0.62 - 100));
      pixels[i] = background[0];
      pixels[i + 1] = background[1];
      pixels[i + 2] = background[2];
      const shadowDistance = shell(px, py - shadowDy);
      if (shadowDistance < sigma * 4) {
        mix(pixels, i, [0, 0, 0], 0.55 * 0.5 * erfc(shadowDistance / (sigma * Math.SQRT2)));
      }

      // 本体。0.5 - 距離 が、縁のドットにかかる割合（なめらかな縁）になる
      const shellDistance = shell(px, py);
      if (shellDistance >= 1) continue;
      mix(pixels, i, edge, 0.5 - shellDistance);
      mix(pixels, i, bodyColor, 0.5 - shellDistance - inset);

      // 枠のまわりの明るい縁と、枠
      const rimDistance = rim(px, py);
      if (rimDistance < 1) mix(pixels, i, light, 0.5 - rimDistance);
      const bezelDistance = bezel(px, py);
      if (bezelDistance < pen + 1) {
        mix(pixels, i, bezelFill, 0.5 - bezelDistance);
        mix(pixels, i, bezelPen, pen + 0.5 - Math.abs(bezelDistance));
      }
    }
  }
}

/**
 * PC-E500 型の枠にある、ガラスの左右の 7 本の線を描く。
 * @param {Float32Array} pixels 画像。書き換える。
 * @param {{ S: number, TX: number, TY: number }} frame frameOf の結果。
 * @param {object} shape 液晶のまわりの形（SHAPES の 1 つ）。
 * @param {number[]} color 線の色。
 */
function drawBezelLines(pixels, frame, shape, color) {
  const bezelRect = shape.bezel;
  const glassRect = shape.glass;
  const left = bezelRect.x + 1.5;
  const right = glassRect.x + glassRect.w + 2;
  for (let line = 0; line < 7; line++) {
    const lineY = 114 + line * 10.15 - 0.45;
    fillRect(pixels, frame, left, lineY, glassRect.x - 2 - left, 0.9, color);
    fillRect(pixels, frame, right, lineY, bezelRect.x + bezelRect.w - 1.5 - right, 0.9, color);
  }
}

/**
 * ガラスを描く（暗い縁の中に、上から下へのグラデーション）。
 * @param {Float32Array} pixels 画像。書き換える。
 * @param {{ S: number, TX: number, TY: number }} frame frameOf の結果。
 * @param {object} shape 液晶のまわりの形（SHAPES の 1 つ）。
 * @param {number[]} bezelColor 枠の色（縁の色のもとになる）。
 */
function drawGlass(pixels, frame, shape, bezelColor) {
  const glassRect = shape.glass;
  const glassEdge = roundRect(frame, glassRect.x - 1, glassRect.y - 1, glassRect.w + 2, glassRect.h + 2, 2.5);
  const glass = roundRect(frame, glassRect.x, glassRect.y, glassRect.w, glassRect.h, 2);
  const glassPen = shadeOf(bezelColor, -0.6);

  // ガラスと縁のある範囲（動画のドット）だけを調べる
  const top = Math.floor((glassRect.y - 2) * frame.S + frame.TY);
  const bottom = Math.ceil((glassRect.y + glassRect.h + 2) * frame.S + frame.TY);
  const left = Math.floor((glassRect.x - 2) * frame.S + frame.TX);
  const right = Math.ceil((glassRect.x + glassRect.w + 2) * frame.S + frame.TX);
  for (let y = top; y < bottom; y++) {
    const py = y + 0.5;
    const fill = lerp(GLASS_TOP, GLASS_BOTTOM, ((py - frame.TY) / frame.S - glassRect.y) / glassRect.h);
    for (let x = left; x < right; x++) {
      const px = x + 0.5;
      const i = (y * VW + x) * 3;
      const edgeDistance = glassEdge(px, py);
      if (edgeDistance < 1) mix(pixels, i, glassPen, 0.5 - edgeDistance);
      const glassDistance = glass(px, py);
      if (glassDistance < 1) mix(pixels, i, fill, 0.5 - glassDistance);
    }
  }
}

/**
 * 表示シンボルとドットのほかの、動かない絵を描く。
 * @param {Array} look 機種の色（LOOKS の 1 つ）。
 * @param {object} shape 液晶のまわりの形（SHAPES の 1 つ）。
 * @returns {Float32Array} 動画 1 コマの画像（赤、緑、青の順。0〜255 の小数）。
 */
function drawBase(look, shape) {
  const frame = frameOf(shape);
  const [, , , bezelColor, bezelLines] = look;
  const pixels = new Float32Array(VW * VH * 3);
  drawCase(pixels, frame, look, shape);
  if (bezelLines) drawBezelLines(pixels, frame, shape, bezelLines);
  drawGlass(pixels, frame, shape, bezelColor);

  // ドットの下の小さな印（6 列に 1 つ）
  const dots = shape.dots;
  const dotW = dots.w / 240;
  const markY = shape.glass.y + shape.glass.h + shape.markGap;
  for (let mark = 0; mark < 40; mark++) {
    fillRect(pixels, frame, dots.x + (6 * mark + 2.5) * dotW, markY, dotW * 1.1, 1.1, MARK_DOTS);
  }
  return pixels;
}

/**
 * 表示シンボルの字の濃さを、LABELS から取り出す。
 * @param {string} shape "narrow" か "wide"。
 * @returns {Array<object>} シンボルごとの、名前、番号とビット（LABELS の説明のとおり）、位置と大きさ、濃さ a（0〜255 の並び）。
 */
function masksOf(shape) {
  const { head, data } = LABELS[shape];
  const all = zlib.inflateSync(Buffer.from(data, "base64"));
  let offset = 0;
  return head.map(([name, page, bit, x, y, w, h]) => {
    const a = all.subarray(offset, offset + w * h);
    offset += w * h;
    return { name, page, bit, x, y, w, h, a };
  });
}

// ---- 見た目（機種の色と形）。撮る前に useLook で決める ----
/** 選んだ機種の名前、色（LOOKS の 1 つ）、形（SHAPES の 1 つ）。 */
let lookName, look, shape;
/** 動かない絵（drawBase の結果）。初めて使うときに描く。 */
let base;
/** 表示シンボルの字（masksOf の結果）。 */
let labelMasks;
/** 240×32 ドットの範囲の、動画の中の位置と大きさ（ドット）。 */
let dotsLeft, dotsTop, dotsWidth, dotsHeight;
/** 動画の横と縦の 1 ドットごとの、液晶のドットとのかかり方（spans の結果）。 */
let cols, rows;

/** 表示シンボルの点き方ごとの、液晶のドットのほかを描いた絵。キーは symbols をコンマでつないだもの。 */
const chromeCache = new Map();

/**
 * 機種を決め、その形に合わせて位置と大きさを計算する。撮り始める前に 1 回呼ぶ。
 * @param {string} name 機種の名前（LOOKS にあるもの）。
 */
function useLook(name) {
  lookName = name;
  look = LOOKS[name];
  shape = SHAPES[look[0] ? "wide" : "narrow"];
  const frame = frameOf(shape);
  const dots = shape.dots;
  dotsLeft = Math.round(dots.x * frame.S + frame.TX);
  dotsTop = Math.round(dots.y * frame.S + frame.TY);
  dotsWidth = Math.round((dots.x + dots.w) * frame.S + frame.TX) - dotsLeft;
  dotsHeight = Math.round((dots.y + dots.h) * frame.S + frame.TY) - dotsTop;
  cols = spans(dotsWidth, 240, 0.82);
  rows = spans(dotsHeight, 32, 0.86);
  labelMasks = masksOf(look[0] ? "wide" : "narrow");
}

/**
 * 表示シンボルの字の色を決める。
 * @param {{ page: number, bit: number }} label シンボル（masksOf の結果の 1 つ）。
 * @param {number[]} symbols 表示シンボルの点き方（サーバーの screen の答え）。
 * @returns {number[] | null} 色。描かないときは null。
 */
function labelColor(label, symbols) {
  // PC-U6000 だけにある、本体の印刷
  if (label.page === -2) return lookName === "PC-U6000" ? look[5] : null;
  // BATT の枠の中の字は、ガラスの色で抜く
  if (label.page < 0) return GLASS;
  return symbols[label.page] & label.bit ? INK : GHOST;
}

/**
 * 液晶のドットのほかの絵（枠、ガラス、表示シンボル）を返す。同じ点き方の絵は、描き直さずに使い回す。
 * @param {number[]} symbols 表示シンボルの点き方（サーバーの screen の答え）。
 * @returns {Buffer} 動画 1 コマの画像（赤、緑、青の順）。使い回すので書き換えないこと。
 */
function chromeFor(symbols) {
  const key = symbols.join(",");
  if (!chromeCache.has(key)) {
    base ??= drawBase(look, shape);
    const pixels = Float32Array.from(base);
    for (const label of labelMasks) {
      const color = labelColor(label, symbols);
      if (!color) continue;
      for (let row = 0; row < label.h; row++) {
        for (let column = 0; column < label.w; column++) {
          mix(pixels, ((label.y + row) * VW + label.x + column) * 3, color, label.a[row * label.w + column] / 255);
        }
      }
    }
    const bytes = Buffer.alloc(VW * VH * 3);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.round(pixels[i]);
    chromeCache.set(key, bytes);
  }
  return chromeCache.get(key);
}

// ---- ドット（エミュレータの RealLcd: 横 82%、縦 86% の大きさ、消えたドットは 7% の濃さ）と残像 ----

/**
 * 動画の 1 ドットごとに、液晶のどのドットにどれだけかかるかを計算する（横と縦で別々に使う）。
 * @param {number} size 動画の上の長さ（ドット）。
 * @param {number} cells 液晶のドットの数（240 か 32）。
 * @param {number} fill 液晶の 1 ドットのうち、色の付く割合（残りは、すき間）。
 * @returns {Array<[number, number, number, number]>} [かかるドット, その割合, 次のドット, その割合]。
 */
function spans(size, cells, fill) {
  /**
   * 2 つの区間 a〜b と c〜d が重なる長さ。
   * @param {number} a 1 つ目の始まり。
   * @param {number} b 1 つ目の終わり。
   * @param {number} c 2 つ目の始まり。
   * @param {number} d 2 つ目の終わり。
   * @returns {number} 重ならなければ 0。
   */
  const overlap = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));

  const result = [];
  const step = cells / size;
  for (let i = 0; i < size; i++) {
    const from = i * step;
    const to = from + step;
    const cell = Math.min(cells - 1, Math.floor(from));
    result.push([
      cell,
      overlap(from, to, cell, cell + fill) / step,
      Math.min(cell + 1, cells - 1),
      cell + 1 < cells ? overlap(from, to, cell + 1, cell + 1 + fill) / step : 0,
    ]);
  }
  return result;
}

/** 消えたドットの濃さ。 */
const OFF_SHADE = 0.07;

/** ドットの今の濃さ（0〜1。描くのはこの値）。行の順に 240×32 個。 */
const level = new Float32Array(240 * 32);

/** 最初のコマを受け取ったか。最初だけは、残像なしでそのままの濃さにする。 */
let levelReady = false;

/** "smooth" で、1 コマの間に、点くドットが目標へ近づく割合（エミュレータの LcdMotion と同じ、時定数 10 ms）。 */
const RISE = 1 - Math.exp(-(1 / FPS) / 0.01);

/** "smooth" で、1 コマの間に、消えるドットが目標へ近づく割合（時定数 20 ms）。 */
const FALL = 1 - Math.exp(-(1 / FPS) / 0.02);

/**
 * 残像 "smooth"（エミュレータの「見やすい残像」）を 1 コマ進める。結果は level に入る。
 * @param {Float32Array} duty 1 コマの間にドットが点いていた割合（0〜1）。ちらつきで見せる灰色は、ここで灰色になる。
 */
function settleSmooth(duty) {
  for (let i = 0; i < 240 * 32; i++) {
    const target = duty[i];
    if (!levelReady) {
      level[i] = target;
      continue;
    }
    const current = level[i];
    if (current === target) continue;
    let next = current + (target - current) * (target > current ? RISE : FALL);
    // 1 段階の半分より近ければ、着いたことにする
    if (Math.abs(target - next) < 0.5 / 255) next = target;
    level[i] = next;
  }
  levelReady = true;
}

// "real"（エミュレータの「実機に近い残像」。LcdMotion.SettleReal: PC-E500 と PC-E650 の液晶を撮って合わせたもの）
// ドットの暗さ D（点けきって 1）は、点けると a(1-D)^q で増え、消すと b D^s で減る。
// 点けるかどうかは液晶の走査が取ったもの（scan）。同じセグメントの線のもう半分（x と 239-x の列）の点いたドットで、少し暗くなる

/** PC-E500 の液晶の速さ（a、q は点くとき、b、s は消えるとき、x はほかのドットで暗くなる割合）。 */
const E500_GLASS = { a: 12.1, q: 0.774, b: 13.08, s: 1.192, x: 0.106 };

/** PC-E650 の液晶の速さ。項目は E500_GLASS と同じ。 */
const E650_GLASS = { a: 32.49, q: 1.253, b: 6.0, s: 0.251, x: 0.287 };

/** REAL_SHADE の段階の数。 */
const CURVE = 1024;

/**
 * ドットの暗さ（0〜1 を CURVE 段階に分けたもの）から、描く濃さ（0〜1）への表。
 * 暗さは光の量の割合なので、sRGB の値の割合に直しておく。
 */
const REAL_SHADE = (() => {
  /**
   * sRGB の 1 色の値を、光の量にする。
   * @param {number} component 0〜255。
   * @returns {number} 0〜1。
   */
  const linear = component => {
    const value = component / 255;
    return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  };

  /**
   * 光の量を、sRGB の値にする。
   * @param {number} value 0〜1。
   * @returns {number} 0〜1。
   */
  const encode = value => (value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055);

  /**
   * 色の明るさ（光の量）。
   * @param {number[]} color 色。
   * @returns {number} 0〜1。
   */
  const light = color => 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);

  const glass = light(GLASS);
  const ink = light(INK);
  const glassCode = encode(glass);
  const inkCode = encode(ink);

  const table = new Float32Array(CURVE);
  for (let i = 0; i < CURVE; i++) {
    const darkness = i / (CURVE - 1);
    const shade = (glassCode - encode(glass - darkness * (glass - ink))) / (glassCode - inkCode);
    table[i] = Math.max(0, Math.min(255, Math.round(shade * 255))) / 255;
  }
  return table;
})();

/**
 * ドットを点けている間の暗さの変化（1-D の減り方 a(1-D)^q を、時間で積分した式）。
 * @param {number} darkness はじめの暗さ（0〜1）。
 * @param {number} seconds 点けている秒。
 * @param {{ a: number, q: number }} speed 液晶の速さ。
 * @returns {number} 終わりの暗さ。
 */
function rise(darkness, seconds, speed) {
  if (darkness >= 1 || seconds <= 0) return darkness;
  const rest = 1 - darkness;
  let restAfter;
  // q が 1 のときは、式の形が変わる（指数関数）
  if (Math.abs(speed.q - 1) < 1e-6) {
    restAfter = rest * Math.exp(-speed.a * seconds);
  } else if (speed.q < 1) {
    const power = Math.pow(rest, 1 - speed.q) - (1 - speed.q) * speed.a * seconds;
    restAfter = power > 0 ? Math.pow(power, 1 / (1 - speed.q)) : 0;
  } else {
    restAfter = Math.pow(Math.pow(rest, 1 - speed.q) + (speed.q - 1) * speed.a * seconds, 1 / (1 - speed.q));
  }
  return 1 - restAfter;
}

/**
 * ドットを消している間の暗さの変化（減り方 b D^s を、時間で積分した式）。
 * @param {number} darkness はじめの暗さ（0〜1）。
 * @param {number} seconds 消している秒。
 * @param {{ b: number, s: number }} speed 液晶の速さ。
 * @returns {number} 終わりの暗さ。
 */
function fall(darkness, seconds, speed) {
  if (darkness <= 0 || seconds <= 0) return darkness;
  if (Math.abs(speed.s - 1) < 1e-6) return darkness * Math.exp(-speed.b * seconds);
  if (speed.s < 1) {
    const power = Math.pow(darkness, 1 - speed.s) - (1 - speed.s) * speed.b * seconds;
    return power > 0 ? Math.pow(power, 1 / (1 - speed.s)) : 0;
  }
  return Math.pow(Math.pow(darkness, 1 - speed.s) + (speed.s - 1) * speed.b * seconds, 1 / (1 - speed.s));
}

/** "real" の、ドットの暗さ（0〜1）。行の順に 240×32 個。 */
const dark = new Float32Array(240 * 32);

/** "real" の、列ごとの暗さの平均（32 ドット）。 */
const columnShare = new Float32Array(240);

/**
 * 残像 "real"（エミュレータの「実機に近い残像」）を進める。結果は level に入る。
 * @param {Uint8Array} drive 液晶の走査がドットを点けた割合（0〜255）。
 * @param {number} seconds 前のコマからの秒。
 * @param {{ a: number, q: number, b: number, s: number, x: number }} speed 液晶の速さ（E500_GLASS か E650_GLASS）。
 */
function settleReal(drive, seconds, speed) {
  for (let i = 0; i < dark.length; i++) {
    const driven = drive[i];
    if (!levelReady) {
      dark[i] = driven / 255;
      continue;
    }
    let darkness = dark[i];
    if ((driven === 0 && darkness === 0) || (driven === 255 && darkness === 1)) continue;
    // 点けていた割合の時間だけ点け、残りは消す（消す時間はその前後に半分ずつ）

    const onTime = (seconds * driven) / 255;
    const offTime = (seconds - onTime) / 2;
    darkness = fall(rise(fall(darkness, offTime, speed), onTime, speed), offTime, speed);

    if (driven === 0 && darkness < 0.5 / 255) {
      darkness = 0;
    } else if (driven === 255 && darkness > 1 - 0.5 / 255) {
      darkness = 1;
    }
    dark[i] = darkness;
  }
  levelReady = true;

  // 同じセグメントの線のもう半分の列に点いたドットが多いほど、少し暗く見える
  for (let x = 0; x < 240; x++) {
    let sum = 0;
    for (let y = 0; y < 32; y++) sum += dark[y * 240 + x];
    columnShare[x] = sum / 32;
  }
  for (let i = 0; i < dark.length; i++) {
    const darkness = dark[i];
    const seen = darkness + speed.x * (1 - darkness) * columnShare[239 - (i % 240)];
    level[i] = REAL_SHADE[Math.round(Math.max(0, Math.min(1, seen)) * (CURVE - 1))];
  }
}

/**
 * 絵の上に、液晶のドットを今の濃さで描く。
 * @param {Buffer} background 液晶のドットのほかの絵（chromeFor の結果）。
 * @returns {Buffer} 動画 1 コマの画像（赤、緑、青の順）。
 */
function render(background) {
  const pixels = Buffer.from(background);
  for (let y = 0; y < dotsHeight; y++) {
    const [row0, rowShare0, row1, rowShare1] = rows[y];
    const line = ((dotsTop + y) * VW + dotsLeft) * 3;
    for (let x = 0; x < dotsWidth; x++) {
      const [column0, columnShare0, column1, columnShare1] = cols[x];
      let shade = 0;

      /**
       * 液晶の 1 ドットの濃さを、かかる割合だけ足す。
       * @param {number} idx ドットの番号（行の順）。
       * @param {number} share かかる割合。
       */
      const add = (idx, share) => {
        if (share > 0) shade += (OFF_SHADE + (1 - OFF_SHADE) * level[idx]) * share;
      };
      // 動画の 1 ドットは、液晶の 4 つのドットにまたがることがある
      add(row0 * 240 + column0, columnShare0 * rowShare0);
      add(row0 * 240 + column1, columnShare1 * rowShare0);
      add(row1 * 240 + column0, columnShare0 * rowShare1);
      add(row1 * 240 + column1, columnShare1 * rowShare1);
      if (shade <= 0) continue;
      if (shade > 1) shade = 1;
      const at = line + x * 3;
      pixels[at] = pixels[at] + (INK[0] - pixels[at]) * shade;
      pixels[at + 1] = pixels[at + 1] + (INK[1] - pixels[at + 1]) * shade;
      pixels[at + 2] = pixels[at + 2] + (INK[2] - pixels[at + 2]) * shade;
    }
  }
  return pixels;
}

// ---- 撮る準備 ----

/**
 * SETTINGS の、選ぶ値が正しいことを確かめる。
 * @throws {Error} look か afterimage が、選べる値でないとき。
 */
function checkSettings() {
  if (SETTINGS.look !== undefined && !LOOKS[SETTINGS.look]) {
    throw new Error(`look の "${SETTINGS.look}" はありません（${Object.keys(LOOKS).join("、")}）`);
  }
  if (SETTINGS.afterimage !== "smooth" && SETTINGS.afterimage !== "real") {
    throw new Error(`afterimage は "smooth" か "real" です（"${SETTINGS.afterimage}"）`);
  }
}

/**
 * e500 のツールから、使う機能を読み込む。
 * @param {string} tools ツールのフォルダ（findTools の結果）。
 * @returns {object} 機能の名前と関数。
 */
function loadTools(tools) {
  const { Program } = require(path.join(tools, "out", "emu", "program"));
  const { startMachine, loadProgram, basicCall } = require(path.join(tools, "out", "emu", "prepare"));
  const { machine, parseArguments } = require(path.join(tools, "out", "cli", "options"));
  const { BasicSession } = require(path.join(tools, "out", "emu", "basicSession"));
  const { readBasicVariables, findVariable } = require(path.join(tools, "out", "emu", "basic"));
  return {
    Program,
    startMachine,
    loadProgram,
    basicCall,
    machine,
    parseArguments,
    BasicSession,
    readBasicVariables,
    findVariable,
  };
}

/** アセンブラがファイルを読む方法。読めないファイルは undefined を返す（アセンブラがエラーとして知らせる）。 */
const fileHost = {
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
 * 本体を起動し、プログラムを入れて、最初の行を打つ。アセンブルに失敗したら、誤りを出して終了する。
 * @param {object} api ツールの機能（loadTools の結果）。
 * @param {string} tools ツールのフォルダ。
 * @param {object} config 本体の設定（ROM、RAM など）。
 * @returns {Promise<{ client: object, program: object | undefined }>} 本体と、アセンブルしたプログラム（.bas なら undefined）。
 */
async function startProgram(api, tools, config) {
  const source = fs.readFileSync(programFile, "utf8");
  const isBasic = /\.bas$/i.test(programFile);
  const client = await api.startMachine(config, s => console.error(s));
  let program;
  if (isBasic) {
    await api.BasicSession.load(client, path.basename(programFile), source, s => console.error(s));
  } else {
    program = api.Program.build(programFile, source, {
      host: fileHost,
      includeDirectories: [path.join(tools, "inc")],
    });
    if (program.errors.length) {
      for (const error of program.errors) console.error(error.message ?? error);
      process.exit(1);
    }
    await api.loadProgram(client, program, s => console.error(s));
  }

  // 最初の行を打ち終わるまで進めてから撮り始める
  await client.tap("C-CE");
  await client.type((SETTINGS.basic ?? (isBasic ? "RUN" : `CLS:${api.basicCall(program.entry())}`)) + "\n");
  await client.run(HZ * 60, { untilTyped: true, settle: HZ / 20 });
  await client.request("audio"); // ここまでの音は捨てる
  return { client, program };
}

/**
 * 枠の機種を決める。ROM に合わせるときは、エミュレータの「自動」と同じ選び方をする。
 * @param {object} client 本体。
 * @param {string} tools ツールのフォルダ。
 * @param {object} config 本体の設定。
 * @returns {string} 機種の名前（LOOKS にあるもの）。
 */
function chooseLook(client, tools, config) {
  if (SETTINGS.look !== undefined) return SETTINGS.look;
  try {
    return require(path.join(tools, "out", "emu", "appearance")).appearance(client.info, config.rom);
  } catch {
    // 機種を選べない古いツール
    return client.info?.romKB === 384 ? "PC-E650" : "PC-E500";
  }
}

/**
 * 実機に近い残像のために、液晶の走査の読み取りを始める。
 * 走査が取ったものは 1 コマに 1 回読む。ほかで読んで消さないよう、画面の知らせは止める。
 * @param {object} client 本体。
 * @returns {Promise<boolean>} 走査を読めるか。読めないエミュレータなら、そのことを表示して false。
 */
async function startScan(client) {
  await client.request("frames.on", { on: false });
  const scanning = await client.request("scan").then(
    r => !!r?.scan,
    () => false,
  );
  if (!scanning) console.error("このエミュレータは液晶の走査を読めないので、点いていた時間の割合で残像を出します");
  return scanning;
}

/**
 * bot と until に渡す m を作る。t と text は、撮りながら書き換える。
 * @param {object} api ツールの機能（loadTools の結果）。
 * @param {object} client 本体。
 * @param {object | undefined} program アセンブルしたプログラム（.bas なら undefined）。
 * @returns {object} m（中身は、ファイルの始めの「m の中身」）。
 */
function makeReader(api, client, program) {
  /**
   * 名前をアドレスにする。
   * @param {string | number} n ラベルか、アドレスそのもの。
   * @returns {number} アドレス。
   * @throws {Error} .bas のときにラベルを使ったとき。
   */
  const addr = n => {
    if (typeof n === "number") return n;
    if (!program) throw new Error(`ラベル ${n} は .asm のときだけ使えます`);
    return program.resolve(n);
  };

  /**
   * メモリを読む。
   * @param {string | number} n ラベルかアドレス。
   * @param {number} len バイト数。
   * @returns {Promise<number[]>} バイトの配列。
   */
  const read = async (n, len) => [...(await client.read(addr(n), len))];

  // 2 バイトと 3 バイトの値は、下の桁から並んでいる
  return {
    t: 0,
    text: "",
    addr,
    read,
    u8: async n => (await read(n, 1))[0],
    s8: async n => {
      const value = (await read(n, 1))[0];
      return value >= 0x80 ? value - 0x100 : value;
    },
    u16: async n => {
      const bytes = await read(n, 2);
      return bytes[0] | (bytes[1] << 8);
    },
    s16: async n => {
      const bytes = await read(n, 2);
      const unsigned = bytes[0] | (bytes[1] << 8);
      return unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
    },
    u24: async n => {
      const bytes = await read(n, 3);
      return bytes[0] | (bytes[1] << 8) | (bytes[2] << 16);
    },
    basic: async name => {
      const { variables } = await api.readBasicVariables((a, l) => client.read(a, l), client.info?.internalKB ?? 32);
      return api.findVariable(variables, name)?.value;
    },
  };
}

/**
 * 画像を受け取って映像にする ffmpeg を始める。画像は、標準入力へ 1 コマずつ書く。
 * @param {string} ffmpeg ffmpeg の名前かパス。
 * @param {string} file 映像だけの一時ファイル（音を合わせるときに作り直すので、画質は高めにする）。
 * @returns {import("child_process").ChildProcess} 動いている ffmpeg。
 */
function startEncoder(ffmpeg, file) {
  // prettier-ignore
  const args = [
    "-y", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${VW}x${VH}`, "-r", String(FPS), "-i", "-",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "14", "-preset", "medium", "-tune", "animation",
    file,
  ];
  return spawn(ffmpeg, args, { stdio: ["pipe", "inherit", "inherit"] });
}

/**
 * 押しているキーを覚えておき、変わったものだけを押したり離したりする関数を作る。
 * @param {object} client 本体。
 * @returns {(keys: Set<string>) => Promise<void>} 押しておくキーを渡す関数。渡さなかったキーは離す。
 */
function keyHolder(client) {
  const held = new Set();
  return async keys => {
    for (const key of [...held]) {
      if (!keys.has(key)) {
        await client.key(key, false);
        held.delete(key);
      }
    }
    for (const key of keys) {
      if (!held.has(key)) {
        await client.key(key, true);
        held.add(key);
      }
    }
  };
}

// ---- 撮る ----

/**
 * 残像を 1 コマ進める（結果は level に入る）。
 * @param {object} client 本体。
 * @param {Float32Array} duty 1 コマの間にドットが点いていた割合（0〜1）。
 * @param {boolean} scanning 液晶の走査を読めるか。"real" で読めないときは、duty で代える。
 * @param {object} glass "real" の液晶の速さ（E500_GLASS か E650_GLASS）。
 */
async function settleFrame(client, duty, scanning, glass) {
  if (SETTINGS.afterimage !== "real") {
    settleSmooth(duty);
    return;
  }
  let drive;
  if (scanning) {
    drive = Buffer.from((await client.request("scan")).scan, "base64");
  } else {
    drive = new Uint8Array(240 * 32);
    for (let i = 0; i < drive.length; i++) drive[i] = Math.round(duty[i] * 255);
  }
  settleReal(drive, 1 / FPS, glass);
}

/**
 * 操作しながら本体を進め、映像を ffmpeg へ、音をファイルへ書く。SETTINGS.seconds か、until の条件まで撮る。
 * @param {object} client 本体。
 * @param {object} m bot と until に渡すもの（makeReader の結果）。
 * @param {import("child_process").ChildProcess} encoder 映像を受け取る ffmpeg。
 * @param {number} audio 音を書くファイル（48 kHz、16 ビット、1 チャンネル）。
 * @param {boolean} scanning 液晶の走査を読めるか。
 * @param {object} glass "real" の液晶の速さ。
 * @returns {Promise<number>} 撮ったコマ数。
 */
async function record(client, m, encoder, audio, scanning, glass) {
  const want = keyHolder(client);
  const duty = new Float32Array(240 * 32);
  /** bot を、分けて進める何回ごとに呼ぶか。 */
  const every = Math.max(1, Math.round((FPS * SUB) / SETTINGS.botHz));
  let cycles = 0;
  let frames = 0;
  let stopAt = Infinity;
  let botKeys = [];
  for (let frameIndex = 0; frameIndex < SETTINGS.seconds * FPS && frameIndex < stopAt; frameIndex++) {
    // 1 コマを SUB 回に分けて進め、ドットが点いていた回数を数える
    duty.fill(0);
    let screen;
    for (let step = 0; step < SUB; step++) {
      m.t = frameIndex / FPS + step / (FPS * SUB);
      if ((frameIndex * SUB + step) % every === 0) botKeys = (await bot(m)) ?? [];
      const keys = new Set(botKeys);
      for (const [from, key, duration] of SETTINGS.keys) {
        if (m.t >= from && m.t < from + duration) keys.add(key);
      }
      await want(keys);

      // run は命令の切れ目で止まる（音を鳴らす WAIT などで少し行き過ぎる）。進んだサイクルを数えて、次で差し引く
      const goal = Math.round(((frameIndex * SUB + step + 1) * HZ) / (FPS * SUB));
      cycles += (await client.run(Math.max(1, goal - cycles))).cycles;
      screen = await client.screen();
      const packed = Buffer.from(screen.pixels, "base64");
      for (let i = 0; i < 240 * 32; i++) duty[i] += (packed[i >> 3] >> (7 - (i & 7))) & 1;
    }
    for (let i = 0; i < 240 * 32; i++) duty[i] /= SUB;

    // 止める条件。true になったら、そこから tail 秒で終わる
    m.t = (frameIndex + 1) / FPS;
    m.text = screen.text ?? "";
    if (stopAt === Infinity && (await until(m))) {
      stopAt = frameIndex + 1 + Math.round(SETTINGS.tail * FPS);
      console.error(`${m.t.toFixed(1)} 秒で until が true`);
    }

    // 映像と音を書く。ffmpeg が受け取りきれないときは、空くまで待つ
    await settleFrame(client, duty, scanning, glass);
    const frame = render(chromeFor(screen.symbols));
    if (!encoder.stdin.write(frame)) await new Promise(r => encoder.stdin.once("drain", r));
    const sound = await client.request("audio");
    fs.writeSync(audio, Buffer.from(sound.data, "base64"));
    frames++;
    if (frames % (FPS * 10) === 0) console.error(`${frames / FPS} 秒`);
  }
  await want(new Set());
  return frames;
}

// ---- 音の大きさをそろえ、フェードを付けて書き出す ----

/** 音の一時ファイルの形を、ffmpeg に伝える引数。 */
const PCM = ["-f", "s16le", "-ar", "48000", "-ac", "1"];

/**
 * 音の大きさを測り、SETTINGS.loudness にするための増減を決める。
 * @param {string} ffmpeg ffmpeg の名前かパス。
 * @param {string} file 音の一時ファイル。
 * @returns {number} 増減（dB）。変えない設定のとき、ほとんど無音のとき、測れないときは 0。
 */
function measureGain(ffmpeg, file) {
  if (SETTINGS.loudness === null) return 0;
  const measured = spawnSync(
    ffmpeg,
    ["-hide_banner", ...PCM, "-i", file, "-af", "lowpass=f=7000,loudnorm=print_format=json", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  const loudness = Number((/"input_i"\s*:\s*"([-\d.]+)"/.exec(measured.stderr) ?? [])[1]);
  return Number.isFinite(loudness) && loudness > -70 ? SETTINGS.loudness - loudness : 0;
}

/**
 * 映像と音の一部を、フェードを付けて 1 つの動画にする。
 * @param {string} ffmpeg ffmpeg の名前かパス。
 * @param {{ video: string, audio: string }} source 映像と音の一時ファイル。
 * @param {number} gain 音の増減（dB）。
 * @param {number} from 始まりの秒。0 でなければ、0.5 秒のフェードインを付ける。
 * @param {number} to 終わりの秒。
 * @param {string} file できる動画。
 * @throws {Error} ffmpeg が失敗したとき。
 */
function writeVideo(ffmpeg, source, gain, from, to, file) {
  const len = to - from;

  // 音は 7 kHz より上を削り、大きさを変え、大きすぎる所（-1 dB を超える所）だけ抑える
  const videoFilters = [];
  const audioFilters = ["lowpass=f=7000", `volume=${gain.toFixed(2)}dB`, "alimiter=limit=0.89:level=false"];
  if (from > 0) {
    videoFilters.push("fade=in:st=0:d=0.5");
    audioFilters.push("afade=in:st=0:d=0.5");
  }
  if (SETTINGS.fade > 0) {
    videoFilters.push(`fade=out:st=${(len - SETTINGS.fade).toFixed(3)}:d=${SETTINGS.fade}`);
    audioFilters.push(`afade=out:st=${(len - SETTINGS.fade).toFixed(3)}:d=${SETTINGS.fade}`);
  }

  // prettier-ignore
  const args = [
    "-y", "-loglevel", "error",
    "-ss", String(from), "-t", String(len), "-i", source.video,
    "-ss", String(from), "-t", String(len), ...PCM, "-i", source.audio,
    ...(videoFilters.length ? ["-vf", videoFilters.join(",")] : []),
    "-af", audioFilters.join(","),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "17", "-preset", "medium", "-tune", "animation",
    "-c:a", "aac", "-b:a", "160k",
    "-shortest", "-movflags", "+faststart",
    file,
  ];
  const result = spawnSync(ffmpeg, args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`ffmpeg が失敗しました: ${file}`);
  console.error(`${file}（${from.toFixed(1)}〜${to.toFixed(1)} 秒）`);
}

// ---- 全体の流れ ----

/** 準備し、撮り、書き出す。 */
async function main() {
  checkSettings();
  const tools = findTools();
  const ffmpeg = findFfmpeg();
  const api = loadTools(tools);

  // 本体の設定は、e500 run の引数として渡す（省いたときの決め方も同じになる）
  const args = [];
  if (SETTINGS.rom !== undefined) args.push("--rom", String(SETTINGS.rom));
  if (SETTINGS.ram !== undefined) args.push("--ram", String(SETTINGS.ram));
  const config = api.machine(api.parseArguments(args, new Set(["rom", "ram", "emulator"])));
  console.error(`ツール ${tools}\nROM ${config.rom}`);
  const { client, program } = await startProgram(api, tools, config);

  // 見た目。液晶の速さは、384KB の ROM（PC-E650、PC-E500S、PC-U6000）なら PC-E650 のもの
  const chosenLook = chooseLook(client, tools, config);
  useLook(chosenLook);
  const glass = client.info?.romKB === 384 ? E650_GLASS : E500_GLASS;
  const scanning = SETTINGS.afterimage === "real" ? await startScan(client) : false;
  console.error(`枠 ${chosenLook}、残像 ${SETTINGS.afterimage}`);

  // 映像と音は別々の一時ファイルに書き、あとで合わせる
  const m = makeReader(api, client, program);
  const tmpVideo = out.replace(/\.mp4$/i, "") + "_tmp.mp4";
  const tmpAudio = out.replace(/\.mp4$/i, "") + "_tmp.pcm";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const encoder = startEncoder(ffmpeg, tmpVideo);
  const audio = fs.openSync(tmpAudio, "w");
  const frames = await record(client, m, encoder, audio, scanning, glass);
  encoder.stdin.end();
  await new Promise(r => encoder.on("close", r));
  fs.closeSync(audio);
  client.dispose();

  // 全体の動画と、split で分けた動画
  const total = frames / FPS;
  const gain = measureGain(ffmpeg, tmpAudio);
  const source = { video: tmpVideo, audio: tmpAudio };
  writeVideo(ffmpeg, source, gain, 0, total, out);
  const cuts = [0, ...SETTINGS.split.filter(s => s > 0 && s < total), total];
  if (cuts.length > 2) {
    for (let part = 0; part + 1 < cuts.length; part++) {
      const file = out.replace(/\.mp4$/i, `_${part + 1}.mp4`);
      writeVideo(ffmpeg, source, gain, cuts[part], cuts[part + 1], file);
    }
  }
  fs.unlinkSync(tmpVideo);
  fs.unlinkSync(tmpAudio);
  console.error(`${frames} コマ（${total.toFixed(1)} 秒）、音 ${gain >= 0 ? "+" : ""}${gain.toFixed(1)} dB`);
}

main().catch(error => {
  console.error(error.message ?? error);
  process.exit(1);
});
