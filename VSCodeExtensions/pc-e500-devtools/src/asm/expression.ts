// 式の計算と、コメント・オペランド・文字列の切り出し。
// Assembler/src/E500Assembler.Core/Expression.cs（Expression、Syntax）の移植。
// 値は bigint で持つ。64 ビットのシフトと桁あふれの検査を C# のアセンブラに合わせるため。
import { L } from "../l10n";

/** ソースの誤り。どの行かは持たない（受け取った側が位置を付けて診断にする）。 */
export class AssemblyError extends Error {
  /**
   * @param message 画面に出す文（今の言語）。
   * @param code 診断のコード（ASM0xx）。
   */
  constructor(
    message: string,
    readonly code: string = "ASM020",
  ) {
    super(message);
  }
}

/**
 * 計算できない値（64 のシフト、0 での除算など）。
 * 名前がまだ揃っていないパスでは、あとで正しい値になることがあるので、ほかの誤りと区別する。
 */
export class ValueError extends AssemblyError {
  /** @param message 画面に出す文（今の言語）。 */
  constructor(message: string) {
    super(message, "ASM040");
  }
}

/**
 * 0 で割ったときのエラーを作る。
 * @returns 投げるエラー。
 */
const divisionByZero = (): ValueError => new ValueError(L("0 で除算しています。", "Division by zero."));

/** 名前の値を返す関数。値を決められないときは例外を投げる。 */
export type SymbolResolver = (name: string) => bigint;

/** 64 ビット符号付き整数の最大値。 */
const INT64_MAX = (1n << 63n) - 1n;
/** 64 ビット符号付き整数の最小値。 */
const INT64_MIN = -(1n << 63n);

/**
 * 値が 64 ビットの符号付き整数に入ることを確かめる（C# の checked にあたる）。
 * @param value 計算の結果。
 * @returns 渡した値そのもの。
 * @throws {ValueError} 64 ビットに入らないとき。
 */
function checked(value: bigint): bigint {
  if (value > INT64_MAX || value < INT64_MIN) {
    throw new ValueError(L("演算結果が 64 ビットを超えました。", "The result does not fit in 64 bits."));
  }
  return value;
}

/**
 * 名前の 1 文字目になれる文字かどうか（英字のほかの文字も含む）。
 * @param ch 1 文字。
 * @returns 文字、_、. なら true。
 */
export function isNameStart(ch: string): boolean {
  return /^[\p{L}_.]$/u.test(ch);
}

/**
 * 名前の 2 文字目から後ろになれる文字かどうか。
 * @param ch 1 文字。
 * @returns 文字、数字、_、. なら true。
 */
function isNamePart(ch: string): boolean {
  return /^[\p{L}\p{Nd}_.]$/u.test(ch);
}

/**
 * 16 進の数字かどうか。`$` が数の前置きか今のアドレスかを、次の文字で見分けるのに使う。
 * @param ch 1 文字。
 * @returns 0〜9、A〜F、a〜f なら true。
 */
function isHexDigit(ch: string): boolean {
  return /^[0-9A-Fa-f]$/.test(ch);
}

/** 受け付ける項の入れ子の深さ。人が書く式よりずっと深く、しかもスタックに十分収まる。 */
const MAX_DEPTH = 200;

/** 二項演算子の優先順位。大きいほど先に計算する。 */
const PRIORITIES: ReadonlyMap<string, number> = new Map([
  ["|", 1],
  ["^", 2],
  ["&", 3],
  ["<<", 4],
  [">>", 4],
  ["+", 5],
  ["-", 5],
  ["*", 6],
  ["/", 6],
  ["%", 6],
]);

/**
 * シフト量が 0〜63 であることを確かめる。
 * @param count シフト量。
 * @throws {ValueError} 範囲の外のとき。
 */
function checkShift(count: bigint): void {
  if (count < 0n || count > 63n) {
    throw new ValueError(L("シフト量は 0～63 です。", "A shift count must be 0-63."));
  }
}

