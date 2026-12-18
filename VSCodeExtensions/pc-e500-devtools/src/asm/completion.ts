// アセンブリのソースのある場所で、何を入力できるかを決める（候補の一覧に使う）。
// 命令か疑似命令か、オペランドに書けるレジスタとシンボルか。
import { DIRECTIVES } from "./assembler";
import { INSTRUCTIONS } from "./instructions";

/** カーソルの場所に入力できるもの。 */
export interface CompletionContext {
  /** "op"：命令か疑似命令。"equ"：名前の後ろの EQU。"operand"：レジスタとシンボル。 */
  readonly kind: "op" | "equ" | "operand";
  /** 入力中の語の始まりの桁（0 から）。 */
  readonly start: number;
  /** 入力中の語（まだ何も打っていなければ ""）。 */
  readonly prefix: string;
  /** オペランドが属する命令か疑似命令（大文字）。kind が "operand" のときだけ。 */
  readonly op?: string;
  /** その場所に書けるレジスタ（なければ空）。 */
  readonly registers: readonly string[];
}

/** 命令のオペランドになるレジスタ。 */
const ALL = ["A", "B", "IL", "BA", "I", "X", "Y", "U", "S"];
/** [ ] の中に書けるレジスタ（アドレスを指すもの）。 */
const POINTERS = ["X", "Y", "U", "S"];

/** 命令の表（instructions.ts の forms）で使う文字と、それが表すレジスタ。 */
const GROUPS: Readonly<Record<string, readonly string[]>> = {
  r: ["A", "IL", "BA", "I", "X", "Y", "U", "S"],
  q: ["A", "IL", "BA", "I", "X", "Y", "U"],
  w: ["BA", "I", "X", "Y", "U", "S"],
  v: ["A", "IL", "BA", "I"],
  r2: ["BA", "I"],
  r3: POINTERS,
};
/** 命令の表に名前のまま出てくるレジスタ。F と IMR は PUSHU などだけが使う。 */
const NAMES = new Set([...ALL, "F", "IMR"]);

/**
 * 命令の表のオペランドが表すレジスタを返す。
 * @param operand 表のオペランド（"r"、"A/IL"、"(n)" など）。
 * @returns レジスタの名前。レジスタを書けないオペランドなら空。
 */
function registersIn(operand: string): readonly string[] {
  return GROUPS[operand] ?? operand.split("/").filter(r => NAMES.has(r));
}

/**
 * コンマの前に書いてあるものが、表の 1 つ目のオペランドに当てはまるかどうか。
 * @param written ソースに書いてある 1 つ目のオペランド。
 * @param operand 表の 1 つ目のオペランド。
 * @returns 当てはまれば true。
 */
function fits(written: string, operand: string): boolean {
  const s = written.trim().toUpperCase();
  if (s.startsWith("(")) return /^\([mn]\)$/.test(operand);
  if (s.startsWith("[")) return operand === "[lmn]" || operand === "[p]";
  return registersIn(operand).includes(s);
}

/**
 * 命令の形の表から、オペランドの先頭に書けるレジスタを集める。
 * @param op 命令（大文字）。
 * @param index 何番目のオペランドか（0 から）。
 * @param first 1 つ目のオペランドとして書いてあるもの。index が 0 なら使わない。
 * @returns レジスタの名前（表に出てくる順、重複なし）。
 */
function registersOf(op: string, index: number, first: string): string[] {
  const out = new Set<string>();
  for (const form of INSTRUCTIONS[op].forms) {
    const operands = form.split(",");
    if (operands[index] === undefined || (index > 0 && !fits(first, operands[0]))) continue;
    registersIn(operands[index]).forEach(r => out.add(r));
  }
  return [...out];
}

/**
 * カーソルが文字列かコメントの中にあるかどうか。
 * @param before カーソルまでの行。
 * @returns 中にあれば true。
 */
function inTextOrComment(before: string): boolean {
  let quote = ""; // 開いている引用符。"" なら文字列の外
  for (let i = 0; i < before.length; i++) {
    if (quote) {
      if (before[i] === "\\") {
        i++;
      } else if (before[i] === quote) {
        quote = "";
      }
    } else if (before[i] === '"' || before[i] === "'") {
      quote = before[i];
    } else if (before[i] === ";") {
      return true;
    }
  }
  return quote !== "";
}

