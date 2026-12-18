// パネルの変数とウォッチの一覧の中身。動いている本体からも、区間と区間のあいだに読めるので、止まっていなくてよい。
// - BASIC の変数。どのプログラムが動いていても、RAM から読む（basic.ts）。
// - CPU のレジスタ。アセンブリのプログラムをデバッグしているときは、そのラベルも。
// - ウォッチの式。BASIC の変数（A、B$、P(1)）、レジスタ、メモリの [アドレス]、内部 RAM の (アドレス)
//   （どちらも :2 と :3 で読むバイト数を増やせる）、数とプログラムのシンボルの式（asmValues.ts）。
import {
  bitsOf,
  evaluateExpression,
  hexAndDecimal,
  hexValue,
  POINTERS,
  readTarget,
  REGISTER_BITS,
  Target,
  targetOf,
  writeLabel,
  writeTyped,
} from "./asmValues";
import { BasicVariable, findVariable, isShown, readBasicVariables } from "./basic";
import { EmulatorClient, Registers } from "./client";
import { hex5, Program } from "./program";
import { L } from "../l10n";

/** 一覧の 1 行。 */
export interface InspectRow {
  /** 名前。空なら、説明だけの行。 */
  readonly name: string;
  /** 値の表示。 */
  readonly value: string;
  /** 開いたときに出す行（配列の要素）。 */
  readonly children?: readonly InspectRow[];
  /** 書き換え方の種類。書き換えられない行にはない。 */
  readonly edit?: EditKind;
  /** 書き換えるときに Inspector.set に渡す名前。name と同じなら省く。 */
  readonly target?: string;
}

/**
 * 書き換え方の種類。種類ごとに、できる条件が違う。
 * - "basic": BASIC の変数。BASIC のデバッグで、行の直前に止まっているとき。
 * - "asm": レジスタと内部 RAM。止まっていて、BASIC のデバッグではないとき（BASIC の実行に使われているため）。
 * - "memory": メモリ。止まっているとき。
 */
export type EditKind = "basic" | "asm" | "memory";

/** 一覧のひとまとまり。 */
export interface InspectGroup {
  /** まとまりの ID。言語が変わっても同じで、パネルは開いているか閉じているかをこれで覚える。 */
  readonly id: "basic" | "registers" | "labels";
  /** 見出し（今の言語）。 */
  readonly title: string;
  /** 行。 */
  readonly rows: readonly InspectRow[];
  /** 初めは閉じておくか。 */
  readonly closed?: boolean;
}

/** 一覧に出すレジスタの名前。 */
const REGISTERS = Object.keys(REGISTER_BITS);

/** 本体 1 台の変数、レジスタ、ラベル、ウォッチの式を読み書きする。 */
export class Inspector {
  /**
   * 読み書きの相手を決める。
   * @param client 本体との接続。
   * @param program デバッグしているアセンブリのプログラム。なければ、ラベルとシンボルは使えない。
   */
  constructor(
    private readonly client: EmulatorClient,
    private readonly program?: Program,
  ) {}

  /**
   * BASIC の変数を全部読む。
   * @returns variables は変数と配列、letters は RAM にあるプログラムに出てくる 1 文字の変数。
   */
  private basic(): Promise<{ variables: BasicVariable[]; letters: Set<string> }> {
    return readBasicVariables((a, n) => this.client.read(a, n), this.client.info?.internalKB ?? 32);
  }

  /**
   * 一覧の中身を、本体から読んで作る。
   * @returns BASIC の変数、レジスタ、（アセンブリのデバッグなら）ラベルの順。
   */
  async groups(): Promise<InspectGroup[]> {
    const groups: InspectGroup[] = [];
    const { variables, letters } = await this.basic();
    groups.push(this.basicGroup(variables, letters));
    const [registers, imem] = await Promise.all([this.client.registers(), this.client.internalMemory()]);
    groups.push(this.registerGroup(registers, imem));

    if (this.program && this.program.labels.length) {
      const rows: InspectRow[] = [];
      // 本体が答えるのは区間と区間のあいだだけなので、ラベルごとには読まず、離れすぎていなければ 1 回でまとめて読む。
      const bytesPerLabel = 4;
      const from = this.program.labels[0][1];
      const to = this.program.labels[this.program.labels.length - 1][1] + bytesPerLabel;
      const all = to - from <= 0x10000 ? await this.client.read(from, Math.min(to, 0x100000) - from) : undefined;
      for (const [name, address] of this.program.labels) {
        const bytes = all
          ? all.subarray(address - from, address - from + bytesPerLabel)
          : await this.client.read(address, bytesPerLabel);
        rows.push({
          name,
          value: `${hex5(address)}h: ${[...bytes].map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ")}`,
          edit: "memory",
          target: `label ${name}`,
        });
      }
      groups.push({ id: "labels", title: L("ラベル", "Labels"), rows, closed: true });
    }
    return groups;
  }