/**
 * 二項演算をする。
 * @param op 演算子（PRIORITIES にあるもの）。
 * @param left 左の値。
 * @param right 右の値。
 * @returns 結果。
 * @throws {ValueError} 桁あふれ、0 での除算、範囲外のシフトのとき。
 */
function calculate(op: string, left: bigint, right: bigint): bigint {
  switch (op) {
    case "+":
      return checked(left + right);
    case "-":
      return checked(left - right);
    case "*":
      return checked(left * right);
    case "/":
      if (right === 0n) throw divisionByZero();
      return checked(left / right);
    case "%":
      if (right === 0n) throw divisionByZero();
      return left % right;
    case "&":
      return left & right;
    case "|":
      return left | right;
    case "^":
      return left ^ right;
    case "<<":
      checkShift(right);
      return BigInt.asIntN(64, left << right); // 上にはみ出したビットは捨てる
    case ">>":
      checkShift(right);
      return left >> right; // 符号を保つ
    default:
      throw new AssemblyError(L("不正な演算子です。", "Invalid operator."), "ASM010");
  }
}

/** 1 つの式を読みながら計算する、再帰下降の構文解析。文法は docs/design/02_ASSEMBLER.md の 2.4 節。 */
class Parser {
  /** 次に読む文字の位置。 */
  private pos = 0;
  /** 今の項の入れ子の深さ。 */
  private depth = 0;

  /**
   * @param text 式の全体。
   * @param symbol 名前の値を返す関数。
   * @param pc 今の文のアドレス（`$` と `*` の値）。
   */
  constructor(
    private readonly text: string,
    private readonly symbol: SymbolResolver,
    private readonly pc: number,
  ) {}

  /**
   * 式を最後まで読んで計算する。
   * @returns 式の値。
   * @throws {AssemblyError} 式として読めないか、後ろに余分な文字があるとき。
   */
  evaluate(): bigint {
    const value = this.binary(0);
    this.space();
    if (this.pos !== this.text.length) {
      throw new AssemblyError(
        L(
          `式の末尾に解釈できない文字があります: ${this.text.slice(this.pos)}`,
          `Unexpected characters at the end of the expression: ${this.text.slice(this.pos)}`,
        ),
        "ASM010",
      );
    }
    return value;
  }

