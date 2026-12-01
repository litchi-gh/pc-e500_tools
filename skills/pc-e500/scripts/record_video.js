// PC-E500 のプログラムを動かして、プレイ動画（1920×1080、30 コマ/秒、MP4）を撮るひな形。
// 液晶はエミュレータのリアル表示と同じ（枠、ガラス、表示シンボル、ドットの残像）、音はブザーの音。
// 使い方は、スキルの references/video.md（e500 guide video）。このファイルを作業フォルダにコピーし、
// 「ここを書き換える」の所を直してから実行する:
//   node record_video.js
// 要るもの: Node.js 18 以上、e500 のツール（e500 check が通ること）、ffmpeg。
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), zlib = require("zlib");
const { spawn, spawnSync } = require("child_process");

// ==== ここを書き換える ====
const SETTINGS = {
  program: "game.asm",        // 動かすプログラム（.asm か .bas）。このファイルのフォルダからの相対パス
  out: "play.mp4",            // 動画（このファイルのフォルダからの相対パス）
  seconds: 60,                // 最長の秒。until が true になったら、その前でも止める
  rom: undefined,             // e500 run の --rom と同じ（"8.5" など）。undefined はいつもの ROM
  ram: undefined,             // 内蔵 RAM の KB（32、64）。undefined は ROM に合わせる
  basic: undefined,           // 最初に打つ行。undefined なら .asm は "CLS:CALL 開始"、.bas は "RUN"
  keys: [                     // 決まった時刻に押すキー: [押し始める秒, キーの名前, 押している秒]
    // [3.0, "SPACE", 0.15],
  ],
  botHz: 60,                  // bot を 1 秒に何回呼ぶか（30、60、120、240 のどれか）
  tail: 1,                    // until が true になってから撮り続ける秒
  split: [],                  // 分ける秒。[120] なら play_1.mp4（0〜2:00）と play_2.mp4（2:00〜最後）も作る
  fade: 1,                    // 最後と、分けた所の終わりのフェードアウトの秒（分けた所の始まりは 0.5 秒のフェードイン）
  loudness: -18,              // 音の大きさ（LUFS）。null なら変えない
};

// 自動で操作する。m は下の「m の中身」。押しておくキーの名前の配列を返す（何も押さないなら []）。
// keys の時刻に押すキーと合わせて押す。いらなければ、このまま（null を返す）
async function bot(m) {
  return null;
}

// 止める条件。true を返すと、tail 秒撮って止める。1 コマ（1/30 秒）に 1 回呼ぶ
async function until(m) {
  return false;
}
// m の中身:
//   m.t                   動画の始めからの秒
//   await m.u8("名前")    ラベル（.asm）かアドレス（数）の 1 バイト。m.s8、m.u16、m.s16、m.u24 も同じ
//   await m.read(名前, 長さ)  バイトの配列
//   m.addr("名前")        ラベルのアドレス（.asm）
//   await m.basic("A")    BASIC の変数の値（文字列。.bas のとき。重いので 1 秒に数回まで）
//   m.text                画面の文字（IOCS で書いた文字だけ。直接描いた絵は入らない）
// ==== ここまで ====

const HZ = 768000, FPS = 30, SUB = 8;          // 1 コマを 8 回に分けて進める（1/240 秒ずつ）
const here = path.dirname(path.resolve(__filename));
const programFile = path.resolve(here, SETTINGS.program), out = path.resolve(here, SETTINGS.out);

