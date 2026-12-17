# 网页聊天哨兵：每 2 秒看一眼 chat.json，发现新的「用户」消息就写自己的唤醒文件。
# 桥（webchat-bridge）读 chat-wake.json 并把话 steer 进会话，和 QQ 那套完全独立。
#
# 2026-12-13 分家：以前和 QQ 哨兵都整文件覆盖 qq-wake.json，
#   桥一消费就把它改名带走 —— 后写的盖掉先写的，被盖的那条唤醒就丢了（"截断"）。
#   现在网页写 chat-wake.json，QQ 写 qq-wake.json，两边各归各的。
#
# 2026-12-14 路径本地化：不再写死盘符。
#   第一次运行会找一遍（环境变量 → 常见位置），把结果写进 webchat-paths.json；
#   以后每次直接读那个文件，不再扫描。要改就编辑 webchat-paths.json 或删掉它重来。
#
# 用法: powershell -NoProfile -File webchat-sentinel.ps1
param(
    [int]$IntervalSec = 2,
    [int]$ParentPid = 0
)

$ErrorActionPreference = 'Continue'

# ---------------- 路径解析（只做一次，之后读缓存） ----------------
$pathsFile = Join-Path $PSScriptRoot 'webchat-paths.json'

function Save-Paths($chatPath, $stateDir) {
    $obj = [ordered]@{
        chatPath = $chatPath
        stateDir = $stateDir
        savedAt  = (Get-Date).ToString('o')
    }
    try {
        [System.IO.File]::WriteAllText($pathsFile, ($obj | ConvertTo-Json -Depth 3),
            (New-Object System.Text.UTF8Encoding($false)))
    } catch {}
}

function Resolve-Paths {
    if (Test-Path -LiteralPath $pathsFile) {
        try {
            $p = Get-Content -LiteralPath $pathsFile -Raw -Encoding utf8 | ConvertFrom-Json
            if ($p.stateDir) {
                return @{ chatPath = [string]$p.chatPath; stateDir = [string]$p.stateDir; fresh = $false }
            }
        } catch {}
    }

    # 状态目录：优先脚本旁边已有的 .qq-state，否则新建一个
    $stateDir = Join-Path $PSScriptRoot '.qq-state'
    if (-not (Test-Path -LiteralPath $stateDir)) {
        $parentState = Join-Path (Split-Path $PSScriptRoot -Parent) '.qq-state'
        if (Test-Path -LiteralPath $parentState) { $stateDir = $parentState }
    }

    # 聊天记录：环境变量优先，其次几个常见落点
    $cands = @()
    if ($env:WEBCHAT_CHAT) { $cands += $env:WEBCHAT_CHAT }
    $cands += (Join-Path $PSScriptRoot 'chat.json')
    $cands += (Join-Path (Split-Path $PSScriptRoot -Parent) 'AI\webavatar\chat.json')
    $cands += (Join-Path $PSScriptRoot 'webavatar\chat.json')
    if ($env:USERPROFILE) { $cands += (Join-Path $env:USERPROFILE 'webavatar\chat.json') }
    $chatPath = ''
    foreach ($c in $cands) {
        if ($c -and (Test-Path -LiteralPath $c)) { $chatPath = $c; break }
    }
    if (-not $chatPath -and $cands.Count -gt 0) { $chatPath = $cands[0] }

    Save-Paths $chatPath $stateDir
    return @{ chatPath = $chatPath; stateDir = $stateDir; fresh = $true }
}

$resolved  = Resolve-Paths
$chatPath  = $resolved.chatPath
$stateDir  = $resolved.stateDir
$wakePath  = Join-Path $stateDir 'chat-wake.json'
$statePath = Join-Path $stateDir 'webchat-last.json'
$logPath   = Join-Path $stateDir 'webchat-sentinel.log'
$pidPath   = Join-Path $stateDir 'webchat-sentinel.pid'
$beatPath  = Join-Path $stateDir 'webchat-sentinel.beat'

try {
    if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
} catch {}

