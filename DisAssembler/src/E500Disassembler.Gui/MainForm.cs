// 逆アセンブラの画面：入力と設定を選び、結果を保存してプレビューに出す。
using System.Globalization;
using System.Text;

namespace E500Disassembler.Gui;

/// <summary>逆アセンブラのウィンドウ。</summary>
internal sealed class MainForm : Form
{
    /// <summary>入力のファイル。</summary>
    private readonly TextBox input = new() { Dock = DockStyle.Fill };

    /// <summary>ASM の保存先。</summary>
    private readonly TextBox output = new() { Dock = DockStyle.Fill };

    /// <summary>入力の形式（0 が RAW、1 が CE-140F）。</summary>
    private readonly ComboBox format = new() { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };

    /// <summary>RAW の先頭のアドレス（いつも 16 進）。</summary>
    private readonly TextBox origin = new() { Text = "B8000", Dock = DockStyle.Fill };

    /// <summary>分岐の行き先にラベルを付けるか。</summary>
    private readonly CheckBox labels = new() { Text = "分岐先ラベルを生成", Checked = true, AutoSize = true };

    /// <summary>コメントにアドレスを出すか。</summary>
    private readonly CheckBox addresses = new() { Text = "アドレスをコメント表示", Checked = true, AutoSize = true };

    /// <summary>コメントに機械語のバイトを出すか。</summary>
    private readonly CheckBox bytes = new() { Text = "機械語をコメント表示", Checked = true, AutoSize = true };

    /// <summary>逆アセンブルするボタン。動いている間は押せない。</summary>
    private readonly Button execute = new() { Text = "逆アセンブル", AutoSize = true, Padding = new(12, 4, 12, 4) };

    /// <summary>結果の ASM。</summary>
    private readonly TextBox preview = new() {
        Dock = DockStyle.Fill,
        Multiline = true,
        ReadOnly = true,
        ScrollBars = ScrollBars.Both,
        WordWrap = false,
        Font = new Font("Consolas", 10)
    };

    /// <summary>下端の状態の表示。</summary>
    private readonly ToolStripStatusLabel status = new() { Text = "入力ファイルと形式を選択してください" };

    /// <summary>画面の部品を並べ、操作を結び付ける。</summary>
    public MainForm() {
        Text = "PC-E500 逆アセンブラ";
        Width = 940;
        Height = 700;
        MinimumSize = new(720, 520);
        AllowDrop = true;
        format.Items.AddRange(["RAWデータ", "CE-140F SAVE M（16バイトヘッダ付き）"]);
        format.SelectedIndex = 0;

        // 入力の表：見出し、入力欄、右のボタンか説明の 3 列。
        var table = new TableLayoutPanel {
            Dock = DockStyle.Top,
            AutoSize = true,
            ColumnCount = 3,
            Padding = new Padding(10)
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        AddRow(table, 0, "入力ファイル", input, Button("参照...", BrowseInput));
        AddRow(table, 1, "入力形式", format, new Panel { Width = 1 });
        var originHint = new Label { Text = "16進数（例 B8000）", AutoSize = true, Anchor = AnchorStyles.Left };
        AddRow(table, 2, "RAW開始アドレス", origin, originHint);
        AddRow(table, 3, "出力ASM", output, Button("参照...", BrowseOutput));

        var options = new FlowLayoutPanel {
            Dock = DockStyle.Top,
            AutoSize = true,
            Padding = new Padding(10, 0, 10, 8)
        };
        options.Controls.AddRange([labels, addresses, bytes, execute]);
        var statusStrip = new StatusStrip();
        statusStrip.Items.Add(status);

        // Dock は後に足したものから場所を取るので、残りを使う preview を最初に足す。
        Controls.Add(preview);
        Controls.Add(options);
        Controls.Add(table);
        Controls.Add(statusStrip);

        format.SelectedIndexChanged += (_, _) => {
            origin.Enabled = format.SelectedIndex == 0;
        };
        execute.Click += async (_, _) => await ExecuteAsync();
        DragEnter += (_, e) => {
            if (e.Data?.GetDataPresent(DataFormats.FileDrop) == true)
                e.Effect = DragDropEffects.Copy;
        };
        DragDrop += (_, e) => {
            if (e.Data?.GetData(DataFormats.FileDrop) is string[] files && files.Length != 0)
                SetInput(files[0]);
        };
    }

    /// <summary>入力の表に 1 行を足す。</summary>
    /// <param name="table">足す先の表。</param>
    /// <param name="row">行の番号（0 から）。</param>
    /// <param name="title">見出し。</param>
    /// <param name="field">入力欄。</param>
    /// <param name="action">右の列に置くボタンか説明。</param>
    private static void AddRow(TableLayoutPanel table, int row, string title, Control field, Control action) {
        table.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        var label = new Label {
            Text = title,
            AutoSize = true,
            Anchor = AnchorStyles.Left,
            Margin = new Padding(3, 7, 8, 3)
        };
        table.Controls.Add(label, 0, row);
        table.Controls.Add(field, 1, row);
        table.Controls.Add(action, 2, row);
    }

    /// <summary>ボタンを作る。</summary>
    /// <param name="text">ボタンの文字。</param>
    /// <param name="click">押したときの処理。</param>
    /// <returns>作ったボタン。</returns>
    private static Button Button(string text, EventHandler click) {
        var button = new Button { Text = text, AutoSize = true };
        button.Click += click;
        return button;
    }

    /// <summary>入力のファイルを選ぶ。</summary>
    /// <param name="sender">押したボタン。</param>
    /// <param name="e">使わない。</param>
    private void BrowseInput(object? sender, EventArgs e) {
        using var dialog = new OpenFileDialog {
            Title = "RAWまたはCE-140F SAVE Mファイルを選択",
            Filter = "すべてのファイル (*.*)|*.*"
        };
        if (dialog.ShowDialog(this) == DialogResult.OK)
            SetInput(dialog.FileName);
    }

    /// <summary>入力のファイルを決め、保存先と、先頭の 5 バイトから見分けた形式の初期値を入れる。</summary>
    /// <param name="path">入力のファイル。フォルダや読めないファイルでもよい（実行したときに知らせる）。</param>
    private void SetInput(string path) {
        input.Text = path;
        output.Text = Path.ChangeExtension(path, ".asm");
        preview.Clear();
        try {
            byte[] head = new byte[16];
            using var file = File.OpenRead(path);
            bool hasHeader = file.ReadAtLeast(head, head.Length, false) == head.Length;
            bool saveM = hasHeader && head.AsSpan(0, 5).SequenceEqual(new byte[] { 0xff, 0, 6, 1, 0x10 });
            format.SelectedIndex = saveM ? 1 : 0;
        } catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException
            or NotSupportedException) {
            // フォルダや読めないファイルは、実行したときに知らせる。
        }
    }

