// BASIC とアセンブリの診断で共通に使う型。VS Code の型に頼らないので、単体テストとコマンド e500 からも使える。

/** 診断の重さ。 */
export type Severity = "error" | "warning" | "information";

/** ソースの 1 行の中の範囲。 */
export interface SourceRange {
  /** 行（0 から）。 */
  readonly line: number;
  /** 始まりの桁（0 から）。 */
  readonly start: number;
  /** 終わりの桁（この桁は含まない）。 */
  readonly end: number;
}

/** 診断 1 件。 */
export interface LintIssue {
  /** 診断の種類を表す名前。 */
  readonly code: string;
  /** 表示する文（今の言語）。 */
  readonly message: string;
  /** 重さ。 */
  readonly severity: Severity;
  /** 下線を引く範囲。 */
  readonly range: SourceRange;
}

/** 行番号と本文に分けた、BASIC のソースの 1 行。 */
export interface ParsedLine {
  /** ソースの中の行（0 から）。BASIC の行番号ではない。 */
  readonly sourceLine: number;
  /** 元の行の全体。 */
  readonly source: string;
  /** BASIC の行番号。付いていなければ undefined。 */
  readonly lineNumber?: number;
  /** 本文が始まる桁（0 から）。 */
  readonly bodyOffset: number;
  /** 行番号を除いた本文。 */
  readonly body: string;
}

/** BASIC の診断の設定。 */
export interface LintOptions {
  /** 行番号のない行を知らせるか。 */
  readonly requireLineNumbers: boolean;
  /** GOTO などの飛び先の行がないことを知らせるか。 */
  readonly checkMissingTargets: boolean;
}

/** BASIC の方言（機種ごとの命令と決まり）。 */
export interface Dialect {
  /** 方言の ID。 */
  readonly id: string;
  /** 表示する名前。 */
  readonly displayName: string;
  /** 使える行番号の最小。 */
  readonly minLineNumber: number;
  /** 使える行番号の最大。 */
  readonly maxLineNumber: number;
  /** 命令の名前（大文字）。 */
  readonly statements: ReadonlySet<string>;
  /** 関数の名前（大文字）。 */
  readonly functions: ReadonlySet<string>;
  /** 対になる命令（始まりと終わり）。 */
  readonly structuralPairs: ReadonlyMap<string, string>;
  /** 後ろに飛び先の行番号を書く命令。 */
  readonly targetStatements: ReadonlySet<string>;
  /**
   * その位置から注釈が始まるかを調べる。
   * @param text 行の本文。
   * @param index 調べる位置（0 から）。
   * @returns 注釈の始まりなら true。
   */
  isCommentStart(text: string, index: number): boolean;
}
