"""ビルドした e500asm を実際に動かして確かめる（python Assembler/tests/cli_smoke.py）。

オプション、出力の形、エラーのときに前の出力が残ることを見る。隣の Emulator フォルダに e500core.dll があれば（Windows）、
作った機械語をエミュレータの CPU でも動かす。本体の ROM は要らない。
"""
from pathlib import Path
import ctypes
import os
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "output"
OUT.mkdir(parents=True, exist_ok=True)
EXE = ROOT / "app" / ("e500asm.exe" if sys.platform == "win32" else "e500asm")
checks = 0


def run(*args, ok=True):
    """e500asm を 1 回動かし、終了コードを確かめる。

    args: コマンドラインの引数（Path も渡せる）
    ok: 成功（終了コード 0）を期待するなら True、失敗（1）を期待するなら False
    戻り値: 実行の結果（stdout、stderr を持つ）。終了コードが違えば AssertionError
    """
    global checks
    result = subprocess.run([str(EXE), *map(str, args)], capture_output=True, encoding="utf-8")
    assert result.returncode == (0 if ok else 1), (args, result.stdout, result.stderr)
    checks += 1
    return result


# 使い方とオプションの誤り
run("--help")
run("--version")
run("--bad-option", ok=False)
run("-o", ok=False)

# 日本語と空白を含むパス、出力の形（bin、リスト、シンボル、Intel HEX、CE-140F）
source = OUT / "日本語 ソース.asm"
source.write_text('ORG &B8000\nvalue: DB 1,2,3\n', encoding="utf-8")
binary, listing, symbols = [OUT / ("result." + ext) for ext in ("bin", "lst", "sym")]
run(source, "-o", binary, "-l", listing, "-s", symbols)
assert binary.read_bytes() == b"\x01\x02\x03"
assert "B8000" in listing.read_text(encoding="utf-8")
assert "value EQU $B8000" in symbols.read_text(encoding="utf-8")
run(source, "-o", OUT / "result.hex", "-f", "hex")
assert ":02000004000BEF" in (OUT / "result.hex").read_text()
run(source, "-o", OUT / "result_m.bin", "-f", "ce140f")
run(source, "-o", OUT / "result_raw.bin")
# CE-140F の形は、16 バイトのヘッダー（印、長さ、アドレス、実行アドレスなしの FF FF FF、00 0F）の後ろに本体が続く
_raw, _m = (OUT / "result_raw.bin").read_bytes(), (OUT / "result_m.bin").read_bytes()
assert _m[16:] == _raw and _m[:5].hex() == "ff00060110" and int.from_bytes(_m[5:8], "little") == len(_raw) and _m[11:16].hex() == "ffffff000f"

# 断る使い方：ソースへの上書き、出力どうしの重なり、範囲外の値、知らない形式
run(source, "-o", source, ok=False)
run(source, "-o", binary, "-l", binary, ok=False)
run(source, "--fill", "256", ok=False)
run(source, "--format", "elf", ok=False)

# アセンブルに失敗しても、前の出力は変わらない
before = binary.read_bytes()
source.write_text("MV A,256\n", encoding="utf-8")
error = run(source, "-o", binary, ok=False)
assert "(1): error:" in error.stderr and binary.read_bytes() == before

# リストを置き換えられなければ（Windows の読み取り専用のファイル）、本体も前のまま残り、エラーに置き換えられないパスが出る
if sys.platform == "win32":
    source.write_text("DB 9\n", encoding="utf-8")
    os.chmod(listing, stat.S_IREAD)
    try:
        error = run(source, "-o", binary, "-l", listing, ok=False)
    finally:
        os.chmod(listing, stat.S_IREAD | stat.S_IWRITE)
    assert str(listing) in error.stderr and binary.read_bytes() == before, error.stderr

# 文字コード：Shift-JIS は --encoding を付ければ読め、付けなければ（UTF-8 として）エラーになる
source.write_bytes("; 日本語コメント\nDB 42\n".encode("shift_jis"))
run(source, "--encoding", "shift_jis", "-o", binary)
assert binary.read_bytes() == b"*"
run(source, "-o", binary, ok=False)

# INCLUDE や INCBIN で読んだファイルには上書きしない
include = OUT / "empty.inc"
include.write_text("", encoding="utf-8")
source.write_text('INCLUDE "empty.inc"\nDB 1\n', encoding="utf-8")
run(source, "-o", include, ok=False)
source.write_text('INCBIN "result.bin"\n', encoding="utf-8")
run(source, "-o", binary, ok=False)

