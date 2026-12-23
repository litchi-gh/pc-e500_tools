// アセンブラの本体：行の解釈、INCLUDE、値が決まるまでのパスの繰り返し、疑似命令、出力の形（bin、hex、ce140f、リスト、シンボル）。
using System.Text;
using System.Text.RegularExpressions;

namespace E500Assembler;

/// <summary>ソースの 1 行。エラーの位置とリストに使う。</summary>
/// <param name="File">ファイルのフルパス（<see cref="Assembler.AssembleText"/> では渡した名前）。</param>
/// <param name="Number">行番号（1 から）。</param>
/// <param name="Text">元の行（コメントを含む。改行は含まない）。</param>
public sealed record SourceLine(string File, int Number, string Text);

/// <summary>リストの 1 行：ソースの 1 行と、そこから出たバイト。</summary>
/// <param name="Source">ソースの行。</param>
/// <param name="Address">行のアドレス（<c>ORG</c> の行は変わった後のアドレス）。</param>
/// <param name="Bytes">機械語かデータ（何も出さない行は長さ 0）。</param>
public sealed record ListingLine(SourceLine Source, int Address, byte[] Bytes);

/// <summary>アセンブルの結果。</summary>
/// <param name="Origin"><paramref name="Binary"/> の先頭のアドレス（バイトを出す行がなければ、最後のアドレス）。</param>
/// <param name="Binary">いちばん小さいアドレスから大きいアドレスまでの 1 枚のイメージ。途中の空きは <see cref="AssemblerOptions.Fill"/>。</param>
/// <param name="Symbols">ラベルと定数の値（名前の大文字と小文字は区別しない）。</param>
/// <param name="Listing">ソースの行の順のリスト。</param>
public sealed record AssemblyResult(
    int Origin,
    byte[] Binary,
    IReadOnlyDictionary<string, long> Symbols,
    IReadOnlyList<ListingLine> Listing)
{
    /// <summary>読んだファイルのフルパス（ソース、<c>INCLUDE</c>、<c>INCBIN</c>）。出力で上書きしないために使う。</summary>
    public IReadOnlyList<string> InputFiles { get; init; } = [];

    /// <summary>実行を始めるアドレス（<c>END アドレス</c> の値）。<c>END</c> にアドレスがなければ null。</summary>
    public int? RunAddress {
        get; init;
    }

    /// <summary>CE-140F の <c>LOAD M</c> が読むファイルを作る（<c>SAVE M</c> が書くのと同じ形）。</summary>
    /// <remarks>
    /// 16 バイトのヘッダー（印、長さ、アドレス、実行アドレス、終わりの 00 0F）の後ろに本体が続く。
    /// 実行アドレスがないときは FF FF FF で、<c>SAVE M "X:...",先頭,終わり</c> と 4 つ目を省いたときと同じ。
    /// </remarks>
    /// <returns>ファイルの中身。</returns>
    /// <exception cref="AssemblyException">プログラムが FFFFFh を超える。</exception>
    public byte[] LoadMFile() {
        if (Origin + Binary.Length > 0x100000)
            throw new AssemblyException("The program runs past FFFFFh");
        int length = Binary.Length;
        int run = RunAddress ?? 0xFFFFFF;
        return [
            0xFF, 0x00, 0x06, 0x01, 0x10,
            (byte)length, (byte)(length >> 8), (byte)(length >> 16),
            (byte)Origin, (byte)(Origin >> 8), (byte)(Origin >> 16),
            (byte)run, (byte)(run >> 8), (byte)(run >> 16),
            0x00, 0x0F,
            .. Binary
        ];
    }

    /// <summary>Intel HEX の文字列にする。</summary>
    /// <remarks>16 バイトごとに種類 00 の記録を出し、64 KB ごとに種類 04（アドレスの上位 16 ビット）を入れる。1 つの記録は 64 KB の境目をまたがない。</remarks>
    /// <returns>改行で終わる文字列。最後は種類 01（終わり）の記録。</returns>
    public string IntelHex() {
        const int BytesPerRecord = 16;
        const int DataRecord = 0, EndRecord = 1, UpperAddressRecord = 4;
        var output = new StringBuilder();

        // 記録 1 つ：「:」の後ろに、長さ、アドレスの下位 16 ビット、種類、データ、検査和（すべて足すと 0 になる値）。
        static string Record(int address, int type, byte[] data) {
            byte[] record = [(byte)data.Length, (byte)(address >> 8), (byte)address, (byte)type, .. data];
            return ":" + Convert.ToHexString(record) + ((byte)-record.Sum(x => x)).ToString("X2");
        }

        int bank = -1;
        for (int offset = 0; offset < Binary.Length;) {
            int address = Origin + offset;
            if ((address >> 16) != bank) {
                bank = address >> 16;
                output.AppendLine(Record(0, UpperAddressRecord, [(byte)(bank >> 8), (byte)bank]));
            }
            int toBankEnd = 0x10000 - (address & 0xffff);
            int size = Math.Min(BytesPerRecord, Math.Min(Binary.Length - offset, toBankEnd));
            output.AppendLine(Record(address & 0xffff, DataRecord, Binary[offset..(offset + size)]));
            offset += size;
        }
        output.AppendLine(Record(0, EndRecord, []));
        return output.ToString();
    }

    /// <summary>リスト（アドレス、機械語、ソース）の文字列にする。</summary>
    /// <remarks>1 行に 8 バイトまで出し、続きは次の行に出す。公開しても PC のフォルダの名前が出ないように、ソースの欄はファイル名だけにする。</remarks>
    /// <returns>見出しの付いたリスト。</returns>
    public string ListingText() {
        const int BytesPerRow = 8;
        var output = new StringBuilder().AppendLine("Address  Machine code              Source");
        foreach (var line in Listing) {
            string source = $"{Path.GetFileName(line.Source.File)}({line.Source.Number}): {line.Source.Text}";
            if (line.Bytes.Length == 0)
                output.AppendLine($"{line.Address:X5}                            {source}");
            for (int i = 0; i < line.Bytes.Length; i += BytesPerRow) {
                string data = string.Join(" ", line.Bytes.Skip(i).Take(BytesPerRow).Select(x => x.ToString("X2")));
                output.AppendLine($"{line.Address + i:X5}    {data,-23}   {(i == 0 ? source : "")}");
            }
        }
        return output.ToString();
    }

    /// <summary>シンボルの表を <c>名前 EQU $値</c> の形にする（名前の順）。</summary>
    /// <returns>改行で終わる文字列。</returns>
    public string SymbolText() {
        var lines = Symbols
            .OrderBy(x => x.Key, StringComparer.OrdinalIgnoreCase)
            .Select(x => $"{x.Key} EQU ${x.Value:X}");
        return string.Join(Environment.NewLine, lines) + Environment.NewLine;
    }
}

