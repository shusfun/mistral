# 轻译（Qingyi）浏览器扩展 · 内置子目录

本目录为 [mistral](https://github.com/shusfun/mistral) 桌面管理器内置的 Chromium MV3 浏览器扩展源码。扩展与管理器共用版本号（当前 `0.2.11`），持久缓存、词库包（`qingyi-pack-v1`）、用户修订、云端配置及并发调度均由本机 `mistral` 管理器负责。

## 本地开发与构建

要求 Node.js 22+。在仓库根目录执行：

```powershell
npm --prefix extension ci
npm --prefix extension run check
npm --prefix extension test
npm --prefix extension run build
```

`npm run build` 将扩展构建至 `extension/dist/`（忽略提交），并同步至 `internal/app/extdist/` 供 Go 二进制嵌入。开发调试可在浏览器开发者模式直接加载 `extension/dist/`；正式安装用户加载管理器自动维护的 `%LOCALAPPDATA%\mistral\extension`（macOS 为 `~/Library/Application Support/mistral/extension`）。固定公开 `manifest-key.txt` 请随仓库保留，用于保持扩展 ID 稳定。

生成离线词库包：`node extension/scripts/pack.mjs input.jsonl output.jsonl my-pack 1 auto zh-CN '*'`（增量包末尾追加基础版本号）。
