# 共享记忆与语音

## 共同经历

`host-tools/local-companion.mjs` 是唯一读写者。QQ 壳与可选桌宠壳均发送 `{source,text,inputModality}` 给同一核心，不各自维护提示词或历史。

- `conversation.json` 保存最新400条；每次提示取最近60条。
- 每条消息独立于正文保存 `surface`（`qq`/`pet`）、`modality`（`text`/`voice`）、投递状态与时间。
- 角色消息正文保持原始文本；**来源等元数据只写入 system 提示的解释区**，不内联到历史 assistant 消息，避免模型模仿内部标签。输出禁止包含来源方括号标记、冒充用户续写等。
- 跨入口是读取同一文件的效果，不是后台同步。若在 QQ 通话后再到桌宠提问，核心从相同近期窗口及语音账本生成。

## 长期语音文本记忆

`voice-memory.jsonl` 每行是一条成功的语音回复文本：

- `modality:"voice"` 明确标记语音形式；
- `text` 为实际 TTS 使用的清理后文字（NFKC 规范化、去 Markdown/表情等）；
- `surface` 标记 QQ 或 pet；
- `speech.provider` 为 `gpt-sovits`，`preset` 来自用户配置 `voiceLabel`，默认 `configured-voice`；
- `speech.durationMs` 与 `delivery`（`sent` 或 `delivered_to_shell`）。

QQ 语音在合成后先 `delivery.status:"pending"`，不进入 prompt/不入长期账本；SnowLuma 发送成功后由 `/companion/voice-result` 确认 `sent` 才写入。发送失败经同一端点把消息改成 `modality:"text", delivery.kind:"text-fallback"`。TTS 失败直接生成带提示的文字回退。

长期检索不依赖仅近期窗口：保留全部 JSONL 行；提示取最近16条 + 与当前问题关键词（中文相邻二元组）匹配的较早记录，总数最多30条。输出只给模型文字/来源/形式/时长，不给音频或声音质量结论。

## 语音请求判定与合成

- 平时文本：`wantsVoiceReply` 为假时不合成。
- 明确要求：`发语音`、`发条/一条语音`、`用语音`、`用语音介绍一下自己`、`发条语音，内容就说：…`、`使用音频告诉她`、`用语音给发给我` 等为真。
- 否定/能力提问不触发：`不要发语音`、`别用语音`、`语音功能是什么`、`你可以发语音吗`、`我刚才用语音叫你` 等。
- 分句、同义词归一与口语填充都在 `local-voice.mjs`；修改时先跑 `tests/voice-intent.test.mjs`。
- GPT-SoVITS 仅用于本机 HTTP TTS；`rootDir`/`referenceAudio`/参考文本完全由用户配置，不带任何角色素材或真实声线。音频缓存按服务规则仅保留短期 WAV。

## 语音与普通文字的记忆区别

| 情况 | 存在近期经历 | 写入长期语音记忆 |
|---|---|---|
| 普通文字回复 | 是，`modality:"text"` | 否 |
| 明确请求，TTS+QQ发送成功 | 是，`modality:"voice", delivery.status:"sent"` | 是，QQ |
| 明确请求，TTS成功并交给可选壳 | 是，`delivered_to_shell` | 是，pet |
| TTS失败、发送失败 | 仅文字回退记录 | 否 |
| 交付前 pending | 存在但不进 prompt，直到确认/降级 | 否 |

## 复位

本仓库不包含任何真实记忆；若你要重建干净起点，请先备份自己的本地数据，停止宿主后仅清理自己的 `%LOCALAPPDATA%\SurfCore\user-data\companion\conversation.json`、`voice-memory.jsonl`（以及你自己旧聊天记录），再启动。不要清理他人配置，也不要把这些文件提交。旧版本/个人化的 `kernel-state.json` 不属于本仓库格式，本项目公开版本不读取旧迁移记忆。
