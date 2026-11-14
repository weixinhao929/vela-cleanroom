#Requires -Version 5.1
<#
.SYNOPSIS
    M5 真机矩阵：卫星进程强杀、会话结束 clean-marker、异常退出安全模式。

.DESCRIPTION
    把 M5 退出准则里「只能上真机验」的三条做成可重复执行的脚本（本机 PowerShell 5.1）：

      1. 强杀矩阵：debug 包带 VELA_HOST_SMOKE=1 启动（拉起三个 host），
         逐个 taskkill，断言主进程存活、监督器记到死亡；
      2. 会话结束标记：给应用自建的隐藏窗口（类名 VelaSessionEnd）发
         WM_QUERYENDSESSION → 断言 shutdown.clean 落下；发 WM_ENDSESSION(FALSE)
         → 断言撤销（关机取消不能留下假 clean）；再发 WM_ENDSESSION(TRUE) 收尾。
         （tao 在 WM_ENDSESSION 里直接 process::exit，不会发 RunEvent —— 这条
         窗口消息通道是关机/注销唯一能写 clean marker 的时机。）
      3. 安全模式：强杀主进程 → 重启，断言 startup_guard 进安全模式、卫星被禁用；
         收尾删掉 startup-safe-mode.json 并正常退出，不污染下次启动。

    默认只跑 debug 包（装包版本不编译 VELA_HOST_SMOKE 钩子，三条矩阵里的
    「强杀 → 自动降级」需要真机交互，改 -AppPath 指向安装目录即可跑前两条）。

.PARAMETER AppPath
    应用可执行文件，默认仓库内 debug 包。

.PARAMETER DataDir
    应用数据目录；默认按 debug/release 推导（debug 是 `\\<identifier>-dev`）。

.PARAMETER KillRunning
    发现已运行的 Vela 时先结束它（默认直接失败，避免误杀用户正在用的实例）。

.PARAMETER SkipKillMatrix / SkipSessionMarker / SkipSafeMode
    跳过对应步骤（分段排查时用）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/m5-matrix.ps1
#>
[CmdletBinding()]
param(
    [string]$AppPath = 'src-tauri\target\debug\focus-desk.exe',
    [string]$DataDir = '',
    [int]$BootTimeoutSeconds = 40,
    [switch]$KillRunning,
    [switch]$SkipKillMatrix,
    [switch]$SkipSessionMarker,
    [switch]$SkipSafeMode
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not [System.IO.Path]::IsPathRooted($AppPath)) { $AppPath = Join-Path $RepoRoot $AppPath }
if (-not (Test-Path -LiteralPath $AppPath -PathType Leaf)) {
    Write-Host "FAIL  应用二进制不存在：$AppPath（先 npm run tauri:build -- --debug）"
    exit 1
}
$AppExe = Split-Path -Leaf $AppPath
$AppName = [System.IO.Path]::GetFileNameWithoutExtension($AppPath)

$Identifier = 'com.cleanroom.focusdesk'
if (-not $DataDir) {
    $isDebug = $AppPath -match '\\debug\\'
    $suffix = if ($isDebug) { '-dev' } else { '' }
    $DataDir = Join-Path $env:APPDATA ("$Identifier$suffix")
}
$LogDir = Join-Path $DataDir 'logs'
$CleanMarker = Join-Path $DataDir 'shutdown.clean'
$SessionMarker = Join-Path $DataDir 'session.open'
$SafeModeFile = Join-Path $DataDir 'startup-safe-mode.json'

$script:Failures = 0
function Pass([string]$Text) { Write-Host "PASS  $Text" -ForegroundColor Green }
function Fail([string]$Text) {
    Write-Host "FAIL  $Text" -ForegroundColor Red
    $script:Failures++
}
function Info([string]$Text) { Write-Host "==> $Text" }

$script:LogLineMark = 0

function Get-TodayLog {
    $name = 'vela-{0}.log' -f (Get-Date -Format 'yyyyMMdd')
    Join-Path $LogDir $name
}