/**
 * カーソルの場所に何を入力できるかを決める。
 * @param before カーソルまでの行。
 * @returns 入力できるもの。候補を出さない場所（コメント、数の途中、ファイル名など）なら undefined。
 */
export function completionContext(before: string): CompletionContext | undefined {
  if (inTextOrComment(before)) return undefined;
  const prefix = /[A-Za-z_.][A-Za-z_0-9.]*$/.exec(before)?.[0] ?? "";
  const start = before.length - prefix.length;
  const ahead = before.slice(0, start);
  // 数を打っている途中：$BED、&HBE、0BE。
  if (/[$&0-9]$/.test(ahead)) return undefined;
  const statement = ahead.replace(/^\s*[A-Za-z_.][A-Za-z_0-9.]*\s*:/, "");
  if (statement.trim() === "") return { kind: "op", start, prefix, registers: [] };
  const match = /^\s*(\.?[A-Za-z_][A-Za-z_0-9.]*)\s+(.*)$/s.exec(statement);
  if (!match) {
    // 「名前 =」の後ろ：定数の値。
    return /^\s*[A-Za-z_.][A-Za-z_0-9.]*\s*=/.test(statement)
      ? { kind: "operand", start, prefix, op: "EQU", registers: [] }
      : undefined;
  }
  const first = match[1].toUpperCase();
  const rest = match[2];
  const op = first.startsWith(".") ? first.slice(1) : first;

  // 最初の語が命令でも疑似命令でもなければ、定数の名前とみなす。
  if (!(first in INSTRUCTIONS) && !DIRECTIVES.has(op)) {
    if (rest === "") return { kind: "equ", start, prefix, registers: [] };
    return /^(?:\.?EQU\s|=)/i.test(rest) ? { kind: "operand", start, prefix, op: "EQU", registers: [] } : undefined;
  }
  if (DIRECTIVES.has(op)) {
    return op === "END" || op === "INCLUDE" || op === "INCBIN"
      ? undefined
      : { kind: "operand", start, prefix, op, registers: [] };
  }

  const { forms } = INSTRUCTIONS[first];
  if (forms.length === 1 && forms[0] === "") return undefined; // オペランドのない命令
  // 値か閉じ括弧のすぐ後ろには、演算子しか書けない。
  const operand = rest.slice(rest.lastIndexOf(",") + 1);
  if (prefix === "" && /[A-Za-z0-9_.)\]]\s*$/.test(operand)) return undefined;
  return { kind: "operand", start, prefix, op: first, registers: registersAt(first, rest, operand) };
}

/**
 * 命令のオペランドを書いている場所に、書けるレジスタを返す。
 * @param op 命令（大文字）。
 * @param rest 命令の後ろから、入力中の語の手前まで。
 * @param operand rest の最後のコンマより後ろ。
 * @returns レジスタの名前。式の途中など、レジスタを書けない場所なら空。
 */
function registersAt(op: string, rest: string, operand: string): readonly string[] {
  // 何番目のオペランドで、どの括弧の中か。
  let index = 0;
  const open: string[] = [];
  for (const ch of rest) {
    if (ch === "(" || ch === "[") {
      open.push(ch);
    } else if (ch === ")" || ch === "]") {
      open.pop();
    } else if (ch === "," && open.length === 0) {
      index++;
    }
  }

  const inner = open[open.length - 1];
  const bracket = operand.slice(Math.max(operand.lastIndexOf("["), operand.lastIndexOf("(")) + 1).trim();
  if (inner === "[") return bracket === "" || bracket === "--" ? POINTERS : [];
  if (inner === "(") {
    if (bracket === "") return ["BP", "PX", "PY"];
    return /^BP\s*\+$/i.test(bracket) ? ["PX", "PY"] : [];
  }
  if (operand.trim() !== "") return [];
  const firstOperand = rest.slice(0, rest.indexOf(",") + 1).replace(/,$/, "");
  return registersOf(op, index, firstOperand);
}
