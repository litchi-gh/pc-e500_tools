// デバッグサーバー e500dbg の入口。要求の受付、実時間の実行、画面の送信。
// 通信の形とコマンドの一覧は docs/design/06_DEBUG_SERVER.md にある。
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using E500Disassembler;

namespace E500DebugServer;

/// <summary>
/// e500dbg。VS Code の拡張のために PC-E500 を動かす。
/// </summary>
/// <remarks>
/// <para>
/// 標準入出力に 1 行 1 つの JSON を流す。標準入力は要求（{"id","cmd","args"}）、
/// 標準出力は応答（{"id","ok","body"} か {"id","ok","error"}）と通知（{"event","body"}）。
/// </para>
/// <para>
/// 本体に触るのはメインのスレッドだけ。動いているあいだは短い区間（<see cref="Slice"/>）ごとに進め、
/// 要求は区間と区間のあいだに処理する。標準入力を読むスレッドは、要求を列に入れるだけ。
/// </para>
/// </remarks>
internal static class Program
{
    /// <summary>まだ処理していない要求。null は標準入力が終わった印。</summary>
    static readonly BlockingCollection<JsonObject?> requests = new();
    /// <summary>標準出力に 1 行ずつ書くためのロック（読み取りのスレッドも書くことがある）。</summary>
    static readonly object writeLock = new();
    /// <summary>標準出力。JSON 以外は書かない。</summary>
    static readonly Stream stdout = Console.OpenStandardOutput();
    /// <summary>動かしている本体。open の前は null。</summary>
    static Machine? machine;

    /// <summary>実時間で動いているか。</summary>
    static bool running;
    /// <summary>次の区間の最初の命令で、ブレークポイントを見ないか（止まった所から先へ進むとき）。</summary>
    static bool resume;
    /// <summary>呼び出し履歴がこの段数より少なくなったら止まる（ステップ用）。負なら見ない。</summary>
    static int depth = -1;
    /// <summary>実機に対する速さの倍率。0 以下なら最高速。</summary>
    static double speed = 1;
    /// <summary>動き始めてからの時間。速さを変えたときも 0 に戻す。</summary>
    static readonly Stopwatch clock = new();
    /// <summary><see cref="clock"/> を 0 に戻してから動かしたサイクル数。</summary>
    static ulong clockCycles;

    /// <summary>拡張が置いたブレークポイント。</summary>
    static uint[] breakpoints = [];
    /// <summary>call で呼んだルーチンのリターンアドレス。呼んでいなければ null。変えたら <see cref="ApplyBreakpoints"/> を呼ぶ。</summary>
    static int? returnAddress;
    /// <summary>
    /// call の前の CPU（全レジスタと、HALT だったか）。ルーチンが戻ったら元に戻し、
    /// ROM が何もなかったように入力待ちを続けられるようにする。
    /// </summary>
    static (Dictionary<string, uint> Registers, bool Halt)? beforeCall;

    /// <summary>最後に送った点とシンボル。変わっていなければ送らない。</summary>
    static byte[] lastPixels = [];
    static int[] lastSymbols = [];
    /// <summary>最後に送った点の濃さと、走査の割合。付けなかったら null。</summary>
    static byte[]? lastShade, lastScan;
    /// <summary>最後に画面を送ってからの時間（1 秒に 60 回までにする）。</summary>
    static readonly Stopwatch frameClock = Stopwatch.StartNew();
    /// <summary>画面の通知を送るか。</summary>
    static bool framesOn = true;

    /// <summary>飛ばしている CALL の前の S。ステップオーバーの途中でなければ null。</summary>
    static uint? stepS;
    /// <summary>飛ばしている CALL の次の命令のアドレス。</summary>
    static uint stepNext;
    /// <summary>call で CPU をルーチンの先頭に置いてから、まだ動かしていないか。</summary>
    static bool called;

    /// <summary>引数を読み、コアを読み込んで、標準入力が終わるまで要求を処理する。</summary>
    /// <param name="args">--core（コアのファイル）と --lang（ja か en）。</param>
    /// <returns>終了コード。標準入力が終わったら 0、コアを読み込めなければ 2。</returns>
    static int Main(string[] args) {
        Console.InputEncoding = new UTF8Encoding(false);
        string? core = null;
        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--core" && i + 1 < args.Length)
                core = args[++i];
            else if (args[i] == "--lang" && i + 1 < args.Length)
                Lang.English = args[++i] != "ja";
        }
        try {
            Native.Load(core ?? Path.Combine(AppContext.BaseDirectory, CoreFileName()));
        } catch (Exception e) {
            Send(new JsonObject { ["event"] = "fatal", ["body"] = new JsonObject { ["message"] = e.Message } });
            return 2;
        }

        // 標準入力が閉じないままでも終われるように、読み取りは背景のスレッドにする。
        var reader = new Thread(ReadRequests) {
            IsBackground = true
        };
        reader.Start();
        Send(new JsonObject { ["event"] = "ready", ["body"] = new JsonObject { ["version"] = 1 } });

