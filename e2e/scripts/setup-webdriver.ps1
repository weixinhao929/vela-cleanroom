#Requires -Version 5.1
<#
.SYNOPSIS
    Vela e2e 前置链：tauri-driver + 与本机 WebView2 同版本的 msedgedriver + :4444 服务。

.DESCRIPTION
    这套前置此前在三处各写一遍：ci.yml 的 e2e job（三步内联）、e2e/README.md（文字
    说明）、以及每次真跑前的手工敲命令。这里收敛成唯一实现，CI 与本地同源：

      1. 确保 tauri-driver 可用（缺失则 cargo install tauri-driver --locked）
      2. 读本机 WebView2 Runtime 版本（注册表，它不是 Appx 包），按同版本下载
         msedgedriver（azureedge 端点已弃用，走 msedgedriver.microsoft.com）；
         主版本不匹配的症状是会话在连接阶段挂起而不是报错，所以版本必须来自注册表
      3. 端口已有 WebDriver 服务则复用（先探测 /status，确认不是随便谁占着），
         否则后台启动 tauri-driver 并等待就绪
    任一步失败都以非零码退出并给出原因——不允许「连不上 4444」被当成测试数据问题。

    本机（PowerShell 5.1 或 pwsh 均可）：
        powershell -NoProfile -ExecutionPolicy Bypass -File e2e/scripts/setup-webdriver.ps1
        # 只解析（不装、不下载、不启动）：加 -DryRun
    CI：ci.yml 的 e2e job 直接调用本脚本（不再内联步骤）。

.PARAMETER Port
    WebDriver 服务端口，默认 4444（WebdriverIO 默认端口，端口只在本文件定义）。

.PARAMETER DriverRoot
    msedgedriver 缓存根目录，默认 $env:LOCALAPPDATA\Vela-e2e（按版本分子目录）。

.PARAMETER DryRun
    只打印解析结果（WebView2 版本 / tauri-driver 是否存在 / 目标目录 / 下载地址 /
    端口占用），不安装、不下载、不启动。

.PARAMETER SkipInstall
    缺少 tauri-driver 时报错而不是自动 cargo install（离线或想用自备版本时用）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File e2e/scripts/setup-webdriver.ps1 -DryRun
#>
[CmdletBinding()]
param(
    # WebDriver 端口：本文件是唯一来源（WebdriverIO 不配 port，默认就是 4444）。
    [int]$Port = 4444,
    [string]$DriverRoot = '',
    [switch]$DryRun,
    [switch]$SkipInstall,
    [int]$ReadyTimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------- 常量（注册表键 / 下载端点只在这里出现）----------
$WebView2ClientKey = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$WebView2RegistryKeys = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$WebView2ClientKey",
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$WebView2ClientKey",
    "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$WebView2ClientKey"
)
$DriverDownloadTemplate = 'https://msedgedriver.microsoft.com/{0}/edgedriver_win64.zip'
$DriverExeName = 'msedgedriver.exe'

function Write-Step([string]$Text) { Write-Host "==> $Text" }

function Fail([string]$Reason) {
    Write-Host "错误：$Reason"
    exit 1
}

<#
.SYNOPSIS
    本机 WebView2 Runtime 版本（注册表 pv），失败返回空串。
#>
function Get-WebView2Version {
    foreach ($key in $WebView2RegistryKeys) {
        try {
            $pv = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).pv
            if ($pv) { return [string]$pv }
        } catch { }
    }
    return ''
}

<#
.SYNOPSIS
    TCP 端口是否已有人监听（不依赖 Test-NetConnection，后者在 PS 5.1 上很慢）。
#>
function Test-PortOpen {
    param([int]$TargetPort, [int]$TimeoutMs = 800)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync('127.0.0.1', $TargetPort)
        if (-not $task.Wait($TimeoutMs)) { return $false }
        return $client.Connected
    } catch { return $false } finally { $client.Dispose() }
}

<#
.SYNOPSIS
    WebDriver /status 响应体；不是 WebDriver 服务时返回空串。
#>
function Get-WebDriverStatus {
    param([int]$TargetPort)
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/status" -UseBasicParsing -TimeoutSec 3
        return [string]$response.Content
    } catch { return '' }
}

<#
.SYNOPSIS
    把目录前置到 PATH；CI 里同时写入 $GITHUB_PATH，后续步骤才看得到。
#>
function Add-DriverDirToPath([string]$Dir) {
    if (($env:Path -split ';') -notcontains $Dir) { $env:Path = "$Dir;$env:Path" }
    if ($env:GITHUB_PATH) { Add-Content -Path $env:GITHUB_PATH -Value $Dir }
}

# ---------- 1. WebView2 Runtime 版本（驱动的版本来源）----------
$webView2Version = Get-WebView2Version
if (-not $webView2Version) {
    Fail ("读不到 WebView2 Runtime 版本（注册表 Key 均不存在：$($WebView2RegistryKeys -join ' / ')）。" +
        "msedgedriver 必须与 Runtime 同版本，无法确定版本时不启动驱动（否则会话会挂起而不是报错）。")
}
Write-Step "WebView2 Runtime：$webView2Version"

