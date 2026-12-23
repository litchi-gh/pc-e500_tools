// 本体 1 台。コア（Native.cs）の上に、キー入力、画面の文字の読み取り、機械語エリア、状態の保存を足す。
using System.Numerics;

namespace E500DebugServer;

/// <summary>
/// 本体が止まった理由。番号はコアの e500_debug_run の戻り値と同じ。
/// </summary>
internal enum StopReason
{
    /// <summary>止まっていない（決めたサイクルを使い切った）。</summary>
    None = 0,
    /// <summary>未定義命令で止まった。</summary>
    Fault = 1,
    /// <summary>ブレークポイントに着いた（その命令はまだ実行していない）。</summary>
    Breakpoint = 2,
    /// <summary>呼び出し履歴が、決めた段数より少なくなった（呼び出しから戻った）。</summary>
    Depth = 3,
    /// <summary>見張っているアドレスを命令が読んだ（その命令は実行した後）。</summary>
    Read = 4
}

/// <summary>
/// PC-E500 の本体 1 台。コア、打ち込み待ちのキー、画面の文字の読み取りをまとめる。
/// </summary>
/// <remarks>
/// キーは人が押すのと同じように、決まったサイクルのあいだ押しておく。
/// 時間を進めるのは <see cref="Run"/> と <see cref="Step"/> だけで、どれも 1 つのスレッドから呼ぶ。
/// </remarks>
internal sealed class Machine : IDisposable
{
    /// <summary>CPU の速さ（1 秒のサイクル数）。</summary>
    internal const int CpuHz = 768000;
    /// <summary>キーの操作の後に待つサイクル数。順に、押した後、離した後、モードが変わるキーを離した後、SHIFT を押した後と離した後。</summary>
    const int KeyDownCycles = 18000, KeyUpCycles = 24000, ModeSettleCycles = 200000, ShiftCycles = 18000;

    /// <summary>液晶の横と縦の点の数。</summary>
    const int LcdWidth = 240, LcdHeight = 32;
    /// <summary>画面の 1 行の文字数と行数、1 文字の横と縦の点の数。</summary>
    const int TextColumns = 40, TextRows = 4, CharacterWidth = 6, CharacterHeight = 8;
    /// <summary>ROM の字形の表に入っている文字の範囲（<see cref="FontEnd"/> は含まない）。</summary>
    const int FontFirst = 0x20, FontEnd = 0xe0;
    /// <summary>字形の表の大きさ（バイト）。</summary>
    const int FontSize = (FontEnd - FontFirst) * CharacterWidth;

    /// <summary><see cref="Symbols"/> の 2 つ目の、CAPS のビット。</summary>
    const int CapsSymbol = 8;

    /// <summary>レジスタの名前と、コアの e500_reg の番号（大文字と小文字は区別しない）。</summary>
    /// <remarks>番号 6 は P の下位 16 ビットで、P（9 番）があれば足りるので載せない。</remarks>
    internal static readonly Dictionary<string, int> RegisterIds = new(StringComparer.OrdinalIgnoreCase) {
        ["A"] = 0, ["IL"] = 1, ["BA"] = 2, ["I"] = 3, ["X"] = 4, ["Y"] = 5, ["U"] = 7, ["S"] = 8, ["P"] = 9, ["F"] = 10
    };