    /// <summary>ASM の保存先を選ぶ。</summary>
    /// <param name="sender">押したボタン。</param>
    /// <param name="e">使わない。</param>
    private void BrowseOutput(object? sender, EventArgs e) {
        using var dialog = new SaveFileDialog {
            Title = "アセンブリソースの保存先",
            Filter = "Assembly source (*.asm)|*.asm|すべてのファイル (*.*)|*.*",
            FileName = Path.GetFileName(output.Text)
        };
        if (input.TextLength != 0)
            dialog.InitialDirectory = Path.GetDirectoryName(input.Text);
        if (dialog.ShowDialog(this) == DialogResult.OK)
            output.Text = dialog.FileName;
    }

    /// <summary>RAW の先頭のアドレスを読む。書き方はコマンドラインの --org と同じ。</summary>
    /// <returns>00000h〜FFFFFh のアドレス。</returns>
    /// <exception cref="DisassemblyException">16 進の数でない、または範囲の外。</exception>
    private int RawOrigin() {
        int value = -1;
        try {
            value = E500Assembler.Assembler.ParseAddress(origin.Text);
        } catch (E500Assembler.AssemblyException) {
            // 下の範囲の検査で、まとめて知らせる。
        }
        if (value is < 0 or > 0xfffff)
            throw new DisassemblyException("RAW開始アドレスは00000～FFFFFの16進数で指定してください");
        return value;
    }

    /// <summary>画面の設定で逆アセンブルし、保存してプレビューに出す。誤りはメッセージで知らせる。</summary>
    /// <returns>終わるまでのタスク。</returns>
    private async Task ExecuteAsync() {
        execute.Enabled = false;
        UseWaitCursor = true;
        status.Text = "逆アセンブル中...";
        try {
            string inPath = Path.GetFullPath(input.Text), outPath = Path.GetFullPath(output.Text);
            if (string.Equals(inPath, outPath, StringComparison.OrdinalIgnoreCase))
                throw new DisassemblyException("出力先は入力ファイルと別の名前にしてください");
            if (!Disassembler.MayReplace(outPath) && !ConfirmReplace(outPath)) {
                status.Text = "中止しました";
                return;
            }

            // 画面の値はここで読み、逆アセンブルは別のスレッドで行う。
            InputFormat selected = format.SelectedIndex == 0 ? InputFormat.Raw : InputFormat.Ce140f;
            int? address = selected == InputFormat.Raw ? RawOrigin() : null;
            var settings = new DisassemblerOptions {
                GenerateLabels = labels.Checked,
                ShowAddresses = addresses.Checked,
                ShowBytes = bytes.Checked
            };
            var result = await Task.Run(() => new Disassembler().DisassembleFile(inPath, selected, address, settings));
            await WriteAsync(outPath, result.Source);
            preview.Text = result.Source;
            status.Text = $"完了: {result.Image.Payload.Length}バイト / {result.InstructionCount}命令 / DB {result.DataByteCount}バイト  →  {outPath}";
        } catch (Exception ex) when (ex is DisassemblyException or IOException or UnauthorizedAccessException
            or ArgumentException) {
            status.Text = "エラー";
            MessageBox.Show(this, ex.Message, "逆アセンブルできません", MessageBoxButtons.OK, MessageBoxIcon.Error);
        } finally {
            UseWaitCursor = false;
            execute.Enabled = true;
        }
    }

    /// <summary>逆アセンブラが書いたものでないファイルを、置き換えてよいか尋ねる。</summary>
    /// <param name="path">保存先。</param>
    /// <returns>置き換えてよければ true。</returns>
    private bool ConfirmReplace(string path) =>
        MessageBox.Show(
            this,
            $"{path}\n\n逆アセンブラが作ったものではないファイルがあります。置き換えますか？",
            "出力先の確認",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning,
            MessageBoxDefaultButton.Button2) == DialogResult.Yes;

    /// <summary>一時ファイルに書いてから名前を変える。途中で書けなくなっても、前の結果は変わらない。</summary>
    /// <param name="path">保存先のフルパス。フォルダがなければ作る。</param>
    /// <param name="source">ASM の文字列（BOM のない UTF-8 で書く）。</param>
    /// <returns>終わるまでのタスク。</returns>
    private static async Task WriteAsync(string path, string source) {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            await File.WriteAllTextAsync(temp, source, new UTF8Encoding(false));
            File.Move(temp, path, true);
        } finally {
            if (File.Exists(temp))
                File.Delete(temp);
        }
    }
}