  /** 空白を読み飛ばす。 */
  private space(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) this.pos += 1;
  }

  /**
   * 項を 1 つ読み、優先順位が minimum 以上の二項演算子が続く間だけ取り込む。
   * 右側は 1 つ高い優先順位で読むので、同じ順位の演算子は左から計算される。
   * @param minimum 取り込む演算子の、いちばん低い優先順位（0 ならすべて）。
   * @returns 読んだ範囲の値。
   */
  private binary(minimum: number): bigint {
    let left = this.atom();
    for (;;) {
      this.space();
      const two = this.text.slice(this.pos, this.pos + 2);
      const op = two === "<<" || two === ">>" ? two : this.text.slice(this.pos, this.pos + 1);
      const priority = PRIORITIES.get(op) ?? -1; // 演算子でなければ（式の終わりも）-1 になり、ここで戻る
      if (priority < minimum) return left;
      this.pos += op.length;
      const right = this.binary(priority + 1);
      left = calculate(op, left, right);
    }
  }

  /**
   * 項を 1 つ読む。入れ子の深さも数える。
   * @returns 項の値。
   * @throws {AssemblyError} 入れ子が深すぎるとき。
   */
  private atom(): bigint {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) {
      throw new AssemblyError(L("式の入れ子が深すぎます。", "The expression is nested too deeply."), "ASM010");
    }
    const value = this.primary();
    this.depth -= 1;
    return value;
  }

  /**
   * 項の中身（符号、括弧、文字定数、数、今のアドレス、名前、関数）を読む。
   * @returns 項の値。
   * @throws {AssemblyError} 項がないか、項として読めないとき。
   */
  private primary(): bigint {
    this.space();
    if (this.pos === this.text.length) throw new AssemblyError(L("式がありません。", "Expression expected."), "ASM010");
    const ch = this.text[this.pos];
    this.pos += 1;
    if (ch === "+" || ch === "-" || ch === "~") {
      const value = this.atom();
      if (ch === "-") return checked(-value);
      return ch === "~" ? ~value : value;
    }
    if (ch === "(") return this.closed(L("式の ')' がありません。", "Missing ')' in the expression."));
    if (ch === "'") return this.character();

    // 今のアドレス。$ は、16 進の数字が続くときだけ数の前置きになる。
    if (ch === "$" && (this.pos === this.text.length || !isHexDigit(this.text[this.pos]))) return BigInt(this.pc);
    if (ch === "*") return BigInt(this.pc);

    if (/[0-9]/.test(ch) || ch === "$" || ch === "&") return this.number();
    if (isNameStart(ch)) return this.nameOrFunction();
    throw new AssemblyError(
      L(`式に使用できない文字です: ${ch}`, `Character not allowed in an expression: ${ch}`),
      "ASM010",
    );
  }

  /**
   * ( の次から、対応する ) までの式を読む。
   * @param missing ) がないときに出す文。
   * @returns 括弧の中の値。
   * @throws {AssemblyError} ) がないとき。
   */
  private closed(missing: string): bigint {
    const value = this.binary(0);
    this.space();
    if (this.pos >= this.text.length || this.text[this.pos] !== ")") throw new AssemblyError(missing, "ASM010");
    this.pos += 1;
    return value;
  }

  /**
   * 文字定数を読む。始まりの ' は、もう読み終えている。
   * @returns 文字のコード（0〜255）。
   * @throws {AssemblyError} 1 バイトの文字 1 つでないとき。
   */
  private character(): bigint {
    // 閉じる引用符を探す。\ の次の文字は、引用符でも終わりとみなさない。
    const start = this.pos - 1;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      this.pos += 1;
      if (ch === "\\" && this.pos < this.text.length) {
        this.pos += 1;
      } else if (ch === "'") {
        break;
      }
    }
    const content = parseBytes(this.text.slice(start, this.pos));
    if (content.length !== 1 || content.charCodeAt(0) > 255) {
      throw new AssemblyError(
        L("文字定数は 1 バイトの文字 1 つです。", "A character constant is a single 1-byte character."),
        "ASM040",
      );
    }
    return BigInt(content.charCodeAt(0));
  }

  /**
   * 数を読む。最初の 1 文字は、もう読み終えている。
   * 16 進は $、&、0x の前置きか末尾の h、2 進は 0b の前置き。桁の区切りに _ を使える。
   * @returns 値。
   * @throws {AssemblyError} 数として読めないか、64 ビットに入らないとき。
   */
  private number(): bigint {
    const start = this.pos - 1;
    while (this.pos < this.text.length && /[\p{L}\p{Nd}_]/u.test(this.text[this.pos])) this.pos += 1;
    const raw = this.text.slice(start, this.pos);

    // 基数を決めて、その印を取る。末尾の h を 0b より先に見るので、0B8000h は 16 進になる。
    let digits = raw.replace(/_/g, "");
    let radix = 10;
    if (digits[0] === "$" || digits[0] === "&") {
      digits = digits.slice(1);
      radix = 16;
    } else if (/^0x/i.test(digits)) {
      digits = digits.slice(2);
      radix = 16;
    } else if (/h$/i.test(digits)) {
      digits = digits.slice(0, -1);
      radix = 16;
    } else if (/^0b/i.test(digits)) {
      digits = digits.slice(2);
      radix = 2;
    }

    let valid = /^[0-9]+$/;
    let prefix = ""; // BigInt に渡すときの前置き
    if (radix === 16) {
      valid = /^[0-9A-Fa-f]+$/;
      prefix = "0x";
    } else if (radix === 2) {
      valid = /^[01]+$/;
      prefix = "0b";
    }
    if (!valid.test(digits)) {
      throw new AssemblyError(L(`数値 ${raw} を解釈できません。`, `Cannot read the number ${raw}.`), "ASM010");
    }

    const value = BigInt(prefix + digits);
    // C# の Convert.ToInt64 と同じ読み方。.sym のファイルに書かれる $FFFFFFFFFFFFFFFF は -1 になる。
    if (radix !== 10 && value > INT64_MAX && value < 1n << 64n) return BigInt.asIntN(64, value);
    if (value > INT64_MAX) {
      throw new AssemblyError(L(`数値 ${raw} を解釈できません。`, `Cannot read the number ${raw}.`), "ASM010");
    }
    return value;
  }

  /**
   * 名前か、関数（LOW、HIGH、BANK）を読む。最初の 1 文字は、もう読み終えている。
   * @returns 名前の値か、関数の結果。
   * @throws {AssemblyError} 知らない関数のとき、) がないとき。
   */
  private nameOrFunction(): bigint {
    const start = this.pos - 1;
    while (this.pos < this.text.length && isNamePart(this.text[this.pos])) this.pos += 1;
    const name = this.text.slice(start, this.pos);
    this.space();
    if (this.pos >= this.text.length || this.text[this.pos] !== "(") return this.symbol(name);

    this.pos += 1;
    const value = this.closed(L("関数の ')' がありません。", "Missing ')' after the function argument."));
    switch (name.toUpperCase()) {
      case "LOW":
        return value & 255n;
      case "HIGH":
        return (value >> 8n) & 255n;
      case "BANK": // 20 ビットのアドレスの上位 4 ビット
        return (value >> 16n) & 15n;
      default:
        throw new AssemblyError(L(`不明な関数 ${name} です。`, `Unknown function ${name}.`), "ASM020");
    }
  }
}