    /// <summary>キーの行列（12 行 × 8 ビット）。名前は本体に印刷されたもの。空文字列はキーのない所。</summary>
    static readonly string[][] Matrix =
    [
        ["TEXT", "Q", "MENU", "A", "BASIC", "Z", "SHIFT", "CTRL"],
        ["W", "E", "S", "D", "X", "C", "CAPS", "KANA"],
        ["R", "T", "F", "G", "V", "B", "SPACE", "DOWN"],
        ["Y", "U", "H", "J", "N", "M", "UP", "LEFT"],
        ["I", "O", "K", "L", ",", ";", "RIGHT", "ENTER"],
        ["RCL", "HYP", "HEX", "EXP", "7", "4", "1", "0"],
        ["STO", "SIN", "DEG", "^", "8", "5", "2", "+/-"],
        ["C-CE", "COS", "LN", "SQRT", "9", "6", "3", "."],
        ["STAT", "TAN", "LOG", "x²", "/", "*", "-", "+"],
        [")", "FSE", "1/x", "(", "DEL", "BS", "INS", "="],
        ["P", "2ndF", "F5", "F4", "F3", "F2", "F1", ""],
        ["OFF", "ON/BRK", "", "", "", "", "", ""]
    ];
    /// <summary>キーの名前と番号（行 × 8 + ビット）。大文字と小文字は区別しない。</summary>
    internal static readonly Dictionary<string, int> KeyCodes = Matrix
        .SelectMany((row, r) => row.Select((name, b) => (name, code: r * 8 + b)))
        .Where(x => x.name != "").ToDictionary(x => x.name, x => x.code, StringComparer.OrdinalIgnoreCase);
    /// <summary>SHIFT を押しながら打つ文字と、その下のキー。</summary>
    static readonly Dictionary<char, string> Shifted = new() {
        ['!'] = "Q", ['"'] = "W", ['#'] = "E", ['$'] = "R", ['%'] = "T", ['&'] = "Y", ['\''] = "U",
        ['<'] = "I", ['>'] = "O", ['@'] = "P", ['['] = "A", [']'] = "S", ['{'] = "D", ['}'] = "F",
        ['\\'] = "G", ['|'] = "H", ['~'] = "J", ['_'] = "K", ['`'] = "M", ['?'] = ",", [':'] = ";"
    };

    /// <summary>打ち込み待ちのキーの操作（キーの番号、押すか離すか、その後に待つサイクル数）。</summary>
    readonly Queue<(int Code, bool Down, int Cycles)> keys = new();
    /// <summary>次のキーの操作まで待つ残りのサイクル数。</summary>
    int keyWait;
    /// <summary>打ち込みを始めたときに、CAPS のランプが点いていたか。</summary>
    bool capsLamp = true;
    /// <summary>ROM から取り出した 20h〜DFh の字形（1 文字 6 バイト、1 バイトが縦 8 点で、ビット 0 が上）。見つからなければ空。</summary>
    readonly byte[] font = [];
    /// <summary>字形（6 バイトを下位から詰めた 48 ビット）と文字。</summary>
    readonly Dictionary<ulong, char> glyphs = [];

    /// <summary>コアの本体。</summary>
    internal IntPtr Handle {
        get;
    }
    /// <summary>ROM イメージ（ヘッダーを除いた 256 KB か 384 KB）。</summary>
    internal byte[] Rom {
        get;
    }
    /// <summary>ROM のバージョン（"7.2" の形）。読み取れなければ "?"。</summary>
    internal string RomVersion {
        get;
    }
    /// <summary>ROM の大きさ（KB）。</summary>
    internal int RomKB => Rom.Length / 1024;
    /// <summary>内蔵 RAM の容量（KB）。状態を読み込むと変わることがある。</summary>
    internal int InternalKB => Native.e500_capacity(Handle, 0);
    /// <summary>RAM カードの容量（KB）。カードがなければ 0。</summary>
    internal int CardKB => Native.e500_capacity(Handle, 1);
    /// <summary>リセットからの CPU のサイクル数。</summary>
    internal ulong Cycles => Native.e500_cycles(Handle);
    /// <summary>まだ押していない、または離していないキーがあるか。</summary>
    internal bool Typing => keys.Count > 0 || keyWait > 0;