// ---- e500 のツールの場所（pc-e500-devtools 拡張機能か pc-e500-tools パッケージ）----
function findTools() {
  const ok = d => d && fs.existsSync(path.join(d, "out", "emu", "prepare.js")) && fs.existsSync(path.join(d, "out", "cli", "options.js"));
  const list = [process.env.E500_TOOLS];
  // スキルのフォルダの中から動かしたとき（拡張機能の skills/pc-e500/scripts、リポジトリの skills/pc-e500/scripts）
  list.push(path.resolve(here, "..", "..", ".."), path.resolve(here, "..", "..", "..", "VSCodeExtensions", "pc-e500-devtools"));
  // PATH の e500
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const name of ["e500", "e500.cmd"]) {
      const f = path.join(dir, name);
      if (!fs.existsSync(f)) continue;
      try { list.push(path.resolve(path.dirname(fs.realpathSync(f)), "..")); } catch { /* 読めない */ }
      list.push(path.join(dir, "node_modules", "pc-e500-tools"), path.resolve(dir, "..", "lib", "node_modules", "pc-e500-tools"));
    }
  }
  // VS Code の拡張機能（新しい版から）と、npx が置いた所
  const home = os.homedir();
  for (const base of [path.join(home, ".vscode", "extensions"), path.join(home, ".vscode-server", "extensions")]) {
    try { list.push(...fs.readdirSync(base).filter(n => n.startsWith("pokecom-tools.pc-e500-devtools-")).sort().reverse().map(n => path.join(base, n))); } catch { /* ない */ }
  }
  for (const cache of [path.join(home, ".npm", "_npx"), path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx")]) {
    try { for (const n of fs.readdirSync(cache)) list.push(path.join(cache, n, "node_modules", "pc-e500-tools")); } catch { /* ない */ }
  }
  const found = list.find(ok);
  if (!found) throw new Error("e500 のツールが見つかりません。環境変数 E500_TOOLS に、bin/e500 があるフォルダ（pc-e500-devtools か pc-e500-tools）を入れてください。");
  return found;
}

// ---- ffmpeg ----
function findFfmpeg() {
  const f = process.env.FFMPEG || "ffmpeg";
  const r = spawnSync(f, ["-version"], { stdio: "ignore" });
  if (r.status === 0) return f;
  throw new Error("ffmpeg が見つかりません。入れてから（Windows: winget install Gyan.FFmpeg、Ubuntu: sudo apt install ffmpeg、macOS: brew install ffmpeg）" +
    "もう一度実行するか、環境変数 FFMPEG に ffmpeg のパスを入れてください。");
}

// ---- 枠、ガラス、表示シンボル（エミュレータの PocketLayout.GlassPanel、DrawE500Body、LcdGlass.Legends と同じ形）----
const VW = 1920, VH = 1080;
const BEZEL = { x: 40, y: 77, w: 433, h: 115 }, DOTS = { x: 84, y: 113, w: 348, h: 62 };
const S = 1800 / BEZEL.w;
const TX = (VW - BEZEL.w * S) / 2 - BEZEL.x * S, TY = (VH - BEZEL.h * S) / 2 - BEZEL.y * S;
const DX0 = Math.round(DOTS.x * S + TX), DY0 = Math.round(DOTS.y * S + TY);
const DW = Math.round((DOTS.x + DOTS.w) * S + TX) - DX0, DH = Math.round((DOTS.y + DOTS.h) * S + TY) - DY0;
// 表示シンボルの字の濃さ: [名前, 表示シンボルの番号（screen().symbols の何番目）, ビット, x, y, 幅, 高さ]
const LABELS = {
  head: [
    ["BUSY", 0, 1, 265, 412, 86, 26],
    ["DBL", 0, 8, 386, 412, 65, 26],
    ["RUN", 0, 2, 476, 412, 67, 26],
    ["PRO", 0, 4, 567, 412, 68, 26],
    ["DE", 2, 16, 928, 376, 45, 26],
    ["G", 2, 8, 970, 376, 29, 26],
    ["RAD", 2, 4, 997, 376, 65, 26],
    ["HYP", 1, 4, 1088, 376, 66, 26],
    ["2ndF", 1, 16, 959, 412, 79, 26],
    ["CAPS", 1, 8, 1062, 412, 90, 26],
    ["PRINT", 2, 1, 1361, 376, 99, 26],
    ["カナ", 1, 2, 1332, 412, 52, 26],
    ["小文字", 1, 1, 1399, 412, 88, 26],
    ["E", 2, 2, 1494, 412, 29, 26],
    ["BATT_BODY", 3, 1, 1556, 408, 111, 33],
    ["BATT_TEXT", -1, 0, 1556, 408, 111, 33]],
  data:
    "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" };

