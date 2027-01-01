# 客户端接入协议与集成指南

本文档面向轻译浏览器扩展、T3 PowerTools 及其他本机客户端，记录当前纯 Berth 插件模式下 Go 核心（`cmd/mistral`）提供的端点发现、版本握手、错误码、统计口径与保护词契约。

## 1. 端点与鉴权

- **监听边界**：`cmd/mistral` 由 Berth 托管启动，只监听本机回环地址（`--addr` 优先，其次 `MISTRAL_PORT`，默认 `127.0.0.1:19820`）。
- **先验身份再发凭据**：客户端对候选地址先无鉴权请求 `GET /healthz`，校验 `service == "mistral"` 与 `instance != ""` 后再携带 `Authorization: Bearer <token>` 发起业务请求。
- **数据目录锁**：核心启动时持有 `<dataDir>/instance.lock` 排他锁，不写 `instance.json`；进程启停统一由 Berth 宿主托管。
- **本机管理 CLI**：`cmd/mistralctl` 供本机运维查看客户端授权、审批/吊销配对与导出诊断，需显式 `--addr` 与 `--token`（或读取对应数据目录令牌）。

## 2. 版本握手与 `/healthz`

### 2.1 中间件顺序

`App.Handler()` 的包裹顺序为：

```text
handshakeMiddleware -> wrapMiddleware -> clientAPIGate -> mux
```

- `handshakeMiddleware` 在最外层，所有 HTTP 响应（含 403）均携带 `X-Mistral-Version` 与 `X-Mistral-API-Version`。
- `wrapMiddleware` 负责 trace/request ID、访问日志、Host 回环校验、Origin 校验与 CORS 响应头。
- `clientAPIGate` 排在 `wrapMiddleware` 之后，使合法扩展在收到 `426 client_api_too_old` 时仍可读取 CORS 响应体。

### 2.2 响应头与可选请求头

| 方向 | 头名 | 规则与当前值 |
| --- | --- | --- |
| 响应 | `X-Mistral-Version` | `vX.Y.Z`（由 `serverVersionTag()` 保证带 `v` 前缀） |
| 响应 | `X-Mistral-API-Version` | `strconv.Itoa(clientAPIVersion)`（当前 `"1"`） |
| 请求（可选） | `X-Mistral-Client-Type` | 客户端类型标识（如 `browser_extension`、`t3_powertools`） |
| 请求（可选） | `X-Mistral-Client-Version` | 客户端版本标识 |
| 请求（可选） | `X-Mistral-Client-API-Version` | 客户端声明的整数 API 版本；缺失按 `1` 放行；非整数返回 `400`；显式 `< minClientAPIVersion`（当前 `1`）返回 `426` |

`/healthz` 与 `OPTIONS` 豁免 `clientAPIGate`。

### 2.3 CORS 头清单

对于合法 `Origin`（允许的 `chrome-extension://` 扩展 ID 且路径在扩展 CORS 白名单内，或与 `r.Host` 同 host 的回环来源），服务端返回：

- `Access-Control-Allow-Origin`: `<scheme>://<host>`
- `Vary`: `Origin`
- `Access-Control-Allow-Methods`: `GET, POST, OPTIONS`
- `Access-Control-Allow-Headers`: `Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI, X-Mistral-Client-Type, X-Mistral-Client-Version, X-Mistral-Client-API-Version`
- `Access-Control-Expose-Headers`: `X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After, X-Mistral-Version, X-Mistral-API-Version`

### 2.4 `GET /healthz` 响应字段

核心运行中返回 HTTP `200`：

