// エミュレータのパネルに出す本体（デバッグのものか、単独で起動したもの）の受け渡し。
import * as vscode from "vscode";
import { EmulatorClient } from "./client";
import { Program } from "./program";

/** パネルにつないだ本体と、その使い方。 */
export interface Attached {
  /** 本体との接続。 */
  readonly client: EmulatorClient;
  /** パネルの見出しに出す名前（「デバッグ: sum.asm」など）。 */
  readonly label: string;
  /** デバッグのものか。そうなら、終わらせるのはデバッガーで、パネルは接続を閉じない。 */
  readonly debugging: boolean;
  /** デバッグしているアセンブリのプログラム。ラベルを、パネルの一覧とウォッチに使う。 */
  readonly program?: Program;
  /** BASIC の変数を書き換える手段。BASIC のデバッグのときだけある。 */
  readonly editor?: VariableEditor;
  /** パネルの一時停止の方法。なければ CPU をその場で止める。BASIC のデバッグでは、次の行で止める。 */
  readonly pause?: () => Promise<void>;
  /** パネルからレジスタかメモリを書き換えたときに呼ぶ。デバッガーの側の一覧が古くなったことを伝える。 */
  readonly changed?: () => void;
}

/** BASIC の変数を書き換える手段。 */
export interface VariableEditor {
  /**
   * 今、書き換えられるかを返す。
   * @returns BASIC のプログラムが行の直前で止まっていれば true。
   */
  canEdit(): boolean;
  /**
   * 変数に値を入れる。
   * @param name 変数の名前（BASIC での書き方。配列は要素）。
   * @param typed 入力された値。
   * @returns 書き換えた後の表示。
   * @throws 値を読めないか、書き換えられないとき。
   */
  set(name: string, typed: string): Promise<string>;
}

/**
 * 今つながっている本体を 1 つだけ持つ。
 * パネルとデバッグ画面は onDidChange を見て、つなぎ替える。
 */
export class MachineHub implements vscode.Disposable {
  /** 今の本体。なければ undefined。 */
  private attached?: Attached;
  /** 今のものより前に出していた、デバッグの本体（古い順）。今のものが終わったら、後ろから順に戻す。 */
  private readonly behind: Attached[] = [];
  /** 今の本体が変わったことを知らせる。 */
  private readonly changed = new vscode.EventEmitter<Attached | undefined>();
  /** 今の本体が変わったとき（渡る値は新しい本体。なくなったら undefined）。 */
  readonly onDidChange = this.changed.event;

  /** 今の本体。なければ undefined。 */
  get current(): Attached | undefined {
    return this.attached;
  }

  /**
   * 本体をつなぐ。前の本体は、単独のものなら終わらせ、デバッグのものなら後で戻せるように取っておく。
   * @param value つなぐ本体。
   */
  attach(value: Attached): void {
    // 単独の本体を起動しているあいだにデバッグが始まっていたら、デバッグのほうを残す。
    if (!value.debugging && this.attached?.debugging && this.attached.client.alive) {
      value.client.dispose();
      return;
    }
    if (this.attached && this.attached.client !== value.client) {
      if (this.attached.debugging) {
        this.behind.push(this.attached);
      } else {
        this.attached.client.dispose();
      }
    }
    this.attached = value;
    this.changed.fire(value);
  }

  /**
   * 終わった本体を外す。今の本体だったら、取っておいたデバッグの本体のうち、まだ動いている新しいものに戻す。
   * @param client 外す本体の接続。
   */
  detach(client: EmulatorClient): void {
    if (this.attached?.client !== client) {
      const index = this.behind.findIndex(b => b.client === client);
      if (index >= 0) this.behind.splice(index, 1);
      return;
    }
    do {
      this.attached = this.behind.pop();
    } while (this.attached && !this.attached.client.alive);
    this.changed.fire(this.attached);
  }

  /** 拡張が終わるときの片付け。デバッグの本体は、デバッガーが終わらせる。 */
  dispose(): void {
    if (this.attached && !this.attached.debugging) this.attached.client.dispose();
    this.changed.dispose();
  }
}
