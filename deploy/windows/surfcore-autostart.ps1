param(
    [switch]$SkipDelay,
    [int]$LoginTimeoutSec = 300,
    [int]$ReadyTimeoutSec = 180
)

# SurfCore 0.8.11 QQ 私聊开机自启动
# 流程：SnowLuma 可用 -> OneBot 报告已登录且是机器人 QQ -> 启动/确认 DSH Desktop
# -> 新版 SurfCore 的本地兼容钩子自动启动内核与已安装的 QQ 私聊模块 -> 核对模块状态。
# 脚本不包含也不输出任何访问令牌；HTTP 令牌在运行时从 qq-private.config.json 读取。

$ErrorActionPreference = 'Stop'
$script:LogFile = Join-Path $PSScriptRoot 'autostart.log'
$script:ResultFile = Join-Path $PSScriptRoot 'last-result.json'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$mutex = $null
$hasMutex = $false

function Write-AutoLog([string]$Message) {
    try {
        $line = '[{0}] {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
        Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
    } catch { }
}

function Test-TcpPort([int]$Port, [int]$TimeoutMs = 500) {
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch { return $false }
    finally { if ($client) { $client.Close() } }
}

function Write-Result([hashtable]$Result) {
    try {
        $json = $Result | ConvertTo-Json -Depth 5
        [System.IO.File]::WriteAllText($script:ResultFile, $json + "`r`n", $utf8)
    } catch { }
}

