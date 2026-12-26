# 安装与配置

本项目是接入代码，不是一键整合包。仓库不包含 SurfCore 本体、Electron、SurfPet、GPT-SoVITS 权重、SnowLuma 或任何模型素材。请先合法取得并安装相应软件，本仓库只提供适配和配置模板。

## 先决条件

- Windows 10/11（可选自启动/托盘/桥接按 Windows 设计；核心部分为 Node ESM）。
- Node.js ≥22.13（上游 SurfCore 运行要求；需要全局 `WebSocket`、`fetch`、`AbortSignal.timeout`）。
- 一个可启动的 **SurfCore 0.8.11-pre-release.1** 安装（含 DeepSeek Harness 宿主）。
- QQ私聊：安装并登录 SnowLuma/QQ；OneBot HTTP/WS 仅绑定本机，准备好独立 HTTP/WS token。
- 可选语音：独立安装的 GPT-SoVITS（本项目在 v2ProPlus 布局上验证；不同版本请核对 API）及你有权使用的权重/参考音。
- 可选桌宠壳：由你自行提供并配置，仓库不提供模型或壳文件。

## 1. 应用 SurfCore 宿主钩子

先备份安装。假定变量 `$SurfCoreRoot` 指向 SurfCore 安装根目录；补丁针对干净 `0.8.11-pre-release.1`：

```powershell
git -C $SurfCoreRoot apply --check path\to\patches\surfcore-0.8.11-host-hooks.patch
git -C $SurfCoreRoot apply path\to\patches\surfcore-0.8.11-host-hooks.patch
Copy-Item path\to\host-tools\*.mjs (Join-Path $SurfCoreRoot 'tools') -Force
```

补丁只包含 `index.js` 与 `tools/extension-assembly.mjs` 的宿主接线；`host-tools` 单独复制。若版本不同或已被其他补丁修改，Git 会拒绝或警告，请按 diff 理解后手工合并，不要强制覆盖。

## 2. 创建本机配置

默认数据目录是 `%LOCALAPPDATA%\SurfCore\user-data`；不写真实值到仓库，所有真实配置应留在本机且被 `.gitignore` 排除。

### QQ 私聊：`qq-private.config.json`

从 [config/qq-private.config.example.json](../config/qq-private.config.example.json) 复制并填写：

- `wsUrl` / `httpUrl`：SnowLuma OneBot WS/HTTP 地址，默认示例 `ws://127.0.0.1:3001` 与 `http://127.0.0.1:3000`。
- `accessToken`：HTTP 令牌；`wsAccessToken`：WS 令牌。两者在 SnowLuma 是不同服务，不要混用或提交。
- `ownerQQ`：唯一允许触发回复的主人 QQ；`botQQ`：机器人 QQ，用于校验 `get_login_info`，防错号。
- `maxHistoryMessages`、`maxReplyChars` 仅影响传输拆分/状态兼容，模型经历由共享核心维护。
- 不要截图真实令牌，不要粘贴到 issue；泄露后立即在本地服务轮换。

### 可选语音：`voice-tts.config.json`

从 [config/voice-tts.config.example.json](../config/voice-tts.config.example.json) 复制并填写自己的 `rootDir`、`referenceAudio`、`referenceText`、语言、端口和 `voiceLabel`。`rootDir` 下需要有 `runtime\python.exe` 与 `api_v2.py`（或调整 `pythonRelative`/`apiScript`）。参考音与权重不入库，确保你拥有合法使用/再分发权限；`voiceLabel` 仅作通用标签，不要写真实角色名或个人信息。

## 3. 导入 QQ 扩展

`extensions/qq-private` 是可直接从 SurfCore 扩展页导入的源码目录；ZIP 必须让 `pack.json` 位于 ZIP 根目录：

```powershell
./scripts/pack-extension.ps1 -Output "$env:TEMP\qq-private-local.zip"
```

脚本生成临时 ZIP，不入库。在 SurfCore 扩展 UI 导入后，按界面提示启用模块；若修改源码，重新打包导入并重启/重载。

## 4. 可选 Windows 自启动/托盘

1. 把 `deploy/windows` 下脚本复制到 `%LOCALAPPDATA%\SurfCore\autostart`（不要放在 SurfCore 本体目录）。
2. 把 `config\deploy.example.json` 复制到脚本目录改名为 `shutiao-deploy.json`，填写 `snowLumaDir`、`dshExe`。这就是部署配置，**已被 .gitignore 排除，勿提交**。
3. 托盘脚本需要 `tray\surfcore-tray.ico`。仓库不带任何个人插画/角色素材；请自行准备合法使用的图标或按脚本调整路径。
4. 把 `SurfCore-Autostart.vbs` 的快捷方式放入当前用户 Startup 文件夹（或手工启动托盘）。托盘退出不会停止 QQ/语音服务。
5. 自启动脚本会让 SnowLuma/DSH/SurfPet 处于登录会话可用，并预热 GPT-SoVITS；路径错误会在日志中写明原因，失败不会删除或改你的模型。

部署脚本是**参考实现**：会依据本机环境调用 DSH/SnowLuma/可选宠物壳。若没有这些依赖，只运行 SurfCore 和 QQ 扩展即可纯文字聊天。

## 5. 可选：TTS 语音

1. 单独安装 GPT-SoVITS；按上游文档准备运行时和 API 服务，权重放原项目目录。
2. 在本地 `voice-tts.config.json` 指向自己的参考音和文本，并选择合法可用的权重。第一请求可能较慢（冷启动），常驻后更快。
3. 在 SurfCore/桌宠宿主配置中对外调用本机 9880（默认仅 loopback）。
4. 发消息“普通聊天测试”应只回文字；“请发一条语音，内容就说：测试成功”应收到真实 `[record]` 或壳内可播放 WAV；查看 `voice-memory.jsonl` 是否多一条 `modality:"voice"` 记录。
5. 若 TTS 不可用：不要提交任何令牌或参考音，回复应自动回退为文字；修复本机服务后再次明确请求即可。

## 6. 可选桌宠外壳

本仓库只提供 `host-tools/local-pet-bridge.mjs` 的接口。要显示角色，需要你自己安装壳和模型：

- 壳通过 SurfCore 宿主写出的 `host.json` 找到随机 loopback 端口和 `x-pet-token`；
- `/chat` 发来用户文字和 `modality`，共享核心回复；若为语音，回复包含 `audio.url/durationMs`；
- `/history` 返回共享经历，来源和语音形式保留；
- 模型、皮肤、角色美术、截图、参考音与人格不在仓库；不要将其作为示例上传。

## 验证与故障排查

```powershell
node --version
npm test
```

- 检查真实日志前先确认不包含个人资料；不要在公开 issue 上传完整日志、配置、聊天记录或截图。
- QQ 在线但无回复：检查模块是否 enabled、WS token 是否独立正确、`botQQ` 是否匹配当前登录。
- 文字正常但语音总是回文字：检查 `wantsVoiceReply` 是否为该句返回 true、TTS `/docs` 或健康端点、`voice-memory.jsonl` 是否有待发送/失败状态；不要把真实令牌贴出来。
- 语音延迟：首次包括 TTS 冷启动与编码上传；热态时间取决于显存、文本长度、参考音、模型版本。