    /// <summary>ROM を読み込んで、本体を作る。</summary>
    /// <param name="romPath">ROM のファイル。</param>
    /// <param name="ramKB">内蔵 RAM の容量（KB）。64 KB が標準の機種の ROM では、64 未満を 64 にする。</param>
    /// <param name="cardKB">RAM カードの容量（KB。0 ならカードなし）。</param>
    /// <exception cref="InvalidDataException">ROM の大きさが 256 KB でも 384 KB でもない。</exception>
    /// <exception cref="InvalidOperationException">コアがその組み合わせの本体を作れない。</exception>
    internal Machine(string romPath, int ramKB, int cardKB) {
        const int headerSize = 16, smallRom = 256 * 1024, largeRom = 384 * 1024;
        var rom = File.ReadAllBytes(romPath);

        // 実機の SAVEM で書き出した C0000h〜FFFFFh には、先頭に 16 バイトのヘッダー（FF 00 06 …）が付いている。
        if (rom.Length == smallRom + headerSize && rom[0] == 0xff && rom[1] == 0 && rom[2] == 6)
            rom = rom[headerSize..];
        if (rom.Length != smallRom && rom.Length != largeRom)
            throw new InvalidDataException(Lang.L("ROM は 256KB（PC-E500 など）か 384KB（PC-E500S・E650・U6000）のイメージを指定してください。", "Give a 256KB ROM image (PC-E500 etc.) or a 384KB one (PC-E500S, E650, U6000)."));
        Rom = rom;

        // バージョンは FFFF0h（整数部）と FFFF1h（小数部。機種の番号でもある）にある。
        RomVersion = rom[^16] <= 99 && rom[^15] <= 99 ? $"{rom[^16]}.{rom[^15]}" : "?";
        // 384 KB の ROM のうち、小数部が 3 以外（PC-E650、PC-U6000 など）は 64 KB が標準で、それより小さくできない。
        if (rom.Length == largeRom && rom[^15] != 3 && ramKB < 64)
            ramKB = 64;

        Handle = Native.e500_create_config(rom, rom.Length, ramKB, cardKB);
        if (Handle == IntPtr.Zero)
            throw new InvalidOperationException(Lang.L($"エミュレータを作れません（RAM {ramKB}KB、カード {cardKB}KB）。", $"Cannot create the emulator (RAM {ramKB}KB, card {cardKB}KB)."));

        int fontAt = FindFont(rom);
        if (fontAt >= 0) {
            font = rom.AsSpan(fontAt, FontSize).ToArray();
            LearnGlyphs();
        }
    }

    /// <summary>字形から文字を引く表（<see cref="glyphs"/>）を作る。対象は ASCII と半角カナ。</summary>
    void LearnGlyphs() {
        for (int code = FontFirst; code < FontEnd; code++) {
            // 半角カナは、本体では A1h〜DFh、Unicode では U+FF61 から。ほかの番号は文字にしない。
            char? character = code switch {
                >= 0x20 and <= 0x7e => (char)code,
                >= 0xa1 and <= 0xdf => (char)(0xff61 + code - 0xa1),
                _ => null
            };
            if (character is null)
                continue;
            ulong pattern = 0;
            for (int x = 0; x < CharacterWidth; x++)
                pattern |= (ulong)font[(code - FontFirst) * CharacterWidth + x] << (x * 8);
            // 同じ形の文字が 2 つあれば、番号の小さいほうを使う。
            glyphs.TryAdd(pattern, character.Value);
        }
    }

    /// <summary>コアの本体を破棄する。</summary>
    public void Dispose() => Native.e500_destroy(Handle);

    /// <summary>ROM の中の字形（6 × 8 点）の場所を探す。</summary>
    /// <param name="rom">ROM イメージ。</param>
    /// <returns>20h の字形の位置。見つからなければ -1。</returns>
    /// <remarks>場所は ROM によって違うので、0〜3 の字形の並びを探す。字形の表は、その 16 文字前の 20h から始まる。</remarks>
    static int FindFont(byte[] rom) {
        byte[] digits = [0x3e, 0x51, 0x49, 0x45, 0x3e, 0x00, 0x00, 0x42, 0x7f, 0x40, 0x00, 0x00, 0x42, 0x61, 0x51, 0x49, 0x46, 0x00, 0x41, 0x49, 0x4d, 0x4b, 0x31, 0x00];
        int at = rom.AsSpan().IndexOf(digits) - 16 * CharacterWidth;
        return at < 0 || at + FontSize > rom.Length ? -1 : at;
    }