| 字段 | 条件 | 说明 |
| --- | --- | --- |
| `ok` | 总是 | 固定 `true` |
| `service` | 总是 | 固定 `"mistral"` |
| `version` | 总是 | 服务端版本号 |
| `api_version` | 总是 | `clientAPIVersion`（当前 `1`） |
| `min_client_api_version` | 总是 | `minClientAPIVersion`（当前 `1`） |
| `features` | 总是 | `["handshake_v1", "pairing_reauth", "clients_api"]` |
| `extension_version` | 总是 | 内置扩展包版本 `ExtensionBundleVersion()` |
| `instance` | 总是 | 当前实例随机身份 ID |
| `busy` | 总是 | `active_operations > 0 \|\| active_requests > 0 \|\| active_sse > 0` |
| `active_operations` / `active_requests` / `active_sse` | 总是 | 当前运行中后台操作数、在飞请求数、活跃 SSE 数 |
| `reauth_required` / `reauth_reason` | 仅当 `reauth_required == true` | 是否需要重新配对或补填密钥及原因 |
| `backend_decision` | 仅当非空 | 后端自动选择结果（`backend`、`quant`、`downgraded`、`reason`） |
| `last_failure_category` / `last_failure_summary` | 状态为 `failed`/`cooldown` 且有摘要 | 最近一次推理失败分类与摘要 |
| `pid` | 仅已鉴权请求 | 进程 PID |

## 3. 错误码表

所有错误体统一为 `{"error":{"code":"<code>", ...}}`，客户端读 `error.code`：

| 错误码 | HTTP 状态 | 触发条件 |
| --- | --- | --- |
| `client_api_too_old` | `426` | 显式上报的 `X-Mistral-Client-API-Version` 低于 `minClientAPIVersion` |
| `invalid_client_api_version` | `400` | `X-Mistral-Client-API-Version` 非空但不是合法整数 |
| `host_rejected` | `403` | `Host` 头不是 `localhost` 或回环 IP |
| `origin_rejected` | `403` | `Origin` 不合法、扩展 ID 未放行、跨站来源不匹配，或预检路径不在扩展 CORS 白名单 |

配对与 Token 生命周期相关错误码详见 [ADR 0026 客户端接入生命周期](decisions/0026-客户端接入生命周期.md)。

## 4. 配对、心跳与翻译接口

- 客户端配对：`POST /api/v1/extension/pair/request` → `GET /api/v1/extension/pair/poll`（用户在 Berth 原生页审批 6 位核对码；扩展未配对时通过 `berth://plugin/mistral/workbench?source=browser_ext` 引导至 Berth）。
- 能力探测：`POST /api/v1/capabilities`（浏览器扩展必须使用 `POST` 带 `{}`，避免 Chromium 扩展 `GET` 不带 `Origin` 被拒绝；`GET /api/v1/capabilities` 供非扩展客户端调用）。
- 心跳与路由快照：`POST /api/v1/extension/heartbeat`。
- 翻译与缓存：`POST /api/v1/translate/lookup`、`POST /api/v1/translate/stream`、`POST /api/v1/translate/priority`、`POST /api/v1/revisions`。
- 管理界面统一由 Berth 原生页承载，不再提供 `GET /manage`、`POST /api/v1/session` Cookie 登录壳、`POST /api/v1/manager/show` 或浏览器免登换票接口（`POST /api/v1/session/exchange`）。

## 5. 统计口径

`GET /api/v1/overview/live` 返回 `LiveSnapshot`（经 Berth sidecar 方法 `mistral.live` 暴露）：

- **缓存命中率** = `since_start.cache_hits / since_start.segments`；分母为 `0` 时显示「暂无」。
- **成功率** = `(window_1h.segments - window_1h.failures) / window_1h.segments`；分母为 `0` 时显示「暂无」。
- **`store_cache`** 记录底层 SQLite 存储查询计数（`st.Counters()`），不是翻译段命中率。

## 6. 保护词（`protected_terms`）

全局保护词存储在 `config.ProtectedTerms`（上限 `500` 条、单条 UTF-8 上限 `64` 字节），与按目标语言隔离的术语表 `keep_original` 区分如下：

1. 全局保护词跨目标语言生效、区分大小写精确匹配，并参与启动期坏缓存清洗；
2. 术语表 `keep_original` 按 `target_lang` 隔离、不区分大小写且识别英文常见词形变化；
3. 编辑全局保护词时，前端必须以 `GET /api/v1/glossary` 返回的 `protected_terms_global` 为基线提交 `POST /api/v1/settings`（经 sidecar `mistral.settings.save`），不得用去重后的 `protected_terms` 回写。
