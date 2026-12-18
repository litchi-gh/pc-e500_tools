// エミュレータのコア e500core の関数の宣言。関数の意味は Emulator/src/native/machine.cpp の説明と同じ。
using System.Reflection;
using System.Runtime.InteropServices;

namespace E500DebugServer;

/// <summary>
/// PC-E500 エミュレータのコア（e500core.dll、GPL-2.0-or-later）の関数。
/// </summary>
/// <remarks>
/// コアはこのプログラムの一部ではなく、実行時にエミュレータのフォルダから読み込む。
/// 引数の m はどれも <see cref="e500_create_config"/> が返した本体。成否を返す関数は、成功が 1、失敗が 0。
/// </remarks>
internal static class Native
{
    /// <summary>DllImport に書く名前。<see cref="Load"/> が、読み込んだライブラリに結び付ける。</summary>
    const string Dll = "e500core";
    /// <summary>読み込んだコアのハンドル。</summary>
    static IntPtr library;

    /// <summary>コアを読み込み、デバッグ用の関数がそろっているかを調べる。</summary>
    /// <param name="path">コアのファイル（e500core.dll、libe500core.so、libe500core.dylib）。</param>
    /// <exception cref="FileNotFoundException">ファイルがない。</exception>
    /// <exception cref="InvalidOperationException">デバッグ用の関数がない古いコア。</exception>
    internal static void Load(string path) {
        if (!File.Exists(path))
            throw new FileNotFoundException(Lang.L($"e500core.dll が見つかりません: {path}", $"e500core.dll was not found: {path}"));

        // 名前 e500core の解決を差し替え、指定されたファイルだけを使う。
        library = NativeLibrary.Load(path);
        NativeLibrary.SetDllImportResolver(Assembly.GetExecutingAssembly(), (name, _, _) => name == Dll ? library : IntPtr.Zero);

        // 必ず要る関数。ないまま動かすと途中で失敗するので、起動のときに断る。
        foreach (var export in new[] { "e500_debug_run", "e500_debug_step", "e500_debug_frames", "e500_debug_call", "e500_debug_halt", "e500_debug_watch_reads", "e500_set_reg" })
            if (!NativeLibrary.TryGetExport(library, export, out _))
                throw new InvalidOperationException(Lang.L($"この e500core.dll にはデバッグ用の関数 {export} がありません。新しいエミュレータの e500core.dll を指定してください: {path}", $"This e500core.dll lacks the debugger function {export}. Give the e500core.dll of a newer emulator: {path}"));

        // なくても動く関数は、あるかどうかだけを覚える。
        HasDuty = NativeLibrary.TryGetExport(library, "e500_pixels_duty", out _);
        HasScan = NativeLibrary.TryGetExport(library, "e500_pixels_scan", out _);
    }

    /// <summary>コアが、点いていた時間の割合を返せるか（エミュレータ 0.2.1 から）。点滅で出す灰色に使う。</summary>
    internal static bool HasDuty {
        get; private set;
    }
    /// <summary>コアが、液晶の走査で読まれた値を返せるか（エミュレータ 0.4.0 から）。実機に近い残像に使う。</summary>
    internal static bool HasScan {
        get; private set;
    }

    // ---- 本体 ----

    /// <summary>本体を作ってリセットする。使い終わったら <see cref="e500_destroy"/> で破棄する。</summary>
    /// <param name="rom">ROM イメージ（256 KB か 384 KB）。</param>
    /// <param name="size"><paramref name="rom"/> のバイト数。</param>
    /// <param name="ram">内蔵 RAM の容量（KB）。</param>
    /// <param name="card">RAM カードの容量（KB。0 ならカードなし）。</param>
    /// <returns>本体。ROM か容量が正しくなければ <see cref="IntPtr.Zero"/>。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern IntPtr e500_create_config(byte[] rom, int size, int ram, int card);