function Get-LogTail {
    $log = Get-TodayLog
    if (-not (Test-Path -LiteralPath $log)) { return '' }
    # 日志是 UTF-8（无 BOM）：PS 5.1 的 Get-Content 默认按 ANSI 读，中文会变乱码，
    # 匹配「安全模式开启」这类中文串时必须显式 -Encoding UTF8。
    $lines = @(Get-Content -LiteralPath $log -Encoding UTF8 -ErrorAction SilentlyContinue)
    if ($lines.Count -eq 0) { return '' }
    $start = [Math]::Min($script:LogLineMark, $lines.Count)
    return ($lines[$start..($lines.Count - 1)] -join "`n")
}

function Wait-LogMatch([string]$Pattern, [int]$TimeoutSeconds, [string]$What) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $tail = Get-LogTail
        if ($tail -and $tail -match $Pattern) { return $true }
        Start-Sleep -Milliseconds 400
    }
    Fail "日志里等不到「$What」（模式 $Pattern，文件 $(Get-TodayLog)）"
    return $false
}

function Test-AppRunning { @(Get-Process -Name $AppName -ErrorAction SilentlyContinue).Count -gt 0 }

function Start-App([bool]$Smoke) {
    # 日志是追加写的：先记住当前行数，只匹配本次启动新增的行，
    # 否则上一次启动的「安全模式开启」会让本次断言假通过。
    $log = Get-TodayLog
    $script:LogLineMark = 0
    if (Test-Path -LiteralPath $log) {
        $script:LogLineMark = @(Get-Content -LiteralPath $log -Encoding UTF8 -ErrorAction SilentlyContinue).Count
    }
    if ($Smoke) { $env:VELA_HOST_SMOKE = '1' } else { Remove-Item Env:VELA_HOST_SMOKE -ErrorAction SilentlyContinue }
    Start-Process -FilePath $AppPath | Out-Null
    if (-not (Wait-LogMatch 'Vela starting' $BootTimeoutSeconds '应用启动日志')) { return $false }
    if ($Smoke) { Remove-Item Env:VELA_HOST_SMOKE -ErrorAction SilentlyContinue }
    return $true
}

function Stop-AppHard {
    $procs = @(Get-Process -Name $AppName -ErrorAction SilentlyContinue)
    foreach ($p in $procs) { taskkill /PID $p.Id /F | Out-Null }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline -and (Test-AppRunning)) { Start-Sleep -Milliseconds 200 }
}

# ---------- 0. 清理现场 ----------
Info "数据目录：$DataDir"
if (Test-AppRunning) {
    if (-not $KillRunning) {
        Write-Host "FAIL  $AppExe 正在运行：先退出 Vela（托盘 → 退出），或加 -KillRunning"
        exit 1
    }
    Stop-AppHard
}
foreach ($f in @($CleanMarker, $SessionMarker, $SafeModeFile)) {
    if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force }
}

# ---------- 1. 强杀矩阵 ----------
if (-not $SkipKillMatrix) {
    Info '强杀矩阵：三个 host 逐个 taskkill'
    if (-not (Start-App $true)) { exit 1 }
    $log = Get-TodayLog
    foreach ($hostName in @('taskbar-host', 'display-host', 'capture-host')) {
        if (-not (Wait-LogMatch ("{0}: ready" -f $hostName) 20 "$hostName 拉起")) { continue }
        # P2-19：按「本应用的子进程 PID」杀，不能按映像名全局杀（开发机上
        # 可能同时跑多个 Vela/调试实例，/IM 会误杀别人的 host）。
        $appProc = Get-Process -Name $AppName -ErrorAction SilentlyContinue | Select-Object -First 1
        $targets = @()
        if ($appProc) {
            $targets = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($appProc.Id)" -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -ieq "$hostName.exe" })
        }
        if ($targets.Count -eq 0) { Fail "$hostName 未找到本应用的子进程（pid=$($appProc.Id)）"; continue }
        foreach ($t in $targets) { taskkill /PID $t.ProcessId /F | Out-Null }
        if ($LASTEXITCODE -ne 0) { Fail "$hostName 强杀失败（taskkill 退出码 $LASTEXITCODE）"; continue }
        Start-Sleep -Seconds 2
        if (Test-AppRunning) { Pass "$hostName 强杀后主进程存活" } else { Fail "$hostName 强杀后主进程消失" }
        if (Wait-LogMatch ("{0}: (?:读端断开|心跳超时)" -f $hostName) 12 "$hostName 死亡被监督器观察到") {
            Pass "$hostName 死亡被监督器记录"
        }
    }
}

