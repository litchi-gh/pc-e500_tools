// コマンド e500asm：オプションを読み、アセンブルして、結果をファイルに保存する。
using System.Text;
using E500Assembler;

Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
Console.OutputEncoding = new UTF8Encoding(false);
try {
    return Run(args);
} catch (Exception e) when (e is AssemblyException or IOException or UnauthorizedAccessException or ArgumentException
    or DecoderFallbackException or OverflowException or DivideByZeroException) {
    Console.Error.WriteLine(e is AssemblyException ? e.Message : "error: " + e.Message);
    return 1;
}

/// <summary>コマンドラインを読み、アセンブルして結果を保存する。</summary>
/// <param name="args">コマンドラインの引数。</param>
/// <returns>終了コード。成功とヘルプは 0、入力がない使い方の誤りは 1。</returns>
/// <exception cref="AssemblyException">オプションかソースの誤り。</exception>
static int Run(string[] args) {
    var options = new CommandLine();
    if (!ReadArguments(args, options))
        return 0;
    if (options.Input == null) {
        Help();
        return args.Length == 0 ? 0 : 1;
    }
    if (options.Format is not ("bin" or "hex" or "ce140f"))
        throw new AssemblyException("Format must be bin, hex or ce140f");
    if (options.Fill is < 0 or > 255)
        throw new AssemblyException("Fill must be 0..255");
    options.Output ??= Path.ChangeExtension(options.Input, options.Format switch {
        "bin" => ".bin",
        "hex" => ".hex",
        _ => ".BIN"
    });

    // 上書きの検査は、アセンブルの前（出力どうし、入力）と後（INCLUDE と INCBIN で読んだファイル）に分けて行う。
    var paths = new[] { options.Output, options.Listing, options.Symbols }
        .Where(path => path != null)
        .Select(path => Path.GetFullPath(path!))
        .ToArray();
    // Windows と macOS の標準のファイルシステムは大文字小文字を区別しない。Linux では a.bin と A.BIN は別のファイル。
    StringComparer pathComparer = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
        ? StringComparer.OrdinalIgnoreCase
        : StringComparer.Ordinal;
    if (paths.FirstOrDefault(Directory.Exists) is string folder)
        throw new AssemblyException($"Output is a folder: {folder}");
    if (paths.Distinct(pathComparer).Count() != paths.Length)
        throw new AssemblyException("Output, listing and symbols must have different paths");
    if (paths.Contains(Path.GetFullPath(options.Input), pathComparer))
        throw new AssemblyException("Output would overwrite the input source");

    // 化けた文字を通さないように、その文字コードで読めないバイトは例外にする。
    Encoding sourceEncoding = Encoding.GetEncoding(
        options.Encoding, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
    var result = new Assembler().AssembleFile(options.Input, new AssemblerOptions {
        Origin = options.Origin,
        Fill = (byte)options.Fill,
        SourceEncoding = sourceEncoding,
        IncludeDirectories = options.Includes,
        Defines = options.Defines
    });
    var sources = result.InputFiles.ToHashSet(pathComparer);
    if (paths.Any(sources.Contains))
        throw new AssemblyException("Output would overwrite an included source");

    WriteAll(Outputs(result, options));
    Console.WriteLine($"OK: {result.Binary.Length} bytes, origin={result.Origin:X5}h -> {Path.GetFullPath(options.Output)}");
    return 0;
}

/// <summary>コマンドラインの引数を読む。値の範囲は、ここでは調べない。</summary>
/// <param name="args">コマンドラインの引数。</param>
/// <param name="options">読んだ値の入れ先。</param>
/// <returns>続けるなら true。ヘルプかバージョンを表示して、することがもうなければ false。</returns>
/// <exception cref="AssemblyException">知らないオプション、値がない、入力が 2 つ以上、-D の名前の重複など。</exception>
static bool ReadArguments(string[] args, CommandLine options) {
    for (int i = 0; i < args.Length; i++) {
        // オプションの値（次の引数）を取り、位置を進める。
        string Next() => ++i < args.Length ? args[i] : throw new AssemblyException($"Missing value for {args[i - 1]}");

        switch (args[i]) {
            case "--help":
            case "-h":
                Help();
                return false;
            case "--version":
                Console.WriteLine("e500asm 0.4.0 (SC62015)");
                return false;
            case "-o":
            case "--output":
                options.Output = Next();
                break;
            case "-f":
            case "--format":
                options.Format = Next().ToLowerInvariant();
                break;
            case "-l":
            case "--listing":
                options.Listing = Next();
                break;
            case "-s":
            case "--symbols":
                options.Symbols = Next();
                break;
            case "--org":
                options.Origin = Assembler.ParseAddress(Next());
                break;
            case "--fill":
                options.Fill = checked((int)Assembler.EvaluateExpression(Next()));
                break;
            case "--encoding":
                options.Encoding = Next();
                break;
            case "-I":
                options.Includes.Add(Next());
                break;
            case "-D":
                // 「名前=値」。値を省くと 1。
                string definition = Next();
                int split = definition.IndexOf('=');
                string key = split < 0 ? definition : definition[..split];
                long value = split < 0 ? 1 : Assembler.EvaluateExpression(definition[(split + 1)..]);
                if (!options.Defines.TryAdd(key, value))
                    throw new AssemblyException($"Duplicate -D symbol: {key}");
                break;
            default:
                if (args[i].StartsWith('-'))
                    throw new AssemblyException($"Unknown option: {args[i]}");
                if (options.Input != null)
                    throw new AssemblyException("Specify one input assembly file");
                options.Input = args[i];
                break;
        }
    }
    return true;
}

/// <summary>書き出すファイルと中身をそろえる（本体、指定があればリストとシンボル）。</summary>
/// <param name="result">アセンブルの結果。</param>
/// <param name="options">出力先と形式。</param>
/// <returns>パスと中身の並び。</returns>
/// <exception cref="AssemblyException">ce140f の形にできない（FFFFFh を超える）。</exception>
static List<(string Path, byte[] Data)> Outputs(AssemblyResult result, CommandLine options) {
    byte[] program = options.Format switch {
        "bin" => result.Binary,
        "hex" => Encoding.ASCII.GetBytes(result.IntelHex()),
        _ => result.LoadMFile()
    };
    var outputs = new List<(string Path, byte[] Data)> { (options.Output!, program) };
    if (options.Listing != null)
        outputs.Add((options.Listing, Encoding.UTF8.GetBytes(result.ListingText())));
    if (options.Symbols != null)
        outputs.Add((options.Symbols, Encoding.UTF8.GetBytes(result.SymbolText())));
    return outputs;
}

/// <summary>すべてを一時ファイルに書いてから、まとめて名前を変える。一時ファイルを書けなければ、前の結果は変わらない。</summary>
/// <param name="outputs">パスと中身の並び。フォルダがなければ作る。</param>
static void WriteAll(List<(string Path, byte[] Data)> outputs) {
    var staged = new List<(string Target, string Temp)>();
    try {
        foreach (var item in outputs) {
            string path = Path.GetFullPath(item.Path);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            staged.Add((path, temp));
            File.WriteAllBytes(temp, item.Data);
        }
        // 本体（並びの先頭）は最後に置き換える。リストかシンボルを置き換えられなければ、本体は前のまま残る。
        foreach (var item in Enumerable.Reverse(staged)) {
            try {
                File.Move(item.Temp, item.Target, true);
            } catch (Exception e) when (e is IOException or UnauthorizedAccessException) {
                throw new IOException($"Cannot write {item.Target}: {e.Message}", e);
            }
        }
    } finally {
        foreach (var item in staged) {
            if (File.Exists(item.Temp))
                File.Delete(item.Temp);
        }
    }
}

/// <summary>使い方を標準出力に出す。改行は、ソースの改行によらず、動いている OS のものにする。</summary>
static void Help() => Console.WriteLine("""
e500asm 0.4.0 - SHARP PC-E500 series / SC62015 cross assembler
Usage: e500asm source.asm [options]
  -o, --output PATH     Output path (default: source.bin / source.hex / source.BIN)
  -f, --format FORMAT   bin (raw binary, default), hex (Intel HEX) or ce140f (the file LOAD M reads)
  -l, --listing PATH    Address / bytes / source listing
  -s, --symbols PATH    Symbol table
  --org ADDRESS        Initial origin, hexadecimal (default: 0; source ORG takes precedence)
  --fill VALUE         Fill gaps and reserved space (default: 0)
  --encoding NAME      Source encoding: utf-8 (default), shift_jis, etc.
  -I DIRECTORY         INCLUDE / INCBIN search path (repeatable)
  -D NAME=VALUE        Define a constant (repeatable; default value: 1)
  -h, --help           Show this help
  --version            Show version
ADDRESS is hexadecimal: B8000, $B8000, &B8000, 0xB8000 or 0B8000h.
VALUE and source numbers: decimal, $hex, &hex, 0xhex, 0FFh, 0bbinary.
Exit code: 0 = success/help, 1 = error. Source defaults to UTF-8.
""".ReplaceLineEndings());

/// <summary>コマンドラインで指定した値。</summary>
internal sealed class CommandLine
{
    /// <summary>ソースのファイル（指定がなければ null）。</summary>
    public string? Input {
        get; set;
    }

    /// <summary>本体の出力先（null なら、ソースの拡張子を形式に合わせて変えたもの）。</summary>
    public string? Output {
        get; set;
    }

    /// <summary>リストの出力先（null なら出さない）。</summary>
    public string? Listing {
        get; set;
    }

    /// <summary>シンボルの表の出力先（null なら出さない）。</summary>
    public string? Symbols {
        get; set;
    }

    /// <summary>出力の形式：<c>bin</c>、<c>hex</c>、<c>ce140f</c>（小文字にしたもの）。</summary>
    public string Format { get; set; } = "bin";

    /// <summary>ソースの文字コードの名前。</summary>
    public string Encoding { get; set; } = "utf-8";

    /// <summary>最初のアドレス。</summary>
    public int Origin {
        get; set;
    }

    /// <summary>空きを埋める値。</summary>
    public int Fill {
        get; set;
    }

    /// <summary><c>INCLUDE</c> と <c>INCBIN</c> のファイルを探すフォルダ（指定した順）。</summary>
    public List<string> Includes { get; } = [];

    /// <summary>-D で決めた定数（名前の大文字と小文字は区別しない）。</summary>
    public Dictionary<string, long> Defines { get; } = new(StringComparer.OrdinalIgnoreCase);
}
