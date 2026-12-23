// メッセージの言語の切り替え。文は L("日本語", "English") の形で、使う場所に 2 言語を並べて書く。
namespace E500DebugServer;

/// <summary>メッセージの言語（日本語か英語）。拡張が起動の引数 --lang ja|en で指定する。</summary>
internal static class Lang
{
    /// <summary>英語で出すなら true。既定は日本語。起動の引数を読むときに一度だけ決める。</summary>
    internal static bool English;

    /// <summary>今の言語の文を返す。</summary>
    /// <param name="ja">日本語の文。</param>
    /// <param name="en">英語の文。</param>
    /// <returns><see cref="English"/> が true なら <paramref name="en"/>、でなければ <paramref name="ja"/>。</returns>
    internal static string L(string ja, string en) => English ? en : ja;
}
