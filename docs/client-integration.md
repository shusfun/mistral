# 客户端接入协议与集成指南

本文档面向浏览器扩展、T3 PowerTools 及其他本机客户端，记录当前代码实现的实例发现、版本握手、错误码、统计口径与保护词契约。所有事实均附当前检出提交的源码位置（`path:line`）。

## 1. 实例发现

### 1.1 `instance.json` 文件与写入语义

- **文件位置**：`<dataDir>/instance.json`（`internal/app/storage_guard.go:100`）；未显式指定 `dataDir` 时默认取 `os.UserConfigDir()` 下的 `mistral` 目录并转为绝对路径（`internal/app/storage_guard.go:34-43`）。
- **写入条件**：仅在**非插件模式**（`!a.isPluginMode()`）下由 `ServeListener` 写入（`internal/app/app_lifecycle.go:121-124`）；插件模式不写该文件。
- **锁边界**：`ServeListener` 在写入前确保已持有 `<dataDir>/instance.lock` 排他锁（`internal/app/app_lifecycle.go:109-119`、`internal/app/storage_guard.go:45-58`）。
- **原子落盘与权限**：先序列化到 `<dataDir>/instance.json.tmp`，调用 `writeSyncedFile` 写入并 `Sync` 刷盘（权限 `0600`），再调用 `restrictFileToCurrentUser` 收紧权限，最后经 `safefs.Rename` 原子改名为 `instance.json`；任一步失败即清理临时文件（`internal/app/storage_guard.go:100-114`、`internal/app/app_state.go:245-259`）。
  - Windows 上 `restrictFileToCurrentUser` 设置受保护 DACL，仅授予当前进程用户 SID 完全访问权限（`internal/app/security_windows.go:135-159`）。
  - 其他平台上 `restrictFileToCurrentUser` 执行 `os.Chmod(path, 0600)`（`internal/app/security_other.go:34-36`）。
- **归属删除**：`App.Close()` 在持有锁且非插件模式时调用 `removeInstanceRecordIfOwned(a.dataDir, os.Getpid())`；该函数仅在文件中的 `pid` 等于自身 PID 时删除 `instance.json`，避免误删其他进程记录，随后释放 `instance.lock`（`internal/app/app_lifecycle.go:202-207`、`internal/app/storage_guard.go:127-136`）。

`InstanceRecord` 当前 schema 为 `2`（`internal/app/storage_guard.go:60,74-83,86-95`）：

| 字段 | 类型 | 含义与来源 |
| --- | --- | --- |
| `schema` | `int` | 固定为 `2`（`instanceRecordSchema`，`internal/app/storage_guard.go:60,87`） |
| `addr` | `string` | 实际监听地址 `l.Addr().String()`（`internal/app/app_lifecycle.go:120`、`internal/app/storage_guard.go:88`） |
| `instance` | `string` | 实例随机身份 ID `a.instanceID`（`internal/app/storage_guard.go:89`、`internal/app/app_lifecycle.go:98`） |
| `pid` | `int` | 写入进程 PID `os.Getpid()`（`internal/app/storage_guard.go:90`） |
| `version` | `string` | 服务端版本号 `Version`，当前为 `v0.2.12`（`internal/app/storage_guard.go:91`、`internal/app/app.go:24`） |
| `api_version` | `int` | 客户端 API 版本 `clientAPIVersion`，当前为 `1`（`internal/app/storage_guard.go:92`、`internal/app/client_pairing.go:18`） |
| `started_at` | `string` (RFC3339 UTC) | 进程首次调用 `processStartedAt()` 记录的启动时间，同进程重写保持不变（`internal/app/storage_guard.go:67-72,93`） |
| `updated_at` | `string` (RFC3339 UTC) | 本次写入的 UTC 时间 `time.Now().UTC()`（`internal/app/storage_guard.go:94`） |

### 1.2 客户端发现规则（5 条）

参照服务端自身实现 `ConnectExisting` / `verifyAndNotifyInstance`（`internal/app/desktop.go:67-150`），外部客户端应遵循以下 5 条规则：

