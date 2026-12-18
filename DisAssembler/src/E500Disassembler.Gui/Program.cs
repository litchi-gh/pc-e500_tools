// 画面のある逆アセンブラの入口（Windows だけ）。
namespace E500Disassembler.Gui;

/// <summary>プログラムの入口。</summary>
internal static class Program
{
    /// <summary>ウィンドウを開き、閉じるまで待つ。</summary>
    [STAThread]
    private static void Main() {
        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }
}