/// <summary>アセンブルの設定。</summary>
public sealed class AssemblerOptions
{
    /// <summary>最初のアドレス（00000h〜FFFFFh）。ソースの <c>ORG</c> があればそちらに変わる。</summary>
    public int Origin {
        get; init;
    }

    /// <summary>イメージの空きと、値を書かない <c>DS</c>・<c>ALIGN</c> を埋める値。</summary>
    public byte Fill {
        get; init;
    }

    /// <summary>ソースの文字コード。既定は UTF-8 で、読めないバイトがあれば例外になる。</summary>
    public Encoding SourceEncoding { get; init; } = new UTF8Encoding(false, true);

    /// <summary><c>INCLUDE</c> と <c>INCBIN</c> のファイルを、ソースと同じフォルダの次に探すフォルダ（順に見る）。</summary>
    public IReadOnlyList<string> IncludeDirectories { get; init; } = [];

    /// <summary>はじめから決まっている定数（コマンドラインの <c>-D</c>）。</summary>
    public IReadOnlyDictionary<string, long> Defines { get; init; } = new Dictionary<string, long>();
}

/// <summary>SC62015 のクロスアセンブラ。</summary>
/// <remarks>
/// 後ろで定義した名前を <c>ORG</c> や <c>DS</c> にも使えるように、配置が変わらなくなるまでパスを繰り返す。
/// その間は決まらない名前を 0 とし、最後の厳密なパスで未定義、範囲、64 KB の境目を調べる。状態は持たない。
/// </remarks>
public sealed class Assembler
{
    /// <summary>解釈した 1 行。</summary>
    /// <param name="Source">元の行。</param>
    /// <param name="Label">ラベル（なければ null）。<c>EQU</c> では定数の名前。</param>
    /// <param name="Op">大文字にした命令か疑似命令（ラベルだけの行や空の行は空文字列）。</param>
    /// <param name="Args">オペランドの文字列。式はまだ計算していない。</param>
    private sealed record Statement(SourceLine Source, string? Label, string Op, string[] Args);

    /// <summary>ファイル名の比べ方。Windows と macOS の標準のファイルシステムは大文字と小文字を区別しないが、Linux は区別する。</summary>
    private static readonly StringComparer FileNames =
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparer.OrdinalIgnoreCase
            : StringComparer.Ordinal;

    /// <summary>疑似命令の名前。先頭に <c>.</c> を付けてもよい（<c>.DB</c>）のは、この表にあるものだけ。</summary>
    private static readonly HashSet<string> Directives = new(StringComparer.OrdinalIgnoreCase) {
        "ORG", "EQU",
        "DB", "DEFB", "BYTE", "DW", "DEFW", "WORD", "DP",
        "DS", "DEFS", "SPACE", "ALIGN",
        "INCLUDE", "INCBIN",
        "END", "ASSERT"
    };

    /// <summary>アドレス空間の大きさ（20 ビット、1 MB）。</summary>
    private const int AddressSpace = 0x100000;

    /// <summary>セグメントの大きさ。命令は 64 KB の境目をまたげない。</summary>
    private const int SegmentSize = 0x10000;

    /// <summary>緩いパスの上限。これだけ繰り返しても配置が変わり続ければ、決まらないとみなす。</summary>
    private const int MaxLoosePasses = 64;

    /// <summary><c>INCLUDE</c> の深さの上限（最初のファイルを含む）。</summary>
    private const int MaxIncludeDepth = 64;

    /// <summary>名前を使わない式を計算する（コマンドラインの値に使う）。</summary>
    /// <param name="text">式。<c>$</c> は 0 になる。</param>
    /// <returns>式の値。</returns>
    /// <exception cref="AssemblyException">書き方の誤り、または名前がある。</exception>
    public static long EvaluateExpression(string text) => EvaluateWithoutNames(text, 0);