1. **优先读取 `instance.json`**：从 `<dataDir>/instance.json` 读取 `addr` 作为首选候选地址，并记下 `instance` 作为 `expectedInstance`（`internal/app/desktop.go:122-131`）。
2. **先验身份再发凭据**：对候选地址先无鉴权请求 `GET /healthz`，校验 JSON 响应满足 `service == "mistral"`、`instance != ""`，且当 `expectedInstance` 非空时 `health.Instance == expectedInstance`；校验失败立即中止，**不得**发送 `Authorization: Bearer ...`（`internal/app/desktop.go:68-88`）。
3. **回落默认地址仍须核验**：若 `instance.json` 缺失或首选 `addr` 连不上，回落到默认地址（命令行默认 `127.0.0.1:19820`，`cmd/mistral/main.go:25,76`）或用户显式传入地址时，若已知 `expectedInstance` 仍必须核对一致（`internal/app/desktop.go:132-145`）。
4. **`pid` 仅作诊断**：不要依据 `instance.json` 的 `pid` 判断实例是否存活（`ConnectExisting` 全程不检查 `pid`，`internal/app/desktop.go:112-150`），存活与身份以 `GET /healthz` 为准；`/healthz` 在未鉴权时亦不返回 `pid`（`internal/app/app_lifecycle.go:90-94`）。
5. **以 `/healthz` 处理崩溃残留**：正常退出时 `Close()` 会按 PID 归属删除 `instance.json`（`internal/app/app_lifecycle.go:202-204`），崩溃等异常退出可能留下指向已死地址的残留文件，客户端探测 `/healthz` 失败即按实例不可达处理（`internal/app/desktop.go:72-75,140-149`）。

### 1.3 `mistral -quit` 退出码

`mistral -quit` 调用 `app.QuitExisting`（默认超时 10 秒，先发 `POST /api/v1/manager/quit` 再轮询尝试获取 `instance.lock` 确认进程退出，`cmd/mistral/main.go:249-250,309-311`、`internal/app/desktop.go:90-93,154-173`）。`runQuit` 按以下退出码返回并向 `stderr` 打印中文原因（`cmd/mistral/main.go:249-276`）：

| 退出码 | 触发条件 | `stderr` 中文提示 |
| --- | --- | --- |
| `0` | `QuitExisting` 返回 `nil`（实例已释放锁） | 无 |
| `3` | 错误含 `manager_connection_failed`，或匹配 `os.ErrNotExist` / `*net.OpError` | `mistral -quit 失败：没有找到正在运行的实例（...）` |
| `4` | 错误含 `quit_timeout`（等待释放锁超时） | `mistral -quit 失败：等待实例退出超时（...）` |
| `1` | 其他错误（如 `manager_identity_mismatch` 等） | `mistral -quit 失败：...` |

## 2. 版本握手与 `/healthz`

### 2.1 中间件顺序

`Handler()` 的包裹顺序为（`internal/app/http.go:165`）：

```text
handshakeMiddleware -> wrapMiddleware -> clientAPIGate -> mux
```

- `handshakeMiddleware` 在**最外层**，因此**所有** HTTP 响应（包括 Host/Origin 校验返回的 403）均携带服务端版本头（`internal/app/handshake.go:42-50`）。
- `wrapMiddleware` 负责 trace/request ID、访问日志、Host 回环校验、Origin 校验与 CORS 响应头（`internal/app/http.go:282-380`）。
- `clientAPIGate` 排在 `wrapMiddleware` **之后**，因此外来 Host 先得到 `403 host_rejected`，合法浏览器扩展收到的 `426 client_api_too_old` 也会携带 CORS 响应头从而可读取错误体（`internal/app/handshake.go:52-54`、`internal/app/http.go:165`）。

### 2.2 响应头与可选请求头

| 方向 | 头名 | 规则与当前值 | 代码位置 |
| --- | --- | --- | --- |
| 响应 | `X-Mistral-Version` | `vX.Y.Z`（由 `serverVersionTag()` 保证带 `v` 前缀，当前 `v0.2.12`） | `internal/app/handshake.go:10,19-21,46`、`internal/app/app.go:24` |
| 响应 | `X-Mistral-API-Version` | `strconv.Itoa(clientAPIVersion)`（当前 `"1"`） | `internal/app/handshake.go:11,44,47`、`internal/app/client_pairing.go:18` |
| 请求（可选） | `X-Mistral-Client-Type` | 客户端类型标识（读入后 `TrimSpace`） | `internal/app/handshake.go:12,29` |
| 请求（可选） | `X-Mistral-Client-Version` | 客户端版本标识（读入后 `TrimSpace`） | `internal/app/handshake.go:13,30` |
| 请求（可选） | `X-Mistral-Client-API-Version` | 客户端声明的整数 API 版本；缺失或空白时按 `1`（`explicit=false`）放行；非整数返回 `400`；明确上报（`explicit=true`）且 `< minClientAPIVersion`（当前 `1`）返回 `426` | `internal/app/handshake.go:14,28-40,60-74`、`internal/app/client_pairing.go:19` |

