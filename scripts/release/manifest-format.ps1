#Requires -Version 5.1
<#
.SYNOPSIS
    发布清单（SHA256SUMS）行格式的唯一 PowerShell 实现。

.DESCRIPTION
    行格式：<sha256>  <size-bytes>  <version>  <relative-path>（路径是行尾字段，
    可含空格）。

    此前 sum.ps1 用字符串拼接写行、verify.ps1 用正则解析，同一条格式在两份
    脚本里各写一遍——改一半就分叉。现在两者都 dot-source 本文件；JS 侧规范
    实现在 scripts/lib/release-manifest.mjs，两端的逐行一致性由
    scripts/release/manifest.test.mjs 断言（坏行 / 大写哈希 / 路径越界）。

    用法（dot-source，不要直接执行）：
        . (Join-Path $PSScriptRoot 'manifest-format.ps1')

    提供：
      * Format-ManifestLine    生成一行（校验哈希 / 大小 / 版本 / 路径越界）
      * Parse-ManifestLine     解析一行 → Kind = Blank | Comment | Entry | Malformed
      * Test-SafeArtifactPath  路径必须位于产物目录内（禁绝对路径 / 盘符 / ..）
#>

# 行格式说明与行正则：与 manifest-format.mjs 的 MANIFEST_FORMAT / LINE_RE 同口径。
$script:ManifestFormat = '<sha256>  <size-bytes>  <version>  <relative-path>'
$script:ManifestLinePattern = '^([0-9a-fA-F]{64})[ \t]+([0-9]+)[ \t]+(\S+)[ \t]+(.+?)[ \t]*$'
$script:ManifestVersionCommentPattern = '^#\s*version:\s*(\S+)'

<#
.SYNOPSIS
    路径是否位于产物目录内：禁止反斜杠外的绝对路径、盘符与 `..` 片段。
#>
function Test-SafeArtifactPath {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$RelativePath
    )

    $norm = $RelativePath.Replace('\', '/')
    if ($norm -match '^/') { return $false }
    if ($norm -match '^[A-Za-z]:') { return $false }
    if (($norm -split '/') -contains '..') { return $false }
    return $true
}

<#
.SYNOPSIS
    生成一行：字段间两个空格、路径落在行尾；非法输入抛异常（不静默写坏行）。
#>
function Format-ManifestLine {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Hash,
        [Parameter(Mandatory)][long]$Size,
        [Parameter(Mandatory)][AllowEmptyString()][string]$Version,
        [Parameter(Mandatory)][AllowEmptyString()][string]$RelativePath
    )

    $h = $Hash.ToLowerInvariant()
    if ($h -notmatch '^[0-9a-f]{64}$') { throw 'hash 必须是 64 位十六进制' }
    if ($Size -lt 0) { throw 'size 必须是非负整数' }
    if (-not $Version -or $Version -match '\s') { throw 'version 不能为空或含空白' }
    if (-not (Test-SafeArtifactPath -RelativePath $RelativePath)) { throw "产物路径越界：$RelativePath" }
    return "$h  $Size  $Version  $RelativePath"
}

<#
.SYNOPSIS
    解析一行。Kind=Blank 空行 / Comment 注释（带 Version 时已解析）/ Entry 条目 /
    Malformed 坏行（调用方决定文案与退出码）。
#>
function Parse-ManifestLine {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Line
    )

    $text = $Line
    if ($text.Length -gt 0 -and $text[$text.Length - 1] -eq "`r") { $text = $text.Substring(0, $text.Length - 1) }
    if ($text.Trim() -eq '') { return [pscustomobject]@{ Kind = 'Blank'; Text = $text; Entry = $null } }
    if ($text.StartsWith('#')) {
        $version = ''
        if ($text -match $script:ManifestVersionCommentPattern) { $version = $Matches[1] }
        return [pscustomobject]@{ Kind = 'Comment'; Text = $text; Version = $version; Entry = $null }
    }
    # 文件名为行尾字段（兼容含空格的产物名，如 "Focus Desk_0.1.0_x64-setup.exe"）
    if ($text -match $script:ManifestLinePattern) {
        return [pscustomobject]@{
            Kind  = 'Entry'
            Text  = $text
            Entry = [pscustomobject]@{
                Hash    = $Matches[1].ToLowerInvariant()
                Size    = [int64]$Matches[2]
                Version = $Matches[3]
                Rel     = $Matches[4]
            }
        }
    }
    return [pscustomobject]@{ Kind = 'Malformed'; Text = $text; Entry = $null }
}
