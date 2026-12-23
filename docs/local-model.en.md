# Qingyi Extension, Client Pairing & Multi-Channel Routing Guide

Starting in `0.2.0`, Qingyi and the desktop manager are unified into a single product, [mistral](https://github.com/shusfun/mistral), with `mistral` as a required component. Local clients such as **T3 PowerTools** can also connect through the same pairing workflow (Chinese guide: [说明](local-model.md)).

## Load, Pairing & Automatic Reload

### Browser Extension (`browser_extension`)

1. Install and launch `mistral`. It automatically extracts the bundled extension to:
   - Windows: `%LOCALAPPDATA%\mistral\extension`
   - macOS: `~/Library/Application Support/mistral/extension`
2. Enable **Developer mode** in Chrome, Edge, or ego extensions page and click **Load unpacked** on that directory once. The bundled public `manifest-key.txt` keeps the extension ID stable.
3. Click **Pair with mistral** in Qingyi Settings, verify the 6-digit code in the `mistral` desktop window, and click **Allow**. Pairing tokens are stored only in `chrome.storage.local` and DPAPI/Keychain—never written into the unpacked directory.
4. Whenever `mistral` updates (via installer or signed Wails self-update), it atomically updates the extension directory and triggers `chrome.runtime.reload()`.

### T3 PowerTools (`t3_powertools`)

1. T3 PowerTools calls `POST /api/v1/extension/pair/request` over loopback HTTP (default `http://127.0.0.1:19820`, without an `Origin` header), passing `client_type: "t3_powertools"`, a persistent `client_id` matching `^[a-z0-9-]{8,64}$`, `client_label`, and `version`.
2. Verify the 6-digit code in the `mistral` desktop window and click **Allow**. The client polls `GET /api/v1/extension/pair/poll` to receive its own Bearer token.
3. Presence (`last_seen_at`, `reported_version`) is tracked per client purely in memory with no disk writes. Individual clients can be revoked anytime in **API & Diagnostics**.

## Ordered Multi-Channel Routing & Protocols

The local model and any cloud channels form a single ordered route table (`route_order`). In **Channels**, drag rows or use the arrow buttons to reorder, and use the switch to enable or disable a route (disabled channels keep their slot and are skipped). Each paragraph tries routes in order and falls over automatically when one is unavailable.

| Protocol value | UI label | Translation endpoint | Auth header | Model list endpoint |
| --- | --- | --- | --- | --- |
| `openai_chat` | `OpenAI Chat` | `POST {base}/v1/chat/completions` | `Authorization: Bearer` | `GET {base}/v1/models` |
| `openai_responses` | `OpenAI Responses` | `POST {base}/v1/responses` | `Authorization: Bearer` | `GET {base}/v1/models` |
| `anthropic` | `Anthropic` | `POST {base}/v1/messages` (`anthropic-version: 2023-06-01`) | `x-api-key` | `GET {base}/v1/models` |
| `gemini` | `Gemini` | `POST {base}/v1beta/models/{model}:generateContent` | `x-goog-api-key` | `GET {base}/v1beta/models` (filtered to `generateContent`) |
| `auto` | `Auto-detect` | Uses the detected protocol from above | Same as selected protocol | Tries protocol list endpoints in order |
| DeepL (`kind: "deepl"`) | `DeepL` | `POST https://api.deepl.com/v2/translate` (defaults to `api-free.deepl.com` for `:fx` keys) | `Authorization: DeepL-Auth-Key` | Not supported |

- **Base URL normalization**: Only `https://` is accepted (`http://` is allowed for loopback hosts `127.0.0.1`, `localhost`, and `[::1]`). Trailing `/`, `/v1`, `/v1beta`, and endpoint suffixes (`/chat/completions`, `/responses`, `/messages`) are stripped automatically. Example: `https://api.example.com`.
- **Auto-detection**: Reuses `detected[model]` when present; otherwise guesses by model name (`claude*` → `anthropic`, `gemini*` → `gemini`, others → `openai_chat`). On `404`, `405`, or `400` responses mentioning `unsupported`, `not found`, `unknown model`, and similar hints, it tries `openai_chat → openai_responses → anthropic → gemini` (skipping tried protocols). `401` and `403` never switch protocols.
- **Fetching models & testing**: With an `id`, `POST /api/v1/channels/models` fetches and merges a saved channel's model list (preserving existing test statuses and marking new models `untested`). `POST /api/v1/channels/test` translates `Hello, world.` and reports latency, effective protocol, and sample output. Before a new channel is saved, both accept a draft instead of an `id`: `{ kind, base_url, api_key, protocol, model? }`. Drafts are validated like a save, sent straight to the service, and never stored (no channel, no key on disk); errors never contain the key. A draft fetch returns `{ok, models}`, and the manager writes that list into the channel when it is saved.
- **Parameters & thinking toggle**: Default `temperature` is `0`; `max_tokens: 0` sizes output automatically from source length (`512–8192`). With **Turn off thinking** enabled, `openai_responses` sends `reasoning.effort: "minimal"` and `gemini` sends `thinkingConfig.thinkingBudget: 0` (retrying once without the field on `400`), while `anthropic` omits `thinking`.
- **Circuit breaker & concurrency**: Each route tracks its own breaker state. `429`, `5xx`, timeouts, and network errors enter cooldown starting at **5 seconds** and doubling up to **5 minutes** (honoring `Retry-After`). After cooldown, one half-open probe request is allowed; success restores the route. `401`, `403`, and configuration errors mark the route as failed until you fix the config and re-test. Each cloud channel runs with its own concurrency limit of **4**.
- **Cold-start fast lane** (`cold_start_fastlane`, enabled by default): When the local model is first in the route and still loading, viewport paragraphs (`priority 0`) try the next available cloud route first while remaining paragraphs wait for the local model.

## Cache, Scheduling & Offline Notices

- **Lookup order**: User revisions → enabled `qingyi-pack-v1` dictionary packs → cross-site SQLite model cache in `route_order` (local scope keyed by weight revision + prompt policy; cloud scope keyed by channel ID + model + prompt policy, or `cloud:<channel_id>:deepl` for DeepL) → live inference. When no active route hits and **Reuse translations from other models** (`cache_fallback_any`, default on) is enabled, any cached entry for the same source text is returned with `source_kind: "cache_fallback"`.
- **Approximate LRU & idle zero-write**: Cache hits record `used_seq` in memory and flush in the same transaction as pending writes (**15-second** interval); idle cycles with no new entries perform zero disk writes. Over budget (default **512 MiB**, configurable `32–16384 MiB` in **Cache**), blocks are evicted by lowest `used_seq`. In-process `hot` (**8 MiB**) and `decoded` (**16 MiB**) LRU caps stay unchanged.
- **Background tabs**: Switching tabs lowers priority instead of cancelling queued segments; `POST /api/v1/translate/priority` updates queue priority across all routes.
- **Offline / update notices**: In-page banners explicitly report **mistral Manager Not Running**, **Manager Not Paired Yet**, or **mistral Manager Updating** rather than masking them as generic translation errors.
- **Client API versioning**: `/healthz` and `POST /api/v1/extension/heartbeat` expose `api_version` and `min_client_api_version`; heartbeat also returns a read-only `routes` summary for connected clients.
- **Input limits & capabilities**: `/api/v1/translate`, `/api/v1/translate/stream`, `/api/v1/translate/lookup`, and `/api/v1/revisions` share one Unicode-character limit: **8000** chars per segment, **256** segments per request, and **64000** total chars (exposed via `limits` in `GET /api/v1/capabilities`).
- **Common error codes**: `translation_input_empty`, `translation_too_many_segments`, `translation_segment_too_long`, `translation_total_too_long`, `invalid_stream_id`, `invalid_segment_index`, `duplicate_segment_index`, `stream_id_conflict` (409), `invalid_translation`, `deployment_unknown` (404), `local_route_disabled` (503), `pairing_not_found` (404), `pairing_not_pending` (409), `payload_too_large` (413), `rate_limited` (429), `too_many_pending_pairings` (429).
- **Security & pairing validation**: `browser_extension` pairing requires a strict `chrome-extension://` Origin header; `t3_powertools` must omit Origin. Pending pairing tickets are capped at 32 with per-client and global rate limits; client tokens calling `/api/v1/status` or `/api/v1/events` do not receive `pending_pairings`. `POST /api/v1/manager/show` accepts an optional `{ "route": "<route>" }` restricted to existing manager routes.
- **Streaming & retry hints**: `/api/v1/translate/stream` deduplicates identical sources within a batch and across concurrent in-flight requests; `stream_id` and `tab_id` are bound to caller identity, superseded tabs emit `{"type":"cancelled","reason":"superseded"}`, segment error events include `route_id` and `retry_after_seconds`, and full-failure 503 responses from `/api/v1/translate` include `Retry-After`. `/api/v1/events` pushes full snapshots only on change, sends `: ping` every 15s when idle, and sets `X-Accel-Buffering: no`.