  /**
   * BASIC の変数のまとまりを作る。
   * @param variables 読んだ変数と配列。
   * @param letters プログラムに出てくる 1 文字の変数。使っていない A〜Z を省くのに使う。
   * @returns 変数の一覧。1 つもなければ、その説明の行だけ。
   */
  private basicGroup(variables: BasicVariable[], letters: Set<string>): InspectGroup {
    const row = (variable: BasicVariable): InspectRow => {
      if (variable.kind !== "array") return { name: variable.name, value: variable.value, edit: "basic" };
      // 配列の名前は「P()」の形なので、括弧を除いて添字を付ける。
      return {
        name: variable.name,
        value: `${variable.name.replace("()", "")}${variable.value}`,
        children: (variable.elements ?? []).map(element => ({
          name: variable.name.replace("()", "") + element.index,
          value: element.value,
          edit: "basic" as const,
        })),
      };
    };
    const shown = variables.filter(v => isShown(v, letters));
    return {
      id: "basic",
      title: L("BASIC の変数", "BASIC variables"),
      rows: shown.length ? shown.map(row) : [{ name: "", value: L("（まだありません）", "(none yet)") }],
    };
  }

  /**
   * レジスタのまとまりを作る。
   * @param registers レジスタの値。
   * @param imem 内部 RAM の 256 バイト（BP、PX、PY を読む）。
   * @returns レジスタ、フラグ C と Z、内部 RAM のポインタの順の一覧。
   */
  private registerGroup(registers: Registers, imem: Uint8Array): InspectGroup {
    const row = (name: string, value: string): InspectRow => ({ name, value, edit: "asm" });
    const values = registers as unknown as Record<string, number>;
    return {
      id: "registers",
      title: L("レジスタ", "Registers"),
      closed: true,
      rows: [
        ...REGISTERS.map(name => row(name, hexValue(values[name], REGISTER_BITS[name]))),
        row("C", String(registers.F & 1)),
        row("Z", String((registers.F >> 1) & 1)),
        ...Object.entries(POINTERS).map(([name, address]) => row(name, hexValue(imem[address], 8))),
      ],
    };
  }

  /**
   * BASIC の変数か配列の要素の名前として読むかを決める。
   * @param text ウォッチの式。
   * @returns BASIC での書き方なら true。アセンブリのデバッグ中は、A や X などのレジスタとシンボルを先に見るので、その名前は false。
   */
  private isBasicName(text: string): boolean {
    const name = text.toUpperCase().replace(/\s+/g, "");
    const asmName =
      !!this.program &&
      (name in REGISTER_BITS || name in POINTERS || name === "C" || name === "Z" || this.program.symbols.has(name));
    return !asmName && /^[A-Z][A-Z0-9]*[#$]?(\(.+\))?$/.test(name);
  }

  /**
   * ウォッチの式の値を返す。
   * @param expression 式。
   * @returns 値の表示。
   * @throws 式が空か、読めないか、知らない名前があるとき。
   */
  async evaluate(expression: string): Promise<string> {
    return (await this.watch(expression)).value;
  }

  /**
   * ウォッチの式の値と、書き換え方を返す。
   * @param expression 式。
   * @returns value は値の表示（メモリなら後ろにアドレスも付く）。edit は書き換え方で、計算しただけの値にはない。
   * @throws 式が空か、読めないか、知らない名前があるとき。
   */
  async watch(expression: string): Promise<{ value: string; edit?: EditKind }> {
    const text = expression.trim();
    if (!text) throw new Error(L("式がありません。", "There is no expression."));

    if (this.isBasicName(text)) {
      const found = findVariable((await this.basic()).variables, text);
      if (found) return { value: found.value, edit: "basic" };
      // #、$、) で終わる名前はレジスタやシンボルではありえないので、ここでないと分かる。
      if (/[#$]$|\)$/.test(text)) {
        throw new Error(L(`変数 ${text} はまだありません。`, `There is no variable ${text} yet.`));
      }
    }

    const registers = await this.client.registers();
    const target = targetOf(text, registers, this.program, await this.client.internalMemory());
    if (target) {
      const shown = hexAndDecimal(await readTarget(this.client, target, registers), bitsOf(target));
      return {
        value: shown + (target.kind === "memory" ? `  @${hex5(target.address)}` : ""),
        edit: target.kind === "memory" ? "memory" : "asm",
      };
    }
    const value = Number(evaluateExpression(text, registers, this.program));
    if (value < 0) return { value: L(`${value}（${value}）`, `${value} (${value})`) };
    return { value: hexAndDecimal(value, bitsFor(value)) };
  }

  /**
   * 一覧の行か、ウォッチの式の指すものを書き換える（BASIC の変数を除く）。
   * @param name レジスタ、[..]、(..) か、一覧のラベルの「label 名前」（バイトの並びを書く）。
   * @param typed 入力された値。
   * @throws 書き換えられない名前か、値を読めないか、本体が動いているとき。
   */
  async set(name: string, typed: string): Promise<void> {
    const label = /^label (.+)$/.exec(name);
    if (label && this.program) {
      await writeLabel(this.client, this.program, label[1], typed);
      return;
    }
    const target: Target | undefined = targetOf(
      name,
      await this.client.registers(),
      this.program,
      await this.client.internalMemory(),
    );
    if (!target) {
      throw new Error(
        L(
          `${name} は書き換えられません。メモリは [${name}] と書きます。`,
          `${name} cannot be changed. Write [${name}] for the memory there.`,
        ),
      );
    }
    await writeTyped(this.client, target, typed, this.program);
  }
}

/**
 * 計算した値を 16 進で出すときの桁を決める。
 * @param value 0 以上の値。
 * @returns 値が入るビット数（8、16、20 のどれか）。
 */
function bitsFor(value: number): number {
  if (value > 0xffff) return 20;
  return value > 0xff ? 16 : 8;
}
