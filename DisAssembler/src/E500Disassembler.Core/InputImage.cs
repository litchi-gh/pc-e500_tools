// 逆アセンブルする入力（RAW と CE-140F の SAVE M）を読み、アドレスと本体に分ける。
namespace E500Disassembler;

/// <summary>入力の形式。</summary>
public enum InputFormat
{
    /// <summary>機械語だけのファイル。先頭のアドレスは別に指定する。</summary>
    Raw,
    /// <summary>CE-140F の <c>SAVE M</c> のファイル。16 バイトのヘッダーが付く。</summary>
    Ce140f
}

/// <summary>入力や設定の誤りで、逆アセンブルできないときの例外。</summary>
/// <param name="message">理由。</param>
public sealed class DisassemblyException(string message) : Exception(message);

/// <summary>メモリに置いた形の入力。</summary>
/// <param name="Payload">機械語（ヘッダーは除く）。</param>
/// <param name="Origin">先頭のアドレス。</param>
/// <param name="Format">元の形式。</param>
/// <param name="Header">元のヘッダー（CE-140F は 16 バイト、RAW は長さ 0）。</param>
public sealed record InputImage(byte[] Payload, int Origin, InputFormat Format, byte[] Header)
{
    /// <summary>CE-140F の <c>SAVE M</c> のヘッダーの長さ。</summary>
    private const int HeaderLength = 16;

    /// <summary>ヘッダーの中の位置：本体の長さ、先頭のアドレス、実行アドレス（どれも下位から 3 バイト）、終わりの 00 0F。</summary>
    private const int LengthAt = 5, OriginAt = 8, RunAt = 11, TailAt = 14;

    /// <summary>実行アドレスがないことを表す値（FF FF FF）。</summary>
    private const int NoRunAddress = 0xffffff;

    /// <summary>アドレス空間の大きさ（20 ビット、1 MB）。</summary>
    private const int AddressSpace = 0x100000;

    /// <summary>CE-140F のヘッダーの実行アドレス（<c>SAVE M "X:...",先頭,終わり,実行</c> が 11〜13 バイト目に書くもの）。なし（FF FF FF）と RAW では null。</summary>
    public int? RunAddress =>
        Format == InputFormat.Ce140f && Read24(Header, RunAt) is int run && run != NoRunAddress ? run : null;

    /// <summary>ファイルの中身を、形式に合わせて調べて読む。</summary>
    /// <remarks>間違った位置から逆アセンブルしないように、ヘッダーは 1 つでも違えば断る。</remarks>
    /// <param name="file">ファイルの中身。</param>
    /// <param name="format">入力の形式。</param>
    /// <param name="rawOrigin">RAW の先頭のアドレス（必須）。CE-140F では null でなければならない。</param>
    /// <returns>読んだ入力（<paramref name="file"/> とは別の配列）。</returns>
    /// <exception cref="DisassemblyException">アドレスの指定が形式と合わない、ヘッダーが違う、20 ビットの空間に入らない。</exception>
    public static InputImage Read(byte[] file, InputFormat format, int? rawOrigin = null) {
        if (format is not (InputFormat.Raw or InputFormat.Ce140f))
            throw new DisassemblyException("Unknown input format");
        if (format == InputFormat.Raw) {
            if (rawOrigin == null)
                throw new DisassemblyException("RAW input requires a start address (--org)");
            ValidateRange(rawOrigin.Value, file.Length);
            return new((byte[])file.Clone(), rawOrigin.Value, format, []);
        }

        if (rawOrigin != null)
            throw new DisassemblyException("CE-140F input uses the header address; --org is for RAW only");
        if (file.Length < HeaderLength)
            throw new DisassemblyException("CE-140F file is shorter than its 16-byte header");
        if (!file.AsSpan(0, 5).SequenceEqual(new byte[] { 0xff, 0, 6, 1, 0x10 }))
            throw new DisassemblyException("Not a CE-140F SAVE M machine-code header (expected FF 00 06 01 10)");
        if (!file.AsSpan(TailAt, 2).SequenceEqual(new byte[] { 0, 0x0f }))
            throw new DisassemblyException("Unsupported CE-140F header tail (expected 00 0F after the run address)");
        int run = Read24(file, RunAt);
        if (run != NoRunAddress && run >= AddressSpace)
            throw new DisassemblyException($"Run address {run:X6}h in the CE-140F header is beyond FFFFFh");
        int length = Read24(file, LengthAt), origin = Read24(file, OriginAt);
        if (length != file.Length - HeaderLength)
            throw new DisassemblyException($"Header length {length} does not match payload length {file.Length - HeaderLength}; no data was discarded");
        ValidateRange(origin, length);
        return new(file[HeaderLength..], origin, format, file[..HeaderLength]);
    }

    /// <summary>ファイルを読む。</summary>
    /// <param name="path">ファイルのパス。</param>
    /// <param name="format">入力の形式。</param>
    /// <param name="rawOrigin">RAW の先頭のアドレス（CE-140F では null）。</param>
    /// <returns>読んだ入力。</returns>
    /// <exception cref="DisassemblyException">大きすぎる、または形式が合わない。</exception>
    public static InputImage ReadFile(string path, InputFormat format, int? rawOrigin = null) {
        if (new FileInfo(path).Length > AddressSpace + HeaderLength)
            throw new DisassemblyException("Input exceeds the SC62015 1 MiB address space plus header");
        return Read(File.ReadAllBytes(path), format, rawOrigin);
    }

    /// <summary>本体に元のヘッダーを付け直す。</summary>
    /// <param name="payload">本体。ヘッダーに長さが入っているので、元と同じ長さでなければならない。</param>
    /// <returns>ファイルの中身。</returns>
    /// <exception cref="DisassemblyException">長さが違う。</exception>
    public byte[] Rewrap(byte[] payload) {
        if (payload.Length != Payload.Length)
            throw new DisassemblyException("Payload size changed; the saved header cannot be reused unchanged");
        return [.. Header, .. payload];
    }

    /// <summary>20 ビットのアドレス空間に収まるかを確かめる。</summary>
    /// <param name="origin">先頭のアドレス。</param>
    /// <param name="length">バイト数。</param>
    /// <exception cref="DisassemblyException">00000h〜FFFFFh に収まらない。</exception>
    internal static void ValidateRange(int origin, int length) {
        if (origin is < 0 or >= AddressSpace || length < 0 || (long)origin + length > AddressSpace)
            throw new DisassemblyException("Image must fit in addresses 00000h..FFFFFh");
    }

    /// <summary>下位から並んだ 3 バイトを読む。</summary>
    /// <param name="bytes">読む配列。</param>
    /// <param name="offset">最初のバイトの位置。</param>
    /// <returns>24 ビットの値。</returns>
    private static int Read24(byte[] bytes, int offset) =>
        bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16;
}
