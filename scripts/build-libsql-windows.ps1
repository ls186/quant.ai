param(
    [Parameter(Mandatory=$true)][string]$BuildRoot,
    [string]$Toolchain = '1.99.1-x86_64-pc-windows-gnu'
)
$ErrorActionPreference = 'Stop'
$repository = Split-Path $PSScriptRoot -Parent
$BuildRoot = [IO.Path]::GetFullPath($BuildRoot)
if ($BuildRoot -match '[^\x00-\x7f]') { throw 'Use an ASCII build path: MinGW cannot link paths containing Chinese characters.' }
if (Test-Path -LiteralPath $BuildRoot) { throw 'BuildRoot must be a new, isolated directory.' }
# Requires Rust (the pinned GNU host toolchain), MinGW-w64 GCC 15.2, CMake,
# Ninja, Git (including usr/bin/cp), Node/npm and tar on PATH. No global install
# or PATH changes are made. Production npm ci consumes the bundled artifact.
foreach ($tool in @('cargo','gcc','objdump','strip','cmake','ninja','git','cp','node','npm','tar')) {
    Get-Command $tool -ErrorAction Stop | Out-Null
}
New-Item -ItemType Directory -Path $BuildRoot | Out-Null
function Download-Verified($uri, $destination, $sha256) {
    Invoke-WebRequest -Uri $uri -OutFile $destination
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $sha256) {
        throw "Source hash mismatch: $destination"
    }
}
function Check-Exit($operation) { if ($LASTEXITCODE -ne 0) { throw "$operation failed: exit $LASTEXITCODE" } }
function Write-Utf8($path, $text) { [IO.File]::WriteAllText($path, $text, [Text.UTF8Encoding]::new($false)) }

$bindingHash = 'AAC5E62F2838411D32BCF74EBFBD8EED6DFBF310F3EF50736718C5E41384F89B'
$coreHash = '36FB477C6E2E4F6B87595C4F8DC31EE6C2F900C7E25FA13768AB9C5F9BB37201'
Download-Verified 'https://github.com/tursodatabase/libsql-js/archive/refs/tags/v0.5.22.zip' "$BuildRoot/binding.zip" $bindingHash
Download-Verified 'https://static.crates.io/crates/libsql/libsql-0.9.23.crate' "$BuildRoot/core.crate" $coreHash
Expand-Archive -LiteralPath "$BuildRoot/binding.zip" -DestinationPath $BuildRoot
# Windows bsdtar understands drive letters; Git's GNU tar treats C: as a host.
& "$env:SystemRoot/System32/tar.exe" -xf "$BuildRoot/core.crate" -C $BuildRoot
Check-Exit 'Extract libsql crate'
$source = "$BuildRoot/libsql-js-0.5.22"
$core = "$BuildRoot/libsql-0.9.23"
$patch = Join-Path $repository 'vendor/libsql-windows/connection-double-close.patch'
& git -C $core apply --check $patch
Check-Exit 'Check upstream backport'
& git -C $core apply $patch
Check-Exit 'Apply upstream backport'
Write-Utf8 "$source/Cargo.toml" ((Get-Content "$source/Cargo.toml" -Raw) + "`n[patch.crates-io]`nlibsql = { path = '../libsql-0.9.23' }`n")
# Keep every dependency version from upstream Cargo.lock. Only this one crate's
# source changes from the registry to the hash-verified, locally patched source.
$lock = Get-Content "$source/Cargo.lock" -Raw
$old = "name = `"libsql`"`nversion = `"0.9.23`"`nsource = `"registry+https://github.com/rust-lang/crates.io-index`"`nchecksum = `"$($coreHash.ToLower())`""
if (-not $lock.Contains($old)) { throw 'Unexpected upstream lockfile' }
Write-Utf8 "$source/Cargo.lock" ($lock.Replace($old, "name = `"libsql`"`nversion = `"0.9.23`""))
$env:CARGO_PROFILE_RELEASE_DEBUG = '2'
$env:CARGO_PROFILE_RELEASE_STRIP = 'none'
$env:CARGO_PROFILE_RELEASE_LTO = 'false'
$env:CFLAGS = '-g'
$env:CMAKE_GENERATOR = 'Ninja'
& cargo "+$Toolchain" build --locked --release --manifest-path "$source/Cargo.toml"
Check-Exit 'Build fixed native addon'

$package = "$BuildRoot/package"
New-Item -ItemType Directory -Path $package | Out-Null
Copy-Item -LiteralPath "$source/target/release/libsql_js.dll" -Destination "$package/index.node"
& strip --strip-debug "$package/index.node"
Check-Exit 'Strip debug sections (full symbols remain in build output)'
$imports = @(& objdump -p "$package/index.node" | Select-String 'DLL Name:' | ForEach-Object { ($_.Line -split 'DLL Name:')[1].Trim() })
Check-Exit 'Read DLL imports'
foreach ($dll in $imports) {
    if ($dll -notmatch '^(api-ms-win-.*|kernel32|advapi32|bcrypt|bcryptprimitives|crypt32|ncrypt|ntdll|secur32|userenv|ws2_32)\.dll$') {
        throw "Unexpected non-system DLL dependency: $dll"
    }
}
$metadata = @{
    name='@libsql/win32-x64-msvc'; version='0.5.22-quant.1'; main='index.node';
    description='Local libsql 0.5.22 Windows x64 N-API backport of connection double-close fix';
    os=@('win32'); cpu=@('x64'); license='MIT';
    files=@('index.node','LICENSE','README.md','provenance.json');
}
Write-Utf8 "$package/package.json" ($metadata | ConvertTo-Json -Depth 5)
Copy-Item -LiteralPath "$source/LICENSE" -Destination "$package/LICENSE"
Copy-Item -LiteralPath (Join-Path $repository 'vendor/libsql-windows/README.md') -Destination "$package/README.md"
$provenance = @{
    bindingVersion='0.5.22'; bindingArchiveSha256=$bindingHash.ToLower();
    rustCrateVersion='0.9.23'; rustCrateSha256=$coreHash.ToLower();
    upstreamFix='https://github.com/tursodatabase/libsql/pull/2261';
    patchSha256=(Get-FileHash $patch -Algorithm SHA256).Hash.ToLower();
    nativeSha256=(Get-FileHash "$package/index.node" -Algorithm SHA256).Hash.ToLower();
    rust=(& rustc "+$Toolchain" --version); gcc=(& gcc -dumpfullversion);
    target='x86_64-pc-windows-gnu'; napi=6; systemDllImports=$imports;
}
Write-Utf8 "$package/provenance.json" ($provenance | ConvertTo-Json -Depth 5)
& npm pack $package --pack-destination (Join-Path $repository 'vendor/libsql-windows')
Check-Exit 'Pack fixed native addon'
Write-Output 'Artifact rebuilt. Run native lifecycle, full safety/strategy and build checks before updating the lockfile.'
