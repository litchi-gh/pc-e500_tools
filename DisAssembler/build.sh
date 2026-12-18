#!/bin/sh
# テストを実行し、Linux か macOS 用の app/e500dasm をビルドする。.NET 10 SDK が要る。
# GUI は Windows Forms を使うので、ここではビルドしない。
#   ./build.sh               テストの後にビルドする
#   ./build.sh --test-only   テストだけ
set -e
cd "$(dirname "$0")"
# この PC に合わせた .NET の実行環境の名前（RID）
case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)  runtime=linux-x64 ;;
    Linux-aarch64) runtime=linux-arm64 ;;
    Darwin-x86_64) runtime=osx-x64 ;;
    Darwin-arm64)  runtime=osx-arm64 ;;
    *) echo "build.sh: unknown system: $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac
dotnet run --project tests/E500Disassembler.Tests -c Release
# 逆アセンブラは 1 命令ごとにアセンブラで照合するので、アセンブラのテストも行う
dotnet run --project ../Assembler/tests/E500Assembler.Tests -c Release
[ "$1" = "--test-only" ] && exit 0
dotnet publish src/E500Disassembler.Cli -c Release -r "$runtime" --self-contained true -p:PublishSingleFile=true -p:DebugType=None -o app
