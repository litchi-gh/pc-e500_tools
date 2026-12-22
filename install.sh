#!/bin/sh
# Linux と macOS に、コマンド e500、VS Code の拡張機能、PC-E500 のエミュレータを入れる。
# 入れる先は利用者のフォルダの中だけ。もう一度実行すると新しくなり、ROM とプログラムは残る。
#
#   sh install.sh [--rom FILE] [--vscode] [--no-emulator] [--vsix FILE] [--emulator FILE]
#
# 使う環境変数
#   POCKECOM_HOME   入れる先（既定は ~/pockecom）
#   E500_LANG       表示の言葉。ja で始まれば日本語（なければ LC_ALL、LC_MESSAGES、LANG の順に見る）
#   E500_AS_ROOT    空でなければ、root での実行を許す
set -eu

HOME_DIR=${POCKECOM_HOME:-$HOME/pockecom}
BIN_DIR=$HOME/.local/bin
NODE_LINE=latest-v22.x

case "${E500_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in ja*) JA=1 ;; *) JA= ;; esac
# say 日本語 英語: 表示の言葉に合う方を 1 行で出す。
say() { if [ -n "$JA" ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
# die 日本語 英語: メッセージを標準エラー出力に出して、終了コード 1 で終わる。
die() { say "$1" "$2" >&2; exit 1; }

# 使い方を出す。
usage() {
  say "sh install.sh [--rom ファイル] [--vscode] [--no-emulator] [--vsix ファイル] [--emulator ファイル]
  --rom ファイル       自分の ROM をエミュレータの rom フォルダにコピーする
  --vscode             VS Code がなければ入れる（Linux では管理者のパスワードを聞かれる）
  --no-emulator        エミュレータと .NET を入れない（書く、変換するだけのとき）
  --vsix ファイル      取ってくる代わりに、手元の .vsix を使う
  --emulator ファイル  取ってくる代わりに、手元の .tar.gz を使う" \
      "sh install.sh [--rom FILE] [--vscode] [--no-emulator] [--vsix FILE] [--emulator FILE]
  --rom FILE       Copy a ROM of yours into the emulator's rom folder
  --vscode         Install VS Code if it is not there (asks for the administrator's password on Linux)
  --no-emulator    Without the emulator and .NET (to write and convert only)
  --vsix FILE      Use this .vsix instead of the latest one
  --emulator FILE  Use this .tar.gz instead of the latest one"
}

# fetch URL [FILE]: URL の中身を FILE に保存する。FILE がなければ標準出力に出す。
fetch() {
  if command -v curl >/dev/null 2>&1; then
    if [ $# -gt 1 ]; then curl -fL --progress-bar -o "$2" "$1"; else curl -fsSL "$1"; fi
  elif command -v wget >/dev/null 2>&1; then
    if [ $# -gt 1 ]; then wget -nv -O "$2" "$1"; else wget -nv -O - "$1"; fi
  else die "curl か wget が要ります。" "curl or wget is needed."; fi
}

# need_sha256: sha256sum か shasum がなければ終わる。sha256 は $(…) の中で使うのでそこで止まれず、取ってくる前に呼ぶ。
need_sha256() { command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || die "sha256sum か shasum が要ります。" "sha256sum or shasum is needed."; }

# sha256 FILE: FILE の SHA-256 を出す。
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$1"); else sum=$(shasum -a 256 "$1"); fi
  printf '%s\n' "${sum%% *}"
}

# find_latest REPOSITORY ENDING: 最新のリリースから、名前に ENDING を含む最初のファイルの URL を ASSET に、
# SHA-256 の一覧の URL を SUMS に入れる（なければ空）。GitHub に聞けなければ終わる。
find_latest() {
  releases=$(fetch "https://api.github.com/repos/litchi-gh/$1/releases/latest") || die "GitHub から最新のリリースを調べられません。ネットワークを確かめて、もう一度実行してください。" "Cannot ask GitHub for the latest release. Check the network and run this again."
  urls=$(printf '%s\n' "$releases" | grep -o '"browser_download_url": *"[^"]*"' | cut -d'"' -f4) || urls=
  ASSET=$(printf '%s\n' "$urls" | grep -F -- "$2" | head -n 1) || ASSET=
  SUMS=$(printf '%s\n' "$urls" | grep 'SHA256[^/]*\.txt$' | head -n 1) || SUMS=
}

# get_latest FILE: find_latest の ASSET を FILE に保存し、同じリリースの SHA-256 の一覧と比べる。
get_latest() {
  need_sha256
  [ -n "$SUMS" ] || die "最新のリリースに SHA-256 の一覧がありません: ${ASSET%/*}" "The latest release has no list of SHA-256: ${ASSET%/*}"
  say "取得: $ASSET" "Getting $ASSET"
  fetch "$ASSET" "$1"
  fetch "$SUMS" > "$1.sums"
  # 一覧の行は「値 *名前」（sha256sum -c の形）。
  want=$(awk -v n="${ASSET##*/}" '{ f = $2; sub(/^\*/, "", f); sub(/\r$/, "", f) } f == n { print $1; exit }' "$1.sums")
  [ -n "$want" ] || die "SHA-256 の一覧に ${ASSET##*/} がありません。" "The list of SHA-256 has no ${ASSET##*/}."
  [ "$(sha256 "$1")" = "$want" ] || die "${ASSET##*/} が壊れています。もう一度実行してください。" "${ASSET##*/} is damaged. Run this again."
}

# latest REPOSITORY ENDING FILE: 最新のリリースから、名前に ENDING を含む最初のファイルを FILE に保存して確かめる。
latest() {
  find_latest "$1" "$2"
  [ -n "$ASSET" ] || die "最新のリリースに、名前が $2 で終わるファイルがありません: https://github.com/litchi-gh/$1/releases" "The latest release has no file that ends in $2: https://github.com/litchi-gh/$1/releases"
  get_latest "$3"
}

# unpack_zip FILE FOLDER: zip を展開する。unzip がなければ python3、それもなければ tar（zip を読める macOS の bsdtar）を使う。
unpack_zip() {
  if command -v unzip >/dev/null 2>&1; then unzip -q -o "$1" -d "$2"
  elif command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$1" "$2"
  else tar -xf "$1" -C "$2"; fi
}

# node_ok COMMAND: COMMAND が Node.js 20.12 以上か。
node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||a===20&&b>=12?0:1)' >/dev/null 2>&1; }

# Node.js を入れる。使えるものが PATH か前に入れた場所にあれば、何もしない。
install_node() {
  if command -v node >/dev/null 2>&1 && node_ok node; then return; fi
  if [ -x "$HOME_DIR/node/bin/node" ] && node_ok "$HOME_DIR/node/bin/node"; then return; fi
  say "Node.js を入れます（$HOME_DIR/node）。" "Installing Node.js ($HOME_DIR/node)."
  need_sha256
  # SHA-256 の一覧から、この PC 用のファイルの名前と、正しい値を知る。
  fetch "https://nodejs.org/dist/$NODE_LINE/SHASUMS256.txt" > "$WORK/sums"
  line=$(grep "node-v[0-9.]*-$SYSTEM-$ARCH\.tar\.gz\$" "$WORK/sums" | head -n 1)
  [ -n "$line" ] || die "この PC 用の Node.js が見つかりません。" "There is no Node.js for this computer."
  file=${line##* }
  fetch "https://nodejs.org/dist/$NODE_LINE/$file" "$WORK/$file"
  [ "$(sha256 "$WORK/$file")" = "${line%% *}" ] || die "Node.js のファイルが壊れています。もう一度実行してください。" "The Node.js file is damaged. Run this again."
  mkdir "$WORK/node"
  tar -xzf "$WORK/$file" -C "$WORK/node" --strip-components=1
  rm -rf "$HOME_DIR/node"
  mv "$WORK/node" "$HOME_DIR/node"
}

# dotnet_ok COMMAND: COMMAND に .NET 10 のランタイムがあるか。
dotnet_ok() { "$1" --list-runtimes 2>/dev/null | grep -q '^Microsoft\.NETCore\.App 10\.'; }

# .NET 10 のランタイムを入れる（エミュレータと e500dbg が使う）。使えるものがあれば、何もしない。
install_dotnet() {
  if command -v dotnet >/dev/null 2>&1 && dotnet_ok dotnet; then return; fi
  if [ -x "$HOME_DIR/dotnet/dotnet" ] && dotnet_ok "$HOME_DIR/dotnet/dotnet"; then return; fi
  say ".NET 10 ランタイムを入れます（$HOME_DIR/dotnet）。" "Installing the .NET 10 runtime ($HOME_DIR/dotnet)."
  fetch https://dot.net/v1/dotnet-install.sh "$WORK/dotnet-install.sh"
  bash "$WORK/dotnet-install.sh" --channel 10.0 --runtime dotnet --install-dir "$HOME_DIR/dotnet" --no-path
}

# 拡張機能の .vsix（中身は zip）を展開する。コマンド e500 もこの中にある。
install_extension() {
  if [ -n "$VSIX" ]; then cp "$VSIX" "$WORK/devtools.vsix"; else latest pc-e500_tools .vsix "$WORK/devtools.vsix"; fi
  mkdir "$WORK/devtools"
  unpack_zip "$WORK/devtools.vsix" "$WORK/devtools"
  [ -f "$WORK/devtools/extension/bin/e500" ] || die "コマンド e500 の入っていない .vsix です。" "The .vsix has no command e500."
  mkdir -p "$HOME_DIR/devtools"
  rm -rf "$HOME_DIR/devtools/extension"
  mv "$WORK/devtools/extension" "$HOME_DIR/devtools/extension"
}

# エミュレータを入れる。この PC 用のものが最新のリリースになければ、知らせて WITH_EMULATOR を空にする。
install_emulator() {
  if [ -n "$EMULATOR" ]; then cp "$EMULATOR" "$WORK/emulator.tar.gz"
  else
    case $SYSTEM in linux) ending=linux-$ARCH.tar.gz ;; *) ending=osx-$ARCH.tar.gz ;; esac
    find_latest pc-e500_emulator_pockecom "$ending"
    if [ -z "$ASSET" ]; then
      say "この CPU（$SYSTEM-$ARCH）用のエミュレータはまだありません。エミュレータと .NET を入れずに進めます（--no-emulator と同じ）。" "There is no emulator for this CPU ($SYSTEM-$ARCH) yet. Going on without the emulator and .NET (as with --no-emulator)." >&2
      if [ -n "$ROM" ]; then say "ROM はコピーしませんでした: $ROM" "The ROM was not copied: $ROM" >&2; ROM=; fi
      WITH_EMULATOR=
      return
    fi
    get_latest "$WORK/emulator.tar.gz"
  fi
  # 今あるものの上に重ねる。ROM と X: ドライブは配布のファイルに入っていないので、そのまま残る。
  mkdir "$WORK/Emulator"
  tar -xzf "$WORK/emulator.tar.gz" -C "$WORK/Emulator" --strip-components=1
  mkdir -p "$HOME_DIR/Emulator/rom"
  cp -R "$WORK/Emulator/." "$HOME_DIR/Emulator/"
  if [ "$SYSTEM" = darwin ]; then xattr -dr com.apple.quarantine "$HOME_DIR/Emulator" 2>/dev/null || true; fi
}

# VS Code を入れる。macOS は /Applications、Debian 系の Linux は apt を使い、ほかは場所を知らせるだけ。
install_vscode() {
  if [ "$SYSTEM" = darwin ]; then
    say "VS Code を入れます（/Applications）。" "Installing VS Code (/Applications)."
    fetch https://update.code.visualstudio.com/latest/darwin-universal/stable "$WORK/vscode.zip"
    ditto -xk "$WORK/vscode.zip" /Applications
  elif command -v apt-get >/dev/null 2>&1; then
    say "VS Code を入れます。自分のパスワードを聞かれたら打ちます（表示されません）。" "Installing VS Code. Type your password if you are asked for it (it is not shown)."
    case $ARCH in x64) deb=linux-deb-x64 ;; *) deb=linux-deb-arm64 ;; esac
    fetch "https://update.code.visualstudio.com/latest/$deb/stable" "$WORK/vscode.deb"
    chmod 755 "$WORK"; chmod 644 "$WORK/vscode.deb"
    sudo apt-get install -y "$WORK/vscode.deb"
  else say "VS Code は https://code.visualstudio.com/ から入れてください。" "Install VS Code from https://code.visualstudio.com/."; fi
}