function erfc(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-x * x);
  return x >= 0 ? y : 2 - y;
}
// 角の丸い四角までの距離（中は負）。座標はエミュレータの仮想の座標
function roundRect(x, y, w, h, r) {
  const cx = (x + w / 2) * S + TX, cy = (y + h / 2) * S + TY, hx = w / 2 * S - r * S, hy = h / 2 * S - r * S, rr = r * S;
  return (px, py) => {
    const qx = Math.abs(px - cx) - hx, qy = Math.abs(py - cy) - hy;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rr;
  };
}
const mix = (f, i, c, a) => { if (a <= 0) return; if (a > 1) a = 1; for (let k = 0; k < 3; k++) f[i + k] += (c[k] - f[i + k]) * a; };
const lerp = (a, b, t) => { t = Math.max(0, Math.min(1, t)); return [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * t); };

function drawBase() {
  const f = new Float32Array(VW * VH * 3);
  const shell = roundRect(28, 65, 457, 139, 9), bezel = roundRect(40, 77, 433, 115, 4), glass = roundRect(79, 89, 360, 94, 4);
  const sigma = 18 * S / 2, shadowDy = 4 * S, half = 1.5 * S / 2;
  const lineX0 = 43 * S + TX, lineX1 = 469 * S + TX;
  for (let y = 0; y < VH; y++) {
    const py = y + 0.5, vy = (py - TY) / S;
    for (let x = 0; x < VW; x++) {
      const px = x + 0.5, vx = (px - TX) / S, i = (y * VW + x) * 3;
      const r = Math.hypot(px - VW / 2, py - VH / 2);
      const bg = lerp([46, 47, 44], [14, 15, 14], (r - 100) / (VW * 0.62 - 100));
      f[i] = bg[0]; f[i + 1] = bg[1]; f[i + 2] = bg[2];
      const ds = shell(px, py - shadowDy);
      if (ds < sigma * 4) mix(f, i, [0, 0, 0], 0.55 * 0.5 * erfc(ds / (sigma * Math.SQRT2)));
      const d1 = shell(px, py);
      if (d1 < 1) mix(f, i, lerp([158, 151, 131], [118, 116, 103], (vy - 65) / 139), 0.5 - d1);
      const d2 = bezel(px, py);
      if (d2 < half + 1) {
        mix(f, i, lerp([33, 38, 35], [80, 82, 69], (vx - 40) / 433), 0.5 - d2);
        mix(f, i, [207, 202, 183], half + 0.5 - Math.abs(d2));
        if (px > lineX0 - 0.5 && px < lineX1 + 0.5) {
          for (let ly = 91; ly < 189; ly += 10) {
            const a = ly * S + TY - S / 2, b = ly * S + TY + S / 2;
            const cover = Math.max(0, Math.min(y + 1, b) - Math.max(y, a)) * Math.max(0, Math.min(x + 1, lineX1) - Math.max(x, lineX0));
            if (cover > 0) mix(f, i, [92, 94, 86], cover);
          }
        }
      }
      const d3 = glass(px, py);
      if (d3 < 1) mix(f, i, lerp([191, 212, 126], [164, 187, 116], (vy - 89) / 94), 0.5 - d3);
    }
  }
  return f;
}
const labelMasks = (() => {
  const all = zlib.inflateSync(Buffer.from(LABELS.data, "base64"));
  let at = 0;
  return LABELS.head.map(([name, page, bit, x, y, w, h]) => { const a = all.subarray(at, at + w * h); at += w * h; return { name, page, bit, x, y, w, h, a }; });
})();
const LIT = [53, 75, 48], OFF = [143, 169, 105], BARE = [181, 202, 125];
let base;
const chromeCache = new Map();
function chromeFor(symbols) {
  const key = symbols.join(",");
  if (!chromeCache.has(key)) {
    base ??= drawBase();
    const f = Float32Array.from(base);
    for (const l of labelMasks) {
      const color = l.page < 0 ? BARE : (symbols[l.page] & l.bit) ? LIT : OFF;
      for (let yy = 0; yy < l.h; yy++) for (let xx = 0; xx < l.w; xx++) mix(f, ((l.y + yy) * VW + l.x + xx) * 3, color, l.a[yy * l.w + xx] / 255);
    }
    const b = Buffer.alloc(VW * VH * 3);
    for (let i = 0; i < b.length; i++) b[i] = Math.round(f[i]);
    chromeCache.set(key, b);
  }
  return chromeCache.get(key);
}

