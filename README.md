# 代号—薯条项目 / shutiao-project

一个**以 SurfCore 为核心的 QQ 与桌宠共享对话扩展**：SurfCore 管人格、大脑、记忆与工具；QQ 私聊和可选的桌面宠物只是同一对话核心的两个外壳。项目提供共享经历、带 `voice` 标记的长期语音文字记忆、显式语音回复和 Windows 可选部署脚本。

> **公开源码仓库，不含任何个人配置、账号、令牌、聊天内容、声音权重或宠物模型素材。**
>
> **宠物模型来源特别说明：** 桌宠相关生态中可能涉及来源于 **BanG Dream!** 的角色/Live2D 模型、服装、美术与声音，相关权利归其各自权利人。本仓库**不包含、不展示**任何此类模型、皮肤、截图、参考音频、声线权重或人格内容；也不提供成品桌宠或演示。请使用者自行从合法渠道取得并设置自己的模型与素材，遵守相应授权。详见 [宠物模型与素材声明](NOTICE_PET_MODELS.md)。

## 以 SurfCore 为核心的边界

```text
QQ 私聊（SnowLuma / OneBot v11）──┐
                                  ├─→ 共享对话核心（SurfCore 宿主工具）
可选桌宠外壳（Electron / Live2D）─┘        ├─ 唯一共同经历
                                           ├─ 统一人格提示与串行队列
                                           ├─ 限时操作模式（共用租约）
                                           └─ 明确语音请求 → 可选 GPT-SoVITS（外部）
```

- **SurfCore** 承担内核、大脑模型通道、持久化目录、UI 与扩展加载；本仓库只提供适配它的宿主钩子补丁与本地工具，不分发 SurfCore 本体。
- **QQ 私聊扩展** 是标准 SurfCore 外接模块（可导入 ZIP 的源码形式），只负责 OneBot 连接、发送文本/QQ语音以及投递回执。它不维护第二份人格或历史。
- **可选桌宠** 只是桌面显示壳。桥接把共享核心的回复交回 Electron；模型与素材由用户自备，不在仓库中。
- **GPT-SoVITS** 是独立的本地可选服务（默认 `127.0.0.1:9880`）。权重、参考音和运行时不在仓库中。未配置 TTS 时仍是完整的文字聊天系统。

