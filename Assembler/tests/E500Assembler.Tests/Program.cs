// アセンブラのテスト。バイト列の見本は、プログラムの出力ではなく SHARP の命令のマニュアルから起こしたもの。
using E500Assembler;
using System.Text;

var assembler = new Assembler();
int passed = 0;

// 条件が成り立つかを確かめて数える。成り立たなければ、message を付けて止まる。
void Check(bool condition, string message) {
    if (!condition)
        throw new Exception(message);
    passed++;
}

// ソースが、16 進で書いたバイト列（空白は無視）になるか。
void Golden(string source, string hex) {
    byte[] actual = assembler.AssembleText(source).Binary;
    string expected = hex.Replace(" ", "").ToUpperInvariant();
    Check(Convert.ToHexString(actual) == expected, $"{source}: expected {hex}, got {Convert.ToHexString(actual)}");
}

// ソースがエラーになり、その文に message が含まれるか（大文字と小文字は区別しない）。
void Reject(string source, string message) {
    try {
        assembler.AssembleText(source);
    } catch (AssemblyException e) {
        bool expected = e.Message.Contains(message, StringComparison.OrdinalIgnoreCase);
        Check(expected, $"Wrong diagnostic for {source}: {e.Message}");
        return;
    }
    throw new Exception($"Expected rejection: {source}");
}

// ---- 命令の形（SHARP の ESR-L Instruction Manual、74〜88 ページ） ----

// オペランドのない命令と、1 バイトだけの命令。
foreach (var (mnemonic, code) in new (string, string)[]
{
    ("NOP", "00"), ("RETI", "01"), ("RET", "06"), ("RETF", "07"), ("SC", "97"), ("RC", "9F"), ("TCL", "CE"),
    ("HALT", "DE"), ("OFF", "DF"), ("WAIT", "EF"), ("INT", "FE"), ("IR", "FE"), ("RESET", "FF"),
    ("SWAP A", "EE"), ("PUSHS F", "4F"), ("POPS F", "5F")
})
    Golden(mnemonic, code);

// レジスタごとの転送、INC と DEC、スタック。r はレジスタの番号で、オペコードの下位 3 ビットになる。
string[] regs = ["A", "IL", "BA", "I", "X", "Y", "U", "S"];
for (int r = 0; r < 8; r++) {
    // 即値の幅は、A と IL が 8 ビット、BA と I が 16 ビット、ほかが 20 ビット。
    string value = r < 2 ? "$12" : r < 4 ? "$1234" : "$ABCDE";
    string immediate = r < 2 ? "12" : r < 4 ? "3412" : "DEBC0A";
    Golden($"MV {regs[r]},{value}", $"{8 + r:X2}{immediate}");
    Golden($"MV {regs[r]},($23)", $"30{0x80 + r:X2}23");
    Golden($"MV ($23),{regs[r]}", $"30{0xa0 + r:X2}23");
    Golden($"MV {regs[r]},[$ABCDE]", $"{0x88 + r:X2}DEBC0A");
    Golden($"MV [$ABCDE],{regs[r]}", $"{0xa8 + r:X2}DEBC0A");
    Golden($"INC {regs[r]}", $"6C{r:X2}");
    Golden($"DEC {regs[r]}", $"7C{r:X2}");

    // S は、アドレスで指す外部メモリとしか転送できない。
    if (r < 7) {
        Golden($"MV {regs[r]},[X]", $"{0x90 + r:X2}04");
        Golden($"MV [Y++],{regs[r]}", $"{0xb0 + r:X2}25");
        Golden($"MV {regs[r]},[--U]", $"{0x90 + r:X2}36");
        Golden($"MV {regs[r]},[S+$42]", $"{0x90 + r:X2}8742");
        Golden($"MV [X-$42],{regs[r]}", $"{0xb0 + r:X2}C442");
        Golden($"MV {regs[r]},[($23)]", $"30{0x98 + r:X2}0023");
        Golden($"MV [($23)-5],{regs[r]}", $"30{0xb8 + r:X2}C02305");
    }

    // スタックの命令では、番号 6 が F、7 が IMR。PUSHS と POPS に専用のオペコードがあるのは F だけ。
    string stackReg = r < 6 ? regs[r] : r == 6 ? "F" : "IMR";
    Golden($"PUSHU {stackReg}", $"{0x28 + r:X2}");
    Golden($"POPU {stackReg}", $"{0x38 + r:X2}");
    Golden($"PUSHS {stackReg}", r < 6 ? $"{0xb0 + r:X2}37" : r == 6 ? "4F" : "30E837FB");
    Golden($"POPS {stackReg}", r < 6 ? $"{0x90 + r:X2}27" : r == 6 ? "5F" : "30E027FB");
}