# VS Code のコマンド code のパスを出す。なければ何も出さない。
vscode() {
  if command -v code >/dev/null 2>&1; then command -v code; return; fi
  app="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
  if [ -x "$app" ]; then printf '%s\n' "$app"; fi
}

# ~/.local/bin/e500 を書く。前に入れた Node.js、.NET、エミュレータを使うように環境変数を決めて、拡張機能の e500 を呼ぶ。
write_command() {
  mkdir -p "$BIN_DIR"
  {
    printf '%s\n' '#!/bin/sh' '# Written by install.sh of pc-e500_tools.' "base='$(printf %s "$HOME_DIR" | sed "s/'/'\\\\''/g")'"
    cat <<'EOF'
if [ -x "$base/dotnet/dotnet" ]; then
  export DOTNET_ROOT="$base/dotnet" PATH="$base/dotnet:$PATH"
  # The runtime alone does not bring the libraries for the languages.
  export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT="${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:-1}"
fi
if [ -x "$base/node/bin/node" ]; then PATH="$base/node/bin:$PATH"; fi
if [ -z "${PCE500_EMULATOR:-}" ] && [ -d "$base/Emulator" ]; then export PCE500_EMULATOR="$base/Emulator"; fi
exec sh "$base/devtools/extension/bin/e500" "$@"
EOF
  } > "$BIN_DIR/e500.new"
  chmod +x "$BIN_DIR/e500.new"
  # 同じ名前の別のプログラムがあれば、e500.old として残す。
  if [ -f "$BIN_DIR/e500" ] && ! grep -q 'bin/e500' "$BIN_DIR/e500"; then mv "$BIN_DIR/e500" "$BIN_DIR/e500.old"; fi
  mv -f "$BIN_DIR/e500.new" "$BIN_DIR/e500"
}

