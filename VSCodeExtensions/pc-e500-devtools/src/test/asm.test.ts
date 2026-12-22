// アセンブラ（src/asm/assembler.ts）を確かめる。命令の符号化、式と擬似命令、INCLUDE、エラーの番号。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { AsmHost, assemble, lintAsm } from "../asm/assembler";

/**
 * バイト列を、区切りのない 16 進（大文字）にする。
 * @param bytes バイト列。
 * @returns 1 バイト 2 桁の文字列。
 */
function hex(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).toUpperCase().padStart(2, "0")).join("");
}

/**
 * エラーなしでアセンブルでき、期待したバイト列になることを確かめる。
 * @param source アセンブラのソース。
 * @param expected 期待するバイト列（16 進。空白は無視する）。
 */
function golden(source: string, expected: string): void {
  const result = assemble(source);
  assert.deepEqual(result.issues, [], `${source}: unexpected diagnostics ${JSON.stringify(result.issues)}`);
  assert.equal(hex(result.binary), expected.replace(/ /g, "").toUpperCase(), source);
}

/**
 * 決まった番号の指摘が出ることを確かめる。
 * @param source アセンブラのソース。
 * @param code 指摘の番号（"ASM020" など）。
 * @param fragment メッセージに入っているはずの文字列。省くと番号だけを見る。
 */
function reject(source: string, code: string, fragment?: string): void {
  const issues = lintAsm(source);
  assert.ok(issues.length > 0, `expected rejection: ${source}`);
  assert.ok(
    issues.some(i => i.code === code && (fragment === undefined || i.message.includes(fragment))),
    `${source}: got ${JSON.stringify(issues)}`,
  );
}