豁免路径与方法：`/healthz` 与 `OPTIONS` 跳过 `clientAPIGate`（`internal/app/handshake.go:56-59`）。

当明确上报的版本过旧时，返回 HTTP `426 Upgrade Required`，JSON 响应体与 `fail()` 同形，版本信息放在 `error` 对象内（`internal/app/handshake.go:65-74`、`internal/app/app.go:477-479`）：

```json
{
  "error": {
    "code": "client_api_too_old",
    "client_api_version": 0,
    "server_api_version": 1,
    "min_client_api_version": 1,
    "server_version": "v0.2.12"
  }
}
```

当 `X-Mistral-Client-API-Version` 存在但无法解析为整数时，返回 HTTP `400 Bad Request`（`internal/app/handshake.go:61-64`）：

```json
{
  "error": { "code": "invalid_client_api_version" }
}
```

### 2.3 CORS 头清单

对于合法 `Origin`（允许的 `chrome-extension://` 扩展 ID 且路径在白名单 `extensionCORSAllowedPath` 内，或与 `r.Host` 同 host 的 `http`/`https` 来源），服务端设置（`internal/app/http.go:152-156,346-365`、`internal/app/handshake.go:15-16`、`internal/app/client_pairing.go:112-125`）：

- `Access-Control-Allow-Origin`: `<scheme>://<host>`（规范化后的来源）
- `Vary`: `Origin`
- `Access-Control-Allow-Methods`: `GET, POST, OPTIONS`
- `Access-Control-Allow-Headers`: `Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI, X-Mistral-Client-Type, X-Mistral-Client-Version, X-Mistral-Client-API-Version`
- `Access-Control-Expose-Headers`: `X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After, X-Mistral-Version, X-Mistral-API-Version`

### 2.4 `GET /healthz` 响应字段

桌面壳就绪（或无桌面壳）时返回 HTTP `200`，否则返回 `503`（`internal/app/app_lifecycle.go:32-36`）。字段清单（`internal/app/app_lifecycle.go:40-95`）：

| 字段 | 条件 | 说明 |
| --- | --- | --- |
| `ok` | 总是 | `desktop == nil \|\| desktop.Ready()` |
| `service` | 总是 | 固定 `"mistral"` |
| `version` | 总是 | `Version`（当前 `"v0.2.12"`，`internal/app/app.go:24`） |
| `api_version` | 总是 | `clientAPIVersion`（当前 `1`，`internal/app/client_pairing.go:18`） |
| `min_client_api_version` | 总是 | `minClientAPIVersion`（当前 `1`，`internal/app/client_pairing.go:19`） |
| `features` | 总是 | `serverFeatures()`，当前返回 `["handshake_v1", "pairing_reauth", "clients_api"]`（`internal/app/handshake.go:23-25`） |
| `extension_version` | 总是 | `a.ExtensionBundleVersion()` |
| `instance` | 总是 | 当前实例身份 ID `a.instance()` |
| `busy` | 总是 | `active_operations > 0 \|\| active_requests > 0 \|\| active_sse > 0` |
| `active_operations` | 总是 | 正在运行的后台操作数 |
| `active_requests` | 总是 | 正在处理的请求数 |
| `active_sse` | 总是 | 活跃 SSE 连接数 |
| `reauth_required` | 仅当为 `true` | 是否需要重新授权（`internal/app/app_lifecycle.go:69-70`） |
| `reauth_reason` | `reauth_required` 且非空 | 重新授权原因（`internal/app/app_lifecycle.go:71-73`） |
| `credentials_pending` | 仅当非空 | 凭据待处理标记（`internal/app/app_lifecycle.go:75-77`） |
| `backend_decision` | 仅当非空 | 含 `backend`、`quant`、`downgraded`、`reason`（`internal/app/app_lifecycle.go:78-85`） |
| `last_failure_category` / `last_failure_summary` | 状态为 `failed`/`cooldown` 且有摘要 | 最近一次失败分类与摘要（`internal/app/app_lifecycle.go:86-89`） |
| `pid` / `update_transaction` | 已鉴权，或请求头 `X-Mistral-Update-Transaction` 匹配进程 `UpdateTransaction` | 进程 PID 与更新事务号（`internal/app/app_lifecycle.go:90-94`） |