// そのほかの命令を 1 つずつ。
foreach (var (src, hex) in new (string, string)[]
{
    ("MV A,B","74"),("MV B,A","75"),("MV X,Y","FD45"),("MV BA,X","FD24"),
    ("JP $1234","023412"),("JPF $ABCDE","03DEBC0A"),("CALL $1234","043412"),("CALLF $ABCDE","05DEBC0A"),
    ("JP ($20)","301020"),("JP U","1106"),("JPZ $1234","143412"),("JPNZ $1234","153412"),("JPC $1234","163412"),("JPNC $1234","173412"),
    ("JR +255","12FF"),("JR -255","13FF"),("JRZ +3","1803"),("JRZ -3","1903"),("JRNZ +3","1A03"),("JRNZ -3","1B03"),("JRC +3","1C03"),("JRC -3","1D03"),("JRNC +3","1E03"),("JRNC -3","1F03"),
    ("ADD BA,A","4420"),("ADD X,I","4543"),("ADD A,IL","4601"),("SUB I,BA","4C32"),("SUB S,X","4D74"),("SUB IL,A","4E10"),
    ("PMDF ($23),$45","30472345"),("PMDF ($23),A","305723"),
    ("INC ($23)","306D23"),("DEC ($23)","307D23"),
    ("MV ($23),$45","30CC2345"),("MVW ($23),$1234","30CD233412"),("MVP ($23),$ABCDEF","30DC23EFCDAB"),
    ("EX A,B","DD"),("EX BA,I","ED23"),("EX X,S","ED47"),
    ("CMPW ($23),BA","30D60223"),("CMPP ($23),X","30D70423"),
    ("ROR A","E4"),("ROR ($23)","30E523"),("ROL A","E6"),("ROL ($23)","30E723"),
    ("SHR A","F4"),("SHR ($23)","30F523"),("SHL A","F6"),("SHL ($23)","30F723"),("DSLL ($23)","30EC23"),("DSRL ($23)","30FC23"),
    ("MVL ($23),[X+5]","3056842305"),("MVL [Y-5],($23)","305EC52305"),
    ("MVL ($23),[X]","3056842300"),("MVL [Y],($23)","305E852300")
})
    Golden(src, hex);

// 加減算、比較と論理演算、内部 RAM どうしの命令。op はその仲間の先頭のオペコード。
foreach (var (m, op) in new (string, int)[] { ("ADD", 0x40), ("SUB", 0x48), ("ADC", 0x50), ("SBC", 0x58) }) {
    Golden($"{m} A,$45", $"{op:X2}45");
    Golden($"{m} ($23),$45", $"30{op + 1:X2}2345");
    Golden($"{m} A,($23)", $"30{op + 2:X2}23");
    Golden($"{m} ($23),A", $"30{op + 3:X2}23");
}
foreach (var (m, op) in new (string, int)[] { ("CMP", 0x60), ("TEST", 0x64), ("XOR", 0x68), ("AND", 0x70), ("OR", 0x78) }) {
    Golden($"{m} A,$45", $"{op:X2}45");
    Golden($"{m} ($23),$45", $"30{op + 1:X2}2345");
    Golden($"{m} [$ABCDE],$45", $"{op + 2:X2}DEBC0A45");
    Golden($"{m} ($23),A", $"30{op + 3:X2}23");
    if (m != "TEST")
        Golden($"{m} ($23),($45)", $"32{(m == "CMP" ? 0xb7 : op + 6):X2}2345");
    if (m is "XOR" or "AND" or "OR")
        Golden($"{m} A,($23)", $"30{op + 7:X2}23");
}
foreach (var (m, op) in new (string, int)[]
{
    ("EX", 0xc0), ("EXW", 0xc1), ("EXP", 0xc2), ("EXL", 0xc3), ("ADCL", 0x54), ("SBCL", 0x5c),
    ("DADL", 0xc4), ("DSBL", 0xd4), ("CMPW", 0xc6), ("CMPP", 0xc7), ("MVLD", 0xcf)
}) {
    Golden($"{m} ($23),($45)", $"32{op:X2}2345");
    if (m is "ADCL" or "SBCL" or "DADL" or "DSBL")
        Golden($"{m} ($23),A", $"30{op + 1:X2}23");
}