        while (true) {
            // たまった要求を全部処理する。次の要求を待つのは、止まっているときだけ（50 ミリ秒ずつ）。
            while (requests.TryTake(out var request, running ? 0 : 50)) {
                if (request is null) {
                    machine?.Dispose();
                    return 0;
                }
                Handle(request);
            }
            if (running && machine is not null)
                Slice(machine);
        }
    }

    /// <summary>コアのファイルの名前を返す。--core を省いたときは、実行ファイルと同じフォルダのこれを使う。</summary>
    /// <returns>動いている OS の共有ライブラリの名前。</returns>
    static string CoreFileName() {
        if (OperatingSystem.IsWindows())
            return "e500core.dll";
        if (OperatingSystem.IsMacOS())
            return "libe500core.dylib";
        return "libe500core.so";
    }

    /// <summary>標準入力を 1 行ずつ JSON にして、要求の列に入れる（読み取りのスレッド）。終わりには null を入れる。</summary>
    static void ReadRequests() {
        using var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        while (input.ReadLine() is { } line) {
            if (line.Trim().Length == 0)
                continue;
            try {
                requests.Add(JsonNode.Parse(line) as JsonObject);
            } catch (JsonException e) {
                // 読めない行は知らせて、次の行に進む。
                Send(new JsonObject { ["event"] = "output", ["body"] = new JsonObject { ["text"] = "bad request: " + e.Message } });
            }
        }
        requests.Add(null);
    }

    // ---- 実行 ----

    /// <summary>時計に追いつくまでの 1 区間を動かし、画面を送る。止まったら stopped を送る。</summary>
    /// <param name="m">本体。</param>
    static void Slice(Machine m) {
        int budget;
        if (speed <= 0) {
            // 最高速。要求に答える合間ができるように、1/30 秒分ずつ動かす。
            budget = Machine.CpuHz / 30;
        } else {
            double due = clock.Elapsed.TotalSeconds * Machine.CpuHz * speed - clockCycles;
            // 0.2 秒分より遅れたら（デバッガーで止めた後や、遅い PC）、追いつくのをやめて 1/60 秒分だけ動かす。
            if (due > Machine.CpuHz / 5.0) {
                clockCycles = (ulong)(clock.Elapsed.TotalSeconds * Machine.CpuHz * speed) - (ulong)(Machine.CpuHz / 60);
                due = Machine.CpuHz / 60.0;
            }
            // 細かすぎる区間は PC の CPU を無駄に使うので、少し眠ってためる。
            if (due < 2000) {
                Thread.Sleep(2);
                return;
            }
            budget = (int)Math.Min(due, Machine.CpuHz / 20.0);
        }

        var (reason, ran) = m.Run(budget, resume, depth);
        // 呼び出し履歴は減ったが、飛ばしている呼び出しからはまだ戻っていないとき。一緒に受けた割り込みが戻ったか、
        // リターンアドレスを取り出して積み直しただけなので、続きを動かす。
        while (reason == StopReason.Depth && Inside(m) && ran < budget) {
            // 次の命令はまだ調べていないので、ここではブレークポイントも見る（resume は false）。
            var (nextReason, more) = m.Run(budget - ran, false, depth);
            reason = nextReason;
            ran += more;
        }
        if (reason == StopReason.Depth && Inside(m))
            reason = StopReason.None;
        resume = false;
        clockCycles += (ulong)ran;

        if (reason != StopReason.None) {
            string why = reason switch {
                StopReason.Fault => "exception",
                StopReason.Depth => StepReason(m),
                StopReason.Read => "read",
                _ => (int)m.Register("P") == returnAddress ? "return" : "breakpoint"
            };
            Stop(m, why);
            return;
        }
        SendFrame(m, false);
    }

    /// <summary>ステップで止まった理由を返す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>call で呼んだルーチンのリターンアドレスに着いていれば "return"（CPU を呼ぶ前に戻す）、でなければ "step"。</returns>
    static string StepReason(Machine m) => returnAddress is int back && (int)m.Register("P") == back ? "return" : "step";

    /// <summary>ステップオーバーで飛ばしている呼び出しから、まだ戻っていないかを調べる。</summary>
    /// <param name="m">本体。</param>
    /// <returns>まだ呼び出しの中なら true。飛ばしている呼び出しがなければ false。</returns>
    /// <remarks>
    /// S が呼ぶ前より下なら、まだ中にいる。S が戻っていても、CALL の後ろに置いたデータを読み飛ばすために、
    /// リターンアドレスを取り出しただけのことがある。RET と RETF が取り出したバイトは S のすぐ下に残るので、
    /// それが今の P と同じなら戻ったとみなす。
    /// </remarks>
    static bool Inside(Machine m) {
        if (stepS is not uint before)
            return false;
        uint stack = m.Register("S"), pc = m.Register("P");
        if (stack < before)
            return true;
        if (pc == stepNext)
            return false;
        // S の下の 3 バイト。RET なら上の 2 バイト（下位 16 ビット）、RETF なら 3 バイト全部（20 ビット）がリターンアドレス。
        var popped = m.Read((int)(stack - 3) & 0xfffff, 3);
        // S が 0～2 だと FFFFFh で切れて 3 バイトに足りない。戻り先は読めないので、まだ中とみなす。
        if (popped.Length < 3)
            return true;
        return (popped[1] | popped[2] << 8) != (pc & 0xffff) && (popped[0] | popped[1] << 8 | (popped[2] & 15) << 16) != pc;
    }

    /// <summary>動いていれば止めて、一時停止として知らせる。止めたことを知らせずに本体を使う要求がないようにするため。</summary>
    /// <param name="m">本体。</param>
    static void Halt(Machine m) {
        if (running)
            Stop(m, "pause");
    }

    /// <summary>実時間で動かし始め、continued を送る。</summary>
    /// <param name="m">本体。</param>
    /// <param name="stopDepth">呼び出し履歴がこの段数より少なくなったら止まる。負なら見ない。</param>
    static void Start(Machine m, int stopDepth = -1) {
        running = true;
        // call で置いた所からなら、最初の命令のブレークポイントでも止まる。止まった所からなら見ない。
        resume = !called;
        called = false;
        depth = stopDepth;
        stepS = null;
        clock.Restart();
        clockCycles = 0;
        Send(new JsonObject { ["event"] = "continued" });
    }

    /// <summary>止めて、画面と stopped を送る。</summary>
    /// <param name="m">本体。</param>
    /// <param name="reason">止まった理由（"breakpoint"、"step"、"pause"、"exception"、"return"、"read"）。</param>
    static void Stop(Machine m, string reason) {
        running = false;
        depth = -1;
        stepS = null;
        called = false;
        var body = new JsonObject { ["reason"] = reason, ["pc"] = (int)m.Register("P") };
        if (reason == "return")
            body["registers"] = Returned(m);
        if (reason == "read")
            body["address"] = Native.e500_debug_read_hit(m.Handle);
        SendFrame(m, true);
        Send(new JsonObject { ["event"] = "stopped", ["body"] = body });
    }

    /// <summary>call で呼んだルーチンが戻ったときに、結果を読んで、CPU を呼ぶ前の状態に戻す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>ルーチンが残したレジスタ（呼び出しの結果）。</returns>
    static JsonObject Returned(Machine m) {
        var result = Registers(m);
        returnAddress = null;
        ApplyBreakpoints(m);
        if (beforeCall is { } saved) {
            foreach (var (name, value) in saved.Registers)
                m.SetRegister(name, value);
            Native.e500_debug_halt(m.Handle, saved.Halt ? 1 : 0);
            beforeCall = null;
        }
        return result;
    }

    /// <summary>call の途中だったことを忘れる（リセットや状態の読み込みで、戻る先がなくなるとき）。</summary>
    /// <param name="m">本体。</param>
    static void ForgetCall(Machine m) {
        returnAddress = null;
        beforeCall = null;
        ApplyBreakpoints(m);
    }

    /// <summary>拡張のブレークポイントと、call のリターンアドレスを、コアに渡す。</summary>
    /// <param name="m">本体。</param>
    static void ApplyBreakpoints(Machine m) {
        var list = returnAddress is int back ? [.. breakpoints, (uint)back] : breakpoints;
        Native.e500_debug_breakpoints(m.Handle, list.Length == 0 ? null : list, list.Length);
    }

    // ---- 画面 ----

    /// <summary>画面が変わっていれば frame を送る。</summary>
    /// <param name="m">本体。</param>
    /// <param name="force">true なら、変わっていなくても、前に送ってからの時間が短くても送る。</param>
    static void SendFrame(Machine m, bool force) {
        if (!framesOn)
            return;
        // 1 秒に 60 回まで。
        if (!force && frameClock.ElapsedMilliseconds < 16)
            return;
        var pixels = m.Pixels();
        var symbols = m.Symbols();
        var shade = Grey(ShadeNow(m, pixels), pixels);
        // 止まるときは付けない（残像は shade か点に向かう）。途中で止まった走査の割合は、次の画面が来ないので残ってしまう。
        // それでも読んで、次に動かしたときの割合に、止まる前の分が入らないようにする。
        var scan = Grey(m.Scan(), pixels);
        if (!running)
            scan = null;
        if (!force && pixels.AsSpan().SequenceEqual(lastPixels) && symbols.AsSpan().SequenceEqual(lastSymbols)
            && Same(shade, lastShade) && Same(scan, lastScan))
            return;
        lastPixels = pixels;
        lastSymbols = symbols;
        lastShade = shade;
        lastScan = scan;
        frameClock.Restart();

        var body = Screen(m, pixels, false, shade);
        // 前の画面からの走査の割合（実機に近い残像に使う）は、点と違うときだけ付ける。
        if (scan != null)
            body["scan"] = Convert.ToBase64String(scan);
        Send(new JsonObject { ["event"] = "frame", ["body"] = body });
    }

    /// <summary>今の点の濃さを返す。止まっていれば、書いたばかりの点が薄く残らないようにしたもの。</summary>
    /// <param name="m">本体。</param>
    /// <param name="pixels">今の点（1 点 1 バイト）。</param>
    /// <returns>1 点 1 バイトの濃さ（0〜255）。コアが返せなければ null。</returns>
    static byte[]? ShadeNow(Machine m, byte[] pixels) => running ? m.Shade() : m.StillShade(pixels);

    /// <summary>2 つのバイト列が同じかを調べる。</summary>
    /// <param name="a">比べるバイト列（null もある）。</param>
    /// <param name="b">比べるバイト列（null もある）。</param>
    /// <returns>中身が同じか、どちらも null なら true。</returns>
    static bool Same(byte[]? a, byte[]? b) => a == null ? b == null : b != null && a.AsSpan().SequenceEqual(b);

    /// <summary>点の濃さ（か走査の割合）に、今の点からは分からないことがあるときだけ、それを返す。</summary>
    /// <param name="shade">1 点 1 バイトの濃さ（0〜255）。コアが返せなければ null。</param>
    /// <param name="pixels">今の点（1 点 1 バイト。点いていれば 0 以外）。</param>
    /// <returns>
    /// 灰色の点や変わったばかりの点が 1 つでもあれば <paramref name="shade"/>。どの点も、点いているか消えているかと同じなら null。
    /// </returns>
    static byte[]? Grey(byte[]? shade, byte[] pixels) {
        if (shade == null)
            return null;
        for (int i = 0; i < shade.Length; i++) {
            if (shade[i] != (pixels[i] != 0 ? 255 : 0))
                return shade;
        }
        return null;
    }

    /// <summary>画面を応答の形にする。</summary>
    /// <param name="m">本体（シンボルと文字を読む）。</param>
    /// <param name="pixels">240 × 32 の点（1 点 1 バイト）。</param>
    /// <param name="text">true なら、文字を読んで text に入れる。</param>
    /// <param name="shade">点の濃さ。null なら付けない。</param>
    /// <returns>pixels と symbols（要るときは shade と text）を持つオブジェクト。</returns>
    static JsonObject Screen(Machine m, byte[] pixels, bool text, byte[]? shade = null) {
        // 8 点を 1 バイトに詰める。行ごとに並べ、ビット 7 がいちばん左。
        var packed = new byte[pixels.Length / 8];
        for (int i = 0; i < pixels.Length; i++) {
            if (pixels[i] != 0)
                packed[i >> 3] |= (byte)(0x80 >> (i & 7));
        }
        var body = new JsonObject {
            ["pixels"] = Convert.ToBase64String(packed),
            ["symbols"] = new JsonArray([.. m.Symbols().Select(x => (JsonNode)x)])
        };
        if (shade != null)
            body["shade"] = Convert.ToBase64String(shade);
        if (text)
            body["text"] = m.ScreenText(pixels);
        return body;
    }

    /// <summary>時計を見ずに、最高速で動かす（準備とテスト用）。</summary>
    /// <param name="m">本体。</param>
    /// <param name="cycles">動かすサイクル数の上限。</param>
    /// <param name="settle">キーを打ち終えた後に動かすサイクル数。<paramref name="untilTyped"/> のときだけ使う。</param>
    /// <param name="untilTyped">true なら、キーを打ち終えて <paramref name="settle"/> サイクルたったら終わる。</param>
    /// <returns>
    /// 止まった理由（"idle" は打ち終えた、"timeout" はサイクルを使い切った。ほかは <see cref="Stop"/> と同じ）と、動いたサイクル数。
    /// </returns>
    static (string Reason, ulong Ran) RunFast(Machine m, long cycles, int settle, bool untilTyped) {
        ulong start = m.Cycles;
        bool first = true;
        long settleLeft = settle;
        while ((long)(m.Cycles - start) < cycles) {
            // 打ち終えたかを見るために、長くても 0.1 秒分ずつ動かす。
            int slice = (int)Math.Min(Machine.CpuHz / 10, cycles - (long)(m.Cycles - start));
            bool typing = m.Typing;
            if (untilTyped && !typing)
                slice = (int)Math.Min(slice, settleLeft);
            if (slice <= 0)
                return ("idle", m.Cycles - start);
            var (reason, ran) = m.Run(slice, first, -1);
            first = false;
            if (untilTyped && !typing)
                settleLeft -= ran;
            if (reason == StopReason.Fault)
                return ("exception", m.Cycles - start);
            if (reason == StopReason.Breakpoint)
                return ((int)m.Register("P") == returnAddress ? "return" : "breakpoint", m.Cycles - start);
            if (reason == StopReason.Read)
                return ("read", m.Cycles - start);
        }
        return ("timeout", m.Cycles - start);
    }

    // ---- 要求 ----

    /// <summary>要求を 1 つ処理して、応答を送る。コマンドの中の例外は、すべて ok が false の応答にする。</summary>
    /// <param name="request">要求（id、cmd、args）。</param>
    static void Handle(JsonObject request) {
        var id = request["id"]?.DeepClone();
        string cmd = request["cmd"]?.GetValue<string>() ?? "";
        var args = request["args"] as JsonObject ?? [];
        try {
            var body = Execute(cmd, args);
            Send(new JsonObject { ["id"] = id, ["ok"] = true, ["body"] = body });
        } catch (Exception e) {
            Send(new JsonObject { ["id"] = id, ["ok"] = false, ["error"] = e.Message });
        }
    }

    /// <summary>動かしている本体。</summary>
    /// <exception cref="InvalidOperationException">まだ open していない。</exception>
    static Machine M => machine ?? throw new InvalidOperationException(Lang.L("ROM が読み込まれていません（open が先です）。", "No ROM is loaded (open comes first)."));

    /// <summary>要求の引数から整数を読む。</summary>
    /// <param name="args">要求の引数。</param>
    /// <param name="name">引数の名前。</param>
    /// <param name="fallback">引数がないときの値。null なら、ないとエラーにする。</param>
    /// <returns>数。文字列なら、&amp;H、0x、$ を付けた 16 進か、10 進として読んだ値。</returns>
    /// <exception cref="ArgumentException">引数がなく、<paramref name="fallback"/> もない。</exception>
    static int Int(JsonObject args, string name, int? fallback = null) {
        var node = args[name];
        if (node is null)
            return fallback ?? throw new ArgumentException(Lang.L($"{name} がありません。", $"{name} is missing."));
        if (node.GetValueKind() == JsonValueKind.String) {
            string text = node.GetValue<string>().Trim();
            if (text.StartsWith("&H", StringComparison.OrdinalIgnoreCase))
                return Convert.ToInt32(text[2..], 16);
            if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                return Convert.ToInt32(text[2..], 16);
            if (text.StartsWith('$'))
                return Convert.ToInt32(text[1..], 16);
            return int.Parse(text);
        }
        return (int)node.GetValue<double>();
    }

    /// <summary>要求の引数から文字列を読む。</summary>
    /// <param name="args">要求の引数。</param>
    /// <param name="name">引数の名前。</param>
    /// <param name="fallback">引数がないときの値。null なら、ないとエラーにする。</param>
    /// <returns>文字列。</returns>
    /// <exception cref="ArgumentException">引数がなく、<paramref name="fallback"/> もない。</exception>
    static string Str(JsonObject args, string name, string? fallback = null) =>
        args[name]?.GetValue<string>() ?? fallback ?? throw new ArgumentException(Lang.L($"{name} がありません。", $"{name} is missing."));

    /// <summary>要求の引数から真偽値を読む。</summary>
    /// <param name="args">要求の引数。</param>
    /// <param name="name">引数の名前。</param>
    /// <param name="fallback">引数がないときの値。</param>
    /// <returns>真偽値。</returns>
    static bool Bool(JsonObject args, string name, bool fallback) => args[name]?.GetValue<bool>() ?? fallback;

    /// <summary>コマンドを実行する。短いものはここで済ませ、長いものは下のメソッドに分ける。</summary>
    /// <param name="cmd">コマンドの名前。</param>
    /// <param name="args">要求の引数。</param>
    /// <returns>応答の body。返すものがなければ null。</returns>
    /// <exception cref="ArgumentException">コマンドの名前か引数が正しくない。</exception>
    /// <exception cref="InvalidOperationException">本体がまだないか、今の状態ではできない。</exception>
    static JsonNode? Execute(string cmd, JsonObject args) {
        switch (cmd) {
            // 本体とその情報。
            case "open":
                return Open(args);
            case "info":
                return Info(M);
            case "reset":
                Reset(args);
                return null;
            case "boot":
                return Boot(M, args);
            case "mode":
                var (busy, run, pro) = M.Mode();
                return new JsonObject { ["busy"] = busy, ["run"] = run, ["pro"] = pro };
            case "status":
                return new JsonObject { ["running"] = running, ["cycles"] = M.Cycles };

            // 実行。
            case "continue":
                if (args["speed"] is not null)
                    speed = args["speed"]!.GetValue<double>();
                if (!running)
                    Start(M);
                return null;
            case "speed":
                speed = args["speed"]?.GetValue<double>()
                    ?? throw new ArgumentException(Lang.L("speed がありません。", "speed is missing."));
                clock.Restart();
                clockCycles = 0;
                return null;
            case "pause":
                if (running)
                    Stop(M, "pause");
                return null;
            case "step":
                running = false;
                called = false;
                StepOnce();
                return null;
            case "stepOver":
                StepOver();
                return null;
            case "stepOut":
                StepOut();
                return null;
            case "run":
                return RunUntil(args);
            case "call":
                return Call(args);

            // 止まる条件。
            case "breakpoints":
                breakpoints = Addresses(args);
                ApplyBreakpoints(M);
                return null;
            case "watchReads":
                // このアドレスのどれかを命令が読んだら、すぐに止まる（BASIC の行の実行を捕まえる）。
                var list = Addresses(args);
                Native.e500_debug_watch_reads(M.Handle, list.Length == 0 ? null : list, list.Length, Int(args, "after", -1));
                return null;

            // レジスタとメモリ。
            case "registers":
                return Registers(M);
            case "setRegister":
                M.SetRegister(Str(args, "name"), (uint)Int(args, "value"));
                return Registers(M);
            case "read":
                return new JsonObject { ["data"] = Convert.ToBase64String(M.Read(Int(args, "address"), Int(args, "length"))) };
            case "write":
                WriteMemory(args);
                return null;
            case "imem":
                return new JsonObject { ["data"] = Convert.ToBase64String(M.InternalMemory()) };
            case "imem.write":
                WriteInternalMemory(args);
                return null;
            case "callstack":
                return new JsonArray([.. M.Frames().Select(f => (JsonNode)new JsonObject { ["site"] = f.Site, ["target"] = f.Target, ["sp"] = f.Sp, ["interrupt"] = f.Interrupt })]);
            case "disassemble":
                return Disassemble(M, Int(args, "address"), Int(args, "count", 16), Int(args, "before", 0));
            case "area":
                return M.MachineCodeArea() is { } area ? new JsonObject { ["start"] = area.Start, ["size"] = area.Size } : null;
            case "reserve":
                return Reserve(M, Int(args, "size"));

            // キー。
            case "key":
                M.Key(Str(args, "name"), Bool(args, "down", true));
                return null;
            case "tap":
                M.Tap(Str(args, "name"));
                return null;
            case "type":
                return new JsonObject { ["skipped"] = M.Type(Str(args, "text")) };
            case "releaseKeys":
                M.ReleaseKeys();
                return null;

            // 画面と音。
            case "frames.on":
                framesOn = Bool(args, "on", true);
                return null;
            case "screen":
                var pixels = M.Pixels();
                return Screen(M, pixels, true, Grey(ShadeNow(M, pixels), pixels));
            case "scan":
                // 前の scan（か frame）から、液晶の走査で読まれた値。1 点 1 バイト。コアが返せなければ null。
                return new JsonObject { ["scan"] = M.Scan() is { } scan ? Convert.ToBase64String(scan) : null };
            case "audio":
                return Audio();

            // 状態。
            case "state.save":
                return new JsonObject { ["data"] = Convert.ToBase64String(M.SaveState()) };
            case "state.load":
                Halt(M);
                ForgetCall(M);
                M.LoadState(Convert.FromBase64String(Str(args, "data")));
                SendFrame(M, true);
                return null;
            case "state.loadFile":
                Halt(M);
                ForgetCall(M);
                LoadStateFile(M, Str(args, "path"));
                SendFrame(M, true);
                return Info(M);

            // CE-140F。
            case "disk.mount":
                return MountDisk(args);
            case "disk.status":
                return new JsonObject { ["status"] = Native.e500_disk_status(M.Handle) };

            default:
                throw new ArgumentException(Lang.L($"不明なコマンド: {cmd}", $"Unknown command: {cmd}"));
        }
    }

    /// <summary>open: ROM を読み込んで本体を作る。前の本体は破棄する。</summary>
    /// <param name="args">rom（ROM のファイル）、ram と card（容量。KB）。</param>
    /// <returns>本体の情報（<see cref="Info"/>）。</returns>
    /// <remarks>作るのに失敗すると、本体のない状態になる。</remarks>
    static JsonObject Open(JsonObject args) {
        if (machine is not null)
            Halt(machine);
        returnAddress = null;
        beforeCall = null;
        breakpoints = [];
        machine?.Dispose();
        machine = null;
        var opened = new Machine(Str(args, "rom"), Int(args, "ram", 32), Int(args, "card", 0));
        machine = opened;
        // 前の本体の画面と同じでも、最初の画面は送る。
        lastPixels = [];
        lastSymbols = [];
        lastShade = null;
        lastScan = null;
        return Info(opened);
    }

    /// <summary>reset: リセットボタンを押す。動いていれば、止めずに初めから動かし続ける。</summary>
    /// <param name="args">clear（true なら内蔵 RAM も消す）。</param>
    static void Reset(JsonObject args) {
        ForgetCall(M);
        depth = -1;
        stepS = null;
        called = false;
        M.ReleaseKeys();
        Native.e500_reset(M.Handle, Bool(args, "clear", false) ? 1 : 0);
        Native.e500_debug_clear_frames(M.Handle);
        // リセットの前の時間はこの画面のものではないので、点の濃さを数え直す。
        M.Shade();
        clock.Restart();
        clockCycles = 0;
        SendFrame(M, true);
    }

    /// <summary>1 命令だけ動かして、止まったことを知らせる。</summary>
    static void StepOnce() {
        var reason = M.Step();
        Stop(M, reason == StopReason.Fault ? "exception" : StepReason(M));
    }

    /// <summary>stepOver: 1 命令を動かす。呼び出しなら、戻るまで実時間で動かす。</summary>
    static void StepOver() {
        running = false;
        called = false;

        // 命令を動かす前に、呼び出しかどうかと、戻ったときの P と S を調べておく。
        // CALL mn（04h、3 バイト）も CALLF lmn（05h、4 バイト）も、次の命令は同じ 64 KB の中。
        int before = M.Frames().Count;
        uint at = M.Register("P");
        byte op = M.Read((int)at, 1)[0];
        bool call = op is 0x04 or 0x05;
        uint next = (at & 0xf0000) | ((at + (op == 4 ? 3u : 4u)) & 0xffff);
        uint stack = M.Register("S");

        var reason = M.Step();
        if (reason == StopReason.Fault) {
            Stop(M, "exception");
            return;
        }
        // 呼び出しか、途中で受けた割り込みで履歴が 1 段増えたら、それが戻るまで動かす。
        if (M.Frames().Count > before) {
            Start(M, before + 1);
            // もう呼び出し先の先頭にいるので、そこのブレークポイントでも止まる。
            resume = false;
            if (call) {
                stepS = stack;
                stepNext = next;
            }
            return;
        }
        Stop(M, StepReason(M));
    }

    /// <summary>stepOut: 今のルーチンから戻るまで、実時間で動かす。呼び出しの中でなければ 1 命令だけ動かす。</summary>
    static void StepOut() {
        int count = M.Frames().Count;
        if (count == 0) {
            StepOnce();
            return;
        }
        Start(M, count);
    }

    /// <summary>run: 最高速で動かし、止まるまで応答を返さない（準備とテスト用）。</summary>
    /// <param name="args">cycles（上限。省くと 10 秒分）、settle、untilTyped（<see cref="RunFast"/> と同じ）。</param>
    /// <returns>reason（止まった理由）、cycles（動いたサイクル数）、pc。ルーチンが戻ったら registers、読み出しで止まったら address も。</returns>
    static JsonObject RunUntil(JsonObject args) {
        Halt(M);
        called = false;
        var (reason, ran) = RunFast(M, (long)(args["cycles"]?.GetValue<double>() ?? Machine.CpuHz * 10.0), Int(args, "settle", 0), Bool(args, "untilTyped", false));
        var result = new JsonObject { ["reason"] = reason, ["cycles"] = ran, ["pc"] = (int)M.Register("P") };
        if (reason == "return")
            result["registers"] = Returned(M);
        if (reason == "read")
            result["address"] = Native.e500_debug_read_hit(M.Handle);
        SendFrame(M, true);
        return result;
    }

    /// <summary>call: ルーチンを呼ぶ準備をする。動かすのは、この後の continue か run。</summary>
    /// <param name="args">entry（先頭のアドレス）、far（BASIC の CALL と同じ CALLF の形か。既定は true）、registers（渡すレジスタ）。</param>
    /// <returns>returnAddress（ルーチンが戻るアドレス）。</returns>
    /// <exception cref="InvalidOperationException">電源 OFF か、CPU が停止している。</exception>
    static JsonObject Call(JsonObject args) {
        Halt(M);
        int entry = Int(args, "entry") & 0xfffff;
        bool far = Bool(args, "far", true);
        // RET は下位 16 ビットだけを戻すので、near のリターンアドレスはルーチンと同じ 64 KB の中に置く。
        int back = far ? 0xffff2 : (entry & 0xf0000) | 0xfff2;

        // 呼ぶ前の CPU を覚える。すでに呼び出し中なら、最初に覚えたものを残す。
        var saved = Machine.RegisterIds.Keys.ToDictionary(name => name, name => M.Register(name));
        bool halted = (Native.e500_status(M.Handle) & 2) != 0;
        if (Native.e500_debug_call(M.Handle, entry, back, far ? 1 : 0) == 0)
            throw new InvalidOperationException(Lang.L("呼び出せません（電源 OFF か停止中）。", "Cannot call (the power is off or the CPU has stopped)."));
        beforeCall ??= (saved, halted);

        // 渡すレジスタは飛んだ後に入れる。P と S は呼び出しが決めたものなので変えない。
        if (args["registers"] is JsonObject given) {
            foreach (var (name, _) in given) {
                if (name is not ("P" or "S"))
                    M.SetRegister(name, (uint)Int(given, name));
            }
        }
        returnAddress = back;
        called = true;
        ApplyBreakpoints(M);
        return new JsonObject { ["returnAddress"] = back };
    }

    /// <summary>引数 addresses のアドレスの配列を読む。</summary>
    /// <param name="args">要求の引数。</param>
    /// <returns>下位 20 ビットにして、重なりを除いたアドレス。addresses がなければ空。</returns>
    static uint[] Addresses(JsonObject args) =>
        (args["addresses"] as JsonArray ?? []).Select(x => (uint)(x!.GetValue<double>()) & 0xfffff).Distinct().ToArray();

    /// <summary>write: RAM に書いて、画面を送る。</summary>
    /// <param name="args">address（先頭のアドレス）、data（base64）。</param>
    /// <exception cref="InvalidOperationException">RAM でないバイトがある（何も書かない）。</exception>
    static void WriteMemory(JsonObject args) {
        var data = Convert.FromBase64String(Str(args, "data"));
        if (!M.Write(Int(args, "address"), data))
            throw new InvalidOperationException(Lang.L($"{Int(args, "address"):X5}h から {data.Length} バイトは RAM ではないため書き込めません。", $"{data.Length} bytes from {Int(args, "address"):X5}h are not all RAM and cannot be written."));
        SendFrame(M, true);
    }

    /// <summary>imem.write: CPU の内部 RAM に書く。</summary>
    /// <param name="args">address（00h〜EEh）、data（base64）。</param>
    /// <exception cref="InvalidOperationException">範囲が EFh 以上にかかる（何も書かない）。</exception>
    static void WriteInternalMemory(JsonObject args) {
        var data = Convert.FromBase64String(Str(args, "data"));
        if (!M.WriteInternalMemory(Int(args, "address"), data))
            throw new InvalidOperationException(Lang.L("内部 RAM は 00h〜EEh だけ書き換えられます（EFh の AMC と F0h からの I/O は書くと動作が変わるため）。",
                "Only internal RAM 00h-EEh can be changed (the AMC at EFh and the I/O from F0h act when written)."));
    }

    /// <summary>audio: ブザーの音（48 kHz、モノラル、16 ビット）を、前に取り出してからの分だけ返す。</summary>
    /// <returns>samples（サンプルの数）、data（下位バイトが先の 16 ビットの並び。base64）。</returns>
    static JsonObject Audio() {
        // コアがためるのは 1 秒分までなので、それだけの場所があれば足りる。
        var samples = new short[48000];
        int count = Native.e500_audio(M.Handle, samples, samples.Length);
        var bytes = new byte[count * 2];
        Buffer.BlockCopy(samples, 0, bytes, 0, count * 2);
        return new JsonObject { ["samples"] = count, ["data"] = Convert.ToBase64String(bytes) };
    }

    /// <summary>disk.mount: 11 ピンのコネクタに CE-140F をつなぎ、フォルダをそのディスク（X:）にする。</summary>
    /// <param name="args">folder（フォルダ。null なら取り外す）、readOnly（true なら書き込み禁止）。</param>
    /// <returns>status（CE-140F の状態のビット）。</returns>
    /// <exception cref="InvalidOperationException">フォルダを開けない。</exception>
    static JsonObject MountDisk(JsonObject args) {
        string? folder = args["folder"]?.GetValue<string>();
        if (Native.e500_disk_mount(M.Handle, folder, Bool(args, "readOnly", false) ? 1 : 0) == 0 && folder is not null)
            throw new InvalidOperationException(Lang.L($"CE-140F にフォルダをつなげません: {folder}", $"Cannot connect the folder to the CE-140F: {folder}"));
        return new JsonObject { ["status"] = Native.e500_disk_status(M.Handle) };
    }

    /// <summary>本体の情報を応答の形にする。</summary>
    /// <param name="m">本体。</param>
    /// <returns>ROM のバージョンと大きさ、RAM の容量、CPU の速さ。</returns>
    static JsonObject Info(Machine m) => new() {
        ["romVersion"] = m.RomVersion, ["romKB"] = m.RomKB, ["internalKB"] = m.InternalKB, ["cardKB"] = m.CardKB, ["cpuHz"] = Machine.CpuHz
    };

    /// <summary>レジスタと CPU の状態を応答の形にする。</summary>
    /// <param name="m">本体。</param>
    /// <returns>レジスタの値、off（電源 OFF）、halt（HALT 中）、fault（未定義命令で停止）、cycles（サイクル数）。</returns>
    static JsonObject Registers(Machine m) {
        var result = new JsonObject();
        foreach (var name in new[] { "A", "IL", "BA", "I", "X", "Y", "U", "S", "P", "F" })
            result[name] = m.Register(name);
        int status = Native.e500_status(m.Handle);
        result["off"] = (status & 1) != 0;
        result["halt"] = (status & 2) != 0;
        result["fault"] = (status & 4) != 0;
        result["cycles"] = m.Cycles;
        return result;
    }

    /// <summary>RAM を消してリセットし、BASIC の RUN モードの入力待ちまで動かす。画面を見ながら、人と同じようにキーを押す。</summary>
    /// <param name="m">本体。</param>
    /// <param name="args">要求の引数（使わない）。</param>
    /// <returns>run と pro（今のモード）、screen（画面の文字）、log（試した回ごとの画面）。</returns>
    /// <exception cref="InvalidOperationException">10 回試しても RUN モードにならない。</exception>
    static JsonObject Boot(Machine m, JsonObject args) {
        Halt(m);
        ForgetCall(m);
        m.ReleaseKeys();
        Native.e500_reset(m.Handle, 1);
        Native.e500_debug_clear_frames(m.Handle);
        RunFast(m, Machine.CpuHz * 2, 0, false);

        var log = new StringBuilder();
        // 画面を出した後も ROM が忙しいあいだのキーは受け取られない（RAM が 256 KB だと、メインメニューがしばらく
        // キーを受け取らない）。そのため、キーを打つたびに 2 秒分動かして、効き目が出るのを待つ。
        for (int attempt = 0; attempt < 10; attempt++) {
            var (_, run, pro) = m.Mode();
            string text = m.ScreenText();
            log.AppendLine($"[{attempt}] {text.Replace("\n", " / ")}");
            if (run && !m.Mode().Busy)
                break;
            if (pro)
                m.Tap("BASIC");
            // 初めて電源を入れた本体が出す、RAM を初期化するかの問い。説明書のとおり Y で答える。
            else if (text.Contains("Y/N", StringComparison.OrdinalIgnoreCase) || text.Contains("(Y)", StringComparison.OrdinalIgnoreCase))
                m.Type("Y");
            // ROM はメニューから始まるので、はじめは F1 で BASIC を選ぶ。
            else if (attempt == 0)
                m.Tap("F1");
            else
                m.Tap("BASIC");
            RunFast(m, Machine.CpuHz * 6, Machine.CpuHz * 2, true);
        }

        SendFrame(m, true);
        var mode = m.Mode();
        var result = new JsonObject { ["run"] = mode.Run, ["pro"] = mode.Pro, ["screen"] = m.ScreenText(), ["log"] = log.ToString() };
        if (!mode.Run)
            throw new InvalidOperationException(Lang.L("BASIC の RUN モードになりませんでした。画面: ", "BASIC's RUN mode was not reached. Screen: ") + m.ScreenText().Replace("\n", " / "));
        return result;
    }

    /// <summary>機械語エリアを確保する。BASIC の画面で ROM のルーチンを呼ぶ行を打ち、その後 BASIC に戻す。</summary>
    /// <param name="m">本体。</param>
    /// <param name="size">確保する大きさ（バイト）。</param>
    /// <returns>確保できた start と size、screen（画面の文字）。</returns>
    /// <exception cref="InvalidOperationException">プログラムの実行中、RUN か PRO モードでない、または確保できない。</exception>
    static JsonObject Reserve(Machine m, int size) {
        Halt(m);
        var (busy, run, pro) = m.Mode();
        if (busy)
            throw new InvalidOperationException(Lang.L("BASIC のプログラムの実行中です。", "A BASIC program is running."));
        if (!run && !pro)
            throw new InvalidOperationException(Lang.L("機械語エリアの確保は BASIC の RUN か PRO モードで行います。", "The machine-code area is reserved in BASIC's RUN or PRO mode."));

        m.Tap("C-CE");
        m.Type(Machine.MachineCodeCommand(size) + "\n");
        RunFast(m, Machine.CpuHz * 20, Machine.CpuHz, true);
        // ROM のルーチンはメインメニューで終わるので、BASIC に入り直す。
        m.Tap("BASIC");
        RunFast(m, Machine.CpuHz * 5, Machine.CpuHz / 2, true);
        if (m.MachineCodeArea() is not { } area || area.Size < size)
            throw new InvalidOperationException(Lang.L($"機械語エリアを {size:X}h バイト確保できませんでした。画面: ", $"Could not reserve {size:X}h bytes for machine code. Screen: ") + m.ScreenText().Replace("\n", " / "));
        SendFrame(m, true);
        return new JsonObject { ["start"] = area.Start, ["size"] = area.Size, ["screen"] = m.ScreenText() };
    }

    /// <summary>エミュレータの状態ファイル（*.e500state）を読み込む。中身は JSON で、Data がコアの状態（base64）。</summary>
    /// <param name="m">本体。</param>
    /// <param name="path">状態ファイル。</param>
    /// <exception cref="InvalidDataException">JSON のオブジェクトでないか、Data がない。</exception>
    static void LoadStateFile(Machine m, string path) {
        var json = JsonNode.Parse(File.ReadAllText(path)) as JsonObject ?? throw new InvalidDataException(Lang.L("状態ファイルの形式が違います。", "Not a state file."));
        var data = Convert.FromBase64String(json["Data"]?.GetValue<string>() ?? throw new InvalidDataException(Lang.L("状態ファイルに Data がありません。", "The state file has no Data.")));
        m.LoadState(data);
    }

    // ---- 逆アセンブル ----

    /// <summary>アドレスの前後の命令を逆アセンブルする。</summary>
    /// <param name="m">本体。</param>
    /// <param name="address">基準のアドレス（下位 20 ビットを使う）。ここから始まる命令があるとみなす。</param>
    /// <param name="count"><paramref name="address"/> からの命令の数（1〜2000 に丸める）。</param>
    /// <param name="before"><paramref name="address"/> より前の命令の数。切れ目が見つからなければ、これより少なくなる。</param>
    /// <returns>命令ごとの address、bytes（16 進）、text、target（分岐先。なければ null）の配列。</returns>
    static JsonArray Disassemble(Machine m, int address, int count, int before) {
        // 前の命令を探すときと、読む長さを決めるときに使う、1 命令の長さの目安（バイト）。
        const int instructionLength = 6;
        address &= 0xfffff;
        count = Math.Clamp(count, 1, 2000);
        var result = new List<DecodedLine>();

        if (before > 0) {
            // 前の命令の切れ目は分からない。手前から 1 バイトずつ近づけてデコードし、ちょうど address で終わる並びのうち、
            // 行数がいちばん多いものを使う。
            List<DecodedLine> best = [];
            for (int back = Math.Min(address, before * instructionLength); back > 0; back--) {
                var aligned = Decode(m, address - back, back + 8).TakeWhile(l => l.Address < address).ToList();
                int end = aligned.Count == 0 ? -1 : aligned[^1].Address + aligned[^1].Bytes.Length;
                if (end == address && aligned.Count > best.Count)
                    best = aligned;
                if (best.Count >= before)
                    break;
            }
            result.AddRange(best.TakeLast(before));
        }

        int length = Math.Min(count * instructionLength + 8, 0x100000 - address);
        result.AddRange(Decode(m, address, length).Take(count));
        return new JsonArray([.. result.Select(l => (JsonNode)new JsonObject
        {
            ["address"] = l.Address,
            ["bytes"] = Convert.ToHexString(l.Bytes),
            ["text"] = (l.Mnemonic + " " + string.Join(",", l.Operands)).Trim(),
            ["target"] = l.BranchTarget
        })]);
    }

    /// <summary>メモリを読んで、先頭から順にデコードする。</summary>
    /// <param name="m">本体。</param>
    /// <param name="address">先頭のアドレス。</param>
    /// <param name="length">読むバイト数。0 以下なら何もしない。</param>
    /// <returns>デコードした行。最後の行は読んだ範囲の終わりで切れているかもしれないので、2 行以上あれば除く。</returns>
    static List<DecodedLine> Decode(Machine m, int address, int length) {
        if (length <= 0)
            return [];
        var bytes = m.Read(address, length);
        var image = InputImage.Read(bytes, InputFormat.Raw, address);
        var lines = new Disassembler().Disassemble(image, new DisassemblerOptions { GenerateLabels = false }).Lines;
        return lines.Count > 1 ? lines.Take(lines.Count - 1).ToList() : [.. lines];
    }

    /// <summary>応答か通知を、標準出力に 1 行で書く。どのスレッドから呼んでもよい。</summary>
    /// <param name="message">送るオブジェクト。</param>
    static void Send(JsonObject message) {
        var bytes = Encoding.UTF8.GetBytes(message.ToJsonString() + "\n");
        lock (writeLock) {
            stdout.Write(bytes);
            stdout.Flush();
        }
    }
}