    /// <summary>決めたサイクル数まで動かす。待っているキーは、その間に時刻どおりに押して離す。</summary>
    /// <param name="cycles">動かすサイクル数の上限。</param>
    /// <param name="resume">true なら、最初の命令ではブレークポイントを見ない（止まった所から先へ進むとき）。</param>
    /// <param name="depth">0 以上なら、呼び出し履歴がこの段数より少なくなったら止まる。負なら見ない。</param>
    /// <returns>止まった理由と、動いたサイクル数（1 命令の途中では止まれないので、上限を少し超えることがある）。</returns>
    internal (StopReason Reason, int Ran) Run(int cycles, bool resume, int depth = -1) {
        ulong start = Cycles;
        bool first = true;
        while (true) {
            int ran = (int)(Cycles - start);
            int left = cycles - ran;
            if (left <= 0)
                return (StopReason.None, ran);

            // 前のキーの待ちが終わっていれば、次の操作をコアに伝える。
            if (keyWait <= 0 && keys.TryDequeue(out var key)) {
                Native.e500_key(Handle, key.Code / 8, key.Code % 8, key.Down ? 1 : 0);
                keyWait = key.Cycles;
            }
            int slice = keyWait > 0 ? Math.Min(left, keyWait) : left;
            // 点の濃さは、エミュレータの窓と同じく本体の時間で 1/60 秒ごとに読む。
            // 長く動かしたときも、画面に出す割合を、全体ではなく最後の一瞬のものにするため。
            if (Native.HasDuty)
                slice = Math.Min(slice, ShadeEvery);

            ulong before = Cycles;
            int result = Native.e500_debug_run(Handle, slice, first && resume ? 1 : 0, depth);
            first = false;
            keyWait = Math.Max(0, keyWait - (int)(Cycles - before));
            if (Native.HasDuty && Cycles - shadeAt >= ShadeEvery)
                Shade();
            if (result != 0)
                return ((StopReason)result, (int)(Cycles - start));
        }
    }

    /// <summary>点の濃さを読む間隔（サイクル数。本体の時間で 1/60 秒）。</summary>
    const int ShadeEvery = CpuHz / 60;
    /// <summary>コアから点の濃さを受け取る場所。</summary>
    readonly byte[] shade = new byte[LcdWidth * LcdHeight];
    /// <summary>点の濃さを最後に読んだときのサイクル数。</summary>
    ulong shadeAt;
    /// <summary>それぞれの点が、続けて何回、途中の濃さ（0 でも 255 でもない）だったか。255 で止める。</summary>
    readonly byte[] greyReads = new byte[LcdWidth * LcdHeight];
    /// <summary>続けてこの回数、途中の濃さだった点を、点滅で灰色に見えている点とみなす（1/60 秒ごとに読んで、約 70 ミリ秒）。</summary>
    const int BlinkReads = 4;

    /// <summary>それぞれの点の濃さを返す。前に読んでから点いていた時間の割合で、呼ぶたびに数え直す。</summary>
    /// <returns>240 × 32 バイト（行の順、0〜255）。コアが返せなければ（エミュレータ 0.2.1 より前）null。</returns>
    /// <remarks>点滅で出す灰色は、液晶の遅い反応と同じように、コアが時間でならす。</remarks>
    internal byte[]? Shade() {
        if (!Native.HasDuty)
            return null;
        bool moved = Cycles != shadeAt;
        Native.e500_pixels_duty(Handle, shade);
        shadeAt = Cycles;
        // 時間がたっていなければ数えない。止まっている間に何度読んでも、点滅しているとはみなさないため。
        for (int i = 0; moved && i < shade.Length; i++)
            greyReads[i] = shade[i] is 0 or 255 ? (byte)0 : (byte)Math.Min(255, greyReads[i] + 1);
        return (byte[])shade.Clone();
    }

    /// <summary>止まっている画面の、それぞれの点の濃さを返す。</summary>
    /// <param name="pixels">今の点（1 点 1 バイト。点いていれば 0 以外）。</param>
    /// <returns>240 × 32 バイト（行の順、0〜255）。コアが返せなければ null。</returns>
    /// <remarks>
    /// 書いたばかりの点は、前に読んでから点いていた時間が短いので、<see cref="Shade"/> では薄い。動いていれば次の画面で濃くなるが、
    /// 止まるとその薄さのまま残ってしまう。点滅で灰色に見えている点だけ濃さを使い、ほかの点は今の点いているか消えているかで返す。
    /// </remarks>
    internal byte[]? StillShade(byte[] pixels) {
        if (Shade() is not { } still)
            return null;
        for (int i = 0; i < still.Length; i++) {
            if (greyReads[i] < BlinkReads)
                still[i] = pixels[i] != 0 ? (byte)255 : (byte)0;
        }
        return still;
    }