    /// <summary>名前を使わない式を計算する。</summary>
    /// <param name="text">式。</param>
    /// <param name="address"><c>$</c> と <c>*</c> の値。</param>
    /// <returns>式の値。</returns>
    /// <exception cref="AssemblyException">書き方の誤り、または名前がある。</exception>
    private static long EvaluateWithoutNames(string text, int address) =>
        new Expression(text, name => throw new AssemblyException($"Unknown symbol: {name}"), address).Evaluate();

    /// <summary>コマンドラインのアドレスを読む。いつも 16 進とみなす。</summary>
    /// <param name="text"><c>B8000</c>、<c>$B8000</c>、<c>&amp;B8000</c>、<c>&amp;HB8000</c>、<c>0xB8000</c>、<c>0B8000h</c> のどれか（<c>_</c> は無視する）。</param>
    /// <returns>値。8 桁まで読むので、20 ビットに収まるかは呼び出し側で調べる。</returns>
    /// <exception cref="AssemblyException">16 進の数でない、または長すぎる。</exception>
    public static int ParseAddress(string text) {
        string digits = text.Trim().Replace("_", "");
        if (digits.StartsWith("&H", StringComparison.OrdinalIgnoreCase))
            digits = digits[2..];
        else if (digits.StartsWith('$') || digits.StartsWith('&'))
            digits = digits[1..];
        else if (digits.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            digits = digits[2..];
        else if (digits.EndsWith('h') || digits.EndsWith('H'))
            digits = digits[..^1];
        if (!digits.All(Uri.IsHexDigit))
            throw new AssemblyException($"Invalid address: {text}");
        try {
            return Convert.ToInt32(digits, 16);
        } catch (Exception e) when (e is FormatException or OverflowException or ArgumentException) {
            throw new AssemblyException($"Invalid address: {text}");
        }
    }

    /// <summary>1 命令だけを機械語にする。パスは行わず、値の範囲も調べる。</summary>
    /// <param name="mnemonic">ニーモニック（大文字と小文字は問わない）。</param>
    /// <param name="operands">オペランド。式は使えるが、名前は使えない。</param>
    /// <param name="address">命令を置くアドレス（00000h〜FFFFFh）。相対分岐の距離と境目の検査に使う。</param>
    /// <returns>機械語（PRE を含む）。</returns>
    /// <exception cref="AssemblyException">命令にできない、値が入らない、64 KB の境目をまたぐ。</exception>
    public static byte[] EncodeInstruction(string mnemonic, string[] operands, int address = 0) {
        if (address is < 0 or >= AddressSpace)
            throw new AssemblyException("Address must be 00000h..FFFFFh");
        var encoder = new InstructionEncoder(text => EvaluateWithoutNames(text, address), address, true);
        byte[] bytes = encoder.Encode(mnemonic, operands);
        if ((address & 0xffff) + bytes.Length > SegmentSize)
            throw new AssemblyException("Instruction crosses a 64 KiB segment boundary");
        return bytes;
    }

    /// <summary>ラベルや定数の名前として使えるか（英字、<c>_</c>、<c>.</c> で始まり、数字も続けられる）。</summary>
    /// <param name="s">調べる文字列。</param>
    /// <returns>使えれば true。</returns>
    private static bool Name(string s) => Regex.IsMatch(s, @"^[A-Za-z_\.][A-Za-z_0-9\.]*$");

    /// <summary>1 行をラベル、命令、オペランドに分ける。式の中身は見ない。</summary>
    /// <param name="line">ソースの行。</param>
    /// <returns>解釈した行。空の行やコメントだけの行は <c>Op</c> が空文字列になる。</returns>
    /// <exception cref="AssemblyException">引用符や括弧が閉じない、空のオペランドがある。</exception>
    private static Statement Parse(SourceLine line) {
        string rest = Syntax.StripComment(line.Text).Trim();
        string? label = null;

        // 「名前:」ならラベルにして残りを続ける。「名前 EQU 式」と「名前 = 式」は、式の全体が 1 つのオペランドになる。
        var match = Regex.Match(rest, @"^([A-Za-z_\.][A-Za-z_0-9\.]*)\s*:");
        if (match.Success) {
            label = match.Groups[1].Value;
            rest = rest[match.Length..].Trim();
        } else {
            match = Regex.Match(
                rest,
                @"^([A-Za-z_\.][A-Za-z_0-9\.]*)\s+(?:\.?EQU\b|=)\s*(.*)$",
                RegexOptions.IgnoreCase);
            if (match.Success)
                return new(line, match.Groups[1].Value, "EQU", [match.Groups[2].Value]);
        }
        if (rest.Length == 0)
            return new(line, label, "", []);

        // 最初の空白までが命令、残りがオペランド。
        int end = 0;
        while (end < rest.Length && !char.IsWhiteSpace(rest[end]))
            end++;
        string op = rest[..end].ToUpperInvariant();
        if (op.StartsWith('.') && Directives.Contains(op[1..]))
            op = op[1..];
        return new(line, label, op, Syntax.Split(rest[end..]));
    }

    /// <summary>ファイルをアセンブルする。</summary>
    /// <param name="path">ソースのファイル。</param>
    /// <param name="options">設定（null なら既定）。</param>
    /// <returns>結果。</returns>
    /// <exception cref="AssemblyException">ソースの誤り。メッセージは <c>ファイル(行): error: 理由</c>。</exception>
    /// <exception cref="IOException">ソースのファイルを開けない。</exception>
    public AssemblyResult AssembleFile(string path, AssemblerOptions? options = null) {
        options ??= new();
        var statements = new List<Statement>();
        // active は読んでいる途中のファイル（INCLUDE の再帰を見つける）、inputFiles は読んだすべてのファイル。
        var active = new HashSet<string>(FileNames);
        var inputFiles = new HashSet<string>(FileNames);
        bool ended = false;

        // ファイルを 1 つ読み、行を statements に足す。END の後ろの行は、読んでいるすべてのファイルで捨てる。
        void Read(string file) {
            file = Path.GetFullPath(file);
            inputFiles.Add(file);
            if (active.Contains(file))
                throw new AssemblyException($"Recursive INCLUDE: {file}");
            if (active.Count >= MaxIncludeDepth)
                throw new AssemblyException($"INCLUDE nested deeper than {MaxIncludeDepth}: {file}");
            active.Add(file);
            try {
                // END の後ろは読まないので、読めないバイトは、その行まで来たときだけエラーにする。
                // ReadLines はまとめて読むので、読めないバイトの行は、先にファイル全体から数えておく。
                byte[] bytes = File.ReadAllBytes(file);
                // ReadLines は BOM があれば指定より BOM の文字コードで読むので、確かめるのも同じ文字コードにする。
                // UTF-16、UTF-32 の BOM のファイルは確かめない（ReadLines が読めない所を置き換える）。
                var head = bytes.AsSpan();
                Encoding? strict = head.StartsWith((byte[])[0xEF, 0xBB, 0xBF]) ? new UTF8Encoding(false, true)
                    : head.StartsWith((byte[])[0xFF, 0xFE]) || head.StartsWith((byte[])[0xFE, 0xFF])
                        || head.StartsWith((byte[])[0x00, 0x00, 0xFE, 0xFF]) ? null
                    : options.SourceEncoding;
                DecoderFallbackException? bad = null;
                int badLine = 0;
                try {
                    strict?.GetString(bytes);
                } catch (DecoderFallbackException e) {
                    bad = e;
                    // ReadLines と同じく、LF、CR LF、CR だけの 3 つを行の終わりとして数える。
                    badLine = 1;
                    for (int i = 0; i < Math.Clamp(e.Index, 0, bytes.Length); i++) {
                        if (bytes[i] == '\n' || bytes[i] == '\r' && (i + 1 == bytes.Length || bytes[i + 1] != '\n'))
                            badLine++;
                    }
                }
                var loose = (Encoding)options.SourceEncoding.Clone();
                loose.DecoderFallback = DecoderFallback.ReplacementFallback;

                int number = 0;
                foreach (string text in File.ReadLines(file, loose)) {
                    if (ended)
                        break;
                    var source = new SourceLine(file, ++number, text);
                    if (number == badLine)
                        throw At(source,
                            $"Cannot read the source as {strict!.WebName} ({bad!.Message}); set the encoding with --encoding");
                    try {
                        Add(Parse(source), file);
                    } catch (Exception e) when (e is AssemblyException or IOException) {
                        throw At(source, e.Message);
                    }
                }
            } finally {
                active.Remove(file);
            }
        }

        // 行を 1 つ足す。INCLUDE なら、その場でファイルを読む。
        void Add(Statement statement, string file) {
            if (statement.Op != "INCLUDE") {
                statements.Add(statement);
                if (statement.Op == "END")
                    ended = true;
                return;
            }
            RequireCount(statement, 1);
            if (statement.Label != null)
                throw new AssemblyException("INCLUDE cannot have a label");
            Read(FindFile(Syntax.String(statement.Args[0]), file, options));
        }

        Read(path);
        var result = Assemble(statements, options);
        return result with {
            InputFiles = result.InputFiles.Concat(inputFiles).Distinct(FileNames).ToArray()
        };
    }

    /// <summary>文字列をアセンブルする。<c>INCLUDE</c> は使えない。</summary>
    /// <param name="text">ソース（改行は CR LF、LF、CR のどれでもよい）。</param>
    /// <param name="options">設定（null なら既定）。</param>
    /// <param name="fileName">エラーとリストに出す名前。</param>
    /// <returns>結果。</returns>
    /// <exception cref="AssemblyException">ソースの誤り。</exception>
    public AssemblyResult AssembleText(string text, AssemblerOptions? options = null, string fileName = "<input>") {
        var statements = new List<Statement>();
        int number = 0;
        foreach (string line in text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n')) {
            var source = new SourceLine(fileName, ++number, line);
            try {
                var statement = Parse(source);
                statements.Add(statement);
                if (statement.Op == "END")
                    break;
            } catch (AssemblyException e) {
                throw At(source, e.Message);
            }
        }
        return Assemble(statements, options ?? new());
    }

    /// <summary>エラーに行の位置を付ける。</summary>
    /// <param name="line">誤りのある行。</param>
    /// <param name="message">理由。</param>
    /// <returns>投げる例外。<c>INCLUDE</c> の中の誤りは、外側の行の位置も重ねて付くので経路が分かる。</returns>
    private static AssemblyException At(SourceLine line, string message) =>
        new($"{line.File}({line.Number}): error: {message}");

    /// <summary>オペランドの数を確かめる。</summary>
    /// <param name="statement">調べる行。</param>
    /// <param name="min">いちばん少ない数。</param>
    /// <param name="max">いちばん多い数（null なら <paramref name="min"/> とちょうど同じ数）。</param>
    /// <exception cref="AssemblyException">数が合わない。</exception>
    private static void RequireCount(Statement statement, int min, int? max = null) {
        if (statement.Args.Length < min || statement.Args.Length > (max ?? min)) {
            string count = max == null ? min.ToString() : $"{min}..{max}";
            throw new AssemblyException($"{statement.Op} requires {count} operand(s)");
        }
    }

    /// <summary><c>INCLUDE</c> と <c>INCBIN</c> のファイルを探す。書いたファイルと同じフォルダ、設定のフォルダの順に見る。</summary>
    /// <param name="path">ソースに書いてあるパス。</param>
    /// <param name="source">それを書いたファイル。</param>
    /// <param name="options">探すフォルダを持つ設定。</param>
    /// <returns>見つかったファイルのフルパス。</returns>
    /// <exception cref="AssemblyException">どこにもない。</exception>
    private static string FindFile(string path, string source, AssemblerOptions options) {
        // Windows で書いたソースの "inc\\defs.inc" も、ほかの OS で開けるようにする。
        if (Path.DirectorySeparatorChar == '/')
            path = path.Replace('\\', '/');
        var candidates = new[] { Path.Combine(Path.GetDirectoryName(source) ?? ".", path) }
            .Concat(options.IncludeDirectories.Select(folder => Path.Combine(folder, path)));
        if (candidates.FirstOrDefault(File.Exists) is string result)
            return Path.GetFullPath(result);
        throw new AssemblyException($"File not found: {path}");
    }

    /// <summary>定数（<c>EQU</c>）の計算に、まだ計算していない別の定数が要るときに投げる。</summary>
    /// <param name="name">先に計算する定数の名前。</param>
    private sealed class NeededException(string name) : Exception
    {
        /// <summary>先に計算する定数の名前。</summary>
        public string Name => name;
    }

    /// <summary>解釈した行から機械語を作る。</summary>
    /// <param name="statements"><c>INCLUDE</c> を展開した、ソースの順の行。</param>
    /// <param name="options">設定。</param>
    /// <returns>結果。<c>InputFiles</c> には <c>INCBIN</c> のファイルだけが入る。</returns>
    /// <exception cref="AssemblyException">ソースの誤り、または配置が決まらない。</exception>
    private static AssemblyResult Assemble(List<Statement> statements, AssemblerOptions options) {
        if (options.Origin is < 0 or >= AddressSpace)
            throw new AssemblyException("Origin must be 00000h..FFFFFh");
        CheckNames(statements, options);
        var labels = statements
            .Where(s => s.Label != null && s.Op != "EQU")
            .Select(s => s.Label!)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        // INCBIN の中身は最初のパスで 1 度だけ読み、後のパスで使い回す。
        var binaryFiles = new Dictionary<Statement, byte[]>();
        var binaryPaths = new HashSet<string>(FileNames);

        // 配置が前のパスと同じになるまで緩いパスを繰り返し、最後に厳密なパスを 1 回行う。
        var previous = new Dictionary<string, long>(options.Defines, StringComparer.OrdinalIgnoreCase);
        var previousLayout = Array.Empty<(int Address, int Length)>();
        bool strict = false;
        Pass pass;
        for (int count = 1; ; count++) {
            pass = new Pass(statements, options, labels, binaryFiles, binaryPaths, previous, previousLayout, strict);
            pass.Run();
            bool same = pass.SameAsPrevious();
            if (strict) {
                if (!same)
                    throw new AssemblyException("Assembly layout changed during final pass");
                break;
            }
            if (!same && count == MaxLoosePasses)
                throw new AssemblyException("Assembly layout did not converge (cyclic EQU/ORG or unstable allocation)");

            // 配置が変わらなくなっても未定義の名前は残りうるので、厳密なパスをもう 1 回行って知らせる。
            strict = same;
            previous = pass.Symbols;
            previousLayout = pass.Layout.ToArray();
        }

        var (origin, binary) = BuildImage(pass.Listing, pass.EndAddress, options.Fill);
        return new(origin, binary, pass.Symbols, pass.Listing) {
            InputFiles = binaryPaths.ToArray(),
            RunAddress = pass.RunAddress
        };
    }

    /// <summary>名前の書き方と重複、<c>EQU</c> の名前の有無を、パスの前に確かめる。</summary>
    /// <param name="statements">すべての行。</param>
    /// <param name="options">はじめから決まっている定数を持つ設定。</param>
    /// <exception cref="AssemblyException">使えない名前、重なった名前、名前のない <c>EQU</c>。</exception>
    private static void CheckNames(List<Statement> statements, AssemblerOptions options) {
        var knownNames = new HashSet<string>(options.Defines.Keys, StringComparer.OrdinalIgnoreCase);
        foreach (string name in knownNames) {
            if (!Name(name))
                throw new AssemblyException($"Invalid symbol: {name}");
        }
        foreach (var statement in statements) {
            if (statement.Label != null && !knownNames.Add(statement.Label))
                throw At(statement.Source, $"Duplicate symbol: {statement.Label}");
            if (statement.Op == "EQU" && statement.Label == null)
                throw At(statement.Source, "EQU requires a label");
        }
    }

    /// <summary>すべての行のバイトを、いちばん小さいアドレスから大きいアドレスまでの 1 枚に置く。</summary>
    /// <param name="listing">行とバイト。</param>
    /// <param name="endAddress">最後の行の後ろのアドレス（バイトを出す行がないときの先頭に使う）。</param>
    /// <param name="fill">空きを埋める値。</param>
    /// <returns>先頭のアドレスと、イメージ。</returns>
    /// <exception cref="AssemblyException">同じアドレスに 2 回書いた（値が同じでも）。</exception>
    private static (int Origin, byte[] Binary) BuildImage(List<ListingLine> listing, int endAddress, byte fill) {
        var emitted = listing.Where(x => x.Bytes.Length != 0).ToArray();
        int origin = emitted.Length == 0 ? endAddress : emitted.Min(x => x.Address);
        int imageEnd = emitted.Length == 0 ? origin : emitted.Max(x => x.Address + x.Bytes.Length);
        var binary = new byte[imageEnd - origin];
        Array.Fill(binary, fill);
        var occupied = new bool[binary.Length];
        foreach (var line in emitted) {
            for (int i = 0; i < line.Bytes.Length; i++) {
                int index = line.Address + i - origin;
                if (occupied[index])
                    throw At(line.Source, $"Overlapping output at {line.Address + i:X5}h");
                occupied[index] = true;
                binary[index] = line.Bytes[i];
            }
        }
        return (origin, binary);
    }

    /// <summary>すべての行を前から 1 度処理する、1 回のパス。</summary>
    /// <remarks>
    /// 緩いパスでは、決まらない名前と範囲の外の値を知らせず、仮の値で続ける。後ろの名前を使うソースでは、途中のパスで必ず起きるから。
    /// 命令の形やオペランドの数の誤りは、長さが決まらないので、どのパスでもすぐに知らせる。
    /// </remarks>
    /// <param name="statements">すべての行。</param>
    /// <param name="options">設定。</param>
    /// <param name="labels">ラベルの名前（定数は含まない）。</param>
    /// <param name="binaryFiles">読んだ <c>INCBIN</c> の中身（行ごと。まだ読んでいなければ足す）。</param>
    /// <param name="binaryPaths">読んだ <c>INCBIN</c> のファイルのフルパス（読んだときに足す）。</param>
    /// <param name="previous">前のパスの終わりの名前の値。</param>
    /// <param name="previousLayout">前のパスの、行ごとのアドレスと長さ（最初のパスでは空）。</param>
    /// <param name="strict">厳密なパスか。</param>
    private sealed class Pass(
        List<Statement> statements,
        AssemblerOptions options,
        HashSet<string> labels,
        Dictionary<Statement, byte[]> binaryFiles,
        HashSet<string> binaryPaths,
        Dictionary<string, long> previous,
        (int Address, int Length)[] previousLayout,
        bool strict)
    {
        /// <summary>このパスで決まった名前の値。</summary>
        private readonly Dictionary<string, long> symbols = new(options.Defines, StringComparer.OrdinalIgnoreCase);

        /// <summary>このパスの、行ごとのアドレスと長さ。</summary>
        private readonly List<(int Address, int Length)> layout = [];

        /// <summary>このパスのリスト。</summary>
        private readonly List<ListingLine> listing = [];

        /// <summary>今の行のアドレス。</summary>
        private int pc = options.Origin;

        /// <summary><c>END</c> に書いた実行アドレス。</summary>
        private int? run;

        /// <summary>定数（<c>EQU</c>）の名前ごとの行と、その番号（<c>previousLayout</c> を引くのに使う）。</summary>
        private readonly Dictionary<string, (Statement Statement, int Index)> equs = statements
            .Select((statement, index) => (Statement: statement, Index: index))
            .Where(x => x.Statement.Op == "EQU" && x.Statement.Label != null)
            .ToDictionary(x => x.Statement.Label!, StringComparer.OrdinalIgnoreCase);

        /// <summary>厳密なパスで計算の済んだ定数の値。</summary>
        private readonly Dictionary<string, long> equValues = new(StringComparer.OrdinalIgnoreCase);

        /// <summary>このパスで決まった名前の値。</summary>
        public Dictionary<string, long> Symbols => symbols;

        /// <summary>このパスの、行ごとのアドレスと長さ。</summary>
        public List<(int Address, int Length)> Layout => layout;

        /// <summary>このパスのリスト。</summary>
        public List<ListingLine> Listing => listing;

        /// <summary>最後の行の後ろのアドレス。</summary>
        public int EndAddress => pc;

        /// <summary><c>END</c> に書いた実行アドレス。なければ null。</summary>
        public int? RunAddress => run;

        /// <summary>すべての行を処理する。</summary>
        /// <exception cref="AssemblyException">ソースの誤り（行の位置が付く）。</exception>
        public void Run() {
            foreach (var statement in statements) {
                try {
                    Process(statement);
                } catch (Exception e) when (e is AssemblyException or OverflowException or DivideByZeroException
                    or IOException or UnauthorizedAccessException) {
                    throw At(statement.Source, e.Message);
                }
            }
        }

        /// <summary>配置と名前の値が、前のパスとすべて同じか。</summary>
        /// <returns>同じなら true。</returns>
        public bool SameAsPrevious() =>
            previousLayout.SequenceEqual(layout)
            && previous.Count == symbols.Count
            && previous.All(x => symbols.TryGetValue(x.Key, out long value) && value == x.Value);

        /// <summary>1 行を処理し、リストと配置に足して、アドレスを進める。</summary>
        /// <param name="s">行。</param>
        /// <exception cref="AssemblyException">疑似命令か命令の誤り。</exception>
        private void Process(Statement s) {
            if (s.Label != null && s.Op != "EQU")
                symbols[s.Label] = pc;

            byte[] data = [];
            switch (s.Op) {
                case "":
                    break;
                case "EQU":
                    RequireCount(s, 1);
                    symbols[s.Label!] = Eval(s.Args[0]);
                    break;
                case "ORG":
                    RequireCount(s, 1);
                    pc = Range(s.Args[0], 0, AddressSpace - 1);
                    break;
                case "DB":
                case "DEFB":
                case "BYTE":
                case "DW":
                case "DEFW":
                case "WORD":
                case "DP":
                    data = Data(s);
                    break;
                case "DS":
                case "DEFS":
                case "SPACE":
                case "ALIGN":
                    data = Space(s);
                    break;
                case "INCBIN":
                    data = IncludedBytes(s);
                    break;
                case "ASSERT":
                    RequireCount(s, 1);
                    if (Eval(s.Args[0]) == 0 && strict)
                        throw new AssemblyException("ASSERT failed");
                    break;
                case "END":
                    RequireCount(s, 0, 1);
                    if (s.Args.Length == 1)
                        run = Range(s.Args[0], 0, AddressSpace - 1);
                    break;
                case "INCLUDE":
                    throw new AssemblyException("INCLUDE requires AssembleFile");
                default:
                    data = new InstructionEncoder(Eval, pc, strict, LowLabel).Encode(s.Op, s.Args);
                    if (strict && (pc & 0xffff) + data.Length > SegmentSize)
                        throw new AssemblyException("Instruction crosses a 64 KiB segment boundary");
                    break;
            }

            // 厳密なパスの前は配置が仮のもので、しばらく 1 MB を超えることがある。
            if ((long)pc + data.Length > (strict ? AddressSpace : 2 * AddressSpace))
                throw new AssemblyException("Output exceeds 20-bit address space");
            listing.Add(new(s.Source, pc, data));
            layout.Add((pc, data.Length));
            pc += data.Length;
        }

        /// <summary><c>DB</c>、<c>DW</c>、<c>DP</c>（1、2、3 バイト）とその別名のバイト列を作る。</summary>
        /// <param name="s">行。</param>
        /// <returns>値ごとに下位から並べたバイト列。</returns>
        /// <exception cref="AssemblyException">オペランドがない、値が幅に入らない、<c>DB</c> 以外の文字列。</exception>
        private byte[] Data(Statement s) {
            if (s.Args.Length == 0)
                throw new AssemblyException($"{s.Op} requires data");
            int width = s.Op switch {
                "DW" or "DEFW" or "WORD" => 2,
                "DP" => 3,
                _ => 1
            };
            var values = new List<byte>();
            foreach (string arg in s.Args) {
                if (arg.StartsWith('"')) {
                    if (width != 1)
                        throw new AssemblyException("Strings are only valid in DB");
                    foreach (char c in Syntax.Bytes(arg))
                        values.Add((byte)c);
                } else {
                    // 符号付きの下限から符号なしの上限まで受ける（DB なら -128〜255）。
                    int value = Range(arg, -(1 << (width * 8 - 1)), (1 << (width * 8)) - 1);
                    for (int i = 0; i < width; i++)
                        values.Add((byte)(value >> (8 * i)));
                }
            }
            return values.ToArray();
        }

        /// <summary><c>DS</c> とその別名、<c>ALIGN</c> の空きを作る。</summary>
        /// <param name="s">行。1 つ目のオペランドが長さ（<c>ALIGN</c> では、アドレスをそろえる数）、2 つ目が埋める値。</param>
        /// <returns>埋める値の並び。</returns>
        /// <exception cref="AssemblyException">オペランドの数か、値の範囲が違う。</exception>
        private byte[] Space(Statement s) {
            RequireCount(s, 1, 2);
            int count = Range(s.Args[0], s.Op == "ALIGN" ? 1 : 0, AddressSpace);
            if (s.Op == "ALIGN")
                count = (count - pc % count) % count;
            byte fill = s.Args.Length == 2 ? (byte)Range(s.Args[1], 0, 255) : options.Fill;
            var data = new byte[count];
            if (fill != 0)
                Array.Fill(data, fill);
            return data;
        }

        /// <summary><c>INCBIN</c> のファイルの一部を取り出す。</summary>
        /// <param name="s">行。オペランドは、ファイル名、始まりの位置（省けば 0）、長さ（省けば終わりまで）。</param>
        /// <returns>取り出したバイト列。</returns>
        /// <exception cref="AssemblyException">ファイルがない、位置か長さがファイルの外。</exception>
        private byte[] IncludedBytes(Statement s) {
            RequireCount(s, 1, 3);
            if (!binaryFiles.TryGetValue(s, out byte[]? raw)) {
                string path = FindFile(Syntax.String(s.Args[0]), s.Source.File, options);
                binaryPaths.Add(path);
                raw = File.ReadAllBytes(path);
                binaryFiles[s] = raw;
            }
            int offset = s.Args.Length >= 2 ? Range(s.Args[1], 0, raw.Length) : 0;
            int length = s.Args.Length >= 3 ? Range(s.Args[2], 0, raw.Length - offset) : raw.Length - offset;
            return raw[offset..(offset + length)];
        }

        /// <summary>今の行の式を計算する。緩いパスでは、決まらない値を 0 とする。</summary>
        /// <param name="expression">式。</param>
        /// <returns>値。</returns>
        /// <exception cref="AssemblyException">式の誤り、または厳密なパスで値が決まらない。</exception>
        private long Eval(string expression) {
            try {
                return new Expression(expression, Symbol, pc).Evaluate();
            } catch (ValueException) when (!strict) {
                return 0;
            }
        }

        /// <summary>式の中の名前の値を返す。緩いパスではこのパスの値、前のパスの値、0 の順に使う。</summary>
        /// <param name="name">名前。</param>
        /// <returns>値。</returns>
        /// <exception cref="AssemblyException">厳密なパスで、未定義か循環。</exception>
        private long Symbol(string name) {
            if (strict)
                return ResolveFinal(name);
            if (symbols.TryGetValue(name, out long value) || previous.TryGetValue(name, out value))
                return value;
            return 0;
        }

        /// <summary>式を計算し、範囲を確かめる。緩いパスで範囲の外なら <paramref name="min"/> で続ける。</summary>
        /// <param name="expression">式。</param>
        /// <param name="min">いちばん小さい値。</param>
        /// <param name="max">いちばん大きい値。</param>
        /// <returns>値。</returns>
        /// <exception cref="AssemblyException">式の誤り、または厳密なパスで範囲の外。</exception>
        private int Range(string expression, int min, int max) {
            long value = Eval(expression);
            if (value >= min && value <= max)
                return (int)value;
            if (strict)
                throw new AssemblyException($"Value {value} outside {min}..{max}");
            return min;
        }

        /// <summary>式が、いちばん下の 64 KB（00000h〜0FFFFh）にあるラベルを使うか。</summary>
        /// <remarks>分岐の行き先が 10000h 未満の数なら、今の 64 KB の中のアドレスとみなす。ラベルの値ならそのままのアドレスなので、区別が要る。</remarks>
        /// <param name="expression">式。</param>
        /// <returns>
        /// 使っていれば true。定数（<c>EQU</c>）は定義の式の中まで見る。定義に今のアドレスの <c>$</c> を使い、
        /// その <c>EQU</c> の行のアドレスが 0FFFFh 以下の定数も、その位置のラベルと同じに扱う。
        /// </returns>
        private bool LowLabel(string expression) {
            // 定数の長いつながりで呼び出しのスタックがあふれないように、再帰を使わず、見る式を積んで進める。
            var waiting = new Stack<string>([WithoutQuotes(expression)]);
            var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            while (waiting.TryPop(out string? text)) {
                foreach (Match x in Regex.Matches(text, @"[A-Za-z_\.][A-Za-z_0-9\.]*")) {
                    if (labels.Contains(x.Value) && previous.TryGetValue(x.Value, out long address) && address <= 0xffff)
                        return true;
                    if (!equs.TryGetValue(x.Value, out var equ) || equ.Statement.Args.Length != 1 || !visited.Add(x.Value))
                        continue;
                    // 16 進の数字が続かない $ は今のアドレス（Expression と同じ見分け方）。値でなく、EQU の行の位置で決める。
                    string definition = WithoutQuotes(equ.Statement.Args[0]);
                    if (Regex.IsMatch(definition, @"\$(?![0-9A-Fa-f])")
                        && equ.Index < previousLayout.Length && previousLayout[equ.Index].Address <= 0xffff)
                        return true;
                    waiting.Push(definition);
                }
            }
            return false;
        }

        /// <summary>引用符で囲んだ文字列と文字を空白に置き換える。中の名前や <c>$</c> を式の一部と見ないため。</summary>
        /// <param name="text">式。</param>
        /// <returns>置き換えた式。閉じていない引用符は、行の終わりまでを置き換える。</returns>
        private static string WithoutQuotes(string text) =>
            // \ の後ろの 1 文字は、引用符でも閉じない（Expression と同じ）。
            Regex.Replace(text, @"'(?:\\.|[^'\\])*'?|""(?:\\.|[^""\\])*""?", " ");

        /// <summary>厳密なパスで、名前の値を求める。定数は定義から計算し直し、ラベルは収束した値を使う。</summary>
        /// <param name="name">名前。</param>
        /// <returns>値。</returns>
        /// <exception cref="AssemblyException">未定義、または定数どうしが循環している。</exception>
        private long ResolveFinal(string name) {
            if (!equs.ContainsKey(name) || equValues.ContainsKey(name))
                return Known(name);

            // 計算に要る別の定数を先に計算する。長くつながると呼び出しのスタックがあふれるので、再帰を使わない。
            var waiting = new Stack<string>([name]);
            var resolving = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { name };
            while (waiting.TryPeek(out string? top)) {
                var (equ, index) = equs[top];
                RequireCount(equ, 1);
                try {
                    equValues[top] = new Expression(equ.Args[0], Known, previousLayout[index].Address).Evaluate();
                    resolving.Remove(waiting.Pop());
                } catch (NeededException e) {
                    if (!resolving.Add(e.Name))
                        throw new AssemblyException($"Cyclic EQU definition: {e.Name}");
                    waiting.Push(e.Name);
                }
            }
            return equValues[name];
        }

        /// <summary>計算の済んだ定数か、ラベルの値を返す。</summary>
        /// <param name="name">名前。</param>
        /// <returns>値。</returns>
        /// <exception cref="NeededException">まだ計算していない定数。</exception>
        /// <exception cref="AssemblyException">未定義の名前。</exception>
        private long Known(string name) {
            if (equValues.TryGetValue(name, out long cached))
                return cached;
            if (equs.ContainsKey(name))
                throw new NeededException(name);
            if (previous.TryGetValue(name, out long value))
                return value;
            throw new AssemblyException($"Undefined symbol: {name}");
        }
    }
}