## 3. 错误码表

仅列出本指南涉及且源码真实存在的错误码。所有错误体统一为 `{"error":{"code":"<code>", ...}}`（`internal/app/app.go:477-479`、`internal/app/handshake.go:62,67-74`），客户端读 `error.code`。

| 错误码 | HTTP 状态 | 响应体形状 | 触发条件 | 代码位置 |
| --- | --- | --- | --- | --- |
| `client_api_too_old` | `426` | `{"error":{"code":"client_api_too_old","client_api_version":...,"server_api_version":...,"min_client_api_version":...,"server_version":...}}` | 显式上报的 `X-Mistral-Client-API-Version` 低于 `minClientAPIVersion` | `internal/app/handshake.go:65-74` |
| `invalid_client_api_version` | `400` | `{"error":{"code":"invalid_client_api_version"}}` | `X-Mistral-Client-API-Version` 非空但不是合法整数 | `internal/app/handshake.go:61-64` |
| `host_rejected` | `403` | `{"error":{"code":"host_rejected"}}` | `Host` 头不是 `localhost` 或回环 IP | `internal/app/http.go:330-339` |
| `origin_rejected` | `403` | `{"error":{"code":"origin_rejected"}}` | `Origin` 不合法、扩展 ID 未放行、跨站来源不匹配，或预检路径不在扩展 CORS 白名单 | `internal/app/http.go:340-370`、`internal/app/client_pairing.go:330-348,510-514` |

配对与 Token 生命周期相关错误码（如配对审批、吊销、重认证等）详见 [ADR 0026 客户端接入生命周期](decisions/0026-客户端接入生命周期.md)。

## 4. 配对与 Token 生命周期概述

客户端配对申请、核对码审批、独立 Token 签发/吊销、重新授权及客户端管理接口的完整生命周期约定由 [ADR 0026 客户端接入生命周期](decisions/0026-客户端接入生命周期.md) 统一定义，本文不重复展开。

- `status` 权限清单包含 `GET /api/v1/capabilities` 与 `POST /api/v1/capabilities`（两者共用同一 handler 与响应体，POST 允许空 body 或 `{}` 并忽略其它字段；GET 保留给非扩展客户端）。**浏览器扩展必须用 POST：Chromium 扩展的 GET 请求不带 Origin，在扩展 Origin 强制下会 401。**

## 5. 统计口径

`GET /api/v1/overview/live` 返回 `LiveSnapshot`（仅限管理员请求，`internal/app/http.go:213`、`internal/app/sse_hub.go:903-909,440-455`、`internal/app/stats.go:31-83`）。其中与翻译速率/比率相关的字段如下：

| 字段 | 类型 | 语义与代码来源 |
| --- | --- | --- |
| `since_start` | `TranslationSinceStart` | 含 `started_at`（RFC3339 UTC）与 `segments`、`successes`、`failures`、`cache_hits`；仅累计本次进程启动后的翻译段结果，不从历史存储回灌（`internal/app/stats.go:31-41,235-262`、`internal/app/stats_unified_rate_test.go:209-212`） |
| `window_1h` | `TranslationWindow` | 近 60 分钟（按分钟桶滚动，`min > nowMin - 60 && min <= nowMin`）的 `segments`、`successes`、`failures`、`cache_hits`（`internal/app/stats.go:27,31-36,222-233,264-283`） |
| `window_1m` | `LiveWindow1m` | 近 60 秒（按秒桶滚动，`sec > nowSec - 60 && sec <= nowSec`）的 `segments`、`chars`、`requests`、`successes`、`failures`、`cache_hits`、`fallbacks`、`p50_ms`（`internal/app/stats.go:26,43-52,209-220,306-345`） |
| `store_cache` | `LiveStoreCache` | `lookups` 与 `hits` 来自底层 SQLite 存储 `st.Counters()`（`internal/app/stats.go:66-69`、`internal/app/sse_hub.go:434-437,451-454`） |

