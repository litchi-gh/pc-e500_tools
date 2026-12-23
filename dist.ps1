# Builds the files for GitHub Releases that run without the repository, .NET or Node.js:
# e500asm, e500dasm (and E500Disassembler on Windows) for each system, one archive per system.
#   .\dist.cmd                      tests, then dist\pc-e500-cmdtools-<system>.zip / .tar.gz
#   .\dist.cmd -SkipTests           without the tests (after build.cmd has run them)
#   .\dist.cmd -Runtime linux-x64   only these systems
# The names carry no version, so .../releases/latest/download/<name> always gives the newest one
# (e500asm --version tells it). Archives for Linux and macOS keep the "may run" bit.
param(
    [switch]$SkipTests,
    [string[]]$Runtime = @('win-x64', 'linux-x64', 'linux-arm64', 'osx-x64', 'osx-arm64')
)
# powershell -File (dist.cmd) passes "-Runtime a,b" as one string "a,b", and "-Runtime a, b" as "a," with b in $args.
$Runtime = @(@($Runtime) + @($args) | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'   # bsdtar: zip, and modes from an mtree list
if (-not (Test-Path -LiteralPath $tar)) { throw "tar.exe not found: $tar" }
$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'stage'
$extension = Join-Path $root 'VSCodeExtensions\pc-e500-devtools'
$version = (Get-Content -Raw -LiteralPath (Join-Path $extension 'package.json') | ConvertFrom-Json).version
$vsix = Join-Path $extension "pc-e500-devtools-$version.vsix"
$tgz = Join-Path $extension "npm-dist\pc-e500-tools-$version.tgz"
# install.sh stops on a release whose SHA256.txt has no VSIX line, so make none without it.
if (-not (Test-Path -LiteralPath $vsix)) { throw "No ${vsix} (run npm run package in the extension first)." }

# Runs dotnet with the arguments; a failure stops the script.
function Invoke-Dotnet([string[]]$Arguments) {
    & dotnet @Arguments
    if ($LASTEXITCODE -ne 0) { throw "dotnet $($Arguments -join ' ') failed" }
}

if (-not $SkipTests) {
    Invoke-Dotnet @('run', '--project', (Join-Path $root 'Assembler\tests\E500Assembler.Tests'), '-c', 'Release')
    Invoke-Dotnet @('run', '--project', (Join-Path $root 'DisAssembler\tests\E500Disassembler.Tests'), '-c', 'Release')
}

New-Item -ItemType Directory -Force $dist | Out-Null
$made = @()
# One round per system: publish into dist\stage\<system>, then pack that folder into one archive.
foreach ($rid in $Runtime) {
    $dir = Join-Path $stage $rid
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    New-Item -ItemType Directory -Force $dir | Out-Null
    $projects = @('Assembler\src\E500Assembler.Cli', 'DisAssembler\src\E500Disassembler.Cli')
    if ($rid -like 'win-*') { $projects += 'DisAssembler\src\E500Disassembler.Gui' }
    foreach ($p in $projects) {
        Invoke-Dotnet @('publish', (Join-Path $root $p), '-c', 'Release', '-r', $rid, '--self-contained', 'true',
            '-p:PublishSingleFile=true', '-p:DebugType=None', '-o', $dir, '-nologo', '-v', 'q')
    }
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination $dir
    $files = Get-ChildItem -LiteralPath $dir -File | Sort-Object Name
    $name = "pc-e500-cmdtools-$rid"
    Push-Location -LiteralPath $dir
    try {
        if ($rid -like 'win-*') {
            $archive = "$name.zip"
            & $tar -a -cf "..\..\$archive" @($files | ForEach-Object Name)
        } else {
            $archive = "$name.tar.gz"
            # Programs get mode 755 and the rest 644, owned by root, whatever NTFS says.
            $lines = @('#mtree') + ($files | ForEach-Object {
                $mode = if ($_.Name -eq 'LICENSE') { '0644' } else { '0755' }
                "./$($_.Name) type=file mode=$mode uname=root gname=root uid=0 gid=0 contents=$($_.Name)"
            })
            [IO.File]::WriteAllText((Join-Path $stage "$rid.mtree"), ($lines -join "`n") + "`n")
            & $tar -czf "..\..\$archive" "@..\$rid.mtree"
        }
        if ($LASTEXITCODE -ne 0) { throw "tar failed for $archive" }
    } finally { Pop-Location }
    $made += $archive
}

# SHA-256 of the archives in dist, and of the VSIX and npm package of this version (npm run package,
# npm run package:npm), in the form sha256sum -c reads. install.sh checks the VSIX against this list.
$archives = Get-ChildItem -LiteralPath $dist -File | Where-Object { $_.Name -match '^pc-e500-cmdtools-(win|linux|osx)-[a-z0-9]+\.(zip|tar\.gz)$' }
$packages = @($vsix, $tgz) | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-Item -LiteralPath $_ }
$sums = @($archives) + @($packages) | Sort-Object Name | ForEach-Object {
    "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()) *$($_.Name)"
}
[IO.File]::WriteAllText((Join-Path $dist 'SHA256.txt'), (@($sums) -join "`n") + "`n")   # LF, for sha256sum -c
Remove-Item -LiteralPath $stage -Recurse -Force
$made | ForEach-Object { Write-Host "dist\$_" }
