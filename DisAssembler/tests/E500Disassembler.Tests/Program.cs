// 逆アセンブラのテスト。どんなバイト列でも、出力をアセンブルし直すと元に戻ることを中心に確かめる。
using E500Assembler;
using E500Disassembler;

int checks = 0;

// 条件が成り立つかを確かめて数える。成り立たなければ、message を付けて止まる。
void Check(bool condition, string message) {
    if (!condition)
        throw new Exception(message);
    checks++;
}

// 処理が DisassemblyException になり、その文に expected が含まれるか（大文字と小文字は区別しない）。
void Reject(Action action, string expected) {
    try {
        action();
    } catch (DisassemblyException e) {
        Check(e.Message.Contains(expected, StringComparison.OrdinalIgnoreCase), "wrong error: " + e.Message);
        return;
    }
    throw new Exception("expected rejection: " + expected);
}

// CE-140F の SAVE M のファイル（16 バイトのヘッダーと本体）を作る。実行アドレスはなし（FF FF FF）。
byte[] Header(int origin, byte[] payload) {
    byte[] header = [0xff, 0, 6, 1, 0x10, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0, 0x0f];
    for (int i = 0; i < 3; i++) {
        header[5 + i] = (byte)(payload.Length >> (8 * i));
        header[8 + i] = (byte)(origin >> (8 * i));
    }
    return [.. header, .. payload];
}

// 逆アセンブルした ASM をアセンブルし直すと、アドレスもバイト列も元に戻るか。
void RoundTrip(byte[] bytes, int origin, InputFormat format = InputFormat.Raw) {
    byte[] file = format == InputFormat.Raw ? bytes : Header(origin, bytes);
    InputImage image = InputImage.Read(file, format, format == InputFormat.Raw ? origin : null);
    DisassemblyResult disassembled = new Disassembler().Disassemble(image);
    AssemblyResult assembled = new Assembler().AssembleText(disassembled.Source);
    Check(assembled.Origin == origin, $"origin mismatch: {assembled.Origin:X5} vs {origin:X5}");
    Check(assembled.Binary.AsSpan().SequenceEqual(bytes), $"round trip mismatch at {origin:X5}\n{disassembled.Source}");
}

// いろいろな形の命令。
byte[] known = new Assembler().AssembleText("""
ORG $B8000
MV S,$BFFF0
CALL sub
MV A,($20)
MV A,(BP+$20)
MV (PX+2),(PY+3)
MV (BP+PX),(BP+PY)
MV X,$B8100
MV A,[X++]
MV [--Y],BA
MVW ($20),[X+5]
MVP [($40)+2],($30)
MVL ($20),[X]
JRNZ again
again: JPF sub
sub: RET
""").Binary;
RoundTrip(known, 0xB8000);
RoundTrip(known, 0xB8000, InputFormat.Ce140f);

// 256 のオペコードを、どれも命令の先頭になるように、十分なオペランドのバイトを付けて並べる。
var allOpcodes = new List<byte>();
for (int op = 0; op < 256; op++) {
    allOpcodes.Add((byte)op);
    allOpcodes.AddRange([0x44, 0x23, 0x56, 0x78, 0x9a, 0xbc]);
}
RoundTrip(allOpcodes.ToArray(), 0x80000);

// 種の決まった乱数（毎回同じ）。ずれた位置からの命令、PRE の並び、途切れた命令がたくさん出る。
var random = new Random(62015);
byte[] arbitrary = new byte[32768];
random.NextBytes(arbitrary);
RoundTrip(arbitrary, 0x40000);
RoundTrip([0x03, 0x12], 0xB0000); // 途切れた JPF
RoundTrip([0x20, 0xbf, 0x21, 0xbf, 0x37], 0xB0000); // 予約のオペコードと、単独の PRE
RoundTrip([], 0xB0000);