/**
 * 式を計算する。
 * @param text 式。
 * @param symbol 名前の値を返す関数。
 * @param pc 今の文のアドレス（`$` と `*` の値）。
 * @returns 式の値（64 ビットの符号付き整数の範囲）。
 * @throws {AssemblyError} 式として読めないとき。名前の値が決まらないときは symbol の例外がそのまま出る。
 * @throws {ValueError} 桁あふれ、0 での除算、範囲外のシフトのとき。
 */
export function evaluate(text: string, symbol: SymbolResolver, pc: number): bigint {
  return new Parser(text, symbol, pc).evaluate();
}

/**
 * `;` から後ろのコメントを取る。引用符の中の `;` は残す。
 * @param s 1 行の文字列。
 * @returns コメントを除いた行（後ろの空白は残る）。
 * @throws {AssemblyError} 引用符が閉じていないとき。
 */
export function stripComment(s: string): string {
  let quote = ""; // 開いている引用符。"" なら文字列の外
  for (let i = 0; i < s.length; i += 1) {
    if (quote) {
      if (s[i] === "\\") {
        i += 1;
      } else if (s[i] === quote) {
        quote = "";
      }
    } else if (s[i] === "'" || s[i] === '"') {
      quote = s[i];
    } else if (s[i] === ";") {
      return s.slice(0, i);
    }
  }
  if (quote) throw new AssemblyError(L("文字列が閉じていません。", "Unterminated string."), "ASM010");
  return s;
}

/**
 * オペランドの並びを、括弧と引用符の外のコンマで分ける。
 * @param s 命令の後ろの文字列（コメントを除いたもの）。
 * @returns 前後の空白を除いたオペランド。空白だけなら空の配列。
 * @throws {AssemblyError} 括弧か引用符が対応していないとき、空のオペランドがあるとき。
 */
