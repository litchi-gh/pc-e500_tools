// 命令 1 つを機械語にする。オペランドの形を見分け、命令ごとの形と照合し、必要なら PRE を先頭に付ける。
using System.Text.RegularExpressions;

namespace E500Assembler;

/// <summary>SC62015 の命令 1 つを機械語にする。</summary>
/// <remarks>使い方：1 命令ごとに作り、<see cref="Encode"/> を 1 回呼ぶ（作ったバイトを中に持つので、使い回さない）。</remarks>
/// <param name="evaluate">オペランドの式を値にする関数。</param>
/// <param name="pc">命令のアドレス（相対分岐と 64 KB の境目の判定に使う）。</param>
/// <param name="strict">true なら、値が入りきらない・分岐が届かないなどを <see cref="AssemblyException"/> にする。false なら下位のビットだけを使う。</param>
/// <param name="lowLabel">
/// 式が、00000h〜0FFFFh にあるラベルかを答える関数（なければ null）。JP・JR の行き先が 0FFFFh 以下のとき、
/// true なら 00000h〜0FFFFh のアドレス、そうでなければ命令と同じ 64 KB の中のアドレスとみなす。
/// </param>
internal sealed class InstructionEncoder(
    Func<string, long> evaluate,
    int pc,
    bool strict,
    Func<string, bool>? lowLabel = null)
{
    /// <summary>レジスタの番号（0〜7）ごとの名前。</summary>
    private static readonly string[] Registers = ["A", "IL", "BA", "I", "X", "Y", "U", "S"];

    /// <summary>オペランドのない命令と、その 1 バイトの機械語。</summary>
    private static readonly Dictionary<string, int> Fixed = new() {
        ["NOP"] = 0x00, ["RETI"] = 0x01, ["RET"] = 0x06, ["RETF"] = 0x07,
        ["SC"] = 0x97, ["RC"] = 0x9f, ["TCL"] = 0xce, ["HALT"] = 0xde, ["OFF"] = 0xdf,
        ["WAIT"] = 0xef, ["IR"] = 0xfe, ["INT"] = 0xfe, ["RESET"] = 0xff
    };

    /// <summary>読み取ったオペランド 1 つ。</summary>
    /// <param name="Kind">
    /// 種類。R：レジスタ、B・F・IMR：そのレジスタ、M：内部 RAM ( )、ER：レジスタで指す外部メモリ [X] など、
    /// EI：内部 RAM のアドレスで指す外部メモリ [(n)]、EA：アドレスで指す外部メモリ [n]、V：値。
    /// </param>
    /// <param name="Text">式の文字列（M なら変位かアドレス、EA ならアドレス、V なら値。R などは書いたまま）。</param>
    /// <param name="Reg">レジスタの番号（0〜7。なければ -1）。</param>
    /// <param name="Mode">M のアドレスの形（0 (n)、1 (BP+n)、2 (PX/PY+n)、3 (BP+PX/PY)）。</param>
    /// <param name="Index">
    /// M なら使うポインタ（0 なし、1 PX、2 PY）。ER・EI ならモードのバイトの上位（0 そのまま、20h 後で増やす、30h 先に減らす、80h ＋変位、C0h −変位）。
    /// </param>
    /// <param name="Offset">ER・EI の変位の式（符号付き。なければ null）。</param>
    /// <param name="Inner">EI のアドレスを持つ内部 RAM のオペランド。</param>
    private sealed record Operand(
        string Kind,
        string Text,
        int Reg = -1,
        int Mode = 1,
        int Index = 0,
        string? Offset = null,
        Operand? Inner = null)
    {
        /// <summary>レジスタ（A・IL・BA・I・X・Y・U・S）か。B・F・IMR は含まない。</summary>
        public bool IsRegister => Kind == "R";

        /// <summary>レジスタ A か。</summary>
        public bool IsA => Kind == "R" && Reg == 0;

        /// <summary>内部 RAM か。</summary>
        public bool IsMemory => Kind == "M";

        /// <summary>外部メモリ（ER・EI・EA）か。</summary>
        public bool IsExternal => Kind.StartsWith('E');

        /// <summary>値（即値か行き先のアドレス）か。</summary>
        public bool IsValue => Kind == "V";
    }

    /// <summary>内部 RAM のアドレスの形（<see cref="Operand.Mode"/>）：(n)、(BP+n)、(PX+n) か (PY+n)、(BP+PX) か (BP+PY)。</summary>
    private const int Direct = 0, BpOffset = 1, PointerOffset = 2, BpPointer = 3;

    /// <summary>外部メモリのモードのバイトの上位：後で増やす [X++]、先に減らす [--X]、＋変位、−変位。下位 3 ビットはレジスタの番号。</summary>
    private const int PostIncrement = 0x20, PreDecrement = 0x30, PlusDisplacement = 0x80, MinusDisplacement = 0xc0;

    /// <summary>1 つ目（行）と 2 つ目（列）の内部 RAM のオペランドの形から決まる PRE。どちらも (BP+n) なら付けない（0）。</summary>
    private static readonly int[,] Prefixes = {
        { 0x32, 0x30, 0x33, 0x31 },
        { 0x22, 0x00, 0x23, 0x21 },
        { 0x36, 0x34, 0x37, 0x35 },
        { 0x26, 0x24, 0x27, 0x25 }
    };

    /// <summary>この命令の内部 RAM のオペランド（出てきた順。PRE を決めるのに使う）。</summary>
    private readonly List<Operand> internalOperands = [];

    /// <summary>作っている機械語（PRE は最後に先頭へ入れる）。</summary>
    private readonly List<byte> bytes = [];

    /// <summary>バイトを機械語の後ろに加える。</summary>
    /// <param name="values">加える値（下位 8 ビットを使う）。</param>
    private void Emit(params int[] values) {
        foreach (int value in values)
            bytes.Add((byte)value);
    }

    /// <summary>式を値にし、strict なら <paramref name="bits"/> ビットに入るかを確かめる。</summary>
    /// <param name="expression">式。</param>
    /// <param name="bits">ビット数。</param>
    /// <param name="signed">true なら負の値（−2^(bits−1) まで）も認める。</param>
    /// <returns>式の値（切り詰めない）。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private long Value(string expression, int bits, bool signed = false) {
        long value = evaluate(expression);
        long minimum = signed ? -(1L << (bits - 1)) : 0;
        if (strict && (value < minimum || value >= (1L << bits)))
            throw new AssemblyException($"Value {value} does not fit in {bits} bits");
        return value;
    }

    /// <summary>式の値を、下位から (bits+7)/8 バイトで機械語に加える。</summary>
    /// <param name="expression">式。</param>
    /// <param name="bits">ビット数（8・16・20・24）。</param>
    /// <param name="signed">true なら負の値も認める。</param>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private void Immediate(string expression, int bits, bool signed = false) {
        long value = Value(expression, bits, signed);
        value &= (1L << bits) - 1;
        for (int i = 0; i < (bits + 7) / 8; i++)
            Emit((int)(value >> (8 * i)));
    }

    /// <summary>オペランドの文字列を読み取る。式の中身は見ない。</summary>
    /// <param name="text">オペランド（例：<c>A</c>、<c>(BP+10h)</c>、<c>[X++]</c>、<c>[(20h)+3]</c>、<c>[0B0000h]</c>、<c>#12</c>）。</param>
    /// <returns>読み取ったオペランド。どれにも当たらなければ値（V。先頭の # は除く）。</returns>
    /// <exception cref="AssemblyException">外部メモリの書き方が正しくない（自動増減と変位の併用、閉じない括弧、X・Y・U・S 以外のレジスタなど）。</exception>
    private Operand Parse(string text) {
        string compact = Regex.Replace(text.ToUpperInvariant(), @"\s+", "");
        int register = Array.IndexOf(Registers, compact);
        if (register >= 0)
            return new("R", text, register);
        if (compact is "B" or "F" or "IMR")
            return new(compact, text);
        if (compact.StartsWith('(') && compact.EndsWith(')'))
            return Internal(text.Trim()[1..^1]);
        if (compact.StartsWith('[') && compact.EndsWith(']'))
            return ParseExternal(text.Trim()[1..^1].Trim(), compact);
        return new("V", text.StartsWith('#') ? text[1..] : text);
    }

    /// <summary>外部メモリのオペランドの、[ ] の中を読み取る。</summary>
    /// <param name="inside">[ ] の中（例：<c>X++</c>、<c>(20h)+3</c>、<c>0B0000h</c>）。</param>
    /// <param name="compact">空白を除いて大文字にした、[ ] を含む全体。</param>
    /// <returns>種類 ER・EI・EA のどれか。</returns>
    /// <exception cref="AssemblyException">自動増減と変位の併用、X・Y・U・S 以外のレジスタ、<see cref="ParseIndirect"/> の誤り。</exception>
    private static Operand ParseExternal(string inside, string compact) {
        // グループ：1 は --、2 はレジスタ、3 は ++、4 は変位の符号、5 は変位の残り。
        var match = Regex.Match(
            inside,
            @"^(--)?([XYUS])(\+\+)?(?:\s*([+-])\s*(.+))?$",
            RegexOptions.IgnoreCase);
        if (match.Success) {
            bool decrement = match.Groups[1].Success;
            bool increment = match.Groups[3].Success;
            bool displaced = match.Groups[4].Success;
            if ((decrement ? 1 : 0) + (increment ? 1 : 0) + (displaced ? 1 : 0) > 1)
                throw new AssemblyException("Cannot combine auto update and displacement");
            int register = Array.IndexOf(Registers, match.Groups[2].Value.ToUpperInvariant());
            int index = 0;
            if (decrement)
                index = PreDecrement;
            else if (increment)
                index = PostIncrement;
            else if (displaced)
                index = match.Groups[4].Value == "+" ? PlusDisplacement : MinusDisplacement;
            string? offset = displaced ? match.Groups[4].Value + match.Groups[5].Value : null;
            return new("ER", inside, register, Index: index, Offset: offset);
        }
        if (inside.StartsWith('('))
            return ParseIndirect(inside);
        if (Regex.IsMatch(compact, @"^\[(?:A|IL|BA|I|B)(?:\]|[+-])"))
            throw new AssemblyException("External memory index must be X, Y, U or S");
        return new("EA", inside);
    }

    /// <summary>内部 RAM のアドレスで指す外部メモリ（<c>(n)</c> か <c>(n)±変位</c>）を読み取る。</summary>
    /// <param name="inside">[ ] の中。( で始まる。</param>
    /// <returns>種類 EI のオペランド。</returns>
    /// <exception cref="AssemblyException">括弧が閉じない、括弧の後ろが + でも - でもない。</exception>
    private static Operand ParseIndirect(string inside) {
        // はじめの ( に対応する ) を探す。
        int depth = 0, end = -1;
        for (int i = 0; i < inside.Length; i++) {
            if (inside[i] == '(')
                depth++;
            if (inside[i] == ')' && --depth == 0) {
                end = i;
                break;
            }
        }
        if (end < 0)
            throw new AssemblyException("Missing ')' in indirect address");

        var inner = Internal(inside[1..end]);
        string tail = inside[(end + 1)..].Trim();
        if (tail.Length == 0)
            return new("EI", inside, Index: 0, Offset: null, Inner: inner);
        if (tail[0] is not ('+' or '-'))
            throw new AssemblyException("Invalid indirect displacement");
        return new("EI", inside, Index: tail[0] == '+' ? PlusDisplacement : MinusDisplacement, Offset: tail, Inner: inner);
    }

    /// <summary>内部 RAM のオペランドの、( ) の中を読み取る。</summary>
    /// <param name="text">( ) の中（例：<c>BP+10h</c>、<c>PX-2</c>、<c>BP+PY</c>、<c>0ECh</c>）。</param>
    /// <returns>種類 M のオペランド（Text は変位かアドレスの式）。</returns>
    private static Operand Internal(string text) {
        string compact = Regex.Replace(text.ToUpperInvariant(), @"\s+", "");
        if (compact is "BP+PX" or "PX+BP")
            return new("M", "0", Mode: BpPointer, Index: 1);
        if (compact is "BP+PY" or "PY+BP")
            return new("M", "0", Mode: BpPointer, Index: 2);

        var match = Regex.Match(text, @"^\s*(BP|PX|PY)\s*(?:([+-])\s*(.+))?$", RegexOptions.IgnoreCase);
        if (!match.Success)
            return new("M", text, Mode: Direct);
        string name = match.Groups[1].Value.ToUpperInvariant();
        string offset = match.Groups[3].Success ? match.Groups[2].Value + match.Groups[3].Value : "0";
        return name switch {
            "BP" => new("M", offset, Mode: BpOffset, Index: 0),
            "PX" => new("M", offset, Mode: PointerOffset, Index: 1),
            _ => new("M", offset, Mode: PointerOffset, Index: 2)
        };
    }

    /// <summary>内部 RAM のオペランドの 1 バイト（アドレスか変位）を加え、PRE を決めるために覚える。</summary>
    /// <param name="operand">種類 M のオペランド。</param>
    /// <exception cref="AssemblyException">strict で、値が 8 ビットに入らない。</exception>
    private void Mem(Operand operand) {
        internalOperands.Add(operand);
        Immediate(operand.Text, 8, operand.Mode is BpOffset or PointerOffset);
    }

    /// <summary>レジスタの幅。</summary>
    /// <param name="register">レジスタの番号。</param>
    /// <returns>ビット数：A・IL は 8、BA・I は 16、X・Y・U・S は 20。</returns>
    private static int Width(int register) => register switch {
        < 2 => 8,
        < 4 => 16,
        _ => 20
    };

    /// <summary>外部メモリの種類に合わせて、オペコードを選ぶ。</summary>
    /// <param name="external">外部メモリのオペランド。</param>
    /// <param name="address">EA（アドレスで指す）のときの値。</param>
    /// <param name="register">ER（レジスタで指す）のときの値。</param>
    /// <param name="indirect">EI（内部 RAM のアドレスで指す）のときの値。</param>
    /// <returns>選んだ値。</returns>
    private static int ByExternalKind(Operand external, int address, int register, int indirect) => external.Kind switch {
        "EA" => address,
        "ER" => register,
        _ => indirect
    };

    /// <summary>外部メモリを使う命令を、オペコード・モードのバイト・内部 RAM・変位の順に加える。</summary>
    /// <param name="opcode">オペコード。</param>
    /// <param name="external">外部メモリのオペランド（ER・EI・EA）。</param>
    /// <param name="memory">一緒に使う内部 RAM のオペランド（なければ null）。</param>
    /// <param name="store">外部メモリへ書く向きか（内部 RAM のバイトの並ぶ順が変わる）。</param>
    /// <exception cref="AssemblyException">strict で、変位が 255 を超える。</exception>
    private void External(int opcode, Operand external, Operand? memory = null, bool store = false) {
        Emit(opcode);

        // アドレスで指す形は、モードのバイトがない。バイトはソースに書いた順に並ぶ。
        if (external.Kind == "EA") {
            if (memory != null && !store)
                Mem(memory);
            Immediate(external.Text, 20);
            if (memory != null && store)
                Mem(memory);
            return;
        }

        // 変位は符号から始まる 1 つの式なので、[X-1+2] は X+1 になる。
        // 0 のときは書いた符号を残す（[X-0] と [X+0] は別の符号）。
        long displacement = external.Offset == null ? 0 : evaluate(external.Offset);
        int index = external.Index;
        if (displacement != 0)
            index = displacement < 0 ? MinusDisplacement : PlusDisplacement;
        long magnitude = displacement < 0 ? -displacement : displacement;

        // long の最小値は符号を変えても負のままなので、負の値も断る。
        if (strict && (magnitude < 0 || magnitude > 255))
            throw new AssemblyException($"Value {magnitude} does not fit in 8 bits");

        Emit(index | (external.Kind == "ER" ? external.Reg : 0));
        if (external.Kind == "EI" && store)
            Mem(external.Inner!);
        if (memory != null)
            Mem(memory);
        if (external.Kind == "EI" && !store)
            Mem(external.Inner!);
        if (external.Offset != null)
            Emit((int)magnitude);
    }

    /// <summary>命令 1 つを機械語にする。内部 RAM のアドレスの形が (BP+n) 以外なら PRE を先頭に付ける。</summary>
    /// <param name="mnemonic">ニーモニック（大文字・小文字は問わない）。PRE も書ける。</param>
    /// <param name="arguments">オペランドの文字列（1 つずつ。空白は残っていてもよい）。</param>
    /// <returns>機械語（PRE を含む）。</returns>
    /// <exception cref="AssemblyException">知らない命令・オペランドの組、値が入りきらない、分岐が届かないなど。</exception>
    public byte[] Encode(string mnemonic, string[] arguments) {
        string name = mnemonic.ToUpperInvariant();
        if (Fixed.TryGetValue(name, out int fixedCode)) {
            if (arguments.Length != 0)
                throw new AssemblyException($"{name} takes no operands");
            return [(byte)fixedCode];
        }

        var operands = arguments.Select(Parse).ToArray();
        if (name == "PRE")
            return [ExplicitPrefix(operands)];

        bool encoded = operands.Length switch {
            1 => Unary(name, operands[0]),
            2 => Binary(name, operands[0], operands[1]),
            _ => false
        };
        if (!encoded)
            throw new AssemblyException($"Unsupported instruction or operands: {name} {string.Join(", ", arguments)}");
        if (internalOperands.Count > 0)
            InsertPrefix();
        return bytes.ToArray();
    }

    /// <summary>ソースに書いた PRE の値。</summary>
    /// <param name="operands">PRE のオペランド。</param>
    /// <returns>PRE のバイト。</returns>
    /// <exception cref="AssemblyException">値が 1 つでない、または strict で PRE の値でない。</exception>
    private byte ExplicitPrefix(Operand[] operands) {
        if (operands.Length != 1 || !operands[0].IsValue)
            throw new AssemblyException("PRE requires a byte value");
        int value = (int)Value(operands[0].Text, 8);
        if (strict && !(value is >= 0x21 and <= 0x27 or >= 0x30 and <= 0x37))
            throw new AssemblyException("PRE must be 21h..27h or 30h..37h (20h is reserved)");
        return (byte)value;
    }

    /// <summary>内部 RAM のオペランドのアドレスの形から PRE を決め、要れば先頭に入れる。</summary>
    /// <remarks>1 つ目と 2 つ目は、ソースの順ではなく機械語に出る順。1 つだけの命令は、2 つ目を (BP+n) とみなす（ESR-L のマニュアル 87 ページ）。</remarks>
    /// <exception cref="AssemblyException">1 つ目に PY、2 つ目に PX を使った。</exception>
    private void InsertPrefix() {
        for (int i = 0; i < internalOperands.Count; i++) {
            if (internalOperands[i].Index != 0 && internalOperands[i].Index != i + 1)
                throw new AssemblyException($"Internal operand {i + 1} must use {(i == 0 ? "PX" : "PY")}");
        }
        int first = internalOperands[0].Mode;
        int second = internalOperands.Count > 1 ? internalOperands[1].Mode : BpOffset;
        int prefix = Prefixes[first, second];
        if (prefix != 0)
            bytes.Insert(0, (byte)prefix);
    }

    /// <summary>オペランド 1 つの命令（JP・JR・CALL・PUSH・POP・INC・DEC・シフトなど）を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="operand">オペランド。</param>
    /// <returns>書けたら true。この命令とオペランドの組がなければ false。</returns>
    /// <exception cref="AssemblyException">strict で、分岐が 64 KB の境目をまたぐ、相対分岐が ±255 を超える、値が入りきらない。</exception>
    private bool Unary(string mnemonic, Operand operand) {
        switch (mnemonic) {
            case "JP" or "JPZ" or "JPNZ" or "JPC" or "JPNC" or "CALL" or "JPF" or "CALLF":
                return AbsoluteBranch(mnemonic, operand);
            case "JR" or "JRZ" or "JRNZ" or "JRC" or "JRNC":
                return RelativeBranch(mnemonic, operand);
            case "PUSHU" or "POPU":
                return UserStack(mnemonic == "PUSHU", operand);
            case "PUSHS" or "POPS":
                return SystemStack(mnemonic == "PUSHS", operand);
            case "INC" or "DEC":
                return IncrementDecrement(mnemonic == "INC" ? 0x6c : 0x7c, operand);
            case "ROR":
                return Shift(0xe4, operand);
            case "ROL":
                return Shift(0xe6, operand);
            case "SHR":
                return Shift(0xf4, operand);
            case "SHL":
                return Shift(0xf6, operand);
            case "DSLL" or "DSRL" when operand.IsMemory:
                Emit(mnemonic == "DSLL" ? 0xec : 0xfc);
                Mem(operand);
                return true;
            case "SWAP" when operand.IsA:
                Emit(0xee);
                return true;
            default:
                return false;
        }
    }

    /// <summary>行き先のアドレスを書く分岐（JP の仲間、CALL、JPF、CALLF）を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="operand">行き先。JP だけは、内部 RAM と X・Y・U・S も使える。</param>
    /// <returns>書けたら true。</returns>
    /// <exception cref="AssemblyException">strict で、行き先が 20 ビットに入らない、または JPF・CALLF でないのに 64 KB の境目をまたぐ。</exception>
    private bool AbsoluteBranch(string mnemonic, Operand operand) {
        if (mnemonic == "JP" && operand.IsMemory) {
            Emit(0x10);
            Mem(operand);
            return true;
        }
        if (mnemonic == "JP" && operand.IsRegister && operand.Reg >= 4) {
            Emit(0x11, operand.Reg);
            return true;
        }
        if (!operand.IsValue)
            return false;
        Emit(mnemonic switch {
            "JP" => 0x02,
            "JPF" => 0x03,
            "CALL" => 0x04,
            "CALLF" => 0x05,
            "JPZ" => 0x14,
            "JPNZ" => 0x15,
            "JPC" => 0x16,
            _ => 0x17
        });

        // JPF と CALLF は 20 ビットすべて、ほかは下位 16 ビットだけを書く（上位 4 ビットは今のアドレスのまま）。
        if (mnemonic.EndsWith('F')) {
            Immediate(operand.Text, 20);
            return true;
        }
        long target = Value(operand.Text, 20);
        bool crossesSegment = (target >> 16) != (pc >> 16);
        if (strict && crossesSegment && (target > 0xffff || lowLabel?.Invoke(operand.Text) == true))
            throw new AssemblyException(
                "Near branch crosses a 64 KiB segment; use JPF/CALLF or an explicit far-branch sequence");
        Emit((int)target, (int)(target >> 8));
        return true;
    }

    /// <summary>相対分岐（JR の仲間）を加える。向きはオペコードのビット 0、距離は次の 1 バイトに入る。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="operand">行き先のアドレス。+ か - で始まる式なら、そのまま距離とする。</param>
    /// <returns>書けたら true。</returns>
    /// <exception cref="AssemblyException">strict で、行き先が別の 64 KB にある、または距離が ±255 を超える。</exception>
    private bool RelativeBranch(string mnemonic, Operand operand) {
        if (!operand.IsValue)
            return false;
        string expression = operand.Text.Trim();
        bool isDistance = expression.StartsWith('+') || expression.StartsWith('-');
        long delta = isDistance ? evaluate(expression) : DistanceTo(expression);
        if (strict && Math.Abs(delta) > 255)
            throw new AssemblyException($"Relative branch out of range: {delta} (allowed -255..255)");
        int op = mnemonic switch {
            "JR" => 0x12,
            "JRZ" => 0x18,
            "JRNZ" => 0x1a,
            "JRC" => 0x1c,
            _ => 0x1e
        };
        Emit(op + (delta < 0 ? 1 : 0), (int)Math.Abs(delta));
        return true;
    }

    /// <summary>次の命令（PRE のない 2 バイトの後ろ）から行き先までの距離。</summary>
    /// <param name="expression">行き先の式。値が 10000h 未満なら、いちばん下の 64 KB のラベルでないかぎり、今の 64 KB の中とみなす。</param>
    /// <returns>−32768〜32767 の距離（64 KB の中で折り返す）。</returns>
    /// <exception cref="AssemblyException">strict で、行き先が 20 ビットに入らない、または別の 64 KB にある。</exception>
    private long DistanceTo(string expression) {
        long target = Value(expression, 20);
        if (target <= 0xffff && lowLabel?.Invoke(expression) != true)
            target += pc & 0xf0000;
        if (strict && (target >> 16) != (pc >> 16))
            throw new AssemblyException("Relative branch crosses a 64 KiB segment");
        long next = (pc + 2) & 0xffff | (pc & 0xf0000);
        long delta = (target - next) & 0xffff;
        return delta > 32767 ? delta - 65536 : delta;
    }

    /// <summary>ユーザースタックの命令（PUSHU・POPU）を加える。</summary>
    /// <param name="push">PUSHU なら true、POPU なら false。</param>
    /// <param name="operand">A〜Y のレジスタ、F、IMR。</param>
    /// <returns>書けたら true。</returns>
    private bool UserStack(bool push, Operand operand) {
        int code;
        if (operand.Kind == "F")
            code = 6;
        else if (operand.Kind == "IMR")
            code = 7;
        else if (operand.IsRegister && operand.Reg < 6)
            code = operand.Reg;
        else
            return false;
        Emit((push ? 0x28 : 0x38) + code);
        return true;
    }

    /// <summary>システムスタックの命令（PUSHS・POPS）を加える。</summary>
    /// <remarks>専用のオペコードがあるのは F だけ。ほかは MV [--S],x と MV x,[S++] にする（ESR-L のマニュアル 67 ページ）。</remarks>
    /// <param name="push">PUSHS なら true、POPS なら false。</param>
    /// <param name="operand">A〜Y のレジスタ、F、IMR。</param>
    /// <returns>書けたら true。</returns>
    private bool SystemStack(bool push, Operand operand) {
        // S（番号 7）の、先に減らす [--S] か、後で増やす [S++]。
        int stackMode = (push ? PreDecrement : PostIncrement) | 7;
        if (operand.Kind == "F")
            Emit(push ? 0x4f : 0x5f);
        else if (operand.Kind == "IMR") {
            // IMR は内部 RAM の FBh にある。
            Emit(push ? 0xe8 : 0xe0, stackMode);
            Mem(new("M", "0FBh", Mode: Direct));
        } else if (operand.IsRegister && operand.Reg < 6)
            Emit((push ? 0xb0 : 0x90) + operand.Reg, stackMode);
        else
            return false;
        return true;
    }

    /// <summary>INC・DEC を加える。</summary>
    /// <param name="op">レジスタのときのオペコード（内部 RAM なら次の番号）。</param>
    /// <param name="operand">レジスタか内部 RAM。</param>
    /// <returns>書けたら true。</returns>
    private bool IncrementDecrement(int op, Operand operand) {
        if (operand.IsRegister)
            Emit(op, operand.Reg);
        else if (operand.IsMemory) {
            Emit(op + 1);
            Mem(operand);
        } else
            return false;
        return true;
    }

    /// <summary>ROR・ROL・SHR・SHL を加える。</summary>
    /// <param name="op">A のときのオペコード（内部 RAM なら次の番号）。</param>
    /// <param name="operand">A か内部 RAM。</param>
    /// <returns>書けたら true。</returns>
    private bool Shift(int op, Operand operand) {
        if (operand.IsA)
            Emit(op);
        else if (operand.IsMemory) {
            Emit(op + 1);
            Mem(operand);
        } else
            return false;
        return true;
    }

    /// <summary>オペランド 2 つの命令（MV 系・算術・論理・比較・EX・ADCL など・PMDF）を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="destination">1 つ目（書き込み先）のオペランド。</param>
    /// <param name="source">2 つ目（元）のオペランド。</param>
    /// <returns>書けたら true。この命令とオペランドの組がなければ false。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private bool Binary(string mnemonic, Operand destination, Operand source) {
        switch (mnemonic) {
            case "MV":
                return MoveRegister(destination, source) || MoveMemory(0, destination, source);
            case "MVW":
                return MoveMemory(1, destination, source);
            case "MVP":
                return MoveMemory(2, destination, source);
            case "MVL":
                return MoveMemory(3, destination, source);
            case "ADD" or "SUB" or "ADC" or "SBC":
                return Arithmetic(mnemonic, destination, source);
            case "CMP" or "TEST" or "XOR" or "AND" or "OR":
                return CompareOrLogic(mnemonic, destination, source);
            case "EX" or "EXW" or "EXP" or "EXL" or "ADCL" or "SBCL" or "DADL" or "DSBL" or "CMPW" or "CMPP" or "MVLD":
                return MemoryPair(mnemonic, destination, source);
            case "PMDF" when destination.IsMemory && source.IsValue:
                Emit(0x47);
                Mem(destination);
                Immediate(source.Text, 8, true);
                return true;
            case "PMDF" when destination.IsMemory && source.IsA:
                Emit(0x57);
                Mem(destination);
                return true;
            default:
                return false;
        }
    }

    /// <summary>レジスタを使う MV を加える。</summary>
    /// <param name="destination">転送先。</param>
    /// <param name="source">転送元。</param>
    /// <returns>書けたら true。どちらもレジスタでない、または CPU にない組なら false。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private bool MoveRegister(Operand destination, Operand source) {
        if (destination.IsA && source.Kind == "B") {
            Emit(0x74);
            return true;
        }
        if (destination.Kind == "B" && source.IsA) {
            Emit(0x75);
            return true;
        }

        // レジスタどうしは 16 ビット以上のものだけ。
        if (destination.IsRegister && source.IsRegister && destination.Reg >= 2 && source.Reg >= 2) {
            Emit(0xfd, (destination.Reg << 4) | source.Reg);
            return true;
        }
        if (destination.IsRegister && source.IsValue) {
            Emit(0x08 + destination.Reg);
            Immediate(source.Text, Width(destination.Reg), true);
            return true;
        }
        if (destination.IsRegister && source.IsMemory) {
            Emit(0x80 + destination.Reg);
            Mem(source);
            return true;
        }
        if (destination.IsMemory && source.IsRegister) {
            Emit(0xa0 + source.Reg);
            Mem(destination);
            return true;
        }

        // S（番号 7）は、アドレスで指す外部メモリとしか転送できない。
        if (destination.IsRegister && source.IsExternal) {
            if (destination.Reg == 7 && source.Kind != "EA")
                return false;
            External(ByExternalKind(source, 0x88, 0x90, 0x98) + destination.Reg, source);
            return true;
        }
        if (source.IsRegister && destination.IsExternal) {
            if (source.Reg == 7 && destination.Kind != "EA")
                return false;
            External(ByExternalKind(destination, 0xa8, 0xb0, 0xb8) + source.Reg, destination, store: true);
            return true;
        }
        return false;
    }

    /// <summary>内部 RAM を使う MV・MVW・MVP・MVL を加える。</summary>
    /// <param name="width">0 が MV（1 バイト）、1 が MVW（2 バイト）、2 が MVP（3 バイト）、3 が MVL（I の数だけ）。</param>
    /// <param name="destination">転送先。</param>
    /// <param name="source">転送元。</param>
    /// <returns>書けたら true。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private bool MoveMemory(int width, Operand destination, Operand source) {
        if (destination.IsMemory && source.IsMemory) {
            Emit(0xc8 + width);
            Mem(destination);
            Mem(source);
            return true;
        }
        if (destination.IsMemory && source.IsValue && width < 3) {
            Emit(width == 2 ? 0xdc : 0xcc + width);
            Mem(destination);
            Immediate(source.Text, (width + 1) * 8, true);
            return true;
        }
        if (destination.IsMemory && source.IsExternal) {
            source = WithBlockDisplacement(width, source);
            int op = ByExternalKind(source, 0xd0, 0xe0, 0xf0) + width;
            if (width == 3 && source.Kind == "ER" && source.Offset != null)
                op = 0x56;
            External(op, source, destination);
            return true;
        }
        if (source.IsMemory && destination.IsExternal) {
            destination = WithBlockDisplacement(width, destination);
            int op = ByExternalKind(destination, 0xd8, 0xe8, 0xf8) + width;
            if (width == 3 && destination.Kind == "ER" && destination.Offset != null)
                op = 0x5e;
            External(op, destination, source, true);
            return true;
        }
        return false;
    }

    /// <summary>MVL の <c>[X]</c> を <c>[X+0]</c> にする。増減も変位もない形の MVL は CPU にない。</summary>
    /// <param name="width">MVL なら 3。ほかの値なら何もしない。</param>
    /// <param name="external">外部メモリのオペランド。</param>
    /// <returns>直したオペランド（直すところがなければ同じもの）。</returns>
    private static Operand WithBlockDisplacement(int width, Operand external) {
        if (width != 3 || external.Kind != "ER" || external.Index != 0)
            return external;
        return external with {
            Index = PlusDisplacement,
            Offset = "0"
        };
    }

    /// <summary>ADD・SUB・ADC・SBC を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="destination">書き込み先。</param>
    /// <param name="source">足すか引く値。</param>
    /// <returns>書けたら true。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private bool Arithmetic(string mnemonic, Operand destination, Operand source) {
        int op = mnemonic switch {
            "ADD" => 0x40,
            "SUB" => 0x48,
            "ADC" => 0x50,
            _ => 0x58
        };
        if (destination.IsA && source.IsValue) {
            Emit(op);
            Immediate(source.Text, 8, true);
            return true;
        }
        if (destination.IsMemory && source.IsValue) {
            Emit(op + 1);
            Mem(destination);
            Immediate(source.Text, 8, true);
            return true;
        }
        if (destination.IsA && source.IsMemory) {
            Emit(op + 2);
            Mem(source);
            return true;
        }
        if (destination.IsMemory && source.IsA) {
            Emit(op + 3);
            Mem(destination);
            return true;
        }

        // レジスタどうしは ADD と SUB だけで、書き込み先の幅が元の幅以上のもの。オペコードは書き込み先の幅で決まる。
        bool registers = destination.IsRegister && source.IsRegister;
        if (mnemonic is "ADD" or "SUB" && registers && Width(destination.Reg) >= Width(source.Reg)) {
            int form = Width(destination.Reg) switch {
                8 => 6,
                16 => 4,
                _ => 5
            };
            Emit(op + form, (destination.Reg << 4) | source.Reg);
            return true;
        }
        return false;
    }

    /// <summary>CMP・TEST・XOR・AND・OR を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="destination">1 つ目のオペランド。</param>
    /// <param name="source">2 つ目のオペランド。</param>
    /// <returns>書けたら true。</returns>
    /// <exception cref="AssemblyException">strict で、値が入りきらない。</exception>
    private bool CompareOrLogic(string mnemonic, Operand destination, Operand source) {
        int op = mnemonic switch {
            "CMP" => 0x60,
            "TEST" => 0x64,
            "XOR" => 0x68,
            "AND" => 0x70,
            _ => 0x78
        };
        if (destination.IsA && source.IsValue) {
            Emit(op);
            Immediate(source.Text, 8, true);
            return true;
        }
        if (destination.IsMemory && source.IsValue) {
            Emit(op + 1);
            Mem(destination);
            Immediate(source.Text, 8, true);
            return true;
        }
        if (destination.Kind == "EA" && source.IsValue) {
            Emit(op + 2);
            Immediate(destination.Text, 20);
            Immediate(source.Text, 8, true);
            return true;
        }
        if (destination.IsMemory && source.IsA) {
            Emit(op + 3);
            Mem(destination);
            return true;
        }
        if (destination.IsMemory && source.IsMemory && mnemonic != "TEST") {
            Emit(mnemonic == "CMP" ? 0xb7 : op + 6);
            Mem(destination);
            Mem(source);
            return true;
        }
        if (destination.IsA && source.IsMemory && mnemonic is "XOR" or "AND" or "OR") {
            Emit(op + 7);
            Mem(source);
            return true;
        }
        return false;
    }

    /// <summary>内部 RAM どうしの形を持つ命令（EX の仲間、10 進と複数バイトの加減算、CMPW・CMPP、MVLD）を加える。</summary>
    /// <param name="mnemonic">ニーモニック（大文字）。</param>
    /// <param name="destination">1 つ目のオペランド。</param>
    /// <param name="source">2 つ目のオペランド。</param>
    /// <returns>書けたら true。</returns>
    private bool MemoryPair(string mnemonic, Operand destination, Operand source) {
        int op = mnemonic switch {
            "EX" => 0xc0,
            "EXW" => 0xc1,
            "EXP" => 0xc2,
            "EXL" => 0xc3,
            "ADCL" => 0x54,
            "SBCL" => 0x5c,
            "DADL" => 0xc4,
            "DSBL" => 0xd4,
            "CMPW" => 0xc6,
            "CMPP" => 0xc7,
            _ => 0xcf
        };
        if (destination.IsMemory && source.IsMemory) {
            Emit(op);
            Mem(destination);
            Mem(source);
            return true;
        }
        switch (mnemonic) {
            case "EX" when destination.IsA && source.Kind == "B" || destination.Kind == "B" && source.IsA:
                Emit(0xdd);
                return true;
            case "EX" when destination.IsRegister && source.IsRegister && destination.Reg >= 2 && source.Reg >= 2:
                Emit(0xed, (destination.Reg << 4) | source.Reg);
                return true;
            case "ADCL" or "SBCL" or "DADL" or "DSBL" when destination.IsMemory && source.IsA:
                Emit(op + 1);
                Mem(destination);
                return true;
            // CMPW は 16 ビットの BA・I、CMPP は 20 ビットのレジスタと比べる。
            case "CMPW" when destination.IsMemory && source.IsRegister && source.Reg is 2 or 3:
            case "CMPP" when destination.IsMemory && source.IsRegister && source.Reg >= 4:
                Emit(op + 0x10, source.Reg);
                Mem(destination);
                return true;
            default:
                return false;
        }
    }
}
