# Windows 可选部署脚本

这些脚本来自一个实际运行过的 Windows 集成方案，但在公开仓库里改成**通用参考脚本**。它们不是自动安装器，且只对 Windows PowerShell 5.1 / WinForms 有效。

## 文件

- `surfcore-autostart.ps1`：检测/启动 SnowLuma、等待机器人登录、启动/确认 DSH、预热 GPT-SoVITS，并确认 SurfCore QQ 模块与可选桌宠在线。
- `surfcore-tray.ps1`：系统托盘（WinForms NotifyIcon），显示 QQ / 可选桌宠 / GPT-SoVITS 状态，提供启动/重启/暂时停止语音、日志入口。
- `SurfCore-Autostart.vbs`：隐藏启动 `%LOCALAPPDATA%\SurfCore\autostart\surfcore-tray.ps1` 的 Startup 入口。

脚本目标路径和上游组件版本采用当前集成约定。部署前请自行阅读源码，确认与你的安装路径/版本一致。

## 必要配置

脚本读取与自身同目录的 `shutiao-deploy.json`，内容参考 `config/deploy.example.json`：

```json
{
  "snowLumaDir": "C:\\path\\to\\SnowLuma",
  "dshExe": "C:\\path\\to\\DeepSeek Harness\\DeepSeek Harness.exe"
}
```

这是本机部署设置，已在 `.gitignore` 排除，不要提交。真实 QQ/SnowLuma 令牌仍由脚本在运行时从 `%LOCALAPPDATA%\SurfCore\user-data\qq-private.config.json` 读取，不写入脚本或日志。

## 图标

托盘脚本要求 `tray\surfcore-tray.ico`。仓库**不包含**任何个人插画、角色皮肤或图标。请使用你有权使用的图标自行放入该目录（或按需修改脚本路径）。不要把受版权保护的素材上传为仓库内容。

## 安装

1. 复制本目录脚本到 `%LOCALAPPDATA%\SurfCore\autostart`。
2. 在脚本同目录创建上面的 `shutiao-deploy.json`，填你的真实路径。
3. 准备 `tray\surfcore-tray.ico`。
4. 将 `SurfCore-Autostart.vbs`（或快捷方式）放到当前用户 Startup 文件夹；登录后隐藏运行托盘，不会显示 Console。
5. 查看同目录 `tray.log`、`autostart.log`、`last-result.json` 与 `%LOCALAPPDATA%\SurfCore\user-data\voice-tts` 日志排障。分享日志前务必脱敏。

## 说明

- 自动启动/托盘是可选的；不需要它们时仍可以手动启动 DSH/SurfCore 与 QQ 扩展。
- 脚本不下载软件、不创建令牌、不改系统安全设置；只调用/检查你已在本机安装的组件。
- 真实运行验证和环境差异由部署者负责；仓库测试只运行纯 Node 逻辑测试，不启动 Windows 托盘或外部应用。
