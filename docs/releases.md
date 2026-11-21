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