# ---------- 2. tauri-driver ----------
$tauriDriver = Get-Command tauri-driver -ErrorAction SilentlyContinue
if (-not $tauriDriver) {
    if ($SkipInstall) { Fail "未找到 tauri-driver，且指定了 -SkipInstall（先 cargo install tauri-driver --locked）" }
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $cargo) { Fail "未找到 tauri-driver，也没有 cargo（装 Rust 工具链后 cargo install tauri-driver --locked）" }
    Write-Step "安装 tauri-driver（cargo install tauri-driver --locked，首次需编译数分钟）"
    if (-not $DryRun) {
        & $cargo.Source install tauri-driver --locked
        if ($LASTEXITCODE -ne 0) { Fail "cargo install tauri-driver 失败（exit $LASTEXITCODE）" }
        $tauriDriver = Get-Command tauri-driver -ErrorAction SilentlyContinue
        if (-not $tauriDriver) {
            Fail "cargo install 成功但 PATH 里仍没有 tauri-driver（通常在 %USERPROFILE%\.cargo\bin，需加进 PATH）"
        }
    }
} else {
    Write-Step "tauri-driver：$($tauriDriver.Source)"
}

# ---------- 3. 匹配版本的 msedgedriver ----------
if (-not $DriverRoot) { $DriverRoot = Join-Path $env:LOCALAPPDATA 'Vela-e2e' }
$driverDir = Join-Path $DriverRoot "msedgedriver-$webView2Version"
$driverExe = Join-Path $driverDir $DriverExeName
$stampFile = Join-Path $driverDir 'version.txt'
$downloadUrl = $DriverDownloadTemplate -f $webView2Version

$driverReady = (Test-Path -LiteralPath $driverExe -PathType Leaf) -and
    (Test-Path -LiteralPath $stampFile -PathType Leaf) -and
    ((Get-Content -LiteralPath $stampFile -Raw).Trim() -eq $webView2Version)

if ($driverReady) {
    Write-Step "msedgedriver 已就绪：$driverExe（复用缓存）"
} else {
    Write-Step "下载 msedgedriver $webView2Version：$downloadUrl → $driverDir"
    if (-not $DryRun) {
        $zip = Join-Path ([System.IO.Path]::GetTempPath()) "edgedriver-$webView2Version.zip"
        try {
            Invoke-WebRequest -Uri $downloadUrl -OutFile $zip -UseBasicParsing
        } catch {
            Fail ("下载 msedgedriver 失败（$downloadUrl）：$($_.Exception.Message)。" +
                "该端点只提供与 WebView2 Runtime 完全一致的版本；版本不存在时请手工取驱动。")
        }
        if (Test-Path -LiteralPath $driverDir) { Remove-Item -LiteralPath $driverDir -Recurse -Force }
        New-Item -ItemType Directory -Path $driverDir -Force | Out-Null
        Expand-Archive -Path $zip -DestinationPath $driverDir -Force
        Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        if (-not (Test-Path -LiteralPath $driverExe -PathType Leaf)) {
            Fail "msedgedriver.exe 解压后不存在（$driverDir）——压缩包结构异常，删掉该目录后重跑"
        }
        [System.IO.File]::WriteAllText($stampFile, "$webView2Version`n")
    }
}

if (-not $DryRun) { Add-DriverDirToPath $driverDir }

# ---------- 4. :Port 服务：复用或启动 ----------
$status = Get-WebDriverStatus -TargetPort $Port
if ($status) {
    Write-Step "端口 $Port 已有 WebDriver 服务（复用，不再启动新的 tauri-driver）"
    Write-Host "    提示：该实例的驱动版本未必与当前 Runtime 匹配；会话挂起时先关掉它再重跑本脚本。"
    exit 0
}
if (Test-PortOpen -TargetPort $Port) {
    Fail ("端口 $Port 已被占用，但 /status 不是 WebDriver 响应（可能是别的进程）。" +
        "换端口用 -Port，或结束占用进程后重跑。")
}

if ($DryRun) {
    Write-Step "DryRun：将后台启动 tauri-driver --port $Port 并等待就绪（未执行）"
    exit 0
}

$driverPath = (Get-Command tauri-driver -ErrorAction SilentlyContinue).Source
if (-not $driverPath) { Fail "tauri-driver 不可用（PATH 丢失？）" }
Write-Step "启动 tauri-driver --port $Port（$driverPath）"
$process = Start-Process -FilePath $driverPath -ArgumentList @('--port', "$Port") -PassThru -WindowStyle Hidden

$deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
$ready = $false
while ((Get-Date) -lt $deadline) {
    if ($process.HasExited) {
        Fail ("tauri-driver 启动即退出（exit $($process.ExitCode)）——最常见原因是 msedgedriver 与 " +
            "WebView2 Runtime 版本不匹配（期望 $webView2Version），或 $Port 端口被抢占。")
    }
    if (Get-WebDriverStatus -TargetPort $Port) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
}
if (-not $ready) {
    try { $process.Kill() } catch { }
    Fail "tauri-driver 在 $ReadyTimeoutSeconds 秒内未在 $Port 就绪（进程 pid $($process.Id) 已结束）"
}

Write-Host ""
Write-Host "WebDriver 服务就绪：http://127.0.0.1:$Port（pid $($process.Id)，msedgedriver $webView2Version）"
Write-Host "下一步：npm run test:e2e（先在 wdio 里确认应用二进制已构建、常驻实例已退出）"
exit 0