// 1、2、3 バイトと複数バイトの転送。w は命令の幅で、オペコードの下位 2 ビットになる。
for (int w = 0; w < 4; w++) {
    string m = new[] { "MV", "MVW", "MVP", "MVL" }[w];
    Golden($"{m} ($23),($45)", $"32{0xc8 + w:X2}2345");
    Golden($"{m} ($23),[$ABCDE]", $"30{0xd0 + w:X2}23DEBC0A");
    Golden($"{m} [$ABCDE],($23)", $"30{0xd8 + w:X2}DEBC0A23");
    Golden($"{m} ($23),[X++]", $"30{0xe0 + w:X2}2423");
    Golden($"{m} [--Y],($23)", $"30{0xe8 + w:X2}3523");
    Golden($"{m} ($23),[($45)+6]", $"32{0xf0 + w:X2}80234506");
    Golden($"{m} [($23)-6],($45)", $"32{0xf8 + w:X2}C0234506");
}

// 内部 RAM のアドレスの形の、16 通りの組。どちらも (BP+n) のときは PRE が付かない。
string[] dest = ["($12)", "(BP+$12)", "(PX+$12)", "(BP+PX)"];
string[] sourceModes = ["($34)", "(BP+$34)", "(PY+$34)", "(BP+PY)"];
string[,] prefixes = { { "32", "30", "33", "31" }, { "22", "", "23", "21" }, { "36", "34", "37", "35" }, { "26", "24", "27", "25" } };
for (int d = 0; d < 4; d++) {
    for (int s = 0; s < 4; s++) {
        // (BP+PX) と (BP+PY) は変位を持たないので、そのバイトは 0。
        string destByte = d == 3 ? "00" : "12", sourceByte = s == 3 ? "00" : "34";
        Golden($"MV {dest[d]},{sourceModes[s]}", $"{prefixes[d, s]}C8{destByte}{sourceByte}");
    }
}
Golden("MV A,(BP-1)", "80FF");
Golden("MV A,(PX+2)", "348002");

// 変位は、符号から始まる 1 つの式。X-1+2 は X+1 で、X-(1+2) ではない。
foreach (var (src, hex) in new (string, string)[]
{
    ("MV A,[X-1+2]","908401"),("MV A,[X-3+1]","90C402"),("MV A,[X+1-2]","90C401"),("MV A,[X+1+2]","908403"),("MV A,[X-(1+2)]","90C403"),("MV A,[X-0]","90C400"),("MV A,[X+0]","908400"),
    ("MV A,(BP-1+2)","8001"),("MV A,(BP-3+1)","80FE"),("MV A,(BP+1-2)","80FF"),("MV A,(PX-1+2)","348001"),("JP (BP-1+2)","1001"),
    ("MV A,[(5)-1+2]","3098800501"),("MV A,[(5)-3+1]","3098C00502"),("MV A,[(5)+1+2]","3098800503"),
    ("MVL ($23),[X-1+2]","3056842301"),("MVL [Y-3+1],($23)","305EC52302"),
    ("off EQU 1\nMV A,[X-off+2]","908401"),("MV A,[X-later]\nlater EQU 2","90C402")
})
    Golden(src, hex);
Reject("MV A,[X+256]", "8 bits");
Reject("MV A,[X-256]", "8 bits");
Reject("MV A,[X+200+100]", "8 bits");

// ---- パス、疑似命令、式 ----

