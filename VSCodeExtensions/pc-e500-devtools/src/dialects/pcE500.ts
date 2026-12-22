// PC-E500 の BASIC の決まり（診断と候補に使う）：行番号の範囲、命令と関数の名前、対になる文、コメントの始まり。
import { Dialect } from "../core";

/** 文に使う語。docs/analysis/14_BASIC_REFERENCE.md（PC-E500、ROM 8.5）から集めたもの。 */
const statementNames = `APPEND AS ARUN AUTOGOTO AUTO BEEP BASIC BTEXT$ BDATA$ CONT CONSOLE CLEAR CLOAD CSAVE CLOSE CALL CLS CHAIN COPY CSIZE COLOR CROTATE CIRCLE CASE DIM DEGREE DATA DELETE DEFDBL DEFSNG DEFAULT END ERASE ERROR ELSE FOR FILES GOTO GOSUB GPRINT GCURSOR GRAD GRAPH GLCURSOR INPUT IF INIT KILL KEY LIST LLIST LPRINT LOCATE LOAD LINE LET LFILES LTEXT LF LLINE MEM$ MERGE NEXT NAME NEW ON OPEN OUTPUT PRINT PASS POKE PSET PRESET PAUSE PAINT RUN RETURN READ RESTORE RANDOMIZE RADIAN REM RENUM RLINE RESUME REPEAT STOP SAVE STEP SET SORGN SWITCH THEN TEXT TRON TROFF TO USING UNTIL WAIT WHILE WEND ENDIF ENDSWITCH`;
/** 式に使う関数と演算子の名前。出典は statementNames と同じ。文にも使う語（BTEXT$ など）は両方にある。 */
const functionNames = `ASC AND ABS ATN ASN ACS AHS AHC AHT AER BTEXT$ BDATA$ COS CHR$ CUB CUR DEG DMS DECI EXP EOF ERL ERN EVAL FRE FACT HEX$ HEX HSN HCS HTN INPUT INT INKEY$ KEY LOG LOF LOC LN LEN LEFT$ MID$ MEM$ MDF NOT NCR NPR OPEN OR PI PEEK POINT POL RND RIGHT$ ROT RCP REC SQR SIN SGN STR$ SQU TAN TEN VAL XOR DSKF`;

/** PC-E500 シリーズの BASIC。 */
export const pcE500Dialect: Dialect = {
  id: "pc-e500",
  displayName: "SHARP PC-E500 series",
  minLineNumber: 1,
  maxLineNumber: 65279,
  statements: new Set(statementNames.split(" ")),
  functions: new Set(functionNames.split(" ")),
  structuralPairs: new Map([
    ["FOR", "NEXT"],
    ["WHILE", "WEND"],
    ["REPEAT", "UNTIL"],
    ["SWITCH", "ENDSWITCH"],
  ]),
  targetStatements: new Set(["GOTO", "GOSUB", "RESTORE", "RESUME", "RUN", "ARUN", "AUTOGOTO"]),
  /**
   * 行のある位置からコメントが始まるかどうか（' か REM）。
   * @param text 行の本体。
   * @param index 調べる位置。文字列の外であることは、呼び出し側で確かめておく。
   * @returns コメントの始まりなら true。
   */
  isCommentStart(text: string, index: number): boolean {
    if (text[index] === "'") {
      return true;
    }
    if (!/^REM/i.test(text.slice(index, index + 3))) return false;
    // 文の先頭の REM は、後ろに何が続いてもコメントになる（REM"…、REMARK）。
    // 先頭とは、行の始め、: や THEN や ELSE の後ろ、行番号かラベルの後ろ（行番号の付いた行でも）。
    const before = text.slice(0, index).trimEnd();
    if (before === "" || /(?::|THEN|ELSE)$|^\d+$|^(?:\d+\s*)?(?:\*[A-Z][A-Z0-9]*|"[^"]*")$/i.test(before)) return true;
    // 文の途中では、前後が切れた 1 つの語のときだけ。
    return !/[A-Z0-9]$/i.test(text.slice(0, index)) && /^REM(?:\s|$)/i.test(text.slice(index));
  },
};
