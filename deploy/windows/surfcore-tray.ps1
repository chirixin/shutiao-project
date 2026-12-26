# SurfCore QQ 私聊 · 系统托盘
# 登录后由 Startup VBS 隐藏启动；负责显示状态、运行/重试自启动流程、查看日志。
# 托盘退出不会停止 DSH、SnowLuma 或 QQ 模块。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:TrayDir = $PSScriptRoot
$script:BootScript = Join-Path $PSScriptRoot 'surfcore-autostart.ps1'
$script:BootLog = Join-Path $PSScriptRoot 'autostart.log'
$script:ResultFile = Join-Path $PSScriptRoot 'last-result.json'
$script:TrayLog = Join-Path $PSScriptRoot 'tray.log'
$script:LockPath = Join-Path $PSScriptRoot 'tray.lock'
$script:IconPath = Join-Path (Join-Path $PSScriptRoot 'tray') 'surfcore-tray.ico'
$script:StatusFile = Join-Path $env:LOCALAPPDATA 'SurfCore\user-data\qq-private-status.json'
$script:PetRoot = Join-Path $env:LOCALAPPDATA 'SurfCore\pet'
$script:PetExe = Join-Path $script:PetRoot 'runtime\electron-v45.0.0\electron.exe'
$script:PetPidFile = Join-Path $script:PetRoot 'run.pid'
$script:PetBridgeStatus = Join-Path $script:PetRoot 'bridge\status.json'
$script:PetStdout = Join-Path $script:PetRoot 'pet-stdout.log'
$script:VoiceConfigFile = Join-Path $env:LOCALAPPDATA 'SurfCore\user-data\voice-tts.config.json'
$script:VoiceDataDir = Join-Path $env:LOCALAPPDATA 'SurfCore\user-data\voice-tts'
$script:VoicePidFile = Join-Path $script:VoiceDataDir 'gptsovits-api.pid'
$script:VoiceStdout = Join-Path $script:VoiceDataDir 'gptsovits-api.out.log'
$script:VoiceStderr = Join-Path $script:VoiceDataDir 'gptsovits-api.err.log'
$script:DshExe = ''
try {
    $script:DeployConfigFile = Join-Path $PSScriptRoot 'shutiao-deploy.json'
    if (Test-Path -LiteralPath $script:DeployConfigFile) {
        $deployCfg = Get-Content -LiteralPath $script:DeployConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $script:DshExe = [string]$deployCfg.dshExe
    }
} catch { }
$script:SnowUrl = 'http://127.0.0.1:5099'
$script:TrayLock = $null
$script:NotifyIcon = $null
$script:Icon = $null
$script:Menu = $null
$script:Timer = $null
$script:HeaderItem = $null
$script:VoiceStatusItem = $null
$script:VoiceStartItem = $null
$script:VoiceRestartItem = $null
$script:VoiceStopItem = $null
$script:BootProcess = $null
$script:Exiting = $false
$script:LastAnnounced = ''
$script:State = 'starting'
$script:Facts = $null
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-TrayLog([string]$Message) {
    try {
        $line = '[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
        [IO.File]::AppendAllText($script:TrayLog, $line + "`r`n", $script:Utf8NoBom)
    } catch { }
}

function Read-JsonFile([string]$Path) {
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json)
    } catch { return $null }
}