Golden("ORG $B8000\nstart: MV A,0\nMV IL,10\nloop: ADD A,IL\nDEC IL\nJRNZ loop\nRET", "0800090A46017C011B0606");
Golden("ORG $B8000\nJR next\nDB 1,2\nnext: CALL done\nRET\ndone: RET", "120201020408800606");
Golden("ORG $BFFFC\nJR $B0001", "1203");
Golden("ORG $B0000\nJR $BFFFD", "1305");
// 後ろで定義した名前を使う。
Golden("size EQU finish-start\nORG $B8000\nstart: DB size\nDW finish & $FFFF\nfinish:", "030380");
Golden("a1 EQU a2+1\na2 EQU a3+1\na3 EQU 1\nDB a1", "03");
// 式の優先順位、数の書き方、関数、文字列。
Golden("DB 1+2*3,(1+2)*3, 0b1010, 0FFh, &12, $34, 0x56, LOW($1234), HIGH($1234), BANK($ABCDE), 'A'", "07090AFF12345634120A41");
Golden("DB \"a;b,c\\n\\x41\",0 ; comment", "613B622C630A4100");
Golden("DW -1,$1234\nDP $123456\nMV X,-1", "FFFF34125634120CFFFF0F");
// 空きの埋め方と、. を付けた疑似命令。
Golden("ORG 3\nDB 1\nALIGN 8,$EE\nDS 2,$AA\nORG 12\nDB 2", "01EEEEEEEEAAAA000002");
Golden(".org 4\n.DB LOW($), HIGH($)\nend\nunsupported", "0400");
// 長くつながった定数と、はじめのパスでは値が決まらない式。
Golden(string.Concat(Enumerable.Range(0, 50).Select(i => $"e{i} EQU e{i + 1}+1\n")) + "e50 EQU 0\nDW e0", "3200");
Golden("DB 1 << later\nlater EQU 3", "08");
Golden("DB 12/later\nlater EQU 3", "04");
Golden("PRE $32\nMV (BP+1),(BP+2)", "32C80102");
Golden("DB $7FFFFFFFFFFFFFFF >> 62", "01");

// いちばん下の 64 KB のラベルは、EQU の別名を通して使っても、ラベルそのものと同じに扱う（今の 64 KB の中とみなさない）。
foreach (string branch in new[] { "JP", "JR" }) {
    string low = "ORG $1234\nstart: NOP\nentry EQU start\nORG $B0000\n";
    Reject(low + branch + " start", "segment");
    Reject(low + branch + " entry", "segment");
    // 今のアドレスの $ で決めた定数も、値が 0FFFFh 以下ならその位置のラベルと同じ。
    Reject("ORG $1234\nentry EQU $\nRET\nORG $B0000\n" + branch + " entry", "segment");
}
Golden("ORG $B0000\nhere EQU $\nJP here", "020000");
// 決め手は EQU の行の位置で、値ではない。引用符の中の $ は今のアドレスでない。
Golden("ORG $B0000\nlo EQU $ & $FFFF\nJP lo\nJR lo", "02 00 00 13 05");
Golden("ORG $B0000\nC EQU '$'\nJP C", "02 24 00");
// 定数が 10000 段つながっても、呼び出しのスタックがあふれない。
Check(assembler.AssembleText("e0 EQU $10\n" + string.Concat(Enumerable.Range(1, 9999).Select(i => $"e{i} EQU e{i - 1}\n")) + "JR e9999").Binary.Length == 2, "deep EQU chain in a branch");

// .sym の負の定数（64 ビットの 2 の補数の 16 進）は、そのまま読み直せる。
Check(assembler.AssembleText("NEG EQU -2").SymbolText().Trim() == "NEG EQU $FFFFFFFFFFFFFFFE", "negative symbol text");
Golden(assembler.AssembleText("NEG EQU -2").SymbolText() + "DW NEG", "FEFF");
Golden("DB $FFFFFFFFFFFFFFFF, 0b" + new string('1', 64), "FFFF");

// ---- エラーになるソースと、その文に含まれる言葉 ----