    /// <summary>本体を破棄する。</summary>
    /// <param name="m">本体。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_destroy(IntPtr m);

    /// <summary>リセットボタンを押す。サイクル数も 0 に戻る。</summary>
    /// <param name="m">本体。</param>
    /// <param name="clearInternal">0 以外なら、内蔵 RAM も消す（すべて FFh）。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_reset(IntPtr m, int clearInternal);

    /// <summary>RAM の容量を返す。</summary>
    /// <param name="m">本体。</param>
    /// <param name="card">0 なら内蔵 RAM、0 以外なら RAM カード。</param>
    /// <returns>容量（KB）。カードがなければ 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_capacity(IntPtr m, int card);

    /// <summary>内蔵 RAM か RAM カードの全体を読み書きする。</summary>
    /// <param name="m">本体。</param>
    /// <param name="card">0 なら内蔵 RAM、0 以外なら RAM カード。</param>
    /// <param name="data">読み出し先か、書く中身。</param>
    /// <param name="size"><paramref name="data"/> のバイト数。容量と同じであること。</param>
    /// <param name="write">0 なら読む、0 以外なら書く。</param>
    /// <returns>成功なら 1、大きさが違うかカードがなければ 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_memory(IntPtr m, int card, byte[] data, int size, int write);

    // ---- キー ----

    /// <summary>キーを押す、または離す。</summary>
    /// <param name="m">本体。</param>
    /// <param name="row">キーの行列の行（0〜11）。</param>
    /// <param name="bit">行の中のビット（0〜7）。</param>
    /// <param name="down">0 以外なら押す、0 なら離す。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_key(IntPtr m, int row, int bit, int down);

    /// <summary>すべてのキーを離す。</summary>
    /// <param name="m">本体。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_release_keys(IntPtr m);

    // ---- 液晶 ----

    /// <summary>液晶の今の点を読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="pixels">240 × 32 バイトの読み出し先（行の順）。点いていれば 1、消えていれば 0。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_pixels(IntPtr m, [Out] byte[] pixels);

    /// <summary>前に呼んでから、それぞれの点が点いていた時間の割合を読む（<see cref="HasDuty"/> のときだけ使える）。</summary>
    /// <param name="m">本体。</param>
    /// <param name="duty">240 × 32 バイトの読み出し先（行の順）。0〜255。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_pixels_duty(IntPtr m, [Out] byte[] duty);

    /// <summary>
    /// 前に呼んでから、液晶の走査でその行が選ばれたうち、点が点いていた割合を読む
    /// （<see cref="HasScan"/> のときだけ使える）。
    /// </summary>
    /// <param name="m">本体。</param>
    /// <param name="scan">240 × 32 バイトの読み出し先（行の順）。0〜255。選ばれなかった行は、前の状態のまま。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_pixels_scan(IntPtr m, [Out] byte[] scan);

    // ---- CPU、シンボル、メモリ ----

    /// <summary>レジスタを読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="id">レジスタの番号（<see cref="Machine.RegisterIds"/>）。</param>
    /// <returns>レジスタの値。番号が範囲の外なら 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern uint e500_reg(IntPtr m, int id);

    /// <summary>レジスタを書く。</summary>
    /// <param name="m">本体。</param>
    /// <param name="id">レジスタの番号（<see cref="Machine.RegisterIds"/>）。</param>
    /// <param name="value">書く値。レジスタの幅に切り詰められる。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_set_reg(IntPtr m, int id, uint value);

    /// <summary>CPU の状態を返す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>ビットの組み合わせ。1 は電源 OFF、2 は HALT、4 は未定義命令で停止。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_status(IntPtr m);

    /// <summary>液晶のシンボル（BUSY、RUN、PRO など）のビットを読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="index">表示 RAM のページ（0〜7）。シンボルがあるのは 0、4、5、6。</param>
    /// <returns>そのページのシンボルのビット。表示が OFF なら 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_symbols(IntPtr m, int index);