    /// <summary>前に呼んでから、液晶の走査でその行が選ばれたうち、点が点いていた割合を返す（実機に近い残像に使う）。</summary>
    /// <returns>240 × 32 バイト（行の順、0〜255）。コアが返せなければ（エミュレータ 0.4.0 より前）null。</returns>
    internal byte[]? Scan() {
        if (!Native.HasScan)
            return null;
        var scan = new byte[LcdWidth * LcdHeight];
        Native.e500_pixels_scan(Handle, scan);
        return scan;
    }

    /// <summary>1 命令だけ動かす（PRE とその命令は 1 つと数える）。</summary>
    /// <returns>動いたら <see cref="StopReason.None"/>、未定義命令なら <see cref="StopReason.Fault"/>。</returns>
    internal StopReason Step() => Native.e500_debug_step(Handle) == 0 ? StopReason.None : StopReason.Fault;

    /// <summary>キーをすぐに押す、または離す（待ちの列には入れない）。</summary>
    /// <param name="name">キーの名前（<see cref="KeyCodes"/>）。</param>
    /// <param name="down">true なら押す、false なら離す。</param>
    /// <exception cref="ArgumentException">その名前のキーがない。</exception>
    internal void Key(string name, bool down) {
        if (!KeyCodes.TryGetValue(name, out int code))
            throw new ArgumentException(Lang.L($"キー {name} はありません。", $"There is no key {name}."));
        Native.e500_key(Handle, code / 8, code % 8, down ? 1 : 0);
    }

    /// <summary>キーを 1 回押して離す操作を、待ちの列に入れる。</summary>
    /// <param name="name">キーの名前（<see cref="KeyCodes"/>）。</param>
    /// <exception cref="ArgumentException">その名前のキーがない。</exception>
    internal void Tap(string name) {
        if (!KeyCodes.TryGetValue(name, out int code))
            throw new ArgumentException(Lang.L($"キー {name} はありません。", $"There is no key {name}."));
        keys.Enqueue((code, true, KeyDownCycles));
        // モードが変わるキーの後は、ROM が画面を作り直す間、次のキーを受け取らないので長めに待つ。
        keys.Enqueue((code, false, name is "BASIC" or "MENU" or "F1" ? ModeSettleCycles : KeyUpCycles));
    }

    /// <summary>文字列をキーの操作に変えて、待ちの列に入れる（改行は ENTER）。</summary>
    /// <param name="text">打つ文字列。</param>
    /// <returns>キーで打てなかった文字（なければ空文字列）。</returns>
    /// <remarks>
    /// 1 文字だけなら、実機でキーを押すのと同じで、大文字か小文字かは CAPS のランプで決まる。
    /// 小文字の混じった 2 文字以上の文字列は、必要な所で CAPS を押して、書いてあるとおりに打つ。
    /// </remarks>
    internal string Type(string text) {
        var skipped = new System.Text.StringBuilder();
        bool small = text.Length > 1 && text.Any(char.IsAsciiLetterLower);
        // 打ち込みの途中なら、ランプは変わっている最中かもしれないので、始めに読んだ値を使い続ける。
        if (!Typing)
            capsLamp = (Symbols()[1] & CapsSymbol) != 0;
        bool caps = capsLamp;
        // CAPS をその状態にする（書いてあるとおりに打つときだけ）。
        void Want(bool on) {
            if (small && caps != on) {
                Tap("CAPS");
                caps = on;
            }
        }
        foreach (char raw in text.Replace("\r\n", "\n")) {
            // 行の終わりでは、CAPS を初めの状態に戻してから ENTER を押す。
            if (raw == '\n') {
                Want(capsLamp);
                Tap("ENTER");
                continue;
            }
            if (char.IsAsciiLetter(raw))
                Want(char.IsAsciiLetterUpper(raw));

            // その文字のキーがあれば 1 回押す。なければ、SHIFT を押しながら打つ文字かを見る。
            string name = raw == ' ' ? "SPACE" : char.ToUpperInvariant(raw).ToString();
            if (KeyCodes.ContainsKey(name)) {
                Tap(name);
                continue;
            }
            if (Shifted.TryGetValue(raw, out var under)) {
                keys.Enqueue((KeyCodes["SHIFT"], true, ShiftCycles));
                Tap(under);
                keys.Enqueue((KeyCodes["SHIFT"], false, ShiftCycles));
                continue;
            }
            skipped.Append(raw);
        }
        Want(capsLamp);
        return skipped.ToString();
    }