SurfCore 使用非商业许可证；使用或再分发前请阅读 [third_party/surfcore/LICENSE](third_party/surfcore/LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 特性

- **一份核心、两个壳**：同一对话核心为 QQ 与可选桌宠提供唯一人格提示、共同经历和串行队列；不是两边各存一份记忆再同步。
- **语音只是可选出口**：普通聊天只回文字；主人明确请求（如“发条语音给我”“用语音介绍一下自己”“使用音频告诉她”）时才调用本地 TTS。失败回退文字，不假装成功。
- **带标记的语音长期记忆**：语音成功后，实际朗读文本以 `modality:"voice"`、来源、时长、声音标签写入 `voice-memory.jsonl`；即使滑出近期对话窗口，仍按相关性读取。不使用音频嵌入，不把失败/待发送语音入账。
- **语音意图识别不交给模型自由决定**：支持自然句、问句、分句背景、“音频/声音/语音”同义词、口语填充与否定排除，见 [tests/voice-intent.test.mjs](tests/voice-intent.test.mjs)。
- **安全默认值**：只接受主人 QQ 私聊；令牌从本机配置读取，不写日志；敏感路径不通过文件发送工具外传；操作模式默认关闭且重启 fail-closed。
- **Windows 可选部署**：自启动、托盘、语音预热、启停/重启与日志入口提供源码和通用配置示例；不随仓库提供个人图标。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `host-tools/local-companion.mjs` | 共享对话核心：共同经历、提示词、语音长期记忆、投递确认、操作模式入口 |
| `host-tools/local-voice.mjs` | 显式语音识别、GPT-SoVITS HTTP 合成、WAV 校验、API 自动启动 |
| `host-tools/local-pet-bridge.mjs` | 可选桌宠壳的本地桥接（HTTP/事件/音频 URL） |
| `host-tools/local-operator.mjs` | 限时、两端共用的 PowerShell/文件发送工具 |
| `host-tools/local-pet-emotion.mjs` | 可选桌宠情绪辅助 |
| `extensions/qq-private/` | SurfCore 外接模块源码（`pack.json`、能力清单、adapter、thin transport shell） |
| `patches/surfcore-0.8.11-host-hooks.patch` | 需要应用到干净 **SurfCore 0.8.11-pre-release.1** 的宿主接入差异 |
| `deploy/windows/` | 可选的 Windows 自启动/托盘脚本（需按自己的 `shutiao-deploy.json` 配置） |
| `config/*.example.json` | 无凭据的 QQ、GPT-SoVITS、部署配置示例 |
| `tests/` | 纯 Node 内置测试，不需要网络、令牌、TTS、QQ 或真实模型 |

## 快速开始

1. **先安装合法取得的 SurfCore `0.8.11-pre-release.1`** 及其运行依赖（DSH 宿主、Node ≥22.13），备份并确认原始程序可启动。上游本体不在本仓库中。
2. 在 SurfCore 安装根目录检查并应用补丁：
   ```powershell
   git apply --check path\to\patches\surfcore-0.8.11-host-hooks.patch
   git apply path\to\patches\surfcore-0.8.11-host-hooks.patch
   Copy-Item path\to\host-tools\*.mjs <SurfCoreInstall>\tools\ -Force
   ```
   补丁针对精确版本；若上游文件不同，请按 diff 手工合并，不要强行套用。
3. 按示例创建本机配置（真实文件都被 `.gitignore` 排除）：
   - `%LOCALAPPDATA%\SurfCore\user-data\qq-private.config.json`
   - 可选语音：`%LOCALAPPDATA%\SurfCore\user-data\voice-tts.config.json`
   - 可选部署：把 `config\deploy.example.json` 放到自启动脚本同目录并改名 `shutiao-deploy.json`。
   - 不要从仓库示例以外复制他人的令牌、QQ 号或路径。
4. 导入扩展：把 `extensions/qq-private/` **目录内的文件放到 ZIP 根目录**，在 SurfCore 扩展页导入。`scripts/pack-extension.ps1` 可生成供本机导入的临时 ZIP；生成的 ZIP 已被 `.gitignore` 排除。
5. 可选：安装并配置你自己的 GPT-SoVITS 本地服务及 TTS 配置；确认 `http://127.0.0.1:9880/docs` 或等价健康端点可达。再按 `deploy/windows/README.md` 复制脚本、准备你自己的 `.ico` 图标并设置 `shutiao-deploy.json`。
6. 若使用可选桌宠：安装你自行取得/配置的桌面壳，并让它连接 SurfCore 宿主写出的 `host.json` 本机令牌接口。具体角色模型不上传、不内置、不提供预览。

完整步骤、接口契约和限制见 [docs/INSTALLATION.md](docs/INSTALLATION.md)、[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 配置与隐私

- 仓库**只有** `.example.json`；真实 `*.config.json`、`shutiao-deploy.json`、`host.json`、`host-token`、`.env`、日志、历史和记忆都列入 `.gitignore`。
- 默认数据目录来自 `%LOCALAPPDATA%\SurfCore\user-data`。`companion\conversation.json` 与 `voice-memory.jsonl` 是用户私有运行数据，不应提交。
- 本仓库不含任何真实 QQ 号、账号、用户名、机器盘符、LLM/OneBot 访问令牌、人格卡、语音样本或参考音。
- 可选操作模式是真实 Windows 用户权限的 PowerShell，不是内核级沙箱；它默认关闭、需要显式限时口令且重启 fail-closed。详见 [docs/SECURITY.md](docs/SECURITY.md)。

## 开发与测试

```powershell
node --version   # >=22.13.0
npm test         # 或 node --test tests/
```

测试覆盖语音请求识别、共享对话/语音长期记忆、语音回执/回退、提示词元数据不泄漏、QQ 扩展清单及公开仓库卫生检查。测试全部在临时目录运行，不读写真实 SurfCore 配置、QQ/SnowLuma、模型或用户记忆。

## 版本与许可

- 项目源码版本：`0.2.0`（集成层；不是 SurfCore 上游版本）
- 适用 SurfCore：`0.8.11-pre-release.1`
- QQ 扩展：`local-user/qq-private@0.2.0`
- 本项目原创代码与文档：MIT，见 [LICENSE](LICENSE)
- SurfCore 补丁及上下文：上游非商业许可证，见 [third_party/surfcore/LICENSE](third_party/surfcore/LICENSE)
- 其他依赖与不包含的素材：见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[NOTICE_PET_MODELS.md](NOTICE_PET_MODELS.md)

本项目不是 SurfCore、GPT-SoVITS、SnowLuma、QQ 或任何宠物模型/角色的官方项目，也不代表获得上述第三方名称或素材的授权。