// CE-140F のヘッダーの読み取りと、断る入力。
byte[] payload = [0, 1, 2, 3];
var ce = InputImage.Read(Header(0xB8000, payload), InputFormat.Ce140f);
Check(ce.Origin == 0xB8000 && ce.Payload.SequenceEqual(payload) && ce.Header.Length == 16, "CE header parse");
Reject(() => InputImage.Read([1, 2, 3], InputFormat.Ce140f), "shorter");
var badSignature = Header(0xB8000, payload);
badSignature[1] = 1;
Reject(() => InputImage.Read(badSignature, InputFormat.Ce140f), "header");
var badTail = Header(0xB8000, payload);
badTail[15] = 1;
Reject(() => InputImage.Read(badTail, InputFormat.Ce140f), "tail");
var badLength = Header(0xB8000, payload);
badLength[5] = 3;
Reject(() => InputImage.Read(badLength, InputFormat.Ce140f), "length");
Reject(() => InputImage.Read(payload, InputFormat.Raw), "start address");
Reject(() => InputImage.Read(payload, InputFormat.Raw, 0xffffe), "fit");
Reject(() => InputImage.Read(Header(0xffffe, payload), InputFormat.Ce140f), "fit");

// ラベル、表示の設定、ヘッダーのコメント。
var branching = new Disassembler().Disassemble(InputImage.Read([0x12, 0, 0x06], InputFormat.Raw, 0xB0000));
Check(branching.Source.Contains("LB0002:") && branching.Source.Contains("JR     LB0002"), "branch labels");
var plain = new Disassembler().Disassemble(InputImage.Read([0x12, 0], InputFormat.Raw, 0xB0000), new() {
    GenerateLabels = false,
    ShowAddresses = false,
    ShowBytes = false
});
bool hidden = !plain.Source.Contains("LB") && !plain.Source.Contains("B0000 |");
Check(hidden && plain.Source.Contains("JR     +$00"), "display options");
Check(new Disassembler().Disassemble(ce).Source.Contains("CE-140F header:"), "header comment");

// ヘッダーの実行アドレス（SAVE M "X:...",先頭,終わり,実行）：読み取って END に書き、アセンブラがヘッダーに戻すので、
// ファイル全体が元と同じになる。
{
    byte[] code = new Assembler().AssembleText("ORG $B8000\nDB 0\nstart: MV A,1\nRETF\n").Binary;
    byte[] withRun = Header(0xB8000, code);
    withRun[11] = 0x01;
    withRun[12] = 0x80;
    withRun[13] = 0x0B;
    var image = InputImage.Read(withRun, InputFormat.Ce140f);
    Check(image.RunAddress == 0xB8001, "run address read");
    Check(ce.RunAddress is null, "FF FF FF is no run address");
    string source = new Disassembler().Disassemble(image).Source;
    Check(source.Contains("LB8001:") && source.Contains("END    LB8001"), "END names the run address\n" + source);
    var again = new Assembler().AssembleText(source);
    Check(again.RunAddress == 0xB8001 && again.LoadMFile().AsSpan().SequenceEqual(withRun), "run address round trip");

    // コードの外のアドレスなら、END には数で書く。
    byte[] romRun = Header(0xB8000, code);
    romRun[11] = 0xD8;
    romRun[12] = 0xFF;
    romRun[13] = 0x0F;
    string romSource = new Disassembler().Disassemble(InputImage.Read(romRun, InputFormat.Ce140f)).Source;
    byte[] romFile = new Assembler().AssembleText(romSource).LoadMFile();
    Check(romSource.Contains("END    $FFFD8") && romFile.AsSpan().SequenceEqual(romRun), "run address outside the code");

    // 20 ビットを超える実行アドレスは断る。END にアドレスがなければ FF FF FF になる。
    byte[] wide = Header(0xB8000, code);
    wide[13] = 0x10;
    Reject(() => InputImage.Read(wide, InputFormat.Ce140f), "beyond");
    byte[] noRun = new Assembler().AssembleText("ORG $B8000\nRETF\n").LoadMFile();
    Check(noRun[11..14].SequenceEqual(new byte[] { 0xff, 0xff, 0xff }), "no END address: FF FF FF");
}