    /// <summary>待っているキーの操作を捨て、押しているキーをすべて離す。</summary>
    internal void ReleaseKeys() {
        keys.Clear();
        keyWait = 0;
        Native.e500_release_keys(Handle);
    }

    /// <summary>液晶の今の点を返す。</summary>
    /// <returns>240 × 32 バイト（行の順）。点いていれば 1、消えていれば 0。</returns>
    internal byte[] Pixels() {
        var pixels = new byte[LcdWidth * LcdHeight];
        Native.e500_pixels(Handle, pixels);
        return pixels;
    }

    /// <summary>液晶のシンボル（BUSY、RUN、PRO、2ndF など）を返す。</summary>
    /// <returns>コアの e500_symbols の 0、4、5、6 番の 4 つ。CAPS は 2 つ目の <see cref="CapsSymbol"/>。</returns>
    internal int[] Symbols() => [Native.e500_symbols(Handle, 0), Native.e500_symbols(Handle, 4), Native.e500_symbols(Handle, 5), Native.e500_symbols(Handle, 6)];

    /// <summary>液晶の 40 × 4 文字を、ROM の字形と比べて読む。</summary>
    /// <param name="pixels">読む点（<see cref="Pixels"/> の形）。null なら今の画面。</param>
    /// <returns>
    /// 4 行の文字列。行の終わりの空白と、終わりの空行は除く。どの字形にも合わない文字は □。
    /// ROM に字形が見つからなければ空文字列。
    /// </returns>
    internal string ScreenText(byte[]? pixels = null) {
        pixels ??= Pixels();
        if (glyphs.Count == 0)
            return "";
        var lines = new string[TextRows];
        for (int row = 0; row < TextRows; row++) {
            var text = new char[TextColumns];
            for (int column = 0; column < TextColumns; column++)
                text[column] = CharacterOf(PatternAt(pixels, row, column));
            lines[row] = new string(text).TrimEnd();
        }
        return string.Join("\n", lines).TrimEnd('\n');
    }

    /// <summary>画面の 1 文字の 6 × 8 点を、字形と同じ 48 ビットに詰める。</summary>
    /// <param name="pixels">液晶の点（<see cref="Pixels"/> の形）。</param>
    /// <param name="row">文字の行（0〜3）。</param>
    /// <param name="column">文字の桁（0〜39）。</param>
    /// <returns>下位から縦 1 列が 1 バイトで、6 列。バイトの中は、ビット 0 がいちばん上の点。</returns>
    static ulong PatternAt(byte[] pixels, int row, int column) {
        ulong pattern = 0;
        for (int x = 0; x < CharacterWidth; x++) {
            byte bits = 0;
            for (int y = 0; y < CharacterHeight; y++) {
                if (pixels[(row * CharacterHeight + y) * LcdWidth + column * CharacterWidth + x] != 0)
                    bits |= (byte)(1 << y);
            }
            pattern |= (ulong)bits << (x * 8);
        }
        return pattern;
    }

    /// <summary>画面の 1 文字の形から、文字を決める。反転表示も読む。</summary>
    /// <param name="pattern">文字の形（<see cref="PatternAt"/> の形）。</param>
    /// <returns>合う字形の文字。ぴったり合わなければ、違いが 2 点までのいちばん近いもの。それもなければ □。</returns>
    char CharacterOf(ulong pattern) {
        ulong inverse = ~pattern & ((1UL << 48) - 1);
        // 全部の点が点いていれば、反転した空白。同じ形の文字を持つ ROM もあるので、先に決める。
        if (inverse == 0)
            return ' ';
        if (glyphs.TryGetValue(pattern, out char character) || glyphs.TryGetValue(inverse, out character))
            return character;

        int best = 3;
        character = '□';
        foreach (var (glyph, candidate) in glyphs) {
            int distance = Math.Min(BitOperations.PopCount(pattern ^ glyph), BitOperations.PopCount(inverse ^ glyph));
            if (distance < best) {
                best = distance;
                character = candidate;
            }
        }
        return character;
    }