function Log($m) {
    try {
        $line = (Get-Date -Format 'HH:mm:ss') + '  ' + $m
        Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
    } catch {}
}

if ($resolved.fresh) {
    Log ('首次运行，路径已写入 ' + $pathsFile)
    Log ('  chatPath = ' + $chatPath)
    Log ('  stateDir = ' + $stateDir)
    if (-not (Test-Path -LiteralPath $chatPath)) {
        Log ('找不到聊天记录 ' + $chatPath + '，请编辑 ' + $pathsFile + ' 里的 chatPath')
    }
}

# 单实例：pid 文件里那个进程还活着就直接退出，避免几个哨兵同时判断"文件空闲"再互相覆盖
if (Test-Path -LiteralPath $pidPath) {
    $oldPid = 0
    try { $oldPid = [int](Get-Content -LiteralPath $pidPath -Raw -Encoding utf8).Trim() } catch { $oldPid = 0 }
    if ($oldPid -gt 0 -and $oldPid -ne $PID) {
        $alive = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
        if ($alive) {
            Log ('已有实例在跑 pid=' + $oldPid + '，退出')
            exit 0
        }
    }
}
try {
    [System.IO.File]::WriteAllText($pidPath, [string]$PID, (New-Object System.Text.UTF8Encoding($false)))
} catch {}

# 上次已经唤醒过的最大 id
$lastId = 0
if (Test-Path -LiteralPath $statePath) {
    try {
        $st = Get-Content -LiteralPath $statePath -Raw -Encoding utf8 | ConvertFrom-Json
        if ($st.lastId) { $lastId = [int]$st.lastId }
    } catch {}
}
Log ("启动，lastId=" + $lastId + "  间隔 " + $IntervalSec + "s  写 " + $wakePath)

while ($true) {
    try { [System.IO.File]::WriteAllText($beatPath, (Get-Date).ToString('o'), (New-Object System.Text.UTF8Encoding($false))) } catch {}
    if ($ParentPid -gt 0) {
        $hostProc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $hostProc) { Log '宿主进程没了，退出'; break }
    }
    Start-Sleep -Seconds $IntervalSec
    if (-not (Test-Path -LiteralPath $chatPath)) { continue }

    # 自己那份还没被桥搬走 -> 这一轮不写，别覆盖自己未送达的那条
    if (Test-Path -LiteralPath $wakePath) { continue }

    $msgs = @()
    try {
        $box = Get-Content -LiteralPath $chatPath -Raw -Encoding utf8 | ConvertFrom-Json
        $msgs = @($box.msgs)
    } catch { continue }
    if ($msgs.Count -eq 0) { continue }

    $mine = @($msgs | Where-Object { $_.who -eq 'me' -and [int]$_.id -gt $lastId })
    if ($mine.Count -eq 0) { continue }

    $top = ($mine | Sort-Object { [int]$_.id })[-1]
    $newId = [int]$top.id
    $text = [string]$top.text

    $payload = [ordered]@{
        at      = (Get-Date).ToString('o')
        reason  = 'chat-list-changed'
        changed = @(@{ chat = '网页聊天'; time = (Get-Date -Format 'HH:mm'); preview = $text })
        digest  = ('webchat-' + $newId)
    }

    $written = $false
    try {
        $dir = Split-Path -Parent $wakePath
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $json = $payload | ConvertTo-Json -Depth 5 -Compress
        # 先写临时文件再改名，避免桥读到写一半的内容
        $tmp = $wakePath + '.tmp'
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $wakePath -Force
        $written = $true
        $snip = $text.Substring(0, [Math]::Min(30, $text.Length))
        Log ('唤醒 id=' + $newId + '  ' + $snip)
    } catch { Log ('写唤醒失败: ' + $_.Exception.Message) }

    # 只有真的写出去了才推进 lastId，否则下一拍重试
    if ($written) {
        $lastId = $newId
        try {
            $stateJson = @{ lastId = $newId } | ConvertTo-Json -Compress
            [System.IO.File]::WriteAllText($statePath, $stateJson, (New-Object System.Text.UTF8Encoding($false)))
        } catch {}
    }
}
