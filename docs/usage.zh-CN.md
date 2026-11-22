# 使用 mistral 与轻译

从 [最新 Release](https://github.com/shusfun/mistral/releases/latest) 下载对应系统的安装包：

| 系统 | 安装包 |
| --- | --- |
| Windows x64 | `mistral-windows-x64-setup.exe` |
| Intel Mac | `mistral-macos-x64.dmg` |
| Apple Silicon Mac | `mistral-macos-arm64.dmg` |

Windows 安装向导可选择中文或 English；macOS 将 `mistral.app` 拖入 Applications 后启动。关闭窗口缩到系统托盘，点击「彻底退出」才停止全部推理引擎与后台服务。

## 1. 准备本地模型或云端服务

1. 打开 `mistral` 桌面窗口（本机浏览器管理入口为 `http://127.0.0.1:19820/manage`）。
2. **本地模型**：在「模型与运行时」或「部署实例」选择推荐的 `HY-MT1.5-1.8B-Q4_K_M.gguf`（约 1.1 GiB）并点击「部署并启动」，管理器会自动匹配 CUDA 12.x、Metal 或 CPU 引擎并按显存裕量推荐并发序列数（`Sequences`）。
3. **云端服务（可选）**：在「更新与设置」填写 OpenAI 兼容接口或 DeepL API Key（系统加密存储），设置路由策略（`本地优先` / `仅本地` / `仅云端`）与每日请求或 Token 上限。

## 2. 加载并配对内置轻译浏览器扩展

`mistral` 启动时会自动将内置轻译扩展解压同步到固定用户目录（Windows 为 `%LOCALAPPDATA%\mistral\extension`，macOS 为 `~/Library/Application Support/mistral/extension`）：

1. 在管理器「概览」或「接口与词库」点击**打开扩展目录**（或复制目录路径）。
2. 打开 Chrome、Edge 或 ego 的 `chrome://extensions`，开启右上角**开发者模式**，点击**加载已解压的扩展程序**，选中该 `extension` 目录（只需操作一次）。
3. 在轻译设置页点击**与管理器配对**，在自动唤起的 `mistral` 桌面窗口核对 6 位配对码并点击**允许连接**，即完成免复制 Token 配对。
4. 后续 `mistral` 通过自更新或安装包升级时，会自动更新该目录下的扩展文件并通知浏览器扩展调用 `reload()` 完成升级。

## 3. 网页翻译、词库与缓存

- **右键与快捷键**：网页右键（或 `Alt+Q`）可开启译文/双语对照、切换原文、框选区域翻译、划词翻译（`Alt+Shift+S`）、修正单段译文及用内置阅读器打开 PDF。
- **冷启动零干等**：整页先批量查询 SQLite（用户修订 → 启用词库 → 跨网站模型缓存），命中项立即回填；未命中项异步唤醒本地模型，`本地优先` 下冷启动期间视口内段落先走云端即时返回，其余段落待本地就绪后流式回填。后台标签页自动降为低优先级继续翻译，不中断排队。
- **词库包与修订**：在管理器「接口与词库」导入 `qingyi-pack-v1` 格式 `.jsonl` / `.jsonl.gz` 词库包（支持增量包与上一快照一键回滚），管理最近 20 版人工修订历史。
- **数据位置与旧缓存清理**：所有持久数据位于 Windows `%APPDATA%\mistral` 或 macOS `~/Library/Application Support/mistral`。默认空闲 **30 分钟**自动停止本地模型释放显存。若从旧版升级，可在扩展设置页「诊断与清理」一键清除旧浏览器 OPFS 缓存，在管理器「更新与设置」清理旧 `mistral-gui` 目录。Windows 安装包会自动移除旧版 `mistral-gui` 程序并接管其快捷方式，旧数据目录保留。