// ED と FD では、レジスタの番号 0 と 1 も BA と I になる（ほかの命令では A と IL）。
foreach (var (raw, meaning) in new (byte[], string)[] {
    ([0xfd,0x01], "MV BA, I"), ([0xfd,0x10], "MV I, BA"),
    ([0xfd,0x05], "MV BA, Y"), ([0xed,0x01], "EX BA, I") }) {
    var decoded = new Disassembler().Disassemble(InputImage.Read(raw, InputFormat.Raw, 0xe96bf));
    Check(decoded.Lines.Single().Note.Contains("decoded: " + meaning), "wide register alias meaning");
    RoundTrip(raw, 0xe96bf);
}

// 20 ビットのレジスタの即値と、JPF や外部メモリのアドレスでは、ビット 20〜23 を無視する。
foreach (var (raw, meaning) in new (byte[], string)[] {
    ([0x0d,0xff,0xff,0xff], "MV Y, $FFFFF"),
    ([0x03,0xff,0xff,0xff], "JPF $FFFFF"),
    ([0x8c,0xff,0xff,0xff], "MV X, [$FFFFF]") }) {
    var decoded = new Disassembler().Disassemble(InputImage.Read(raw, InputFormat.Raw, 0xfa649));
    Check(decoded.Lines.Single().Note.Contains("decoded: " + meaning), "20-bit address mask meaning");
    RoundTrip(raw, 0xfa649);
}

// 保存：既定の出力先に置き換えてよいのは、ないファイルか、この逆アセンブラが書いたもの。置き換える前のファイルは .bak に残す。
string temp = Path.Combine(Path.GetTempPath(), "e500dasm-test-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temp);
try {
    string asm = Path.Combine(temp, "hello.asm");
    Check(Disassembler.MayReplace(asm), "missing file may be replaced");
    Disassembler.Save(asm, branching.Source);
    Check(File.ReadAllText(asm) == branching.Source && !File.Exists(asm + ".bak"), "first save has no backup");
    File.AppendAllText(asm, "; my note\n");
    Check(Disassembler.MayReplace(asm), "generated file may be replaced");
    Disassembler.Save(asm, plain.Source);
    Check(File.ReadAllText(asm + ".bak").EndsWith("; my note\n") && File.ReadAllText(asm) == plain.Source, "backup keeps notes");
    File.WriteAllText(asm, "\uFEFF" + branching.Source);
    Check(Disassembler.MayReplace(asm), "generated file saved with a BOM may be replaced");
    File.WriteAllText(asm, "        ORG $B8000\n");
    Check(!Disassembler.MayReplace(asm), "hand-written source is kept");
    Check(Directory.GetFiles(temp).Length == 2, "no temporary files left");

    // 読み取り専用の出力先には書かず、前の .bak も変えない。印を外せば次の保存は通る（.bak に印が残っていても）。
    File.WriteAllText(asm + ".bak", "old backup\n");
    File.SetAttributes(asm + ".bak", FileAttributes.ReadOnly);
    File.SetAttributes(asm, FileAttributes.ReadOnly);
    try {
        Disassembler.Save(asm, plain.Source);
        throw new Exception("read-only output was replaced");
    } catch (IOException e) {
        Check(e.Message.Contains(asm) && File.ReadAllText(asm + ".bak") == "old backup\n", "read-only output: " + e.Message);
    }
    File.SetAttributes(asm, FileAttributes.Normal);
    Disassembler.Save(asm, plain.Source);
    bool backupWritable = !File.GetAttributes(asm + ".bak").HasFlag(FileAttributes.ReadOnly);
    Check(File.ReadAllText(asm) == plain.Source && backupWritable, "save after clearing read-only");
    Check(Directory.GetFiles(temp).Length == 2, "no temporary files left after a failed save");
} finally {
    Directory.Delete(temp, true);
}

Console.WriteLine($"PASS: {checks} checks");
