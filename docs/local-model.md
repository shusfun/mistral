# 轻译扩展、客户端配对与多渠道路由说明

自 `0.2.0` 起，轻译（Qingyi）与桌面管理器合并为单一产品 [mistral](https://github.com/shusfun/mistral)，`mistral` 为必装组件，同时支持 **T3 PowerTools** 等本机客户端接入（英文说明见 [Guide](local-model.en.md)）。

## 加载、配对与自动更新

### 浏览器扩展（`browser_extension`）

1. 安装并启动 `mistral` 桌面应用，应用会自动把内置扩展文件写入固定目录：
   - Windows：`%LOCALAPPDATA%\mistral\extension`
   - macOS：`~/Library/Application Support/mistral/extension`
2. 在 Chrome、Edge 或 ego 扩展管理页开启**开发者模式**，点击「加载已解压的扩展程序」选中该目录（仅首次需要）。固定公开 `manifest-key.txt` 保持扩展 ID 恒定。
3. 在轻译设置页点击**开始配对**，在自动唤起的 `mistral` 桌面窗口核对 6 位核对码并点击**允许**；扩展会获得独立配对凭证存于 `chrome.storage.local`（绝不明文写入扩展目录）。
4. 此后每次 `mistral` 更新都会原子同步新扩展文件并通知浏览器扩展自动重载。

### T3 PowerTools（`t3_powertools`）

1. T3 PowerTools 通过本机回环 HTTP 地址（默认 `http://127.0.0.1:19820`，请求不带 `Origin`）调用 `POST /api/v1/extension/pair/request` 发起配对，携带 `client_type: "t3_powertools"`、符合 `^[a-z0-9-]{8,64}$` 的持久化 `client_id`、`client_label` 与 `version`。
2. 在自动唤起的 `mistral` 窗口核对 6 位核对码并点击**允许**，客户端轮询 `GET /api/v1/extension/pair/poll` 即可拿到独立 Bearer Token。
3. 每个客户端的在线状态（`last_seen_at`、`reported_version`）仅在内存中分开记录，不落盘；可在「API 与诊断」单独撤销某个客户端。

## 多渠道有序路由与协议

所有「本地模型 + 若干云端渠道」组成一张有序路由表（`route_order`），在管理台「渠道」页拖动行或点击上移/下移按钮调整顺序，用开关启用或停用（停用后保留位置，翻译时跳过）。每段译文按顺序依次尝试，前一个不可用时自动切换下一个。

| 协议字段值 | 界面名称 | 翻译端点 | 鉴权头 | 模型列表接口 |
| --- | --- | --- | --- | --- |
| `openai_chat` | `OpenAI Chat` | `POST {base}/v1/chat/completions` | `Authorization: Bearer` | `GET {base}/v1/models` |
| `openai_responses` | `OpenAI Responses` | `POST {base}/v1/responses` | `Authorization: Bearer` | `GET {base}/v1/models` |
| `anthropic` | `Anthropic` | `POST {base}/v1/messages`（带 `anthropic-version: 2023-06-01`） | `x-api-key` | `GET {base}/v1/models` |
| `gemini` | `Gemini` | `POST {base}/v1beta/models/{model}:generateContent` | `x-goog-api-key` | `GET {base}/v1beta/models`（仅保留支持 `generateContent` 的模型） |
| `auto` | `自动探测` | 按探测结果选择上述四种之一 | 同所选协议 | 自动按协议顺序尝试拉取 |
| DeepL（`kind: "deepl"`） | `DeepL` | `POST https://api.deepl.com/v2/translate`（密钥以 `:fx` 结尾默认 `api-free.deepl.com`） | `Authorization: DeepL-Auth-Key` | 不支持 |

- **服务地址规范化**：仅允许 `https://`（回环地址 `127.0.0.1`、`localhost`、`[::1]` 允许 `http://`），会自动去掉末尾 `/`、`/v1`、`/v1beta` 以及 `/chat/completions`、`/responses`、`/messages` 等端点后缀。示例：`https://api.example.com`。
- **自动探测规则**：优先复用 `detected[model]` 中已记住的协议；否则按模型名推断首选协议（`claude*` → `anthropic`，`gemini*` → `gemini`，其余 → `openai_chat`）。遇 `404`、`405` 或报错含 `unsupported`、`not found`、`unknown model` 等字样的 `400` 时，依次改试 `openai_chat → openai_responses → anthropic → gemini`（跳过已试）；`401` 与 `403` 不换协议，直接报鉴权失败。
- **拉取模型与测试**：带 `id` 调用 `POST /api/v1/channels/models` 拉取并合并已保存渠道的模型列表（已测模型保留状态，新增标为 `untested`）；`POST /api/v1/channels/test` 用固定句子 `Hello, world.` 实测翻译，返回延迟、生效协议与译文示例。新增渠道还没保存时，两个接口都可以不带 `id`、改带草稿 `{ kind, base_url, api_key, protocol, model? }`：校验与保存接口一致，直接请求上游，不落盘、不建渠道、不写 Key，错误信息擦除 Key；草稿拉取返回 `{ok, models}`，管理台保存时把列表一并写进渠道。
- **参数与关闭思考**：默认 `temperature: 0`；`max_tokens` 为 `0` 时按源文估算自动计算（范围 `512–8192`）。开启「关闭思考」后：`openai_responses` 发送 `reasoning.effort: "minimal"`、`gemini` 发送 `thinkingConfig.thinkingBudget: 0`（服务端返回 `400` 时自动去掉该字段重试一次），`anthropic` 不发送 `thinking` 字段。
- **熔断与并发**：每个路由独立维护熔断状态。`429`、`5xx`、超时、网络错误进入「冷却中」，冷却时间从 **5 秒**起每次失败翻倍，最长 **5 分钟**（带 `Retry-After` 时以它为准）；冷却结束后进入半开状态放行 1 个探测请求，成功即恢复。`401`、`403` 或配置错误标记为「失败」，不自动恢复，需修正配置并重新测试通过后重置。云端每条渠道独立并发 **4**。
- **冷启动快通道**（`cold_start_fastlane`，默认开启）：当本地模型排在路由第一位且正在冷启动加载中时，视口内段落（`priority 0`）会先尝试下一个可用云端渠道，其余段落等待本地就绪后推理。

## 缓存、调度与离线提示

- **查找顺序**：用户修订 → 启用且兼容的 `qingyi-pack-v1` 词库包 → 按 `route_order` 顺序的跨网站模型缓存（本地分区按权重修订与提示策略隔离，云端分区按渠道 ID + 模型 + 提示策略隔离，DeepL 为 `cloud:<channel_id>:deepl`）→ 实际推理。若各路由缓存均未命中且开启「换模型时回退命中旧译文」（`cache_fallback_any`，默认开启），可兜底命中同一原文的已有缓存（事件标为 `source_kind: "cache_fallback"`）。
- **近似 LRU 与空闲零写入**：缓存命中仅在内存中记录 `used_seq`，随新条目后台刷盘（间隔 **15 秒**）在同一事务内批量写回；空闲无新条目时不写盘。超出字节上限（默认 **512 MiB**，可在「缓存」页调 `32–16384 MiB`）时按 `used_seq` 从小到大淘汰；进程内 `hot`（8 MiB）与 `decoded`（16 MiB）LRU 上限保持不变。
- **后台标签页**：切走标签页不会取消排队，仅降为低优先级继续完成翻译；优先级更新（`POST /api/v1/translate/priority`）对所有路由排队均生效。
- **管理器离线/更新**：页面提示条会明确显示「mistral 管理器未运行」「尚未与 mistral 配对」或「管理器正在更新重启」，并提供快捷操作入口，不会伪装成普通翻译失败。
- **客户端接口版本**：`/healthz` 与 `POST /api/v1/extension/heartbeat` 返回 `api_version`、`min_client_api_version`；heartbeat 另返回 `routes` 路由摘要供客户端只读展示。
- **输入上限与能力发现**：`/api/v1/translate`、`/api/v1/translate/stream`、`/api/v1/translate/lookup`、`/api/v1/revisions` 统一按 Unicode 字符计数，上限为单段 **8000** 字符、单次 **256** 段、总计 **64000** 字符（`/api/v1/capabilities` 的 `limits` 字段公开同一组值）。
- **常用错误码**：`translation_input_empty`、`translation_too_many_segments`、`translation_segment_too_long`、`translation_total_too_long`、`invalid_stream_id`、`invalid_segment_index`、`duplicate_segment_index`、`stream_id_conflict`（409）、`invalid_translation`、`deployment_unknown`（404）、`local_route_disabled`（503）、`pairing_not_found`（404）、`pairing_not_pending`（409）、`payload_too_large`（413）、`rate_limited`（429）、`too_many_pending_pairings`（429）。
- **安全与配对校验**：`browser_extension` 配对必须携带严格校验的 `chrome-extension://` Origin；`t3_powertools` 禁止携带 Origin。待审批配对单最多 32 条并按客户端和全局限流；使用客户端令牌调用 `/api/v1/status` 或 `/api/v1/events` 不会返回 `pending_pairings`。`POST /api/v1/manager/show` 可选接收 `{ "route": "<管理台路由名>" }`（仅接受管理台既有路由）。
- **流式与重试提示**：`/api/v1/translate/stream` 同批与在途相同原文自动去重并分发结果；`stream_id` 与 `tab_id` 均绑定调用方身份，标签页被新会话顶掉时推送 `{"type":"cancelled","reason":"superseded"}` 事件；段错误事件带 `route_id` 与 `retry_after_seconds`；`/api/v1/translate` 全失败返回 503 时带 `Retry-After` 头。`/api/v1/events` SSE 仅在内容变化时推送完整快照，空闲每 15 秒发送 `: ping` 并带 `X-Accel-Buffering: no`。