**统一计算口径**：

- **缓存命中率** = `since_start.cache_hits / since_start.segments`；分母为 `0` 时显示「暂无」。
- **成功率** = `(window_1h.segments - window_1h.failures) / window_1h.segments`；分母为 `0` 时显示「暂无」。
- **`store_cache` 不是翻译段命中率**：它记录的是存储层查询计数（`st.Counters()`），不会随翻译段语义对齐；即使 `store_cache.lookups` 与 `hits` 增长，`since_start` 与 `window_1h` 也不受其影响（`internal/app/stats_unified_rate_test.go:102,150-158`）。

> 现状注记：本版本后端已提供 `since_start` 与 `window_1h` 字段（`internal/app/sse_hub.go:445-446`），但管理台前端 `web/src/pages/OverviewPage.tsx:493` 当前仍读取 `live?.store_cache`。前端切换须与本口径保持一致。

## 6. 保护词（`protected_terms`）

全局保护词存储在 `config.ProtectedTerms`（`internal/app/app.go:68`），经 `cleanProtectedTerms` 清洗（`internal/app/terms.go:75-90`），上限由 `maxProtectedTerms = 500` 与 `maxProtectedTermBytes = 64` 约束（`internal/app/glossary_http.go:578-582`）。

### 6.1 与术语表「保留原文」不等价的 3 条关键差异

由 `internal/app/protected_terms_parity_test.go` 固化对比：

1. **全局生效 vs 按目标语言隔离**：`config.ProtectedTerms` 全局生效（`internal/app/protected_terms_parity_test.go:271,315-321`）；术语表 `glossary_entries` 通过 `LoadActiveGlossary(targetLang)` 按 `target_lang` 严格过滤（`internal/store/glossary.go:337-342`、`internal/app/glossary.go:444-463`）。
2. **区分大小写、精确匹配 vs 不区分大小写且认词形变化**：全局保护词使用字节级 `termTrieNode` Trie 与 `cleanProtectedTerms` 区分大小写精确匹配/去重，按 UTF-8 字节上限 64 过滤（`internal/app/terms.go:45-59,75-90,142-186`、`internal/app/protected_terms_parity_test.go:304-310,372-385`）；术语表经 `NormalizeGlossaryTerm` 转小写并折叠空白，且 `glossaryLangIndex.match` 识别复数 `-s`/`-es`/`-ies`、动词 `-d`/`-ed`/`-ied`/`-ing` 等词形变化（`internal/store/glossary.go:243-245`、`internal/app/glossary.go:290-390`、`internal/app/protected_terms_parity_test.go:322-328`）。
3. **参与坏缓存清洗 vs 不参与**：启动时的坏缓存一次性清洗 `PurgeBadCloudCache` 仅传入 `root.customProtectedTerms()` 调用 `looksLikeNonTranslationWithTerms`，**不读取**术语表 `keep_original` 词条（`internal/app/store_http.go:106-110`、`internal/app/protected_terms_parity_test.go:264-269,311-314`）。

### 6.2 编辑接口与防误删契约

- `GET /api/v1/glossary` 在返回去重后的展示字段 `protected_terms` 之外，同时返回不受 `target_lang`、`source`、`q` 过滤及 `keep_original` 去重影响的原始全局列表 `protected_terms_global`，以及上限对象 `protected_terms_limits: { max_items, max_bytes }`（`internal/app/glossary_http.go:56-68,87-89,579-582`、`internal/app/protected_terms_global_test.go:11-50`）。
- 词库页编辑全局保护词时**必须**读取 `protected_terms_global` 作为编辑基线，提交 `POST /api/v1/settings` 携带 `{"protected_terms": [...]}` 执行**整表替换**并经 `cleanProtectedTerms` 清洗（`internal/app/http.go:188`、`internal/app/http_settings.go:151,256-258`）。若误用去重后的 `protected_terms` 回写，会静默删掉与当前目标语言术语表重名的全局保护词（`internal/app/protected_terms_global_test.go:11-13`）。

> 现状注记：后端已提供 `protected_terms_global` 与 `protected_terms_limits`（`internal/app/glossary_http.go:88-89`），但管理台前端 `web/src/components/GlossarySection.tsx:720-738` 目前仅展示 `resp.protected_terms`，编辑入口仍在 `web/src/pages/SettingsPage.tsx:135,352`。