# ---------- 2. 会话结束 clean-marker ----------
if (-not $SkipSessionMarker) {
    Info '会话结束：向隐藏窗口发 WM_QUERYENDSESSION / WM_ENDSESSION'
    $nativeSrc = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class VelaSessionNative {
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    /// FindWindow 对「跨进程注册的类名」并不可靠（实测返回 0，而 EnumWindows
    /// 能看到同名类），所以按类名枚举取句柄。
    public static IntPtr FindByClass(string className) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
            var sb = new StringBuilder(256);
            GetClassName(h, sb, 256);
            if (sb.ToString().Equals(className, StringComparison.Ordinal)) { found = h; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }
}
'@
    Add-Type -TypeDefinition $nativeSrc -ErrorAction SilentlyContinue
    $hwnd = [VelaSessionNative]::FindByClass('VelaSessionEnd')
    if ($hwnd -eq [IntPtr]::Zero) {
        Fail '找不到隐藏窗口 VelaSessionEnd（shared/session_end 未安装或安装失败，看日志）'
    } else {
        [void][VelaSessionNative]::SendMessage($hwnd, 0x0011, [IntPtr]::Zero, [IntPtr]::Zero) # WM_QUERYENDSESSION
        Start-Sleep -Milliseconds 600
        if (Test-Path -LiteralPath $CleanMarker) { Pass 'WM_QUERYENDSESSION → shutdown.clean 已写' }
        else { Fail 'WM_QUERYENDSESSION 未写 shutdown.clean' }

        [void][VelaSessionNative]::SendMessage($hwnd, 0x0016, [IntPtr]::Zero, [IntPtr]::Zero) # WM_ENDSESSION(FALSE)
        Start-Sleep -Milliseconds 600
        if (-not (Test-Path -LiteralPath $CleanMarker)) { Pass 'WM_ENDSESSION(FALSE) → 标记已撤销' }
        else { Fail 'WM_ENDSESSION(FALSE) 未撤销 shutdown.clean（关机取消会留下假 clean）' }

        [void][VelaSessionNative]::SendMessage($hwnd, 0x0016, [IntPtr]1, [IntPtr]::Zero) # WM_ENDSESSION(TRUE)
        Start-Sleep -Milliseconds 600
        if (Test-Path -LiteralPath $CleanMarker) { Pass 'WM_ENDSESSION(TRUE) → shutdown.clean 已写' }
        else { Fail 'WM_ENDSESSION(TRUE) 未写 shutdown.clean' }
    }
}

# ---------- 3. 异常退出 → 安全模式 ----------
if (-not $SkipSafeMode) {
    Info '安全模式：强杀主进程后重启'
    # 先撤掉上一步的 clean marker，否则强杀会被判成正常退出。
    if (Test-Path -LiteralPath $CleanMarker) { Remove-Item -LiteralPath $CleanMarker -Force }
    Stop-AppHard
    if (-not (Test-AppRunning)) { Pass '主进程已被强杀' } else { Fail '主进程强杀后仍在运行' }

    if (-not (Start-App $true)) { exit 1 }
    if (Wait-LogMatch 'startup_guard: 安全模式开启' 20 '安全模式开启') {
        Pass '异常退出 → 下次启动进入安全模式'
    }
    if (Wait-LogMatch '已禁用（安全模式或未启用）' 10 '卫星被禁用') {
        Pass '安全模式 → 卫星监督器被禁用'
    }

    # 收尾：清安全模式持久标记 + 用关机消息写 clean marker 再正常杀掉，
    # 让下次启动不做异常判定（也不留在安全模式）。
    if (Test-Path -LiteralPath $SafeModeFile) { Remove-Item -LiteralPath $SafeModeFile -Force }
    $hwnd = [VelaSessionNative]::FindByClass('VelaSessionEnd')
    if ($hwnd -ne [IntPtr]::Zero) {
        [void][VelaSessionNative]::SendMessage($hwnd, 0x0016, [IntPtr]1, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 600
    }
    Stop-AppHard
}

Write-Host ''
if ($script:Failures -gt 0) {
    Write-Host "矩阵结果：$($script:Failures) 项失败" -ForegroundColor Red
    exit 1
}
Write-Host '矩阵结果：全部通过' -ForegroundColor Green
exit 0
