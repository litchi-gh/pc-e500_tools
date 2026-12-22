// BASIC の補完とホバー（src/basic）を確かめる。説明の漏れ、カーソルの位置の判断、名前の拾い出し。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { basicContext, basicNames, basicWordAt, keywordsFor } from "../basic/completion";
import { BASIC_HELP, forms, keywordOf, notes, UNKNOWN } from "../basic/help";
import { pcE500Dialect } from "../dialects/pcE500";
import { setLanguage } from "../l10n";

/**
 * 行の終わりにカーソルがあるときの、補完の種類を 1 行にする。
 * @param line カーソルまでの行。
 * @returns `種類 "入力中の文字"@始まりの桁`。補完しない所では "none"。
 */
const at = (line: string): string => {
  const context = basicContext(line);
  return context ? `${context.kind} "${context.prefix}"@${context.start}` : "none";
};

// 説明の辞書と、入力の途中の行の読み方
describe("BASIC completion and hover", () => {
  it("explains every keyword of the dictionary, and no other", () => {
    const all = new Set([...pcE500Dialect.statements, ...pcE500Dialect.functions]);
    for (const keyword of all) {
      if (!UNKNOWN.has(keyword)) assert.ok(keywordOf(keyword), keyword);
    }
    for (const keyword of Object.keys(BASIC_HELP)) assert.ok(all.has(keyword), keyword);
    for (const [keyword, help] of Object.entries(BASIC_HELP)) {
      for (const kind of help.kinds) {
        // 「文」の説明があるものは検査（linter）でも文、「関数」は検査でも関数になっている
        if (kind === "statement") assert.ok(pcE500Dialect.statements.has(keyword), `${keyword} statement`);
        if (kind === "function" && !["INPUT", "OPEN", "KEY", "MEM$"].includes(keyword)) {
          assert.ok(pcE500Dialect.functions.has(keyword), `${keyword} function`);
        }
      }
      assert.ok(
        help.forms.some(f => f.includes(keyword)),
        `${keyword} in its form`,
      );
      assert.equal(help.noteJa === undefined, help.noteEn === undefined, keyword);
    }
  });

  it("says it all in English too", () => {
    // 言語は全体の設定なので、失敗しても日本語に戻す
    setLanguage("en");
    try {
      for (const [keyword, help] of Object.entries(BASIC_HELP)) {
        const text = forms(help).join("\n") + notes(help);
        assert.doesNotMatch(text, /[　-ヿ一-鿿＀-￯]/, keyword);
      }
    } finally {
      setLanguage("ja");
    }
    for (const [keyword, help] of Object.entries(BASIC_HELP)) assert.match(notes(help), /[぀-ヿ一-鿿]/, keyword);
  });

  it("knows where a statement, a value and a line to go to are typed", () => {
    // 文が始まる所（行番号、:、ラベル、THEN のあと）
    assert.equal(at("10 PR"), 'statement "PR"@3');
    assert.equal(at("10 "), 'statement ""@3');
    assert.equal(at("10PR"), 'statement "PR"@2');
    assert.equal(at("10 A=1:pr"), 'statement "pr"@7');
    assert.equal(at("10 *LOOP PR"), 'statement "PR"@9');
    assert.equal(at("10 IF A=1 THEN PR"), 'statement "PR"@15');

    // 値を書く所
    assert.equal(at("10 PRINT CH"), 'value "CH"@9');
    assert.equal(at("10 PRINT LEFT$"), 'value "LEFT$"@9');
    assert.equal(at("10 A=S"), 'value "S"@5');

    // 行き先を書く所
    assert.equal(at("10 GOTO "), 'target ""@8');
    assert.equal(at("10 GOTO 1"), 'target "1"@8');
    assert.equal(at("10 GOSUB *L"), 'target "*L"@9');
    assert.equal(at("10 ON A GOTO 100,2"), 'target "2"@17');
    assert.equal(at("10 IF A THEN 1"), 'target "1"@13');

    // * は掛け算にも、ラベルの印にもなる
    assert.equal(at("10 A=B*C"), 'value "C"@7');

    // 文字列、注釈、DATA、数の中では補完しない
    assert.equal(at('10 PRINT "PR'), "none");
    assert.equal(at('10 PRINT "A":PR'), 'statement "PR"@13');
    assert.equal(at("10 REM PR"), "none");
    assert.equal(at("10 A=1:REM PR"), "none");
    assert.equal(at("10 IF A THEN REM PR"), "none");
    assert.equal(at("10 *L REM PR"), "none");
    assert.equal(at("10 *L REMARK"), "none");
    assert.equal(at("10 ' PR"), "none");
    assert.equal(at("10 DATA PR"), "none");
    assert.equal(at("10 *T DATA PR"), "none");
    assert.equal(at('10 "A" PR'), 'statement "PR"@7');
    assert.equal(at("10 POKE &HBE"), "none");
    assert.equal(at("10"), "none");
    assert.equal(at("10 A=12"), "none");
  });

  it("finds the lines, labels and variables", () => {
    const names = basicNames(
      '10 *START A=1:B$="X Y"\n20 DIM T(5),N$(3)*10\n30 FOR I=1 TO 10 STEP 2:T(I)=A*C:NEXT I\n40 GOTO *START\n50 REM ZZ\n60 DATA QQ,WW\n70 PRINT &HBE00;1.5E3;CHR$ 65;D#\n',
    );
    assert.deepEqual([...names.lines.keys()], [10, 20, 30, 40, 50, 60, 70]);
    assert.deepEqual([...names.labels], [["START", 0]]);
    assert.deepEqual([...names.variables].sort(), ["A", "B$", "C", "D#", "I", "N$(", "T("]);

    // CR だけの改行でも、行に分ける
    const cr = basicNames("10 A=1\r20 *L:B=2\r30 GOTO *L");
    assert.deepEqual([...cr.lines.keys()], [10, 20, 30]);
    assert.deepEqual([...cr.labels], [["L", 1]]);

    // 注釈の中の語は変数にしない（THEN の後ろ、ラベルの後ろの REM も注釈）
    const remarks = basicNames("10 IF A THEN REM TODO FIX\n20 *L REM HELLO\n30 *M REMARK WORLD\n40 B=1:' C");
    assert.deepEqual([...remarks.variables].sort(), ["A", "B"]);
    // ラベルの後ろの DATA の項目も変数にしない
    assert.deepEqual([...basicNames("10 *T DATA ONE,TWO").variables], []);
  });

  it("finds the word under the mouse", () => {
    /**
     * 桁の所にある語を返す。
     * @param line 行。
     * @param column 桁（0 から）。
     * @returns 語。文字列や注釈の中では undefined。
     */
    const word = (line: string, column: number): string | undefined => basicWordAt(line, column)?.word;
    assert.equal(word("10 PRINT CHR$ 65", 5), "PRINT");
    assert.equal(word("10 PRINT CHR$ 65", 10), "CHR$");
    assert.equal(word("10 INPUT#1,A", 5), "INPUT#");
    assert.equal(word("10 GOTO 100", 9), "100");
    assert.equal(word("10 GOTO *LOOP", 10), "*LOOP");
    assert.equal(word("10 A=B*SIN 1", 8), "SIN");
    assert.equal(word('10 PRINT "GOTO"', 11), undefined);
    assert.equal(word("10 REM GOTO", 8), undefined);

    // 命令の名前の引き当て。オブジェクトがもとから持つ名前（toString）に当たらないこと
    assert.equal(keywordOf("load?"), "LOAD");
    assert.equal(keywordOf("A$"), undefined);
    assert.equal(keywordOf("toString"), undefined);
  });

  it("gives statements where one starts, and the rest inside", () => {
    assert.ok(keywordsFor("statement").includes("PRINT") && !keywordsFor("statement").includes("SIN"));
    assert.ok(
      keywordsFor("value").includes("SIN") &&
        keywordsFor("value").includes("TO") &&
        !keywordsFor("value").includes("CLS"),
    );
  });
});