try {
    try {
        $mutex = New-Object System.Threading.Mutex($false, 'Local\SurfCore-0.8.11-QQ-Autostart')
        $hasMutex = $mutex.WaitOne(0, $false)
    } catch { $hasMutex = $true }
    if (-not $hasMutex) { exit 0 }

    try {
        if ((Test-Path -LiteralPath $script:LogFile) -and ((Get-Item -LiteralPath $script:LogFile).Length -gt 2MB)) {
            Move-Item -LiteralPath $script:LogFile -Destination ($script:LogFile + '.old') -Force
        }
    } catch { }
    Write-AutoLog '================ SurfCore QQ autostart begin ================'
    if (-not $SkipDelay) { Start-Sleep -Seconds 20 }

    $UserData = Join-Path $env:LOCALAPPDATA 'SurfCore\user-data'
    $QqConfigPath = Join-Path $UserData 'qq-private.config.json'
    $AutostartMarker = Join-Path $UserData 'state\persona-core\autostart.json'
    $StatusFile = Join-Path $UserData 'qq-private-status.json'
    $DeployConfigPath = Join-Path $PSScriptRoot 'shutiao-deploy.json'
    if (-not (Test-Path -LiteralPath $DeployConfigPath)) { throw 'Missing shutiao-deploy.json (copy config\deploy.example.json and edit paths)' }
    $DeployConfig = Get-Content -LiteralPath $DeployConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $SnowDir = ([string]$DeployConfig.snowLumaDir).TrimEnd('\')
    if (-not $SnowDir) { throw 'shutiao-deploy.json missing snowLumaDir' }
    $SnowNode = Join-Path $SnowDir 'node.exe'
    $SnowEntry = Join-Path $SnowDir 'index.mjs'
    $DshExe = [string]$DeployConfig.dshExe
    if (-not $DshExe) { throw 'shutiao-deploy.json missing dshExe' }
    $VoiceConfigPath = Join-Path $UserData 'voice-tts.config.json'

    foreach ($required in @($QqConfigPath, $AutostartMarker, $SnowNode, $SnowEntry, $DshExe)) {
        if (-not (Test-Path -LiteralPath $required)) { throw "Required path missing: $required" }
    }
    $cfg = Get-Content -LiteralPath $QqConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $ExpectedBotQQ = [string]$cfg.botQQ
    if (-not $ExpectedBotQQ) { throw 'qq-private.config.json missing botQQ' }
    $HttpUrl = ([string]$cfg.httpUrl).TrimEnd('/')
    $HttpToken = [string]$cfg.accessToken
    if (-not $HttpUrl -or -not $HttpToken) { throw 'qq-private.config.json missing OneBot HTTP settings' }

    $loginResult = $null

    function Get-OneBotLogin {
        try {
            $headers = @{ Authorization = ('Bearer ' + $HttpToken) }
            $r = Invoke-RestMethod -Uri ($HttpUrl + '/get_login_info') -Method Post -Headers $headers -ContentType 'application/json' -Body '{}' -TimeoutSec 3 -ErrorAction Stop
            if ($r.retcode -eq 0 -and $r.data -and $r.data.user_id) { return [string]$r.data.user_id }
        } catch { }
        return $null
    }

    # 1. SnowLuma：如果已在运行则复用；否则用自带 node 隐藏启动，并只自动挂接机器人 QQ。
    if (Test-TcpPort 5099) {
        Write-AutoLog 'SnowLuma already listening on 5099'
    } else {
        $snowProcesses = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
            $escapedSnowEntry = [regex]::Escape($SnowEntry)
            $_.ExecutablePath -eq $SnowNode -or ($_.CommandLine -and $_.CommandLine -match $escapedSnowEntry)
        })
        if ($snowProcesses.Count -eq 0) {
            $env:SNOWLUMA_HOOK_AUTOLOAD_UIN = $ExpectedBotQQ
            $snowProc = Start-Process -FilePath $SnowNode -ArgumentList @($SnowEntry) -WorkingDirectory $SnowDir -WindowStyle Hidden -PassThru
            Write-AutoLog ("Started SnowLuma hidden node pid=" + $snowProc.Id)
        } else {
            Write-AutoLog ("SnowLuma process already exists pid=" + (($snowProcesses | ForEach-Object { $_.ProcessId }) -join ','))
        }
        $deadline = (Get-Date).AddSeconds(45)
        while (-not (Test-TcpPort 5099) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 750 }
        if (-not (Test-TcpPort 5099)) { throw 'SnowLuma WebUI port 5099 did not come up within 45s' }
    }

    # 2. 等待 OneBot HTTP 可用且 get_login_info 返回预期机器人 QQ。
    $deadline = (Get-Date).AddSeconds($LoginTimeoutSec)
    $lastUin = $null
    while ((Get-Date) -lt $deadline) {
        $uin = Get-OneBotLogin
        if ($uin) {
            if ($uin -ne $lastUin) { Write-AutoLog ("OneBot reports logged-in QQ=" + $uin) }
            $lastUin = $uin
            if ($uin -eq $ExpectedBotQQ) { $loginResult = $uin; break }
            Write-AutoLog ("Waiting for bot QQ=" + $ExpectedBotQQ + "; currently " + $uin)
        }
        Start-Sleep -Milliseconds 2000
    }
    if (-not $loginResult) {
        $code = if ($lastUin) { 'WRONG_QQ' } else { 'LOGIN_TIMEOUT' }
        Write-AutoLog ("GATE: " + $code + "; expected bot QQ=" + $ExpectedBotQQ + "; last=" + [string]$lastUin)
        Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = $code; expectedBotQQ = $ExpectedBotQQ; lastQQ = $lastUin }
        exit 3
    }
    Write-AutoLog 'GATE: bot account confirmed'

    # 3. DSH Desktop：若已在运行就复用；它加载新版 SurfCore 后由 opt-in 钩子自动启动内核和在轨模块。
    $dshProcesses = @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and $_.CommandLine -notmatch '--type='
    })
    if ($dshProcesses.Count -eq 0) {
        $dshProc = Start-Process -FilePath $DshExe -WorkingDirectory (Split-Path -Parent $DshExe) -PassThru
        Write-AutoLog ("Started DSH Desktop pid=" + $dshProc.Id)
    } else {
        Write-AutoLog ("DSH Desktop already running pid=" + (($dshProcesses | ForEach-Object { $_.ProcessId }) -join ','))
    }

    # 3b. 预热本机 GPT-SoVITS v2ProPlus 语音服务：只监听回环地址，不参与平时文字回复。
    # 这里是加速首次语音请求；模块自身也会在 TTS 服务意外退出后按需自动启动。失败不阻断 QQ/桌宠。
    try {
        if (Test-Path -LiteralPath $VoiceConfigPath) {
            $voiceCfg = Get-Content -LiteralPath $VoiceConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $voicePort = 9880
            [void][int]::TryParse([string]$voiceCfg.port, [ref]$voicePort)
            if ($voiceCfg.enabled -eq $true -and $voiceCfg.mode -eq 'explicit-only' -and $voiceCfg.autoStart -ne $false -and $voicePort -gt 1024 -and $voicePort -le 65535) {
                if (Test-TcpPort $voicePort) {
                    Write-AutoLog ("GPT-SoVITS voice API already listening on " + $voicePort)
                } else {
                    $voiceRoot = [string]$voiceCfg.rootDir
                    $voicePython = Join-Path $voiceRoot ([string]$voiceCfg.pythonRelative)
                    $voiceApi = Join-Path $voiceRoot ([string]$voiceCfg.apiScript)
                    if ((Test-Path -LiteralPath $voicePython) -and (Test-Path -LiteralPath $voiceApi)) {
                        $voiceData = Join-Path $UserData 'voice-tts'
                        if (-not (Test-Path -LiteralPath $voiceData)) { New-Item -ItemType Directory -Path $voiceData -Force | Out-Null }
                        $voiceOut = Join-Path $voiceData 'gptsovits-api.autostart.out.log'
                        $voiceErr = Join-Path $voiceData 'gptsovits-api.autostart.err.log'
                        $voiceProc = Start-Process -FilePath $voicePython -ArgumentList @('-I', $voiceApi, '-a', '127.0.0.1', '-p', [string]$voicePort) -WorkingDirectory $voiceRoot -WindowStyle Hidden -RedirectStandardOutput $voiceOut -RedirectStandardError $voiceErr -PassThru
                        [System.IO.File]::WriteAllText((Join-Path $voiceData 'gptsovits-api.pid'), [string]$voiceProc.Id, $utf8)
                        Write-AutoLog ("Prewarming GPT-SoVITS v2ProPlus voice API pid=" + $voiceProc.Id + " port=" + $voicePort)
                    } else {
                        Write-AutoLog 'WARN: GPT-SoVITS voice runtime files are missing; text replies continue'
                    }
                }
            }
        }
    } catch {
        Write-AutoLog ('WARN: GPT-SoVITS voice prewarm failed: ' + $_.Exception.Message + '; text replies continue')
    }

    # 4. 核对新版 SurfCore 是否已自动拉起内核和 QQ 私聊模块，并连上预期账号。
    $startedAtUtc = (Get-Date).ToUniversalTime()
    $deadline = (Get-Date).AddSeconds($ReadyTimeoutSec)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $item = Get-Item -LiteralPath $StatusFile -ErrorAction Stop
            # 只接受本次启动之后写出的状态，避免把上次运行的旧状态当作成功。
            if ($item.LastWriteTimeUtc -ge $startedAtUtc.AddSeconds(-2)) {
                $st = Get-Content -LiteralPath $StatusFile -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($st.state -eq 'running' -and $st.connected -eq $true -and $st.loggedIn -eq $true -and [string]$st.account.userId -eq $ExpectedBotQQ) {
                    $ready = $true
                    break
                }
            }
        } catch { }
        Start-Sleep -Milliseconds 1500
    }
    if ($ready) {
        # 5. 恢复旧版桌宠：SurfCore 内核和 QQ 私聊已就绪后，确保 SurfPet（SurfPet）也已运行并连上新版桥接。
        $PetRoot = Join-Path $env:LOCALAPPDATA 'SurfCore\pet'
        $PetApp = Join-Path $PetRoot 'app'
        $PetExe = Join-Path $PetRoot 'runtime\electron-v45.0.0\electron.exe'
        $PetHostFile = Join-Path $PetRoot 'host.json'
        $PetPidFile = Join-Path $PetRoot 'run.pid'
        $PetBridgeStatus = Join-Path $PetRoot 'bridge\status.json'
        if (-not (Test-Path -LiteralPath $PetApp) -or -not (Test-Path -LiteralPath $PetExe) -or -not (Test-Path -LiteralPath $PetHostFile)) {
            Write-AutoLog 'GATE: SurfPet files or host.json are missing'
            Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = 'PET_FILES_MISSING'; expectedBotQQ = $ExpectedBotQQ; module = 'local-user/qq-private@0.2.0' }
            exit 5
        }
        $petAlive = $false
        $petPid = 0
        if (Test-Path -LiteralPath $PetPidFile) {
            $rawPid = ''
            try { $rawPid = (Get-Content -LiteralPath $PetPidFile -Raw -ErrorAction Stop).Trim() } catch { }
            $parsedPid = 0
            if ([int]::TryParse($rawPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                $candidate = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                if ($candidate) {
                    try { $petAlive = ($candidate.Path -ieq $PetExe); if ($petAlive) { $petPid = $parsedPid } } catch { }
                }
            }
        }
        if ($petAlive) {
            Write-AutoLog ("SurfPet already running pid=" + $petPid)
        } else {
            Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
            $env:SURFCORE_PET_HOST = $PetHostFile
            $env:FEIYU_PET_PIDFILE = $PetPidFile
            $petProfile = Join-Path $PetApp 'data\profile'
            $petOut = Join-Path $PetRoot 'pet-stdout.log'
            $petErr = Join-Path $PetRoot 'pet-stderr.log'
            $petProc = Start-Process -FilePath $PetExe -ArgumentList @('.', '--no-sandbox', ('--user-data-dir=' + $petProfile)) -WorkingDirectory $PetApp -RedirectStandardOutput $petOut -RedirectStandardError $petErr -PassThru
            Write-AutoLog ("Started SurfPet Electron pid=" + $petProc.Id)
            $petDeadline = (Get-Date).AddSeconds(20)
            while ((Get-Date) -lt $petDeadline) {
                Start-Sleep -Milliseconds 500
                if (Test-Path -LiteralPath $PetPidFile) {
                    $rawPid = ''
                    try { $rawPid = (Get-Content -LiteralPath $PetPidFile -Raw -ErrorAction Stop).Trim() } catch { }
                    $parsedPid = 0
                    if ([int]::TryParse($rawPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
                        $candidate = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
                        if ($candidate) {
                            try { if ($candidate.Path -ieq $PetExe) { $petAlive = $true; $petPid = $parsedPid; break } } catch { }
                        }
                    }
                }
            }
        }
        if (-not $petAlive) {
            Write-AutoLog 'GATE: SurfPet process did not become alive within 20s'
            Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = 'PET_NOT_READY'; expectedBotQQ = $ExpectedBotQQ; module = 'local-user/qq-private@0.2.0' }
            exit 5
        }
        $petWaitStartedUtc = (Get-Date).ToUniversalTime()
        $petDeadline = (Get-Date).AddSeconds(32)
        $petOnline = $false
        while ((Get-Date) -lt $petDeadline) {
            try {
                $petStatusFile = Get-Item -LiteralPath $PetBridgeStatus -ErrorAction Stop
                if ($petStatusFile.LastWriteTimeUtc -ge $petWaitStartedUtc.AddSeconds(-3)) {
                    $petStatus = Get-Content -LiteralPath $PetBridgeStatus -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($petStatus.presence -and $petStatus.presence.online -eq $true -and [int]$petStatus.port -gt 0) { $petOnline = $true; break }
                }
            } catch { }
            Start-Sleep -Milliseconds 1000
        }
        if (-not $petOnline) {
            Write-AutoLog ("GATE: SurfPet pid=" + $petPid + " is running but did not connect to the new pet bridge within 32s")
            Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = 'PET_DISCONNECTED'; expectedBotQQ = $ExpectedBotQQ; petPid = $petPid; module = 'local-user/qq-private@0.2.0' }
            exit 5
        }
        Write-AutoLog ("SUCCESS: SurfCore kernel/orbit, QQ private module and SurfPet are ready (petPid=" + $petPid + ")")
        Write-Result @{
            ok = $true; at = (Get-Date).ToString('o'); code = 'READY'; botQQ = $ExpectedBotQQ;
            connected = $true; loggedIn = $true; module = 'local-user/qq-private@0.2.0';
            petPid = $petPid; petConnected = $true; pet = 'SurfPet/feiyu-pet 0.2.3'
        }
        exit 0
    }
    Write-AutoLog ('GATE: DSH was launched or already running, but QQ module was not confirmed ready within ' + $ReadyTimeoutSec + 's')
    Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = 'MODULE_NOT_READY'; expectedBotQQ = $ExpectedBotQQ }
    exit 4
}
catch {
    $message = $_.Exception.Message
    Write-AutoLog ('ERROR: ' + $message)
    Write-Result @{ ok = $false; at = (Get-Date).ToString('o'); code = 'EXCEPTION'; error = $message }
    exit 1
}
finally {
    Write-AutoLog '================ SurfCore QQ autostart end ================'
    if ($hasMutex -and $mutex) { try { $mutex.ReleaseMutex() } catch { } }
    if ($mutex) { try { $mutex.Dispose() } catch { } }
}