foreach (var (src, message) in new (string, string)[]
{
    ("MV A,256","8 bits"),("MV BA,65536","16 bits"),("MV X,$100000","20 bits"),
    ("MV A,missing","Undefined"),("bad: NOP\nbad: RET","Duplicate"),("DB (1+2","bracket"),
    ("JR +256","out of range"),("JR -256","out of range"),("ORG $B0000\nJP $C0000","segment"),("ORG $B0000\nJR $C0000","segment"),
    ("MV A,[BA]","index"),("JP A","Unsupported"),("MV S,[X]","Unsupported"),("MV [X],S","Unsupported"),("PUSHU U","Unsupported"),
    ("PUSHS U","Unsupported"),("POPS S","Unsupported"),("ADD A,X","Unsupported"),("ADC A,IL","Unsupported"),("CMP A,($20)","Unsupported"),
    ("MV A,IL","Unsupported"),("MV IL,A","Unsupported"),("MV X,A","Unsupported"),("EX A,IL","Unsupported"),
    ("MV A,(PY+1)","PX"),("MV ($20),(PX+1)","PY"),("MV A,[X++ +2]","combine"),
    ("ORG $BFFFF\nMV A,1","boundary"),("ORG $FFFFF\nDW 1","20-bit"),
    ("ORG 10\nDB 1\nORG 10\nDB 2","Overlapping"),("DB 256","outside"),("ALIGN 0","outside"),
    ("DS -1","outside"),("DB 1/0","zero"),("DB \"あ\"","not a character"),("NOP 1","no operands"),
    ("PRE $20","reserved"),("DB 1,","Empty"),("ASSERT 0","ASSERT"),("a1 EQU a1\nDB a1","Cyclic"),
    ("a1 EQU a2\na2 EQU a1\nDB a1","Cyclic"),("a1 EQU a1+1","converge"),("a1 EQU missing\nDB a1","Undefined"),
    ("DB \"bad","Unterminated"),("DB '\\q'","escape"),("MV A,,1","Empty"),("MV A,()","Expression"),
    ("ORG $10000\nnear: NOP\nORG $20000\nCALL low\nORG $100\nlow: RET","segment"),("DB '\\xZZ'","hex"),("DB " + new string('(',300) + "1" + new string(')',300),"nested"),
    ("EQU 2","label"),("DB 1 << 64","Shift"),("DB 999999999999999999999999","Invalid number"),
    ("DB $10000000000000000","Invalid number"),("DB 9223372036854775808","Invalid number"),("DB \"\\x 1\"","hex digits")
})
    Reject(src, message);

// ---- 出力の形と API ----

// Intel HEX：64 KB の境目をまたいでも、20 ビットのアドレスとデータが元に戻り、検査和が合う。
var result = assembler.AssembleText("ORG $BFFF8\nDS 32,$A5");
int upper = 0;
var recovered = new SortedDictionary<int, byte>();
bool eof = false;
foreach (string line in result.IntelHex().Split('\n', StringSplitOptions.RemoveEmptyEntries)) {
    // 長さ、アドレス（上位、下位）、種類、データ、検査和。種類は 0 がデータ、1 が終わり、4 がアドレスの上位 16 ビット。
    byte[] record = Convert.FromHexString(line.Trim()[1..]);
    Check((record.Sum(x => (int)x) & 255) == 0, "HEX checksum");
    int type = record[3];
    if (type == 4)
        upper = (record[4] << 24) | (record[5] << 16);
    if (type == 0) {
        for (int i = 0; i < record[0]; i++)
            recovered[upper + (record[1] << 8) + record[2] + i] = record[4 + i];
    }
    if (type == 1)
        eof = true;
}
bool rightRange = recovered.Count == 32 && recovered.First().Key == 0xBFFF8 && recovered.Last().Key == 0xC0017;
Check(eof && rightRange && recovered.Values.All(x => x == 0xa5), "HEX reconstruction");
Check(result.ListingText().Contains("BFFF8") && result.Origin == 0xBFFF8, "listing/origin");
Check(result.ListingText().StartsWith("Address  Machine code              Source" + Environment.NewLine), "listing header line end");

// 1 命令だけの符号化は、名前を受け付けない。
Check(Convert.ToHexString(Assembler.EncodeInstruction("MV", ["A", "$42"], 0xB8000)) == "0842", "single instruction API");
try {
    Assembler.EncodeInstruction("JR", ["missing"], 0xB8000);
    throw new Exception("single instruction undefined symbol accepted");
} catch (AssemblyException) {
    passed++;
}
var options = new AssemblerOptions {
    Origin = 0xB8000,
    Fill = 0xff,
    Defines = new Dictionary<string, long> { { "VALUE", 42 } }
};
Check(Convert.ToHexString(assembler.AssembleText("DB VALUE\nORG $B8003\nDB 1", options).Binary) == "2AFFFF01", "options");