export function splitOperands(s: string): string[] {
  if (!s.trim()) return [];
  const parts: string[] = [];
  let start = 0; // 今のオペランドの始まり
  const brackets: string[] = []; // 開いている括弧（内側が後ろ）
  let quote = ""; // 開いている引用符。"" なら文字列の外
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === "\\") {
        i += 1;
      } else if (c === quote) {
        quote = "";
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "(" || c === "[") {
      brackets.push(c);
    } else if (c === ")" || c === "]") {
      if (brackets.length === 0 || brackets.pop() !== (c === ")" ? "(" : "[")) {
        throw new AssemblyError(L("括弧の対応が取れていません。", "Unbalanced brackets."), "ASM010");
      }
    } else if (c === "," && brackets.length === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || brackets.length !== 0) {
    throw new AssemblyError(L("文字列または括弧が閉じていません。", "Unterminated string or bracket."), "ASM010");
  }
  parts.push(s.slice(start).trim());
  if (parts.some(p => p.length === 0)) {
    throw new AssemblyError(L("空のオペランドがあります。", "Empty operand."), "ASM010");
  }
  return parts;
}

/**
 * DB の文字列か文字定数を、バイトの並びとして読む。
 * そのまま書けるのは 7 ビットの文字だけ。ほかの文字は、PC-E500 では別の字になるコードで
 * 出てしまうので受けない（\xNN で書いてもらう）。
 * @param s 引用符を含む文字列。
 * @returns 1 文字が 1 バイト（0〜255）の文字列。
 * @throws {AssemblyError} 7 ビットに入らない文字があるか、文字列として読めないとき。
 */
export function parseBytes(s: string): string {
  const bad = /[^\u0000-\u007f]/u.exec(s)?.[0];
  if (bad) {
    throw new AssemblyError(
      L(
        `文字 '${bad}' はそのまま書けません。PC-E500 の文字コードを数値か \\xNN で指定してください。`,
        `'${bad}' cannot be written as it is. Give the PC-E500 character code as a number or \\xNN.`,
      ),
      "ASM040",
    );
  }
  return parseString(s);
}

/**
 * 引用符で囲んだ文字列を読み、C 言語と同じ形のエスケープを戻す。
 * @param s 引用符（" か '）を含む文字列。
 * @returns 中身。元の文字が Latin-1 に入っていれば、1 文字が 1 バイトの値（0〜255）になる。
 * @throws {AssemblyError} 引用符が対応していないか、エスケープが読めないとき。
 */
export function parseString(s: string): string {
  if (s.length < 2 || (s[0] !== '"' && s[0] !== "'") || s[s.length - 1] !== s[0]) {
    throw new AssemblyError(L("引用符で囲んだ文字列が必要です。", "A quoted string is required."), "ASM010");
  }
  let result = "";
  for (let i = 1; i < s.length - 1; i += 1) {
    let c = s[i];
    if (c === s[0]) {
      throw new AssemblyError(L("文字列の途中に引用符があります。", "Quote inside the string."), "ASM010");
    }
    if (c === "\\") {
      i += 1;
      if (i >= s.length - 1) {
        throw new AssemblyError(L("エスケープが不完全です。", "Incomplete escape sequence."), "ASM010");
      }
      const escape = s[i];
      switch (escape) {
        case "n":
          c = "\n";
          break;
        case "r":
          c = "\r";
          break;
        case "t":
          c = "\t";
          break;
        case "0":
          c = "\0";
          break;
        case "\\":
          c = "\\";
          break;
        case "'":
          c = "'";
          break;
        case '"':
          c = '"';
          break;
        case "x": {
          const hex = s.slice(i + 1, i + 3);
          if (i + 2 >= s.length - 1 || !/^[0-9A-Fa-f]{2}$/.test(hex)) {
            throw new AssemblyError(
              L("\\x には 16 進数 2 桁が必要です。", "\\x needs two hexadecimal digits."),
              "ASM010",
            );
          }
          c = String.fromCharCode(parseInt(hex, 16));
          i += 2;
          break;
        }
        default:
          throw new AssemblyError(
            L(`不明なエスケープ \\${escape} です。`, `Unknown escape sequence \\${escape}.`),
            "ASM010",
          );
      }
    }
    result += c;
  }
  return result;
}
