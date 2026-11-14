#Requires -Version 5.1
<#
.SYNOPSIS
    给 M5 卫星进程（taskbar-host / display-host / capture-host）与 velatap.dll 做
    Authenticode 签名，并提供 `-VerifyOnly` 供真机矩阵复核。

.DESCRIPTION
    为什么必须单独签：三个 host 与注入 DLL 是以 **resources** 随包分发的独立 exe/dll，
    Tauri 的签名器只签安装包与主程序（`bundle.windows.certificateThumbprint` 口径），
    不会自动签这些文件。未签名的注入 DLL 几乎必然被杀软拦截（DEPLOYMENT §8.1）。

    证书来源（任一，按优先级）：
      1. `-CertThumbprint` / `$env:VELA_SIGN_CERT_THUMBPRINT`（证书在 CurrentUser\\My 里）；
      2. `-PfxPath` / `$env:VELA_SIGN_PFX` + `-PfxPassword` / `$env:VELA_SIGN_PFX_PASSWORD`。
    两者都没有时：默认只告警并跳过（本地构建不阻断），`-RequireSigned` 时直接失败——
    发布/CI 必须带这个开关，避免出现「以为签了其实没签」的产物。

.PARAMETER HostDir
    待签文件目录，默认 `src-tauri/target/release`（beforeBuildCommand 产出的位置）。

.PARAMETER VerifyOnly
    只校验，不签名（真机矩阵 / 发布前复核用）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/sign-hosts.ps1 -VerifyOnly

.EXAMPLE
    $env:VELA_SIGN_CERT_THUMBPRINT = '<thumbprint>'; npm run sign:hosts
#>
[CmdletBinding()]
param(
    [string]$HostDir = '',
    [string]$CertThumbprint = $env:VELA_SIGN_CERT_THUMBPRINT,
    [string]$PfxPath = $env:VELA_SIGN_PFX,
    [string]$PfxPassword = $env:VELA_SIGN_PFX_PASSWORD,
    [string]$TimestampUrl = 'http://timestamp.digicert.com',
    [switch]$VerifyOnly,
    [switch]$RequireSigned
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $HostDir) { $HostDir = Join-Path $RepoRoot 'src-tauri\target\release' }
if (-not (Test-Path -LiteralPath $HostDir -PathType Container)) {
    Write-Host "FAIL  目录不存在：$HostDir（先 cargo build --release -p vela-hosts）"
    exit 1
}

$Targets = @('taskbar-host.exe', 'display-host.exe', 'capture-host.exe', 'velatap.dll')
$Existing = @()
foreach ($name in $Targets) {
    $p = Join-Path $HostDir $name
    if (Test-Path -LiteralPath $p -PathType Leaf) { $Existing += $p }
}
if ($Existing.Count -eq 0) {
    Write-Host "FAIL  目标目录里没有任何 host / velatap 产物：$HostDir"
    exit 1
}

function Test-Signatures {
    param([string[]]$Files, [switch]$FailIfInvalid)
    $bad = 0
    foreach ($f in $Files) {
        $sig = Get-AuthenticodeSignature -LiteralPath $f
        $status = $sig.Status
        if ($status -eq 'Valid') {
            Write-Host ("PASS  {0}  （签名者 {1}）" -f (Split-Path -Leaf $f), $sig.SignerCertificate.Subject) -ForegroundColor Green
        }
        else {
            # NotSigned 是「没签」；其余（HashMismatch / NotTrusted / UnknownError）是「签了但不对」。
            if (-not $FailIfInvalid) { Write-Host ("INFO  {0}  （{1}）" -f (Split-Path -Leaf $f), $status) }
            else { Write-Host ("FAIL  {0}  （{1}）" -f (Split-Path -Leaf $f), $status) -ForegroundColor Red }
            $bad++
        }
    }
    return $bad
}

if ($VerifyOnly) {
    $bad = Test-Signatures -Files $Existing -FailIfInvalid:$RequireSigned
    if ($bad -gt 0 -and $RequireSigned) { exit 1 }
    exit 0
}

$SigntoolCmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
$Signtool = if ($SigntoolCmd) { $SigntoolCmd.Source } else { $null }
if (-not $Signtool) {
    # Windows SDK 的 signtool 通常不在 PATH；按安装目录探测（取最新版本）。
    $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    if (Test-Path -LiteralPath $kits) {
        $Signtool = Get-ChildItem -LiteralPath $kits -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1 -ExpandProperty FullName
    }
}
if (-not $Signtool) {
    if ($RequireSigned) { Write-Host 'FAIL  找不到 signtool.exe（安装 Windows SDK 或把 signtool 放进 PATH）'; exit 1 }
    Write-Host 'INFO  找不到 signtool.exe，跳过签名（发布时必须装 Windows SDK）'
    exit 0
}

$hasThumbprint = $CertThumbprint -and $CertThumbprint.Trim().Length -gt 0
$hasPfx = $PfxPath -and (Test-Path -LiteralPath $PfxPath -PathType Leaf)
if (-not $hasThumbprint -and -not $hasPfx) {
    if ($RequireSigned) {
        Write-Host 'FAIL  未配置代码签名证书（VELA_SIGN_CERT_THUMBPRINT 或 VELA_SIGN_PFX）；发布产物不允许无签名'
        exit 1
    }
    Write-Host 'INFO  未配置代码签名证书，跳过签名（仅本地构建允许；发布前必须配证书并加 -RequireSigned）'
    exit 0
}

$certArgs = if ($hasThumbprint) {
    # 不带 /sm：只查 CurrentUser\My（CI 导入的证书也在这里）。
    @('/sha1', $CertThumbprint.Trim())
}
else {
    # PFX 走 Environment store 的交互式导入：signtool 需要 /f + /p。
    @('/f', $PfxPath, '/p', $PfxPassword)
}

foreach ($f in $Existing) {
    Write-Host ("==> 签名 {0}" -f (Split-Path -Leaf $f))
    & $Signtool sign /tr $TimestampUrl /td sha256 /fd sha256 /v @certArgs $f
    if ($LASTEXITCODE -ne 0) { Write-Host "FAIL  signtool 失败：$f"; exit 1 }
}

$bad = Test-Signatures -Files $Existing -FailIfInvalid
if ($bad -gt 0) { Write-Host 'FAIL  签名后仍有文件校验不通过'; exit 1 }
Write-Host '全部签名通过' -ForegroundColor Green
exit 0
