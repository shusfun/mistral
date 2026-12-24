# mistral 0.2.0（含内置轻译浏览器扩展）

Go / Wails v3.1.0 桌面本地模型与网页翻译工作台，通过独立的 [mistral.rs](https://github.com/EricLBuehler/mistral.rs) 运行时提供推理，并随安装包内置分发 **轻译（Qingyi）** Chromium MV3 浏览器扩展。管理器、推理运行时与模型权重分别下载与更新，普通用户无需安装 Node.js、Python 或 Rust 环境。

[下载安装包](https://github.com/shusfun/mistral/releases/latest) · [中文使用指南](docs/usage.zh-CN.md) · [English guide](docs/usage.en.md) · [浏览器扩展与本地模型说明](docs/local-model.md) · [发行维护](docs/releases.md)

## 产品架构与亮点

- **单一产品，统一调度**：`mistral` 桌面端是必装核心，统一托管本地推理实例、云端回退配置（OpenAI 兼容 Chat 与 DeepL API，密钥经系统 DPAPI / 钥匙串加密）、SQLite 翻译缓存、离线词库包（`qingyi-pack-v1`）与人工修订历史。扩展内不再包含 SQLite WASM 或保存任何 API Key。
- **内置扩展自动热更新**：启动管理器后自动将内置轻译扩展同步到用户固定目录（Windows `%LOCALAPPDATA%\mistral\extension`，macOS `~/Library/Application Support/mistral/extension`）。首次在 Chrome / Edge / ego 开发者模式加载该目录并一键配对确认（免手动复制粘贴 Token），后续随管理器升级自动覆盖并触发扩展无感 `reload()`。
- **冷启动零干等与流式并发**：
  - 网页段落整批向管理器查询（优先级：**人工修订 → 启用词库 → 跨网站模型缓存**），已缓存页面重开一次回填、不唤醒模型；
  - 存在未命中时同一时刻异步唤醒本地模型；`本地优先` 下冷启动期间**视口内段落先行走云端**出译文，模型就绪后其余段落切回本地并发推理（按部署 `max-seqs` 调度）；
  - 切换到后台标签页降低优先级继续推进，不取消排队。
- **紧凑显存驻留**：默认空闲 **30 分钟**自动退出推理子进程彻底释放显存，并按显卡裕量推荐多序列并发（`Sequences`）与显存比例，避免 PagedAttention 空占整卡显存。

## 安装与首次配对

用户安装文件仅包含：
- Windows x64：`mistral-windows-x64-setup.exe`
- macOS Intel：`mistral-macos-x64.dmg`
- macOS Apple Silicon：`mistral-macos-arm64.dmg`

1. 安装并打开 `mistral`，在「部署实例」或「模型与运行时」准备 HY-MT 等模型（或在「更新与设置」配置云端服务）。
2. 在「概览」或「接口与词库」点击**打开扩展目录**，在 Chrome / Edge / ego 扩展管理页启用开发者模式，点「加载已解压的扩展程序」选中该目录（只需一次）。
3. 打开轻译扩展设置页点击**与管理器配对**，在自动弹出的 `mistral` 窗口核对 6 位数字并点击「允许连接」即可开始右键翻译网页、划词翻译、框选翻译与 PDF 阅读。

## 缓存、词库与隐私

- 翻译数据库保存在管理器数据目录（Windows `%APPDATA%\mistral\translation.sqlite3`，macOS `~/Library/Application Support/mistral/translation.sqlite3`），清理浏览器缓存或重装浏览器不会丢失词库、修订和译文缓存。
- 模型缓存跨网站复用；本地分区仅按**模型权重修订 + 提示策略**隔离，调整上下文长度、`sequences` 或 GPU 层数不会使已有本地缓存失效。词库包与用户修订仍支持按网站 `origin` 或通配 `*` 精确控制。
- 默认只监听 `127.0.0.1:19820`。诊断与运行日志遵循 W3C `traceparent` 关联，严格脱敏，不记录原文、译文、云端 Key 与扩展配对凭证。
- 从旧版升级的用户可在轻译扩展「诊断与清理」一键清除旧版浏览器 OPFS 缓存，在管理器「更新与设置」一键清理旧版 `mistral-gui` 残留目录。

## 本地构建与开发

要求 Node.js 22+ 与 Go 1.26 及以上（直接用本机系统安装的版本，项目不锁工具链；Windows 纯 Go 无 CGO 依赖，macOS 需 Xcode Command Line Tools）：

```powershell
npm --prefix web ci
npm --prefix web run check
npm --prefix web run build

npm --prefix extension ci
npm --prefix extension run check
npm --prefix extension test
npm --prefix extension run build

go test ./...
go vet ./...
go build -trimpath -ldflags="-s -w -H windowsgui" -o dist/mistral.exe ./cmd/mistral
go build -trimpath -ldflags="-s -w -H windowsgui" -o dist/mistral-updater.exe ./cmd/updater
```

代码采用 MIT 许可。`mistral.rs` 运行时与下载的模型权重分别遵循各自上游许可。

## English

**mistral 0.2.0** unifies the Go/Wails desktop local model manager and the **Qingyi** Chromium MV3 browser extension into a single product. `mistral` manages local `mistral.rs` deployments, DPAPI/Keychain-protected cloud fallback (OpenAI Chat & DeepL), SQLite cross-site translation cache, `qingyi-pack-v1` offline dictionary packs, and user revisions.

Install `mistral-windows-x64-setup.exe` or `mistral-macos-arm64.dmg` / `x64.dmg`, load the bundled unpacked extension directory once in Chrome/Edge/ego Developer Mode, and click **Pair** to approve with one click—no manual token copying, and future manager updates automatically update and reload the extension.