// 命令の符号化。期待値は Assembler/tests/E500Assembler.Tests/Program.cs と同じ（Sharp ESR-L Instruction Manual p.74〜88）
describe("SC62015 encoder", () => {
  it("encodes fixed opcodes", () => {
    for (const [source, code] of [
      ["NOP", "00"],
      ["RETI", "01"],
      ["RET", "06"],
      ["RETF", "07"],
      ["SC", "97"],
      ["RC", "9F"],
      ["TCL", "CE"],
      ["HALT", "DE"],
      ["OFF", "DF"],
      ["WAIT", "EF"],
      ["INT", "FE"],
      ["IR", "FE"],
      ["RESET", "FF"],
      ["SWAP A", "EE"],
      ["PUSHS F", "4F"],
      ["POPS F", "5F"],
    ]) {
      golden(source, code);
    }
  });

  it("encodes PUSHS and POPS as MV", () => {
    for (const [i, register] of ["A", "IL", "BA", "I", "X", "Y"].entries()) {
      golden(`PUSHS ${register}`, `B${i}37`);
      golden(`POPS ${register}`, `9${i}27`);
    }
    golden("PUSHS F", "4F");
    golden("POPS F", "5F");
    golden("PUSHS IMR", "30E837FB");
    golden("POPS IMR", "30E027FB");
  });

  it("encodes register transfers for every register", () => {
    const regs = ["A", "IL", "BA", "I", "X", "Y", "U", "S"];
    const hex2 = (n: number): string => n.toString(16).toUpperCase().padStart(2, "0");
    // レジスタの番号は regs の順。8 ビットは 0〜1、16 ビットは 2〜3、20 ビットは 4〜7
    for (let number = 0; number < 8; number += 1) {
      const value = number < 2 ? "$12" : number < 4 ? "$1234" : "$ABCDE";
      const immediate = number < 2 ? "12" : number < 4 ? "3412" : "DEBC0A";
      golden(`MV ${regs[number]},${value}`, `${hex2(8 + number)}${immediate}`);
      golden(`MV ${regs[number]},($23)`, `30${hex2(0x80 + number)}23`);
      golden(`MV ($23),${regs[number]}`, `30${hex2(0xa0 + number)}23`);
      golden(`MV ${regs[number]},[$ABCDE]`, `${hex2(0x88 + number)}DEBC0A`);
      golden(`MV [$ABCDE],${regs[number]}`, `${hex2(0xa8 + number)}DEBC0A`);
      golden(`INC ${regs[number]}`, `6C${hex2(number)}`);
      golden(`DEC ${regs[number]}`, `7C${hex2(number)}`);
      // S は、[r3] を使う転送の相手にできない
      if (number < 7) {
        golden(`MV ${regs[number]},[X]`, `${hex2(0x90 + number)}04`);
        golden(`MV [Y++],${regs[number]}`, `${hex2(0xb0 + number)}25`);
        golden(`MV ${regs[number]},[--U]`, `${hex2(0x90 + number)}36`);
        golden(`MV ${regs[number]},[S+$42]`, `${hex2(0x90 + number)}8742`);
        golden(`MV [X-$42],${regs[number]}`, `${hex2(0xb0 + number)}C442`);
        golden(`MV ${regs[number]},[($23)]`, `30${hex2(0x98 + number)}0023`);
        golden(`MV [($23)-5],${regs[number]}`, `30${hex2(0xb8 + number)}C02305`);
      }
      // U スタックの命令では、6 が F、7 が IMR になる
      const stackReg = number < 6 ? regs[number] : number === 6 ? "F" : "IMR";
      golden(`PUSHU ${stackReg}`, hex2(0x28 + number));
      golden(`POPU ${stackReg}`, hex2(0x38 + number));
    }
  });

  it("encodes the remaining instruction forms", () => {
    const cases: Array<[string, string]> = [
      ["MV A,B", "74"],
      ["MV B,A", "75"],
      ["MV X,Y", "FD45"],
      ["MV BA,X", "FD24"],
      ["JP $1234", "023412"],
      ["JPF $ABCDE", "03DEBC0A"],
      ["CALL $1234", "043412"],
      ["CALLF $ABCDE", "05DEBC0A"],
      ["JP ($20)", "301020"],
      ["JP U", "1106"],
      ["JPZ $1234", "143412"],
      ["JPNZ $1234", "153412"],
      ["JPC $1234", "163412"],
      ["JPNC $1234", "173412"],
      ["JR +255", "12FF"],
      ["JR -255", "13FF"],
      ["JRZ +3", "1803"],
      ["JRZ -3", "1903"],
      ["JRNZ +3", "1A03"],
      ["JRNZ -3", "1B03"],
      ["JRC +3", "1C03"],
      ["JRC -3", "1D03"],
      ["JRNC +3", "1E03"],
      ["JRNC -3", "1F03"],
      ["ADD BA,A", "4420"],
      ["ADD X,I", "4543"],
      ["ADD A,IL", "4601"],
      ["SUB I,BA", "4C32"],
      ["SUB S,X", "4D74"],
      ["SUB IL,A", "4E10"],
      ["PMDF ($23),$45", "30472345"],
      ["PMDF ($23),A", "305723"],
      ["INC ($23)", "306D23"],
      ["DEC ($23)", "307D23"],
      ["MV ($23),$45", "30CC2345"],
      ["MVW ($23),$1234", "30CD233412"],
      ["MVP ($23),$ABCDEF", "30DC23EFCDAB"],
      ["EX A,B", "DD"],
      ["EX BA,I", "ED23"],
      ["EX X,S", "ED47"],
      ["CMPW ($23),BA", "30D60223"],
      ["CMPP ($23),X", "30D70423"],
      ["ROR A", "E4"],
      ["ROR ($23)", "30E523"],
      ["ROL A", "E6"],
      ["ROL ($23)", "30E723"],
      ["SHR A", "F4"],
      ["SHR ($23)", "30F523"],
      ["SHL A", "F6"],
      ["SHL ($23)", "30F723"],
      ["DSLL ($23)", "30EC23"],
      ["DSRL ($23)", "30FC23"],
      ["MVL ($23),[X+5]", "3056842305"],
      ["MVL [Y-5],($23)", "305EC52305"],
      ["MVL ($23),[X]", "3056842300"],
      ["MVL [Y],($23)", "305E852300"],
    ];
    for (const [src, expected] of cases) golden(src, expected);

    // 規則のある命令は、オペコードの基準に番号を足して作る
    const hex2 = (n: number): string => n.toString(16).toUpperCase().padStart(2, "0");

    // 加減算: op から順に A,n ／ (m),n ／ A,(n) ／ (n),A
    for (const [mnemonic, opcode] of [
      ["ADD", 0x40],
      ["SUB", 0x48],
      ["ADC", 0x50],
      ["SBC", 0x58],
    ] as Array<[string, number]>) {
      golden(`${mnemonic} A,$45`, `${hex2(opcode)}45`);
      golden(`${mnemonic} ($23),$45`, `30${hex2(opcode + 1)}2345`);
      golden(`${mnemonic} A,($23)`, `30${hex2(opcode + 2)}23`);
      golden(`${mnemonic} ($23),A`, `30${hex2(opcode + 3)}23`);
    }

    // 比較と論理演算。TEST に (m),(n) はなく、A,(n) があるのは XOR、AND、OR だけ
    for (const [mnemonic, opcode] of [
      ["CMP", 0x60],
      ["TEST", 0x64],
      ["XOR", 0x68],
      ["AND", 0x70],
      ["OR", 0x78],
    ] as Array<[string, number]>) {
      golden(`${mnemonic} A,$45`, `${hex2(opcode)}45`);
      golden(`${mnemonic} ($23),$45`, `30${hex2(opcode + 1)}2345`);
      golden(`${mnemonic} [$ABCDE],$45`, `${hex2(opcode + 2)}DEBC0A45`);
      golden(`${mnemonic} ($23),A`, `30${hex2(opcode + 3)}23`);
      if (mnemonic !== "TEST") {
        golden(`${mnemonic} ($23),($45)`, `32${hex2(mnemonic === "CMP" ? 0xb7 : opcode + 6)}2345`);
      }
      if (["XOR", "AND", "OR"].includes(mnemonic)) golden(`${mnemonic} A,($23)`, `30${hex2(opcode + 7)}23`);
    }

    // 内部 RAM どうしの命令は、PRE 32h が付く
    for (const [mnemonic, opcode] of [
      ["EX", 0xc0],
      ["EXW", 0xc1],
      ["EXP", 0xc2],
      ["EXL", 0xc3],
      ["ADCL", 0x54],
      ["SBCL", 0x5c],
      ["DADL", 0xc4],
      ["DSBL", 0xd4],
      ["CMPW", 0xc6],
      ["CMPP", 0xc7],
      ["MVLD", 0xcf],
    ] as Array<[string, number]>) {
      golden(`${mnemonic} ($23),($45)`, `32${hex2(opcode)}2345`);
      if (["ADCL", "SBCL", "DADL", "DSBL"].includes(mnemonic)) golden(`${mnemonic} ($23),A`, `30${hex2(opcode + 1)}23`);
    }

    // 転送の命令は、1 バイト、2 バイト、3 バイト、I バイトの順に番号が並ぶ
    for (let width = 0; width < 4; width += 1) {
      const mnemonic = ["MV", "MVW", "MVP", "MVL"][width];
      golden(`${mnemonic} ($23),($45)`, `32${hex2(0xc8 + width)}2345`);
      golden(`${mnemonic} ($23),[$ABCDE]`, `30${hex2(0xd0 + width)}23DEBC0A`);
      golden(`${mnemonic} [$ABCDE],($23)`, `30${hex2(0xd8 + width)}DEBC0A23`);
      golden(`${mnemonic} ($23),[X++]`, `30${hex2(0xe0 + width)}2423`);
      golden(`${mnemonic} [--Y],($23)`, `30${hex2(0xe8 + width)}3523`);
      golden(`${mnemonic} ($23),[($45)+6]`, `32${hex2(0xf0 + width)}80234506`);
      golden(`${mnemonic} [($23)-6],($45)`, `32${hex2(0xf8 + width)}C0234506`);
    }
  });

  it("generates every PRE byte for internal RAM addressing pairs", () => {
    const dest = ["($12)", "(BP+$12)", "(PX+$12)", "(BP+PX)"];
    const src = ["($34)", "(BP+$34)", "(PY+$34)", "(BP+PY)"];
    // prefixes[転送先][転送元]。(BP+m),(BP+n) は PRE が要らないので空
    const prefixes = [
      ["32", "30", "33", "31"],
      ["22", "", "23", "21"],
      ["36", "34", "37", "35"],
      ["26", "24", "27", "25"],
    ];
    for (let to = 0; to < 4; to += 1) {
      for (let from = 0; from < 4; from += 1) {
        // (BP+PX) と (BP+PY) は数を持たないので、その所は 00 になる
        golden(
          `MV ${dest[to]},${src[from]}`,
          `${prefixes[to][from]}C8${to === 3 ? "00" : "12"}${from === 3 ? "00" : "34"}`,
        );
      }
    }
    golden("MV A,(BP-1)", "80FF");
    golden("MV A,(PX+2)", "348002");
  });

  it("treats a displacement as one expression that starts at its sign", () => {
    const cases: Array<[string, string]> = [
      ["MV A,[X-1+2]", "908401"],
      ["MV A,[X-3+1]", "90C402"],
      ["MV A,[X+1-2]", "90C401"],
      ["MV A,[X+1+2]", "908403"],
      ["MV A,[X-(1+2)]", "90C403"],
      ["MV A,[X-0]", "90C400"],
      ["MV A,[X+0]", "908400"],
      ["MV A,(BP-1+2)", "8001"],
      ["MV A,(BP-3+1)", "80FE"],
      ["MV A,(BP+1-2)", "80FF"],
      ["MV A,(PX-1+2)", "348001"],
      ["JP (BP-1+2)", "1001"],
      ["MV A,[(5)-1+2]", "3098800501"],
      ["MV A,[(5)-3+1]", "3098C00502"],
      ["MV A,[(5)+1+2]", "3098800503"],
      ["MVL ($23),[X-1+2]", "3056842301"],
      ["MVL [Y-3+1],($23)", "305EC52302"],
      ["off EQU 1\nMV A,[X-off+2]", "908401"],
      ["MV A,[X-later]\nlater EQU 2", "90C402"],
    ];
    for (const [src, expected] of cases) golden(src, expected);
    // 変位の大きさは 8 ビットまで（符号は命令の側にある）
    for (const src of ["MV A,[X+256]", "MV A,[X-256]", "MV A,[X+200+100]"]) reject(src, "ASM040", "8 ビット");
  });
});