# --rom の ROM をコピーする。同じ名前で中身の違う ROM があれば、上書きしない。失敗しても、先へ進む。
copy_rom() {
  to=$HOME_DIR/Emulator/rom/${ROM##*/}
  if cmp -s "$ROM" "$to"; then return; fi
  if [ -e "$to" ]; then say "中身の違う ROM があるので、コピーしませんでした: $to" "Another ROM of that name is there, and was kept: $to"; return; fi
  cp "$ROM" "$to" || say "ROM をコピーできませんでした: $to" "The ROM could not be copied to $to"
}

# シェルが読む設定ファイルに、~/.local/bin を PATH へ足す行を 1 度だけ書く。
add_path() {
  case ":$PATH:" in *":$BIN_DIR:"*) return ;; esac
  case "${SHELL:-}" in
    */zsh) profile=$HOME/.zshrc ;;
    */fish)
      mkdir -p "$HOME/.config/fish/conf.d"
      printf '%s\n' '# pc-e500_tools' 'fish_add_path "$HOME/.local/bin"' > "$HOME/.config/fish/conf.d/pc-e500_tools.fish"
      REOPEN=1
      return ;;
    */bash)
      profile=$HOME/.bashrc
      # macOS のターミナルは bash をログインシェルとして始めるので、.bashrc を読まない。
      if [ "$SYSTEM" = darwin ]; then
        profile=$HOME/.bash_profile
        if [ ! -f "$profile" ] && [ -f "$HOME/.profile" ]; then profile=$HOME/.profile; fi
      fi ;;
    *) profile=$HOME/.profile ;;
  esac
  # shellcheck disable=SC2016
  path='export PATH="$HOME/.local/bin:$PATH"'
  if ! { [ -f "$profile" ] && grep -qF "$path" "$profile"; }; then printf '\n# pc-e500_tools\n%s\n' "$path" >> "$profile"; fi
  REOPEN=1
}