// ---- 数とアドレスの書き方 ----

// 末尾の h は先頭の 0b より強い。h がなければ、0b は 2 進。
Golden("MV X,0B8000h", "0C 00 80 0B");
Golden("MV X,0BEC00H", "0C 00 EC 0B");
Golden("MV A,0B8H", "08 B8");
Golden("DW 0b101h", "01 B1");
Golden("DB 0b1010", "0A");
Golden("DW 0C000h", "00 C0");
Reject("DB 0b102", "Invalid number");

// コマンドラインのアドレスは、いつも 16 進。
foreach (string text in new[] { "B8000", "$B8000", "&B8000", "0xB8000", "0B8000h", "0b8000H" })
    Check(Assembler.ParseAddress(text) == 0xB8000, $"address {text}");
Check(Assembler.ParseAddress("8000") == 0x8000, "address without prefix is hexadecimal");
foreach (string text in new[] { "", "XYZ", "-1", "123456789" }) {
    try {
        Assembler.ParseAddress(text);
        throw new Exception($"address accepted: {text}");
    } catch (AssemblyException e) {
        Check(e.Message.Contains("Invalid address"), "address message");
    }
}

// ---- ファイル：INCLUDE、INCBIN、日本語のパス、エラーとリストの位置 ----

string temp = Path.Combine(Path.GetTempPath(), "e500asm-test-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temp);
try {
    string include = Path.Combine(temp, "定数.inc"), input = Path.Combine(temp, "日本語.asm");
    File.WriteAllText(include, "VALUE EQU 42\n");
    File.WriteAllBytes(Path.Combine(temp, "data.bin"), [1, 2, 3, 4]);
    Directory.CreateDirectory(Path.Combine(temp, "sub"));
    File.WriteAllText(Path.Combine(temp, "sub", "both.inc"), "DB 7\n");
    File.WriteAllText(input, "INCLUDE \"sub/both.inc\"\nINCLUDE \"sub\\\\both.inc\"");
    Check(Convert.ToHexString(assembler.AssembleFile(input).Binary) == "0707", "both path separators in INCLUDE");
    File.WriteAllText(input, "INCLUDE \"定数.inc\"\nDB VALUE\nINCBIN \"data.bin\",1,2");
    Check(Convert.ToHexString(assembler.AssembleFile(input).Binary) == "2A0203", "includes and binary slices");
    string listingText = assembler.AssembleFile(input).ListingText();
    bool showsPath = listingText.Contains(temp, StringComparison.OrdinalIgnoreCase);
    Check(listingText.Contains("日本語.asm(2)") && !showsPath, "listing shows the file name, not the path");

    // その文字コードで読めないバイトは、INCLUDE の中でも、そのファイルの行を示し、--encoding を勧める。
    // 読む側はまとめて読むので、読めない行は 4 KB より後ろに置く。
    string sjis = Path.Combine(temp, "sjis.inc");
    File.WriteAllBytes(sjis, [.. Encoding.ASCII.GetBytes(string.Concat(Enumerable.Repeat("; ascii comment line padding\n", 300))), 0x3B, 0x82, 0xA0, 0x0A]);
    string outer = Path.Combine(temp, "outer.asm");
    File.WriteAllText(outer, "NOP\nINCLUDE \"sjis.inc\"");
    try {
        assembler.AssembleFile(outer);
        throw new Exception("Shift_JIS bytes accepted as UTF-8");
    } catch (AssemblyException e) {
        bool located = e.Message.Contains("outer.asm(2)") && e.Message.Contains("sjis.inc(301)");
        Check(located && e.Message.Contains("--encoding"), "decode error location: " + e.Message);
    }
    // CR だけの改行でも、読めない行の番号は合う。
    File.WriteAllBytes(sjis, [.. Encoding.ASCII.GetBytes(string.Concat(Enumerable.Repeat("; ascii comment line padding\r", 300))), 0x3B, 0x82, 0xA0, 0x0D]);
    try {
        assembler.AssembleFile(outer);
        throw new Exception("Shift_JIS bytes accepted as UTF-8 (CR)");
    } catch (AssemblyException e) {
        Check(e.Message.Contains("sjis.inc(301)"), "decode error location with CR line ends: " + e.Message);
    }
    // END の後ろは読まないので、読めないバイトがあってもよい（短いファイルでも、INCLUDE の中の END の後ろでも）。
    byte[] sjisComment = [0x3B, 0x82, 0xA0, 0x0A];
    string afterEnd = Path.Combine(temp, "after_end.asm");
    File.WriteAllBytes(afterEnd, [.. Encoding.ASCII.GetBytes(" RET\n END\n"), .. sjisComment]);
    Check(assembler.AssembleFile(afterEnd).Binary.Length == 1, "undecodable bytes after END");
    File.WriteAllText(Path.Combine(temp, "end.inc"), " RET\n END\n");
    File.WriteAllBytes(afterEnd, [.. Encoding.ASCII.GetBytes("INCLUDE \"end.inc\"\n"), .. sjisComment]);
    Check(assembler.AssembleFile(afterEnd).Binary.Length == 1, "undecodable bytes after END in an INCLUDE file");
    // BOM 付きの UTF-8 は、--encoding の指定より BOM で読む。BOM の後ろの壊れた UTF-8 は、今までどおり行を示す。
    string bom = Path.Combine(temp, "bom.asm");
    File.WriteAllBytes(bom, [0xEF, 0xBB, 0xBF, .. Encoding.UTF8.GetBytes(" RET ; あ\n")]);
    var ascii = new AssemblerOptions {
        SourceEncoding = Encoding.GetEncoding("us-ascii", EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback)
    };
    Check(assembler.AssembleFile(bom, ascii).Binary.Length == 1, "UTF-8 with a BOM under another --encoding");
    File.WriteAllBytes(bom, [0xEF, 0xBB, 0xBF, .. Encoding.ASCII.GetBytes(" RET\n"), .. sjisComment]);
    try {
        assembler.AssembleFile(bom);
        throw new Exception("broken UTF-8 after a BOM accepted");
    } catch (AssemblyException e) {
        Check(e.Message.Contains("bom.asm(2)") && e.Message.Contains("utf-8"), "broken UTF-8 after a BOM: " + e.Message);
    }

    // 65 段の INCLUDE は、再帰でなく深さのエラー。64 段までは読める。
    for (int i = 0; i < 65; i++)
        File.WriteAllText(Path.Combine(temp, $"n{i}.inc"), i == 64 ? "DB 1\n" : $"INCLUDE \"n{i + 1}.inc\"\n");
    Check(Convert.ToHexString(assembler.AssembleFile(Path.Combine(temp, "n1.inc")).Binary) == "01", "64 nested INCLUDE files");
    try {
        assembler.AssembleFile(Path.Combine(temp, "n0.inc"));
        throw new Exception("65 nested INCLUDE files accepted");
    } catch (AssemblyException e) {
        Check(e.Message.Contains("nested deeper than 64") && !e.Message.Contains("Recursive"), "include depth: " + e.Message);
    }

    // .sym を INCLUDE すると、負の定数も元の値になる。
    string sym = Path.Combine(temp, "neg.sym");
    File.WriteAllText(sym, assembler.AssembleText("NEG EQU -2").SymbolText());
    string symUser = Path.Combine(temp, "sym.asm");
    File.WriteAllText(symUser, "INCLUDE \"neg.sym\"\nDW NEG\nDW NEG+3");
    Check(Convert.ToHexString(assembler.AssembleFile(symUser).Binary) == "FEFF0100", "INCLUDE a .sym with a negative value");

    // 互いに INCLUDE するファイルは断る。
    File.WriteAllText(include, "INCLUDE \"日本語.asm\"");
    try {
        assembler.AssembleFile(input);
        throw new Exception("recursive include accepted");
    } catch (AssemblyException e) {
        Check(e.Message.Contains("Recursive INCLUDE") && e.Message.Contains("(1)"), "include diagnostic");
    }
} finally {
    Directory.Delete(temp, true);
}
Console.WriteLine($"PASS: {passed} checks");
