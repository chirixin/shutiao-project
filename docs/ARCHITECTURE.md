# 架构

## 以 SurfCore 为核心

本项目是 **SurfCore 0.8.11-pre-release.1** 的集成层，不提供另一个大脑、另一个人格系统或独立客户端。SurfCore 负责：内核启动、大脑模型调用通道、扩展加载、人格卡读取位置及用户数据目录。本项目在其宿主内增加一个共享对话核心，并让不同入口都通过它读写同一份经历。

```text
Windows（可选）
  Startup VBS → tray PowerShell → autostart.ps1
                                 ├─ ensure SnowLuma / QQ login
                                 ├─ ensure DSH Desktop
                                 ├─ optional warm GPT-SoVITS
                                 └─ ensure optional pet shell

SurfCore 0.8.11 host
  ├─ tools/local-companion.mjs  唯一对话核心
  │    ├─ persona card → unified prompt
  │    ├─ conversation.json     唯一近期共同经历（最多保存400条，提示最近60条）
  │    ├─ voice-memory.jsonl    带 modality:"voice" 的长期文本账本
  │    ├─ serial model queue
  │    ├─ local-operator         可选限时工具
  │    └─ local-voice → GPT-SoVITS HTTP 127.0.0.1:9880
  ├─ tools/local-pet-bridge.mjs  可选桌宠壳的本地接口
  └─ extensions/qq-private       可导入的 QQ 外接模块（传输壳）
       └─ SnowLuma HTTP/WS → QQ private chat

外部可选依赖：DeepSeek Harness/SurfCore 上游、SnowLuma、QQ、GPT-SoVITS、用户自行准备的桌宠 Electron 壳/模型。
```

## 为什么不是两份记忆同步

两个入口每次请求都交给同一个 `local-companion.mjs` 实例/同一份持久化文件；核心直接生成回复并把这一轮写入一个共同账本。不存在“QQ库”和“桌宠库”之间的复制任务。

- QQ 外壳：`extensions/qq-private/module/index.mjs` 只做 SnowLuma 收发，调用宿主 HTTP `/companion/chat`。没有自己的模型提示词、历史账本或本地 TTS 实现。
- 桌宠外壳：`host-tools/local-pet-bridge.mjs` 的 `/chat` 直接调用同一核心，然后转换为壳需要的消息形状；`/history` 从同一核心读取。
- 展示层缓存只是 UI 临时缓存，权威状态是共享核心的文件。

## 宿主钩子

`patches/surfcore-0.8.11-host-hooks.patch` 对上游做最小接线：

- `index.js`：在 SurfCore 宿主中创建并启动 `local-pet-bridge`，把 `getBrainControl` 作为大脑通道传入；在退出时关闭桥接和语音子服务。
- `tools/extension-assembly.mjs`：构造扩展实例时传入 `complete`，让 SurfCore 外接模块可以使用宿主的大脑通道。
- 新工具文件复制到上游 `tools/`；它们是纯 ESM，不引入 npm 依赖。

上游升级可能覆盖这些文件；升级后需重新核对。项目不打包上游本体。

## 共享核心数据格式

### `conversation.json`

```json
{
  "schema": "surfcore.companion.conversation/1",
  "updatedAt": 0,
  "messages": [
    {
      "id": "u-...",
      "role": "user",
      "text": "...",
      "surface": "qq",
      "modality": "text",
      "at": 0
    },
    {
      "id": "a-...",
      "role": "assistant",
      "text": "...",
      "surface": "qq",
      "modality": "voice",
      "at": 1,
      "audio": { "id": "voice-...wav", "durationMs": 1200, "sampleRate": 32000, "bytes": 0 },
      "delivery": { "kind": "voice", "status": "sent", "durationMs": 1200 }
    }
  ]
}
```

- 最多保存最新400条；生成提示时取最近60条。
- 每条带来源 `surface: "qq" | "pet"`、形式 `modality: "text" | "voice"`、投递状态。
- `delivery.status: "pending"` 的语音不进入提示，也不写入长期语音记忆。
- 提供旧文件兼容读取；没有旧版本数据也可以从空数组开始。

### `voice-memory.jsonl`

成功语音每条一行：

```json
{
  "schema": "surfcore.companion.voice-memory/1",
  "id": "a-...",
  "at": 0,
  "surface": "qq",
  "role": "assistant",
  "modality": "voice",
  "text": "<实际朗读文本>",
  "speech": { "provider": "gpt-sovits", "preset": "configured-voice", "durationMs": 1200 },
  "delivery": "sent"
}
```

- QQ 语音只有在 SnowLuma 确认真实发送后才由 `/companion/voice-result` 确认入账。
- 桌宠语音合成成功交给壳后记为 `delivered_to_shell` 并入账。
- 合成失败或 QQ 发送失败：改成 `modality:"text"` 并加 `delivery.kind:"text-fallback"`，不进入语音账本。
- 读取长期语音：最近16条 + 按当前问题关键词匹配的较早记录，单次最多30条；全部记录长期保存在 JSONL。
- 模型仅知道文本、形式、来源、时长和配置的声音标签；不持有音频本身，不评价音色。

## 提示词与来源元数据

模型请求只传原始角色消息：`user` 正文就是用户原文，`assistant` 正文就是此前真实输出。**来源/形式不内联到消息正文**，而是作为 system 的独立元数据表说明，例如“第2条：你用QQ语音回复，约3秒”，并明确要求不得输出方括号标签、来源名、“你用文字回复”等元描述、不得冒充用户续写。

这一约束是为修复模型模仿内部前缀的问题而设；回归测试位于 `tests/companion.test.mjs`。声音长期记忆只写在 system 段落中，不混入 assistant 输出。

## 语音请求判定

`host-tools/local-voice.mjs` 的 `wantsVoiceReply(text)` 是确定性的保守识别器：

- 普通文字请求永不经过 TTS。
- 明确命令：`发语音`、`用语音`、`发一条语音`、`用语音介绍一下自己`、`使用音频告诉她`、`用语音给发给我` 等。
- 否定/询问功能（“不要发语音”“语音功能是什么”“你可以发语音吗”）不触发。
- 支持先背景后逗号命令、自然问句“能不能”、口语填充以及“音频/声音”的同义表达。
- 来自可选桌宠壳的 `modality:"voice"` 也视为明确选择语音。

判定器只影响语音合成请求，不替模型决定是否回复或回复内容。

## 语音引擎与投递

- 服务地址和启动路径来自用户 `voice-tts.config.json`；仓库没有具体字符名、声音、参考音或权重。
- `/tts` 合成后验证 RIFF/WAVE、非空且时长≥200ms、大小≤20MB，再返回音频。自动启动默认只绑定 `127.0.0.1`。
- QQ：适配器调用 SnowLuma `send_private_msg` 的 `record` 段；成功 `get_msg` 类型为 `record`，然后确认入长期记忆。
- 可选桌宠：桥接返回 `audio: {id,durationMs,sampleRate,url}`，由壳自己的 `<audio>`/播放器播放。若壳不能播放，核心不回滚已合成的记忆；是否自动播放由壳决定。

## 操作模式（可选）

`local-operator.mjs` 为 QQ/桌宠共用一份限时租约。默认关闭；口令由确定性解析器处理，推理模型不能解锁。工具包括受当前 Windows 用户权限约束的 PowerShell 和仅发给配置主人 QQ 的 `qq_send_file`。它**不是操作系统沙箱**，仓库不携带令牌；详见 [SECURITY.md](SECURITY.md)。
