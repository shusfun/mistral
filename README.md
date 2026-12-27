# mistral 0.2.12（含内置轻译浏览器扩展）

Go / Wails v3.1.0 桌面本地模型与网页翻译工作台，通过独立的 [mistral.rs](https://github.com/EricLBuehler/mistral.rs) 运行时提供推理，并随安装包内置分发 **轻译（Qingyi）** Chromium MV3 浏览器扩展。管理器、推理运行时与模型权重分别下载与更新，普通用户无需安装 Node.js、Python 或 Rust 环境。

[下载安装包](https://github.com/shusfun/mistral/releases/latest) · [中文使用指南](docs/usage.zh-CN.md) · [English guide](docs/usage.en.md) · [浏览器扩展、客户端配对与多渠道路由说明](docs/local-model.md) · [发行维护](docs/releases.md)

## 产品架构与亮点

- **单一产品，统一调度**：`mistral` 桌面端是必装核心，统一托管本地推理实例、多渠道云端配置（LLM 支持 `OpenAI Chat`、`OpenAI Responses`、`Anthropic`、`Gemini` 与 `自动探测`，另支持 `DeepL` API；密钥经系统 DPAPI / 钥匙串加密）、有序路由表、SQLite 翻译缓存、离线词库包（`qingyi-pack-v1`）与人工修订历史。扩展内不再包含 SQLite WASM 或保存任何 API Key。
- **多渠道有序路由与故障切换**：本地模型与多个云端渠道组成有序路由表（`route_order`），可在管理台「渠道」页自由调整顺序、启用或停用。支持 `/models` 拉取模型列表、协议自动探测与就地翻译测试；每个路由独立维护熔断冷却（5 秒起翻倍，最长 5 分钟）与并发控制（云端每渠道独立并发 4）。
- **内置扩展自动热更新与多客户端接入**：启动管理器后自动将内置轻译扩展同步到用户固定目录（Windows `%LOCALAPPDATA%\mistral\extension`，macOS `~/Library/Application Support/mistral/extension`）。除浏览器扩展外，也支持 **T3 PowerTools** 等本机客户端通过 6 位核对码配对，各客户端独立授权、独立记录在线状态。
- **冷启动零干等与流式并发**：
  - 网页段落整批向管理器查询（优先级：**人工修订 → 启用词库 → 按 `route_order` 顺序的跨网站模型缓存**；全部未命中且开启「换模型时回退命中旧译文」时可兜底命中同一原文的已有译文），已缓存页面重开一次回填、不唤醒模型；
  - 存在未命中时按路由顺序尝试本地模型或云端渠道；本地模型排第一且开启「冷启动快通道」时，冷启动期间**视口内段落（`priority 0`）先交给下一个可用云端渠道**出译文，其余段落待本地就绪后并发推理（按部署 `max-seqs` 调度）；
  - 切换到后台标签页降低优先级继续推进，不取消排队。
- **紧凑显存驻留**：默认空闲 **30 分钟**自动退出推理子进程彻底释放显存，并按显卡裕量推荐多序列并发（`Sequences`）与显存比例，避免 PagedAttention 空占整卡显存。

## 安装与首次配对

用户安装文件仅包含：
- Windows x64：`mistral-windows-x64-setup.exe`
- macOS Intel：`mistral-macos-x64.dmg`
- macOS Apple Silicon：`mistral-macos-arm64.dmg`

1. 安装并打开 `mistral`，在「部署实例」或「模型与运行时」准备 HY-MT 等本地模型；或在「渠道」页点击**添加渠道**配置云端大模型或 DeepL，拖动行或用上移/下移按钮调整路由顺序，按需执行**拉取模型**与**测试**。
2. 在「API 与诊断」点击**打开扩展目录**（已有客户端时为**打开目录**），在 Chrome / Edge / ego 扩展管理页启用开发者模式，点「加载已解压的扩展程序」选中该目录（只需一次）。
3. 打开轻译扩展设置页点击**开始配对**（或在 **T3 PowerTools** 中发起配对），在自动弹出的 `mistral` 窗口核对 6 位核对码并点击**允许**，即可开始使用。

## 缓存、词库与隐私

- 翻译数据库保存在管理器数据目录（Windows `%APPDATA%\mistral\translation.sqlite3`，macOS `~/Library/Application Support/mistral/translation.sqlite3`），清理浏览器缓存或重装浏览器不会丢失词库、修订和译文缓存。
- 模型缓存跨网站复用；本地分区按**模型权重修订 + 提示策略**隔离（调整上下文长度、`sequences` 或 GPU 层数不会失效），云端分区按**渠道 ID + 模型 + 提示策略**隔离（DeepL 为 `cloud:<channel_id>:deepl`）。词库包与用户修订仍支持按网站 `origin` 或通配 `*` 精确控制。
- 缓存采用近似 LRU 淘汰，默认上限 **512 MiB**（可在「缓存」页调整为 `32–16384 MiB`）；进程内热缓存 `hot` 上限 8 MiB、解码块缓存 `decoded` 上限 16 MiB，后台刷盘间隔 **15 秒**，空闲无新写入时不写盘。
- 默认只监听 `127.0.0.1:19820`。诊断与运行日志遵循 W3C `traceparent` 关联，严格脱敏，不记录原文、译文、云端 Key 与客户端配对凭证。
- 从旧版升级的用户可在轻译扩展「诊断与清理」一键清除旧版浏览器 OPFS 缓存，在管理器「更新与设置」一键删除旧版 `mistral-gui` 残留目录。

## 作为 Berth 插件安装

除了独立安装版，本仓库也提供 [Berth](https://github.com/shusTeam/berth) 外部插件打包入口（`berth/berth-plugin.json`、`berth/page/index.html`、`cmd/berth-sidecar` 与 `--plugin-mode`）：

- **插件隔离模式（`--plugin-mode`）**：强制无窗口运行、必须显式传入 `--data-dir`、跳过内置浏览器扩展同步、跳过品牌快捷方式迁移、跳过托盘/GUI 与自更新，并拦截 `launch_at_login`、扩展目录打开与旧版 `mistral-gui` 目录扫描/清理；仅在插件模式下读取 `MISTRAL_PORT`（`--addr` 优先，仍强制仅监听回环地址）；macOS 钥匙串使用独立 service 名（`com.shusfun.mistral.plugin.credentials`）。
- **管理页免登通道**：插件模式启动时在 `--data-dir` 内生成临时引导密钥 `plugin-manage.key`（POSIX `0600` / Windows 当前用户独占 DACL，退出时删除）；sidecar 只读方法 `mistral.open_manage` 持该密钥向 `POST /api/v1/session/code` 换取 60 秒一次性 `#exchange=<code>` 路径后由宿主打开管理页。
- **与单独安装版共存**：插件版不再首选 `19820`，由 Berth 分配独立回环端口（在插件页显示），避免唤醒代理在独立安装版之前占用 `19820`；两者数据目录彼此隔离，浏览器扩展默认仍连接 `127.0.0.1:19820`（单独安装版）。
- **打包与安装**：
  - Windows：`pwsh -File scripts/berth-plugin-pack.ps1`（支持 `-SkipWebBuild`、`-Version`、`-SupplementRepository`、`-UpdatePublicKey`）
  - macOS：`sh scripts/berth-plugin-pack.sh`（支持 `SKIP_WEB_BUILD=1`、`VERSION`、`SUPPLEMENT_REPOSITORY`、`UPDATE_PUBLIC_KEY`）
  - 打包脚本构建前清空 stage 目录，默认带 `-tags production`、注入清单中的 `version` 与 `repo`（作为 `SupplementRepository` 供 OCR 与补充推理引擎下载，保留 `UpdateRepository` 为空）、并默认从仓内唯一来源文件 `berth/update-public-key.txt` 读取 mistral 自己的发布公钥注入 `UPDATE_PUBLIC_KEY`（若通过 `-UpdatePublicKey` 或环境变量 `UPDATE_PUBLIC_KEY` 传入与该文件不一致的值直接失败；补充推理引擎与 OCR 下载一律验签）；同时在打包前构建/校验 `internal/app/static/index.html`。
  - 默认流为 `github:<owner>/<repo>`（由清单 `repo` 转小写推出），可通过 `BERTH_PLUGIN_STREAM` 覆盖；透传 `BERTH_PLUGIN_SEQUENCE`、`BERTH_PLUGIN_PREVIOUS`、`BERTH_PLUGIN_EXPIRES`（`github:` 与 `https://` 流必须提供 sequence 或 previous，默认有效期 90 天）。
  - 支持两阶段打包：`BERTH_PLUGIN_UNSIGNED=1`（或 `-Unsigned`）调 `berth plugin pack --unsigned --manifest berth/berth-plugin.json` 产出无私钥平台产物；汇总签名阶段调 `berth plugin sign --manifest berth/berth-plugin.json --artifacts ... --stream ... --root-key-file ... --publisher-key-file ...`。若设置了 `BERTH_PLUGIN_SIGNING_DIR` 但缺密钥或找不到 `berth`，脚本非 0 退出。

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

**mistral 0.2.12** unifies the Go/Wails desktop local model manager and the **Qingyi** Chromium MV3 browser extension into a single product. `mistral` manages local `mistral.rs` deployments, ordered multi-channel routing (local model plus DPAPI/Keychain-protected **OpenAI Chat**, **OpenAI Responses**, **Anthropic**, **Gemini**, and **DeepL** channels with automatic protocol detection, `/models` fetching, per-channel concurrency, and circuit breakers), approximate-LRU cross-site SQLite translation cache, `qingyi-pack-v1` offline dictionary packs, and user revisions.

Install `mistral-windows-x64-setup.exe` or `mistral-macos-arm64.dmg` / `x64.dmg`, configure local models or cloud channels in **Channels**, load the bundled unpacked extension directory once in Chrome/Edge/ego Developer Mode (or connect **T3 PowerTools** over loopback HTTP), and approve the 6-digit pairing request with **Allow**—no manual token copying, and future manager updates automatically refresh and reload the extension.
