// コマンド e500dasm：オプションを読み、逆アセンブルして、ASM のファイルに保存する。
using System.Text;
using E500Assembler;
using E500Disassembler;

Console.OutputEncoding = new UTF8Encoding(false);
try {
    return Run(args);
} catch (Exception e) when (e is DisassemblyException or IOException or UnauthorizedAccessException or ArgumentException
    or OverflowException) {
    Console.Error.WriteLine(e is DisassemblyException ? e.Message : "error: " + e.Message);
    return 1;
}

/// <summary>コマンドラインを読み、逆アセンブルして結果を保存する。</summary>
/// <param name="args">コマンドラインの引数。</param>
/// <returns>終了コード。成功とヘルプは 0、入力がない使い方の誤りは 1。</returns>
/// <exception cref="DisassemblyException">オプションか入力の誤り。</exception>
static int Run(string[] args) {
    var options = new CommandLine();
    if (!ReadArguments(args, options))
        return 0;
    if (options.Input == null) {
        Help();
        return args.Length == 0 ? 0 : 1;
    }
    if (options.Format == null)
        throw new DisassemblyException("Select input format with --format raw or --format ce140f");

    bool named = options.Output != null;
    string inputPath = Path.GetFullPath(options.Input);
    string outputPath = Path.GetFullPath(options.Output ?? Path.ChangeExtension(options.Input, ".asm"));
    // Windows と macOS の標準のファイルシステムは大文字小文字を区別しない。Linux では a.asm と A.ASM は別のファイル。
    StringComparison pathComparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
        ? StringComparison.OrdinalIgnoreCase
        : StringComparison.Ordinal;
    if (string.Equals(inputPath, outputPath, pathComparison))
        throw new DisassemblyException("Output would overwrite the input file");
    // hello.asm から作った HELLO.BIN は、既定の出力先が hello.asm になる。名前を指定していないのに、ソースを消してはいけない。
    if (!named && !options.Force && !Disassembler.MayReplace(outputPath))
        throw new DisassemblyException($"{outputPath} exists and was not written by e500dasm. Name the output with -o, or replace it with --force");

    var result = new Disassembler().DisassembleFile(inputPath, options.Format.Value, options.Origin, new() {
        GenerateLabels = options.Labels,
        ShowAddresses = options.Addresses,
        ShowBytes = options.Bytes
    });
    Write(outputPath, result.Source);
    Console.WriteLine($"OK: {result.Image.Payload.Length} bytes, origin={result.Image.Origin:X5}h, {result.InstructionCount} instructions, {result.DataByteCount} DB bytes -> {outputPath}");
    return 0;
}

/// <summary>コマンドラインの引数を読む。</summary>
/// <param name="args">コマンドラインの引数。</param>
/// <param name="options">読んだ値の入れ先。</param>
/// <returns>続けるなら true。ヘルプかバージョンを表示して、することがもうなければ false。</returns>
/// <exception cref="DisassemblyException">知らないオプションか形式、値がない、入力が 2 つ以上。</exception>
static bool ReadArguments(string[] args, CommandLine options) {
    for (int i = 0; i < args.Length; i++) {
        // オプションの値（次の引数）を取り、位置を進める。
        string Next() => ++i < args.Length ? args[i] : throw new DisassemblyException($"Missing value for {args[i - 1]}");

        switch (args[i].ToLowerInvariant()) {
            case "-h":
            case "--help":
                Help();
                return false;
            case "--version":
                Console.WriteLine("e500dasm 0.3.0 (SC62015)");
                return false;
            case "-o":
            case "--output":
                options.Output = Next();
                break;
            case "-f":
            case "--format":
                options.Format = Next().ToLowerInvariant() switch {
                    "raw" => InputFormat.Raw,
                    "ce140f" or "save-m" => InputFormat.Ce140f,
                    _ => throw new DisassemblyException("Format must be raw or ce140f")
                };
                break;
            case "--org":
                options.Origin = Number(Next());
                break;
            case "--force":
                options.Force = true;
                break;
            case "--no-labels":
                options.Labels = false;
                break;
            case "--no-addresses":
                options.Addresses = false;
                break;
            case "--no-bytes":
                options.Bytes = false;
                break;
            default:
                if (args[i].StartsWith('-'))
                    throw new DisassemblyException($"Unknown option: {args[i]}");
                if (options.Input != null)
                    throw new DisassemblyException("Specify one input file");
                options.Input = args[i];
                break;
        }
    }
    return true;
}

/// <summary>一時ファイルに書いてから名前を変える。途中で書けなくなっても、前の結果は変わらない。</summary>
/// <param name="path">出力先のフルパス。フォルダがなければ作る。</param>
/// <param name="source">ASM の文字列（BOM のない UTF-8 で書く）。</param>
static void Write(string path, string source) {
    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
    string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
    try {
        File.WriteAllText(temp, source, new UTF8Encoding(false));
        File.Move(temp, path, true);
    } finally {
        if (File.Exists(temp))
            File.Delete(temp);
    }
}

/// <summary>アドレスを読む。書き方は e500asm と同じ（いつも 16 進）。</summary>
/// <param name="text">アドレスの文字列。</param>
/// <returns>値（20 ビットに収まるかは <see cref="InputImage"/> が調べる）。</returns>
/// <exception cref="DisassemblyException">アドレスとして読めない。</exception>
static int Number(string text) {
    try {
        return Assembler.ParseAddress(text);
    } catch (AssemblyException e) {
        throw new DisassemblyException(e.Message);
    }
}

/// <summary>使い方を標準出力に出す。改行は、ソースの改行によらず、動いている OS のものにする。</summary>
static void Help() => Console.WriteLine("""
e500dasm 0.3.0 - SHARP PC-E500 series / SC62015 disassembler
Usage: e500dasm input-file --format raw|ce140f [options]
  -f, --format raw|ce140f   RAW or CE-140F SAVE M with 16-byte header (required)
  --org ADDRESS             RAW load/start address (required for RAW)
  -o, --output PATH         Assembly output (default: input-file.asm)
  --force                   Replace an existing source with the default output
  --no-labels               Keep branch targets numeric
  --no-addresses            Hide addresses in comments
  --no-bytes                Hide machine bytes in comments
  -h, --help                Show this help
  --version                 Show version
Addresses are hexadecimal: B8000, $B8000, &B8000, 0xB8000 or 0B8000h.
Exit code: 0 success, 1 error.
""".ReplaceLineEndings());

/// <summary>コマンドラインで指定した値。</summary>
internal sealed class CommandLine
{
    /// <summary>入力のファイル（指定がなければ null）。</summary>
    public string? Input {
        get; set;
    }

    /// <summary>出力先（null なら、入力の拡張子を <c>.asm</c> に変えたもの）。</summary>
    public string? Output {
        get; set;
    }

    /// <summary>入力の形式（必須。指定がなければ null）。</summary>
    public InputFormat? Format {
        get; set;
    }

    /// <summary>RAW の先頭のアドレス（指定がなければ null）。</summary>
    public int? Origin {
        get; set;
    }

    /// <summary>分岐の行き先にラベルを付けるか。</summary>
    public bool Labels { get; set; } = true;

    /// <summary>コメントにアドレスを出すか。</summary>
    public bool Addresses { get; set; } = true;

    /// <summary>コメントに機械語のバイトを出すか。</summary>
    public bool Bytes { get; set; } = true;

    /// <summary>既定の出力先に、この逆アセンブラが書いたものでないファイルがあっても置き換えるか。</summary>
    public bool Force {
        get; set;
    }
}