    /// <summary>レジスタの名前を、コアの番号に変える。</summary>
    /// <param name="name">レジスタの名前（<see cref="RegisterIds"/>）。</param>
    /// <returns>コアの番号。</returns>
    /// <exception cref="ArgumentException">その名前のレジスタがない。</exception>
    static int RegisterId(string name) =>
        RegisterIds.TryGetValue(name, out int id) ? id : throw new ArgumentException(Lang.L($"レジスタ {name} はありません。", $"There is no register {name}."));

    /// <summary>レジスタの値を返す。</summary>
    /// <param name="name">レジスタの名前（<see cref="RegisterIds"/>）。</param>
    /// <returns>レジスタの値。</returns>
    /// <exception cref="ArgumentException">その名前のレジスタがない。</exception>
    internal uint Register(string name) => Native.e500_reg(Handle, RegisterId(name));

    /// <summary>レジスタを書き換える。</summary>
    /// <param name="name">レジスタの名前（<see cref="RegisterIds"/>）。</param>
    /// <param name="value">書く値。レジスタの幅に切り詰められる。</param>
    /// <exception cref="ArgumentException">その名前のレジスタがない。</exception>
    internal void SetRegister(string name, uint value) => Native.e500_set_reg(Handle, RegisterId(name), value);

    /// <summary>メモリを読む。LCD などの I/O には触れない。</summary>
    /// <param name="address">先頭のアドレス（下位 20 ビットを使う）。</param>
    /// <param name="length">読むバイト数。メモリの終わり（FFFFFh）を超える分は読まない。</param>
    /// <returns>読んだバイト列。<paramref name="length"/> より短いことがある。</returns>
    /// <exception cref="InvalidOperationException">コアが読めないと答えた。</exception>
    internal byte[] Read(int address, int length) {
        address &= 0xfffff;
        length = Math.Clamp(length, 0, 0x100000 - address);
        var data = new byte[length];
        if (length > 0 && Native.e500_dump(Handle, address, data, length) == 0)
            throw new InvalidOperationException(Lang.L("メモリを読めません。", "Cannot read the memory."));
        return data;
    }

    /// <summary>RAM に書く。</summary>
    /// <param name="address">先頭のアドレス。</param>
    /// <param name="data">書く中身。空なら何もせずに成功とする。</param>
    /// <returns>書いたら true。RAM でないバイトが 1 つでもあれば、何も書かずに false。</returns>
    internal bool Write(int address, byte[] data) => data.Length == 0 || Native.e500_write(Handle, address, data, data.Length) != 0;

    /// <summary>CPU の内部 RAM を返す。</summary>
    /// <returns>256 バイト（00h〜FFh の順）。</returns>
    internal byte[] InternalMemory() {
        var data = new byte[256];
        Native.e500_imem(Handle, data);
        return data;
    }

    /// <summary>CPU の内部 RAM（00h〜EEh だけ）に書く。</summary>
    /// <param name="at">先頭のアドレス（00h〜EEh）。</param>
    /// <param name="data">書く中身。</param>
    /// <returns>書いたら true。範囲が EFh（AMC）や F0h からの I/O にかかれば、何も書かずに false。</returns>
    /// <exception cref="InvalidOperationException">コアが古く、この関数がない。</exception>
    internal bool WriteInternalMemory(int at, byte[] data) {
        try {
            return Native.e500_debug_write_imem(Handle, at, data, data.Length) != 0;
        } catch (EntryPointNotFoundException) {
            throw new InvalidOperationException(Lang.L("この e500core.dll は内部 RAM の書き込みに対応していません。新しいエミュレータの e500core.dll を使ってください。",
                "This e500core.dll cannot write internal RAM. Use the e500core.dll of a newer emulator."));
        }
    }

