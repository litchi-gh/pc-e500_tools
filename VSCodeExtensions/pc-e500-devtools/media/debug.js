// @ts-check
// デバッグ画面のページ（src/emu/debugPanel.ts が開く）。レジスタ、内部 RAM、メモリマップ、メモリを出す。
// PC-E500 エミュレータのデバッグ画面（Emulator/src/desktop の Debugger.cs、MemoryMapView.cs、HexView.cs）と同じ見せ方。
(function () {
  /** ページの言葉が英語か（拡張が <html lang> に入れる）。 */
  const EN = document.documentElement.lang === "en";

  /**
   * 表示の言葉に合わせて文字を選ぶ。
   * @param {string} ja 日本語の文字。
   * @param {string} en 英語の文字。
   * @returns {string} 表示する文字。
   */
  const L = (ja, en) => (EN ? en : ja);
  /** 拡張とやり取りするための VS Code の API。 */
  // @ts-ignore acquireVsCodeApi は VS Code が用意する
  const vscode = acquireVsCodeApi();

  /**
   * id で要素を探す。ページに必ずあるものだけに使う（なくても調べない）。
   * @param {string} id 要素の id。
   * @returns {HTMLElement} 見つけた要素。
   */
  const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));

  /**
   * 16 進数（大文字、先頭を 0 で埋める）にする。
   * @param {number} value 0 以上の整数。
   * @param {number} width 桁数（足りなければ、そのまま長くなる）。
   * @returns {string} 16 進数。
   */
  const hex = (value, width) => value.toString(16).toUpperCase().padStart(width, "0");
  /** パネルを隠しても残す設定（1 行のバイト数）。 */
  const saved = vscode.getState() ?? {};

  /**
   * 本体の構成。internalKB は内蔵 RAM、cardKB は RAM カードの容量（なければ 0）、e650 は拡張 ROM（CE3）のある機種か。
   * @type {{internalKB:number, cardKB:number, e650:boolean}}
   */
  let info = { internalKB: 32, cardKB: 0, e650: false };

  /**
   * 最後に読んだレジスタ。まだなら undefined。
   * @type {any}
   */
  let registers;
  /** 本体につながっているか。 */
  let attached = false;
  /** メモリの 1 行のバイト数（16 か 8）。 */
  let columns = saved.columns === 8 ? 8 : 16;
  /** メモリのカーソルのアドレス。なければ -1。 */
  let caret = -1;
  /** メモリのカーソルで次に入力する桁（0 なら上、1 なら下）。 */
  let nibble = 0;
  /** 先に入力した上の桁（0〜15）。 */
  let pendingHigh = 0;

  /**
   * 最後に読んだメモリの、始まりのアドレスと中身。
   * @type {{address:number, data:Uint8Array}}
   */
  let memory = { address: 0, data: new Uint8Array(0) };

  /**
   * 内蔵 RAM と RAM カードの、区画の並び。まだなら undefined。
   * @type {{internal:any[], card:any[]} | undefined}
   */
  let layout;

  // ---- メモリ：1MB を、1 行 16（か 8）バイトずつ、8 バイトごとのチェックサムと一緒に出す ----
  /** メモリの欄（縦に流せる）。 */
  const hexBox = $("hex");
  /** 全部の行の高さを持つ空の要素。流せる長さを決める。見えている行だけを rows に書く。 */
  const spacer = $("hexSpacer");
  /** 見えている行を書く要素。 */
  const rows = $("hexRows");

  /** メモリのアドレスの終わり（1MB。この手前まで）。 */
  const MEMORY_END = 0x100000;
  /** 内蔵 RAM の終わりで、内蔵 ROM（CE2）の始まり。内蔵 RAM は、ここから下へ容量の分だけある。 */
  const RAM_END = 0xc0000;
  /** 内蔵 RAM の窓の始まり。容量が足りない所には、同じ RAM のミラーが見える。 */
  const RAM_START = 0x80000;
  /** カードスロットの始まり。 */
  const CARD_START = 0x40000;
  /** 拡張 ROM（CE3）の始まり。 */
  const CE3_START = 0x20000;
  /** 1 行の高さ（px。debug.css の #hexRows の line-height と同じ）。 */
  const LINE = 18;

  /**
   * 1MB の全部の行数。
   * @returns {number} 行数。
   */
  const totalRows = () => MEMORY_END / columns;

  /**
   * 欄に見える行数（下で切れる行も含む）。
   * @returns {number} 行数（1 以上）。
   */
  const visibleRows = () => Math.max(1, Math.ceil(hexBox.clientHeight / LINE) + 1);

  /**
   * いちばん上に見えている行。
   * @returns {number} 行の番号。
   */
  const topRow = () => Math.min(totalRows() - 1, Math.floor(hexBox.scrollTop / LINE));

  /**
   * いちばん上に見えている行のアドレス。
   * @returns {number} アドレス。
   */
  const topAddress = () => topRow() * columns;

  /** 1 行のバイト数に合わせて、流せる長さを決める。 */
  function layoutHex() {
    spacer.style.height = `${totalRows() * LINE}px`;
  }

  /**
   * アドレスの種類。色分けと、書き換えてよいかに使う。
   * @param {number} address アドレス（0〜FFFFFh）。
   * @returns {string} rom、ram、none（何もつながっていない所）。CSS のクラスになる。
   */
  function kindOf(address) {
    if (address >= RAM_END) return "rom";
    if (address >= RAM_START) return "ram";
    if (address >= CARD_START) return info.cardKB > 0 ? "ram" : "none";
    if (address >= CE3_START) return info.e650 ? "rom" : "none";
    return "none";
  }

  /**
   * アドレスの場所の名前。
   * @param {number} address アドレス（0〜FFFFFh）。
   * @returns {string} 表示する名前。
   */
  function areaName(address) {
    if (address >= RAM_END) return L("内蔵ROM (CE2)", "Internal ROM (CE2)");
    if (address >= RAM_END - info.internalKB * 1024) {
      return L(`内蔵RAM ${info.internalKB}KB`, `Internal RAM ${info.internalKB}KB`);
    }
    if (address >= RAM_START) {
      return L(`内蔵RAM ${info.internalKB}KBのミラー`, `Mirror of internal RAM ${info.internalKB}KB`);
    }
    if (address >= CARD_START) {
      return info.cardKB > 0
        ? L(`RAMカード ${info.cardKB}KB とそのミラー`, `RAM card ${info.cardKB}KB and its mirrors`)
        : L("カードスロット (未装着)", "Card slot (empty)");
    }
    if (address >= CE3_START) {
      return info.e650 ? L("拡張ROM (CE3)", "Extension ROM (CE3)") : L("CE3 (未使用)", "CE3 (unused)");
    }
    if (address >= 0x10000) return L("CE6 (未使用)", "CE6 (unused)");
    if (address >= 0x2000 && address < 0x4000) {
      return L(
        "LCDコントローラのウィンドウ (表示に影響しない生の値)",
        "LCD controller window (raw bus, display unaffected)",
      );
    }
    return L("内部エリア", "Internal area");
  }

  /**
   * 最後に読んだメモリのバイト。
   * @param {number} address アドレス。
   * @returns {number | undefined} 値。まだ読んでいない所なら undefined。
   */
  function byteAt(address) {
    const offset = address - memory.address;
    return offset >= 0 && offset < memory.data.length ? memory.data[offset] : undefined;
  }

  /**
   * メモリの 1 バイトの HTML を作る。
   * @param {number} address アドレス。
   * @returns {string} HTML。まだ読んでいない所は ··、上の桁だけ入力した所はその桁と _。
   */
  function byteHtml(address) {
    const value = byteAt(address);
    let text = "··";
    if (value !== undefined) text = address === caret && nibble === 1 ? hex(pendingHigh, 1) + "_" : hex(value, 2);
    return `<span class="b ${kindOf(address)}${address === caret ? " caret" : ""}" data-a="${address}">${text}</span>`;
  }

  /**
   * メモリの 1 行の HTML を作る。8 バイトごとに、合計の下の 2 桁（チェックサム）を付ける。
   * @param {number} row 行の始まりのアドレス。
   * @returns {string} HTML。
   */
  function rowHtml(row) {
    let line = `<span class="addr">${hex(row, 5)}</span>  `;
    for (let group = 0; group < columns / 8; group++) {
      if (group > 0) line += "  - ";
      let sum = 0;
      let known = true;
      for (let i = 0; i < 8; i++) {
        const address = row + group * 8 + i;
        const value = byteAt(address);
        if (value === undefined) {
          known = false;
        } else {
          sum += value;
        }
        line += `${byteHtml(address)}${i < 7 ? " " : ""}`;
      }
      line += ` : <span class="sum">${known ? hex(sum & 255, 2) : "··"}</span>`;
    }
    return line;
  }

  /** 見えている行、今の場所の名前、地図の印を書き直す。 */
  function renderHex() {
    rows.style.transform = `translateY(${topRow() * LINE}px)`;
    const html = [];
    const first = topAddress();
    for (let index = 0; index < visibleRows(); index++) {
      const row = first + index * columns;
      if (row >= MEMORY_END) break;
      html.push(rowHtml(row));
    }
    rows.innerHTML = html.join("\n");
    const shown = caret >= 0 ? caret : first;
    const last = Math.min(0xfffff, first + visibleRows() * columns - 1);
    let region = `${hex(first, 5)}-${hex(last, 5)}   ${areaName(first)}`;
    if (caret >= 0) {
      region += L(
        `   カーソル ${hex(caret, 5)} (${areaName(caret)})`,
        `   Caret ${hex(caret, 5)} (${areaName(caret)})`,
      );
    }
    $("region").textContent = region;

    // 入力している途中のアドレスの欄は、書き換えない。
    if (document.activeElement !== $("address")) /** @type {HTMLInputElement} */ ($("address")).value = hex(shown, 5);
    markMaps();
  }

  /**
   * アドレスへ移り、カーソルを置いて、メモリを読み直す。
   * @param {number} address アドレス（下の 20 ビットを使う）。
   */
  function jump(address) {
    address &= 0xfffff;
    caret = address;
    nibble = 0;
    hexBox.scrollTop = Math.floor(address / columns) * LINE;
    renderHex();
    request(true);
  }

  hexBox.addEventListener("scroll", () => {
    renderHex();
    request(false);
  });

  rows.addEventListener("mousedown", e => {
    const clicked = /** @type {HTMLElement} */ (e.target);
    if (!clicked.dataset.a) return;
    caret = Number(clicked.dataset.a);
    nibble = 0;
    hexBox.focus();
    renderHex();
  });

  hexBox.addEventListener("keydown", e => {
    if (caret < 0) return;

    // 矢印キー：カーソルを動かし、見える所まで流す。
    const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
    if (move !== undefined) {
      e.preventDefault();
      caret = Math.max(0, Math.min(0xfffff, caret + move));
      nibble = 0;
      const row = Math.floor(caret / columns);
      if (row < topRow()) {
        hexBox.scrollTop = row * LINE;
      } else if (row >= topRow() + visibleRows() - 1) {
        hexBox.scrollTop = (row - visibleRows() + 2) * LINE;
      }
      renderHex();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || !/^[0-9a-fA-F]$/.test(e.key)) return;
    e.preventDefault();

    // 16 進の数字：上の桁、下の桁の順に入力し、2 桁そろったら書き換える。
    const digit = parseInt(e.key, 16);
    if (kindOf(caret) !== "ram") {
      note(
        L(
          `${hex(caret, 5)} は RAM ではないため書き換えられません。`,
          `${hex(caret, 5)} is not RAM and cannot be changed.`,
        ),
      );
      return;
    }
    if (nibble === 0) {
      pendingHigh = digit;
      nibble = 1;
      renderHex();
      return;
    }
    const value = (pendingHigh << 4) | digit;
    // 読み直した値が届くまで待たずに、出ている値も替える。
    const offset = caret - memory.address;
    if (offset >= 0 && offset < memory.data.length) memory.data[offset] = value;
    vscode.postMessage({ type: "write", address: caret, value });
    nibble = 0;
    caret = Math.min(0xfffff, caret + 1);
    renderHex();
  });

  // ---- メモリマップ：RAM のスロットごとに 1 本の帯。幅は大きさに比例し、小さくても見えるように下限がある ----
  /** 区画の種類ごとの色（明るいテーマと暗いテーマ）。 */
  const COLORS = {
    light: {
      program: "#0067c0",
      variables: "#00998f",
      block: "#6e6ea0",
      ramdisk: "#46963c",
      free: "#e8e8e8",
      stack: "#8764b8",
      work: "#a082c8",
      machinecode: "#e66e0a",
      system: "#787878",
      header: "#b4b4b4",
    },
    dark: {
      program: "#4ca0ff",
      variables: "#38c4ba",
      block: "#9696c8",
      ramdisk: "#78c86e",
      free: "#3a3a3a",
      stack: "#be96f0",
      work: "#a082d2",
      machinecode: "#ff963c",
      system: "#6e6e6e",
      header: "#5a5a5a",
    },
  };

  /** 区画の種類の名前（凡例に出す）。 */
  const KIND_NAMES = EN
    ? {
        header: "Headers",
        variables: "Variables",
        program: "Program",
        block: "PF keys, AER...",
        ramdisk: "RAM disk",
        free: "Free",
        stack: "Stacks",
        work: "Work areas",
        machinecode: "Machine code",
        system: "System",
      }
    : {
        header: "見出しなど",
        variables: "変数",
        program: "プログラム",
        block: "PFキー・AER など",
        ramdisk: "RAM ディスク",
        free: "空き",
        stack: "スタック",
        work: "作業域",
        machinecode: "機械語エリア",
        system: "システム",
      };
  // prettier-ignore
  /** 凡例に並べる順。 */
  const ORDER = ["header", "variables", "program", "block", "ramdisk", "free", "stack", "work", "machinecode", "system"];

  /**
   * VS Code のテーマが暗いか。
   * @returns {boolean} 暗いテーマか、ハイコントラストなら true。
   */
  const dark = () =>
    document.body.classList.contains("vscode-dark") || document.body.classList.contains("vscode-high-contrast");

  /**
   * バイト数を読みやすい大きさにする。
   * @param {number} count バイト数。
   * @returns {string} 1024 以上なら KB、ほかは B。
   */
  const size = count => {
    if (count < 1024) return `${count}B`;
    return count % 1024 === 0 ? `${count / 1024}KB` : `${(count / 1024).toFixed(1)}KB`;
  };

  /**
   * 区画の幅を決める。6px より狭くなるものは 6px にし、残りを大きさに比例して分ける。
   * @param {any[]} regions 区画（start と end を使う。end は含まない）。
   * @param {number} total 帯の幅（px）。
   * @returns {number[]} 区画ごとの幅（px）。
   */
  function widths(regions, total) {
    const count = regions.length;
    const MIN_WIDTH = 6;
    const result = new Array(count).fill(0);
    const small = new Array(count).fill(false);
    // 6px にした区画があると残りの分け方が変わるので、変わらなくなるまで（4 回まで）分け直す。
    for (let pass = 0; pass < 4; pass++) {
      const big = regions.reduce((sum, region, i) => (small[i] ? sum : sum + (region.end - region.start)), 0);
      const left = total - small.filter(Boolean).length * MIN_WIDTH;
      let changed = false;
      for (let i = 0; i < count; i++) {
        if (small[i]) {
          result[i] = MIN_WIDTH;
          continue;
        }
        result[i] = big > 0 ? (left * (regions[i].end - regions[i].start)) / big : 0;
        if (result[i] < MIN_WIDTH) {
          small[i] = true;
          changed = true;
        }
      }
      if (!changed) break;
    }
    return result;
  }

  /**
   * HTML の特別な字を置き換える。
   * @param {string} value 文字。
   * @returns {string} HTML に入れてよい文字。
   */
  const escaped = value =>
    value.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

  /**
   * 帯の区画 1 つの HTML を作る。幅と色は、後で data-width と data-color から付ける。
   * @param {any} region 区画（name、kind、start、end）。
   * @param {number} width 幅（px）。
   * @param {any} palette 区画の種類ごとの色。
   * @returns {string} HTML。
   */
  function regionHtml(region, width, palette) {
    const bytes = region.end - region.start;
    const label = `${region.name}  ${size(bytes)}`;

    // 幅に合わせて、名前と大きさ、名前だけ、何も出さない、のどれかにする（1 文字の幅はおよその値）。
    let text = "";
    if (width > label.length * 6.5 + 8) {
      text = label;
    } else if (width > region.name.length * 7 + 8) {
      text = region.name;
    }
    const range = `${hex(region.start, 5)}〜${hex(region.end - 1, 5)}`;
    const amount = `${bytes.toString(16).toUpperCase()}h = ${bytes.toLocaleString()} ${L("バイト", "bytes")}`;
    const title = `${escaped(region.name)}\n${range}  (${amount})`;
    return `<div class="seg ${region.kind}" data-width="${width}" data-color="${palette[region.kind]}" data-start="${region.start}" title="${title}">${escaped(text)}</div>`;
  }

  /**
   * 帯、両端のアドレス、凡例を書く。区画がなければ隠す。
   * @param {HTMLElement} box 書く要素。
   * @param {string} title 帯の上に出す名前。
   * @param {any[]} regions 区画（name、kind、start、end）。番地の順。
   */
  function renderMap(box, title, regions) {
    if (!regions.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    /** @type {any} 区画の種類ごとの色。 */
    const palette = dark() ? COLORS.dark : COLORS.light;
    const total = Math.max(100, box.clientWidth - 2);
    const pixelWidths = widths(regions, total);
    const parts = regions.map((region, i) => regionHtml(region, pixelWidths[i], palette)).join("");

    // 凡例は、ある種類だけを決まった順に出す。
    const kinds = ORDER.filter(kind => regions.some(region => region.kind === kind));
    const legend = kinds
      .map(kind => `<span><i data-color="${palette[kind]}"></i>${/** @type {any} */ (KIND_NAMES)[kind]}</span>`)
      .join("");
    const firstAddress = hex(regions[0].start, 5);
    const lastAddress = hex(regions[regions.length - 1].end - 1, 5);
    box.innerHTML =
      `<div class="maptitle">${title}</div><div class="bar">${parts}</div>` +
      `<div class="ends"><span>${firstAddress}</span><span class="marker"></span><span>${lastAddress}</span></div>` +
      `<div class="legend">${legend}</div>`;

    // ページの CSP は style="" を許さないので、色と幅はここで入れる。
    for (const element of /** @type {NodeListOf<HTMLElement>} */ (box.querySelectorAll("[data-color]"))) {
      element.style.backgroundColor = element.dataset.color ?? "";
      if (element.dataset.width) element.style.width = `${element.dataset.width}px`;
    }

    // 印を置く位置を決めるのに、markMaps が使う。
    box.dataset.regions = JSON.stringify(regions.map((region, i) => [region.start, region.end, pixelWidths[i]]));
    for (const seg of box.querySelectorAll(".seg")) {
      seg.addEventListener("click", () => jump(Number(/** @type {HTMLElement} */ (seg).dataset.start)));
    }
  }

  /** 地図に、カーソル（なければ見えている先頭）のアドレスの印を出す。地図の外なら隠す。 */
  function markMaps() {
    const at = caret >= 0 ? caret : topAddress();
    for (const box of [$("internalMap"), $("cardMap")]) {
      const marker = /** @type {HTMLElement | null} */ (box.querySelector(".marker"));
      if (!marker || !box.dataset.regions) continue;
      let x = 0;
      let found = -1;
      for (const [start, end, width] of JSON.parse(box.dataset.regions)) {
        if (at >= start && at < end) {
          found = x + (width * (at - start)) / Math.max(1, end - start);
          break;
        }
        x += width;
      }
      marker.style.display = found < 0 ? "none" : "block";
      marker.style.left = `${found}px`;
    }
  }

  // ---- CPU：レジスタ、状態、フラグ、内部 RAM ----
  /** 内部 RAM の ECh〜FFh にある、ポインタとポートの名前とアドレス。 */
  const PORTS = [
    ["BP", 0xec],
    ["PX", 0xed],
    ["PY", 0xee],
    ["AMC", 0xef],
    ["KOL", 0xf0],
    ["KOH", 0xf1],
    ["KI", 0xf2],
    ["EOL", 0xf3],
    ["EOH", 0xf4],
    ["EIL", 0xf5],
    ["EIH", 0xf6],
    ["UCR", 0xf7],
    ["USR", 0xf8],
    ["RXD", 0xf9],
    ["TXD", 0xfa],
    ["IMR", 0xfb],
    ["ISR", 0xfc],
    ["SCR", 0xfd],
    ["LCC", 0xfe],
    ["SSR", 0xff],
  ];

  /**
   * レジスタの欄を書き直す。書き換えている途中は触らない。
   * @param {any} values レジスタ（registers）。
   */
  function renderRegisters(values) {
    if (editingRegister) return;
    const cells = [
      ["A", hex(values.A, 2)],
      ["B", hex(values.BA >> 8, 2)],
      ["BA", hex(values.BA, 4)],
      ["I", hex(values.I, 4)],
      ["IL", hex(values.IL, 2)],
      ["IH", hex(values.I >> 8, 2)],
      ["F", hex(values.F, 2)],
      ["PC", hex(values.P, 5)],
      ["X", hex(values.X, 5)],
      ["Y", hex(values.Y, 5)],
      ["U", hex(values.U, 5)],
      ["S", hex(values.S, 5)],
    ];
    const title = stopped ? ` title="${L("ダブルクリックで書き換え", "Double-click to change")}"` : "";
    const html = cells
      .map(([name, value]) => `<div class="tile" data-reg="${name}"${title}><span>${name}</span><b>${value}</b></div>`)
      .join("");
    if (html === shownRegisters) return;
    shownRegisters = html;
    $("registers").innerHTML = html;
  }

  /**
   * 本体の状態の、表示する言葉と CSS のクラス。
   * @param {any} values レジスタ（fault、off、halt を使う）。
   * @param {boolean} running 本体が動いているか。
   * @returns {[string, string]} [言葉, クラス]。
   */
  function stateOf(values, running) {
    if (values.fault) return [L("エラー停止", "Fault"), "fault"];
    if (values.off) return [L("電源OFF", "Power OFF"), "off"];
    if (!running) return [L("停止中", "Stopped"), "stopped"];
    if (values.halt) return ["HALT", "halt"];
    return [L("実行中", "Running"), "run"];
  }

  /**
   * 内部 RAM の 1 バイトの HTML を作る。
   * @param {number} at アドレス（0〜255）。
   * @param {number} value 値。
   * @returns {string} HTML。上の桁だけ入力した所は、その桁と _。
   */
  function imemByteHtml(at, value) {
    const isCaret = at === imemCaret;
    const text = isCaret && imemNibble ? hex(imemHigh, 1) + "_" : hex(value, 2);
    return `<span class="b${at < IMEM_EDIT_END ? "" : " none"}${isCaret ? " caret" : ""}" data-i="${at}">${text}</span>`;
  }

  /**
   * 内部 RAM の欄を書き直す。上にポインタとポートを 4 つずつ、下に 16 バイトずつの一覧を出す。
   * @param {Uint8Array} imem 内部 RAM の 256 バイト。
   */
  function renderImem(imem) {
    const lines = [];
    for (let first = 0; first < PORTS.length; first += 4) {
      lines.push(
        PORTS.slice(first, first + 4)
          .map(([name, at]) => `${String(name).padEnd(3)} ${hex(Number(at), 2)}=${hex(imem[Number(at)], 2)}`)
          .join("  "),
      );
    }
    lines.push("");
    for (let row = 0; row < 256; row += 16) {
      const values = [...imem.subarray(row, row + 16)].map((value, column) => imemByteHtml(row + column, value));
      lines.push(`${hex(row, 2)}  ${values.join(" ")}`);
    }
    const html = lines.join("\n");
    if (html !== shownImem) {
      shownImem = html;
      $("imem").innerHTML = html;
    }
    lastImem = imem;
  }

  /**
   * レジスタ、状態、フラグ、内部 RAM を書き直す。
   * @param {any} values レジスタ（registers）。
   * @param {Uint8Array} imem 内部 RAM の 256 バイト。
   * @param {boolean} running 本体が動いているか。
   */
  function renderCpu(values, imem, running) {
    stopped = !running;
    renderRegisters(values);
    const [text, className] = stateOf(values, running);
    $("badge").textContent = text;
    $("badge").className = "badge " + className;
    $("cycles").textContent = L(
      `サイクル ${Number(values.cycles).toLocaleString()}`,
      `Cycles ${Number(values.cycles).toLocaleString()}`,
    );
    // F の下の 2 ビットがキャリーとゼロ。
    $("flagC").classList.toggle("on", (values.F & 1) !== 0);
    $("flagZ").classList.toggle("on", (values.F & 2) !== 0);
    renderImem(imem);
  }

  // ---- 書き換え（止めているあいだ）：レジスタはダブルクリック、内部 RAM はバイトを押して入力 ----
  /** 内部 RAM の、書き換えてよい範囲の終わり。EFh の AMC と F0h からの I/O は、書くと動作が変わる。 */
  const IMEM_EDIT_END = 0xef;
  /** 本体が止まっているか（書き換えてよいか）。 */
  let stopped = false;
  /** レジスタを書き換えている途中か。 */
  let editingRegister = false;
  /** レジスタの欄に今出ている HTML（同じなら書き直さない。ダブルクリックを途中で切らないため）。 */
  let shownRegisters = "";
  /** 内部 RAM の欄に今出ている HTML。 */
  let shownImem = "";
  /** 内部 RAM のカーソルのアドレス。なければ -1。 */
  let imemCaret = -1;
  /** 内部 RAM のカーソルで次に入力する桁（0 なら上、1 なら下）。 */
  let imemNibble = 0;
  /** 先に入力した上の桁（0〜15）。 */
  let imemHigh = 0;

  /**
   * 最後に読んだ内部 RAM。
   * @type {Uint8Array}
   */
  let lastImem = new Uint8Array(256);

  /** 止めているときだけ書き換えられることを知らせる。 */
  const whileStopped = () =>
    note(
      L(
        "レジスタと内部 RAM は、止めているときに書き換えられます。",
        "Registers and internal RAM can be changed while stopped.",
      ),
    );
  $("registers").addEventListener("dblclick", e => {
    const tile = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest(".tile"));
    if (!tile || editingRegister) return;
    if (!stopped) {
      whileStopped();
      return;
    }

    // 値の所に入力欄を出す。
    const cell = /** @type {HTMLElement} */ (tile.querySelector("b"));
    const before = cell.textContent ?? "";
    editingRegister = true;
    const input = document.createElement("input");
    input.className = "regvalue";
    input.spellcheck = false;
    input.value = before;
    cell.textContent = "";
    cell.appendChild(input);
    input.focus();
    input.select();
    let done = false;

    /**
     * 書き換えの欄を閉じる（2 回目からは何もしない）。
     * @param {boolean} set 入力した値に書き換えるなら true、やめるなら false。
     */
    const finish = set => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      editingRegister = false;
      shownRegisters = "";
      cell.textContent = before;
      // レジスタは 16 進で出しているので、入力も 16 進とみなす。
      if (set && text && text !== before) {
        vscode.postMessage({
          type: "register",
          name: tile.dataset.reg,
          text: /^[0-9A-Fa-f]+$/.test(text) ? "$" + text : text,
        });
      }
    };
    input.addEventListener("keydown", event => {
      // 日本語の変換中の Enter と Esc は、IME が使う。
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(false));
  });

  for (const [id, name] of [
    ["flagC", "C"],
    ["flagZ", "Z"],
  ]) {
    $(id).addEventListener("dblclick", () => {
      if (!stopped) {
        whileStopped();
        return;
      }
      vscode.postMessage({ type: "register", name, text: $(id).classList.contains("on") ? "0" : "1" });
    });
  }

  /** カーソルが動いたとき、最後に読んだ値のまま書き直す。 */
  function drawImem() {
    if (registers) renderCpu(registers, lastImem, !stopped);
  }

  $("imem").addEventListener("mousedown", e => {
    const at = /** @type {HTMLElement} */ (e.target).dataset.i;
    if (at === undefined) return;
    e.preventDefault();
    imemCaret = Number(at);
    imemNibble = 0;
    $("imem").focus();
    drawImem();
  });

  $("imem").addEventListener("blur", () => {
    imemCaret = -1;
    imemNibble = 0;
    drawImem();
  });

  $("imem").addEventListener("keydown", e => {
    if (imemCaret < 0) return;
    const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -16, ArrowDown: 16 }[e.key];
    if (move !== undefined) {
      e.preventDefault();
      imemCaret = Math.max(0, Math.min(255, imemCaret + move));
      imemNibble = 0;
      drawImem();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || !/^[0-9a-fA-F]$/.test(e.key)) return;
    e.preventDefault();
    if (!stopped) {
      whileStopped();
      return;
    }
    if (imemCaret >= IMEM_EDIT_END) {
      note(
        L(
          "内部 RAM は 00h〜EEh だけ書き換えられます（EFh の AMC と F0h からの I/O は書くと動作が変わるため）。",
          "Only internal RAM 00h-EEh can be changed (the AMC at EFh and the I/O from F0h act when written).",
        ),
      );
      return;
    }
    const digit = parseInt(e.key, 16);
    if (imemNibble === 0) {
      imemHigh = digit;
      imemNibble = 1;
      drawImem();
      return;
    }
    vscode.postMessage({ type: "imem", address: imemCaret, value: (imemHigh << 4) | digit });
    imemNibble = 0;
    imemCaret = Math.min(255, imemCaret + 1);
    drawImem();
  });

  // ---- 拡張とのやり取り ----
  /** 自動更新の回数。 */
  let ticks = 0;
  /** 最初の値を受け取ったか。 */
  let opened = false;

  /**
   * 見えている範囲のメモリ、レジスタ、内部 RAM を頼む。つながっていなければ何もしない。
   * @param {boolean} withLayout 地図の区画も読み直すか（時間がかかるので、毎回は頼まない）。
   */
  function request(withLayout) {
    if (!attached) return;
    vscode.postMessage({
      type: "refresh",
      address: topAddress(),
      length: Math.min(MEMORY_END - topAddress(), visibleRows() * columns),
      layout: withLayout,
    });
  }

  /**
   * 下の欄に知らせを出す。
   * @param {string} text 出す文。
   */
  function note(text) {
    $("note").textContent = text;
  }

  /**
   * 内蔵 RAM の地図の名前。
   * @returns {string} 表示する名前。
   */
  const internalTitle = () => L(`内蔵 RAM ${info.internalKB}KB`, `Internal RAM ${info.internalKB}KB`);

  /**
   * RAM カードの地図の名前。
   * @returns {string} 表示する名前。
   */
  const cardTitle = () => L(`RAM カード ${info.cardKB}KB`, `RAM card ${info.cardKB}KB`);
  window.addEventListener("message", event => {
    const message = event.data;
    switch (message.type) {
      case "machine":
        showMachine(message.attached);
        break;
      case "snapshot":
        showSnapshot(message);
        break;
      case "changed":
        request(false);
        break;
      case "note":
        note(message.text);
        break;
      case "jump":
        jump(message.address);
        break;
    }
  });

  /**
   * 本体につながったか、離れたかを受け取る。つながったら、全部を読む。
   * @param {boolean} isAttached つながっているか。
   */
  function showMachine(isAttached) {
    attached = isAttached;
    if (attached) {
      request(true);
      return;
    }
    $("badge").textContent = L("マシンなし", "No machine");
    $("badge").className = "badge off";
    note(
      L(
        "エミュレータのパネルかデバッグでマシンを動かすと、ここに表示します。",
        "Start a machine in the emulator panel or by debugging, and it shows here.",
      ),
    );
  }

  /**
   * base64 をバイト列に戻す。
   * @param {string} base64 base64 の文字列。
   * @returns {Uint8Array} バイト列。
   */
  const bytesOf = base64 => Uint8Array.from(atob(base64), char => char.charCodeAt(0));

  /**
   * 読んだ値を受け取り、画面の全部に出す。
   * @param {any} message snapshot のメッセージ（info、registers、memory、imem、running と、頼んだときだけ layout）。
   */
  function showSnapshot(message) {
    info = message.info;
    registers = message.registers;
    memory = { address: message.memory.address, data: bytesOf(message.memory.data) };
    renderCpu(message.registers, bytesOf(message.imem), message.running);
    if (message.layout) {
      layout = message.layout;
      renderMap($("internalMap"), internalTitle(), layout?.internal ?? []);
      renderMap($("cardMap"), cardTitle(), layout?.card ?? []);
    }
    // 最初は、下にあるミラーではなく、本体の RAM の先頭を出す（エミュレータと同じ）。
    if (!opened) {
      opened = true;
      jump(RAM_END - info.internalKB * 1024);
      return;
    }
    renderHex();
  }

  // ---- 上の操作の列 ----
  for (const button of document.querySelectorAll("[data-jump]")) {
    button.addEventListener("click", () => {
      const target = /** @type {HTMLElement} */ (button).dataset.jump;
      if (target === "internal") {
        jump(RAM_END - info.internalKB * 1024);
      } else if (target === "card") {
        jump(CARD_START);
      } else if (target === "rom") {
        jump(RAM_END);
      } else if (registers) {
        // ほかは、レジスタの名前。その値のアドレスへ移る。
        jump(registers[/** @type {string} */ (target)]);
      }
    });
  }

  /** アドレスの欄。 */
  const address = /** @type {HTMLInputElement} */ ($("address"));
  address.addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    // 16 進の印（&H、0x、$、&）は、あってもなくてもよい。
    const value = parseInt(address.value.trim().replace(/^(&H|0x|\$|&)/i, ""), 16);
    if (!Number.isNaN(value)) jump(value);
  });

  $("refresh").addEventListener("click", () => request(true));
  $("load").addEventListener("click", () =>
    vscode.postMessage({ type: "bin", save: false, address: caret >= 0 ? caret : topAddress() }),
  );
  $("save").addEventListener("click", () =>
    vscode.postMessage({ type: "bin", save: true, address: caret >= 0 ? caret : topAddress() }),
  );
  /** 1 行のバイト数を選ぶ欄。 */
  const columnBox = /** @type {HTMLSelectElement} */ ($("columns"));
  columnBox.value = String(columns);
  columnBox.addEventListener("change", () => {
    const keep = caret >= 0 ? caret : topAddress();
    columns = Number(columnBox.value) === 8 ? 8 : 16;
    saved.columns = columns;
    vscode.setState(saved);
    layoutHex();
    jump(keep);
  });

  /** 「自動更新」のチェック。 */
  const live = /** @type {HTMLInputElement} */ ($("live"));

  // 自動更新：0.25 秒ごとに読み、4 回に 1 回は地図も読み直す。
  setInterval(() => {
    if (!live.checked || !attached) return;
    ticks++;
    request(ticks % 4 === 0);
  }, 250);
  window.addEventListener("resize", () => {
    renderHex();
    if (layout) {
      renderMap($("internalMap"), internalTitle(), layout.internal);
      renderMap($("cardMap"), cardTitle(), layout.card);
    }
  });

  layoutHex();
  renderHex();
  vscode.postMessage({ type: "ready" });
})();