    /// <summary>LCD などの I/O に触れずに、メモリを読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="address">先頭のアドレス（0〜FFFFFh）。</param>
    /// <param name="data">読み出し先。</param>
    /// <param name="length">読むバイト数（1 以上）。</param>
    /// <returns>成功なら 1、範囲が正しくなければ 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_dump(IntPtr m, int address, [Out] byte[] data, int length);

    /// <summary>範囲がすべて RAM のときだけ書く。</summary>
    /// <param name="m">本体。</param>
    /// <param name="address">先頭のアドレス（0〜FFFFFh）。</param>
    /// <param name="data">書く中身。</param>
    /// <param name="length">書くバイト数（1 以上）。</param>
    /// <returns>成功なら 1。RAM でないバイトが 1 つでもあれば、何も書かずに 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_write(IntPtr m, int address, byte[] data, int length);

    /// <summary>CPU の内部 RAM を読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="data">256 バイトの読み出し先（00h〜FFh の順）。</param>
    /// <returns>成功なら 1。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_imem(IntPtr m, [Out] byte[] data);

    /// <summary>リセットからの CPU のサイクル数を返す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>サイクル数（1 秒は <see cref="Machine.CpuHz"/>）。状態を読み込むと、保存したときの値になる。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern ulong e500_cycles(IntPtr m);

    // ---- 状態の保存と、音 ----

    /// <summary>状態のデータの大きさを返す。</summary>
    /// <returns>バイト数。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_state_size();

    /// <summary>状態を保存する。</summary>
    /// <param name="m">本体。</param>
    /// <param name="data">書き込み先。</param>
    /// <param name="size"><paramref name="data"/> のバイト数。<see cref="e500_state_size"/> と同じであること。</param>
    /// <returns>成功なら 1、周辺機器の通信中などで保存できなければ 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_save(IntPtr m, [Out] byte[] data, int size);

    /// <summary>状態を読み込む。RAM の容量も、保存したときのものになる。</summary>
    /// <param name="m">本体。</param>
    /// <param name="data">状態のデータ。</param>
    /// <param name="size"><paramref name="data"/> のバイト数。</param>
    /// <returns>成功なら 1。別の ROM のものなど、読み込めないデータなら何も変えずに 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_load(IntPtr m, byte[] data, int size);

    /// <summary>たまったブザーの音を取り出す（48 kHz、モノラル、16 ビット）。</summary>
    /// <param name="m">本体。</param>
    /// <param name="data">取り出し先（古い順）。</param>
    /// <param name="count">取り出すサンプルの数の上限。</param>
    /// <returns>取り出したサンプルの数。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_audio(IntPtr m, [Out] short[] data, int count);

    // ---- デバッグ ----

    /// <summary>ブレークポイントを、渡したものに置き換える。</summary>
    /// <param name="m">本体。</param>
    /// <param name="list">アドレス。null なら全部外す。</param>
    /// <param name="count">アドレスの数。0 なら全部外す。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_debug_breakpoints(IntPtr m, uint[]? list, int count);

    /// <summary>ブレークポイントなどで止まるか、決めたサイクルになるまで動かす。</summary>
    /// <param name="m">本体。</param>
    /// <param name="cycles">動かすサイクル数の上限。</param>
    /// <param name="flags">1 なら、最初の命令ではブレークポイントを見ない。</param>
    /// <param name="depth">0 以上なら、呼び出し履歴がこの数より少なくなったら止まる。負なら見ない。</param>
    /// <returns>止まった理由（<see cref="StopReason"/> の番号）。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_run(IntPtr m, int cycles, int flags, int depth);

    /// <summary>1 命令だけ動かす（PRE とその命令は 1 つと数える）。ブレークポイントは見ない。</summary>
    /// <param name="m">本体。</param>
    /// <returns>動かしたら 0、未定義命令なら 1。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_step(IntPtr m);