function Format-IsoLocal($Value) {
    if (-not $Value) { return '-' }
    if ($Value -is [datetime]) { return $Value.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') }
    try { return ([DateTimeOffset]::Parse([string]$Value)).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') }
    catch { return [string]$Value }
}

function Test-LocalPort([int]$Port, [int]$TimeoutMs = 250) {
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch { return $false }
    finally { if ($client) { try { $client.Close() } catch { } } }
}

function Test-DshRunning {
    try { return [bool](Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) }
    catch { return $false }
}

function Get-Facts {
    $petPid = 0
    $petAlive = $false
    try {
        $raw = (Get-Content -LiteralPath $script:PetPidFile -Raw -Encoding UTF8 -ErrorAction Stop).Trim()
        $parsed = 0
        if ([int]::TryParse($raw, [ref]$parsed) -and $parsed -gt 0) {
            $proc = Get-Process -Id $parsed -ErrorAction SilentlyContinue
            if ($proc) {
                try { if ($proc.Path -ieq $script:PetExe) { $petAlive = $true; $petPid = $parsed } } catch { }
            }
        }
    } catch { }
    $voiceConfig = Read-JsonFile $script:VoiceConfigFile
    $voicePort = 9880
    if ($voiceConfig -and $voiceConfig.port) { [void][int]::TryParse([string]$voiceConfig.port, [ref]$voicePort) }
    $voiceEnabled = [bool]($voiceConfig -and $voiceConfig.enabled -eq $true -and $voiceConfig.mode -eq 'explicit-only')
    return @{
        qq = (Read-JsonFile $script:StatusFile)
        result = (Read-JsonFile $script:ResultFile)
        snowluma = (Test-LocalPort 5099)
        onebot = (Test-LocalPort 3000)
        dsh = (Test-DshRunning)
        petBridge = (Read-JsonFile $script:PetBridgeStatus)
        petAlive = $petAlive
        petPid = $petPid
        voiceConfig = $voiceConfig
        voiceEnabled = $voiceEnabled
        voicePort = $voicePort
        voiceListening = $(if ($voiceEnabled) { Test-LocalPort $voicePort } else { $false })
    }
}

function Get-VoiceProcess {
    try {
        $cfg = Read-JsonFile $script:VoiceConfigFile
        if (-not $cfg) { return $null }
        $rawPid = (Get-Content -LiteralPath $script:VoicePidFile -Raw -Encoding UTF8 -ErrorAction Stop).Trim()
        $procId = 0
        if (-not [int]::TryParse($rawPid, [ref]$procId) -or $procId -le 0) { return $null }
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction SilentlyContinue
        if (-not $proc) { return $null }
        $expectedPython = [IO.Path]::GetFullPath((Join-Path ([string]$cfg.rootDir) ([string]$cfg.pythonRelative)))
        if ($proc.ExecutablePath -and ([IO.Path]::GetFullPath([string]$proc.ExecutablePath) -ieq $expectedPython) -and $proc.CommandLine -match 'api_v2\.py') { return $proc }
    } catch { }
    return $null
}

function Stop-VoiceService {
    $proc = Get-VoiceProcess
    if (-not $proc) { return $false }
    $port = 9880
    $cfg = Read-JsonFile $script:VoiceConfigFile
    if ($cfg -and $cfg.port) { [void][int]::TryParse([string]$cfg.port, [ref]$port) }
    Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction Stop
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-LocalPort $port 150)) { break }
        Start-Sleep -Milliseconds 200
    }
    try { Remove-Item -LiteralPath $script:VoicePidFile -Force -ErrorAction SilentlyContinue } catch { }
    Write-TrayLog ("voice service stopped pid=" + [string]$proc.ProcessId)
    return $true
}

