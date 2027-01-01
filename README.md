# mistral（Berth 原生插件 + 轻译浏览器扩展）

`mistral` 是面向 [Berth](https://github.com/shusTeam/berth) 的原生翻译插件，以单一 Go 核心服务（`cmd/mistral`）托管本地 [mistral.rs](https://github.com/EricLBuehler/mistral.rs) 推理实例、多渠道云端路由、SQLite 翻译缓存、术语与离线词库包，并由 Berth 原生页面（`berth/ui/`）提供统一管理界面，同时配套 **轻译（Qingyi）** Chromium MV3 浏览器扩展（`extension/`）。

详见：[客户端接入协议与集成指南](docs/client-integration.md)。

## 目标架构与职责边界

- **Go 核心（`cmd/mistral` + `internal/`）**：唯一常驻服务（由 Berth 托管启停）与唯一业务真源。负责多渠道有序路由（本地模型 + OpenAI Chat / OpenAI Responses / Anthropic / Gemini / DeepL）、熔断与自适应并发、SQLite 翻译缓存与离线词库包（`qingyi-pack-v1`）、术语自动整理、客户端 6 位核对码配对与本地令牌鉴权，以及补充运行时/OCR 资产验签下载。
- **Sidecar（`cmd/berth-sidecar`）**：薄鉴权转发层。全部方法白名单与元数据由核心路由契约表（`internal/app/route_contract*.go`）经 `go run ./scripts/gen_sidecar_contract.go` 自动生成至 `cmd/berth-sidecar/routes.gen.go`、`berth/berth-plugin.json`、`berth/ui/src/contract.gen.ts` 与 `shared/domain-contract.gen.ts`，并由 `TestGeneratedSidecarContractNoDrift` 防止漂移。
- **Berth 原生管理页（`berth/ui/`）**：基于 `@berth/ui-sdk` 的管理界面，通过 sidecar 调用核心接口。
- **轻译浏览器扩展（`extension/`）**：Chromium MV3 客户端，专注网页与 PDF 段落翻译、配对与诊断；不内置 SQLite WASM、不保存云端 API Key，所有业务规则与翻译请求统一走 Go 核心。
- **二阶段待迁回退页（`web/` -> `internal/app/static/`）**：仅保留 Berth 宿主能力尚未齐备的 3 个页面（流式文本与图片 OCR 翻译、本地模型与原始引擎 `/ui`、大词库包上传与术语管理），待宿主能力齐备后迁入原生页并清零。

## 打包为 Berth 插件

所有 Go 二进制（`mistral`、`berth-sidecar`、`mistralctl`）均为纯 Go 构建（`CGO_ENABLED=0`，无 Wails 或系统凭据库依赖）：

- **Windows**：`pwsh -File scripts/berth-plugin-pack.ps1`（支持 `-SkipWebBuild`、`-Version`、`-SupplementRepository`、`-UpdatePublicKey`、`-Unsigned`）
- **macOS / Linux**：`sh scripts/berth-plugin-pack.sh`（支持 `SKIP_WEB_BUILD=1`、`VERSION`、`SUPPLEMENT_REPOSITORY`、`UPDATE_PUBLIC_KEY`、`BERTH_PLUGIN_UNSIGNED=1`）
- 打包默认带 `-tags production`、注入清单版本号与 `SupplementRepository`（用于 OCR 与补充推理引擎验签下载），并从 `berth/update-public-key.txt` 读取发布公钥注入 `UPDATE_PUBLIC_KEY`。

## 本地开发与验证

要求 Node.js 22+ 与 Go 1.26+（纯 Go，无需 CGO）：

```powershell
# 1. 校验核心接口单一真源与生成产物无漂移
go run ./scripts/gen_sidecar_contract.go --check

# 2. Go 测试与静态检查
$env:GOMEMLIMIT = "8GiB"
go test ./...
go vet ./...

# 3. 前端与脚本门禁
$env:NODE_OPTIONS = "--max-old-space-size=8192"
npm --prefix berth/ui run check && npm --prefix berth/ui test && npm --prefix berth/ui run build
npm --prefix extension run check && npm --prefix extension test && npm --prefix extension run build
npm --prefix web run check && npm --prefix web test && npm --prefix web run build
node --max-old-space-size=8192 --test scripts/*.test.mjs
```

代码采用 MIT 许可。`mistral.rs` 运行时与下载的模型权重分别遵循各自上游许可。