    /// <summary>呼び出し履歴を古い順に返す。</summary>
    /// <returns>1 段ごとに、呼んだアドレス、飛び先、リターンアドレスを積んだ後の S、割り込みかどうか。</returns>
    internal List<(uint Site, uint Target, uint Sp, bool Interrupt)> Frames() {
        int count = Native.e500_debug_frames(Handle, null, 0);
        var raw = new uint[count * 4];
        count = Math.Min(count, Native.e500_debug_frames(Handle, raw, count));
        var list = new List<(uint, uint, uint, bool)>(count);
        for (int i = 0; i < count; i++)
            list.Add((raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2], raw[i * 4 + 3] != 0));
        return list;
    }

    /// <summary>本体の状態を保存する。</summary>
    /// <returns>コアの状態のデータ。</returns>
    /// <exception cref="InvalidOperationException">周辺機器の通信中などで、今は保存できない。</exception>
    internal byte[] SaveState() {
        var data = new byte[Native.e500_state_size()];
        if (Native.e500_save(Handle, data, data.Length) == 0)
            throw new InvalidOperationException(Lang.L("今は状態を保存できません（周辺機器の通信中など）。", "The state cannot be saved now (a peripheral is busy, for example)."));
        return data;
    }

    /// <summary>本体の状態を読み込む。待っているキーと呼び出し履歴は空にする。</summary>
    /// <param name="data">コアの状態のデータ。</param>
    /// <exception cref="InvalidOperationException">別の ROM のものなど、読み込めないデータ（本体は変わらない）。</exception>
    internal void LoadState(byte[] data) {
        if (Native.e500_load(Handle, data, data.Length) == 0)
            throw new InvalidOperationException(Lang.L("この状態は読み込めません（別の ROM・RAM 構成のものなど）。", "This state cannot be loaded (it is of another ROM or RAM set-up, for example)."));
        ReleaseKeys();
        Native.e500_debug_clear_frames(Handle);
        // 読み込む前の時間はこの画面のものではないので、点の濃さを数え直す。
        Shade();
    }

    /// <summary>機械語エリアの場所を、BFD1Ah のポインタから求める。終わりはいつも BFBFFh。</summary>
    /// <returns>先頭のアドレスと大きさ（バイト。確保していなければ 0）。RAM の準備ができていなければ null。</returns>
    internal (int Start, int Size)? MachineCodeArea() {
        const int top = 0xbfc00;
        var pointer = Read(0xbfd1a, 3);
        int start = pointer[0] | pointer[1] << 8 | pointer[2] << 16, bottom = 0xc0000 - InternalKB * 1024;
        return start < bottom || start > top ? null : (start, top - start);
    }

    /// <summary>機械語エリアの大きさを変える BASIC の行を作る。ROM の公開のルーチン FFFD8h を使う。</summary>
    /// <param name="size">確保する大きさ（バイト）。</param>
    /// <returns>BASIC のダイレクトコマンド。キーで打てる文字だけにするため、数は 10 進で書く。</returns>
    internal static string MachineCodeCommand(int size) {
        // BFE03h に、変えるポインタのアドレスと大きさを 3 バイトずつ（下位から）置いて呼ぶ。
        const int pointer = 0xbfd1a;
        return $"POKE {0xbfe03},{pointer & 0xff},{(pointer >> 8) & 0xff},{pointer >> 16},{size & 0xff},{(size >> 8) & 0xff},{size >> 16}:CALL {0xfffd8}";
    }

    /// <summary>モードのランプの状態を返す。</summary>
    /// <returns>BUSY（プログラムの実行中）、RUN、PRO。</returns>
    /// <remarks>
    /// ROM がランプを点けるために液晶へ書くバイト（BFC98h）を読む。
    /// 液晶そのものはプログラムが描き換えられ、ランプも一緒に消えることがあるので使わない。
    /// </remarks>
    internal (bool Busy, bool Run, bool Pro) Mode() {
        int lamps = Read(0xBFC98, 1)[0];
        return ((lamps & 1) != 0, (lamps & 2) != 0, (lamps & 4) != 0);
    }
}