function Start-VoiceService([switch]$Restart) {
    $cfg = Read-JsonFile $script:VoiceConfigFile
    if (-not $cfg -or $cfg.enabled -ne $true -or $cfg.mode -ne 'explicit-only') { throw '语音回复未启用或配置无效，无法启动语音服务。' }
    $port = 9880
    if ($cfg.port) { [void][int]::TryParse([string]$cfg.port, [ref]$port) }
    if ($port -lt 1025 -or $port -gt 65535) { throw '语音配置的端口无效。' }
    if ($Restart) {
        [void](Stop-VoiceService)
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline -and (Test-LocalPort $port 200)) { Start-Sleep -Milliseconds 200 }
        if (Test-LocalPort $port 250) { throw ('端口 ' + $port + ' 仍被其他进程占用，未重启。') }
    }
    if (Test-LocalPort $port 300) { return $false }
    $root = [string]$cfg.rootDir
    $python = Join-Path $root ([string]$cfg.pythonRelative)
    $api = Join-Path $root ([string]$cfg.apiScript)
    if (-not (Test-Path -LiteralPath $python) -or -not (Test-Path -LiteralPath $api)) { throw '找不到 GPT-SoVITS 的运行环境或 api_v2.py。' }
    if (-not (Test-Path -LiteralPath $script:VoiceDataDir)) { New-Item -ItemType Directory -Path $script:VoiceDataDir -Force | Out-Null }
    $out = Join-Path $script:VoiceDataDir 'gptsovits-api.tray.out.log'
    $err = Join-Path $script:VoiceDataDir 'gptsovits-api.tray.err.log'
    $proc = Start-Process -FilePath $python -ArgumentList @('-I', $api, '-a', '127.0.0.1', '-p', [string]$port) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
    [IO.File]::WriteAllText($script:VoicePidFile, [string]$proc.Id, $script:Utf8NoBom)
    Write-TrayLog ("voice service start requested pid=" + $proc.Id + " port=" + $port)
    return $true
}

function Update-VoiceMenuItems {
    param($Facts)
    if (-not $script:VoiceStatusItem) { return }
    if (-not $Facts.voiceEnabled) {
        $script:VoiceStatusItem.Text = '语音回复：未启用（普通聊天只回文字）'
        $script:VoiceStartItem.Enabled = $false
        $script:VoiceRestartItem.Enabled = $false
        $script:VoiceStopItem.Enabled = $false
    } elseif ($Facts.voiceListening) {
        $script:VoiceStatusItem.Text = ('语音服务：在线 · GPT-SoVITS v2ProPlus · 仅明确请求时合成')
        $script:VoiceStartItem.Text = '语音已就绪（无需启动）'
        $script:VoiceStartItem.Enabled = $false
        $script:VoiceRestartItem.Enabled = $true
        $script:VoiceStopItem.Enabled = $true
    } else {
        $script:VoiceStatusItem.Text = '语音服务：未启动（发语音请求时会按需启动）'
        $script:VoiceStartItem.Text = '启动 / 预热语音服务'
        $script:VoiceStartItem.Enabled = $true
        $script:VoiceRestartItem.Enabled = $false
        $script:VoiceStopItem.Enabled = $false
    }
}

function Set-TrayText([string]$Text) {
    try {
        $safe = if ($Text.Length -gt 63) { $Text.Substring(0, 63) } else { $Text }
        $script:NotifyIcon.Text = $safe
    } catch { try { $script:NotifyIcon.Text = 'SurfCore QQ 私聊' } catch { } }
}

function Set-State([string]$State, [string]$Tooltip, [string]$Title = '', [string]$Message = '', [System.Windows.Forms.ToolTipIcon]$IconKind = [System.Windows.Forms.ToolTipIcon]::Info) {
    $script:State = $State
    Set-TrayText $Tooltip
    if ($script:HeaderItem) { $script:HeaderItem.Text = $Tooltip }
    if ($script:State -ne $script:LastAnnounced) {
        $script:LastAnnounced = $script:State
        Write-TrayLog ("state=$State text=$Tooltip")
        if ($script:LastAnnounced -ne 'initial' -and $Title -and $script:NotifyIcon) {
            try { $script:NotifyIcon.ShowBalloonTip(4500, $Title, $Message, $IconKind) } catch { }
        }
    }
}