// ---- ドット（エミュレータの RealLcd: 横 82%、縦 86% の大きさ、消えたドットは 7% の濃さ）と残像（LcdMotion: 点く 10 ms、消える 20 ms）----
function spans(size, cells, fill) {
  const ov = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
  const r = [], step = cells / size;
  for (let i = 0; i < size; i++) {
    const a = i * step, b = a + step, k = Math.min(cells - 1, Math.floor(a));
    r.push([k, ov(a, b, k, k + fill) / step, Math.min(k + 1, cells - 1), k + 1 < cells ? ov(a, b, k + 1, k + 1 + fill) / step : 0]);
  }
  return r;
}
const cols = spans(DW, 240, 0.82), rows = spans(DH, 32, 0.86);
const INK = [53, 75, 48], UA = 0.07;
const level = new Float32Array(240 * 32);
let levelReady = false;
const RISE = 1 - Math.exp(-(1 / FPS) / 0.010), FALL = 1 - Math.exp(-(1 / FPS) / 0.020);
// duty: 1 コマの間にドットが点いていた割合（0〜1）。ちらつきで見せる灰色は、ここで灰色になる
function settle(duty) {
  for (let i = 0; i < 240 * 32; i++) {
    const on = duty[i];
    if (!levelReady) { level[i] = on; continue; }
    const l = level[i];
    if (l === on) continue;
    let n = l + (on - l) * (on > l ? RISE : FALL);
    if (Math.abs(on - n) < 0.5 / 255) n = on;
    level[i] = n;
  }
  levelReady = true;
}
function render(bg) {
  const f = Buffer.from(bg);
  for (let y = 0; y < DH; y++) {
    const [r0, v0, r1, v1] = rows[y];
    const line = ((DY0 + y) * VW + DX0) * 3;
    for (let x = 0; x < DW; x++) {
      const [c0, u0, c1, u1] = cols[x];
      let a = 0;
      const add = (idx, w) => { if (w > 0) a += (UA + (1 - UA) * level[idx]) * w; };
      add(r0 * 240 + c0, u0 * v0); add(r0 * 240 + c1, u1 * v0); add(r1 * 240 + c0, u0 * v1); add(r1 * 240 + c1, u1 * v1);
      if (a <= 0) continue;
      if (a > 1) a = 1;
      const i = line + x * 3;
      f[i] = f[i] + (INK[0] - f[i]) * a; f[i + 1] = f[i + 1] + (INK[1] - f[i + 1]) * a; f[i + 2] = f[i + 2] + (INK[2] - f[i + 2]) * a;
    }
  }
  return f;
}

