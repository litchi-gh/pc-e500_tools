// @ts-check
// 絵のエディターのページ（src/lcd/lcdPage.ts の HTML で動く）。.lcd と .pixels は 240×32 ドットの 1 枚の絵、
// .spr は何コマかのスプライトとして編集する。ファイルの読み書きは拡張が受け持つ。
(function () {
  /** 拡張とやり取りするための VS Code の API。 */
  // @ts-ignore acquireVsCodeApi は VS Code が用意する
  const vscode = acquireVsCodeApi();
  /** ページの言葉が英語か（拡張が <html lang> に入れる）。 */
  const EN = document.documentElement.lang === "en";

  /**
   * 表示の言葉に合わせて文字を選ぶ。
   * @param {string} ja 日本語の文字。
   * @param {string} en 英語の文字。
   * @returns {string} 表示する文字。
   */
  const L = (ja, en) => (EN ? en : ja);

  /**
   * id で要素を探す。ページに必ずあるものだけに使う（なくても調べない）。
   * @param {string} id 要素の id。
   * @returns {HTMLElement} 見つけた要素。
   */
  const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));

  /**
   * id で入力欄を探す。
   * @param {string} id 要素の id。
   * @returns {HTMLInputElement} 見つけた入力欄（select にも使う）。
   */
  const input = id => /** @type {HTMLInputElement} */ ($(id));
  /** スプライト（.spr）のエディターか。ドットは 0 が透明、1 が点灯、2 が消灯（絵のエディターでは 0 と 1 だけ）。 */
  const SPR = document.documentElement.dataset.kind === "spr";
  /** 絵の幅（ドット）。スプライトでは変わる。 */
  let W = SPR ? 8 : 240;
  /** 絵の高さ（ドット）。スプライトでは変わる。 */
  let H = SPR ? 8 : 32;

  /**
   * スプライトのコマ（1 ドット 1 バイト、行の順）。絵のエディターでは使わない。
   * @type {Uint8Array[]}
   */
  let frames = [];
  /** 編集しているコマの番号。 */
  let current = 0;
  /** スプライトがマスク付きか（マスクがなければ、透明と消灯を分けられない）。 */
  let mask = true;
  /** ガラスの地の色。 */
  const GLASS = "rgb(175,201,158)";
  /** 点灯したドットの色。 */
  const INK = "rgb(48,74,60)";
  /** ドットのすき間を見せるときの、消えたドットの色。 */
  const OFF = "rgba(48,74,60,0.07)";
  /** スプライトの消灯のドットの色（透明と見分けるため、地より明るい）。 */
  const WHITE = "rgb(223,233,216)";
  /** スプライトの透明のドットに描く、市松模様の色。 */
  const CHECKER = "rgb(152,175,137)";
  /** 透かして見せる、前のコマの色。 */
  const ONION = "rgba(60,90,200,0.35)";
  /** 選んだ範囲の破線と、見えている範囲の枠の色。 */
  const RED = "#c03020";
  /** 1 ドットの大きさの上限（CSS の px）。 */
  const MAX_DOT = 48;

  /**
   * タブを隠しても残す設定。zoom は 1 ドットの大きさ（CSS の px。0 なら高さに合わせる、負なら全体を出す）、ox と oy は
   * ドット (0,0) の位置、tool は道具、ink は描く色、brush は筆の太さ、grid は 1 ドットの線、guide は 8 ドットの線、
   * areas はコントローラーの境目の線、gaps はドットのすき間、clear は透明の所を重ねないこと、onion は前のコマの透かし、
   * play はコマ送り、fps は 1 秒のコマ数、current は見ていたコマ。
   */
  const saved = Object.assign(
    {
      zoom: 0,
      ox: 0,
      oy: 0,
      tool: "pen",
      ink: "auto",
      brush: 1,
      grid: true,
      guide: true,
      areas: false,
      gaps: false,
      clear: false,
      onion: false,
      play: false,
      fps: 6,
      current: 0,
    },
    vscode.getState() ?? {},
  );
  /** 絵を編集する canvas。 */
  const canvas = /** @type {HTMLCanvasElement} */ ($("glass"));
  /** canvas の描く先。 */
  const g = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
  /** 絵の全体を小さく出す canvas。スプライトでは動きを見せる。 */
  const mini = /** @type {HTMLCanvasElement} */ ($("mini"));
  /** mini の描く先。 */
  const mg = /** @type {CanvasRenderingContext2D} */ (mini.getContext("2d"));

  /**
   * 四角の範囲（ドット）。x と y は左上、w は幅、h は高さ。
   * @typedef {{x: number, y: number, w: number, h: number}} Rect
   */

  /**
   * 切り出したドット。w は幅、h は高さ、dots は 1 ドット 1 バイトで行の順。
   * @typedef {{w: number, h: number, dots: Uint8Array}} Piece
   */

  /**
   * マウスで続けている操作。
   * @typedef {object} Drag
   * @property {string} kind 道具の名前か pan、place、move。
   * @property {number} x 最後の位置の列（pan では始めのマウスの x、canvas の画素）。
   * @property {number} y 最後の位置の行（pan では始めのマウスの y、canvas の画素）。
   * @property {number} x0 始めの位置の列（pan では始めの ox）。
   * @property {number} y0 始めの位置の行（pan では始めの oy）。
   * @property {number | "invert"} on 描く値。
   * @property {Uint8Array} base 始める前の絵。
   * @property {number} [px] 動かすものの、始めの左端の列。
   * @property {number} [py] 動かすものの、始めの上端の行。
   * @property {boolean} [copy] 元を残して動かすか。
   * @property {boolean} [moved] 動かし始めたか。
   */

  /**
   * 編集している絵（1 ドット 1 バイト、行の順）。開けないファイルなら undefined。
   * @type {Uint8Array | undefined}
   */
  let dots;
  /** ファイルの形式（lcd か pixels）。 */
  let format = "lcd";

  /**
   * マウスのボタンを放すまでの、描きかけの絵。描いていなければ undefined。
   * @type {Uint8Array | undefined}
   */
  let drawing;

  /**
   * 選んでいる範囲。なければ undefined。
   * @type {Rect | undefined}
   */
  let selection;

  /**
   * 絵から持ち上げて、動かせるようにしたドット。base は持ち上げたあとの絵、piece は持ち上げたドット、x と y は今の位置。
   * @type {{base: Uint8Array, piece: Piece, x: number, y: number} | undefined}
   */
  let lift;

  /**
   * 置く前の文字か画像。「置く」までは絵に入らない。
   * @type {{piece: Piece, x: number, y: number, kind: "text" | "image"} | undefined}
   */
  let placing;

  /**
   * コピーした絵。拡張が、開いているほかのエディターにも配る。
   * @type {Piece | undefined}
   */
  let clipboard;

  /**
   * マウスで続けている操作。なければ undefined。
   * @type {Drag | undefined}
   */
  let drag;

  /**
   * マウスの下のドット。
   * @type {[number, number] | undefined}
   */
  let hover;
  /** スペースキーを押しているか（ドラッグで表示を動かす）。 */
  let spaceHeld = false;

  // ---- 表示の大きさと位置 ----
  /** 1 ドットの大きさ（CSS の px ではなく、画面の画素）。 */
  let size = 4;
  /** ドット (0,0) の左端の位置（画面の画素）。 */
  let ox = 0;
  /** ドット (0,0) の上端の位置（画面の画素）。 */
  let oy = 0;

  /**
   * CSS の 1px が画面の何画素か。
   * @returns {number} 倍率。
   */
  const ratio = () => window.devicePixelRatio || 1;

  /**
   * 絵の幅が全部入る、1 ドットの大きさ。
   * @returns {number} 画面の画素（1 以上、CSS で 48px まで）。
   */
  const fitSize = () =>
    Math.max(1, Math.min(Math.round(MAX_DOT * ratio()), Math.floor((canvas.width - 16 * ratio()) / W)));

  /**
   * 表示の高さに合わせた、1 ドットの大きさ。絵のエディターでは CSS で 20px まで、ただし幅が全部入る大きさより
   * 小さくしない。スプライトでは幅と高さの両方が入る大きさ。
   * @returns {number} 画面の画素（1 以上）。
   */
  const tallSize = () => {
    if (SPR) {
      const widest = Math.floor((canvas.width - 24 * ratio()) / W);
      const tallest = Math.floor((canvas.height - 24 * ratio()) / H);
      return Math.max(1, Math.min(Math.round(MAX_DOT * ratio()), widest, tallest));
    }
    const tallest = Math.floor((canvas.height - 16 * ratio()) / H);
    return Math.max(fitSize(), Math.min(Math.round(20 * ratio()), tallest));
  };

  /**
   * saved.zoom に合わせた、1 ドットの大きさ。
   * @returns {number} 画面の画素（1 以上）。
   */
  const askedSize = () => {
    if (saved.zoom > 0) return Math.max(1, Math.round(saved.zoom * ratio()));
    return saved.zoom < 0 ? fitSize() : tallSize();
  };

  /** 絵が表示から離れすぎないように、位置を直す。全部入るなら中央に置く。 */
  function clampView() {
    /**
     * 縦か横の位置を直す。
     * @param {number} position 今の位置。
     * @param {number} view 表示の大きさ。
     * @param {number} full 絵の大きさ。
     * @returns {number} 直した位置。
     */
    const keep = (position, view, full) => {
      const margin = Math.round(8 * ratio());
      if (full + margin * 2 <= view) return Math.round((view - full) / 2);
      return Math.min(margin, Math.max(view - full - margin, position));
    };
    ox = keep(ox, canvas.width, W * size);
    oy = keep(oy, canvas.height, H * size);
  }

  /** 表示の大きさに合わせて canvas の画素数とドットの大きさを決め、描き直す。 */
  function resize() {
    const bounds = $("view").getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(bounds.width * ratio()));
    canvas.height = Math.max(1, Math.round(bounds.height * ratio()));
    size = askedSize();
    clampView();
    draw();
  }

  /**
   * 1 ドットの大きさを変える。canvas の (cx, cy) の下のドットは動かさない。
   * @param {number} next 新しい大きさ（画面の画素。範囲の外なら直す）。
   * @param {number} [cx] 動かさない所の x（canvas の画素）。
   * @param {number} [cy] 動かさない所の y（canvas の画素）。
   */
  function zoomTo(next, cx = canvas.width / 2, cy = canvas.height / 2) {
    next = Math.max(1, Math.min(Math.round(MAX_DOT * ratio()), Math.round(next)));
    const dotX = (cx - ox) / size;
    const dotY = (cy - oy) / size;
    size = next;
    ox = Math.round(cx - dotX * size);
    oy = Math.round(cy - dotY * size);
    saved.zoom = size / ratio();
    clampView();
    keep();
  }

  /**
   * 拡大と縮小の、次の段の大きさ。
   * @param {number} direction 正なら 1 段大きく、ほかは 1 段小さく。
   * @returns {number} 画面の画素。次の段がなければ今の大きさ。
   */
  function step(direction) {
    const steps = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48].map(candidate =>
      Math.round(candidate * ratio()),
    );
    const next = direction > 0 ? steps.find(dot => dot > size) : [...steps].reverse().find(dot => dot < size);
    return next ?? size;
  }

  /** 次の描画を頼んであるか。 */
  let asked = false;

  /** 次の描画の機会に描き直す（それまでに何度呼んでも 1 回だけ）。 */
  function draw() {
    if (asked) return;
    asked = true;
    requestAnimationFrame(() => {
      asked = false;
      paint();
    });
  }

  /**
   * 動かせるものの範囲：持ち上げたドット、置く前の文字や画像、選んでいる範囲の順に探す。
   * @returns {Rect | undefined} 範囲（ドット）。なければ undefined。
   */
  const rectOfLift = () => {
    if (lift) return { x: lift.x, y: lift.y, w: lift.piece.w, h: lift.piece.h };
    if (placing) return { x: placing.x, y: placing.y, w: placing.piece.w, h: placing.piece.h };
    return selection;
  };

  /**
   * 画面に出す絵。描きかけの絵や、置く前の文字・画像も重ねる。
   * @returns {Uint8Array | undefined} 絵。開けないファイルなら undefined。
   */
  function shown() {
    if (drawing) return drawing;
    if (dots && placing) {
      const combined = Uint8Array.from(dots);
      stamp(combined, placing.piece, placing.x, placing.y, true);
      return combined;
    }
    return dots;
  }

  /**
   * ドットのすき間の幅。小さすぎるときは付けない。
   * @param {number} dotSize 1 ドットの大きさ（画面の画素）。
   * @returns {number} 画面の画素。すき間を見せないときは 0。
   */
  const gapOf = dotSize => (saved.gaps && dotSize >= 3 ? Math.max(1, Math.round(dotSize * 0.16)) : 0);

  /**
   * 表示に入っている列の範囲。
   * @returns {[number, number]} [最初の列, 最後の次の列]。
   */
  const visibleColumns = () => [
    Math.max(0, Math.floor(-ox / size)),
    Math.min(W, Math.ceil((canvas.width - ox) / size)),
  ];

  /** 今の状態を描く。ドット、線、選んでいる範囲、筆の枠、全体の絵の順に重ねる。 */
  function paint() {
    const picture = shown();
    $("app").classList.toggle("none", !picture);
    if (!picture) return;
    const pixelRatio = ratio();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = GLASS;
    g.fillRect(ox, oy, W * size, H * size);
    paintDots(picture);
    paintLines(pixelRatio);

    // 選んでいる範囲と、筆の大きさの枠。
    const box = rectOfLift();
    if (box) dashes(box, pixelRatio);
    if (hover && !drag && !placing && !spaceHeld && ["pen", "eraser"].includes(saved.tool)) {
      const [left, top] = brushAt(hover[0], hover[1]);
      g.lineWidth = Math.max(1, Math.round(pixelRatio));
      g.strokeStyle = "rgba(192,48,32,0.9)";
      g.strokeRect(ox + left * size + 0.5, oy + top * size + 0.5, saved.brush * size - 1, saved.brush * size - 1);
    }
    paintMini(picture);

    // 絵の位置とドットの大きさを、ページの外からも読めるように残す。
    Object.assign(canvas.dataset, { s: String(size), ox: String(ox), oy: String(oy) });
    $("zoomText").textContent = `${Math.round((size / pixelRatio) * 10) / 10}x`;
  }

  /**
   * 表示に入っているドットを描く。
   * @param {Uint8Array} picture 描く絵。
   */
  function paintDots(picture) {
    const gap = gapOf(size);
    const [firstX, lastX] = visibleColumns();
    const firstY = Math.max(0, Math.floor(-oy / size));
    const lastY = Math.min(H, Math.ceil((canvas.height - oy) / size));
    for (let y = firstY; y < lastY; y++) {
      for (let x = firstX; x < lastX; x++) {
        const dot = picture[y * W + x];
        if (SPR && !dot) {
          paintClear(x, y);
          continue;
        }
        if (!dot && !gap) continue;
        g.fillStyle = colorOf(dot);
        g.fillRect(ox + x * size, oy + y * size, size - gap, size - gap);
      }
    }
  }

  /**
   * ドットの色。
   * @param {number} dot ドットの値。
   * @returns {string} CSS の色。
   */
  function colorOf(dot) {
    if (dot === 2) return WHITE;
    return dot ? INK : OFF;
  }

  /**
   * 透明のドットを市松模様で描き、その上に前のコマを透かす（スプライト）。
   * @param {number} x 列。
   * @param {number} y 行。
   */
  function paintClear(x, y) {
    const half = Math.max(1, size >> 1);
    g.fillStyle = CHECKER;
    g.fillRect(ox + x * size, oy + y * size, half, half);
    g.fillRect(ox + x * size + half, oy + y * size + half, size - half, size - half);
    if (!saved.onion || frames.length <= 1) return;
    const previous = frames[(current + frames.length - 1) % frames.length];
    if (previous[y * W + x] !== 1) return;
    g.fillStyle = ONION;
    g.fillRect(ox + x * size, oy + y * size, size, size);
  }

  /**
   * 線を描く：1 ドットごと、8 ドットごと、コントローラーの境目。
   * @param {number} pixelRatio CSS の 1px が画面の何画素か。
   */
  function paintLines(pixelRatio) {
    /**
     * 絵の上から下まで、縦の線を引く。
     * @param {number} x 線の位置（ドットの左端）。
     * @param {number} width 線の太さ（画面の画素）。
     */
    const vline = (x, width) => g.fillRect(ox + x * size - (width >> 1), oy, width, H * size);

    /**
     * 絵の左から右まで、横の線を引く。
     * @param {number} y 線の位置（ドットの上端）。
     * @param {number} width 線の太さ（画面の画素）。
     */
    const hline = (y, width) => g.fillRect(ox, oy + y * size - (width >> 1), W * size, width);

    if (saved.grid && size >= 5 * pixelRatio) {
      const [firstX, lastX] = visibleColumns();
      g.fillStyle = "rgba(60,80,40,0.22)";
      for (let x = Math.max(1, firstX); x < Math.min(W, lastX + 1); x++) vline(x, 1);
      for (let y = 1; y < H; y++) hline(y, 1);
    }
    if (saved.guide && size >= 2) {
      g.fillStyle = "rgba(170,40,20,0.5)";
      const wide = size >= 12 * pixelRatio ? 2 : 1;
      for (let x = 8; x < W; x += 8) vline(x, wide);
      for (let y = 8; y < H; y += 8) hline(y, wide);
    }
    if (saved.areas) {
      g.fillStyle = "rgba(20,70,190,0.8)";
      for (const x of [64, 120, 176]) vline(x, Math.max(2, Math.round(2 * pixelRatio)));
    }
  }

  /**
   * 範囲のまわりに、白と赤の破線を描く（どの地の上でも見えるように、2 色を交互に並べる）。
   * @param {Rect} box 範囲（ドット）。
   * @param {number} pixelRatio CSS の 1px が画面の何画素か。
   */
  function dashes(box, pixelRatio) {
    const thickness = Math.max(1, Math.round(pixelRatio));
    g.lineWidth = thickness;
    for (const [color, offset] of /** @type {[string, number][]} */ ([
      ["#fff", 0],
      [RED, 4 * thickness],
    ])) {
      g.strokeStyle = color;
      g.setLineDash([4 * thickness, 4 * thickness]);
      g.lineDashOffset = offset;
      g.strokeRect(
        ox + box.x * size + thickness / 2,
        oy + box.y * size + thickness / 2,
        box.w * size - thickness,
        box.h * size - thickness,
      );
    }
    g.setLineDash([]);
  }

  /**
   * スプライトの 1 コマを canvas に描く。canvas の大きさもコマに合わせる。
   * @param {HTMLCanvasElement} target 描く canvas。
   * @param {Uint8Array} picture コマ。
   * @param {number} dotSize 1 ドットの大きさ（画面の画素）。
   */
  function paintFrame(target, picture, dotSize) {
    target.width = W * dotSize;
    target.height = H * dotSize;
    const targetG = /** @type {CanvasRenderingContext2D} */ (target.getContext("2d"));
    targetG.fillStyle = GLASS;
    targetG.fillRect(0, 0, target.width, target.height);
    for (let i = 0; i < picture.length; i++) {
      if (picture[i]) {
        targetG.fillStyle = picture[i] === 2 ? WHITE : INK;
        targetG.fillRect((i % W) * dotSize, Math.floor(i / W) * dotSize, dotSize, dotSize);
      }
    }
    target.style.width = `${(W * dotSize) / ratio()}px`;
    target.style.height = `${(H * dotSize) / ratio()}px`;
  }

  /**
   * 動きの見本の、1 ドットの大きさ。高さが CSS で 96px に収まるようにする（4px まで）。
   * @returns {number} 画面の画素（1 以上）。
   */
  const playSize = () => Math.max(1, Math.round(Math.min(4, 96 / H) * ratio()));
  /** コマ送りで出しているコマの番号。 */
  let playing = 0;

  /**
   * コマの一覧（押すとそのコマを編集する）と、動きの見本を描く。
   * @param {Uint8Array} picture 編集しているコマの今の絵（描きかけを含む）。
   */
  function paintStrip(picture) {
    const strip = $("strip");
    const dotSize = Math.max(1, Math.round(Math.min(3, 48 / H) * ratio()));

    // ボタンの数をコマの数に合わせる。
    while (strip.children.length > frames.length) strip.lastChild?.remove();
    while (strip.children.length < frames.length) {
      const button = document.createElement("button");
      const n = strip.children.length;
      button.append(document.createElement("canvas"), document.createElement("span"));
      button.title = L(`コマ ${n}`, `Frame ${n}`);
      button.addEventListener("click", () => pick(n));
      strip.append(button);
    }
    frames.forEach((frame, n) => {
      const button = /** @type {HTMLElement} */ (strip.children[n]);
      button.classList.toggle("chosen", n === current);
      paintFrame(/** @type {HTMLCanvasElement} */ (button.children[0]), n === current ? picture : frame, dotSize);
      button.children[1].textContent = String(n);
    });
    paintFrame(mini, saved.play ? frames[playing % frames.length] : picture, playSize());
  }

  /**
   * 編集するコマを変える。範囲の外なら何もしない。
   * @param {number} index コマの番号。
   */
  function pick(index) {
    if (index < 0 || index >= frames.length) return;
    current = index;
    saved.current = index;
    dots = frames[index];
    selection = undefined;
    lift = undefined;
    buttons();
    keep();
  }

  /** コマ送りを 1 コマ進め、次を頼む（スプライトのエディターで、開いているあいだ続く）。 */
  function tick() {
    if (SPR && saved.play && frames.length > 1) {
      playing = (playing + 1) % frames.length;
      if (!drag) paintFrame(mini, frames[playing], playSize());
    }
    setTimeout(tick, 1000 / Math.max(1, Math.min(30, saved.fps || 6)));
  }

  /**
   * 全体の絵の、1 ドットの大きさ。
   * @returns {number} 画面の画素（CSS で 1〜3px）。
   */
  function miniScale() {
    // 28 は、まわりの余白の分。
    const widest = mini.parentElement ? (mini.parentElement.clientWidth - 28) / W : 2;
    return Math.max(1, Math.min(3, Math.floor(widest))) * Math.max(1, Math.round(ratio()));
  }

  /**
   * 液晶に出るとおりの全体の絵と、今見えている範囲の枠を描く。スプライトなら、コマの一覧と動きの見本を描く。
   * @param {Uint8Array} picture 描く絵。
   */
  function paintMini(picture) {
    if (SPR) {
      paintStrip(picture);
      return;
    }
    const dotSize = miniScale();
    const lineWidth = Math.max(1, Math.round(ratio()));
    mini.width = W * dotSize;
    mini.height = H * dotSize;
    mini.style.width = `${(W * dotSize) / ratio()}px`;
    mini.style.height = `${(H * dotSize) / ratio()}px`;
    mg.fillStyle = GLASS;
    mg.fillRect(0, 0, mini.width, mini.height);
    mg.fillStyle = INK;
    for (let i = 0; i < picture.length; i++) {
      if (picture[i]) mg.fillRect((i % W) * dotSize, Math.floor(i / W) * dotSize, dotSize, dotSize);
    }

    // 絵の一部しか見えていないときは、見えている範囲を枠で示す。
    const viewX = -ox / size;
    const viewY = -oy / size;
    const viewWidth = canvas.width / size;
    const viewHeight = canvas.height / size;
    if (viewX > 0.5 || viewY > 0.5 || viewX + viewWidth < W - 0.5 || viewY + viewHeight < H - 0.5) {
      mg.strokeStyle = RED;
      mg.lineWidth = lineWidth;
      const frameLeft = Math.max(0, viewX) * dotSize;
      const frameTop = Math.max(0, viewY) * dotSize;
      mg.strokeRect(
        frameLeft + lineWidth / 2,
        frameTop + lineWidth / 2,
        Math.min(W, viewX + viewWidth) * dotSize - frameLeft - lineWidth,
        Math.min(H, viewY + viewHeight) * dotSize - frameTop - lineWidth,
      );
    }
  }

  /** 表示の位置と設定を覚え、描き直す。 */
  function keep() {
    saved.ox = ox;
    saved.oy = oy;
    vscode.setState(saved);
    draw();
  }

  new ResizeObserver(resize).observe($("view"));

  /**
   * 全体の絵で押した所を、表示の中央にする（左ボタンを押しているときだけ）。
   * @param {PointerEvent} event マウスの操作。
   */
  const toMini = event => {
    if (!(event.buttons & 1) || SPR) return;
    const bounds = mini.getBoundingClientRect();
    ox = Math.round(canvas.width / 2 - ((event.clientX - bounds.left) / bounds.width) * W * size);
    oy = Math.round(canvas.height / 2 - ((event.clientY - bounds.top) / bounds.height) * H * size);
    clampView();
    keep();
  };

  mini.addEventListener("pointerdown", e => {
    mini.setPointerCapture(e.pointerId);
    toMini(e);
  });

  mini.addEventListener("pointermove", toMini);

  // ---- 絵に描く ----

  /**
   * バイト列を base64 にする（拡張へ送る形）。
   * @param {Uint8Array} data バイト列。
   * @returns {string} base64 の文字列。
   */
  const base64 = data => {
    let binary = "";
    for (const byte of data) binary += String.fromCharCode(byte);
    return btoa(binary);
  };

  /**
   * base64 をバイト列に戻す。
   * @param {string} text base64 の文字列。
   * @returns {Uint8Array} バイト列。
   */
  const bytes = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));

  /**
   * 絵を新しいものに替え、1 回の編集（元に戻すの 1 回分）として拡張に送る。同じ絵なら送らない。
   * @param {Uint8Array} next 新しい絵。
   * @param {string} label 「元に戻す」に出す、操作の名前。
   * @param {boolean} [keepLift] 持ち上げたドットを、持ち上げたままにするか。
   */
  function commit(next, label, keepLift = false) {
    if (!keepLift) lift = undefined;
    if (dots && !next.every((dot, i) => dot === /** @type {Uint8Array} */ (dots)[i])) {
      dots = next;
      if (SPR) {
        frames[current] = next;
        sendSprite(label);
      } else {
        vscode.postMessage({ type: "edit", data: base64(next), label });
      }
    }
    draw();
  }

  /**
   * スプライトの全部のコマを、1 回の編集として拡張に送る。
   * @param {string} label 操作の名前。
   */
  function sendSprite(label) {
    vscode.postMessage({
      type: "editSprite",
      label,
      sprite: { width: W, height: H, mask, frames: frames.map(base64) },
    });
  }

  /**
   * コマの並びを替え、1 回の編集として拡張に送る。
   * @param {Uint8Array[]} next 新しいコマの並び（1 つ以上）。
   * @param {number} index 編集するコマの番号（範囲の外なら直す）。
   * @param {string} label 操作の名前。
   */
  function setFrames(next, index, label) {
    frames = next;
    lift = undefined;
    selection = undefined;
    pick(Math.max(0, Math.min(next.length - 1, index)));
    sendSprite(label);
  }

  /**
   * 点灯と消灯を入れ替えた値。スプライトの透明は点灯にする。
   * @param {number} dot 今の値。
   * @returns {number} 入れ替えた値。
   */
  const inverse = dot => {
    if (SPR) return dot === 1 ? 2 : 1;
    return dot ? 0 : 1;
  };

  /**
   * ドットが絵の中か。
   * @param {number} x 列。
   * @param {number} y 行。
   * @returns {boolean} 絵の中なら true。
   */
  const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H;

  /**
   * ドットを 1 つ描く。反転で描くときは、描き始める前の値を反転する（同じ所を何度なぞっても 1 回だけ）。
   * @param {Uint8Array} target 描く絵。
   * @param {number} x 列（絵の外なら何もしない）。
   * @param {number} y 行。
   */
  function put(target, x, y) {
    if (!drag || !inside(x, y)) return;
    const i = y * W + x;
    target[i] = drag.on === "invert" ? inverse(drag.base[i]) : drag.on;
  }

  /**
   * 筆の左上のドット。
   * @param {number} x 筆を置く列。
   * @param {number} y 筆を置く行。
   * @returns {number[]} 左上の [列, 行]。
   */
  const brushAt = (x, y) => [x - ((saved.brush - 1) >> 1), y - ((saved.brush - 1) >> 1)];

  /**
   * 筆の大きさの四角を描く。
   * @param {Uint8Array} target 描く絵。
   * @param {number} x 筆を置く列。
   * @param {number} y 筆を置く行。
   */
  function dab(target, x, y) {
    const [left, top] = brushAt(x, y);
    for (let row = 0; row < saved.brush; row++) {
      for (let column = 0; column < saved.brush; column++) put(target, left + column, top + row);
    }
  }

  /**
   * 筆で直線を描く（ブレゼンハムの方法）。両端を含む。
   * @param {Uint8Array} target 描く絵。
   * @param {number} x0 始まりの列。
   * @param {number} y0 始まりの行。
   * @param {number} x1 終わりの列。
   * @param {number} y1 終わりの行。
   */
  function line(target, x0, y0, x1, y1) {
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const stepX = x0 < x1 ? 1 : -1;
    const stepY = y0 < y1 ? 1 : -1;
    let error = dx + dy;
    for (;;) {
      dab(target, x0, y0);
      if (x0 === x1 && y0 === y1) return;
      const doubled = 2 * error;
      if (doubled >= dy) {
        error += dy;
        x0 += stepX;
      }
      if (doubled <= dx) {
        error += dx;
        y0 += stepY;
      }
    }
  }

  /**
   * 2 つのドットを角とする範囲（どちらのドットも含む）。
   * @param {number} x0 1 つ目の列。
   * @param {number} y0 1 つ目の行。
   * @param {number} x1 2 つ目の列。
   * @param {number} y1 2 つ目の行。
   * @returns {Rect} 範囲。
   */
  const rectOf = (x0, y0, x1, y1) => ({
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    w: Math.abs(x1 - x0) + 1,
    h: Math.abs(y1 - y0) + 1,
  });

  /**
   * 範囲のうち、絵の中にある部分。
   * @param {Rect} rect 範囲。
   * @returns {Rect} 絵の中の部分（なければ幅か高さが 0）。
   */
  function clip(rect) {
    const x = Math.max(0, rect.x);
    const y = Math.max(0, rect.y);
    return { x, y, w: Math.max(0, Math.min(W, rect.x + rect.w) - x), h: Math.max(0, Math.min(H, rect.y + rect.h) - y) };
  }

  /**
   * 四角を描く。
   * @param {Uint8Array} target 描く絵。
   * @param {Rect} rect 四角の範囲。
   * @param {boolean} filled 中を塗るか（塗らなければ、筆の太さで枠を描く）。
   */
  function box(target, rect, filled) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        if (filled || x === rect.x || y === rect.y || x === rect.x + rect.w - 1 || y === rect.y + rect.h - 1) {
          if (filled) {
            put(target, x, y);
          } else {
            dab(target, x, y);
          }
        }
      }
    }
  }

  /**
   * 範囲に収まる円か楕円を描く。
   * @param {Uint8Array} target 描く絵。
   * @param {Rect} rect 楕円の範囲。
   * @param {boolean} filled 中を塗るか（塗らなければ、筆の太さで縁を描く）。
   */
  function ellipse(target, rect, filled) {
    const radiusX = rect.w / 2;
    const radiusY = rect.h / 2;

    /**
     * ドットの中心が楕円の中にあるか。小さな円の形が崩れないように、少し外まで含める。
     * @param {number} x 範囲の左からの列。
     * @param {number} y 範囲の上からの行。
     * @returns {boolean} 楕円の中なら true。
     */
    const isIn = (x, y) => {
      if (x < 0 || y < 0 || x >= rect.w || y >= rect.h) return false;
      const dx = (x + 0.5 - radiusX) / radiusX;
      const dy = (y + 0.5 - radiusY) / radiusY;
      return dx * dx + dy * dy <= 1 + 0.15 / Math.min(radiusX, radiusY);
    };
    for (let y = 0; y < rect.h; y++) {
      for (let x = 0; x < rect.w; x++) {
        if (!isIn(x, y)) continue;
        if (filled) {
          put(target, rect.x + x, rect.y + y);
        } else if (!isIn(x - 1, y) || !isIn(x + 1, y) || !isIn(x, y - 1) || !isIn(x, y + 1)) {
          dab(target, rect.x + x, rect.y + y);
        }
      }
    }
  }

  /**
   * 上下左右につながった、同じ値の範囲を塗る。
   * @param {Uint8Array} target 描く絵。
   * @param {number} x 始める列（絵の中）。
   * @param {number} y 始める行（絵の中）。
   * @param {number} value 塗る値。
   */
  function flood(target, x, y, value) {
    const was = target[y * W + x];
    const todo = [[x, y]];
    if (was === value) return;
    while (todo.length > 0) {
      const [column, row] = /** @type {number[]} */ (todo.pop());
      if (!inside(column, row) || target[row * W + column] !== was) continue;
      target[row * W + column] = value;
      todo.push([column + 1, row], [column - 1, row], [column, row + 1], [column, row - 1]);
    }
  }

  /**
   * 絵の一部を切り出す（元の絵は変えない）。
   * @param {Uint8Array} source 元の絵。
   * @param {Rect} rect 切り出す範囲。絵の外の部分は 0 になる。
   * @returns {Piece} 切り出したドット。
   */
  function cut(source, rect) {
    const out = new Uint8Array(rect.w * rect.h);
    for (let y = 0; y < rect.h; y++) {
      for (let x = 0; x < rect.w; x++) {
        if (inside(rect.x + x, rect.y + y)) out[y * rect.w + x] = source[(rect.y + y) * W + rect.x + x];
      }
    }
    return { w: rect.w, h: rect.h, dots: out };
  }

  /**
   * 切り出したドットを、絵に重ねる。絵の外に出る部分は捨てる。
   * @param {Uint8Array} target 重ねる先の絵。
   * @param {Piece} piece 重ねるドット。
   * @param {number} x 左端の列。
   * @param {number} y 上端の行。
   * @param {any} [transparent] 値が 0 のドットは重ねない（下の絵を残す）か。
   */
  function stamp(target, piece, x, y, transparent = saved.clear) {
    for (let row = 0; row < piece.h; row++) {
      for (let column = 0; column < piece.w; column++) {
        const dot = piece.dots[row * piece.w + column];
        if (inside(x + column, y + row) && (dot || !transparent)) target[(y + row) * W + x + column] = dot;
      }
    }
  }

  /**
   * 絵の一部を 0 にする。
   * @param {Uint8Array} target 消す絵。
   * @param {Rect} rect 消す範囲（絵の外は飛ばす）。
   */
  function wipe(target, rect) {
    for (let y = rect.y; y < rect.y + rect.h; y++) {
      for (let x = rect.x; x < rect.x + rect.w; x++) {
        if (inside(x, y)) target[y * W + x] = 0;
      }
    }
  }

  /**
   * 絵の全体の範囲。
   * @returns {Rect} 範囲。
   */
  const all = () => ({ x: 0, y: 0, w: W, h: H });

  // ---- 選んだ範囲 ----

  /**
   * 選んだドットを絵から持ち上げ、動かしたり変えたりできるようにする。すでに持ち上げてあれば、そのままにする。
   * @param {boolean} [leave] 元の所にも残すか（コピーして動かすとき）。
   * @returns {boolean} 持ち上げたものがあれば true。選んでいなければ false。
   */
  function raise(leave = false) {
    if (!dots || !selection) return false;
    if (lift) {
      // 今の位置に 1 つ残す。
      if (leave) lift.base = Uint8Array.from(dots);
      return true;
    }
    const base = Uint8Array.from(dots);
    const piece = cut(dots, selection);
    if (!leave) wipe(base, selection);
    lift = { base, piece, x: selection.x, y: selection.y };
    return true;
  }

  /**
   * 持ち上げたドットを今の位置に重ねた絵を、1 回の編集にする。持ち上げたままなので、続けて動かせる。
   * @param {string} label 操作の名前。
   */
  function settle(label) {
    if (!lift) return;
    const next = Uint8Array.from(lift.base);
    stamp(next, lift.piece, lift.x, lift.y);
    selection = { x: lift.x, y: lift.y, w: lift.piece.w, h: lift.piece.h };
    commit(next, label, true);
  }

  /** 選択をやめる（持ち上げたドットは、今の位置で絵の一部になっている）。 */
  function deselect() {
    selection = undefined;
    lift = undefined;
    draw();
  }

  /**
   * 選んだドットを変える。選んでいなければ絵の全体を変える。
   * @param {string} label 操作の名前。
   * @param {(p: Piece) => Piece} convert 変え方。大きさが変わってもよい（全体に使うときは、同じ大きさのときだけ働く）。
   */
  function change(label, convert) {
    if (!dots) return;
    if (raise() && lift) {
      const changed = convert(lift.piece);
      // 回して幅と高さが入れ替わっても、中心を動かさない。
      lift.x += Math.trunc((lift.piece.w - changed.w) / 2);
      lift.y += Math.trunc((lift.piece.h - changed.h) / 2);
      lift.piece = changed;
      settle(label);
    } else {
      const whole = convert(cut(dots, all()));
      if (whole.w === W && whole.h === H) commit(whole.dots, label);
    }
  }

  /**
   * ドットを並べ替えた、新しい絵を作る。
   * @param {Piece} piece 元のドット。
   * @param {number} width 新しい幅。
   * @param {number} height 新しい高さ。
   * @param {(x: number, y: number) => number} sourceIndex 新しい列と行から、元のドットの番号を返す関数。
   * @returns {Piece} 新しいドット。
   */
  const map = (piece, width, height, sourceIndex) => {
    const mapped = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) mapped[y * width + x] = piece.dots[sourceIndex(x, y)];
    }
    return { w: width, h: height, dots: mapped };
  };

  /**
   * ドットを貼り付け、持ち上げた（動かせる）ままにする。
   * @param {Piece} piece 貼り付けるドット。
   * @param {string} label 操作の名前。
   * @param {{x: number, y: number} | undefined} position 左上の位置。undefined なら、選んでいる範囲の左上か、見えている範囲の左上。
   */
  function paste(piece, label, position) {
    if (!dots) return;
    const where = position ?? (selection ? { x: selection.x, y: selection.y } : inView(piece));
    lift = {
      base: Uint8Array.from(dots),
      piece: { w: piece.w, h: piece.h, dots: Uint8Array.from(piece.dots) },
      x: where.x,
      y: where.y,
    };
    choose("select", true);
    settle(label);
  }

  /**
   * 位置を決めていないものの置き場所：見えている範囲の左上（絵からはみ出さない所）。
   * @param {Piece} piece 置くドット。
   * @returns {{x: number, y: number}} 左上の列と行。
   */
  function inView(piece) {
    return {
      x: Math.max(0, Math.min(W - piece.w, Math.ceil(-ox / size))),
      y: Math.max(0, Math.min(H - piece.h, Math.ceil(-oy / size))),
    };
  }

  /**
   * 選んだドットを動かす。選んでいなければ絵の全体を回す（端から出たドットは反対の端から入る）。
   * @param {number} dx 右へ動かすドット数。
   * @param {number} dy 下へ動かすドット数。
   */
  function nudge(dx, dy) {
    if (!dots) return;
    if (raise() && lift) {
      lift.x += dx;
      lift.y += dy;
      settle(L("移動", "Move"));
      return;
    }
    const whole = cut(dots, all());
    commit(map(whole, W, H, (x, y) => ((y - dy + H) % H) * W + ((x - dx + W) % W)).dots, L("ずらす", "Shift"));
  }

  /**
   * 本体の表示の形のバイト列にする。1 バイトが縦 8 ドットで、ビット 0 が上。点灯（1）のドットだけを 1 にする。
   * @param {Piece} piece ドット。
   * @returns {number[][]} 8 行ごとの、左から右へのバイトの並び。
   */
  function columns(piece) {
    /** @type {number[][]} */
    const rows = [];
    for (let top = 0; top < piece.h; top += 8) {
      const row = [];
      for (let x = 0; x < piece.w; x++) {
        let byte = 0;
        for (let i = 0; i < 8 && top + i < piece.h; i++) {
          if (piece.dots[(top + i) * piece.w + x] === 1) byte |= 1 << i;
        }
        row.push(byte);
      }
      rows.push(row);
    }
    return rows;
  }

  /**
   * 2 桁の 16 進数（大文字）にする。
   * @param {number} value 0〜255。
   * @returns {string} 2 桁の文字列。
   */
  const hex2 = value => value.toString(16).toUpperCase().padStart(2, "0");

  /**
   * コピーなどに使うドット：持ち上げたもの、選んだ範囲、絵の全体の順に選ぶ。
   * @returns {Piece} ドット。
   */
  const picked = () => (lift ? lift.piece : cut(/** @type {Uint8Array} */ (dots), selection ? clip(selection) : all()));

  /**
   * アセンブリの DB の行にする（16 バイトずつ、8 ドットの段の順）。
   * @param {Piece} piece ドット。
   * @returns {string} ソースの文字列（改行で終わる）。
   */
  function asDb(piece) {
    const lines = [`; ${piece.w} x ${piece.h}`];
    for (const row of columns(piece)) {
      for (let i = 0; i < row.length; i += 16) {
        const values = row.slice(i, i + 16).map(byte => "$" + hex2(byte));
        lines.push("        DB    " + values.join(","));
      }
    }
    return lines.join("\n") + "\n";
  }

  /**
   * BASIC の GPRINT の行にする。
   * @param {Piece} piece ドット。
   * @returns {string} ソースの文字列（改行で終わる）。
   */
  function asGprint(piece) {
    const rows = columns(piece);
    // 表示する位置。絵のエディターでは絵の中の位置、スプライトでは X、Y で決めさせる。
    const at = lift || selection ? /** @type {Rect} */ (rectOfLift()) : { x: 0, y: 0 };
    return (
      rows
        .map((row, rowIndex) => {
          const parts = [];
          // BASIC の 1 行に入るのはこれだけ。; で終えると、次の GPRINT が続きから描く。
          for (let i = 0; i < row.length; i += 100) {
            const digits = row
              .slice(i, i + 100)
              .map(hex2)
              .join("");
            parts.push(`GPRINT "${digits}"${i + 100 < row.length ? ";" : ""}`);
          }
          // GCURSOR には、縦 8 ドットのいちばん下のドットを指定する。
          if (rows.length > 1 || parts.length > 1) {
            const bottom = rowIndex * 8 + 7;
            const place = SPR ? `X,Y+${bottom}` : `${at.x},${at.y + bottom}`;
            parts[0] = `GCURSOR (${place}):` + parts[0];
          }
          return parts.join("\n");
        })
        .join("\n") + "\n"
    );
  }

  /**
   * 編集しているコマを、前か後ろへ動かす。端なら何もしない。
   * @param {number} offset -1 で前へ、1 で後ろへ。
   */
  function moveFrame(offset) {
    const destination = current + offset;
    if (destination < 0 || destination >= frames.length) return;
    const next = [...frames];
    [next[current], next[destination]] = [next[destination], next[current]];
    setFrames(next, destination, L("コマの移動", "Move a frame"));
  }

  /**
   * スプライトの大きさを変える。左上をそろえ、入りきらない部分は捨てる。
   * @param {number} width 新しい幅（1〜64 に直す。数でなければ今の幅）。
   * @param {number} height 新しい高さ（8 の倍数）。
   */
  function resizeSprite(width, height) {
    width = Math.max(1, Math.min(64, Math.round(width) || W));
    if (width === W && height === H) {
      sizeInputs();
      return;
    }

    /**
     * 1 コマを新しい大きさにする。
     * @param {Uint8Array} frame 元のコマ。
     * @returns {Uint8Array} 新しいコマ。
     */
    const fits = frame => {
      const resized = new Uint8Array(width * height);
      for (let y = 0; y < Math.min(height, H); y++) {
        for (let x = 0; x < Math.min(width, W); x++) resized[y * width + x] = frame[y * W + x];
      }
      return resized;
    };
    const next = frames.map(fits);
    W = width;
    H = height;
    setFrames(next, current, L("大きさ", "Size"));
    sizeInputs();
    resize();
  }

  /** 大きさとマスクの欄を、今のスプライトに合わせる。 */
  function sizeInputs() {
    input("sizeW").value = String(W);
    input("sizeH").value = String(H);
    input("mask").checked = mask;
  }

  /**
   * 「反転」で入れ替えた値。マスク付きのスプライトの透明は、透明のまま。
   * @param {number} dot 今の値。
   * @returns {number} 入れ替えた値。
   */
  function inverted(dot) {
    if (!SPR || !mask) return dot === 1 ? 0 : 1;
    if (dot === 1) return 2;
    return dot === 2 ? 1 : 0;
  }

  /**
   * ドットのまわり（斜めも含む 8 つ）に、点灯したドットがあるか。
   * @param {Piece} piece ドット。
   * @param {number} x 列。
   * @param {number} y 行。
   * @returns {boolean} あれば true。
   */
  function touchesLit(piece, x, y) {
    for (let row = y - 1; row <= y + 1; row++) {
      for (let column = x - 1; column <= x + 1; column++) {
        const isInside = column >= 0 && column < piece.w && row >= 0 && row < piece.h;
        if (isInside && piece.dots[row * piece.w + column] === 1) return true;
      }
    }
    return false;
  }

  /**
   * ボタン（data-act）の名前と、その操作。
   * @type {Record<string, () => void>}
   */
  const actions = {
    /** 元に戻す（VS Code の編集の履歴を使う）。 */
    undo() {
      vscode.postMessage({ type: "undo" });
    },
    /** やり直す（VS Code の編集の履歴を使う）。 */
    redo() {
      vscode.postMessage({ type: "redo" });
    },
    /** 選んだドット（なければ絵の全体）をコピーし、ほかのエディターにも配る。 */
    copy() {
      if (!dots) return;
      const piece = picked();
      clipboard = piece;
      vscode.postMessage({ type: "clip", w: piece.w, h: piece.h, data: base64(piece.dots) });
      tellAction(L(`${piece.w}×${piece.h} をコピーしました`, `Copied ${piece.w} x ${piece.h}`));
      buttons();
    },
    /** コピーしたドットを貼り付ける。 */
    paste() {
      if (clipboard) paste(clipboard, L("貼り付け", "Paste"), undefined);
    },
    /** 選んだドット（なければ絵の全体）を消す。 */
    clear() {
      if (!dots) return;
      if (lift) {
        const base = lift.base;
        selection = rectOfLift();
        lift = undefined;
        commit(base, L("消す", "Clear"));
        return;
      }
      const next = Uint8Array.from(dots);
      wipe(next, selection ?? all());
      commit(next, L("消す", "Clear"));
    },
    /** 点灯と消灯を入れ替える。マスク付きのスプライトの透明は、透明のまま。 */
    invert() {
      change(L("反転", "Invert"), piece => ({ ...piece, dots: piece.dots.map(inverted) }));
    },
    /** 点灯したドットのまわりの透明を、消灯にする（スプライト）。 */
    outline() {
      change(L("縁取り", "Outline"), piece => ({
        ...piece,
        dots: piece.dots.map((dot, i) => {
          if (dot) return dot;
          return touchesLit(piece, i % piece.w, Math.floor(i / piece.w)) ? 2 : 0;
        }),
      }));
    },
    /** 透明のドットを、全部消灯にする（スプライト）。 */
    opaque() {
      change(L("透明を消灯に", "Clear to off"), piece => ({ ...piece, dots: piece.dots.map(dot => dot || 2) }));
    },
    /** 編集しているコマの後ろに、空のコマを足す。 */
    frameAdd() {
      setFrames(
        [...frames.slice(0, current + 1), new Uint8Array(W * H), ...frames.slice(current + 1)],
        current + 1,
        L("コマの追加", "Add a frame"),
      );
    },
    /** 編集しているコマの後ろに、同じコマを足す。 */
    frameCopy() {
      setFrames(
        [...frames.slice(0, current + 1), Uint8Array.from(frames[current]), ...frames.slice(current + 1)],
        current + 1,
        L("コマの複製", "Duplicate a frame"),
      );
    },
    /** 編集しているコマを消す（最後の 1 コマは消さない）。 */
    frameDelete() {
      if (frames.length > 1) {
        setFrames(
          frames.filter((_, n) => n !== current),
          current,
          L("コマを削除", "Delete a frame"),
        );
      }
    },
    /** 編集しているコマを前へ動かす。 */
    frameLeft() {
      moveFrame(-1);
    },
    /** 編集しているコマを後ろへ動かす。 */
    frameRight() {
      moveFrame(1);
    },
    /** 左右を入れ替える。 */
    flipH() {
      change(L("左右反転", "Flip horizontally"), piece =>
        map(piece, piece.w, piece.h, (x, y) => y * piece.w + piece.w - 1 - x),
      );
    },
    /** 上下を入れ替える。 */
    flipV() {
      change(L("上下反転", "Flip vertically"), piece =>
        map(piece, piece.w, piece.h, (x, y) => (piece.h - 1 - y) * piece.w + x),
      );
    },
    /** 右へ 90 度回す。絵の全体は、正方形のスプライトのときだけ回せる。 */
    rotate() {
      if (selection || lift || (SPR && W === H)) {
        change(L("回転", "Rotate"), piece => map(piece, piece.h, piece.w, (x, y) => (piece.h - 1 - x) * piece.w + y));
      }
    },
    /** 左へ 1 ドット動かす。 */
    left() {
      nudge(-1, 0);
    },
    /** 右へ 1 ドット動かす。 */
    right() {
      nudge(1, 0);
    },
    /** 上へ 1 ドット動かす。 */
    up() {
      nudge(0, -1);
    },
    /** 下へ 1 ドット動かす。 */
    down() {
      nudge(0, 1);
    },
    /** 選んだドットを、DB の行としてクリップボードに入れる。 */
    db() {
      if (dots) {
        vscode.postMessage({ type: "text", text: asDb(picked()) });
        tellAction(L("DB の行をコピーしました", "Copied as DB lines"));
      }
    },
    /** 選んだドットを、GPRINT の行としてクリップボードに入れる。 */
    gprint() {
      if (dots) {
        vscode.postMessage({ type: "text", text: asGprint(picked()) });
        tellAction(L("GPRINT の行をコピーしました", "Copied as GPRINT lines"));
      }
    },
    /** 画像を選ばせる（選んだ画像は image のメッセージで届く）。 */
    import() {
      vscode.postMessage({ type: "import" });
    },
    /** 画面に出ている絵を PNG で保存する。 */
    png() {
      if (dots) vscode.postMessage({ type: "png", data: toPng() });
    },
    /** ほかのエディターで開き直す（VS Code の「ほかの方法で開く」）。 */
    other() {
      vscode.postMessage({ type: "other" });
    },
    /** 1 段大きくする。 */
    zoomIn() {
      zoomTo(step(1));
    },
    /** 1 段小さくする。 */
    zoomOut() {
      zoomTo(step(-1));
    },
    /** 絵の全体が入る大きさにする。 */
    fit() {
      saved.zoom = -1;
      size = askedSize();
      clampView();
      keep();
    },
    /** 高さに合わせた大きさにする。横の中央のドットは動かさない。 */
    tall() {
      const middle = (canvas.width / 2 - ox) / size;
      saved.zoom = 0;
      size = askedSize();
      ox = Math.round(canvas.width / 2 - middle * size);
      clampView();
      keep();
    },
    /** 文字か画像を、今の位置に置く。 */
    place() {
      place();
    },
    /** 文字か画像を置くのをやめる。 */
    cancel() {
      cancelPlacing();
    },
  };

  /**
   * 画面に出ている絵を、今の拡大の大きさで PNG にする（格子などの線は入れない）。
   * @returns {string} PNG の base64。
   */
  function toPng() {
    const picture = /** @type {Uint8Array} */ (shown());
    const dotSize = Math.max(1, size);
    const output = document.createElement("canvas");
    output.width = W * dotSize;
    output.height = H * dotSize;
    const outputG = /** @type {CanvasRenderingContext2D} */ (output.getContext("2d"));
    const gap = gapOf(dotSize);
    outputG.fillStyle = GLASS;
    outputG.fillRect(0, 0, output.width, output.height);
    for (let i = 0; i < picture.length; i++) {
      if (!picture[i] && !gap) continue;
      outputG.fillStyle = colorOf(picture[i]);
      outputG.fillRect((i % W) * dotSize, Math.floor(i / W) * dotSize, dotSize - gap, dotSize - gap);
    }
    return output.toDataURL("image/png").split(",")[1];
  }

  // ---- 文字と画像 ----

  /**
   * 取り込んでいる画像。なければ undefined。
   * @type {HTMLImageElement | undefined}
   */
  let image;

  /**
   * まわりの空いた所を除いたドット。
   * @param {Piece} piece 元のドット。
   * @returns {Piece | undefined} 除いたもの。点いているドットがなければ undefined。
   */
  function trim(piece) {
    let left = piece.w;
    let top = piece.h;
    let right = -1;
    let bottom = -1;
    piece.dots.forEach((dot, i) => {
      if (dot) {
        const x = i % piece.w;
        const y = Math.floor(i / piece.w);
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    });
    if (right < 0) return undefined;
    return map(piece, right - left + 1, bottom - top + 1, (x, y) => (y + top) * piece.w + x + left);
  }

  /**
   * 20h〜7Eh の文字の形。1 文字は 5 列、1 列は 16 進 2 桁で、ビット 0 が上。SparkFun の GraphicLCD_Nokia_5110 の
   * ASCII の表（MIT License, Copyright (c) 2016 SparkFun Electronics。ThirdPartyNotices.txt を参照）。
   */
  const FONT =
    "000000000000005F00000007000700147F147F14242A7F2A12231308646236495522500005030000001C2241000041221C0014083E081408083E08080050300000080808080800606000002010080402" +
    "3E5149453E00427F400042615149462141454B311814127F1027454545393C4A49493001710905033649494936064949291E003636000000563600000814224100141414141400412214080201510906" +
    "324979413E7E1111117E7F494949363E414141227F4141221C7F494949417F090909013E4149497A7F0808087F00417F41002040413F017F081422417F404040407F020C027F7F0408107F3E4141413E" +
    "7F090909063E4151215E7F09192946464949493101017F01013F4040403F1F2040201F3F4038403F631408146307087008076151494543007F41410002040810200041417F0004020102044040404040" +
    "000102040020545454787F484444383844444420384444487F3854545418087E0901020C5252523E7F0804047800447D40002040443D007F1028440000417F40007C041804787C080404783844444438" +
    "7C14141408081414187C7C080404084854545420043F4440203C4040207C1C2040201C3C4030403C44281028440C5050503C4464544C44000836410000007F000000413608001008081008";

  /**
   * 文字を 5×7 ドットの字で組む。文字の間隔は 6 ドット、高さは 8 ドットで、大きさ 16 なら縦横 2 倍になる。
   * @param {string} text 文字（20h〜7Eh だけ）。
   * @param {number} px 大きさ（8 の倍数に切り捨て、32 まで）。
   * @returns {Piece} 組んだドット。
   */
  function dotText(text, px) {
    const factor = Math.max(1, Math.floor(Math.min(32, px) / 8));
    const bold = input("textBold").checked ? 1 : 0;
    const width = (text.length * 6 - 1 + bold) * factor;
    const out = new Uint8Array(width * 8 * factor);
    [...text].forEach((char, index) => {
      const at = (char.charCodeAt(0) - 32) * 10;
      for (let x = 0; x < (5 + bold) * factor; x++) {
        const fontColumn = Math.floor(x / factor);

        /**
         * 文字の形の 1 列。
         * @param {number} i 列の番号（0〜4 の外なら空の列）。
         * @returns {number} 縦 8 ドットのビット。
         */
        const column = i => (i < 0 || i > 4 ? 0 : parseInt(FONT.slice(at + i * 2, at + i * 2 + 2), 16));
        const bits = column(fontColumn) | (bold ? column(fontColumn - 1) : 0);
        for (let y = 0; y < 8 * factor; y++) {
          if ((bits >> Math.floor(y / factor)) & 1) out[y * width + index * 6 * factor + x] = 1;
        }
      }
    });
    return { w: width, h: 8 * factor, dots: out };
  }

  /**
   * 文字の欄の設定で、文字をドットにする。
   * @returns {Piece | undefined} ドット。文字がないとき、何も点かないときは undefined。
   */
  function textPiece() {
    const text = input("text").value;
    if (!text) return undefined;
    const dotted = input("textFont").value === "dots";
    if (dotted && /^[ -~]*$/.test(text)) return dotText(text, Number(input("textSize").value) || 8);
    // ドットの字に日本語はない。日本語は 10 ドットないと読めない。
    const family = dotted ? "'MS Gothic', monospace" : input("textFont").value;
    const least = dotted ? 10 : 5;
    const size = Math.max(least, Math.min(32, Number(input("textSize").value) || 8));

    // 幅を測ってから、大きさを決めて描く（canvas の大きさを変えると書体の設定が消えるので、もう一度入れる）。
    const work = document.createElement("canvas");
    const font = `${input("textBold").checked ? "bold " : ""}${size}px ${family}`;
    let workG = /** @type {CanvasRenderingContext2D} */ (work.getContext("2d", { willReadFrequently: true }));
    workG.font = font;
    work.width = Math.min(1024, Math.ceil(workG.measureText(text).width) + size * 2);
    work.height = size * 2;
    workG = /** @type {CanvasRenderingContext2D} */ (work.getContext("2d", { willReadFrequently: true }));
    workG.font = font;
    workG.textBaseline = "middle";
    workG.fillStyle = "#000";
    workG.fillText(text, size, size);

    // 不透明さが「濃さ」の値以上の画素を点灯にする。
    const data = workG.getImageData(0, 0, work.width, work.height).data;
    const limit = Number(input("textLimit").value);
    return trim({
      w: work.width,
      h: work.height,
      dots: Uint8Array.from({ length: work.width * work.height }, (_, i) => (data[i * 4 + 3] >= limit ? 1 : 0)),
    });
  }

  /**
   * 取り込んだ画像を、設定に合わせて点灯と消灯にする。
   * @returns {Piece | undefined} ドット。画像がなければ undefined。
   */
  function imagePiece() {
    if (!image || !image.naturalWidth) return undefined;
    const scale = input("imageFit").checked
      ? Math.min(W / image.naturalWidth, H / image.naturalHeight)
      : Math.min(1, 1024 / image.naturalWidth, 256 / image.naturalHeight);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    return lightToDots(lightOf(image, width, height), width, height);
  }

  /**
   * 画像を指定の大きさに縮め、画素ごとの明るさにする。透明な所は白とみなす。「反転」の設定なら、明るさを逆にする。
   * @param {HTMLImageElement} source 画像。
   * @param {number} width 幅。
   * @param {number} height 高さ。
   * @returns {Float32Array} 明るさ（0〜255、行の順）。
   */
  function lightOf(source, width, height) {
    const work = document.createElement("canvas");
    work.width = width;
    work.height = height;
    const workG = /** @type {CanvasRenderingContext2D} */ (work.getContext("2d", { willReadFrequently: true }));
    workG.fillStyle = "#fff";
    workG.fillRect(0, 0, width, height);
    workG.imageSmoothingQuality = "high";
    workG.drawImage(source, 0, 0, width, height);
    const data = workG.getImageData(0, 0, width, height).data;
    const flip = input("imageInvert").checked;
    return Float32Array.from({ length: width * height }, (_, i) => {
      const value = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
      return flip ? 255 - value : value;
    });
  }

  /**
   * 明るさを点灯と消灯に分ける。「濃さ」の値より暗ければ点灯。「網点」の設定なら、誤差を右と下の画素に配る
   * （Floyd–Steinberg の方法）。
   * @param {Float32Array} light 明るさ（行の順。網点のときは書き換える）。
   * @param {number} width 幅。
   * @param {number} height 高さ。
   * @returns {Piece} ドット。
   */
  function lightToDots(light, width, height) {
    const limit = Number(input("imageLimit").value);
    const out = new Uint8Array(width * height);
    const dither = input("imageDither").checked;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const dark = light[i] < limit;
        out[i] = dark ? 1 : 0;
        if (!dither) continue;
        const error = light[i] - (dark ? 0 : 255);
        if (x + 1 < width) light[i + 1] += (error * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) light[i + width - 1] += (error * 3) / 16;
          light[i + width] += (error * 5) / 16;
          if (x + 1 < width) light[i + width + 1] += error / 16;
        }
      }
    }
    return { w: width, h: height, dots: out };
  }

  /**
   * 置く前の文字か画像を、今の設定で作り直す。
   * @param {"text" | "image"} kind 文字か、画像か。
   * @param {{x: number, y: number} | undefined} position 左上の位置。undefined なら今の位置、初めてなら画像は (0,0)、文字は見えている範囲の左上。
   */
  function remake(kind, position) {
    const piece = kind === "text" ? textPiece() : imagePiece();
    if (piece) {
      const first = kind === "image" ? { x: 0, y: 0 } : inView(piece);
      const where = position ?? placing ?? first;
      placing = { piece, x: where.x, y: where.y, kind };
    } else {
      placing = undefined;
    }
    draw();
    buttons();
  }

  /** 置く前の文字か画像を絵に重ね、持ち上げた（動かせる）ままにする。地は透明にする。 */
  function place() {
    if (!placing) return;
    const { piece, x, y, kind } = placing;
    cancelPlacing();
    lift = { base: Uint8Array.from(/** @type {Uint8Array} */ (dots)), piece, x, y };
    saved.clear = true;
    input("clearBox").checked = true;
    choose("select", true);
    settle(kind === "text" ? L("文字", "Text") : L("画像", "Image"));
  }

  /** 置く前の文字か画像を捨てる。 */
  function cancelPlacing() {
    placing = undefined;
    image = undefined;
    input("text").value = "";
    if (saved.tool === "text") choose("select", true);
    buttons();
    draw();
  }

  for (const id of ["text", "textSize", "textFont", "textBold", "textLimit"]) {
    $(id).addEventListener("input", () => remake("text", undefined));
  }

  for (const id of ["imageLimit", "imageDither", "imageInvert", "imageFit"]) {
    $(id).addEventListener("input", () => remake("image", undefined));
  }

  // ---- ボタン ----
  /** 道具ごとの使い方の説明。 */
  const HINTS = /** @type {Record<string, string>} */ ({
    pen: L("左ボタンで描く。右ボタンで消す", "Draw with the left button, erase with the right"),
    eraser: L("ドラッグで消す", "Drag to erase"),
    line: L("Shift で縦・横・45 度", "Shift keeps it straight or at 45 degrees"),
    rect: L("Shift で正方形", "Shift makes a square"),
    box: L("Shift で正方形", "Shift makes a square"),
    oval: L("Shift で円", "Shift makes a circle"),
    disc: L("Shift で円", "Shift makes a circle"),
    fill: L("つながった同じ色の範囲を塗る", "Fills the area of the same color"),
    select: L(
      "ドラッグで選び、中をドラッグで移動（Ctrl でコピー）。矢印キーで 1 ドットずつ",
      "Drag to select, drag inside to move (Ctrl copies). Arrow keys move by a dot",
    ),
    text: L("文字を入力し、ドラッグで位置を決めて「置く」（Enter）", "Type, drag it into place, then Place (Enter)"),
  });

  /**
   * ボタンを使えなくするか。
   * @param {string | undefined} act ボタンの操作の名前（道具のボタンなら undefined）。
   * @returns {boolean} 今は使えないなら true。絵がなければ、「ほかのエディターで開く」だけ使える。
   */
  function isDisabled(act) {
    if (!dots) return act !== "other";
    switch (act) {
      case "paste":
        return !clipboard;
      case "rotate":
        return !selection && !lift && !(SPR && W === H);
      case "place":
        return !placing;
      case "frameDelete":
        return frames.length < 2;
      case "frameLeft":
        return current === 0;
      case "frameRight":
        return current >= frames.length - 1;
      case "frameAdd":
      case "frameCopy":
        return frames.length >= 255;
      default:
        return false;
    }
  }

  /**
   * 絵の上のマウスの形。
   * @returns {string} CSS の cursor の値。
   */
  function cursorName() {
    if (spaceHeld) return "grab";
    return saved.tool === "select" || saved.tool === "text" || image ? "default" : "crosshair";
  }

  /** ボタンと欄の、選ばれているか、使えるか、出すかを、今の状態に合わせる。 */
  function buttons() {
    for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll("button[data-tool], button[data-act]")
    )) {
      if (button.dataset.tool) {
        button.classList.toggle("chosen", button.dataset.tool === saved.tool);
        button.setAttribute("aria-pressed", String(button.dataset.tool === saved.tool));
      }
      button.disabled = isDisabled(button.dataset.act);
    }
    $("textBar").hidden = saved.tool !== "text";
    $("imageBar").hidden = !image;
    $("placeBar").hidden = saved.tool !== "text" && !image;
    $("inkBar").hidden = ["eraser", "select", "text"].includes(saved.tool);
    $("brushBar").hidden = ["fill", "select", "text", "box", "disc"].includes(saved.tool);
    $("clearLabel").hidden = saved.tool !== "select";
    $("hint").textContent = image
      ? L("ドラッグで位置を決めて「置く」（Enter）", "Drag it into place, then Place (Enter)")
      : (HINTS[saved.tool] ?? "");
    canvas.style.cursor = cursorName();
  }

  /**
   * 道具を変える。
   * @param {string} name 道具の名前。
   * @param {boolean} [keepSelection] 選んだ範囲を残すか（残さなければ、選択の道具のほかでは選択をやめる）。
   */
  function choose(name, keepSelection = false) {
    saved.tool = name;
    if (!keepSelection && name !== "select") {
      selection = undefined;
      lift = undefined;
    }
    if (name !== "text" && placing?.kind === "text") placing = undefined;
    buttons();
    keep();
    if (name === "text") {
      input("text").focus();
      remake("text", undefined);
    }
  }

  document.addEventListener("click", e => {
    const clicked = /** @type {HTMLElement} */ (e.target).closest?.("button");
    if (!clicked || /** @type {HTMLButtonElement} */ (clicked).disabled) return;
    if (clicked.dataset.tool) {
      choose(clicked.dataset.tool);
    } else if (clicked.dataset.act) {
      actions[clicked.dataset.act]();
    }
    if (clicked.dataset.tool !== "text") canvas.focus();
  });

  if (SPR) {
    for (const id of ["sizeW", "sizeH"]) {
      $(id).addEventListener("change", () => resizeSprite(Number(input("sizeW").value), Number(input("sizeH").value)));
    }
    $("mask").addEventListener("change", () => {
      mask = input("mask").checked;
      sendSprite(L("マスク", "Mask"));
      draw();
    });
    const fps = input("fps");
    fps.value = String(saved.fps);
    fps.addEventListener("change", () => {
      saved.fps = Number(fps.value) || 6;
      keep();
    });
    tick();
  }

  /**
   * チェックの欄の id と、saved の中の名前。
   * @type {[string, "grid" | "guide" | "areas" | "gaps" | "clear" | "onion" | "play"][]}
   */
  const SWITCHES = [
    ["grid", "grid"],
    ["guide", "guide"],
    ["areas", "areas"],
    ["gaps", "gaps"],
    ["clearBox", "clear"],
    ["onion", "onion"],
  ];
  if (SPR) SWITCHES.push(["play", "play"]);
  for (const [id, name] of SWITCHES) {
    input(id).checked = saved[name];
    $(id).addEventListener("change", () => {
      saved[name] = input(id).checked;
      keep();
      if (name === "clear" && lift) settle(L("透過", "Transparent"));
    });
  }

  /** 描く色を選ぶ欄。 */
  const ink = input("ink");
  /** 筆の太さを選ぶ欄。 */
  const brush = input("brush");
  ink.value = saved.ink;
  brush.value = String(saved.brush);
  ink.addEventListener("change", () => {
    saved.ink = ink.value;
    keep();
  });

  brush.addEventListener("change", () => {
    saved.brush = Number(brush.value);
    keep();
  });

  // ---- マウス ----

  /**
   * マウスの位置。
   * @param {MouseEvent} event マウスの操作。
   * @returns {[number, number]} canvas の [x, y]（画面の画素）。
   */
  function spot(event) {
    const bounds = canvas.getBoundingClientRect();
    return [
      ((event.clientX - bounds.left) * canvas.width) / bounds.width,
      ((event.clientY - bounds.top) * canvas.height) / bounds.height,
    ];
  }

  /**
   * マウスの下のドット（絵の外にもなる）。
   * @param {MouseEvent} event マウスの操作。
   * @returns {[number, number]} [列, 行]。
   */
  function dotAt(event) {
    const [x, y] = spot(event);
    return [Math.floor((x - ox) / size), Math.floor((y - oy) / size)];
  }

  /**
   * ドットが範囲の中か。
   * @param {Rect | undefined} rect 範囲（undefined なら、いつも false）。
   * @param {number} x 列。
   * @param {number} y 行。
   * @returns {boolean} 中なら true。
   */
  const within = (rect, x, y) => !!rect && x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h;

  // 右ボタンは消すのに使う。
  canvas.addEventListener("contextmenu", e => e.preventDefault());
  canvas.addEventListener(
    "wheel",
    e => {
      e.preventDefault();
      // Shift を押しているときと、横に回したときは、表示を横に動かす。ほかは拡大と縮小。
      if (e.shiftKey || (e.deltaX !== 0 && e.deltaY === 0)) {
        ox -= Math.round((e.deltaX || e.deltaY) * ratio());
        clampView();
        keep();
      } else {
        zoomTo(step(e.deltaY < 0 ? 1 : -1), ...spot(e));
      }
    },
    { passive: false },
  );

  /**
   * 表示を動かし始める。
   * @param {PointerEvent} event マウスの操作。
   * @param {Uint8Array} base 今の絵。
   */
  function startPan(event, base) {
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const [startX, startY] = spot(event);
    drag = { kind: "pan", x: startX, y: startY, x0: ox, y0: oy, on: 0, base };
    canvas.style.cursor = "grabbing";
  }

  /**
   * 置く前の文字か画像を動かし始める。
   * @param {PointerEvent} event マウスの操作。
   * @param {Uint8Array} base 今の絵。
   * @param {number} x マウスの下の列。
   * @param {number} y マウスの下の行。
   */
  function startPlacing(event, base, x, y) {
    if (!placing) return;
    canvas.setPointerCapture(event.pointerId);
    // 中を押せばつかみ、外を押せばそこへ動かす。
    if (!within(rectOfLift(), x, y)) {
      placing.x = x;
      placing.y = y;
    }
    drag = { kind: "place", x, y, x0: x, y0: y, on: 0, base, px: placing.x, py: placing.y };
    draw();
  }

  /**
   * 範囲を選び始めるか、選んだ範囲の中なら動かし始める。
   * @param {PointerEvent} event マウスの操作。
   * @param {Uint8Array} base 今の絵。
   * @param {number} x マウスの下の列。
   * @param {number} y マウスの下の行。
   */
  function startSelecting(event, base, x, y) {
    canvas.setPointerCapture(event.pointerId);
    const held = rectOfLift();
    const copy = event.ctrlKey || event.metaKey;
    if (held && event.button === 0 && within(held, x, y)) {
      drag = { kind: "move", x, y, x0: x, y0: y, on: 0, base, copy, px: held.x, py: held.y };
    } else {
      drag = { kind: "select", x, y, x0: x, y0: y, on: 0, base, copy };
      selection = undefined;
      lift = undefined;
    }
    draw();
  }

  /**
   * 描く値を決める。
   * @param {string} tool 道具の名前。
   * @param {number} dot 始めのドットの、今の値（絵の外なら 0）。
   * @param {boolean} erase 右ボタンで消しているか。
   * @returns {number | "invert"} ドットの値か、反転。
   */
  function inkFor(tool, dot, erase) {
    if (erase || tool === "eraser") return 0;
    switch (saved.ink) {
      case "on":
        return 1;
      case "white":
        return 2;
      case "off":
        return 0;
      case "invert":
        return "invert";
    }
    // 自動：ペンと塗りつぶしは、点灯したドットから始めれば消す（マスク付きのスプライトでは消灯にする）。
    if (tool !== "pen" && tool !== "fill") return 1;
    if (dot === 1) return SPR && mask ? 2 : 0;
    return dot === 2 && tool === "pen" ? 0 : 1;
  }

  canvas.addEventListener("pointerdown", e => {
    if (!dots || drag) return;
    const [x, y] = dotAt(e);
    canvas.focus();

    // 中ボタンと、スペースキーを押しながらの左ボタンは、表示を動かす。
    if (e.button === 1 || (e.button === 0 && spaceHeld)) {
      startPan(e, dots);
      return;
    }
    if (e.button !== 0 && e.button !== 2) return;
    e.preventDefault();
    const tool = saved.tool;
    if (placing && e.button === 0) {
      startPlacing(e, dots, x, y);
      return;
    }
    if (tool === "text") return;
    if (tool === "select") {
      startSelecting(e, dots, x, y);
      return;
    }

    // 絵に描く。線や四角は、絵の外からも始められる。
    if (!inside(x, y) && (tool === "fill" || tool === "pen" || tool === "eraser")) return;
    canvas.setPointerCapture(e.pointerId);
    const dot = inside(x, y) ? dots[y * W + x] : 0;
    const on = inkFor(tool, dot, e.button === 2);
    if (tool === "fill") {
      const next = Uint8Array.from(dots);
      flood(next, x, y, on === "invert" ? inverse(dot) : on);
      commit(next, L("塗りつぶし", "Fill"));
      return;
    }
    drag = { kind: tool, x, y, x0: x, y0: y, on, base: Uint8Array.from(dots) };
    move(x, y, e.shiftKey);
  });

  /**
   * 続けている操作を、新しい位置まで進める。
   * @param {number} x マウスの下の列。
   * @param {number} y マウスの下の行。
   * @param {boolean} straight Shift を押しているか（直線は縦・横・45 度に、四角と円は正方形と正円にそろえる）。
   */
  function move(x, y, straight) {
    if (!drag) return;
    const current = drag;
    if (current.kind === "place" && placing) {
      placing.x = /** @type {number} */ (current.px) + x - current.x0;
      placing.y = /** @type {number} */ (current.py) + y - current.y0;
    } else if (current.kind === "pen" || current.kind === "eraser") {
      drawing ??= Uint8Array.from(current.base);
      line(drawing, current.x, current.y, x, y);
      current.x = x;
      current.y = y;
    } else if (current.kind === "select") {
      // 押しただけで動かしていなければ、まだ選ばない。
      if (x === current.x0 && y === current.y0 && !current.moved) {
        selection = undefined;
      } else {
        current.moved = true;
        selection = clip(rectOf(current.x0, current.y0, x, y));
      }
    } else if (current.kind === "move") {
      if (!current.moved && x === current.x0 && y === current.y0) return;
      if (!current.moved) {
        raise(current.copy);
        current.moved = true;
      }
      if (lift) {
        lift.x = /** @type {number} */ (current.px) + x - current.x0;
        lift.y = /** @type {number} */ (current.py) + y - current.y0;
        drawing = Uint8Array.from(lift.base);
        stamp(drawing, lift.piece, lift.x, lift.y);
      }
    } else {
      if (straight) [x, y] = constrain(current.kind, current.x0, current.y0, x, y);
      drawing = Uint8Array.from(current.base);
      if (current.kind === "line") {
        line(drawing, current.x0, current.y0, x, y);
      } else if (current.kind === "oval" || current.kind === "disc") {
        ellipse(drawing, rectOf(current.x0, current.y0, x, y), current.kind === "disc");
      } else {
        box(drawing, rectOf(current.x0, current.y0, x, y), current.kind === "box");
      }
    }
    draw();
  }

  /**
   * Shift を押しているときの終わりの位置。
   * @param {string} kind 道具の名前。直線は縦・横・45 度に、ほかは正方形になるようにそろえる。
   * @param {number} x0 始まりの列。
   * @param {number} y0 始まりの行。
   * @param {number} x マウスの下の列。
   * @param {number} y マウスの下の行。
   * @returns {[number, number]} そろえた [列, 行]。
   */
  function constrain(kind, x0, y0, x, y) {
    const dx = x - x0;
    const dy = y - y0;
    const width = Math.abs(dx);
    const height = Math.abs(dy);
    if (kind === "line" && width > height * 2) return [x, y0];
    if (kind === "line" && height > width * 2) return [x0, y];
    const length = kind === "line" ? Math.min(width, height) : Math.max(width, height);
    return [x0 + length * (dx < 0 ? -1 : 1), y0 + length * (dy < 0 ? -1 : 1)];
  }

  /** 道具ごとの、「元に戻す」に出す操作の名前。 */
  const LABELS = /** @type {Record<string, string>} */ ({
    pen: L("描く", "Draw"),
    eraser: L("消す", "Erase"),
    line: L("直線", "Line"),
    rect: L("四角", "Box"),
    box: L("塗り四角", "Filled box"),
    oval: L("円", "Ellipse"),
    disc: L("塗り円", "Filled ellipse"),
    move: L("移動", "Move"),
  });

  /**
   * 続けている操作を終える。
   * @param {boolean} accept true なら絵に入れる、false なら取りやめて元に戻す。
   */
  function finish(accept) {
    if (!drag) return;
    const was = drag;
    const next = drawing;
    drag = undefined;
    drawing = undefined;
    if (was.kind === "pan") {
      keep();
      buttons();
      return;
    }
    if (was.kind === "place") {
      draw();
      return;
    }
    if (was.kind === "select") {
      if (!accept || (selection && (selection.w === 0 || selection.h === 0))) selection = undefined;
      buttons();
    } else if (was.kind === "move") {
      if (lift && was.moved && accept) {
        settle(LABELS.move);
      } else if (lift && was.moved) {
        // 元の位置に戻す。
        lift.x = /** @type {number} */ (was.px);
        lift.y = /** @type {number} */ (was.py);
        selection = { x: lift.x, y: lift.y, w: lift.piece.w, h: lift.piece.h };
      } else if (!was.moved && accept) {
        deselect();
      }
      buttons();
    } else if (accept && next) {
      commit(next, LABELS[was.kind]);
    }
    draw();
  }

  canvas.addEventListener("pointermove", e => {
    const at = dotAt(e);
    hover = at;
    if (drag?.kind === "pan") {
      const [mouseX, mouseY] = spot(e);
      ox = Math.round(drag.x0 + mouseX - drag.x);
      oy = Math.round(drag.y0 + mouseY - drag.y);
      clampView();
      draw();
      return;
    }
    if (drag) {
      move(at[0], at[1], e.shiftKey);
    } else {
      draw();
    }
    tell(at[0], at[1]);
  });

  canvas.addEventListener("pointerup", () => finish(true));
  canvas.addEventListener("pointercancel", () => finish(false));
  canvas.addEventListener("pointerleave", () => {
    hover = undefined;
    if (!drag) $("where").textContent = " ";
    draw();
  });

  /** 最後に tellAction で知らせた時刻（ミリ秒）。 */
  let acted = 0;

  /**
   * 操作の結果を、下の欄に出す。しばらくは、マウスの位置の表示で消さない。
   * @param {string} text 出す文。
   */
  function tellAction(text) {
    $("where").textContent = text;
    acted = Date.now();
  }

  /**
   * 大きさを知らせる範囲：選んでいる途中の範囲、描いている図形、動かせるものの順に探す。
   * @param {number} x マウスの下の列。
   * @param {number} y マウスの下の行。
   * @returns {Rect | undefined} 範囲。なければ undefined。
   */
  function measuredRect(x, y) {
    if (drag && drag.kind === "select") return selection;
    if (drag && !["pan", "move", "place", "pen", "eraser"].includes(drag.kind)) return rectOf(drag.x0, drag.y0, x, y);
    return rectOfLift();
  }

  /**
   * 3 桁の 16 進数（大文字）にする。
   * @param {number} value 0 以上の整数。
   * @returns {string} 3 桁の文字列（大きければ、そのまま長くなる）。
   */
  const hex3 = value => value.toString(16).toUpperCase().padStart(3, "0");

  /**
   * スプライトのドットの値と、ファイルの中の場所を表す文。
   * @param {number} dot ドットの値。
   * @param {number} x 列。
   * @param {number} y 行。
   * @param {string} measureText 値と場所の間に入れる、範囲の大きさの文。
   * @returns {string} 文。
   */
  function spriteText(dot, x, y, measureText) {
    let state = L("透明", "clear");
    if (dot === 1) {
      state = L("点灯", "on");
    } else if (dot) {
      state = L("消灯", "off");
    }
    // 見出しの 4 バイトの後に、コマの順に並ぶ。マスク付きなら、マスクと絵が 1 バイトずつ交互になる。
    const offset = 4 + ((current * W * H) / 8 + (y >> 3) * W + x) * (mask ? 2 : 1);
    const place = L(
      `コマ ${current}、+${hex3(offset)}h${mask ? "（マスク、次が絵）" : ""} のビット ${y & 7}`,
      `frame ${current}, +${hex3(offset)}h${mask ? " (mask, then the dots)" : ""} bit ${y & 7}`,
    );
    return `${state}${measureText}  ${place}`;
  }

  /**
   * 絵のドットの、ファイルの中の場所を表す文。
   * @param {number} x 列。
   * @param {number} y 行。
   * @returns {string} 文。
   */
  function placeText(x, y) {
    if (format !== "lcd") return L(`${y * W + x} バイト目`, `byte ${y * W + x}`);
    // コントローラー、ページ、桁の決め方は、src/lcd/lcdFile.ts の dotPlace と同じ。
    const controller = x < 64 || x >= 176 ? 1 : 0;
    let column = 239 - x;
    if (x < 64) {
      column = x;
    } else if (x < 120) {
      column = x - 64;
    } else if (x < 176) {
      column = 175 - x;
    }
    const row = y + (x >= 120 ? 32 : 0);
    const offset = controller * 512 + (row >> 3) * 64 + column;
    return L(
      `+${hex3(offset)}h のビット ${row & 7}（コントローラ ${controller}、ページ ${row >> 3}、桁 ${column}）`,
      `+${hex3(offset)}h bit ${row & 7} (controller ${controller}, page ${row >> 3}, column ${column})`,
    );
  }

  /**
   * マウスの下のドットの、位置、値、ファイルの中の場所を、下の欄に出す。
   * @param {number} x 列。
   * @param {number} y 行。
   */
  function tell(x, y) {
    const picture = shown();
    if (!picture || Date.now() - acted < 1500) return;
    const measured = measuredRect(x, y);
    const measureText = measured ? `  ${measured.w}×${measured.h} @ (${measured.x}, ${measured.y})` : "";
    if (!inside(x, y)) {
      $("where").textContent = measureText || " ";
      return;
    }
    const dot = picture[y * W + x];
    const details = SPR
      ? spriteText(dot, x, y, measureText)
      : `${dot ? L("点灯", "on") : L("消灯", "off")}${measureText}  ${placeText(x, y)}`;
    $("where").textContent = `(${x}, ${y}) ${details}`;
  }

  // ---- キー（元に戻す、やり直す、保存は、VS Code のキーがそのまま働く） ----
  /** 道具を選ぶキー。 */
  const TOOLS = /** @type {Record<string, string>} */ ({
    p: "pen",
    e: "eraser",
    l: "line",
    r: "rect",
    b: "box",
    o: "oval",
    d: "disc",
    f: "fill",
    s: "select",
    t: "text",
  });

  /** 矢印キーと、その向き（右と下が正）。 */
  const ARROWS = /** @type {Record<string, [number, number]>} */ ({
    arrowleft: [-1, 0],
    arrowright: [1, 0],
    arrowup: [0, -1],
    arrowdown: [0, 1],
  });

  window.addEventListener("keydown", e => {
    if (!dots) return;
    const key = e.key.toLowerCase();
    const typing = e.target instanceof HTMLInputElement && e.target.type !== "checkbox" && e.target.type !== "range";
    // 日本語の変換中のキーは、IME が使う。
    if (e.isComposing) return;
    if (key === "escape") {
      escapeKey();
    } else if (drag && !typing) {
      // 描いている途中の絵が後から重なってしまうので、マウスの操作が終わるまで、ほかのキーは受けない。
      return;
    } else if (key === "enter" && placing) {
      place();
    } else if (typing || e.target instanceof HTMLSelectElement || !shortcut(e, key)) {
      return;
    }
    e.preventDefault();
  });

  /** Esc の働き：描いている途中なら取りやめ、置く前の文字や画像があれば捨て、ほかは選択をやめる。 */
  function escapeKey() {
    if (drag) {
      finish(false);
    } else if (placing || image || saved.tool === "text") {
      cancelPlacing();
    } else {
      deselect();
      buttons();
    }
  }

  /**
   * 絵を編集するキーの働きをする。
   * @param {KeyboardEvent} event キーの操作。
   * @param {string} key キーの名前（小文字）。
   * @returns {boolean} 使ったキーなら true。使わないキーなら false（VS Code やページに任せる）。
   */
  function shortcut(event, key) {
    const command = event.ctrlKey || event.metaKey;
    if (command) return !event.altKey && !event.shiftKey && commandKey(key);
    if (event.altKey) return false;
    if (key === " ") {
      // ボタンの上のスペースは、ボタンを押すキー。
      if (event.target instanceof HTMLButtonElement) return false;
      if (!spaceHeld) {
        spaceHeld = true;
        buttons();
        draw();
      }
      return true;
    }
    if (ARROWS[key]) {
      arrowKey(key, event.shiftKey ? 8 : 1);
      return true;
    }
    return plainKey(key);
  }

  /**
   * Ctrl（Mac では ⌘）と一緒に押したキーの働きをする。
   * @param {string} key キーの名前（小文字）。
   * @returns {boolean} 使ったキーなら true。
   */
  function commandKey(key) {
    switch (key) {
      case "c":
        actions.copy();
        return true;
      case "v":
        actions.paste();
        return true;
      case "x":
        actions.copy();
        actions.clear();
        return true;
      case "a":
        lift = undefined;
        selection = all();
        choose("select", true);
        return true;
      case "d":
        // 選んだものの複製を、4 ドットずらして置く。
        if (selection) {
          const piece = picked();
          const from = /** @type {Rect} */ (rectOfLift());
          paste(piece, L("複製", "Duplicate"), { x: from.x + 4, y: from.y + 4 });
        }
        return true;
      default:
        return false;
    }
  }

  /**
   * 単独で押したキーの働きをする（スペースと矢印のほか）。
   * @param {string} key キーの名前（小文字）。
   * @returns {boolean} 使ったキーなら true。
   */
  function plainKey(key) {
    if (TOOLS[key]) {
      choose(TOOLS[key]);
      return true;
    }
    switch (key) {
      case "delete":
      case "backspace":
        actions.clear();
        return true;
      case ",":
      case ".":
        // 前か次のコマへ（端まで行くと反対の端へ）。
        if (!SPR) return false;
        pick((current + frames.length + (key === "." ? 1 : -1)) % frames.length);
        return true;
      case "g":
        saved.grid = !saved.grid;
        input("grid").checked = saved.grid;
        keep();
        return true;
      case "h":
        actions.flipH();
        return true;
      case "v":
        actions.flipV();
        return true;
      case "i":
        actions.invert();
        return true;
      case "[":
      case "]":
        saved.brush = Math.max(1, Math.min(8, saved.brush + (key === "]" ? 1 : -1)));
        brush.value = String(saved.brush);
        keep();
        return true;
      case "+":
      case ";":
      case "=":
        actions.zoomIn();
        return true;
      case "-":
        actions.zoomOut();
        return true;
      case "0":
        actions.fit();
        return true;
      case "9":
        actions.tall();
        return true;
      default:
        return false;
    }
  }

  /**
   * 矢印キーの働きをする：置く前のもの、選んだもの、表示の順に、あるものを動かす。
   * @param {string} key ARROWS の中の名前。
   * @param {number} distance 動かすドット数。
   */
  function arrowKey(key, distance) {
    const [dx, dy] = ARROWS[key];
    if (placing) {
      placing.x += dx * distance;
      placing.y += dy * distance;
      draw();
    } else if (selection || lift) {
      nudge(dx * distance, dy * distance);
    } else {
      ox -= dx * size * distance;
      oy -= dy * size * distance;
      clampView();
      keep();
    }
  }

  window.addEventListener("keyup", e => {
    if (e.key === " " && spaceHeld) {
      spaceHeld = false;
      buttons();
      draw();
    }
  });

  window.addEventListener("blur", () => {
    if (spaceHeld) {
      spaceHeld = false;
      buttons();
    }
  });

  // ---- 拡張とのやり取り ----
  window.addEventListener("message", event => {
    const message = event.data;
    switch (message.type) {
      case "clip":
        // 絵のエディターに透明はないので、スプライトの消灯（2）は 0 にする。
        clipboard = {
          w: message.w,
          h: message.h,
          dots: bytes(message.data).map(dot => (SPR || dot === 1 ? dot : 0)),
        };
        buttons();
        break;
      case "image":
        receiveImage(message.data);
        break;
      case "sprite":
        receiveSprite(message);
        break;
      case "picture":
        receivePicture(message);
        break;
    }
  });

  /**
   * 選ばれた画像を読み込み、置く前の画像にする。
   * @param {string} url 画像の URL（data: の形）。
   */
  function receiveImage(url) {
    const loading = new Image();
    loading.onload = () => {
      if (!dots) return;
      placing = undefined;
      lift = undefined;
      selection = undefined;
      image = loading;
      if (saved.tool === "text") choose("select");
      remake("image", undefined);
      canvas.focus();
    };
    loading.onerror = () => tellAction(L("画像を読めませんでした", "Could not read the image"));
    loading.src = url;
  }

  /** 選んだ範囲を、絵の中に収まるように直す。絵の外だけになったら、選択をやめる。 */
  function clipSelection() {
    if (!selection) return;
    const clipped = clip(selection);
    selection = clipped.w > 0 && clipped.h > 0 ? clipped : undefined;
  }

  /**
   * スプライトのファイルの中身を受け取る（開いたとき、編集したあと、元に戻したとき）。
   * @param {any} message sprite のメッセージ（about と、開けたときだけ sprite）。
   */
  function receiveSprite(message) {
    drag = undefined;
    drawing = undefined;
    lift = undefined;
    $("about").textContent = message.about ?? "";
    if (!message.sprite) {
      dots = undefined;
      selection = undefined;
      placing = undefined;
      image = undefined;
      buttons();
      draw();
      return;
    }
    const sizeWas = `${W}x${H}`;
    const first = frames.length === 0;
    W = message.sprite.width;
    H = message.sprite.height;
    mask = message.sprite.mask;
    frames = message.sprite.frames.map(bytes);
    current = Math.min(first ? saved.current : current, frames.length - 1);
    dots = frames[current];
    clipSelection();
    sizeInputs();
    buttons();
    if (first || sizeWas !== `${W}x${H}`) resize();
    draw();
  }

  /**
   * 絵のファイルの中身を受け取る（開いたとき、編集したあと、元に戻したとき）。
   * @param {any} message picture のメッセージ（about、format と、開けたときだけ dots）。
   */
  function receivePicture(message) {
    const next = message.dots ? bytes(message.dots) : undefined;
    // 元に戻したときや読み直したときは、描きかけのものを捨てる。持ち上げたドットは、もう絵の一部になっている。
    drag = undefined;
    drawing = undefined;
    lift = undefined;
    dots = next;
    format = message.format ?? "lcd";
    $("about").textContent = message.about ?? "";
    if (dots) {
      clipSelection();
    } else {
      selection = undefined;
      placing = undefined;
      image = undefined;
    }
    buttons();
    draw();
  }

  // 前の表示の位置に戻す。文字の道具は、開いたときに欄へ移ってしまわないように、ペンに戻す。
  ox = saved.ox;
  oy = saved.oy;
  if (saved.tool === "text") saved.tool = "pen";
  buttons();
  vscode.postMessage({ type: "ready" });
})();