function Start-BootWorkflow([switch]$SkipDelay) {
    if ($script:Exiting) { return }
    if ($script:BootProcess) {
        try { if (-not $script:BootProcess.HasExited) { return } } catch { }
    }
    if (-not (Test-Path -LiteralPath $script:BootScript)) { throw ('找不到自启动脚本：' + $script:BootScript) }
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($script:BootScript)`""
    if ($SkipDelay) { $arguments += ' -SkipDelay' }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ps
    $psi.Arguments = $arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $script:BootProcess = [System.Diagnostics.Process]::Start($psi)
    Write-TrayLog ("boot workflow started pid=" + $script:BootProcess.Id + " skipDelay=" + [bool]$SkipDelay)
    Set-State 'starting' 'SurfCore · 正在检测并启动…'
}

function Update-TrayState {
    if ($script:Exiting) { return }
    if ($script:BootProcess -and -not $script:BootProcess.HasExited) {
        Set-State 'starting' 'SurfCore · 正在检测并启动…'
        return
    }
    if ($script:BootProcess) {
        $code = $null
        try { $code = $script:BootProcess.ExitCode } catch { }
        Write-TrayLog ("boot workflow ended exit=" + [string]$code)
        $script:BootProcess = $null
    }
    $script:Facts = Get-Facts
    $f = $script:Facts
    Update-VoiceMenuItems $f
    $qq = $f.qq
    $res = $f.result
    $online = ($qq -and $qq.state -eq 'running' -and $qq.connected -eq $true -and $qq.loggedIn -eq $true)
    $petOnline = ($f.petAlive -eq $true -and $f.petBridge -and $f.petBridge.presence -and $f.petBridge.presence.online -eq $true)
    if ($online -and $petOnline) {
        $name = ''
        if ($qq.account -and $qq.account.nickname) { $name = [string]$qq.account.nickname }
        $petName = ''
        if ($f.petBridge.role -and $f.petBridge.role.name) { $petName = [string]$f.petBridge.role.name }
        $readyText = 'SurfCore · QQ + SurfPet 在线'
        $readyMessage = 'QQ 私聊机器人和 ' + $petName + ' 桌宠都已上线。'
        if ($f.voiceEnabled -and $f.voiceListening) {
            $readyText = 'SurfCore · QQ + SurfPet + 语音在线'
            $readyMessage += ' GPT-SoVITS v2ProPlus 本机语音已预热；只有明确要求时才发语音。'
        } elseif ($f.voiceEnabled) {
            $readyText = 'SurfCore · QQ + SurfPet 在线 · 语音待命'
            $readyMessage += ' GPT-SoVITS 语音未预热，首次发语音请求时会按需启动。'
        }
        Set-State 'ready' $readyText 'SurfCore 与 SurfPet 已就绪' $readyMessage ([System.Windows.Forms.ToolTipIcon]::Info)
        return
    }
    $code = ''
    if ($res -and $res.code) { $code = [string]$res.code }
    if ($online -and -not $petOnline) {
        Set-State 'degraded' 'SurfCore · QQ 在线，SurfPet 未连接 · 右键查看' 'SurfPet 未在线' 'QQ 私聊正常，但SurfPet桌宠进程或桥接未就绪。右键可重新检测并启动。' ([System.Windows.Forms.ToolTipIcon]::Warning)
        return
    }
    if ($code -eq 'WRONG_QQ') {
        Set-State 'error' 'SurfCore · QQ 账号不对 · 右键查看' 'SurfCore 未启动' '当前登录的不是配置中的机器人 QQ。请切回机器人账号后重试。' ([System.Windows.Forms.ToolTipIcon]::Error)
        return
    }
    if ($code -eq 'LOGIN_TIMEOUT') {
        Set-State 'error' 'SurfCore · 未检测到机器人登录' 'SurfCore 未启动' '等待机器人 QQ 登录超时。确认 SnowLuma / QQ 已登录后，右键重试。' ([System.Windows.Forms.ToolTipIcon]::Warning)
        return
    }
    if ($code -eq 'PET_NOT_READY' -or $code -eq 'PET_DISCONNECTED' -or $code -eq 'PET_FILES_MISSING') {
        Set-State 'error' 'SurfCore · SurfPet 未就绪 · 右键查看' 'SurfPet 未就绪' 'QQ 模块或已启动，但SurfPet桌宠进程或桥接未确认。打开状态详情或查看启动日志了解原因。' ([System.Windows.Forms.ToolTipIcon]::Error)
        return
    }
    if ($code -eq 'MODULE_NOT_READY' -or $code -eq 'EXCEPTION') {
        Set-State 'error' 'SurfCore · 启动未完成 · 右键查看' 'SurfCore 启动未完成' '打开状态详情或查看启动日志了解原因；右键可重新检测。' ([System.Windows.Forms.ToolTipIcon]::Error)
        return
    }
    if ($res -and $res.ok -eq $true) {
        Set-State 'degraded' 'SurfCore · 已启动，QQ 未连接 · 右键查看' 'SurfCore QQ 未连接' '自启动流程已完成，但 QQ 私聊模块当前未在线。右键可重新检测或查看状态。' ([System.Windows.Forms.ToolTipIcon]::Warning)
        return
    }
    if ($qq -and $qq.connected -eq $true -and $qq.loggedIn -eq $true) {
        Set-State 'degraded' 'SurfCore · QQ 在线但模块状态异常' 'QQ 私聊模块状态异常' '右键查看状态详情。' ([System.Windows.Forms.ToolTipIcon]::Warning)
        return
    }
    Set-State 'waiting' 'SurfCore · 等待机器人 QQ 登录…' '' '' ([System.Windows.Forms.ToolTipIcon]::Info)
}

function Get-StatusText {
    $f = Get-Facts
    $qq = $f.qq
    $r = $f.result
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('SurfCore QQ 私聊 · 托盘状态')
    $lines.Add(('当前状态：' + $script:State))
    $lines.Add('')
    $lines.Add(('SnowLuma（5099）：' + $(if ($f.snowluma) { '在线' } else { '离线' })))
    $lines.Add(('OneBot HTTP（3000）：' + $(if ($f.onebot) { '在线' } else { '离线' })))
    $lines.Add(('DSH Desktop：' + $(if ($f.dsh) { '运行中' } else { '未运行' })))
    if ($qq) {
        $online = ($qq.state -eq 'running' -and $qq.connected -eq $true -and $qq.loggedIn -eq $true)
        $lines.Add('')
        $lines.Add('QQ 私聊模块')
        $lines.Add(('  状态：' + $(if ($online) { '在线' } else { '离线 / 连接中' })))
        if ($qq.account) {
            $lines.Add(('  当前登录：' + [string]$qq.account.nickname + '（' + [string]$qq.account.userId + '）'))
        }
        $lines.Add(('  本次收到 / 已回复 / 失败：' + [string]$qq.received + ' / ' + [string]$qq.replied + ' / ' + [string]$qq.failed))
        $lines.Add(('  最近收到：' + (Format-IsoLocal $qq.lastIncomingAt)))
        $lines.Add(('  最近回复：' + (Format-IsoLocal $qq.lastReplyAt)))
        if ($qq.lastError) { $lines.Add(('  最近错误：' + [string]$qq.lastError)) }
    } else {
        $lines.Add('')
        $lines.Add('QQ 私聊模块：尚无状态文件（可能尚未启动）')
    }
    $lines.Add('')
    $lines.Add('语音回复 · GPT-SoVITS v2ProPlus（本机，不接云端）')
    if (-not $f.voiceEnabled) {
        $lines.Add('  状态：未启用，普通聊天只回文字')
    } else {
        $lines.Add(('  API 服务（127.0.0.1:' + [string]$f.voicePort + '）：' + $(if ($f.voiceListening) { '在线 / 已预热' } else { '未启动（首次语音请求会按需启动）' })))
        $lines.Add('  触发：仅主人明确说“发条语音给我”“用语音回复我”等；普通聊天绝不自动发语音')
        $lines.Add('  声音：GPT-SoVITS 已配置声音；失败自动回退文字')
        if ($qq) {
            $lines.Add(('  QQ 语音已发送 / 失败：' + [string]$qq.voiceReplies + ' / ' + [string]$qq.voiceFailed))
            $lines.Add(('  最近语音回复：' + (Format-IsoLocal $qq.lastVoiceAt)))
            if ($qq.lastVoiceError) { $lines.Add(('  最近语音错误：' + [string]$qq.lastVoiceError)) }
        }
    }
    $lines.Add(('  语音日志目录：' + $script:VoiceDataDir))
    $lines.Add('')
    $lines.Add('SurfPet SurfPet桌宠')
    if ($f.petAlive) {
        $lines.Add(('  桌面进程：运行中 pid=' + [string]$f.petPid))
    } else {
        $lines.Add('  桌面进程：未运行')
    }
    if ($f.petBridge) {
        $petOnline = ($f.petAlive -eq $true -and $f.petBridge.presence -and $f.petBridge.presence.online -eq $true)
        $lines.Add(('  对话桥接：' + $(if ($petOnline) { '已连接' } else { '未连接' })))
        if ($f.petBridge.role) { $lines.Add(('  角色：' + [string]$f.petBridge.role.name)) }
        if ($f.petBridge.chat) {
            $lines.Add(('  历史消息：' + [string]$f.petBridge.chat.messages + ' 条'))
            if ($f.petBridge.chat.lastError) { $lines.Add(('  最近错误：' + [string]$f.petBridge.chat.lastError)) }
        }
    } else {
        $lines.Add('  对话桥接：尚无状态（新版 SurfCore 可能尚未加载）')
    }
    if ($r) {
        $lines.Add('')
        $lines.Add('上次自启动检查')
        $lines.Add(('  结果：' + [string]$r.code + $(if ($r.ok -eq $true) { '（成功）' } else { '（未完成）' })))
        $lines.Add(('  时间：' + (Format-IsoLocal $r.at)))
        if ($r.error) { $lines.Add(('  错误：' + [string]$r.error)) }
    }
    $lines.Add('')
    $lines.Add(('启动日志：' + $script:BootLog))
    $lines.Add(('SurfPet 日志：' + $script:PetStdout))
    $lines.Add(('实时状态：' + $script:StatusFile))
    return ($lines -join "`r`n")
}

function Show-Status {
    $kind = if ($script:State -eq 'ready') { [System.Windows.Forms.MessageBoxIcon]::Information } else { [System.Windows.Forms.MessageBoxIcon]::Warning }
    [void][System.Windows.Forms.MessageBox]::Show((Get-StatusText), 'SurfCore QQ 私聊', [System.Windows.Forms.MessageBoxButtons]::OK, $kind)
}

function Open-LogFile([string]$Path) {
    if (Test-Path -LiteralPath $Path) { Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $Path + '"') }
    else { [void][System.Windows.Forms.MessageBox]::Show('日志还不存在：' + $Path, 'SurfCore QQ 私聊', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) }
}

try {
    # 一个桌面只允许一个托盘进程；文件锁由系统在进程退出或崩溃时自动释放。
    try { $script:TrayLock = [IO.File]::Open($script:LockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { exit 0 }
    if (-not (Test-Path -LiteralPath $script:IconPath)) { throw ('找不到托盘图标：' + $script:IconPath) }
    if (-not (Test-Path -LiteralPath $script:BootScript)) { throw ('找不到自启动脚本：' + $script:BootScript) }
    try {
        if ((Test-Path -LiteralPath $script:TrayLog) -and ((Get-Item -LiteralPath $script:TrayLog).Length -gt 2MB)) {
            Move-Item -LiteralPath $script:TrayLog -Destination ($script:TrayLog + '.old') -Force
        }
    } catch { }
    Write-TrayLog ("tray starting pid=$PID powershell=$($PSVersionTable.PSVersion)")

    $script:Icon = New-Object System.Drawing.Icon($script:IconPath, 32, 32)
    $script:NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
    $script:NotifyIcon.Icon = $script:Icon
    $script:NotifyIcon.Text = 'SurfCore · 正在检测并启动…'
    $script:NotifyIcon.Visible = $true

    $script:Menu = New-Object System.Windows.Forms.ContextMenuStrip
    $script:HeaderItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:HeaderItem.Text = 'SurfCore · 正在检测并启动…'
    $script:HeaderItem.Enabled = $false
    [void]$script:Menu.Items.Add($script:HeaderItem)
    [void]$script:Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    $itemStatus = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemStatus.Text = '查看状态详情'
    $itemStatus.Add_Click({ try { Show-Status } catch { Write-TrayLog ('Show-Status: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemStatus)

    $itemCheck = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemCheck.Text = '重新检测并启动（含 SurfPet、语音预热）'
    $itemCheck.Add_Click({ try { Start-BootWorkflow -SkipDelay; Update-TrayState } catch { Write-TrayLog ('Start-BootWorkflow: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemCheck)

    [void]$script:Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    $script:VoiceStatusItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:VoiceStatusItem.Text = '语音服务：检测中…'
    $script:VoiceStatusItem.Enabled = $false
    [void]$script:Menu.Items.Add($script:VoiceStatusItem)

    $script:VoiceStartItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:VoiceStartItem.Text = '启动 / 预热语音服务'
    $script:VoiceStartItem.Add_Click({
        try {
            $started = Start-VoiceService
            Update-TrayState
            if ($started) {
                try { $script:NotifyIcon.ShowBalloonTip(3500, 'SurfCore 语音服务', '正在预热 GPT-SoVITS v2ProPlus；加载完成后菜单会显示语音在线。', [System.Windows.Forms.ToolTipIcon]::Info) } catch { }
            }
        } catch {
            Write-TrayLog ('Start-VoiceService: ' + $_.Exception.Message)
            [void][System.Windows.Forms.MessageBox]::Show(('启动语音服务失败：' + $_.Exception.Message), 'SurfCore 托盘', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
        }
    })
    [void]$script:Menu.Items.Add($script:VoiceStartItem)

    $script:VoiceRestartItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:VoiceRestartItem.Text = '重启语音服务'
    $script:VoiceRestartItem.Add_Click({
        try {
            $started = Start-VoiceService -Restart
            Update-TrayState
            if ($started) { try { $script:NotifyIcon.ShowBalloonTip(3500, 'SurfCore 语音服务', '已请求重启 GPT-SoVITS；加载完成后菜单会显示语音在线。', [System.Windows.Forms.ToolTipIcon]::Info) } catch { } }
        } catch {
            Write-TrayLog ('Restart-VoiceService: ' + $_.Exception.Message)
            [void][System.Windows.Forms.MessageBox]::Show(('重启语音服务失败：' + $_.Exception.Message), 'SurfCore 托盘', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
        }
    })
    [void]$script:Menu.Items.Add($script:VoiceRestartItem)

    $script:VoiceStopItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:VoiceStopItem.Text = '暂时停止语音服务（释放显存）'
    $script:VoiceStopItem.Add_Click({
        try {
            $stopped = Stop-VoiceService
            Update-TrayState
            if ($stopped) { try { $script:NotifyIcon.ShowBalloonTip(3500, 'SurfCore 语音服务', '已停止。之后明确要求发语音时会自动重新启动，也可右键手动预热。', [System.Windows.Forms.ToolTipIcon]::Info) } catch { } }
        } catch {
            Write-TrayLog ('Stop-VoiceService: ' + $_.Exception.Message)
            [void][System.Windows.Forms.MessageBox]::Show(('停止语音服务失败：' + $_.Exception.Message), 'SurfCore 托盘', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
        }
    })
    [void]$script:Menu.Items.Add($script:VoiceStopItem)

    $itemVoiceLog = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemVoiceLog.Text = '打开 GPT-SoVITS 语音日志'
    $itemVoiceLog.Add_Click({
        try {
            $candidates = @($script:VoiceStdout, $script:VoiceStderr, (Join-Path $script:VoiceDataDir 'gptsovits-api.autostart.out.log'), (Join-Path $script:VoiceDataDir 'gptsovits-api.autostart.err.log'), (Join-Path $script:VoiceDataDir 'gptsovits-api.tray.out.log'), (Join-Path $script:VoiceDataDir 'gptsovits-api.tray.err.log')) | Where-Object { Test-Path -LiteralPath $_ }
            $latest = $candidates | Sort-Object { (Get-Item -LiteralPath $_).LastWriteTime } -Descending | Select-Object -First 1
            if (-not $latest) { Open-LogFile $script:VoiceStdout } else { Open-LogFile ([string]$latest) }
        } catch { Write-TrayLog ('Open voice log: ' + $_.Exception.Message) }
    })
    [void]$script:Menu.Items.Add($itemVoiceLog)
    [void]$script:Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

    $itemDsh = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemDsh.Text = '打开 DSH / SurfCore'
    $itemDsh.Add_Click({ try { if (Test-Path -LiteralPath $script:DshExe) { Start-Process -FilePath $script:DshExe } } catch { Write-TrayLog ('Open DSH: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemDsh)

    $itemSnow = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemSnow.Text = '打开 SnowLuma 网页'
    $itemSnow.Add_Click({ try { Start-Process $script:SnowUrl } catch { Write-TrayLog ('Open SnowLuma: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemSnow)

    $itemLog = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemLog.Text = '打开启动日志'
    $itemLog.Add_Click({ try { Open-LogFile $script:BootLog } catch { Write-TrayLog ('Open log: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemLog)

    $itemPetLog = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemPetLog.Text = '打开 SurfPet 日志'
    $itemPetLog.Add_Click({ try { Open-LogFile $script:PetStdout } catch { Write-TrayLog ('Open pet log: ' + $_.Exception.Message) } })
    [void]$script:Menu.Items.Add($itemPetLog)

    [void]$script:Menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    $itemExit = New-Object System.Windows.Forms.ToolStripMenuItem
    $itemExit.Text = '退出托盘（QQ 服务继续运行）'
    $itemExit.Add_Click({
        try {
            $script:Exiting = $true
            if ($script:Timer) { $script:Timer.Stop() }
            $script:NotifyIcon.Visible = $false
            $script:NotifyIcon.Dispose()
            [System.Windows.Forms.Application]::Exit()
            Write-TrayLog 'tray exiting; services left running'
        } catch { }
    })
    [void]$script:Menu.Items.Add($itemExit)

    $script:NotifyIcon.ContextMenuStrip = $script:Menu
    $script:NotifyIcon.Add_DoubleClick({ try { Show-Status } catch { Write-TrayLog ('DoubleClick: ' + $_.Exception.Message) } })

    $script:Timer = New-Object System.Windows.Forms.Timer
    $script:Timer.Interval = 1500
    $script:Timer.Add_Tick({ try { Update-TrayState } catch { Write-TrayLog ('Timer: ' + $_.Exception.Message) } })

    # 先启动自启动流程、再开始轮询；BootProcess 存活期间不会把上一次 READY 或旧状态当成这次的成功。
    $script:LastAnnounced = 'initial'
    Set-State 'starting' 'SurfCore · 正在检测并启动…'
    Start-BootWorkflow
    $script:Timer.Start()
    Write-TrayLog 'tray ready'
    [System.Windows.Forms.Application]::Run()
}
catch {
    Write-TrayLog ('FATAL: ' + $_.Exception.Message)
    try { [void][System.Windows.Forms.MessageBox]::Show(('SurfCore 托盘启动失败：' + $_.Exception.Message), 'SurfCore QQ 私聊托盘', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error) } catch { }
    exit 1
}
finally {
    try { if ($script:Timer) { $script:Timer.Stop(); $script:Timer.Dispose() } } catch { }
    try { if ($script:BootTimer) { $script:BootTimer.Stop(); $script:BootTimer.Dispose() } } catch { }
    try { if ($script:NotifyIcon) { $script:NotifyIcon.Visible = $false; $script:NotifyIcon.Dispose() } } catch { }
    try { if ($script:Icon) { $script:Icon.Dispose() } } catch { }
    try { if ($script:TrayLock) { $script:TrayLock.Dispose() } } catch { }
    Write-TrayLog 'tray stopped'
}