// ---- 撮る ----
(async () => {
  const tools = findTools(), ffmpeg = findFfmpeg();
  const { Program } = require(path.join(tools, "out", "emu", "program"));
  const { startMachine, loadProgram, basicCall } = require(path.join(tools, "out", "emu", "prepare"));
  const { machine, parseArguments } = require(path.join(tools, "out", "cli", "options"));
  const { BasicSession } = require(path.join(tools, "out", "emu", "basicSession"));
  const { readBasicVariables, findVariable } = require(path.join(tools, "out", "emu", "basic"));
  const args = [];
  if (SETTINGS.rom !== undefined) args.push("--rom", String(SETTINGS.rom));
  if (SETTINGS.ram !== undefined) args.push("--ram", String(SETTINGS.ram));
  const config = machine(parseArguments(args, new Set(["rom", "ram", "emulator"])));
  console.error(`ツール ${tools}\nROM ${config.rom}`);

  const source = fs.readFileSync(programFile, "utf8");
  const isBasic = /\.bas$/i.test(programFile);
  const client = await startMachine(config, s => console.error(s));
  let program;
  if (isBasic) {
    await BasicSession.load(client, path.basename(programFile), source, s => console.error(s));
  } else {
    const host = { readText: f => { try { return fs.readFileSync(f, "utf8"); } catch { return undefined; } },
                   readBinary: f => { try { return fs.readFileSync(f); } catch { return undefined; } } };
    program = Program.build(programFile, source, { host, includeDirectories: [path.join(tools, "inc")] });
    if (program.errors.length) { for (const e of program.errors) console.error(e.message ?? e); process.exit(1); }
    await loadProgram(client, program, s => console.error(s));
  }
  await client.tap("C-CE");
  await client.type((SETTINGS.basic ?? (isBasic ? "RUN" : `CLS:${basicCall(program.entry())}`)) + "\n");
  await client.run(HZ * 60, { untilTyped: true, settle: HZ / 20 });
  await client.request("audio");                   // ここまでの音は捨てる

  const addr = n => {
    if (typeof n === "number") return n;
    if (!program) throw new Error(`ラベル ${n} は .asm のときだけ使えます`);
    return program.resolve(n);
  };
  const read = async (n, len) => [...await client.read(addr(n), len)];
  const m = {
    t: 0, text: "", addr, read,
    u8: async n => (await read(n, 1))[0],
    s8: async n => { const v = (await read(n, 1))[0]; return v >= 0x80 ? v - 0x100 : v; },
    u16: async n => { const v = await read(n, 2); return v[0] | (v[1] << 8); },
    s16: async n => { const v = await read(n, 2), u = v[0] | (v[1] << 8); return u >= 0x8000 ? u - 0x10000 : u; },
    u24: async n => { const v = await read(n, 3); return v[0] | (v[1] << 8) | (v[2] << 16); },
    basic: async name => {
      const { variables } = await readBasicVariables((a, l) => client.read(a, l), client.info?.internalKB ?? 32);
      return findVariable(variables, name)?.value;
    },
  };

  const tmpVideo = out.replace(/\.mp4$/i, "") + "_tmp.mp4", tmpAudio = out.replace(/\.mp4$/i, "") + "_tmp.pcm";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const ff = spawn(ffmpeg, ["-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${VW}x${VH}`, "-r", String(FPS),
    "-i", "-", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "14", "-preset", "medium", "-tune", "animation", tmpVideo], { stdio: ["pipe", "inherit", "inherit"] });
  const audio = fs.openSync(tmpAudio, "w");

  const held = new Set();
  const want = async keys => {
    for (const k of [...held]) if (!keys.has(k)) { await client.key(k, false); held.delete(k); }
    for (const k of keys) if (!held.has(k)) { await client.key(k, true); held.add(k); }
  };
  const duty = new Float32Array(240 * 32);
  const every = Math.max(1, Math.round(FPS * SUB / SETTINGS.botHz));
  let cycles = 0, frames = 0, stopAt = Infinity, botKeys = [];
  for (let f = 0; f < SETTINGS.seconds * FPS && f < stopAt; f++) {
    duty.fill(0);
    let scr;
    for (let k = 0; k < SUB; k++) {
      m.t = f / FPS + k / (FPS * SUB);
      if ((f * SUB + k) % every === 0) botKeys = (await bot(m)) ?? [];
      const keys = new Set(botKeys);
      for (const [at, key, d] of SETTINGS.keys) if (m.t >= at && m.t < at + d) keys.add(key);
      await want(keys);
      // run は命令の切れ目で止まる（音を鳴らす WAIT などで少し行き過ぎる）。進んだサイクルを数えて、次で差し引く
      const goal = Math.round((f * SUB + k + 1) * HZ / (FPS * SUB));
      cycles += (await client.run(Math.max(1, goal - cycles))).cycles;
      scr = await client.screen();
      const px = Buffer.from(scr.pixels, "base64");
      for (let i = 0; i < 240 * 32; i++) duty[i] += (px[i >> 3] >> (7 - (i & 7))) & 1;
    }
    for (let i = 0; i < 240 * 32; i++) duty[i] /= SUB;
    m.t = (f + 1) / FPS; m.text = scr.text ?? "";
    if (stopAt === Infinity && await until(m)) { stopAt = f + 1 + Math.round(SETTINGS.tail * FPS); console.error(`${m.t.toFixed(1)} 秒で until が true`); }
    settle(duty);
    const frame = render(chromeFor(scr.symbols));
    if (!ff.stdin.write(frame)) await new Promise(r => ff.stdin.once("drain", r));
    const a = await client.request("audio");
    fs.writeSync(audio, Buffer.from(a.data, "base64"));
    frames++;
    if (frames % (FPS * 10) === 0) console.error(`${frames / FPS} 秒`);
  }
  await want(new Set());
  ff.stdin.end();
  await new Promise(r => ff.on("close", r));
  fs.closeSync(audio);
  client.dispose();

  // ---- 音の大きさをそろえ、フェードを付けて書き出す ----
  const total = frames / FPS;
  const pcm = ["-f", "s16le", "-ar", "48000", "-ac", "1"];
  let gain = 0;
  if (SETTINGS.loudness !== null) {
    const r = spawnSync(ffmpeg, ["-hide_banner", ...pcm, "-i", tmpAudio, "-af", "lowpass=f=7000,loudnorm=print_format=json", "-f", "null", "-"], { encoding: "utf8" });
    const i = Number((/"input_i"\s*:\s*"([-\d.]+)"/.exec(r.stderr) ?? [])[1]);
    if (Number.isFinite(i) && i > -70) gain = SETTINGS.loudness - i;
  }
  const write = (from, to, file) => {
    const len = to - from, vf = [], af = ["lowpass=f=7000", `volume=${gain.toFixed(2)}dB`, "alimiter=limit=0.89:level=false"];
    if (from > 0) { vf.push("fade=in:st=0:d=0.5"); af.push("afade=in:st=0:d=0.5"); }
    if (SETTINGS.fade > 0) { vf.push(`fade=out:st=${(len - SETTINGS.fade).toFixed(3)}:d=${SETTINGS.fade}`); af.push(`afade=out:st=${(len - SETTINGS.fade).toFixed(3)}:d=${SETTINGS.fade}`); }
    const r = spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-ss", String(from), "-t", String(len), "-i", tmpVideo,
      "-ss", String(from), "-t", String(len), ...pcm, "-i", tmpAudio,
      ...(vf.length ? ["-vf", vf.join(",")] : []), "-af", af.join(","),
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "17", "-preset", "medium", "-tune", "animation",
      "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", file], { stdio: "inherit" });
    if (r.status !== 0) throw new Error(`ffmpeg が失敗しました: ${file}`);
    console.error(`${file}（${from.toFixed(1)}〜${to.toFixed(1)} 秒）`);
  };
  write(0, total, out);
  const cuts = [0, ...SETTINGS.split.filter(s => s > 0 && s < total), total];
  if (cuts.length > 2) for (let n = 0; n + 1 < cuts.length; n++) write(cuts[n], cuts[n + 1], out.replace(/\.mp4$/i, `_${n + 1}.mp4`));
  fs.unlinkSync(tmpVideo); fs.unlinkSync(tmpAudio);
  console.error(`${frames} コマ（${total.toFixed(1)} 秒）、音 ${gain >= 0 ? "+" : ""}${gain.toFixed(1)} dB`);
})().catch(e => { console.error(e.message ?? e); process.exit(1); });
