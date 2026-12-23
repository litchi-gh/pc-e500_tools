// @ts-check
// エミュレータのパネルのページ（src/emu/panel.ts が開く）。本体、液晶、キーを canvas に描き、キー操作を拡張に送る。
// ケース、ガラス、表示シンボル、キーの描き方は、PC-E500 エミュレータ（Emulator/src/avalonia/PocketView.cs と
// src/ui/PocketLayout.cs、LcdGlass.cs、LcdMotion.cs）と同じ。位置、大きさ、色は実機の写真で測った値で、高さ 400 の
// 仮想の座標で描く（PC-E500 の形のケースは幅 775、PC-E650 の形のケースは左上が (14.5, -9) で幅 809）。
(function () {
  /** ページの言葉が英語か（拡張が <html lang> に入れる）。ケースの刻印は、どちらの言葉でも実機のまま。 */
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
  /** パネルを隠しても残す設定（表示の種類、リアル表示、残像、開いているグループなど）。 */
  const saved = vscode.getState() ?? {};

  /**
   * 色。赤、緑、青の順で、それぞれ 0〜255。
   * @typedef {number[]} RGB
   */

  /**
   * 四角の範囲。x と y は左上、w は幅、h は高さ。
   * @typedef {{ x: number, y: number, w: number, h: number }} Box
   */

  /**
   * 本体のキー 1 つ（PocketLayout.Key）。
   * @typedef {object} Key
   * @property {string} id キーの名前（拡張に送る名前）。
   * @property {string} label キートップの文字。
   * @property {number} x 左端（仮想の座標）。
   * @property {number} y 上端（仮想の座標）。
   * @property {number} w 幅。
   * @property {number} h 高さ（手前の側面まで）。
   * @property {string} shift キーの上の SHIFT の印字。
   * @property {string} extra キーの上の別の印字（PF キーの機能名、数字キーの x→M など）。
   * @property {number} style 形と色の種類（STYLE のどれか）。
   * @property {string} lower キーの右下の印字（かなの句読点）。
   * @property {string} minor キートップの文字の右に小さく添える BASIC の文字（÷ の / など）。
   */

  /**
   * 機種ごとの見た目（PocketLayout.Look）：ケースの形、色、刻印、印字の違い。
   * @typedef {object} Look
   * @property {string} model 型番。
   * @property {boolean} wide ふたの付く PC-E650 の形のケースか。
   * @property {RGB} body ケースの色（上）。
   * @property {RGB} bodyLow ケースの色（下）。
   * @property {RGB} bezel 液晶の枠の色。
   * @property {RGB | null} bezelLines 液晶の枠の左右の横線の色（線がなければ null）。
   * @property {RGB} letter 文字キーと SPACE の色。
   * @property {RGB} pf PF キーの色。
   * @property {RGB} small 機能のキー（↕、OFF、ON、STO、RCL、CTRL、CAPS、カナ、矢印、ENTER）の色。
   * @property {RGB} fn 関数キー（hyp 〜 )）の色。
   * @property {RGB} num 数字キーの色。
   * @property {RGB} name 型番などの刻印の色。
   * @property {RGB} legend 文字キーの上の SHIFT の印字の色。
   * @property {RGB} function CAL、AER、ANS、P↔NP、DRG の印字の色。
   * @property {RGB} pfLabel PF キーの上の機能名の色。
   * @property {RGB} numLegend 数字キーの上の印字（x→M、RM、M+）の色。
   * @property {RGB} marks BREAK、RESET、PLAY BACK、小文字などの白い印字と枠の色。
   * @property {boolean} colouredKeys MENU、BASIC、SHIFT、2ndF、C·CE のキー自体に色があるか（なければ文字に色がある）。
   * @property {string[]} functions PF キーの上の機能名（なければ空）。
   * @property {boolean} timer CTRL の上に「タイマー」があるか。
   * @property {boolean} english かなのない機種か（カナのキーが ANS で、かなの句読点と「小文字」がなく、G の上が \）。
   * @property {RGB} science 関数キーの上の印字（archyp、→DEC、π など）の色。
   * @property {RGB} green MENU と BASIC のキーの色（colouredKeys のとき）。
   * @property {RGB} gold SHIFT と 2ndF のキーの色（colouredKeys のとき）。
   * @property {RGB} red C·CE のキーの色（colouredKeys のとき）。
   */

  /** 液晶の横のドット数。 */
  const LCD_WIDTH = 240;
  /** 液晶の縦のドット数。 */
  const LCD_HEIGHT = 32;

  // ---- ケースの見た目（PocketLayout.Looks）。実機の写真で測った値 ----
  /** PF キーの上の機能名：日本語の機種。 */
  const JAPANESE = ["BASIC", "電卓", "行列", "統計", "エンジニア ソフトウェア"];
  /** PF キーの上の機能名：グラフのある機種（PC-1490U、PC-1490UII、PC-U6000）。 */
  const GRAPH = ["BASIC", "電卓", "行列", "統計", "グラフ"];
  /** PF キーの上の機能名：英語の機種（PC-E500S）。 */
  const ENGLISH = ["BASIC", "CAL", "MATRIX", "STAT", "ENG"];

  /**
   * 機種ごとの見た目。最初のもの（PC-E500）は、知らない型番のときにも使う。
   * @type {Look[]}
   */
  const LOOKS = [
    {
      model: "PC-E500",
      wide: false,
      body: [109, 113, 119],
      bodyLow: [97, 100, 105],
      bezel: [100, 97, 98],
      bezelLines: [165, 170, 176],
      letter: [36, 41, 51],
      pf: [92, 102, 118],
      small: [76, 91, 114],
      fn: [35, 41, 46],
      num: [32, 34, 39],
      name: [240, 242, 244],
      legend: [246, 236, 209],
      function: [225, 211, 193],
      pfLabel: [190, 255, 239],
      numLegend: [141, 161, 192],
      marks: [228, 228, 224],
      colouredKeys: true,
      functions: JAPANESE,
      timer: false,
      english: false,
      science: [242, 231, 199],
      green: [90, 184, 188],
      gold: [229, 218, 188],
      red: [233, 126, 132],
    },
    {
      model: "PC-E500BL(PJ)",
      wide: false,
      body: [125, 144, 177],
      bodyLow: [113, 131, 162],
      bezel: [84, 69, 66],
      bezelLines: [175, 185, 205],
      letter: [48, 48, 54],
      pf: [89, 88, 97],
      small: [82, 83, 97],
      fn: [33, 31, 40],
      num: [26, 28, 38],
      name: [240, 242, 246],
      legend: [106, 104, 113],
      function: [181, 174, 180],
      pfLabel: [204, 246, 231],
      numLegend: [144, 158, 182],
      marks: [228, 230, 236],
      colouredKeys: true,
      functions: JAPANESE,
      timer: false,
      english: false,
      science: [141, 132, 133],
      green: [111, 174, 160],
      gold: [240, 214, 173],
      red: [222, 112, 117],
    },
    {
      model: "PC-E550",
      wide: false,
      body: [226, 221, 206],
      bodyLow: [210, 205, 190],
      bezel: [159, 150, 154],
      bezelLines: [226, 223, 216],
      letter: [48, 42, 46],
      pf: [118, 112, 121],
      small: [116, 108, 116],
      fn: [106, 99, 102],
      num: [40, 35, 41],
      name: [34, 32, 30],
      legend: [28, 11, 5],
      function: [91, 61, 39],
      pfLabel: [52, 75, 85],
      numLegend: [83, 80, 95],
      marks: [62, 57, 52],
      colouredKeys: true,
      functions: JAPANESE,
      timer: false,
      english: false,
      science: [26, 9, 2],
      green: [64, 124, 103],
      gold: [207, 178, 144],
      red: [206, 85, 91],
    },
    {
      model: "PC-1480U",
      wide: false,
      body: [116, 113, 124],
      bodyLow: [106, 103, 113],
      bezel: [85, 72, 69],
      bezelLines: [170, 172, 180],
      letter: [48, 45, 50],
      pf: [188, 195, 215],
      small: [179, 184, 200],
      fn: [175, 182, 200],
      num: [28, 26, 33],
      name: [240, 240, 244],
      legend: [254, 226, 195],
      function: [228, 206, 193],
      pfLabel: [150, 255, 239],
      numLegend: [144, 161, 201],
      marks: [228, 228, 230],
      colouredKeys: true,
      functions: [],
      timer: true,
      english: false,
      science: [255, 226, 198],
      green: [100, 173, 164],
      gold: [247, 222, 190],
      red: [232, 122, 134],
    },
    {
      model: "PC-1490U",
      wide: false,
      body: [56, 58, 71],
      bodyLow: [48, 48, 59],
      bezel: [99, 100, 115],
      bezelLines: [152, 156, 166],
      letter: [46, 51, 64],
      pf: [130, 151, 182],
      small: [120, 138, 168],
      fn: [122, 143, 173],
      num: [31, 36, 46],
      name: [236, 238, 242],
      legend: [246, 233, 201],
      function: [241, 223, 194],
      pfLabel: [177, 255, 230],
      numLegend: [209, 233, 255],
      marks: [226, 226, 226],
      colouredKeys: true,
      functions: GRAPH,
      timer: true,
      english: false,
      science: [255, 242, 210],
      green: [94, 195, 192],
      gold: [248, 238, 207],
      red: [239, 137, 151],
    },
    {
      model: "PC-1490UII",
      wide: false,
      body: [80, 86, 97],
      bodyLow: [70, 76, 87],
      bezel: [95, 94, 102],
      bezelLines: [160, 165, 172],
      letter: [56, 64, 74],
      pf: [130, 148, 174],
      small: [118, 136, 162],
      fn: [112, 126, 145],
      num: [28, 34, 42],
      name: [238, 240, 242],
      legend: [255, 240, 198],
      function: [255, 243, 198],
      pfLabel: [180, 254, 255],
      numLegend: [186, 200, 208],
      marks: [228, 228, 226],
      colouredKeys: true,
      functions: GRAPH,
      timer: true,
      english: false,
      science: [255, 247, 201],
      green: [101, 194, 189],
      gold: [238, 228, 198],
      red: [220, 124, 132],
    },
    {
      model: "PC-E500S",
      wide: true,
      body: [142, 137, 132],
      bodyLow: [130, 125, 120],
      bezel: [53, 48, 45],
      bezelLines: null,
      letter: [114, 110, 105],
      pf: [146, 140, 135],
      small: [150, 146, 140],
      fn: [158, 149, 140],
      num: [120, 112, 107],
      name: [238, 238, 236],
      legend: [231, 203, 138],
      function: [233, 212, 171],
      pfLabel: [180, 255, 225],
      numLegend: [198, 239, 255],
      marks: [234, 234, 230],
      colouredKeys: false,
      functions: ENGLISH,
      timer: false,
      english: true,
      science: [240, 207, 133],
      green: [92, 180, 169],
      gold: [238, 218, 186],
      red: [225, 120, 127],
    },
    {
      model: "PC-E650",
      wide: true,
      body: [111, 117, 122],
      bodyLow: [101, 106, 111],
      bezel: [114, 114, 115],
      bezelLines: null,
      letter: [92, 100, 104],
      pf: [140, 152, 160],
      small: [121, 129, 129],
      fn: [132, 138, 136],
      num: [86, 90, 88],
      name: [236, 238, 238],
      legend: [237, 219, 168],
      function: [224, 203, 158],
      pfLabel: [188, 255, 248],
      numLegend: [164, 219, 255],
      marks: [228, 228, 224],
      colouredKeys: false,
      functions: JAPANESE,
      timer: false,
      english: false,
      science: [230, 216, 166],
      green: [92, 180, 169],
      gold: [238, 218, 186],
      red: [225, 120, 127],
    },
    {
      model: "PC-U6000",
      wide: true,
      body: [150, 148, 153],
      bodyLow: [138, 136, 141],
      bezel: [112, 98, 93],
      bezelLines: null,
      letter: [80, 74, 70],
      pf: [128, 120, 118],
      small: [114, 104, 103],
      fn: [83, 77, 74],
      num: [37, 30, 28],
      name: [240, 240, 240],
      legend: [190, 180, 158],
      function: [251, 233, 199],
      pfLabel: [199, 255, 238],
      numLegend: [163, 190, 222],
      marks: [236, 236, 232],
      colouredKeys: false,
      functions: GRAPH,
      timer: true,
      english: false,
      science: [210, 193, 170],
      green: [92, 180, 169],
      gold: [238, 218, 186],
      red: [225, 120, 127],
    },
  ];

  /**
   * 型番の見た目を返す。
   * @param {string} model 型番（PC-E500 など）。
   * @returns {Look} その機種の見た目。知らない型番なら PC-E500。
   */
  const lookOf = model => LOOKS.find(candidate => candidate.model === model) ?? LOOKS[0];

  // ---- キー（PocketLayout.Builder）。位置は PC-E550 と PC-E500S の写真で測った値 ----

  /**
   * どの機種でも同じ、キーに添える印字。[キーの右下のかなの句読点, キートップの文字の右に小さく添える BASIC の文字]。
   * @type {Record<string, string[]>}
   */
  const MARKS = {
    "(": ["「", ""],
    ")": ["」", ""],
    ",": ["、", ""],
    ".": ["。", ""],
    "+": ["・", ""],
    "/": ["", "/"],
    "*": ["", "*"],
  };

  /** キーの形と色の種類（Key の style）。 */
  const STYLE = {
    /** 文字キーと SPACE。 */
    LETTER: 0,
    /** PF キー。 */
    PF: 1,
    /** SHIFT と 2ndF（金色）。 */
    SHIFT: 2,
    /** MENU と BASIC（緑）。 */
    MENU: 3,
    /** ENTER（下が広い L の形）。 */
    ENTER: 4,
    /** C·CE（赤）。 */
    CLEAR: 5,
    /** 数字キー。 */
    NUMBER: 6,
    /** RESET 穴。 */
    RESET: 7,
    /** 機能のキー（↕、OFF、ON、STO、RCL、CTRL、CAPS、カナ、矢印）。 */
    SMALL: 8,
    /** 関数キー（hyp 〜 )）。 */
    SCIENCE: 9,
  };

  /** いちばん上の文字の段のキー。 */
  const TOP_ROW = "QWERTYUIOP";
  /** Q〜P の上の SHIFT の印字。 */
  const TOP_SHIFTS = ["!", '"', "#", "$", "%", "&", "'", "<", ">", "@"];
  /** 真ん中の文字の段のキー（上の印字は homeShifts）。 */
  const HOME_ROW = "ASDFGHJKL";
  /** いちばん下の文字の段のキー。 */
  const BOTTOM_ROW = "ZXCVBNM,;";
  /** Z〜; の上の SHIFT の印字。実機の M の上には印字がない。 */
  const BOTTOM_SHIFTS = ["", "", "", "", "", "", "", "?", ":"];

  /** 関数キーの名前（3 段 × 6 列）。 */
  const SCIENCE_KEYS = [
    ["HYP", "SIN", "COS", "TAN", "FSE", "C-CE"],
    ["HEX", "DEG", "LN", "LOG", "1/x", "STAT"],
    ["EXP", "^", "SQRT", "x²", "(", ")"],
  ];

  /** 関数キーのキートップの文字。 */
  const SCIENCE_LABELS = [
    ["hyp", "sin", "cos", "tan", "FSE", "C·CE"],
    ["→HEX", "→DEG", "ln", "log", "1/x", "↕"],
    ["EXP", "yˣ", "√", "x²", "(", ")"],
  ];

  /** 関数キーの上の印字。 */
  const SCIENCE_LEGENDS = [
    ["archyp", "sin⁻¹", "cos⁻¹", "tan⁻¹", "TAB", "CA"],
    ["→DEC", "→D.MS", "eˣ", "10ˣ", "→rθ", "TITLE"],
    ["π", "x√y", "³√", "%", "→xy", "n!"],
  ];

  /** 数字キーの名前（4 段 × 5 列）。 */
  const NUMBER_KEYS = [
    ["7", "8", "9", "/", "DEL"],
    ["4", "5", "6", "*", "BS"],
    ["1", "2", "3", "-", "INS"],
    ["0", "+/-", ".", "+", "="],
  ];

  /** 数字キーのキートップの文字。 */
  const NUMBER_LABELS = [
    ["7", "8", "9", "÷", "DEL"],
    ["4", "5", "6", "×", "BS"],
    ["1", "2", "3", "−", "INS"],
    ["0", "+/−", "•", "+", "="],
  ];

  /** 数字キーの右端の列の上の印字（段の順）。 */
  const MEMORY_LEGENDS = ["x→M", "RM", "M+", ""];

  /**
   * キーを 1 つ一覧に加える関数（buildKeys が作る）。
   * @callback AddKey
   * @param {string} id キーの名前（拡張に送る名前）。
   * @param {string} label キートップの文字。
   * @param {number} x 左端（仮想の座標）。
   * @param {number} y 上端（仮想の座標）。
   * @param {number} w 幅。
   * @param {number} h 高さ（手前の側面まで）。
   * @param {string} [shift] キーの上の SHIFT の印字。
   * @param {string} [extra] キーの上の別の印字。
   * @param {number} [style] 形と色の種類（STYLE のどれか。なければ文字キー）。
   * @returns {void}
   */

  /**
   * 等間隔に並ぶキーの位置。x と y は最初のキーの左上、pitchX と pitchY は隣のキーまでの間隔、w と h はキーの大きさ。
   * @typedef {{ x: number, y: number, pitchX: number, pitchY: number, w: number, h: number }} Grid
   */

  /**
   * 機種のキーの一覧を作る。
   * @param {Look} look 機種の見た目（ケースの形と、印字の違いに使う）。
   * @returns {Key[]} 新しいキーの一覧（描く順）。RESET 穴を含む。
   */
  function buildKeys(look) {
    /** @type {Key[]} */
    const keys = [];

    /**
     * キーを 1 つ一覧に加える。右下のかなの句読点と、小さく添える BASIC の文字は MARKS から決まる。
     * @type {AddKey}
     */
    const add = (id, label, x, y, w, h, shift = "", extra = "", style = STYLE.LETTER) => {
      let [lower, minor] = MARKS[id] ?? ["", ""];
      if (look.english) lower = "";
      keys.push({ id, label, x, y, w, h, shift, extra, style, lower, minor });
    };
    if (look.wide) {
      placeWideKeys(add, look);
    } else {
      placeNarrowKeys(add, look);
    }
    return keys;
  }

  /**
   * PC-E500 の形のケースのキーを並べる（位置は PC-E550 の写真で測った値）。
   * @param {AddKey} add キーを加える関数。
   * @param {Look} look 機種の見た目。
   */
  function placeNarrowKeys(add, look) {
    // 左の端の列と、PF キーの段。
    add("TEXT", "↕", 25, 216, 27.5, 17, "", "", STYLE.SMALL);
    placeFunctionKeys(add, look, { x: 73.4, y: 216, pitchX: 77.65, pitchY: 0, w: 65.5, h: 16.5 });
    add("2ndF", "2ndF", 462.5, 214.5, 27, 17.5, "", "", STYLE.SHIFT);
    add("MENU", "MENU", 25, 250.5, 27.5, 18, "CAL", "", STYLE.MENU);
    add("BASIC", "BASIC", 25, 285.5, 27.5, 18.5, "AER", "", STYLE.MENU);
    add("RESET", "", 64, 288.4, 12.6, 12, "", "", STYLE.RESET);
    add("OFF", "OFF", 26.6, 320, 28, 20, "", "", STYLE.SMALL);
    add("ON/BRK", "ON", 67, 320, 26, 20, "BREAK", "", STYLE.SMALL);
    add("SHIFT", "SHIFT", 27.5, 356, 36.5, 19.6, "", "", STYLE.SHIFT);

    // 文字の 3 段は間隔がほぼ同じ。A は Q より 1/4 個分、Z は 3/4 個分だけ右にある。
    placeLetters(add, TOP_ROW, TOP_SHIFTS, { x: 73.4, y: 248, pitchX: 38.89, pitchY: 0, w: 28.2, h: 21 });
    placeLetters(add, HOME_ROW, homeShifts(look), { x: 83.75, y: 284, pitchX: 38.75, pitchY: 0, w: 28, h: 20.5 });
    placeLetters(add, BOTTOM_ROW, BOTTOM_SHIFTS, { x: 104.7, y: 320, pitchX: 38.8, pitchY: 0, w: 26.5, h: 20 });

    // 文字の右の列と、いちばん下の段。
    add("STO", "STO", 462.5, 248, 26.5, 20, "", "", STYLE.SMALL);
    add("RCL", "RCL", 453.75, 284, 35.25, 20, look.english ? "" : "ANS", "", STYLE.SMALL);
    add("ENTER", "↵", 454.7, 318.4, 35.3, 57.6, "P↔NP", "", STYLE.ENTER);
    placeLowerRow(add, look, 356, 19.6, 95.3, 35.7, 143.75, 182.8, 26.3);
    add("SPACE", "SPACE", 221, 355, 67, 20.5);
    add("DOWN", "↓", 299, 356, 26, 19.6, "", "", STYLE.SMALL);
    add("UP", "↑", 337.5, 356, 25.5, 19.6, "", "", STYLE.SMALL);
    add("LEFT", "◀", 376.6, 356, 26.4, 19.6, "", "", STYLE.SMALL);
    add("RIGHT", "▶", 415.6, 356, 25.4, 19.6, "", "", STYLE.SMALL);

    placeScienceKeys(add, { x: 512, y: 97, pitchX: 41.6, pitchY: 35.5, w: 29, h: 18 });
    placeNumberKeys(add, { x: 513.3, y: 219.3, pitchX: 50.15, pitchY: 43, w: 36, h: 26 });
  }

  /**
   * PC-E650 の形のケースのキーを並べる（位置は PC-E500S の写真で測った値）。
   * @param {AddKey} add キーを加える関数。
   * @param {Look} look 機種の見た目。
   */
  function placeWideKeys(add, look) {
    // 左の端の列と、PF キーの段。
    add("TEXT", "↕", 46, 205.5, 30, 15, "", "", STYLE.SMALL);
    placeFunctionKeys(add, look, { x: 97, y: 205.5, pitchX: 83.25, pitchY: 0, w: 69.5, h: 15 });
    add("2ndF", "2ndF", 512, 205.5, 28, 15, "", "", STYLE.SHIFT);
    add("MENU", "MENU", 46, 237.5, 30, 16.5, "CAL", "", STYLE.MENU);
    add("BASIC", "BASIC", 46, 271, 30, 17, "AER", "", STYLE.MENU);
    add("RESET", "", 83, 272, 14, 14, "", "", STYLE.RESET);
    add("OFF", "OFF", 44, 305.5, 30, 17.5, "", "", STYLE.SMALL);
    add("ON/BRK", "ON", 86, 305.5, 30, 17.5, "BREAK", "", STYLE.SMALL);
    add("SHIFT", "SHIFT", 44, 340, 39, 17.5, "", "", STYLE.SHIFT);

    // 文字の 3 段。
    placeLetters(add, TOP_ROW, TOP_SHIFTS, { x: 97.5, y: 238, pitchX: 41.5, pitchY: 0, w: 29, h: 16 });
    placeLetters(add, HOME_ROW, homeShifts(look), { x: 108, y: 271, pitchX: 41.6, pitchY: 0, w: 29, h: 17 });
    placeLetters(add, BOTTOM_ROW, BOTTOM_SHIFTS, { x: 128.5, y: 305.5, pitchX: 41.6, pitchY: 0, w: 29, h: 17.5 });

    // 文字の右の列と、いちばん下の段。
    add("STO", "STO", 512, 238, 28, 16, "", "", STYLE.SMALL);
    add("RCL", "RCL", 502.5, 271, 38.5, 17, look.english ? "" : "ANS", "", STYLE.SMALL);
    add("ENTER", "↵", 504, 305, 37, 51, "P↔NP", "", STYLE.ENTER);
    placeLowerRow(add, look, 340, 17.5, 119, 38.5, 170.5, 212, 29);
    add("SPACE", "SPACE", 253.5, 339, 70.5, 18);
    add("DOWN", "▼", 337, 339.5, 29, 17, "", "", STYLE.SMALL);
    add("UP", "▲", 379, 339.5, 28.5, 17, "", "", STYLE.SMALL);
    add("LEFT", "◀", 421, 339.5, 29, 17, "", "", STYLE.SMALL);
    add("RIGHT", "▶", 462, 339.5, 28.5, 17, "", "", STYLE.SMALL);

    placeScienceKeys(add, { x: 567.5, y: 99, pitchX: 39.3, pitchY: 32, w: 25.5, h: 14.5 });
    placeNumberKeys(add, { x: 570, y: 211.7, pitchX: 47.5, pitchY: 40.2, w: 32.5, h: 22.5 });
  }

  /**
   * A〜L の上の SHIFT の印字。
   * @param {Look} look 機種の見た目。
   * @returns {string[]} 印字。G の上は、かなのない機種なら \、ほかは ¥。
   */
  function homeShifts(look) {
    return ["[", "]", "{", "}", look.english ? "\\" : "¥", "¦", "~", "_", "^"];
  }

  /**
   * 文字キーの 1 段を加える。
   * @param {AddKey} add キーを加える関数。
   * @param {string} letters キーの文字（左から）。
   * @param {string[]} shifts キーの上の SHIFT の印字（左から）。
   * @param {Grid} grid 位置（縦の間隔は使わない）。
   */
  function placeLetters(add, letters, shifts, grid) {
    for (let i = 0; i < letters.length; i++) {
      add(letters[i], letters[i], grid.x + i * grid.pitchX, grid.y, grid.w, grid.h, shifts[i]);
    }
  }

  /**
   * PF1〜PF5 を加える。
   * @param {AddKey} add キーを加える関数。
   * @param {Look} look 機種の見た目（上に印字する機能名は、5 つそろっているときだけ使う）。
   * @param {Grid} grid 位置（縦の間隔は使わない）。
   */
  function placeFunctionKeys(add, look, grid) {
    const functions = look.functions.length === 5 ? look.functions : ["", "", "", "", ""];
    for (let i = 0; i < 5; i++) {
      const x = grid.x + i * grid.pitchX;
      add("F" + (i + 1), "PF" + (i + 1), x, grid.y, grid.w, grid.h, "", functions[i], STYLE.PF);
    }
  }

  /**
   * 左下の段（CTRL、CAPS、カナ）を加える。PC-E500S にはかながなく、カナの位置のキーは ANS になる。
   * @param {AddKey} add キーを加える関数。
   * @param {Look} look 機種の見た目。
   * @param {number} y 段の上端（仮想の座標）。
   * @param {number} h キーの高さ。
   * @param {number} ctrl CTRL の左端。
   * @param {number} ctrlW CTRL の幅。
   * @param {number} caps CAPS の左端。
   * @param {number} kana カナ（または ANS）の左端。
   * @param {number} w CAPS とカナの幅。
   */
  function placeLowerRow(add, look, y, h, ctrl, ctrlW, caps, kana, w) {
    add("CTRL", "CTRL", ctrl, y, ctrlW, h, look.timer ? "タイマー" : "", "", STYLE.SMALL);
    add("CAPS", "CAPS", caps, y, w, h, look.english ? "" : "小文字", "", STYLE.SMALL);
    if (look.english) {
      add("KANA", "ANS", kana, y, w, h, "", "", STYLE.SMALL);
    } else {
      add("KANA", "カナ", kana, y, w, h, "ー", "", STYLE.SMALL);
    }
  }

  /**
   * 関数キー（3 段 × 6 列）を加える。右上の C·CE だけは赤いキー。
   * @param {AddKey} add キーを加える関数。
   * @param {Grid} grid 位置。
   */
  function placeScienceKeys(add, grid) {
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 6; column++) {
        add(
          SCIENCE_KEYS[row][column],
          SCIENCE_LABELS[row][column],
          grid.x + column * grid.pitchX,
          grid.y + row * grid.pitchY,
          grid.w,
          grid.h,
          SCIENCE_LEGENDS[row][column],
          "",
          row === 0 && column === 5 ? STYLE.CLEAR : STYLE.SCIENCE,
        );
      }
    }
  }

  /**
   * 数字キー（4 段 × 5 列）を加える。「.」の上には DRG、右端の列の上にはメモリの印字が付く。
   * @param {AddKey} add キーを加える関数。
   * @param {Grid} grid 位置。
   */
  function placeNumberKeys(add, grid) {
    for (let row = 0; row < 4; row++) {
      for (let column = 0; column < 5; column++) {
        add(
          NUMBER_KEYS[row][column],
          NUMBER_LABELS[row][column],
          grid.x + column * grid.pitchX,
          grid.y + row * grid.pitchY,
          grid.w,
          grid.h,
          row === 3 && column === 2 ? "DRG" : "",
          column === 4 ? MEMORY_LEGENDS[row] : "",
          STYLE.NUMBER,
        );
      }
    }
  }

  // ---- Drawing helpers (Paint) ----

  /**
   * 色を CSS の書き方にする。
   * @param {RGB} colour 色。
   * @param {number} [alpha] 不透明度（0〜1）。1 以上なら不透明の rgb(...) にする。
   * @returns {string} rgb(...) か rgba(...)。
   */
  const css = (colour, alpha = 1) =>
    alpha >= 1
      ? `rgb(${colour[0]},${colour[1]},${colour[2]})`
      : `rgba(${colour[0]},${colour[1]},${colour[2]},${alpha})`;

  /**
   * 色を明るく（amount が正）、または暗く（負）する。
   * @param {RGB} colour 元の色。
   * @param {number} amount -1〜1。1 で白、-1 で黒、0 でそのまま。
   * @returns {RGB} 変えた色（0〜255 の整数）。
   */
  const shadeOf = (colour, amount) =>
    colour.map(channel =>
      Math.trunc(Math.max(0, Math.min(255, amount >= 0 ? channel + (255 - channel) * amount : channel * (1 + amount)))),
    );

  /**
   * 範囲の上から下へのグラデーションを作る。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} box グラデーションをかける範囲（上端が 0、下端が 1）。
   * @param {Array<[number, RGB]>} list 位置（0〜1）と色の組。
   * @returns {CanvasGradient} 作ったグラデーション。
   */
  function stops(g, box, list) {
    const gradient = g.createLinearGradient(0, box.y, 0, box.y + box.h);
    for (const [at, colour] of list) gradient.addColorStop(at, css(colour));
    return gradient;
  }

  /**
   * 角の丸い四角を、塗ってから縁取る。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string | CanvasGradient | null} fill 塗り（null なら塗らない）。
   * @param {Box} box 四角の範囲。
   * @param {number} radius 角の半径（負なら 0 とする）。
   * @param {[RGB, number] | null} [pen] 縁の線の色と太さ（null なら引かない）。
   */
  function rounded(g, fill, box, radius, pen = null) {
    g.beginPath();
    g.roundRect(box.x, box.y, box.w, box.h, Math.max(0, radius));
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    if (pen) {
      g.lineWidth = pen[1];
      g.strokeStyle = css(pen[0]);
      g.stroke();
    }
  }

  /**
   * 点を順に結ぶ折れ線を描く（閉じない）。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {RGB} colour 線の色。
   * @param {number} width 線の太さ。
   * @param {number[]} points 点の x と y を順に並べたもの（2 点以上）。
   */
  function lines(g, colour, width, points) {
    g.beginPath();
    g.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
    g.lineWidth = width;
    g.strokeStyle = css(colour);
    g.lineJoin = "miter";
    g.stroke();
  }

  /**
   * 塗った三角を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {RGB} colour 塗る色。
   * @param {number[]} points 3 つの頂点の x と y を順に並べたもの（6 個）。
   */
  function triangle(g, colour, points) {
    g.beginPath();
    g.moveTo(points[0], points[1]);
    g.lineTo(points[2], points[3]);
    g.lineTo(points[4], points[5]);
    g.closePath();
    g.fillStyle = css(colour);
    g.fill();
  }

  // 書体は、Windows にあるもの、Linux と macOS にあるものの順に並べる（エミュレータと同じ選び方）。
  /** 英数字の書体。 */
  const LATIN = 'Arial, "Liberation Sans", Helvetica, "Noto Sans", "DejaVu Sans", sans-serif';
  /** 日本語の字を含む文字の書体。 */
  const KANA = '"Yu Gothic UI", "Yu Gothic", "Noto Sans CJK JP", "Noto Sans JP", "Hiragino Sans", Meiryo, sans-serif';
  /** 数式の変数の字の書体。 */
  const SERIF = '"Times New Roman", "Liberation Serif", Times, "DejaVu Serif", "Noto Serif", serif';
  /** ENGINEER SOFTWARE の刻印の書体（Avant Garde のような、細い丸い書体）。 */
  const ROUND =
    '"Century Gothic", "URW Gothic", "URW Gothic L", "TeX Gyre Adventor", "Segoe UI Light", "Liberation Sans", sans-serif';
  /** この字で始まる文字は、数式の変数の書体（セリフの斜体）で描く。 */
  const MATH = "\u0001";
  /** この字で始まる文字は、細い丸い書体で描く。 */
  const ROUND_MARK = "\u0002";

  /**
   * 文字に使う書体を、canvas の font の書き方で返す。
   * 255 を超える字（θ と π を除く）があれば日本語の書体、なければ英数字の書体にする。
   * @param {string} text 描く文字（MATH か ROUND_MARK で始まれば、その書体）。
   * @param {boolean} bold 太字にするか（細い丸い書体は太字にしない）。
   * @param {number} size 文字の大きさ（px）。
   * @returns {string} canvas の font に入れる文字列。
   */
  function fontOf(text, bold, size) {
    const weight = bold ? "bold " : "";
    if (text.startsWith(MATH)) return `italic ${weight}${size}px ${SERIF}`;
    if (text.startsWith(ROUND_MARK)) return `${size}px ${ROUND}`;
    const japanese = [...text].some(c => c.charCodeAt(0) > 255 && c !== "θ" && c !== "π");
    return `${weight}${size}px ${japanese ? KANA : LATIN}`;
  }

  /**
   * 文字から書体の印（MATH、ROUND_MARK）を除く。
   * @param {string} text 描く文字。
   * @returns {string} 印を除いた文字。
   */
  const bare = text => (text.startsWith(MATH) || text.startsWith(ROUND_MARK) ? text.slice(1) : text);

  /**
   * 文字を 1 行描く。width を渡すと、その幅と高さ size×1.5 の箱の中央に置き、幅 width-3 に入らなければ縮める
   * （4 より小さくはしない）。渡さなければ (x, y) を左上にして、そのまま描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} text 描く文字（書体の印で始めてよい）。
   * @param {number} x 左端。
   * @param {number} y 上端。
   * @param {number} size 文字の大きさ。
   * @param {string} color 文字の色（CSS の書き方）。
   * @param {boolean} [bold] 太字にするか。
   * @param {number} [width] 収める幅（0 なら収めない）。
   */
  function textAt(g, text, x, y, size, color, bold = false, width = 0) {
    g.font = fontOf(text, bold, size);
    // 入らなければ、収まる大きさに縮めて組み直す。
    const measured = g.measureText(bare(text)).width;
    const actual = width > 0 && measured > width - 3 ? Math.max(4, (size * (width - 3)) / measured) : size;
    g.font = fontOf(text, bold, actual);
    g.fillStyle = color;
    const metrics = g.measureText(bare(text));
    // 書体の高さが分からなければ、Arial の割合を使う。
    const ascent = metrics.fontBoundingBoxAscent || actual * 0.905;
    const descent = metrics.fontBoundingBoxDescent || actual * 0.212;
    g.textBaseline = "alphabetic";
    if (width > 0) {
      g.textAlign = "center";
      g.fillText(bare(text), x + width / 2, y + (size * 1.5 - ascent - descent) / 2 + ascent);
    } else {
      g.textAlign = "left";
      g.fillText(bare(text), x, y + ascent);
    }
  }

  /**
   * 文字と太字の組ごとに測ったインクの大きさ（shapeOf が使い回す）。
   * @type {Map<string, {left: number, ink: number, cap: number}>}
   */
  const shapes = new Map();

  /**
   * 文字を 100px で組んだときの、インクの大きさを測る（一度測ったものは使い回す）。
   * @param {CanvasRenderingContext2D} g 測るのに使う canvas（状態は元に戻す）。
   * @param {string} text 描く文字（書体の印で始めてよい）。
   * @param {boolean} bold 太字にするか。
   * @returns {{left: number, ink: number, cap: number}} left は書き始めからインクの左端まで（左が正）、ink はインクの幅、
   *   cap は同じ書体の大文字 H の高さ（px）。
   */
  function shapeOf(g, text, bold) {
    const key = (bold ? "b" : "r") + text;
    let shape = shapes.get(key);
    if (!shape) {
      g.save();
      g.font = fontOf(text, bold, 100);
      g.textAlign = "left";
      g.textBaseline = "alphabetic";
      const metrics = g.measureText(bare(text));
      const capital = g.measureText("H");
      g.restore();
      shape = {
        left: metrics.actualBoundingBoxLeft,
        ink: metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight,
        cap: capital.actualBoundingBoxAscent,
      };
      shapes.set(key, shape);
    }
    return shape;
  }

  /**
   * 実機で測った範囲に、文字がぴったり収まるように描く。インクを left〜right に、大文字の高さを top〜bottom に
   * 合わせて、横と縦を別々に伸ばす。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} text 描く文字（書体の印で始めてよい）。
   * @param {number} left インクの左端。
   * @param {number} right インクの右端。
   * @param {number} top 大文字の上端。
   * @param {number} bottom 大文字の下端（ベースライン）。
   * @param {RGB} color 文字の色。
   * @param {boolean} [bold] 太字にするか。
   * @param {number} [grow] 字を太らせるために足す縁の太さ。範囲は変えない（0 なら足さない）。
   */
  function lettering(g, text, left, right, top, bottom, color, bold = true, grow = 0) {
    const shape = shapeOf(g, text, bold);
    if (shape.ink <= 0 || shape.cap <= 0) {
      // インクの大きさを測れないときは、大文字の高さを文字の大きさの 0.72 倍とみなして、だいたい同じ所に描く。
      const size = (bottom - top) / 0.72;
      textAt(g, text, left, (top + bottom) / 2 - size * 0.75, size, css(color), bold, right - left);
      return;
    }

    // 縁は外側にも広がるので、その分だけ範囲を狭める。
    const half = grow / 2;
    left += half;
    right -= half;
    top += half;
    bottom -= half;
    const scaleX = (right - left) / shape.ink;
    const scaleY = (bottom - top) / shape.cap;

    /**
     * 文字を、決めた位置と倍率で描く。
     * @param {CanvasRenderingContext2D} target 描く先（変換は呼ぶ側が元に戻す）。
     */
    const draw = target => {
      target.translate(left, top);
      target.scale(scaleX, scaleY);
      target.font = fontOf(text, bold, 100);
      target.textAlign = "left";
      target.textBaseline = "alphabetic";
      target.fillStyle = css(color);
      target.fillText(bare(text), shape.left, shape.cap);
      if (grow > 0) {
        target.lineWidth = (grow * 2) / (scaleX + scaleY);
        target.lineJoin = "round";
        target.strokeStyle = css(color);
        target.strokeText(bare(text), shape.left, shape.cap);
      }
    };

    // 縁を足さないとき、回転しているときは、そのまま描く。
    const transform = g.getTransform();
    if (grow <= 0 || transform.b !== 0 || transform.c !== 0) {
      g.save();
      draw(g);
      g.restore();
      return;
    }

    // 縁は画面の 1 ドットよりずっと細く、ブラウザーはこれを太く描きすぎる。8 倍の大きさで別に描き、縮めて置く。
    const OVERSAMPLE = 8;
    // 文字のまわりに 1 の余白を付けた範囲を、画面の画素に合わせる。
    const pixelLeft = Math.floor(transform.a * (left - half - 1) + transform.e);
    const pixelTop = Math.floor(transform.d * (top - half - 1) + transform.f);
    const pixelWidth = Math.ceil(transform.a * (right + half + 1) + transform.e) - pixelLeft;
    const pixelHeight = Math.ceil(transform.d * (bottom + half + 1) + transform.f) - pixelTop;
    if (pixelWidth <= 0 || pixelHeight <= 0) return;
    const big = document.createElement("canvas");
    big.width = pixelWidth * OVERSAMPLE;
    big.height = pixelHeight * OVERSAMPLE;
    const bigG = /** @type {CanvasRenderingContext2D} */ (big.getContext("2d"));
    bigG.setTransform(
      transform.a * OVERSAMPLE,
      0,
      0,
      transform.d * OVERSAMPLE,
      (transform.e - pixelLeft) * OVERSAMPLE,
      (transform.f - pixelTop) * OVERSAMPLE,
    );
    draw(bigG);
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(big, pixelLeft, pixelTop, pixelWidth, pixelHeight);
    g.restore();
  }

  /**
   * 文字のインクの幅を、大文字 H の高さを 1 として返す。
   * @param {CanvasRenderingContext2D} g 測るのに使う canvas。
   * @param {string} text 描く文字（書体の印で始めてよい）。
   * @param {boolean} bold 太字にするか。
   * @returns {number} 幅の比。測れなければ字数の 0.6 倍。
   */
  const inkWidth = (g, text, bold) => {
    const shape = shapeOf(g, text, bold);
    return shape.ink > 0 && shape.cap > 0 ? shape.ink / shape.cap : bare(text).length * 0.6;
  };

  /**
   * 文字を、(x, y) を中心に、大文字の高さ cap で描く。空の文字は描かない。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} text 描く文字（書体の印で始めてよい）。
   * @param {number} x 中心の横の位置。
   * @param {number} y 大文字の縦の中心。
   * @param {number} cap 大文字の高さ。
   * @param {RGB} color 文字の色。
   * @param {number} [squeeze] 横の倍率（1 なら書体のまま）。
   * @param {number} [most] 幅の上限。超えるなら縮めて収める。
   * @param {boolean} [bold] 太字にするか。
   */
  function label(g, text, x, y, cap, color, squeeze = 1, most = Infinity, bold = true) {
    if (!text) return;
    const width = Math.min(inkWidth(g, text, bold) * cap * squeeze, most);
    lettering(g, text, x - width / 2, x + width / 2, y - cap / 2, y + cap / 2, color, bold);
  }

  /** 小さく上げて描く字（上付きの字）。 */
  const RAISED = new Set(["⁻", "¹", "²", "³", "ˣ", "ʸ"]);

  /**
   * 上付きの字と、同じ形のふつうの字。
   * @type {Record<string, string>}
   */
  const PLAIN = { "⁻": "-", "¹": "1", "²": "2", "³": "3", ˣ: "x", ʸ: "y" };
  /** 変数を斜体で印字してあるもの（その中の英字、θ、π を斜体にする）。 */
  const MATH_TEXT = new Set(["eˣ", "10ˣ", "→rθ", "π", "x√y", "→xy", "n!", "1/x", "yˣ", "x²", "x→M"]);

  /**
   * 同じ書き方の、一続きの字。arrow は →（text は空）、raised は上付き、italic は数式の変数（text は MATH で始まる）。
   * @typedef {{text: string, raised: boolean, arrow: boolean, italic: boolean}} Run
   */

  /**
   * 印字を、同じ書き方の続きごとに分ける。上付きの字は、同じ形のふつうの字にする。
   * @param {string} text 印字する文字。
   * @param {boolean} math 英字、θ、π を数式の変数として斜体にするか。
   * @returns {Run[]} 左から順の続き。
   */
  function splitRuns(text, math) {
    /** @type {Run[]} */
    const runs = [];
    for (const c of text) {
      const arrow = c === "→";
      const raised = RAISED.has(c);
      const plain = PLAIN[c] ?? c;
      const italic = math && /\p{L}/u.test(plain);
      const last = runs[runs.length - 1];
      if (!arrow && last && !last.arrow && last.raised === raised && last.italic === italic) {
        last.text += plain;
      } else {
        runs.push({ text: arrow ? "" : plain, raised, arrow, italic });
      }
    }
    for (const run of runs) {
      if (run.italic) run.text = MATH + run.text;
    }
    return runs;
  }

  /**
   * キーの印字を、(x, y) を中心に、大文字の高さ cap で描く。→ は実機の太い矢印にし、上付きの字（⁻¹ ˣ ² ³）は小さく
   * 上げ、数式の変数は斜体にする。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} text 印字する文字。
   * @param {number} x 中心の横の位置。
   * @param {number} y 大文字の縦の中心。
   * @param {number} cap 大文字の高さ。
   * @param {RGB} color 文字の色。
   * @param {number} [squeeze] 横の倍率（斜体の字にはかけない）。
   * @param {number} [most] 幅の上限。超えるなら縮めて収める。
   * @param {boolean} [bold] 太字にするか。
   */
  function legendText(g, text, x, y, cap, color, squeeze = 0.86, most = Infinity, bold = true) {
    // 実機の刻印は小文字が大きい。小文字だけの語は大きめに描く。
    if (/\p{Ll}/u.test(text) && !/\p{Lu}/u.test(text)) cap *= 1.22;
    const math = MATH_TEXT.has(text);
    if (!math && ![...text].some(char => char === "→" || RAISED.has(char))) {
      label(g, text, x, y, cap, color, squeeze, most, bold);
      return;
    }
    const runs = splitRuns(text, math);

    // 上付きの字の大きさと、続きの字とのすき間（大文字の高さを 1 として）。
    const RAISED_SCALE = 0.74;
    const GAP = 0.1;

    /**
     * 一続きの字の幅を返す。
     * @param {Run} run 同じ書き方の一続きの字。
     * @returns {number} 幅（縮める前）。
     */
    const width = run => {
      if (run.arrow) return cap * 0.9;
      return inkWidth(g, run.text, bold) * cap * (run.raised ? RAISED_SCALE : 1) * (run.italic ? 1 : squeeze);
    };

    // 全体が中央に来るように、左から順に描く。
    const total = runs.reduce((sum, run) => sum + width(run), 0) + GAP * cap * (runs.length - 1);
    const fit = total > most ? most / total : 1;
    let left = x - (total * fit) / 2;
    for (const run of runs) {
      const runWidth = width(run) * fit;
      if (run.arrow) {
        fatArrow(g, left, left + runWidth, y, cap, color);
      } else if (run.raised) {
        const raisedTop = y - cap / 2 - cap * 0.08;
        lettering(g, run.text, left, left + runWidth, raisedTop, raisedTop + cap * RAISED_SCALE, color, bold);
      } else {
        lettering(g, run.text, left, left + runWidth, y - cap / 2, y + cap / 2, color, bold);
      }
      left += runWidth + GAP * cap * fit;
    }
  }

  /**
   * 実機の印字の、太い右向きの矢印を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {number} left 左端。
   * @param {number} right 右端（矢の先）。
   * @param {number} y 縦の中心。
   * @param {number} cap 大文字の高さ（軸と矢じりの太さを決める）。
   * @param {RGB} color 色。
   */
  function fatArrow(g, left, right, y, cap, color) {
    const width = right - left;
    const bar = cap * 0.24;
    const head = cap * 0.36;
    g.fillStyle = css(color);
    g.fillRect(left, y - bar / 2, width * 0.5, bar);
    triangle(g, color, [left + width * 0.42, y - head, right, y, left + width * 0.42, y + head]);
  }

  // ---- The case (PocketView.DrawBody) ----
  /** 今の型番（拡張から届く）。 */
  let model = "PC-E500";
  /** 今の型番の見た目。 */
  let lk = lookOf(model);

  /**
   * 今の機種が、PC-E650 の形のケース（ふたが付く。PC-E650、PC-E500S、PC-U6000）か。
   * @returns {boolean} PC-E650 の形なら true、PC-E500 の形なら false。
   */
  const isWide = () => lk.wide;

  /**
   * 本体の絵の幅（仮想の座標）。
   * @returns {number} 809（PC-E650 の形）か 775（PC-E500 の形）。
   */
  const canvasWidth = () => (isWide() ? 809 : 775);

  /**
   * 本体の絵の左上（仮想の座標）。
   * @returns {{x: number, y: number}} (14.5, -9)（PC-E650 の形）か (0, 0)。
   */
  const canvasOrigin = () => (isWide() ? { x: 14.5, y: -9 } : { x: 0, y: 0 });

  /**
   * ケースの外形（ふたは含まない）。
   * @returns {Box} 範囲（仮想の座標）。
   */
  const outline = () => (isWide() ? { x: 22.5, y: 3, w: 793, h: 376 } : { x: 8, y: 13, w: 759, h: 374 });

  /**
   * 液晶のガラスの範囲（ドットと表示シンボルの両方が入る）。
   * @returns {Box} 範囲（仮想の座標）。
   */
  const lcdRegion = () => (isWide() ? { x: 91.5, y: 82.7, w: 402.5, h: 96.3 } : { x: 72, y: 89, w: 381, h: 95 });

  /**
   * 液晶の 240×32 ドットの範囲。
   * @returns {Box} 範囲（仮想の座標）。
   */
  const dotRegion = () => (isWide() ? { x: 98, y: 100.5, w: 392, h: 65 } : { x: 79.3, y: 112.5, w: 367.7, h: 67 });

  /**
   * 液晶の枠（黒い縁）の範囲。
   * @returns {Box} 範囲（仮想の座標）。
   */
  const bezelBox = () => (isWide() ? { x: 52, y: 70.4, w: 488.4, h: 117 } : { x: 33, y: 77, w: 456, h: 118 });

  /**
   * ◀ ▶ キーを囲む「PLAY BACK」の枠（上の辺は文字の高さの中ほど）。
   * @returns {Box} 範囲（仮想の座標）。
   */
  const transportBox = () => (isWide() ? { x: 416, y: 330, w: 78, h: 29 } : { x: 373.4, y: 348, w: 71, h: 29 });
  /** ガラスの上端の色。 */
  const GLASS_TOP = [185, 211, 164];
  /** ガラスの下端の色。 */
  const GLASS_BOTTOM = [158, 186, 146];
  /** 今の機種のキー。 */
  let keys = buildKeys(lk);

  /**
   * 押した見た目にしているキーの名前。
   * @type {Set<string>}
   */
  const pressed = new Set();
  // キートップの文字の色。色付きのもの（GREEN_TEXT、GOLD_TEXT、RED_TEXT）は、キー自体に色がない機種で使う。
  // 3 台の PC-E650 の写真から取った中央値。
  /** ふつうの白い文字。 */
  const LETTERING = [244, 244, 240];
  /** MENU と BASIC の緑の文字。 */
  const GREEN_TEXT = [180, 250, 225];
  /** SHIFT と 2ndF の金色の文字。 */
  const GOLD_TEXT = [248, 236, 176];
  /** C·CE の赤い文字。 */
  const RED_TEXT = [232, 140, 140];
  /** 押しているキーの面の色。 */
  const PRESSED = [104, 147, 128];

  /**
   * 浮き出た線（暗い線と、その隣の明るい線の組）を描く。明るい線は、横の線なら 1 下、縦の線なら 1 右に引く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {RGB} body ケースの色（これより暗い線と明るい線を引く）。
   * @param {number} x0 始まりの x。
   * @param {number} y0 始まりの y。
   * @param {number} x1 終わりの x。
   * @param {number} y1 終わりの y。
   */
  function ridge(g, body, x0, y0, x1, y1) {
    const [dx, dy] = y0 === y1 ? [0, 1] : [1, 0];
    lines(g, shadeOf(body, -0.32), 1, [x0, y0, x1, y1]);
    lines(g, shadeOf(body, 0.16), 0.8, [x0 + dx, y0 + dy, x1 + dx, y1 + dy]);
  }

  // ---- 書体にない刻印（CaseArt）。写真の輪郭をなぞったもの ----

  /**
   * なぞった刻印の、[高さを 100 としたときの幅, 輪郭（SVG のパスの書き方）]。
   * Sharp は SHARP のロゴ、Coop は大学生協の印、Kb64Small は PC-E550 の「64kB」、Kb64 は PC-1490UII と PC-E650 の
   * 「64KB」、UnivTool は「UNIV.TOOL」と上下の線、Pj は PC-E500BL(PJ) の「PJ」。
   * @type {Record<string, [number, string]>}
   */
  const CASE_ART = {
    Sharp: [
      715.5,
      "M4.1,15.4 1.9,19.6 0.4,25.4 2.1,34.2 5.8,41.2 14.2,48.2 25.8,53.3 36.6,56.7 93.1,67.0 99.3,70.5 100.9,72.5 101.5,75.0 100.4,78.3 96.7,81.1 89.5,82.8 83.2,82.8 62.1,79.7 50.0,77.0 " +
        "33.5,72.1 16.4,65.4 12.0,65.0 8.5,67.1 0.7,81.2 0.0,86.2 2.6,89.2 28.5,97.6 39.7,99.5 110.1,99.6 117.7,98.7 124.4,95.5 132.0,90.3 137.7,83.3 139.9,77.9 141.0,72.5 139.8,63.3 " +
        "135.0,54.2 126.2,47.2 117.7,42.9 102.0,38.5 51.8,29.5 44.7,26.4 42.8,24.6 42.0,22.1 43.0,18.5 47.4,16.6 68.4,16.7 88.6,20.0 107.9,24.9 120.9,29.1 126.2,29.5 128.9,27.5 134.5,13.3 " +
        "134.7,8.3 132.5,5.8 120.0,2.3 107.0,0.0 32.6,0.1 26.3,1.1 15.1,5.4 8.4,10.4ZM148.1,2.2 147.3,5.4 147.3,92.1 147.9,95.8 149.3,97.9 153.6,99.1 173.8,99.2 178.7,98.7 180.7,97.7 " +
        "182.2,93.7 182.5,62.1 184.5,59.8 189.9,59.2 232.5,59.2 241.9,60.3 243.6,61.7 244.5,64.6 244.3,87.9 244.8,94.2 246.2,97.3 248.6,98.7 251.7,99.2 275.0,99.1 278.3,97.8 279.1,94.6 " +
        "278.8,3.4 277.5,1.6 273.3,0.4 251.7,0.4 247.7,0.9 245.8,1.9 244.1,8.3 244.0,34.6 242.3,37.0 238.7,37.5 195.3,37.5 185.0,36.7 182.8,35.0 182.0,31.7 181.8,7.5 181.1,3.8 179.8,1.9 " +
        "175.1,0.5 154.9,0.4 150.5,1.0ZM284.1,95.0 284.8,97.8 287.2,99.1 303.7,99.2 306.9,98.6 310.1,95.8 318.8,80.8 321.2,78.5 323.9,77.3 376.8,77.1 381.3,77.7 384.8,79.7 395.5,95.8 " +
        "399.6,98.9 405.5,99.6 433.7,99.6 436.8,99.0 438.1,97.1 436.0,91.2 384.0,4.2 381.3,2.0 377.2,1.0 356.2,0.4 342.3,1.2 339.6,2.0 337.8,3.8 293.3,79.2 285.7,90.4ZM351.3,27.0 353.5,26.8 " +
        "355.9,28.8 367.9,48.8 369.4,52.5 367.8,54.8 364.7,55.4 346.8,55.4 339.2,54.8 337.3,53.7 336.9,51.7 338.4,47.9ZM442.7,2.2 441.8,5.8 441.4,54.2 441.8,94.2 442.3,96.6 443.7,98.4 " +
        "450.3,99.6 470.9,99.6 474.5,99.1 476.1,97.8 476.7,94.6 476.3,39.6 477.1,20.0 478.0,18.0 479.9,16.9 497.4,15.4 518.4,17.1 527.8,20.3 532.3,23.1 534.6,25.8 536.2,30.0 536.0,34.2 " +
        "534.3,37.5 530.5,41.1 525.6,44.1 520.7,45.8 513.5,47.1 500.5,47.0 490.6,45.8 485.3,46.8 482.5,49.2 480.5,53.3 480.7,56.2 482.7,59.5 520.7,92.9 528.3,98.6 535.9,99.6 569.5,99.6 " +
        "575.9,98.5 576.0,96.2 573.1,92.5 541.3,65.8 539.3,62.9 539.6,61.4 541.3,60.0 551.1,57.1 563.7,50.7 570.3,44.5 572.4,41.2 574.8,32.9 574.3,24.6 571.0,17.1 562.8,9.2 557.9,6.4 " +
        "544.0,2.0 528.7,0.0 452.5,0.0 444.5,1.0ZM582.9,97.4 584.8,99.0 590.1,99.6 612.1,99.6 615.5,98.5 616.5,96.7 617.0,92.1 616.7,72.9 617.2,68.3 618.9,66.5 641.7,68.3 661.4,68.2 " +
        "679.3,65.0 687.8,62.3 696.8,58.0 707.8,49.2 711.2,45.0 714.1,39.6 715.5,33.3 715.5,28.8 714.1,22.5 711.3,17.1 706.2,11.5 697.3,6.2 684.7,2.1 674.4,0.5 596.0,0.0 583.6,1.7 582.3,3.8 " +
        "581.7,10.4 581.6,89.2ZM617.2,20.0 618.1,18.5 620.2,17.5 631.4,16.3 647.5,16.3 658.3,17.3 665.9,20.1 672.1,24.2 675.6,29.2 676.1,33.8 674.0,38.3 670.8,42.0 665.9,45.4 661.0,47.0 " +
        "652.0,48.3 638.5,48.3 621.5,46.0 618.6,44.5 617.2,41.7 616.6,25.8Z",
    ],
    Coop: [
      209.7,
      "M18.8,58.8 15.5,58.6 14.3,59.3 13.8,60.1 13.3,63.3 13.4,77.8 12.2,80.4 10.4,81.3 9.2,81.2 8.1,80.6 7.3,78.5 7.0,67.9 7.5,61.8 7.2,59.9 6.0,59.1 3.6,59.0 1.7,59.7 0.6,60.9 0.3,62.3 " +
        "0.5,71.3 0.0,75.6 0.3,80.2 1.0,83.1 2.0,85.0 3.4,86.7 5.3,87.9 8.7,88.8 14.2,88.8 16.6,87.5 18.3,85.3 19.6,80.4 20.0,77.3 20.0,68.6 19.6,63.8 19.9,60.2 19.6,59.3ZM194.2,20.8 " +
        "193.7,18.6 191.2,12.8 186.9,7.3 179.0,2.5 175.1,1.1 171.0,0.3 165.0,0.0 160.6,0.7 153.9,3.3 150.0,5.8 147.6,7.8 146.1,8.3 144.7,7.8 140.1,4.3 137.2,2.7 129.5,0.6 126.1,0.0 " +
        "123.7,0.1 114.2,2.4 108.5,5.9 105.8,8.2 104.1,8.7 102.4,8.3 97.6,4.4 92.0,1.9 84.3,0.6 82.1,0.6 74.6,2.1 72.5,3.1 67.0,6.6 58.4,15.1 53.9,18.1 53.4,17.9 53.0,17.1 53.6,13.5 " +
        "53.5,10.6 51.5,5.8 46.4,2.5 44.0,1.7 41.3,1.3 34.1,2.2 31.2,3.1 25.8,6.1 22.0,9.4 19.3,13.0 15.7,20.0 14.6,25.1 14.5,29.2 15.2,33.3 16.9,39.1 20.7,45.6 22.2,47.2 27.3,50.9 " +
        "30.2,52.5 33.3,53.5 38.6,54.7 41.1,54.8 49.8,53.5 56.3,50.2 61.1,46.7 62.6,46.1 63.8,46.4 71.0,51.2 76.1,53.4 79.9,54.3 85.3,54.3 90.8,53.4 94.2,52.3 97.1,50.9 103.9,46.1 " +
        "105.1,45.8 106.3,46.3 112.8,50.8 121.0,53.5 124.4,53.8 130.4,53.3 135.0,51.4 138.2,50.5 139.3,50.6 140.2,51.7 140.6,55.3 142.1,59.4 145.2,63.0 146.6,64.3 148.5,65.2 155.1,65.9 " +
        "157.2,65.5 158.9,64.6 162.3,61.8 164.6,58.7 165.7,56.0 165.5,51.9 166.5,49.8 167.6,49.7 170.3,50.8 173.2,51.4 177.5,51.2 180.7,49.9 184.1,47.9 188.6,43.7 192.4,37.4 193.8,34.1 " +
        "194.3,25.8ZM188.6,25.1 187.8,31.4 185.1,38.4 181.9,42.1 177.5,45.0 175.4,45.6 173.2,45.4 170.5,44.0 168.5,41.8 167.9,39.9 168.8,37.2 174.3,31.6 175.6,29.5 176.0,24.9 174.5,21.7 " +
        "171.7,19.4 168.8,19.3 167.8,20.1 167.3,21.3 167.9,25.8 167.5,27.5 166.8,28.6 165.8,28.6 163.3,26.3 161.6,26.1 160.5,26.5 159.8,27.8 159.2,31.4 159.6,36.5 159.4,39.6 159.9,43.2 " +
        "159.4,46.4 159.5,54.3 158.8,56.3 157.2,58.4 156.0,59.1 154.1,59.4 151.9,59.3 150.2,58.6 148.1,56.8 147.0,55.1 146.6,53.1 146.8,47.6 146.4,42.5 146.9,39.1 146.5,37.7 145.8,36.7 " +
        "144.9,36.6 144.1,37.1 138.4,43.5 135.3,45.5 129.9,47.1 126.8,47.5 123.4,47.6 120.5,47.0 115.2,44.8 112.6,43.1 107.9,39.2 90.5,22.1 88.2,20.5 86.0,19.7 83.8,19.6 79.0,21.1 77.5,22.5 " +
        "75.9,25.4 75.4,27.5 75.7,29.7 76.8,31.9 79.0,34.2 82.8,35.5 86.7,34.8 90.6,33.0 92.0,33.1 98.7,38.3 99.6,40.1 98.7,42.0 94.9,45.2 92.0,46.5 86.2,48.0 83.3,48.3 79.7,48.0 76.8,47.1 " +
        "73.9,45.7 69.1,42.0 66.0,38.2 64.8,34.9 63.5,34.4 62.3,34.6 61.2,35.5 56.2,43.2 50.5,46.8 46.4,48.3 43.7,48.8 38.6,48.5 34.3,47.5 31.9,46.5 29.0,44.7 25.5,41.3 23.2,37.9 20.9,32.1 " +
        "20.5,29.2 20.6,25.6 21.4,22.7 23.2,18.4 26.4,13.8 29.0,11.5 34.3,8.7 36.7,7.9 39.4,7.5 42.3,7.7 45.2,9.0 46.8,10.6 47.5,13.0 47.1,15.5 45.6,17.6 43.0,19.2 37.0,21.6 35.2,23.4 " +
        "33.6,26.3 33.5,29.7 35.2,33.6 37.4,35.2 41.1,36.2 44.4,35.7 46.6,34.5 53.6,28.2 56.8,24.6 68.6,13.1 73.2,9.6 76.6,7.8 81.2,6.8 87.7,7.0 92.3,8.7 95.2,10.2 98.3,12.6 110.1,24.3 " +
        "112.1,25.5 115.2,26.3 117.9,28.8 120.6,30.1 122.3,32.3 123.7,33.0 126.1,33.0 129.5,32.4 130.7,31.4 130.8,29.8 129.9,29.0 127.5,28.1 121.9,28.5 118.1,24.3 117.4,22.1 115.0,20.4 " +
        "110.1,15.0 109.5,13.5 109.7,12.6 110.4,11.8 115.7,8.3 123.7,6.1 128.5,6.3 133.6,7.7 141.5,13.0 143.7,15.1 144.7,15.4 149.0,14.4 152.9,10.8 158.9,7.4 165.7,5.6 172.0,5.9 179.0,9.0 " +
        "184.1,13.8 185.8,16.2 187.3,19.8ZM24.2,59.2 23.0,60.4 22.7,61.8 23.0,84.5 23.5,87.6 24.4,88.5 26.3,88.6 28.2,88.4 29.2,87.6 29.9,85.3 29.8,79.5 30.3,78.1 30.9,77.6 31.7,78.3 " +
        "35.8,87.4 37.9,88.4 41.5,88.1 42.3,87.2 42.5,85.5 42.3,61.6 41.8,59.5 40.8,58.7 39.1,58.5 37.5,58.7 36.5,59.5 35.8,62.6 35.9,66.9 35.2,69.3 34.5,69.9 33.2,68.1 30.5,61.4 29.6,59.7 " +
        "28.5,59.0 26.8,58.6ZM45.4,25.7 45.0,27.3 43.2,28.9 40.8,29.4 39.3,28.7 39.3,27.8 40.3,27.0 44.2,25.5ZM49.0,58.2 47.1,58.5 46.1,59.2 45.5,60.4 45.2,62.6 45.2,85.3 45.9,87.6 " +
        "46.6,88.2 49.8,88.3 50.9,87.8 51.8,86.5 52.2,84.5 51.5,65.7 51.9,60.1 51.1,58.7ZM209.7,83.1 209.5,80.7 208.9,80.0 208.0,79.7 192.0,79.5 184.1,80.3 181.6,81.3 173.7,87.5 171.7,88.7 " +
        "166.2,91.0 156.0,93.2 146.4,92.4 138.2,90.3 131.2,86.4 125.4,81.7 122.2,80.5 100.5,80.6 91.1,81.1 79.5,80.9 73.2,81.2 70.5,81.8 69.9,81.6 69.5,80.9 70.1,76.6 71.3,75.4 76.6,76.1 " +
        "99.8,75.6 112.6,75.8 118.1,75.4 123.9,75.4 126.8,76.3 131.6,80.3 134.8,82.4 142.8,86.2 149.8,87.7 159.2,87.4 163.8,86.4 170.3,83.1 179.7,75.8 181.2,75.0 183.3,74.6 203.1,74.6 " +
        "206.5,74.3 208.0,73.7 209.1,72.5 209.7,71.0 209.6,69.3 208.4,68.2 203.4,67.9 193.7,68.4 183.3,68.1 179.0,68.7 176.1,70.0 170.0,75.7 164.2,78.9 158.2,80.8 153.1,81.2 148.5,80.7 " +
        "141.5,78.6 134.3,74.0 130.7,70.2 127.5,69.2 92.5,69.3 86.0,69.8 76.3,69.6 72.7,70.3 71.8,69.5 71.7,68.1 72.5,66.4 73.7,65.4 78.5,64.5 115.9,64.5 127.5,63.8 131.4,64.4 133.1,65.0 " +
        "137.9,70.0 143.7,74.0 149.5,76.0 154.1,76.3 159.9,74.7 165.9,71.8 168.6,69.8 172.5,65.0 174.9,63.7 185.5,63.0 195.2,63.3 204.8,63.0 208.2,62.6 209.0,61.6 208.8,58.2 208.1,57.3 " +
        "206.8,56.8 178.5,56.8 171.7,57.3 169.4,58.5 165.8,64.0 163.8,65.8 158.9,68.6 154.1,69.6 148.3,69.0 143.7,66.8 139.7,63.5 136.8,58.4 134.3,57.3 128.7,57.5 121.0,57.1 113.0,57.7 " +
        "101.7,57.5 90.3,58.0 83.1,57.5 78.0,58.2 70.3,58.5 68.4,59.1 67.5,59.9 66.5,64.7 66.1,69.6 64.8,72.0 63.6,72.9 63.0,72.6 62.4,71.5 61.5,66.2 59.4,59.2 58.2,58.4 55.6,58.2 54.2,58.8 " +
        "53.7,59.9 53.9,64.5 56.5,72.2 58.8,83.1 60.3,86.9 61.6,87.9 66.4,87.6 68.9,85.5 69.4,85.8 69.9,87.5 72.2,88.2 82.4,88.2 89.6,87.7 97.3,87.9 109.9,87.5 113.0,87.7 118.6,87.3 " +
        "122.0,88.1 130.2,93.7 137.2,97.0 144.2,98.9 151.7,99.7 161.1,98.9 167.6,97.4 175.4,94.2 185.3,87.3 188.2,86.7 207.0,86.1 208.8,85.2ZM82.5,27.3 83.6,26.9 84.6,27.9 84.2,28.3 " +
        "83.3,28.3 82.6,27.9Z",
    ],
    Kb64Small: [
      390.1,
      "M80.5,5.0 70.6,3.4 50.9,3.4 38.6,4.2 31.7,5.5 22.5,8.5 19.5,10.1 13.1,15.7 7.6,22.9 3.8,30.4 1.1,40.3 0.0,50.9 1.0,61.4 0.8,65.5 6.4,80.2 11.7,88.0 18.8,93.6 27.6,97.9 35.2,99.6 " +
        "53.6,99.7 59.0,98.9 68.6,95.9 74.4,92.9 76.7,90.8 80.3,85.7 84.0,82.2 85.9,71.3 85.2,63.5 83.8,57.3 82.7,54.9 80.5,52.2 73.7,46.8 70.3,45.0 63.8,42.7 55.6,41.2 49.5,40.6 20.8,40.8 " +
        "18.7,39.8 18.1,37.9 18.8,34.5 22.7,26.6 24.3,24.4 27.7,21.6 37.9,18.5 74.4,17.8 80.5,16.3 81.7,14.7 82.3,10.6 81.7,6.5ZM17.8,55.7 20.1,54.7 54.9,55.3 59.4,56.1 65.7,61.8 68.3,67.2 " +
        "68.4,71.0 66.0,80.9 64.5,82.4 58.7,84.5 50.9,86.1 36.5,85.7 32.8,84.8 28.7,83.1 23.6,79.5 21.4,76.5 17.9,64.2 17.5,57.3ZM154.9,3.2 148.8,6.5 144.7,10.2 136.0,21.1 125.7,31.7 " +
        "100.8,60.1 97.7,65.2 97.4,70.0 99.5,74.6 103.1,76.3 120.1,76.5 128.7,77.1 153.2,77.1 157.3,78.1 159.6,79.6 160.7,82.3 161.1,85.7 160.5,92.2 161.3,96.5 164.5,97.8 172.7,98.2 " +
        "175.3,96.8 176.9,94.2 177.4,90.8 177.5,83.6 178.8,78.5 180.6,77.3 185.7,77.1 187.3,76.5 190.2,72.7 190.7,69.6 189.4,65.5 188.0,63.9 178.8,62.3 177.6,61.6 177.0,60.4 176.8,39.6 " +
        "177.4,33.8 174.7,12.3 172.5,6.8 170.6,5.1 166.9,3.7 161.4,4.1ZM159.6,18.6 160.4,21.2 160.4,55.3 159.9,59.4 159.2,61.0 157.3,62.2 154.3,62.7 125.6,62.7 121.8,62.3 120.0,61.5 " +
        "119.6,60.7 120.0,59.8 125.4,53.2 144.6,31.5 148.0,28.7 154.6,20.1 157.3,18.0ZM213.0,0.7 212.6,20.5 211.9,27.3 212.6,48.1 212.3,59.0 212.9,64.8 212.6,72.4 213.3,91.1 214.9,95.8 " +
        "217.7,97.4 223.2,97.6 226.6,96.8 228.1,95.2 229.8,88.4 229.0,84.0 230.0,78.8 229.1,62.1 230.0,59.1 231.7,58.1 233.8,58.7 237.2,61.5 247.1,71.0 260.8,85.6 271.0,95.1 283.3,98.3 " +
        "286.0,97.8 290.4,95.1 291.7,93.5 291.7,92.2 288.6,87.1 282.6,82.9 267.2,68.3 252.6,52.6 250.4,48.5 250.1,46.8 251.0,44.4 252.6,42.3 257.0,39.2 293.8,2.4 295.1,0.6 276.5,0.3 " +
        "274.1,0.9 250.5,23.9 239.0,33.6 235.8,38.5 233.4,40.1 231.1,40.6 229.1,39.8 228.3,38.2 228.7,34.5 228.4,0.9 226.6,0.3ZM377.1,5.6 368.9,1.4 361.8,0.0 343.0,0.0 338.2,0.6 310.9,0.3 " +
        "309.1,0.9 308.9,21.2 308.2,28.0 309.2,68.9 308.9,78.2 309.6,92.2 310.7,94.9 319.8,96.2 328.3,96.6 346.8,96.6 362.5,95.5 368.3,94.3 374.1,92.0 380.5,88.8 384.4,85.3 388.8,74.7 " +
        "389.7,69.6 389.6,65.2 388.0,60.1 385.6,55.3 383.2,51.9 378.9,48.4 378.0,46.4 379.6,43.0 384.1,37.8 385.5,35.2 387.0,30.0 387.0,20.8 385.7,16.7 381.9,10.2ZM327.5,55.4 329.4,54.3 " +
        "349.8,53.9 362.1,54.3 364.2,54.8 367.3,57.3 372.7,65.9 372.8,67.9 371.0,73.4 367.1,79.4 362.5,81.3 338.6,82.5 327.0,82.0 326.0,81.2 325.6,79.9 325.3,68.9 325.7,61.8ZM371.3,25.3 " +
        "371.1,27.6 367.2,35.8 365.2,38.0 362.5,39.2 327.3,40.2 325.7,39.7 325.0,38.6 324.6,32.8 324.8,23.7 325.8,21.0 330.6,15.5 331.8,14.8 336.5,14.9 347.4,13.8 361.8,14.2 366.1,17.1Z",
    ],
    Kb64: [
      410.1,
      "M84.6,2.1 79.5,1.2 60.8,0.4 35.7,1.0 27.7,3.5 19.4,7.4 14.6,10.5 10.7,14.7 4.8,25.1 0.5,38.2 0.0,49.4 1.5,63.7 7.4,80.1 11.4,84.9 18.2,91.3 23.0,94.0 34.9,97.9 44.1,98.8 60.4,98.3 " +
        "68.4,96.5 77.5,92.7 85.6,85.3 90.2,74.5 90.5,60.6 89.5,57.8 85.4,51.0 77.9,44.1 72.8,41.7 65.2,40.0 22.2,39.3 20.0,38.4 19.3,36.6 20.5,29.5 23.1,23.9 26.3,18.8 30.5,15.5 35.7,13.7 " +
        "41.3,12.8 55.2,13.1 82.3,11.8 84.5,10.6 85.6,8.4 85.8,4.0ZM19.9,53.4 21.4,51.9 23.4,51.4 47.7,51.4 58.4,52.7 65.6,54.8 67.9,56.3 70.3,59.1 72.2,62.9 72.7,72.1 71.4,77.3 69.2,80.8 " +
        "66.8,83.0 58.0,85.9 42.9,86.4 33.7,84.0 25.8,78.1 21.3,71.7 19.0,63.7 19.0,57.0ZM160.8,1.4 157.6,3.0 152.5,8.0 107.2,57.8 103.1,65.3 102.7,68.1 103.2,71.7 105.1,74.9 109.8,76.1 " +
        "130.9,76.5 141.3,75.7 166.8,76.6 168.6,78.5 169.8,86.1 169.2,94.4 169.8,97.1 172.8,98.7 182.7,98.6 185.3,97.1 186.4,94.8 187.1,89.6 186.7,80.5 187.2,78.2 189.5,76.7 195.9,76.8 " +
        "198.6,75.9 201.0,70.9 201.2,66.9 200.1,64.6 198.3,63.4 188.3,62.8 186.9,62.0 186.2,60.5 185.4,3.3 182.7,1.7 176.3,0.9 165.6,0.8ZM167.8,11.5 168.9,13.2 169.2,15.9 169.2,58.6 " +
        "168.5,61.6 166.4,62.8 160.0,63.3 141.3,63.3 127.7,62.5 125.9,61.8 125.6,59.8 127.6,56.2 148.3,33.1 165.1,12.4 166.4,11.3ZM225.5,2.6 224.0,5.2 223.0,10.0 223.0,29.5 223.7,41.0 " +
        "223.4,58.6 224.1,66.1 225.0,96.0 225.7,98.2 228.5,99.5 235.7,99.5 239.3,98.7 241.0,96.8 241.7,93.2 241.7,81.7 240.9,62.9 241.7,56.6 242.4,55.1 243.7,54.2 245.4,55.1 254.9,66.6 " +
        "273.8,85.9 285.5,97.0 288.7,98.5 293.9,99.2 304.2,98.3 307.9,97.3 308.2,95.6 305.8,92.4 297.5,85.5 279.3,68.0 270.8,59.4 266.7,54.2 262.9,50.9 261.7,48.2 262.6,45.4 265.8,41.5 " +
        "302.9,5.5 304.3,3.2 303.9,1.9 302.2,1.2 291.9,0.9 287.9,1.4 285.9,2.3 272.8,14.1 245.2,41.6 242.1,43.5 240.6,42.5 240.1,40.6 240.1,20.7 238.9,9.2 239.6,2.8 238.1,1.5 234.5,1.0 " +
        "228.5,1.4ZM325.1,1.9 323.8,4.8 324.3,13.1 323.8,17.9 325.6,83.7 325.0,92.4 326.1,97.5 328.1,98.9 332.5,99.5 347.7,98.8 378.7,98.8 390.3,97.1 397.1,94.3 401.4,91.5 405.5,87.3 " +
        "408.1,82.5 409.4,78.1 410.1,72.5 408.3,62.5 406.6,58.2 403.4,54.8 396.0,49.6 395.1,48.2 395.6,46.9 400.5,43.0 405.0,36.7 406.3,33.5 407.7,25.9 407.6,22.7 406.2,17.1 401.3,9.2 " +
        "393.5,3.0 379.5,0.1 332.1,0.4ZM341.9,14.0 343.7,12.3 346.9,12.0 375.6,12.0 382.7,13.9 386.6,17.1 389.9,24.3 390.2,29.1 388.6,34.7 385.5,39.4 381.9,41.3 358.4,42.6 342.5,41.9 " +
        "341.3,40.9 340.9,39.0 341.7,28.7 341.3,17.1ZM342.6,56.2 344.5,54.5 347.7,54.2 375.6,54.2 384.3,56.2 387.6,59.0 391.3,65.3 391.4,71.7 389.6,78.9 385.9,83.3 378.3,85.9 371.2,86.5 " +
        "343.8,86.4 342.8,85.2 342.8,68.9 342.1,59.4Z",
    ],
    UnivTool: [
      403.2,
      "M0.0,93.1 0.1,99.1 0.4,99.6 401.1,99.7 402.6,99.4 402.9,98.1 402.8,92.2 402.5,91.7 1.9,91.5 0.3,91.8ZM182.5,70.5 180.4,69.2 178.0,68.8 175.9,69.5 174.1,70.9 173.0,72.8 172.5,74.6 " +
        "174.1,79.6 173.6,80.9 175.2,80.0 181.0,80.0 183.0,78.8 184.8,76.2 185.1,74.9 184.5,72.8ZM51.0,19.4 42.3,18.9 40.0,19.8 38.8,21.4 38.4,26.5 38.9,39.7 39.0,66.1 37.6,69.8 35.4,72.6 " +
        "32.8,73.9 28.3,74.9 24.9,74.5 19.1,72.8 17.7,71.7 16.7,69.3 15.5,63.8 15.1,58.7 15.1,37.6 13.8,20.1 13.2,19.4 12.2,19.1 5.3,19.1 3.2,19.5 1.7,20.7 1.1,22.5 1.9,62.4 3.0,67.2 " +
        "4.4,70.6 7.4,75.4 9.5,77.5 15.6,81.0 20.6,82.5 25.9,83.3 34.1,82.7 37.3,81.8 43.9,78.0 47.3,74.9 49.7,72.0 51.3,69.0 52.3,65.3 52.9,52.1 52.4,25.9 51.7,20.6ZM203.7,18.9 202.7,20.4 " +
        "200.9,30.2 200.6,33.9 201.4,35.4 202.9,35.3 204.6,34.1 207.1,28.3 208.7,26.5 210.3,25.4 214.3,23.8 217.2,23.6 219.2,24.4 220.3,26.5 219.9,31.7 220.4,43.4 220.3,73.5 219.4,76.2 " +
        "214.9,79.1 214.3,79.9 214.3,80.6 215.4,81.4 216.7,81.7 224.6,81.1 231.7,81.7 234.1,81.4 235.1,80.6 235.1,79.7 230.2,76.4 229.6,75.4 229.2,73.5 229.1,43.4 229.6,31.7 229.2,26.5 " +
        "230.0,24.7 231.7,23.7 234.7,23.7 237.6,24.7 239.6,26.2 244.0,33.8 246.3,35.2 247.8,35.4 248.8,34.4 248.9,32.3 246.5,19.6 245.7,18.9 244.2,18.6 233.3,19.7 216.1,19.7 " +
        "205.8,18.6ZM109.7,19.1 106.9,18.5 102.1,18.9 100.5,19.9 99.7,22.0 99.5,29.6 100.7,57.9 100.1,60.0 98.9,61.1 97.3,60.0 89.0,46.8 85.5,42.9 82.4,37.1 78.5,32.8 71.1,21.7 68.8,19.9 " +
        "65.3,18.8 61.4,18.9 58.7,20.0 58.0,22.5 57.9,36.0 58.5,44.4 58.7,72.2 59.1,79.4 60.1,81.2 61.9,81.7 67.5,81.6 69.5,80.6 70.5,78.8 70.4,69.6 70.9,64.0 69.9,53.4 70.1,44.7 69.7,41.0 " +
        "69.9,40.0 70.7,39.6 72.2,40.1 73.6,41.3 78.8,49.2 84.2,56.3 89.9,65.6 93.6,70.9 96.1,73.8 98.1,77.8 100.1,80.3 102.4,81.5 107.1,81.9 109.8,81.5 111.7,80.1 112.4,78.0 112.4,68.8 " +
        "111.6,56.3 111.6,32.3 111.0,24.3 110.3,20.1ZM383.4,18.5 372.2,19.3 368.5,19.2 363.8,20.3 362.3,21.2 362.6,22.1 366.6,23.3 367.8,24.6 368.7,34.4 368.3,39.9 368.8,43.9 368.5,52.9 " +
        "369.3,64.3 369.5,74.9 368.2,77.2 363.9,79.8 363.6,80.6 364.3,81.3 367.2,81.5 372.8,81.0 384.7,81.5 396.0,80.8 398.4,79.6 399.4,78.6 400.7,73.5 402.2,71.2 401.9,70.2 400.6,70.1 " +
        "398.0,72.0 395.2,75.8 391.3,76.8 379.9,76.8 378.6,76.3 377.7,75.1 377.0,26.2 377.7,24.3 379.6,22.3 381.2,21.5 383.6,21.1 383.8,19.3ZM133.6,18.8 132.5,20.1 132.7,23.0 137.5,34.4 " +
        "143.3,50.8 145.4,55.0 146.7,59.8 150.3,69.6 153.3,76.2 154.5,79.9 155.8,81.3 158.5,82.0 161.1,81.7 164.0,80.7 165.5,79.8 166.6,78.3 169.5,69.3 171.5,64.8 173.5,57.1 185.2,22.2 " +
        "185.4,20.6 185.1,19.4 183.6,18.3 179.6,18.3 175.4,19.0 173.4,20.4 171.6,24.9 168.5,37.0 168.0,40.2 163.2,55.8 161.8,62.2 160.5,64.2 159.0,65.0 158.3,64.3 157.3,59.0 154.5,53.4 " +
        "153.5,47.4 150.0,36.0 147.4,29.4 147.0,24.9 145.5,21.2 144.6,20.0 143.4,19.4 135.7,18.3ZM127.7,17.6 126.1,18.7 121.7,18.5 118.8,19.1 117.8,20.4 117.0,24.1 117.7,30.4 117.5,34.7 " +
        "118.0,41.5 117.7,49.2 118.2,54.0 118.0,57.1 118.5,66.1 118.3,79.4 118.7,80.9 120.1,81.7 127.2,81.4 129.0,80.1 129.7,78.6 129.6,55.0 128.6,26.2 128.0,20.1 128.9,18.5ZM277.2,16.7 " +
        "272.0,17.6 264.6,20.5 260.1,24.1 255.1,29.6 253.9,31.5 251.4,37.3 249.9,44.2 249.5,49.2 249.8,55.8 250.8,60.8 253.7,68.8 254.7,70.4 260.1,76.4 264.6,80.0 272.0,82.9 277.5,83.8 " +
        "281.2,83.2 288.6,80.7 295.0,75.1 298.5,70.9 301.4,65.3 302.7,61.1 303.7,55.3 303.7,46.3 302.8,39.9 301.9,36.5 299.2,30.7 296.2,26.7 288.4,19.7 281.2,17.3ZM277.5,21.7 282.3,22.7 " +
        "284.9,24.1 290.4,33.6 292.7,38.6 294.1,45.0 294.3,54.8 293.7,59.5 292.0,65.3 287.7,73.5 286.0,75.6 283.6,77.3 277.5,78.8 270.4,77.0 268.0,75.3 265.4,72.5 263.2,68.5 260.4,60.8 " +
        "259.0,52.4 259.3,45.8 260.2,40.5 263.1,32.3 264.7,29.1 267.2,25.9 270.1,23.7 272.8,22.7ZM337.0,16.5 332.8,16.9 327.8,18.9 323.5,21.2 317.7,25.9 313.7,31.0 312.6,33.9 310.9,36.5 " +
        "309.9,39.9 309.7,43.4 308.3,46.6 308.7,50.0 308.3,54.0 309.9,57.1 310.6,63.2 315.9,72.5 319.6,76.3 325.7,80.6 332.5,83.5 337.0,84.0 340.7,83.3 348.1,80.6 352.6,76.7 358.1,70.9 " +
        "361.0,64.6 361.5,61.1 362.8,56.3 363.2,50.0 362.8,44.2 361.0,36.0 358.1,29.6 352.6,23.9 348.1,20.0 340.7,17.2ZM337.3,21.6 340.2,22.1 345.0,24.7 347.7,27.5 348.3,31.7 351.1,36.5 " +
        "352.8,43.4 353.7,53.2 353.6,56.1 350.0,69.0 348.3,72.2 346.5,74.6 345.0,75.8 340.2,78.4 337.3,79.0 330.7,78.1 328.8,77.2 327.7,76.2 324.6,71.7 320.2,63.8 317.8,52.9 318.3,45.0 " +
        "319.8,38.1 324.6,28.8 327.7,24.4 329.1,23.1 332.3,22.1ZM0.0,1.6 0.1,7.8 0.4,8.3 401.1,8.5 402.6,8.2 402.9,6.9 402.8,0.6 402.5,0.2 1.9,0.0 0.3,0.3Z",
    ],
    Pj: [
      107.5,
      "M57.8,4.5 51.4,1.0 46.7,0.0 19.0,0.6 11.4,1.4 8.9,2.7 8.1,4.7 6.9,12.1 7.6,14.1 10.6,17.9 11.5,19.7 11.3,32.4 9.9,41.8 8.8,56.8 6.9,59.2 2.3,61.8 0.0,65.6 0.0,72.1 0.6,73.8 " +
        "1.7,75.1 5.5,76.4 11.4,76.5 22.8,75.8 29.0,75.0 31.1,74.3 32.5,72.9 33.1,70.9 33.2,62.4 32.2,60.6 26.8,58.1 26.0,56.8 26.5,55.3 27.8,54.3 30.5,53.2 46.7,50.2 49.6,48.8 52.5,48.2 " +
        "60.1,40.9 63.2,36.2 64.7,32.9 66.0,26.8 66.0,21.8 65.4,15.6 64.8,13.5 62.1,9.1ZM44.3,18.1 46.5,20.3 47.5,22.6 47.2,27.4 46.0,30.0 44.0,31.8 39.0,34.3 33.4,35.2 30.5,34.2 29.4,32.1 " +
        "29.3,26.2 30.0,22.4 31.2,19.2 34.0,17.1 37.2,16.5 41.1,16.6ZM106.3,22.7 103.4,22.1 84.9,22.4 80.2,22.8 78.4,23.9 76.8,29.7 76.7,35.0 77.6,37.6 80.7,42.1 81.4,45.3 78.7,71.8 " +
        "78.0,74.7 76.5,77.9 74.0,81.2 72.0,83.1 69.9,83.7 67.8,83.4 65.8,82.2 64.0,80.3 62.6,77.4 60.8,76.3 59.0,75.9 53.1,76.2 50.2,77.3 49.1,78.5 48.5,80.3 49.0,86.8 50.1,89.4 53.7,94.1 " +
        "59.9,97.4 65.2,99.5 76.1,99.6 77.8,99.2 82.2,97.0 87.2,92.9 90.3,89.7 92.6,86.2 94.4,80.6 97.2,57.9 97.6,50.9 99.2,42.1 100.5,39.8 104.9,36.7 107.0,32.4 107.5,25.0 107.1,23.6Z",
    ],
  };

  /**
   * CASE_ART の輪郭から作ったパス（caseArt が使い回す）。
   * @type {Map<string, Path2D>}
   */
  const artPaths = new Map();

  /**
   * なぞった刻印を、left〜right、top〜bottom に合わせて描く（横と縦を別々に伸ばす）。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} name CASE_ART の名前。
   * @param {number} left 左端。
   * @param {number} right 右端。
   * @param {number} top 上端。
   * @param {number} bottom 下端。
   * @param {RGB} color 塗る色。
   */
  function caseArt(g, name, left, right, top, bottom, color) {
    const [width, outline] = CASE_ART[name];
    let path = artPaths.get(name);
    if (!path) {
      path = new Path2D(outline);
      artPaths.set(name, path);
    }
    g.save();
    g.translate(left, top);
    g.scale((right - left) / width, (bottom - top) / 100);
    g.fillStyle = css(color);
    g.fill(path, "evenodd");
    g.restore();
  }

  /** POCKET COMPUTER と型番に足す縁の太さ（ふつうの太さの書体より少し太いため）。 */
  const GROW = 0.25;

  /**
   * PC-E500 の形のケースの、上の帯と刻印を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} shell ケースの外形。
   * @param {RGB} body ケースの色。
   * @param {RGB} colour 刻印の色。
   */
  function drawBand(g, shell, body, colour) {
    const band = { x: shell.x + 0.8, y: shell.y + 0.4, w: shell.w - 1.6, h: 34.6 };
    // 角が丸いのは上だけ。下はケースにつながる。
    const shade = stops(g, band, [
      [0, shadeOf(body, 0.06)],
      [0.5, body],
      [1, shadeOf(body, -0.05)],
    ]);
    rounded(g, shade, band, 11);
    g.fillStyle = shade;
    g.fillRect(band.x, band.y + band.h / 2, band.w, band.h / 2);

    // 帯の下の溝（影から、ケースの色へ戻る）。
    const groove = { x: band.x, y: 47.5, w: band.w, h: 10 };
    g.fillStyle = stops(g, groove, [
      [0, shadeOf(body, -0.35)],
      [0.15, shadeOf(body, -0.18)],
      [1, body],
    ]);
    g.fillRect(groove.x, groove.y, groove.w, groove.h);
    lines(g, shadeOf(body, 0.18), 0.8, [band.x + 4, 57.5, band.x + band.w - 4, 57.5]);

    // 高さは帯の下の溝から測ってある。写真はキーに合わせてまっすぐにしたので傾いているが、帯の刻印は水平。
    caseArt(g, "Sharp", 33.6, 130.3, 25.4, 38.9, colour);
    lettering(g, "POCKET", 148.4, 187.5, 31.9, 39.5, colour, false, GROW);
    lettering(g, "COMPUTER", 192.3, 247, 31.9, 39.5, colour, false, GROW);
    // PC-E500 と PC-E500BL(PJ) の型番は、PC-E550 より字の幅が広い。
    if (lk.model === "PC-E500" || lk.model === "PC-E500BL(PJ)") {
      drawModelName(g, 258.2, 31.7, 39.5, 45.1, "PC-E500", colour);
    } else {
      drawModelName(g, 258, 31.7, 39.5, 40.6, "PC-E550", colour);
    }
    drawBandBadges(g, body, colour);
  }

  /**
   * 上の帯の右側の、機種ごとの刻印（ENGINEER SOFTWARE、PJ、64kB、UNIV.TOOL、大学生協の印）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {RGB} body ケースの色。
   * @param {RGB} colour 型番などの刻印の色。
   */
  function drawBandBadges(g, body, colour) {
    switch (lk.model) {
      case "PC-E500":
      case "PC-E500BL(PJ)":
        // PC-E500 の ENGINEER SOFTWARE は薄いクリーム色、PC-E500BL(PJ) のものはケースに近い薄い色で印字してある。
        drawEngineer(
          g,
          544.5,
          20.7,
          lk.model === "PC-E500BL(PJ)" ? shadeOf(body, 0.24) : [218, 208, 174],
          [
            ["ENGINEER", 0, 84.8],
            ["SOFTWARE", 96.2, 195.5],
          ],
          [
            ["SCIENTIFIC", 0.4, 50.7],
            ["CONSTANTS", 56.3, 113.9],
            ["AND", 119.7, 138.3],
            ["FORMULAS", 143.9, 195.5],
          ],
        );
        if (lk.model === "PC-E500BL(PJ)") {
          g.beginPath();
          g.ellipse(343.6, 33.2, 30.5, 12.5, 0, 0, Math.PI * 2);
          g.fillStyle = css([250, 250, 248]);
          g.fill();
          caseArt(g, "Pj", 332.4, 354.9, 22.6, 43.4, [222, 38, 48]);
        }
        break;
      case "PC-E550": {
        // ENGINEER SOFTWARE と 64kB だけは茶色で印字してある。
        const brown = [72, 52, 38];
        drawEngineer(
          g,
          466.1,
          21.6,
          brown,
          [
            ["ENGINEER", 0, 84.7],
            ["SOFTWARE", 94.9, 194.4],
          ],
          [
            ["SCIENTIFIC", 0.5, 50.4],
            ["CONSTANTS", 55.9, 113.4],
            ["AND", 118, 137.4],
            ["FORMULAS", 142.7, 194.7],
          ],
        );
        caseArt(g, "Kb64Small", 668, 739.4, 22.3, 40.4, brown);
        break;
      }
      case "PC-1490UII":
        caseArt(g, "Kb64", 564.5, 628.6, 24.7, 40.7, colour);
        caseArt(g, "UnivTool", 643.9, 739, 20.5, 44.6, colour);
        break;
      case "PC-1480U":
      case "PC-1490U":
        caseArt(g, "Coop", 682.8, 736.5, 17.6, 43.4, colour);
        break;
    }
  }

  /**
   * ENGINEER SOFTWARE と SCIENTIFIC CONSTANTS AND FORMULAS の 2 行を、写真で測った語の位置に描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {number} left 語の位置の基準になる左端。
   * @param {number} top 1 行目の上端。
   * @param {RGB} color 文字の色。
   * @param {Array<[string, number, number]>} first 1 行目の語と、その左端・右端（left からの距離）。
   * @param {Array<[string, number, number]>} second 2 行目の語と、その左端・右端（left からの距離）。
   */
  function drawEngineer(g, left, top, color, first, second) {
    for (const [word, from, to] of first) {
      lettering(g, ROUND_MARK + word, left + from, left + to, top, top + 9.6, color, false, 0.15);
    }
    // 2 行目は小さく、少し太い。
    for (const [word, from, to] of second) {
      lettering(g, ROUND_MARK + word, left + from, left + to, top + 12.05, top + 19.55, color, false, 0.3);
    }
  }

  /**
   * 型番を、写真で測った型番 measured の字幅に合わせて描く（PC-1490UII の II は、ローマ数字の形を線で描く）。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {number} left 左端。
   * @param {number} top 大文字の上端。
   * @param {number} bottom 大文字の下端。
   * @param {number} width 写真で測った measured の幅。
   * @param {string} measured 幅を測った型番。
   * @param {RGB} colour 文字の色。
   */
  function drawModelName(g, left, top, bottom, width, measured, colour) {
    // PC-1490UII の II は下で線で描く。PC-E500BL(PJ) の刻印は PC-E500 で、PJ の印が横に付く。
    let text = lk.model;
    if (lk.model === "PC-1490UII") {
      text = "PC-1490U";
    } else if (lk.model === "PC-E500BL(PJ)") {
      text = "PC-E500";
    }
    const shape = shapeOf(g, text, false);
    const measuredShape = shapeOf(g, measured, false);
    const right = left + width * (shape.ink > 0 && measuredShape.ink > 0 ? shape.ink / measuredShape.ink : 1);
    lettering(g, text, left, right, top, bottom, colour, false, GROW);
    if (lk.model !== "PC-1490UII") return;
    // Ⅱ：上下の横棒と、その間の 2 本の縦棒。
    const barLeft = right + 1.6;
    const barWidth = (bottom - top) * 0.62;
    lines(g, colour, 1, [barLeft, top + 0.5, barLeft + barWidth, top + 0.5]);
    lines(g, colour, 1, [barLeft, bottom - 0.5, barLeft + barWidth, bottom - 0.5]);
    lines(g, colour, 1, [barLeft + barWidth * 0.3, top + 0.5, barLeft + barWidth * 0.3, bottom - 0.5]);
    lines(g, colour, 1, [barLeft + barWidth * 0.7, top + 0.5, barLeft + barWidth * 0.7, bottom - 0.5]);
  }

  /**
   * PC-E650 の形のケースの、蝶番の棒、ふたの留め具、刻印を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} shell ケースの外形。
   * @param {RGB} body ケースの色。
   * @param {RGB} colour 刻印の色。
   */
  function drawHinge(g, shell, body, colour) {
    const bar = { x: shell.x, y: shell.y, w: shell.w, h: 46 };
    rounded(
      g,
      stops(g, bar, [
        [0, shadeOf(body, -0.08)],
        [0.3, shadeOf(body, 0.14)],
        [0.7, body],
        [1, shadeOf(body, -0.25)],
      ]),
      bar,
      10,
    );

    // 棒の両端はふたの側に付いて回るところで、少し暗い。
    const end = stops(g, bar, [
      [0, shadeOf(body, -0.3)],
      [0.3, shadeOf(body, 0.02)],
      [1, shadeOf(body, -0.5)],
    ]);
    rounded(g, end, { x: shell.x, y: shell.y, w: 12, h: 46 }, 8);
    rounded(g, end, { x: shell.x + shell.w - 12, y: shell.y, w: 12, h: 46 }, 8);
    g.fillStyle = stops(g, { x: shell.x, y: 48, w: shell.w, h: 5 }, [
      [0, shadeOf(body, -0.45)],
      [1, body],
    ]);
    g.fillRect(shell.x + 3, 48, shell.w - 6, 5);

    // ふたを閉じておく留め具と、その横の矢印。
    rounded(g, css(shadeOf(body, -0.55)), { x: 33, y: 11.5, w: 19, h: 17.5 }, 2.5);
    const latch = { x: 35, y: 13.5, w: 13, h: 13.5 };
    rounded(
      g,
      stops(g, latch, [
        [0, shadeOf(body, -0.2)],
        [1, shadeOf(body, -0.45)],
      ]),
      latch,
      2,
    );
    triangle(g, shadeOf(body, 0.35), [62, 19, 67, 21.5, 62, 24]);

    // 刻印。
    caseArt(g, "Sharp", 93, 186.7, 22.6, 35.6, colour);
    lettering(g, "POCKET", 205.4, 243, 28.2, 34.9, colour, false, GROW);
    lettering(g, "COMPUTER", 248, 299.9, 28.2, 34.9, colour, false, GROW);
    // PC-U6000 の型番は、PC-E650 より字の幅が少し広い。
    if (lk.model === "PC-U6000") {
      drawModelName(g, 312.7, 28.2, 34.9, 47.7, "PC-U6000", colour);
    } else {
      drawModelName(g, 312.7, 28.2, 34.9, 39.3, "PC-E650", colour);
    }
    if (lk.model === "PC-E650") {
      caseArt(g, "Kb64", 725, 782.7, 21, 36.5, colour);
    } else if (lk.model === "PC-E500S") {
      lettering(g, "32KB", 725, 782.7, 21, 36.5, colour);
    }
  }

  /**
   * ケース、刻印、液晶の枠とガラスを描く（キーと液晶の中身は含まない）。
   * @param {CanvasRenderingContext2D} g 描く先。
   */
  function drawBody(g) {
    const shell = outline();
    const body = lk.body;
    const bodyLow = lk.bodyLow;
    const radius = isWide() ? 14 : 12;

    // 暗い縁の上に、ケースの面を少し小さく重ねる。
    rounded(g, css(shadeOf(bodyLow, -0.4)), shell, radius);
    rounded(
      g,
      stops(g, shell, [
        [0, body],
        [0.6, shadeOf(body, -0.03)],
        [1, bodyLow],
      ]),
      { x: shell.x + 0.8, y: shell.y + 0.4, w: shell.w - 1.6, h: shell.h - 1.8 },
      radius - 1,
    );

    // ケースの上の部分（ふたの蝶番の棒も）は、ケースと同じ色。
    if (isWide()) {
      drawHinge(g, shell, body, lk.name);
    } else {
      drawBand(g, shell, body, lk.name);
    }
    drawLcdFrame(g, body);

    // キーボードは左右 2 つに分かれ、PC-E500 の形のケースでは PF キーの段の下で段差がある。
    if (isWide()) {
      ridge(g, body, 550, 62, 550, shell.y + shell.h - 3);
    } else {
      ridge(g, body, 498, 60, 498, 386);
      ridge(g, body, 498, 199, 766, 199);
    }
  }

  /**
   * 液晶の枠、ガラス、ドットの下の目印を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {RGB} body ケースの色。
   */
  function drawLcdFrame(g, body) {
    // 液晶は黒い枠の中にある。PC-E500 の形のケースでは、枠の左右に横線が入る。
    const bezel = bezelBox();
    const glass = lcdRegion();
    rounded(g, css(shadeOf(body, 0.12)), { x: bezel.x - 0.6, y: bezel.y - 0.6, w: bezel.w + 1.2, h: bezel.h + 1.8 }, 5);
    rounded(
      g,
      stops(g, bezel, [
        [0, shadeOf(lk.bezel, -0.1)],
        [1, lk.bezel],
      ]),
      bezel,
      4.5,
      [shadeOf(lk.bezel, -0.55), 0.8],
    );
    if (lk.bezelLines) {
      for (let i = 0; i < 7; i++) {
        const y = 114 + i * 10.15;
        lines(g, lk.bezelLines, 0.9, [bezel.x + 1.5, y, glass.x - 2, y]);
        lines(g, lk.bezelLines, 0.9, [glass.x + glass.w + 2, y, bezel.x + bezel.w - 1.5, y]);
      }
    }

    // ガラス。
    rounded(g, css(shadeOf(lk.bezel, -0.6)), { x: glass.x - 1, y: glass.y - 1, w: glass.w + 2, h: glass.h + 2 }, 2.5);
    rounded(
      g,
      stops(g, glass, [
        [0, GLASS_TOP],
        [1, GLASS_BOTTOM],
      ]),
      glass,
      2,
    );

    // ドットの下に並ぶ小さな目印。6 列（1 文字の幅）に 1 つ。
    const dots = dotRegion();
    const dotW = dots.w / LCD_WIDTH;
    const markY = glass.y + glass.h + (isWide() ? 2.4 : 3.8);
    g.fillStyle = css([196, 198, 194]);
    for (let i = 0; i < LCD_WIDTH / 6; i++) g.fillRect(dots.x + (6 * i + 2.5) * dotW, markY, dotW * 1.1, 1.1);
    if (lk.model === "PC-U6000") lettering(g, "UNIV.TOOL", 445, 487, 75, 80.5, lk.marks, false);
  }

  /**
   * ◀ ▶ キーを囲む「PLAY BACK」の枠を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   */
  function drawTransportFrame(g) {
    const frame = transportBox();
    const left = frame.x;
    const width = frame.w;
    const top = frame.y;
    const bottom = frame.y + frame.h;
    const cap = isWide() ? 6.8 : 6.3;
    const colour = lk.marks;
    // PLAY の左右の端と、BACK の左右の端（枠の幅を 1 として）。
    const words = isWide() ? [0.1, 0.375, 0.46, 0.9] : [0.107, 0.487, 0.514, 0.889];

    // 左、下、右の辺と、文字の両側に残る上の辺。
    lines(g, colour, 1, [left, top, left, bottom, left + width, bottom, left + width, top]);
    lines(g, colour, 1, [left, top, left + width * words[0] - 1.5, top]);
    lines(g, colour, 1, [left + width * words[3] + 1.5, top, left + width, top]);
    lettering(g, "PLAY", left + width * words[0], left + width * words[1], top - cap / 2, top + cap / 2, colour, false);
    lettering(g, "BACK", left + width * words[2], left + width * words[3], top - cap / 2, top + cap / 2, colour, false);
  }

  /**
   * キーの面の色。
   * @param {Key} keyTop キー。
   * @returns {RGB} 種類（style）と機種で決まる色。
   */
  const faceOf = keyTop => {
    switch (keyTop.style) {
      case STYLE.LETTER:
        return lk.letter;
      case STYLE.PF:
        return lk.pf;
      case STYLE.ENTER:
      case STYLE.SMALL:
        return lk.small;
      case STYLE.SCIENCE:
        return lk.fn;
      case STYLE.NUMBER:
        return lk.num;
      case STYLE.SHIFT:
        return lk.colouredKeys ? lk.gold : lk.small;
      case STYLE.MENU:
        return lk.colouredKeys ? lk.green : lk.small;
      case STYLE.CLEAR:
        return lk.colouredKeys ? lk.red : lk.fn;
      default:
        return lk.small;
    }
  };

  /**
   * キートップの文字の色。
   * @param {Key} keyTop キー。
   * @returns {RGB} 種類（style）と機種で決まる色。
   */
  const textOf = keyTop => {
    switch (keyTop.style) {
      case STYLE.SHIFT:
        return lk.colouredKeys ? shadeOf(lk.gold, -0.76) : GOLD_TEXT;
      case STYLE.MENU:
        return lk.colouredKeys ? LETTERING : GREEN_TEXT;
      case STYLE.CLEAR:
        return lk.colouredKeys ? LETTERING : RED_TEXT;
      default:
        return LETTERING;
    }
  };

  /**
   * キーの形のパスを作る（塗りも線も引かない）。ENTER は下が広い L の形で、左の段のキーの下まで届く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop キー（style が STYLE.ENTER なら ENTER の形）。
   * @param {Box} box キーの範囲。
   * @param {number} radius 角の半径（ENTER の形では使わない）。
   */
  function keyShape(g, keyTop, box, radius) {
    g.beginPath();
    if (keyTop.style !== STYLE.ENTER) {
      g.roundRect(box.x, box.y, box.w, box.h, Math.max(0, Math.min(radius, box.w / 2, box.h / 2)));
      return;
    }
    // 左上の欠けた所の幅と高さ。
    const notchW = isWide() ? 8 : 7.3;
    const notchH = box.h * (isWide() ? 0.68 : 0.62);
    g.moveTo(box.x + notchW, box.y);
    g.lineTo(box.x + box.w, box.y);
    g.lineTo(box.x + box.w, box.y + box.h);
    g.lineTo(box.x, box.y + box.h);
    g.lineTo(box.x, box.y + notchH);
    g.lineTo(box.x + notchW, box.y + notchH);
    g.closePath();
  }

  /**
   * キーを 1 つ、まわりの印字と一緒に描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop 描くキー（style が STYLE.RESET なら RESET 穴）。
   */
  function drawKey(g, keyTop) {
    const at = { x: keyTop.x, y: keyTop.y, w: keyTop.w, h: keyTop.h };
    const down = pressed.has(keyTop.id);
    if (keyTop.style === STYLE.RESET) {
      drawReset(g, at, down);
      return;
    }
    drawLegends(g, keyTop, at);
    const top = drawKeyTop(g, keyTop, at, down);
    drawKeyLabel(g, keyTop, top);
    if (keyTop.lower) drawKanaMark(g, keyTop.lower, at, lk.marks);
  }

  /**
   * キーの面と手前の側面を描く。押すと面が下がり、側面が隠れる。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop キー。
   * @param {Box} at キーの範囲。
   * @param {boolean} down 押した見た目にするか。
   * @returns {Box} 面の範囲（文字を置く所）。
   */
  function drawKeyTop(g, keyTop, at, down) {
    const side = Math.max(1.6, Math.min(2.8, at.h * 0.12));
    const radius = keyTop.style === STYLE.NUMBER ? 3 : 2.2;
    const sink = down ? side * 0.7 : 0;
    const face = down ? PRESSED : faceOf(keyTop);

    // まわりの影。
    keyShape(g, keyTop, { x: at.x - 0.5, y: at.y + 0.6, w: at.w + 1, h: at.h + 0.6 }, radius + 0.5);
    g.fillStyle = "rgba(0,0,0,0.353)";
    g.fill();

    // 側面（面より暗い）。
    keyShape(g, keyTop, at, radius);
    g.fillStyle = css(shadeOf(face, -0.42));
    g.fill();
    g.lineWidth = 0.5;
    g.strokeStyle = css(shadeOf(face, -0.62));
    g.stroke();

    // 面（上ほど明るい）。
    const top = { x: at.x + 0.5, y: at.y + 0.3 + sink, w: at.w - 1, h: at.h - side - 0.3 };
    keyShape(g, keyTop, top, radius);
    g.fillStyle = stops(g, top, [
      [0, shadeOf(face, 0.14)],
      [0.25, shadeOf(face, 0.04)],
      [1, shadeOf(face, -0.04)],
    ]);
    g.fill();
    return top;
  }

  /**
   * キートップの文字か絵を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop キー。
   * @param {Box} top 面の範囲。
   */
  function drawKeyLabel(g, keyTop, top) {
    const colour = textOf(keyTop);
    const centreX = top.x + top.w / 2;
    const centreY = top.y + top.h / 2;
    const faceHeight = top.h;
    const faceWidth = top.w;
    switch (keyTop.label) {
      case "↵":
        drawEnter(g, top, colour);
        break;
      case "↕":
        drawTextKey(g, top, colour);
        break;
      case "◀":
      case "▶":
      case "▼":
      case "▲":
        drawArrow(g, keyTop.label, centreX, centreY, faceHeight, colour);
        break;
      case "↓":
      case "↑":
        drawStraightArrow(
          g,
          keyTop.label === "↑",
          centreX,
          centreY,
          Math.min(faceHeight * 0.62, faceWidth * 0.4),
          colour,
        );
        break;
      case "√":
        drawRoot(g, centreX, centreY, faceHeight, colour);
        break;
      case "•":
        g.beginPath();
        g.arc(centreX, centreY, faceHeight * 0.11, 0, Math.PI * 2);
        g.fillStyle = css(colour);
        g.fill();
        break;
      default: {
        // 文字はキーの幅が許すだけ高くし、入らなければ狭める。
        if (keyTop.minor) {
          const main = Math.min(faceWidth * 0.46, faceHeight * 0.78);
          legendText(g, keyTop.label, top.x + faceWidth * 0.37, centreY, main, colour, 1, faceWidth * 0.5);
          legendText(
            g,
            keyTop.minor,
            top.x + faceWidth * 0.74,
            centreY + main * 0.08,
            main * 0.8,
            colour,
            1,
            faceWidth * 0.3,
          );
          break;
        }
        const [cap, squeeze] = labelSize(keyTop, faceWidth, faceHeight);
        legendText(g, keyTop.label, centreX, centreY, cap, colour, squeeze, faceWidth * 0.88);
      }
    }
  }

  /**
   * キートップの文字の大きさ。キーの種類ごとに、実機の写真に合わせてある。
   * @param {Key} keyTop キー。
   * @param {number} faceWidth 面の幅。
   * @param {number} faceHeight 面の高さ。
   * @returns {[number, number]} [大文字の高さ, 横の倍率]。
   */
  function labelSize(keyTop, faceWidth, faceHeight) {
    const single = [...keyTop.label].length === 1;
    switch (keyTop.style) {
      case STYLE.LETTER:
        if (single) return [Math.min(faceWidth * 0.39, faceHeight * 0.8), 1];
        break;
      case STYLE.NUMBER:
        if (single) return [Math.min(faceWidth * 0.48, faceHeight * 0.78), 1];
        return [Math.min(faceWidth * 0.4, faceHeight * 0.64), 0.86];
      case STYLE.PF:
        return [faceHeight * 0.8, 0.92];
      case STYLE.SCIENCE:
      case STYLE.CLEAR:
        return [Math.min(faceWidth * 0.34, faceHeight * 0.7), 0.9];
    }
    return [Math.min(faceWidth * 0.39, faceHeight * 0.74), 0.8];
  }

  /**
   * 文字に日本語の字があるか。
   * @param {string} text 文字。
   * @returns {boolean} 255 を超える字があれば true。
   */
  const hasKana = text => [...text].some(char => char.charCodeAt(0) > 255);

  /**
   * キーの上の印字（SHIFT の文字、関数キーの 2ndF の機能、PF キーの機能名、メモリ）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop キー。
   * @param {Box} at キーの範囲。
   */
  function drawLegends(g, keyTop, at) {
    const wide = isWide();
    const centreX = at.x + at.w / 2;
    // PC-E500 の形のケースは、印字が少し小さい。
    const scale = wide ? 1 : 0.94;
    if (keyTop.shift === "TITLE") {
      // TITLE は、明るい四角の中に暗い字で印字してある。
      const y = at.y - (wide ? 8.8 : 7.9);
      const box = { x: centreX - at.w * 0.45, y: y - 4.4, w: at.w * 0.9, h: 8.8 };
      g.fillStyle = css(lk.marks);
      g.fillRect(box.x, box.y, box.w, box.h);
      legendText(g, "TITLE", centreX, y, 6.4, shadeOf(lk.body, -0.5), 0.8, box.w - 1.5, false);
    } else if (keyTop.style === STYLE.SCIENCE || keyTop.style === STYLE.CLEAR) {
      legendText(g, keyTop.shift, centreX, at.y - (wide ? 8.8 : 7.8), 7.8 * scale, lk.science, 0.86, at.w + 12, wide);
    } else if (keyTop.shift) {
      drawShiftLegend(g, keyTop, at, scale);
    }
    if (!keyTop.extra) return;
    if (keyTop.style === STYLE.PF) {
      const cap = (wide ? 8.4 : 8) * (hasKana(keyTop.extra) ? 0.9 : 1);
      legendText(g, keyTop.extra, centreX, at.y - (wide ? 10.6 : 8.6), cap, lk.pfLabel, 0.92, at.w + 40, true);
    } else {
      const drg = keyTop.extra === "DRG";
      const colour = drg ? lk.function : lk.numLegend;
      legendText(g, keyTop.extra, centreX, at.y - (wide ? 11 : 8.6), 7.4 * scale, colour, 0.86, at.w + 10, !drg);
    }
  }

  /**
   * 関数キーのほかの、キーの上の SHIFT の印字を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Key} keyTop キー。
   * @param {Box} at キーの範囲。
   * @param {number} scale 印字の大きさの倍率（ケースの形で決まる）。
   */
  function drawShiftLegend(g, keyTop, at, scale) {
    const wide = isWide();
    const letter = keyTop.style === STYLE.LETTER;

    // BREAK、小文字、ー、タイマーは白い印字の色、CAL、AER、P↔NP、ANS は機能の色、ほかは記号の色。
    const white = ["ON/BRK", "CAPS", "KANA", "CTRL"].includes(keyTop.id);
    let colour = lk.legend;
    if (white) {
      colour = lk.marks;
    } else if (keyTop.style === STYLE.MENU || keyTop.style === STYLE.ENTER || keyTop.id === "RCL") {
      colour = lk.function;
    }

    // 大文字の高さ。
    let cap = 7.8;
    if (letter) {
      cap = 7.6;
    } else if (hasKana(keyTop.shift)) {
      cap = 6.6;
    }

    // キーの上端から、印字の中心まで。文字キーの印字は少し近い。
    let gap = wide ? 8.8 : 7.8;
    if (letter) gap = wide ? 8 : 6.8;
    const centreX = at.x + at.w / 2;
    legendText(g, keyTop.shift, centreX, at.y - gap, cap * scale, colour, 0.8, at.w + 14, wide && !white);
  }

  /**
   * RESET の穴と文字を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} at 穴の範囲。
   * @param {boolean} down 押した見た目にするか。
   */
  function drawReset(g, at, down) {
    const centreX = at.x + at.w / 2;
    const centreY = at.y + at.h / 2;

    /**
     * 穴の中心に、塗った円を描く。
     * @param {number} radius 半径。
     * @param {RGB} fill 塗る色。
     * @param {[RGB, number] | null} pen 縁の線の色と太さ（null なら引かない）。
     */
    const circle = (radius, fill, pen) => {
      g.beginPath();
      g.arc(centreX, centreY, radius, 0, Math.PI * 2);
      g.fillStyle = css(fill);
      g.fill();
      if (pen) {
        g.lineWidth = pen[1];
        g.strokeStyle = css(pen[0]);
        g.stroke();
      }
    };
    if (isWide()) {
      legendText(g, "RESET", centreX + 0.8, at.y - 11, 7.4, lk.marks, 0.78, 32, false);
      circle(7.2, shadeOf(lk.body, -0.3), [shadeOf(lk.body, 0.2), 1]);
      circle(3.6, down ? PRESSED : [24, 26, 26], null);
    } else {
      legendText(g, "RESET", centreX - 1.8, at.y - 8.4, 7.4, lk.marks, 0.72, 24, false);
      circle(5.4, down ? PRESSED : [20, 21, 22], [shadeOf(lk.body, -0.25), 1]);
    }
  }

  /**
   * ↓ ↑ キーの印字（軸の太い矢印）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {boolean} up 上向きなら true。
   * @param {number} centreX 中心の x。
   * @param {number} centreY 中心の y。
   * @param {number} size 矢印の長さ。
   * @param {RGB} colour 色。
   */
  function drawStraightArrow(g, up, centreX, centreY, size, colour) {
    const half = size / 2;
    const shaft = size * 0.12;
    const head = size * 0.42;
    const wing = size * 0.3;
    const direction = up ? -1 : 1;
    g.fillStyle = css(colour);
    g.fillRect(centreX - shaft / 2, centreY - half + (up ? head * 0.8 : 0), shaft, size - head * 0.8);
    triangle(g, colour, [
      centreX,
      centreY + direction * half,
      centreX - wing,
      centreY + direction * (half - head),
      centreX + wing,
      centreY + direction * (half - head),
    ]);
  }

  /**
   * ENTER キーの印字（下へ降りて左へ曲がる矢印）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} face キーの面の範囲。
   * @param {RGB} colour 色。
   */
  function drawEnter(g, face, colour) {
    const scaleX = face.w / 37;
    const scaleY = face.h / 50;
    const x = face.x + face.w * 0.64;
    const y = face.y + face.h * 0.14;
    // prettier-ignore
    const points = [[0, 0], [0, 25], [-9, 25], [-9, 19.5], [-17, 28.5], [-9, 37.5], [-9, 32], [6, 32], [6, 0], [0, 0]];
    lines(
      g,
      colour,
      1.1,
      points.flatMap(([dx, dy]) => [x + dx * scaleX, y + dy * scaleY]),
    );
  }

  /**
   * ↕ キーの印字（上向きと下向きの三角を、ほぼ接して上下に並べた形）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {Box} face キーの面の範囲。
   * @param {RGB} colour 色。
   */
  function drawTextKey(g, face, colour) {
    const centreX = face.x + face.w / 2;
    const centreY = face.y + face.h / 2;
    const half = face.h * 0.32;
    const tall = face.h * 0.3;
    const gap = face.h * 0.03;
    triangle(g, colour, [centreX, centreY - gap - tall, centreX + half, centreY - gap, centreX - half, centreY - gap]);
    triangle(g, colour, [centreX - half, centreY + gap, centreX + half, centreY + gap, centreX, centreY + gap + tall]);
  }

  /**
   * 塗った三角の矢印（◀ ▶ ▼ ▲）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} arrow "◀"、"▶"、"▼"（ほかは ▲ として描く）。
   * @param {number} centreX 中心の x。
   * @param {number} centreY 中心の y。
   * @param {number} faceHeight キーの面の高さ。
   * @param {RGB} colour 色。
   */
  function drawArrow(g, arrow, centreX, centreY, faceHeight, colour) {
    const halfLength = faceHeight * 0.36;
    const halfWidth = faceHeight * 0.3;
    if (arrow === "◀") {
      triangle(g, colour, [
        centreX - halfLength,
        centreY,
        centreX + halfLength * 0.8,
        centreY - halfWidth,
        centreX + halfLength * 0.8,
        centreY + halfWidth,
      ]);
    } else if (arrow === "▶") {
      triangle(g, colour, [
        centreX + halfLength,
        centreY,
        centreX - halfLength * 0.8,
        centreY - halfWidth,
        centreX - halfLength * 0.8,
        centreY + halfWidth,
      ]);
    } else if (arrow === "▼") {
      triangle(g, colour, [
        centreX,
        centreY + halfWidth,
        centreX - halfLength,
        centreY - halfWidth,
        centreX + halfLength,
        centreY - halfWidth,
      ]);
    } else {
      triangle(g, colour, [
        centreX,
        centreY - halfWidth,
        centreX - halfLength,
        centreY + halfWidth,
        centreX + halfLength,
        centreY + halfWidth,
      ]);
    }
  }

  /**
   * √ キーの印字（根号と上の横棒）を描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {number} centreX 中心の x。
   * @param {number} centreY 中心の y。
   * @param {number} faceHeight キーの面の高さ。
   * @param {RGB} colour 色。
   */
  function drawRoot(g, centreX, centreY, faceHeight, colour) {
    const unit = faceHeight * 0.3;
    lines(g, colour, 1.3, [
      centreX - unit * 1.4,
      centreY,
      centreX - unit * 0.9,
      centreY - unit * 0.2,
      centreX - unit * 0.3,
      centreY + unit,
      centreX + unit * 0.3,
      centreY - unit,
      centreX + unit * 1.8,
      centreY - unit,
    ]);
  }

  /**
   * キーの右下に、かなの句読点（「 」 、 。 ・）を描く。「」のほかは、小さな四角の中に描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   * @param {string} mark "「"、"」"、"、"、"。"（ほかは ・ として描く）。
   * @param {Box} box キーの範囲。
   * @param {RGB} colour 色。
   */
  function drawKanaMark(g, mark, box, colour) {
    const right = box.x + box.w;
    const bottom = box.y + box.h;
    if (mark === "「" || mark === "」") {
      const left = right + 0.5;
      const end = right + 4;
      const top = bottom - 6.5;
      const foot = bottom + 1;
      lines(g, colour, 0.8, mark === "「" ? [end, top, left, top, left, foot] : [end, top, end, foot, left, foot]);
      return;
    }
    const frameLeft = right + 3;
    const frameTop = bottom - 5;
    const frameWidth = 6;
    const frameHeight = 6.5;
    g.lineWidth = 0.8;
    g.strokeStyle = css(colour);
    g.strokeRect(frameLeft, frameTop, frameWidth, frameHeight);
    if (mark === "、") {
      lines(g, colour, 0.8, [
        frameLeft + 1.2,
        frameTop + frameHeight - 2.6,
        frameLeft + 2.4,
        frameTop + frameHeight - 1.2,
      ]);
    } else if (mark === "。") {
      g.beginPath();
      g.arc(frameLeft + 1.9, frameTop + frameHeight - 1.9, 1, 0, Math.PI * 2);
      g.lineWidth = 0.8;
      g.strokeStyle = css(colour);
      g.stroke();
    } else {
      g.beginPath();
      g.arc(frameLeft + frameWidth / 2, frameTop + frameHeight / 2, 0.9, 0, Math.PI * 2);
      g.fillStyle = css(colour);
      g.fill();
    }
  }

  // ---- ガラス：ドットと表示シンボル（LcdGlass、DrawDots、DrawSymbolLayer） ----
  // 色は、エミュレータの既定のコントラストのときのもの。
  /** 点灯した所の色。 */
  const INK = [48, 74, 60];
  /** 消えた表示シンボルの色（実機と同じく、うっすら見える）。 */
  const GHOST = [138, 167, 132];
  /** ガラスの地の緑（BATT のように、塗った形の中に抜いて書く文字の色）。 */
  const GLASS = [175, 201, 158];
  /** リアル表示で、ドットが 1 マスの幅に占める割合。 */
  const DOT_FILL_X = 0.82;
  /** リアル表示で、ドットが 1 マスの高さに占める割合。 */
  const DOT_FILL_Y = 0.86;
  /** リアル表示で、消えたドットの濃さ（0〜1）。 */
  const UNLIT = 0.07;
  /** リアル表示（ドットのすき間を見せる）か。 */
  let real = !!saved.real;
  /** 今のドット。1 行 30 バイトを 32 行、左のドットが上のビット。 */
  let pixels = new Uint8Array((LCD_WIDTH * LCD_HEIGHT) / 8);

  /**
   * 点滅で灰色を出しているときの、ドットごとの見た目の濃さ（0〜255、行の順）。点滅がなければ null。
   * @type {Uint8Array | null}
   */
  let shade = null;

  /**
   * 前のフレームから、液晶の走査が行を選んだときに点いていた割合（0〜255、行の順）。今のドットと同じなら null。
   * @type {Uint8Array | null}
   */
  let scan = null;

  /**
   * 今のドットの濃さ。
   * @param {number} i ドットの番号（行×240＋列）。
   * @returns {number} 点いていれば 255、消えていれば 0。
   */
  const dotOf = i => ((pixels[i >> 3] >> (7 - (i & 7))) & 1) * 255;
  /** 実機に近い残像を出すか。 */
  let afterimage = !!saved.afterimage;

  /**
   * 描くドットの濃さ。残像を出しているときは残像の計算結果、ほかは灰色の濃さか今のドット。
   * @param {number} i ドットの番号（行×240＋列）。
   * @returns {number} 0〜255。
   */
  const level = i => {
    if (afterimage) return seen[i];
    return shade ? shade[i] : dotOf(i);
  };

  /** 表示シンボルのバイト（コアの e500_symbols の 0、4、5、6 番）。点いているシンボルのビットが 1。 */
  let symbols = [0, 0, 0, 0];
  /** 1 ドットを 1 画素で描く canvas（リアル表示でないとき、伸ばして貼る）。 */
  const lcd = document.createElement("canvas");
  lcd.width = LCD_WIDTH;
  lcd.height = LCD_HEIGHT;
  /** lcd の描く先。 */
  const lcdG = /** @type {CanvasRenderingContext2D} */ (lcd.getContext("2d"));
  /** lcd に書き込む画素。 */
  const lcdImage = lcdG.createImageData(LCD_WIDTH, LCD_HEIGHT);

  // ---- 実機に近い残像（LcdMotion）。PC-E500 と PC-E650 を撮影して測ったもの ----
  // ドットの濃さ D（遮る光の割合。全点灯を 1 とする）は、それ自体がゆっくり動く。点けているあいだは a (1−D)^q の速さで
  // 増え、消しているあいだは b D^s の速さで減る。駆動には、液晶の走査が行を選んだときのドットの値を使うので、
  // フレームに近い周期で開始ラインを切り替えると、実機と同じうなりが出る。また、ドットは同じ縦の線（左右の半分で
  // x 列と 239−x 列）の、反対の半分で点いているドットの割合に応じて、少し濃く見える（クロストーク）。

  /**
   * 液晶の値。a と q は点く速さ（a は 1/秒、q は指数）、b と s は消える速さ（同じく）、x はクロストークの強さ。
   * @typedef {{ a: number, q: number, b: number, s: number, x: number }} Glass
   */

  /** PC-E500 の形の機種の液晶の値。 */
  const E500_GLASS = { a: 12.1, q: 0.774, b: 13.08, s: 1.192, x: 0.106 };
  /** PC-E650 の形の機種の液晶の値。 */
  const E650_GLASS = { a: 32.49, q: 1.253, b: 6.0, s: 0.251, x: 0.287 };
  /** REAL_SHADE の段の数。 */
  const CURVE = 1024;

  /** 見える濃さ（光の量、0〜CURVE-1）から、ガラスにインクの色を重ねる割合（0〜255）への表。 */
  const REAL_SHADE = (() => {
    /**
     * sRGB の値を、光の量（リニア）にする。
     * @param {number} channel sRGB の値（0〜255）。
     * @returns {number} 光の量（0〜1）。
     */
    const linear = channel => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    };

    /**
     * 光の量（リニア）を、sRGB の値にする。
     * @param {number} light 光の量（0〜1）。
     * @returns {number} sRGB の値（0〜1）。
     */
    const encode = light => (light <= 0.0031308 ? light * 12.92 : 1.055 * Math.pow(light, 1 / 2.4) - 0.055);

    /**
     * 色の明るさ。
     * @param {RGB} colour 色。
     * @returns {number} 光の量（0〜1）。
     */
    const light = colour => 0.2126 * linear(colour[0]) + 0.7152 * linear(colour[1]) + 0.0722 * linear(colour[2]);
    const glass = light(GLASS);
    const ink = light(INK);
    const glassValue = encode(glass);
    const inkValue = encode(ink);
    const table = new Uint8Array(CURVE);
    for (let i = 0; i < CURVE; i++) {
      const darkness = i / (CURVE - 1);
      const mix = (glassValue - encode(glass - darkness * (glass - ink))) / (glassValue - inkValue);
      table[i] = Math.max(0, Math.min(255, Math.round(mix * 255)));
    }
    return table;
  })();

  /**
   * 点けたまま t 秒たったときの濃さ。dD/dt = a (1−D)^q を解いたもの。
   * @param {number} darkness 今の濃さ（0〜1）。
   * @param {number} seconds 点けている時間（秒。0 以下なら変えない）。
   * @param {Glass} glass 液晶の値（a と q を使う）。
   * @returns {number} 濃さ（0〜1）。
   */
  function rise(darkness, seconds, glass) {
    if (darkness >= 1 || seconds <= 0) return darkness;
    const rest = 1 - darkness;
    let left;
    if (Math.abs(glass.q - 1) < 1e-6) {
      left = rest * Math.exp(-glass.a * seconds);
    } else if (glass.q < 1) {
      const power = Math.pow(rest, 1 - glass.q) - (1 - glass.q) * glass.a * seconds;
      left = power > 0 ? Math.pow(power, 1 / (1 - glass.q)) : 0;
    } else {
      left = Math.pow(Math.pow(rest, 1 - glass.q) + (glass.q - 1) * glass.a * seconds, 1 / (1 - glass.q));
    }
    return 1 - left;
  }

  /**
   * 消したまま t 秒たったときの濃さ。dD/dt = −b D^s を解いたもの。
   * @param {number} darkness 今の濃さ（0〜1）。
   * @param {number} seconds 消している時間（秒。0 以下なら変えない）。
   * @param {Glass} glass 液晶の値（b と s を使う）。
   * @returns {number} 濃さ（0〜1）。
   */
  function fall(darkness, seconds, glass) {
    if (darkness <= 0 || seconds <= 0) return darkness;
    if (Math.abs(glass.s - 1) < 1e-6) return darkness * Math.exp(-glass.b * seconds);
    if (glass.s < 1) {
      const power = Math.pow(darkness, 1 - glass.s) - (1 - glass.s) * glass.b * seconds;
      return power > 0 ? Math.pow(power, 1 / (1 - glass.s)) : 0;
    }
    return Math.pow(Math.pow(darkness, 1 - glass.s) + (glass.s - 1) * glass.b * seconds, 1 / (1 - glass.s));
  }

  /** ドットごとの濃さ D（0〜1、行の順）。 */
  const dark = new Float32Array(LCD_WIDTH * LCD_HEIGHT);
  /** 列ごとの濃さの平均（クロストークに使う）。 */
  const columnShare = new Float32Array(LCD_WIDTH);
  /** クロストークまで入れた、描く濃さ（0〜255、行の順）。 */
  const seen = new Uint8Array(LCD_WIDTH * LCD_HEIGHT);
  /** dark を最後に進めた時刻（秒）。負なら、次に今のドットから始め直す。 */
  let darkAt = -1;
  /** dark を PC-E650 の形の液晶で進めたか（機種が変われば始め直す）。 */
  let darkWide = false;

  /**
   * 濃さを、走査で点いていた割合に向けて now まで進め、seen を作り直す。
   * 初めてのとき、時刻が戻ったとき、液晶が変わったときは、今の割合から始め直す。1 回に進めるのは 1 秒まで。
   * @param {number} now 今の時刻（秒）。
   * @returns {boolean} まだ変わっている途中のドットがあれば true。
   */
  function settle(now) {
    const glass = isWide() ? E650_GLASS : E500_GLASS;
    const wide = isWide();
    const restart = darkAt < 0 || now < darkAt || darkWide !== wide;
    const elapsed = restart ? 0 : Math.min(now - darkAt, 1);
    darkAt = now;
    darkWide = wide;
    // 駆動は走査の値。なければ（走査の値を出せないコアか、途中の濃さのドットがないとき）灰色の濃さか、今のドット。
    const drive = scan ?? shade;
    let settling = false;
    for (let i = 0; i < dark.length; i++) {
      let darkness = dark[i];
      const driven = drive ? drive[i] : dotOf(i);
      if (restart) {
        dark[i] = driven / 255;
        continue;
      }
      if ((driven === 0 && darkness === 0) || (driven === 255 && darkness === 1)) continue;
      // 点いていた割合の時間だけ点け、残りは消す。消す時間は、点ける時間の前後に半分ずつ置く。
      const on = (elapsed * driven) / 255;
      const off = (elapsed - on) / 2;
      const before = darkness;
      darkness = fall(rise(fall(darkness, off, glass), on, glass), off, glass);
      // 途中の濃さで駆動されたドットは 0 にも 1 にもならないので、ほとんど動かなくなれば（1 秒に 2 % 未満）着いたとする。
      // そうしないと、灰色の画面で一時停止しているあいだ、ずっと描き直すことになる。
      if (driven === 0 && darkness < 0.5 / 255) {
        darkness = 0;
      } else if (driven === 255 && darkness > 1 - 0.5 / 255) {
        darkness = 1;
      } else if (driven === 0 || driven === 255 || elapsed === 0 || Math.abs(darkness - before) > 0.02 * elapsed) {
        settling = true;
      }
      dark[i] = darkness;
    }

    // クロストーク：反対の半分の列の濃さに応じて、少し濃く見える。
    for (let x = 0; x < LCD_WIDTH; x++) {
      let sum = 0;
      for (let y = 0; y < LCD_HEIGHT; y++) sum += dark[y * LCD_WIDTH + x];
      columnShare[x] = sum / LCD_HEIGHT;
    }
    for (let i = 0; i < dark.length; i++) {
      const look = dark[i] + glass.x * (1 - dark[i]) * columnShare[LCD_WIDTH - 1 - (i % LCD_WIDTH)];
      seen[i] = REAL_SHADE[Math.round(Math.max(0, Math.min(1, look)) * (CURVE - 1))];
    }
    return settling;
  }

  /**
   * 液晶の 240×32 ドットを描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   */
  function drawLcd(g) {
    const region = dotRegion();
    if (!real) {
      // ふつうの表示：ドットをすき間なく並べ、消えたドットはガラスのまま。
      const data = lcdImage.data;
      for (let i = 0; i < LCD_WIDTH * LCD_HEIGHT; i++) {
        data[i * 4] = INK[0];
        data[i * 4 + 1] = INK[1];
        data[i * 4 + 2] = INK[2];
        data[i * 4 + 3] = level(i);
      }
      lcdG.putImageData(lcdImage, 0, 0);
      g.imageSmoothingEnabled = false;
      g.drawImage(lcd, region.x, region.y, region.w, region.h);
      g.imageSmoothingEnabled = true;
      return;
    }
    // リアル表示：ドットを隣と離して描き、消えたドットもうっすら見せる。
    const cellWidth = region.w / LCD_WIDTH;
    const cellHeight = region.h / LCD_HEIGHT;
    const dotWidth = cellWidth * DOT_FILL_X;
    const dotHeight = cellHeight * DOT_FILL_Y;
    g.fillStyle = css(INK, UNLIT);
    for (let y = 0; y < LCD_HEIGHT; y++) {
      for (let x = 0; x < LCD_WIDTH; x++) {
        g.fillRect(region.x + x * cellWidth, region.y + y * cellHeight, dotWidth, dotHeight);
      }
    }

    // 点いているドットを、濃さに合わせて重ねる。
    g.fillStyle = css(INK);
    for (let i = 0; i < LCD_WIDTH * LCD_HEIGHT; i++) {
      const darkness = level(i);
      if (darkness === 0) continue;
      g.globalAlpha = darkness / 255;
      g.fillRect(
        region.x + (i % LCD_WIDTH) * cellWidth,
        region.y + Math.floor(i / LCD_WIDTH) * cellHeight,
        dotWidth,
        dotHeight,
      );
    }
    g.globalAlpha = 1;
  }

  // The legends: name, left and right edges（scripts/video-labels.js がこの行を目印にする）
  // 表示シンボルの位置は、写真で測った値。
  /** 表示シンボルの上の段の中心（ドットの行。液晶の上端より上なので負）。 */
  const UPPER = -7.0;
  /** 表示シンボルの下の段の中心（ドットの行）。 */
  const LOWER = -2.1;
  /** 表示シンボルの大文字の高さ（ドット）。 */
  const CAP_DOTS = 2.35;

  /**
   * 表示シンボル。[名前, 左端, 右端（ドットの列）, 段, symbols の何番目のバイトか, 点灯のビット, 前のシンボルに続くか]。
   * BATT は形が違うので、drawSymbols が別に描く。
   * @type {Array<[string, number, number, number, number, number, boolean]>}
   */
  // prettier-ignore
  const LEGENDS = [
    ["BUSY", 4.2, 17.4, LOWER, 0, 1, false], ["DBL", 24.3, 33.9, LOWER, 0, 8, false],
    ["RUN", 39.3, 49.2, LOWER, 0, 2, false], ["PRO", 54.3, 64.5, LOWER, 0, 4, false],
    ["DE", 114.2, 120.6, UPPER, 2, 16, false], ["G", 121.2, 124.8, UPPER, 2, 8, true], ["RAD", 125.7, 135.3, UPPER, 2, 4, true],
    ["HYP", 140.7, 150.6, UPPER, 1, 4, false], ["2ndF", 119.4, 131.4, LOWER, 1, 16, false], ["CAPS", 136.5, 150.3, LOWER, 1, 8, false],
    ["PRINT", 186, 201.3, UPPER, 2, 1, false],
    ["カナ", 181.2, 188.7, LOWER, 1, 2, false], ["小文字", 192.3, 205.8, LOWER, 1, 1, false], ["E", 208.2, 211.8, LOWER, 2, 2, false]
  ];

  /**
   * 表示シンボルを、点いていれば濃く、消えていれば薄く描く。
   * @param {CanvasRenderingContext2D} g 描く先。
   */
  function drawSymbols(g) {
    const dots = dotRegion();
    const dotW = dots.w / LCD_WIDTH;
    const dotH = dots.h / LCD_HEIGHT;
    const cap = CAP_DOTS * dotH;
    let previousFrom = 0;
    let previousAt = 0;
    for (const [name, from, to, row, page, mask, joined] of LEGENDS) {
      const left = joined ? previousAt + (from - previousFrom) * dotW : dots.x + from * dotW;
      const middle = dots.y + row * dotH;
      lettering(
        g,
        name,
        left,
        left + (to - from) * dotW,
        middle - cap / 2,
        middle + cap / 2,
        (symbols[page] & mask) !== 0 ? INK : GHOST,
      );
      previousFrom = from;
      previousAt = left;
    }

    // BATT：電池の形に塗り、文字を抜いて書く。
    const battX = dots.x + 219.7 * dotW;
    const battMiddle = dots.y + LOWER * dotH;
    g.fillStyle = css((symbols[3] & 1) !== 0 ? INK : GHOST);
    g.fillRect(battX, battMiddle - 1.6 * dotH, 15.9 * dotW, 3.2 * dotH);
    g.fillRect(battX - 1.3 * dotW, battMiddle - 0.67 * dotH, 1.3 * dotW + 0.6, 1.34 * dotH);
    lettering(g, "BATT", battX + 2.4 * dotW, battX + 14.2 * dotW, battMiddle - cap / 2, battMiddle + cap / 2, GLASS);
  }

  // ---- 見せる範囲：本体の全体（エミュレータの絵と同じ、高さ 400）か、ガラスだけ ----
  /** "body" なら本体の全体、"screen" ならガラスだけ。 */
  let view = saved.view === "body" ? "body" : "screen";

  /**
   * 今の表示で見せる範囲。
   * @returns {Box} 範囲（仮想の座標）。
   */
  function viewArea() {
    if (view === "screen") return lcdRegion();
    const origin = canvasOrigin();
    return { x: origin.x, y: origin.y, w: canvasWidth(), h: 400 };
  }

  /**
   * 画面だけの表示の地を描く。ガラスの色を、角を丸めずに端まで塗る。
   * @param {CanvasRenderingContext2D} g 描く先。
   */
  function drawGlass(g) {
    const area = lcdRegion();
    g.fillStyle = stops(g, area, [
      [0, GLASS_TOP],
      [1, GLASS_BOTTOM],
    ]);
    g.fillRect(area.x, area.y, area.w, area.h);
  }

  // ---- ページに出す ----
  /** 本体の絵を出す canvas。キー入力もここで受ける。 */
  const device = /** @type {HTMLCanvasElement} */ ($("device"));
  /** device の描く先。 */
  const g = /** @type {CanvasRenderingContext2D} */ (device.getContext("2d"));
  /** 変わることの少ない絵（ケースとキー、またはガラス）を描いておく canvas。液晶とシンボルは、毎回この上に重ねる。 */
  const chrome = document.createElement("canvas");
  /** chrome の描く先。 */
  const chromeG = /** @type {CanvasRenderingContext2D} */ (chrome.getContext("2d"));
  /** 仮想の座標の 1 が、canvas の何画素か。 */
  let scale = 1;
  /** chrome を描き直す必要があるか。 */
  let chromeDirty = true;

  /** 表示の大きさに合わせて canvas の画素数を決め、全部描き直す。 */
  function resize() {
    const ratio = window.devicePixelRatio || 1;
    const area = viewArea();
    device.style.aspectRatio = `${area.w} / ${area.h}`;
    const cssWidth = Math.max(240, device.clientWidth);
    scale = (cssWidth * ratio) / area.w;
    const width = Math.round(area.w * scale);
    const height = Math.round(area.h * scale);
    if (device.width !== width || device.height !== height) {
      device.width = width;
      device.height = height;
      chrome.width = width;
      chrome.height = height;
    }
    chromeDirty = true;
    paint();
  }

  /** 今の状態を device に描く。残像が残っているあいだは、次の描画の機会にまた描く。 */
  function paint() {
    if (chromeDirty) {
      chromeG.setTransform(1, 0, 0, 1, 0, 0);
      chromeG.clearRect(0, 0, chrome.width, chrome.height);
      const area = viewArea();
      chromeG.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
      if (view === "screen") {
        drawGlass(chromeG);
      } else {
        drawBody(chromeG);
        drawTransportFrame(chromeG);
        for (const keyTop of keys) drawKey(chromeG, keyTop);
      }
      chromeDirty = false;
    }

    // 描いておいたケースの上に、液晶とシンボルを重ねる。
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, device.width, device.height);
    g.drawImage(chrome, 0, 0);
    const area = viewArea();
    g.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
    // 残像は、フレームが届かなくても、すべてのドットが着くまで時計で進める。
    const settling = afterimage && settle(performance.now() / 1000);
    drawLcd(g);
    drawSymbols(g);
    if (settling) schedule();
  }

  /** 次の描画を頼んであるか。 */
  let painting = false;

  /** 次の描画の機会に描く（それまでに何度呼んでも 1 回だけ）。 */
  const schedule = () => {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      paint();
    });
  };

  new ResizeObserver(resize).observe(device);

  // ---- キー：ケースの上のマウスと、PC のキーボード ----

  /**
   * クリックして押したままにしている SHIFT、CTRL の名前。
   * @type {Set<string>}
   */
  const latched = new Set();
  /** クリックすると、次のキーまで押したままになるキー。 */
  const MODIFIERS = new Set(["SHIFT", "CTRL"]);

  /**
   * キーを押した、または放したことを拡張に伝え、絵に出す。
   * @param {string} name キーの名前。
   * @param {boolean} down 押したなら true。
   */
  function key(name, down) {
    vscode.postMessage({ type: "key", name, down });
    // 見た目がもう同じなら、描き直さない。
    if (pressed.has(name) === down) return;
    if (down) {
      pressed.add(name);
    } else {
      pressed.delete(name);
    }
    chromeDirty = true;
    schedule();
  }

  /**
   * マウスの下のキー。
   * @param {PointerEvent} event マウスの操作。
   * @returns {Key | undefined} キー。キーの上でないとき、画面だけの表示のときは undefined。
   */
  function keyAt(event) {
    if (view === "screen") return undefined;
    const bounds = device.getBoundingClientRect();
    const area = viewArea();
    const x = area.x + ((event.clientX - bounds.left) * area.w) / bounds.width;
    const y = area.y + ((event.clientY - bounds.top) * area.h) / bounds.height;
    return keys.find(
      candidate =>
        x >= candidate.x && x < candidate.x + candidate.w && y >= candidate.y && y < candidate.y + candidate.h,
    );
  }

  /**
   * マウスで押しているキーの名前。
   * @type {string | undefined}
   */
  let mouseKey;
  device.addEventListener("pointermove", e => {
    device.style.cursor = keyAt(e) ? "pointer" : "default";
  });

  device.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    const clicked = keyAt(e);
    device.focus();
    if (!clicked) return;
    e.preventDefault();
    if (clicked.id === "RESET") {
      vscode.postMessage({ type: "control", action: "reset" });
      return;
    }
    // クリックした SHIFT と CTRL は、エミュレータと同じく、次のキーまで押したままにする。
    if (MODIFIERS.has(clicked.id)) {
      if (latched.has(clicked.id)) {
        latched.delete(clicked.id);
        key(clicked.id, false);
      } else {
        latched.add(clicked.id);
        key(clicked.id, true);
      }
      return;
    }
    device.setPointerCapture(e.pointerId);
    mouseKey = clicked.id;
    key(clicked.id, true);
  });

  /** マウスで押していたキーと、押したままの SHIFT、CTRL を放す。 */
  const mouseUp = () => {
    if (!mouseKey) return;
    key(mouseKey, false);
    mouseKey = undefined;
    for (const modifier of latched) key(modifier, false);
    latched.clear();
  };

  device.addEventListener("pointerup", mouseUp);
  device.addEventListener("pointercancel", mouseUp);

  /**
   * PC のキー（KeyboardEvent の key）と、本体のキーの名前。ほかの文字のキーは、文字として送る。
   * @type {Record<string, string>}
   */
  // prettier-ignore
  const SPECIAL = {
    Enter: "ENTER", Backspace: "BS", Delete: "DEL", Insert: "INS",
    ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT", ArrowRight: "RIGHT",
    Escape: "ON/BRK", F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "MENU", F7: "BASIC", F8: "2ndF", Control: "CTRL"
  };

  /**
   * PC のキーボードで押している本体のキーの名前。
   * @type {Set<string>}
   */
  const pcDown = new Set();

  // PC のキーボード：本体のキーに当たるものは押したことと放したことを伝え、文字は 1 文字ずつ送る。
  device.addEventListener("keydown", e => {
    const special = SPECIAL[e.key];
    if (special) {
      e.preventDefault();
      if (!e.repeat && !pcDown.has(special)) {
        pcDown.add(special);
        key(special, true);
      }
      return;
    }
    if (e.key.length === 1 && !e.altKey && !e.metaKey) {
      e.preventDefault();
      if (!e.repeat) vscode.postMessage({ type: "type", text: e.key });
    }
  });

  device.addEventListener("keyup", e => {
    const special = SPECIAL[e.key];
    if (special && pcDown.delete(special)) {
      e.preventDefault();
      key(special, false);
    }
  });

  // 入力の的から外れると、キーを放したことが届かないので、ここで全部放す。
  device.addEventListener("blur", () => {
    for (const name of pcDown) key(name, false);
    pcDown.clear();
  });

  // ---- 上の操作の列と、文字を送る欄 ----
  /** 本体が動いているか。 */
  let running = false;
  $("run").addEventListener("click", () =>
    vscode.postMessage({ type: "control", action: running ? "pause" : "continue" }),
  );
  $("reset").addEventListener("click", () => vscode.postMessage({ type: "control", action: "reset" }));
  $("copy").addEventListener("click", () => vscode.postMessage({ type: "control", action: "copy" }));
  $("debugger").addEventListener("click", () => vscode.postMessage({ type: "control", action: "debugger" }));
  $("start").addEventListener("click", () => vscode.postMessage({ type: "control", action: "start" }));
  /** 速度を選ぶ欄。 */
  const speed = /** @type {HTMLSelectElement} */ ($("speed"));
  speed.addEventListener("change", () =>
    vscode.postMessage({ type: "control", action: "speed", value: Number(speed.value) }),
  );
  /** 表示（本体か、画面だけか）を選ぶ欄。 */
  const viewBox = /** @type {HTMLSelectElement} */ ($("view"));
  viewBox.value = view;
  viewBox.addEventListener("change", () => {
    view = viewBox.value === "screen" ? "screen" : "body";
    saved.view = view;
    vscode.setState(saved);
    resize();
  });

  /** 「リアル表示」のチェック。 */
  const realBox = /** @type {HTMLInputElement} */ ($("real"));
  realBox.checked = real;
  realBox.addEventListener("change", () => {
    real = realBox.checked;
    saved.real = real;
    vscode.setState(saved);
    schedule();
  });

  /** 「残像」のチェック。 */
  const afterimageBox = /** @type {HTMLInputElement} */ ($("afterimage"));
  afterimageBox.checked = afterimage;
  afterimageBox.addEventListener("change", () => {
    afterimage = afterimageBox.checked;
    darkAt = -1;
    saved.afterimage = afterimage;
    vscode.setState(saved);
    schedule();
  });

  /** 本体へ送る文字を入れる欄。 */
  const text = /** @type {HTMLTextAreaElement} */ ($("text"));
  $("send").addEventListener("click", () => {
    if (!text.value) return;
    vscode.postMessage({ type: "type", text: text.value.endsWith("\n") ? text.value : text.value + "\n" });
    text.value = "";
  });

  text.addEventListener("keydown", e => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $("send").click();
    }
  });

  // ---- 拡張から届くもの ----
  window.addEventListener("message", event => {
    const message = event.data;
    switch (message.type) {
      case "frame":
        showFrame(message);
        break;
      case "state":
        showState(message);
        break;
      case "watches":
        watches = Array.isArray(message.list) ? message.list : [];
        renderWatches([]);
        break;
      case "inspection":
        waiting = false;
        can = message.can ?? {};
        renderVariables(message.groups ?? []);
        renderWatches(message.watches ?? []);
        break;
      case "edited":
        showNote(message.error ?? "", !!message.error);
        poll();
        break;
    }
  });

  /**
   * base64 をバイト列に戻す。
   * @param {string} base64 base64 の文字列。
   * @returns {Uint8Array<ArrayBuffer>} バイト列。
   */
  const bytesOf = base64 => Uint8Array.from(atob(base64), char => char.charCodeAt(0));

  /**
   * 新しい液晶の中身を受け取る。
   * @param {any} message frame のメッセージ（pixels、symbols と、灰色があるときだけ shade、scan）。
   */
  function showFrame(message) {
    // フレームは画面が変わったときだけ届くので、今までの駆動がここまで続いていた。先にそれで残像を進める。
    if (afterimage && darkAt >= 0) settle(performance.now() / 1000);
    pixels = bytesOf(message.pixels);
    shade = message.shade ? bytesOf(message.shade) : null;
    scan = message.scan ? bytesOf(message.scan) : null;
    symbols = message.symbols ?? symbols;
    schedule();
  }

  /**
   * 本体の状態を、上の列とボタンに出す。機種が変わったら、ケースを描き直す。
   * @param {any} message state のメッセージ（attached、running、pausing、model、title、message、speed）。
   */
  function showState(message) {
    running = !!message.running;
    if (message.speed !== undefined) speed.value = String(message.speed);
    if (message.model && message.model !== model) {
      model = message.model;
      lk = lookOf(model);
      keys = buildKeys(lk);
      darkAt = -1;
      resize();
    }
    $("title").textContent = message.title ?? "PC-E500";
    $("status").textContent = statusText(message);
    $("status").className = "status " + (running ? "running" : "stopped");
    $("run").textContent = running ? L("⏸ 一時停止", "⏸ Pause") : L("▶ 実行", "▶ Run");
    $("empty").hidden = !!message.attached;
    for (const id of ["run", "reset", "copy", "send"]) {
      const button = /** @type {HTMLButtonElement} */ ($(id));
      button.disabled = !message.attached;
    }
    attached = !!message.attached;
  }

  /**
   * 本体の状態を表す文。
   * @param {any} message state のメッセージ。
   * @returns {string} 上の列に出す文。つながっていなければ空。
   */
  function statusText(message) {
    if (!message.attached) return "";
    if (message.pausing) {
      return L(
        "次の行で停止します（もう一度押すとすぐ停止）",
        "Stopping at the next line (press again to stop at once)",
      );
    }
    if (running) return L("実行中", "Running");
    return message.message ?? L("停止中", "Stopped");
  }

  // ---- 変数とウォッチ：動いている本体から読む ----
  /** 本体につながっているか。 */
  let attached = false;
  /** inspect の答えを待っているか。 */
  let waiting = false;

  /**
   * ウォッチの式。
   * @type {string[]}
   */
  let watches = [];

  /**
   * 開いているグループと配列（data-key の値）。表示を更新しても、パネルを隠しても残す。
   * @type {Set<string>}
   */
  const open = new Set(saved.open ?? ["basic"]);

  /**
   * HTML の特別な字を置き換える。
   * @param {string} value 文字。
   * @returns {string} HTML に入れてよい文字。
   */
  const escape = value =>
    value.replace(
      /[&<>"]/g,
      char => /** @type {Record<string,string>} */ ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char],
    );
  /** 変数とウォッチを出すかのチェック。 */
  const showBox = /** @type {HTMLInputElement} */ ($("showInspect"));
  showBox.checked = saved.inspect !== false;

  /** showBox に合わせて、変数とウォッチの欄を出すか隠す。 */
  const applyShow = () => {
    $("inspect").hidden = !showBox.checked;
  };

  applyShow();
  showBox.addEventListener("change", () => {
    saved.inspect = showBox.checked;
    vscode.setState(saved);
    applyShow();
  });

  /**
   * 値 1 つの HTML を作る。
   * @param {string} value 値の文字。
   * @param {string | undefined} edit 書き換えの種類（basic、asm、memory）。書き換えられない値なら undefined。
   * @param {string} target 書き換えるときに拡張へ送る、値の名前。
   * @returns {string} HTML。
   */
  function valueHtml(value, edit, target) {
    if (!edit) return `<span class="value">${escape(value)}</span>`;
    const title = can[edit] ? ` title="${L("ダブルクリックで書き換え", "Double-click to change")}"` : "";
    return `<span class="value edit" data-kind="${edit}" data-target="${escape(target)}"${title}>${escape(value)}</span>`;
  }

  /**
   * 変数の行の HTML を作る。配列などの中身がある行は、開閉できる形にする。
   * @param {any[]} rows 行（name、value、edit、target、children）。
   * @param {string} path 親までの data-key の値（開いているかを覚えるのに使う）。
   * @returns {string} HTML。
   */
  function rowsHtml(rows, path) {
    return rows
      .map(row => {
        if (!row.children) {
          const value = valueHtml(row.value, row.edit, row.target ?? row.name);
          return `<div class="row"><span class="name">${escape(row.name)}</span>${value}</div>`;
        }
        const key = path + "/" + row.name;
        const summary = `<span class="name">${escape(row.name)}</span><span class="value">${escape(row.value)}</span>`;
        const opened = open.has(key) ? " open" : "";
        return `<details data-key="${escape(key)}"${opened}><summary>${summary}</summary>${rowsHtml(row.children, key)}</details>`;
      })
      .join("");
  }

  /**
   * 変数の欄を書き直す。値を書き換えている途中なら何もしない。
   * @param {any[]} groups グループ（id、title、rows、closed）。
   */
  function renderVariables(groups) {
    if (editing) return;
    const box = $("vars");
    const scroll = box.scrollTop;
    const html = groups
      .map(group => {
        const id = group.id ?? group.title;
        // 手で触っていないグループは、拡張が閉じておくと決めたもののほかは開いておく。
        const isOpen = open.has(id) || (!group.closed && !saved.touched?.includes(id));
        return `<details class="group" data-key="${escape(id)}"${isOpen ? " open" : ""}><summary>${escape(group.title)}</summary>${rowsHtml(group.rows, id)}</details>`;
      })
      .join("");
    // 中身が同じなら触らない（ダブルクリックや、文字の選択を途中で切らないため）。
    if (html === shownVariables) return;
    shownVariables = html;
    box.innerHTML = html;
    box.scrollTop = scroll;
  }

  // ---- 値の書き換え：ダブルクリックで始め、Enter で決め、Esc でやめる ----

  /**
   * 今、書き換えられる種類（拡張から届く）。
   * @type {Record<string, boolean>}
   */
  let can = {};
  /** 値を書き換えている途中か。 */
  let editing = false;
  /** 変数の欄に今出ている HTML。 */
  let shownVariables = "";
  /** ウォッチの欄に今出ている HTML。 */
  let shownWatches = "";

  /**
   * 種類ごとの、今は書き換えられない理由。
   * @type {Record<string, () => string>}
   */
  const WHY_NOT = {
    /**
     * BASIC の変数の理由。
     * @returns {string} 利用者に見せる文。
     */
    basic: () =>
      L(
        "変数は、BASIC のデバッグ中に、ブレークポイント・ステップ・一時停止で止めると書き換えられます。",
        "Variables can be changed while a BASIC program being debugged is stopped at the start of a line.",
      ),

    /**
     * レジスタと内部 RAM の理由。
     * @returns {string} 利用者に見せる文。
     */
    asm: () =>
      L(
        "レジスタと内部 RAM は、止めているときに書き換えられます（BASIC のデバッグ中を除く）。",
        "Registers and internal RAM can be changed while stopped (not while debugging BASIC).",
      ),

    /**
     * メモリの理由。
     * @returns {string} 利用者に見せる文。
     */
    memory: () => L("メモリは、止めているときに書き換えられます。", "Memory can be changed while stopped."),
  };

  /**
   * 変数の欄の下に、知らせを出す。
   * @param {string} message 出す文（空なら消す）。
   * @param {boolean} [error] エラーの色にするか。
   */
  function showNote(message, error = false) {
    $("varsNote").textContent = message;
    $("varsNote").classList.toggle("error", error);
  }

  $("inspect").addEventListener("dblclick", e => {
    const cell = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest(".value.edit"));
    if (!cell || editing) return;
    const kind = cell.dataset.kind ?? "";
    const target = cell.dataset.target;
    if (!can[kind]) {
      showNote(WHY_NOT[kind]?.() ?? "");
      return;
    }
    editing = true;
    showNote("");
    const shown = cell.textContent ?? "";
    // "BED00h: 03 04" は 03 04、"0307h（775）  @BED00" は 0307h にしてから書き換えさせる。
    const before = kind === "basic" ? shown : shown.replace(/^[0-9A-F]{5}h: /, "").replace(/\s*[（(].*$/, "");

    // 値の所に入力欄を出す。
    const input = document.createElement("input");
    input.className = "valueinput";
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
      const typed = input.value;
      editing = false;
      shownVariables = "";
      shownWatches = "";
      cell.textContent = shown;
      if (set && typed !== before) vscode.postMessage({ type: "set", kind, target, text: typed });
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

  // 手で開いたり閉じたりしたグループと配列は、そのままにする。
  $("vars").addEventListener(
    "toggle",
    e => {
      const details = /** @type {HTMLDetailsElement} */ (e.target);
      const key = details.dataset.key ?? "";
      if (details.open) {
        open.add(key);
      } else {
        open.delete(key);
      }
      saved.open = [...open];
      saved.touched = [...new Set([...(saved.touched ?? []), key])];
      vscode.setState(saved);
    },
    // toggle は親の要素へ伝わらないので、capture で受ける。
    true,
  );

  /**
   * ウォッチの値 1 つの HTML を作る。
   * @param {string} expression 式。
   * @param {any} result 拡張から届いた値（value か error）。まだなければ undefined。
   * @returns {string} HTML。
   */
  function watchValueHtml(expression, result) {
    if (!result) return `<span class="value">…</span>`;
    if (result.error) return `<span class="value"><span class="error">${escape(result.error)}</span></span>`;
    return valueHtml(result.value, result.edit, expression);
  }

  /**
   * ウォッチの欄を書き直す。値を書き換えている途中なら何もしない。
   * @param {any[]} values 式ごとの値（expression と、value か error）。まだ値がない式は「…」と出す。
   */
  function renderWatches(values) {
    if (editing) return;
    const html =
      watches
        .map((expression, index) => {
          const result = values.find(candidate => candidate.expression === expression);
          const value = watchValueHtml(expression, result);
          return `<div class="row"><span class="name">${escape(expression)}</span>${value}<button class="remove" data-i="${index}" title="${L("削除", "Remove")}">×</button></div>`;
        })
        .join("") ||
      `<div class="hint">${L("式を下の欄に入れて Enter で追加します。", "Type an expression below and press Enter to add it.")}</div>`;
    if (html === shownWatches) return;
    shownWatches = html;
    $("watchList").innerHTML = html;
  }

  $("watchList").addEventListener("click", e => {
    const clicked = /** @type {HTMLElement} */ (e.target);
    if (!clicked.classList.contains("remove")) return;
    watches.splice(Number(clicked.dataset.i), 1);
    vscode.postMessage({ type: "watches", list: watches });
    renderWatches([]);
    poll();
  });

  /** ウォッチの式を足す欄。 */
  const watchInput = /** @type {HTMLInputElement} */ ($("watchInput"));
  watchInput.addEventListener("keydown", e => {
    if (e.key !== "Enter" || !watchInput.value.trim()) return;
    watches.push(watchInput.value.trim());
    watchInput.value = "";
    vscode.postMessage({ type: "watches", list: watches });
    renderWatches([]);
    poll();
  });

  /**
   * 変数とウォッチの値を頼む。つながっていない、隠している、前の答えを待っている、ページが見えていないときは頼まない。
   */
  function poll() {
    if (!attached || !showBox.checked || waiting || document.visibilityState !== "visible") return;
    waiting = true;
    vscode.postMessage({ type: "inspect", watches });
    // 答えが来なくても（本体がなくなったとき）、3 秒たてばまた頼めるようにする。
    setTimeout(() => {
      waiting = false;
    }, 3000);
  }

  // 0.5 秒ごとに読み直す。
  setInterval(poll, 500);

  // 用意ができたので、今の状態を送ってもらう。
  resize();
  vscode.postMessage({ type: "ready" });
  device.focus();
})();