// プログラム全体のアセンブルと、エラーの報告
describe("SC62015 assembler", () => {
  it("assembles programs with labels, EQU, directives and expressions", () => {
    golden("ORG $B8000\nstart: MV A,0\nMV IL,10\nloop: ADD A,IL\nDEC IL\nJRNZ loop\nRET", "0800090A46017C011B0606");

    // 前方と後方への分岐
    golden("ORG $B8000\nJR next\nDB 1,2\nnext: CALL done\nRET\ndone: RET", "120201020408800606");
    golden("ORG $BFFFC\nJR $B0001", "1203");
    golden("ORG $B0000\nJR $BFFFD", "1305");

    // EQU は、後ろで定義した名前も使える
    golden("size EQU finish-start\nORG $B8000\nstart: DB size\nDW finish & $FFFF\nfinish:", "030380");
    golden("a1 EQU a2+1\na2 EQU a3+1\na3 EQU 1\nDB a1", "03");

    // 数の書き方と、文字列
    golden(
      "DB 1+2*3,(1+2)*3, 0b1010, 0FFh, &12, $34, 0x56, LOW($1234), HIGH($1234), BANK($ABCDE), 'A'",
      "07090AFF12345634120A41",
    );
    golden('DB "a;b,c\\n\\x41",0 ; comment', "613B622C630A4100");
    golden("DW -1,$1234\nDP $123456\nMV X,-1", "FFFF34125634120CFFFF0F");

    // すき間の埋め方。ORG で飛んだ所は 0 になる
    golden("ORG 3\nDB 1\nALIGN 8,$EE\nDS 2,$AA\nORG 12\nDB 2", "01EEEEEEEEAAAA000002");

    // 先頭の点、小文字、= による定義。END より後ろは読まない
    golden(".org 4\n.DB LOW($), HIGH($)\nend\nunsupported", "0400");
    golden("PRE $32\nMV (BP+1),(BP+2)", "32C80102");
    golden("COUNT = 10\n  mv a,count\n\tret", "080A06");
  });

  it("accepts the repository samples", () => {
    const hello = [
      "        ORG  $BEC00",
      "IOCS    EQU  $FFFE8",
      "CL      EQU  $D6",
      "start:  MV   (CL),0",
      "        MV   IL,$42",
      "        MV   X,msg",
      "        MV   Y,msg_end-msg",
      "        CALLF IOCS",
      "        RETF",
      'msg:    DB   "HELLO, PC-E650!"',
      "msg_end:",
      "        END",
    ].join("\n");
    const result = assemble(hello);
    assert.deepEqual(result.issues, []);
    assert.equal(result.origin, 0xbec00);
    assert.equal(result.symbols.get("MSG_END")! - result.symbols.get("MSG")!, 15n);
  });

  it("reports what e500asm rejects", () => {
    const cases: Array<[string, string, string?]> = [
      // [ソース, 番号, メッセージに入る文字列]
      ["MV A,256", "ASM040", "8 ビット"],
      ["MV BA,65536", "ASM040", "16 ビット"],
      ["MV X,$100000", "ASM040", "20 ビット"],
      ["MV A,missing", "ASM031", "missing"],
      ["bad: NOP\nbad: RET", "ASM030", "bad"],
      ["DB (1+2", "ASM010"],
      ["JR +256", "ASM041"],
      ["JR -256", "ASM041"],
      ["ORG $B0000\nJP $C0000", "ASM041"],
      ["ORG $B0000\nJR $C0000", "ASM041"],
      ["MV A,[BA]", "ASM020", "X, Y, U, S"],
      ["JP A", "ASM020"],
      ["MV S,[X]", "ASM020"],
      ["MV [X],S", "ASM020"],
      ["PUSHU U", "ASM020"],
      ["PUSHS U", "ASM020"],
      ["POPS S", "ASM020"],
      ["ADD A,X", "ASM020"],
      ["ADC A,IL", "ASM020"],
      ["CMP A,($20)", "ASM020"],
      ["MV A,IL", "ASM020"],
      ["MV IL,A", "ASM020"],
      ["MV X,A", "ASM020"],
      ["EX A,IL", "ASM020"],
      ["MV A,(PY+1)", "ASM020", "PX"],
      ["MV ($20),(PX+1)", "ASM020", "PY"],
      ["MV A,[X++ +2]", "ASM020"],
      ["ORG $BFFFF\nMV A,1", "ASM041"],
      ["ORG $FFFFF\nDW 1", "ASM050"],
      ["ORG 10\nDB 1\nORG 10\nDB 2", "ASM050"],
      ["DB 256", "ASM040"],
      ["ALIGN 0", "ASM040"],
      ["DS -1", "ASM040"],
      ["DB 1/0", "ASM040"],
      ['DB "あ"', "ASM040"],
      ["NOP 1", "ASM021"],
      ["PRE $20", "ASM040"],
      ["DB 1,", "ASM010"],
      ["ASSERT 0", "ASM070"],
      ["a1 EQU a1\nDB a1", "ASM032"],
      ["a1 EQU a2\na2 EQU a1\nDB a1", "ASM032"],
      ["a1 EQU a1+1", "ASM001"],
      ["a1 EQU missing\nDB a1", "ASM031"],
      ['DB "bad', "ASM010"],
      ["DB '\\q'", "ASM010"],
      ["MV A,,1", "ASM010"],
      ["MV A,()", "ASM010"],
      ["EQU 2", "ASM032"],
      ["DB 1 << 64", "ASM040"],
      ["DB 999999999999999999999999", "ASM010"],
      ["FOO A,1", "ASM020", "FOO"],
      ["start\nRET", "ASM020", "':'"],
      ["DB 0b102", "ASM010"],
    ];
    for (const [src, code, fragment] of cases) reject(src, code, fragment);
  });

  it("reads an h suffix as hexadecimal even after 0B", () => {
    golden("MV X,0B8000h", "0C 00 80 0B");
    golden("MV X,0BEC00H", "0C 00 EC 0B");
    golden("MV A,0B8H", "08 B8");
    golden("DW 0b101h", "01 B1");
    golden("DB 0b1010", "0A");
    golden("DW 0C000h", "00 C0");
  });

  it("reports several independent problems in one document", () => {
    const issues = lintAsm("MV A,missing\nRET\nFOO\nJR +999");
    assert.deepEqual(
      issues.map(i => [i.range.line, i.code]),
      [
        [0, "ASM031"],
        [2, "ASM020"],
        [3, "ASM041"],
      ],
    );
    assert.deepEqual(issues[0].range, { line: 0, start: 5, end: 12 });
  });

  it("resolves INCLUDE and INCBIN through the host", () => {
    // ディスクの代わりの、名前と中身の組
    const files = new Map<string, string>([
      [path.resolve("/proj/consts.inc"), "IOCS EQU $FFFE8\n"],
      [path.resolve("/proj/lib/data.bin"), "\x01\x02\x03"],
    ]);
    const host: AsmHost = {
      readText: p => files.get(path.resolve(p)),
      readBinary: p => {
        const text = files.get(path.resolve(p));
        return text === undefined ? undefined : Uint8Array.from([...text].map(c => c.charCodeAt(0)));
      },
    };
    const options = { filePath: path.resolve("/proj/main.asm"), host, includeDirectories: [path.resolve("/proj/lib")] };
    const result = assemble('INCLUDE "consts.inc"\nCALLF IOCS\nINCBIN "data.bin",1', options);
    assert.deepEqual(result.issues, []);
    assert.equal(hex(result.binary), "05E8FF0F0203");
    assert.deepEqual(result.inputFiles.map(f => path.basename(f)).sort(), ["consts.inc", "data.bin", "main.asm"]);

    // ファイルがないときはエラー。ホストがないときは、読めないだけなので警告にとどめる
    const missing = lintAsm('INCLUDE "nothere.inc"\nRET', options);
    assert.equal(missing[0].code, "ASM060");
    assert.equal(lintAsm('INCLUDE "x.inc"')[0].severity, "warning");
    assert.deepEqual(
      lintAsm('INCBIN "x.bin"\nDB 1').map(i => [i.code, i.severity]),
      [["ASM060", "warning"]],
    );
    // 保存する前でも、ファイル名と式の書き誤りはエラー
    assert.equal(lintAsm("INCBIN a.bin")[0].severity, "error");
    assert.ok(lintAsm('INCBIN "a.bin",nosuch').some(i => i.code === "ASM031"));
    // 64 段より深い INCLUDE は、再帰とは言わない
    const chain = new Map<string, string>(
      Array.from({ length: 70 }, (_, i) => [path.resolve(`/deep/i${i}.inc`), `INCLUDE "i${i + 1}.inc"\n`]),
    );
    const deep = lintAsm('INCLUDE "i0.inc"', {
      filePath: path.resolve("/deep/top.asm"),
      host: { readText: p => chain.get(path.resolve(p)), readBinary: () => undefined },
    });
    assert.ok(
      deep.some(i => /64/.test(i.message) && !/再帰|Recursive/.test(i.message)),
      JSON.stringify(deep),
    );
  });

  it("reports what is undefined in an EQU without calling it circular", () => {
    const issues = lintAsm("A EQU nothing\nB EQU A\n DB A,B\n DB A\n").map(i => i.code);
    assert.ok(issues.includes("ASM031"));
    assert.ok(!issues.includes("ASM032"));
  });

  it("gives a label on an ORG line the address before, as e500asm does", () => {
    const result = assemble("        ORG $B8000\n        NOP\nhere:   ORG $B9000\n        NOP\n");
    assert.equal(result.labels.get("HERE"), 0xb8001);
    assert.equal(Number(result.symbols.get("HERE")), 0xb8001);
  });

  it("works values out that come right once the names are known, and says which do not", () => {
    golden("DB 1 << later\nlater EQU 3", "08");
    golden("DB 12/later\nlater EQU 3", "04");
    golden(`${Array.from({ length: 50 }, (_, i) => `e${i} EQU e${i + 1}+1\n`).join("")}e50 EQU 0\nDW e0`, "3200");
    reject("DB 1 << 64", "ASM040");
    reject(`DB ${"(".repeat(300)}1${")".repeat(300)}`, "ASM010");
  });

  it("takes 7-bit characters as they are, and others as numbers", () => {
    reject('DB "ｱ"', "ASM040", "そのまま書けません");
    golden('DB "A\\xB1"', "41B1");
  });

  it("refuses a near call of a label in another segment, the lowest one too", () => {
    const issues = lintAsm("ORG $20000\nCALL low\nORG $100\nlow: RET");
    assert.ok(
      issues.some(i => /64 KiB/.test(i.message)),
      JSON.stringify(issues),
    );
    // EQU で付けた別名でも同じ。別の 64 KB の同じ位置へ黙って飛ばない
    for (const jump of ["JP", "JR"]) {
      const viaAlias = lintAsm(`ORG $10000\n${jump} alias\nORG $FFF0\nlow: RET\nalias EQU low`);
      assert.ok(
        viaAlias.some(i => i.severity === "error"),
        `${jump}: ${JSON.stringify(viaAlias)}`,
      );
    }
    // 今のアドレスの $ で付けた名前も、最下位の 64 KB ならラベルと同じ。上の 64 KB の $ はそのまま
    for (const jump of ["JP", "JR"]) {
      const here = lintAsm(`ORG $1234\nentry EQU $\nRET\nORG $B0000\n${jump} entry`);
      assert.ok(
        here.some(i => i.severity === "error"),
        `${jump}: ${JSON.stringify(here)}`,
      );
    }
    golden("ORG $B0000\nhere EQU $\nJP here", "020000");
    // 上のセグメントで $ から作った位置と、文字列の中の $ は、ラベルではない
    golden("ORG $B0000\nlo EQU $ & $FFFF\nJP lo\nJR lo", "0200001305");
    golden("ORG $B0000\nC EQU '$'\nJP C", "022400");
    // 長い EQU の鎖でも、スタックがあふれない
    const long = `ORG $B0000\ne0 EQU $10\n${Array.from({ length: 9999 }, (_, i) => `e${i + 1} EQU e${i}\n`).join("")}JR e9999`;
    assert.doesNotThrow(() => lintAsm(long));
  });

  it("says that a define is not a number", () => {
    assert.deepEqual(
      lintAsm("        NOP\n", { defines: { X: "a" as unknown as number } }).map(i => i.code),
      ["ASM030"],
    );
  });
});