    /// <summary>呼び出し履歴を古い順に読む。</summary>
    /// <param name="m">本体。</param>
    /// <param name="output">
    /// <paramref name="max"/> × 4 個の読み出し先。1 段が 4 つの数（呼んだアドレス、飛び先、積んだ後の S、割り込みなら 1）。
    /// null なら数だけを返す。
    /// </param>
    /// <param name="max">読む段数の上限。</param>
    /// <returns>履歴の全部の段数（読んだ段数ではない）。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_frames(IntPtr m, [Out] uint[]? output, int max);

    /// <summary>リターンアドレスを S スタックに積んで、ルーチンの先頭に飛ぶ（動かしはしない）。</summary>
    /// <param name="m">本体。</param>
    /// <param name="entry">飛び先のアドレス。</param>
    /// <param name="returnAddress">リターンアドレス。</param>
    /// <param name="far">0 以外なら CALLF（RETF で戻る）、0 なら CALL（RET で戻る）の形で積む。</param>
    /// <returns>成功なら 1、電源 OFF か CPU の停止中なら 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_call(IntPtr m, int entry, int returnAddress, int far);

    /// <summary>呼び出し履歴を空にする。</summary>
    /// <param name="m">本体。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_debug_clear_frames(IntPtr m);

    /// <summary>HALT の状態を変える。</summary>
    /// <param name="m">本体。</param>
    /// <param name="on">0 以外なら HALT にする、0 なら解く。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_debug_halt(IntPtr m, int on);

    /// <summary>読まれたら止まるアドレスを、渡したものに置き換える。</summary>
    /// <param name="m">本体。</param>
    /// <param name="list">アドレス。null なら全部外す。</param>
    /// <param name="count">アドレスの数。0 なら全部外す。</param>
    /// <param name="after">0 以上なら、読んだ命令の後の P がこのアドレスのときだけ止まる。負なら絞らない。</param>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern void e500_debug_watch_reads(IntPtr m, uint[]? list, int count, int after);

    /// <summary>最後に <see cref="StopReason.Read"/> で止まったときの、読まれたアドレスを返す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>アドレス。止まっていなければ -1。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_read_hit(IntPtr m);

    /// <summary>CPU の内部 RAM（00h〜EEh だけ）に書く。</summary>
    /// <param name="m">本体。</param>
    /// <param name="at">先頭のアドレス（00h〜EEh）。</param>
    /// <param name="data">書く中身。</param>
    /// <param name="length">書くバイト数（1 以上）。</param>
    /// <returns>成功なら 1。範囲が EEh を超えれば、何も書かずに 0。</returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_debug_write_imem(IntPtr m, int at, byte[] data, int length);

    // ---- CE-140F ----

    /// <summary>CE-140F をつなぎ、フォルダをそのディスクにする。</summary>
    /// <param name="m">本体。</param>
    /// <param name="folder">フォルダ。なければ作られる。null なら取り外す。</param>
    /// <param name="readOnly">0 以外なら書き込み禁止にする。</param>
    /// <returns>成功なら 1、フォルダを開けなければ何も変えずに 0。</returns>
    /// <remarks>パスは Windows では UTF-16、ほかでは UTF-8 で渡す（CharSet.Auto）。</remarks>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Auto)]
    internal static extern int e500_disk_mount(IntPtr m, string? folder, int readOnly);

    /// <summary>CE-140F の状態を返す。</summary>
    /// <param name="m">本体。</param>
    /// <returns>
    /// ビットの組み合わせ。1 は接続中、2 は書き込み禁止、4 は通信中、8 は直前のコマンドがエラー、16 は今は状態を保存できない。
    /// つながっていなければ 0。
    /// </returns>
    [DllImport(Dll, CallingConvention = CallingConvention.Cdecl)]
    internal static extern int e500_disk_status(IntPtr m);
}
