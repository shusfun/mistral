# 发行维护

## 单一产品与版本规则

自 `v0.2.0` 起，桌面管理器与内置轻译浏览器扩展合并于单仓库 `shusfun/mistral`，共用单一版本号，发版遵循 [0008 合并后统一版本号与 0.2.0 发布基线](decisions/0008-合并后统一版本号与发布基线.md)。默认只递增补丁号（如 `0.2.0` → `0.2.1`），跨版本须取得仓库所有者明确授权。

`.github/workflows/release.yml` 在推送 `vX.Y.Z` tag 时依次构建：
1. 管理端前端 `web/`（输出至 `internal/app/static`）；
2. 轻译扩展 `extension/`（输出至 `extension/dist` 并同步至 `internal/app/extdist` 编入管理器二进制）；
3. 校验 `web/package.json` 与 `extension/package.json` 版本与 tag 一致，运行 `go test ./...` 与 `go vet ./...`；
4. 构建 Windows x64（`mistral-windows-x64-setup.exe`）、macOS Intel（`mistral-macos-x64.dmg`）和 Apple Silicon（`mistral-macos-arm64.dmg`）安装包，以及签名的 Wails 更新包（`.wails.update.zip` / `.update.tar.gz`）、`release-manifest.json` 与 `SHA256SUMS`。

## 更新签名与安全

- 仓库变量 `UPDATE_PUBLIC_KEY` 保存 Base64 Ed25519 公钥，Actions secret `UPDATE_SIGNING_KEY` 保存对应的 Base64 64 字节私钥。私钥仅由维护者离线安全保管，绝不进入代码库、日志或聊天。
- Wails Updater 校验 SHA-256 与 Ed25519 签名，独立恢复副本与健康守护在 `updates/recovery` 监控新进程 `/healthz`，异常时自动回滚。新二进制启动后自动原子更新用户目录下的内置轻译扩展并通知浏览器重载。

## 独立运行时与 OCR 通道

- `.github/workflows/runtime-assets.yml` 与 `.github/workflows/ocr-assets.yml` 继续沿用本仓库独立的 `runtime-v*` 与 `ocr-v*` prerelease 通道，不进入管理器应用更新清单。

## 发布记录

### v0.2.2（2026-12-23）

本版本是管理台「渠道」抽屉与弹窗交互体验的修复版，解决了误点外部直接关闭弹窗、新增渠道必须先保存才能拉取模型和测试、以及确认框被抽屉遮挡的问题。

- **抽屉与弹窗关闭保护**：抽屉（Drawer）与弹窗（Dialog）点遮罩/外部不再关闭，仅支持 X、取消与 Esc；存在未保存改动时三种关闭方式都会先弹出「放弃未保存的修改？」确认。Esc 只交给最上层浮层，下拉框展开时按 Esc 仅收起下拉。
- **新增渠道免保存探测与就近提示**：`POST /api/v1/channels/models` 与 `POST /api/v1/channels/test` 支持不带 `id` 的草稿入参（校验与保存一致，不落盘、不建渠道、不写 Key，报错擦除 Key）。地址和 Key 填好后即可点击「拉取模型」，失焦时自动拉取一次；失败时在对应字段下方就近提示。草稿模型列表、测试状态与探测协议随保存一并写入渠道。
- **层级与报错文案修复**：调整浮层层级为抽屉 `8900` < 弹窗 `9000` < 下拉 `9300`，避免抽屉内弹出的确认框被抽屉盖住；将多处渠道报错文案改为更直观的中文说明。

### v0.2.1（2026-12-23）

本版本将翻译后端升级为多渠道有序路由架构，支持五种协议（含 LLM 协议自动探测）、近似 LRU 翻译缓存、多客户端配对及术语保护，并移除每日云端用量上限。

- **多渠道有序路由与协议适配**（[ADR 0010](decisions/0010-多渠道大模型路由与客户端接入.md)，已接受）：
  - 支持本地模型与多个云端渠道组成有序路由表（`route_order`），各路由独立维护熔断冷却（5 秒起翻倍，最长 5 分钟）与并发控制（云端每渠道独立并发 4）；冷启动快通道与换模型回退命中旧译文默认开启。
  - 支持 `OpenAI Chat`、`OpenAI Responses`、`Anthropic`、`Gemini`（含 `auto` 自动探测并按模型记忆）以及 `DeepL` 共五种协议，支持拉取模型列表（`/models`）与就地翻译测试；测试成功后在模型条目记录最近一次延迟（`latency_ms`），失败清零。
  - 旧版单云端配置与 `extension_tokens` 在首次加载时一次性迁移并清理，不留双轨。
- **近似 LRU 缓存**：新增 `model_blocks.used_seq` 迁移（`0002_model_blocks_lru.sql`），命中仅在内存记账、随新写入同一事务合并刷盘（空闲零写入）；支持 `GET /api/v1/cache/stats` 与按 `scope` / `route_id` / `model` / `all` 清理。
- **客户端配对与隔离**：支持轻译浏览器扩展与 **T3 PowerTools** 等本机客户端通过 6 位核对码配对，按 `(client_type, client_id)` 独立授权与记录在线状态；`/healthz` 与心跳接口暴露 `api_version: 1`、`min_client_api_version: 1` 与 `routes` 摘要；修复短 `ExtensionID[:8]` 越界风险。
- **删除每日云端用量上限**（[ADR 0011](decisions/0011-删除每日云端用量上限.md)）：移除 `daily_request_limit`、`daily_token_limit`、`QuotaGate` 与 `DAILY_QUOTA_REACHED`，旧配置加载时平滑丢弃；保留 `daily_usage` 60 天用量统计。
- **管理台与扩展视觉精修**：新增「渠道」路由、缓存统计与客户端连接界面，渠道列表右侧展示当前模型最近一次测试结果（延迟 · 相对时间），排序按钮常占位避免悬停抖动；扩展界面视觉精修并补齐管理器 v1 接入字段，设置页入口文案更新为「模型、渠道与路由顺序」。
- **修复**：真后端拉取模型接口 `POST /api/v1/channels/models` 改为返回 `{ok, channel}`，与保存接口和管理台保持一致（提交 `67bca83`）。
- **术语保护与占位符上限**（来自快照提交 `ecf1030`）：翻译规则模板升至 `v2`，新增内置与自定义 `protectedTerms` 及代码/标识符保护（纯术语或标识符段直接保留原文跳过推理），单段占位符总数超过 12 时自动关闭术语保护以避免小模型漏标触发重试。
- **文档**：同步更新 `README.md`、`docs/local-model*.md`、`docs/usage*.md` 与 ADR 0010 / 0011。