# 引数を読み、順に入れて、最後に確かめ方を知らせる。
main() {
  ROM=; VSIX=; EMULATOR=; WITH_EMULATOR=1; WITH_VSCODE=; REOPEN=
  while [ $# -gt 0 ]; do
    case $1 in
      --rom|--vsix|--emulator)
        [ $# -gt 1 ] || die "$1 にファイルの名前がありません。" "$1 needs a file name."
        [ -f "$2" ] || die "ファイルがありません: $2" "There is no file $2"
        case $1 in --rom) ROM=$2 ;; --vsix) VSIX=$2 ;; *) EMULATOR=$2 ;; esac
        shift ;;
      --no-emulator) WITH_EMULATOR= ;;
      --vscode) WITH_VSCODE=1 ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; exit 2 ;;
    esac
    shift
  done
  case $(uname -s) in Linux) SYSTEM=linux ;; Darwin) SYSTEM=darwin ;; *) die "Linux と macOS 用です。" "This is for Linux and macOS." ;; esac
  case $(uname -m) in x86_64|amd64) ARCH=x64 ;; arm64|aarch64) ARCH=arm64 ;; *) die "対応していない CPU です: $(uname -m)" "This CPU is not supported: $(uname -m)" ;; esac
  if [ -n "$ROM" ] && [ -z "$WITH_EMULATOR" ]; then die "--rom と --no-emulator は一緒に使えません。" "--rom and --no-emulator cannot be used together."; fi
  [ "$(id -u)" != 0 ] || [ -n "${E500_AS_ROOT:-}" ] || die "sudo を付けずに実行してください（自分のフォルダに入れます）。" "Run this without sudo: it installs into your own folder."

  # 入れる先を絶対パスにし、作業用の一時フォルダを作る（終わるときに消す）。
  mkdir -p "$HOME_DIR"
  HOME_DIR=$(CDPATH= cd -- "$HOME_DIR" && pwd)
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/pockecom.XXXXXX")
  trap 'rm -rf "$WORK"' EXIT
  trap 'exit 130' INT TERM

  install_node
  install_extension
  # エミュレータを先に入れる（この PC 用のものがなければ、.NET も入れない）。
  if [ -n "$WITH_EMULATOR" ]; then install_emulator; fi
  if [ -n "$WITH_EMULATOR" ]; then install_dotnet; fi
  write_command
  add_path
  if [ -n "$ROM" ]; then copy_rom; fi
  if [ -n "$WITH_VSCODE" ] && [ -z "$(vscode)" ]; then install_vscode; fi
  code=$(vscode)
  # macOS では、コマンド code はアプリケーションの中にしかないので、リンクを置く。
  case $code in /Applications/*) [ -e "$BIN_DIR/code" ] || ln -s "$code" "$BIN_DIR/code" ;; esac
  if [ -n "$code" ]; then
    "$code" --install-extension "$WORK/devtools.vsix" --force || say "VS Code に拡張機能を入れられませんでした。" "The extension could not be installed into VS Code."
    if [ -n "$JA" ] && [ -n "$WITH_VSCODE" ]; then "$code" --install-extension MS-CEINTL.vscode-language-pack-ja || true; fi
  fi

  say "" ""
  "$BIN_DIR/e500" --version
  if [ -n "$WITH_EMULATOR" ]; then
    if ls "$HOME_DIR/Emulator/rom/"*.[Rr][Oo][Mm] >/dev/null 2>&1; then "$BIN_DIR/e500" check || say "上の error の行を直してください。" "See the error line above."
    else say "自分の ROM を $HOME_DIR/Emulator/rom に置いて、e500 check で確かめてください。" "Put your ROM into $HOME_DIR/Emulator/rom and check with: e500 check"; fi
  fi
  if [ -n "$REOPEN" ]; then say "新しい端末（ターミナル）を開くと、e500 が使えます。" "Open a new terminal to use e500."
  else say "入りました。e500 が使えます。" "Done. e500 is ready."; fi
}

# 最後に呼ぶ。スクリプトが途中までしか届かなかったときに、何も実行しないため。
main "$@"