# -D の定数と、サンプルのソース
source.write_text("DB TEST\n", encoding="utf-8")
run(source, "-D", "TEST=42", "-o", binary)
assert binary.read_bytes() == b"*"
run(ROOT / "examples" / "sum.asm", "-o", OUT / "sum.bin")
assert (OUT / "sum.bin").read_bytes().hex() == "0800090a46017c011b0606"

# エミュレータの CPU で動かす。使うのは DLL の中に作った別の機械だけで、
# 動いているエミュレータや、その ROM、状態のファイル、設定には触れない。
dll_path = ROOT.parents[1] / "Emulator" / "app" / "e500core.dll"
if dll_path.exists():
    program = OUT / "cpu-smoke.asm"
    program.write_text("""
ORG $C0000
MV S,$BFFF0
CALL sum
MV ($10),A
MV ($EC),$20
MV ($ED),2
MV ($EE),3
MV (BP+4),$A5
MV (PX+5),$5A
MV (BP+PX),(BP+4)
MV (PX+1),(PY+4)
MV X,$B8100
MV [X],A
MVP ($30),$B8200
MV [($30)],A
MV ($12),[($30)]
MV I,3
MVL ($40),[X]
HALT
sum:
MV A,0
MV IL,10
loop:
ADD A,IL
DEC IL
JRNZ loop
RET
""", encoding="utf-8")
    run(program, "-o", OUT / "cpu-smoke.bin")
    code = (OUT / "cpu-smoke.bin").read_bytes()
    # 256 KB の ROM（C0000h〜FFFFFh）の先頭にプログラムを、最後の 3 バイトのリセットベクタに先頭のアドレスを置く
    rom = bytearray(256 * 1024)
    rom[:len(code)] = code
    rom[-3:] = (0xC0000).to_bytes(3, "little")

    # DLL の関数の引数と戻り値の型
    dll = ctypes.CDLL(str(dll_path))
    ptr = ctypes.c_void_p
    buf_type = ctypes.POINTER(ctypes.c_ubyte)
    dll.e500_create.argtypes = [buf_type, ctypes.c_int]
    dll.e500_create.restype = ptr
    dll.e500_run.argtypes = [ptr, ctypes.c_int]
    dll.e500_run.restype = ctypes.c_int
    dll.e500_reg.argtypes = [ptr, ctypes.c_int]
    dll.e500_reg.restype = ctypes.c_uint32
    dll.e500_status.argtypes = [ptr]
    dll.e500_status.restype = ctypes.c_int
    dll.e500_peek.argtypes = [ptr, ctypes.c_int]
    dll.e500_peek.restype = ctypes.c_int
    dll.e500_imem.argtypes = [ptr, buf_type]
    dll.e500_imem.restype = ctypes.c_int
    dll.e500_destroy.argtypes = [ptr]

    rom_buffer = (ctypes.c_ubyte * len(rom)).from_buffer_copy(rom)
    machine = dll.e500_create(rom_buffer, len(rom))
    assert machine
    try:
        assert dll.e500_run(machine, 1000) == 0
        # 状態のビット 1 は HALT で止まっている印
        assert dll.e500_status(machine) & 2, "CPU should halt"
        assert dll.e500_reg(machine, 0) == 55, "10+9+...+1 must be 55"
        # 内部 RAM：BP=20h、PX=2、PY=3 なので、(BP+4) は 24h、(PX+5) は 07h、(BP+PX) は 22h、(PX+1) は 03h
        internal = (ctypes.c_ubyte * 256)()
        assert dll.e500_imem(machine, internal) == 1
        for address, expected in [(0x10,55),(0x12,55),(0x24,0xA5),(7,0x5A),(0x22,0xA5),(3,0x5A),(0x40,55)]:
            assert internal[address] == expected, (address, expected, internal[address])
        assert dll.e500_peek(machine, 0xB8100) == 55
        assert dll.e500_peek(machine, 0xB8200) == 55
        checks += 12
        print("PASS: emulator execution (sum=55, call/return, PRE modes, indirect RAM, block transfer)")
    finally:
        dll.e500_destroy(machine)
else:
    print("SKIP: optional emulator execution; e500core.dll not found")
print(f"PASS: {checks} CLI / emulator checks")
