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

- **Base URL normalization**: Only `https://` is accepted (`http://` is allowed for loopback hosts such as `127.0.0.1`, `localhost`, and `[::1]`). Trailing `/`, `/v1`, `/v1beta`, `/models`, known endpoint suffixes (`/chat/completions`, `/responses`, `/messages`), and full Gemini paths (`/v1beta/models/<model>:generateContent`) are stripped automatically. Paths containing an explicit version segment (for example `/v1beta/openai`, `/api/v3`, `/api/paas/v4`) are treated as versioned base URLs so endpoints are appended without adding another `/v1`. Custom DeepL URLs strip query strings and fragments. Example: `https://api.example.com`.
- **Auto-detection**: Reuses `detected[model]` when present; otherwise guesses by model name (`claude*` → `anthropic`, `gemini*` → `gemini`, others → `openai_chat`). On `401`, `403`, `404`, `405`, or `400` responses mentioning `unsupported`, `not found`, and similar hints, it continues trying the remaining protocols (`openai_chat → openai_responses → anthropic → gemini`, skipping tried ones). Model-level errors (such as `unknown model`, `model_not_found`, or `model does not exist`) do not trigger cross-protocol fallback. If all attempts fail, the primary error is picked in order `auth error (401/403) or 400 > 5xx > 404`, `attempts` lists each tried protocol and error, and failed responses omit `protocol`. This rule applies to both `fetchChannelModels` and `callLLMChannelWithProbe`.
- **Fetching models & testing (C2)**: `POST /api/v1/channels/models` and `POST /api/v1/channels/test` accept `{ id?, kind?, protocol?, base_url?, api_key?, model?, params? }` in three modes:
  - **No `id` (draft)**: Validated like a save and sent straight to the upstream service—never persisted, never creates a channel or stores a key, and never counts toward usage.
  - **`id` with no overrides** (override fields are `base_url`, `protocol`, `api_key`, `kind`): Uses the saved configuration. `models` merges and writes back the list (preserving test statuses and marking new models `untested`); `test` writes back test status and detected protocol (at most one disk write per test, skipped when nothing changed, excluded from usage). Before writing back, the server re-checks that the channel still exists and its connection fields (`kind`/`protocol`/`base_url`/key) did not change in flight: deleted returns `404 channel_not_found` without saving; modified discards the result without saving. Only tests for the channel's current model update the breaker.
  - **`id` with overrides**: Overlays the override fields onto the saved channel (omitted or empty `api_key` keeps the saved key), never persists, never updates the breaker, never stores detected protocols, and omits `channel`.
  - **Response shapes**: `models` returns `{ ok, models, channel? }`; `test` returns `{ ok, protocol?, latency_ms, sample?, error?, detail?, attempts?, channel? }`. `channel` is included only when persisted, and failed tests omit `protocol`. All `error`, `detail`, `sample`, and `attempts[].error` values scrub the key, and `detail` keeps up to the first 200 Unicode characters of the upstream error body.
- **Validation & saving**: `params.temperature` allows `0–2` and `params.max_tokens` allows `0–65536` (`0` sizes output automatically within `512–8192`); out-of-range values return `400 invalid_params`. Saved `detected` entries must use valid concrete protocol names (not `auto`), and `models` are deduplicated with statuses restricted to `untested`/`ok`/`failed`. Cloud channels may be saved without a key (health reports `failed` + `cloud_key_required`). Renaming alone does not reset the breaker. Save responses include `ok: true`.
- **Thinking-toggle retry**: With **Turn off thinking** enabled, `openai_responses` sends `reasoning.effort: "minimal"` and `gemini` sends `thinkingConfig.thinkingBudget: 0` (retrying once without the field only when a `400` body explicitly reports that reasoning/thinking parameters are unsupported), while `anthropic` omits `thinking`.
- **Circuit breaker, route health (C3) & error codes (C1)**:
  - Each route tracks its own breaker state: `429`, `5xx`, timeouts, and network errors enter `cooldown` starting at **5 seconds** and doubling once per cooldown cycle up to **5 minutes** (honoring `Retry-After`). Once cooldown elapses without a probe in flight, state reports `half_open` (without `until`) and admits one probe with a lease timeout. `401`/`403` with a key returns `cloud_auth_rejected` (DeepL: `deepl_auth_rejected`), while missing keys report `cloud_key_required`/`deepl_key_required`; unsupported DeepL target languages return `deepl_unsupported_lang`. Permanent failures stay `failed` until fixed and re-tested.
  - The Channels page, Overview page, and extension heartbeat `routes` share the same calculation: `{ state, until?, last_error?, last_error_detail? }` with `state` in `ok`, `cooldown`, `half_open`, `failed`, `disabled` (`until` is present only during `cooldown`). The `local` route maps from real runtime state (ready or startable on demand → `ok`, cooling → `cooldown`/`half_open`, start failure → `failed`, missing runtime or model → `disabled`); channels absent from `route_order` or disabled report `disabled`. Each cloud channel runs with concurrency **4**.
- **Cold-start fast lane** (`cold_start_fastlane`, enabled by default): When the local model is first in the route and still loading, viewport paragraphs (`priority 0`) try the next available cloud route first while remaining paragraphs wait for the local model.

## Cache, Scheduling & Offline Notices

- **Lookup order**: User revisions → enabled `qingyi-pack-v1` dictionary packs → cross-site SQLite model cache in `route_order` (local scope keyed by weight revision + prompt policy; cloud scope keyed by channel ID + model + prompt policy, or `cloud:<channel_id>:deepl` for DeepL) → live inference. When no active route hits and **Reuse translations from other models** (`cache_fallback_any`, default on) is enabled, any cached entry for the same source text is returned with `source_kind: "cache_fallback"`.
- **Approximate LRU & idle zero-write**: Cache hits record `used_seq` in memory and flush in the same transaction as pending writes (**15-second** interval); idle cycles with no new entries perform zero disk writes. Over budget (default **512 MiB**, configurable `32–16384 MiB` in **Cache**), blocks are evicted by lowest `used_seq`. In-process `hot` (**8 MiB**) and `decoded` (**16 MiB**) LRU caps stay unchanged.
- **Background tabs**: Switching tabs lowers priority instead of cancelling queued segments; `POST /api/v1/translate/priority` updates queue priority across all routes.
- **Offline / update notices**: In-page banners explicitly report **mistral Manager Not Running**, **Manager Not Paired Yet**, or **mistral Manager Updating** rather than masking them as generic translation errors.
- **Client API versioning**: `/healthz` and `POST /api/v1/extension/heartbeat` expose `api_version` and `min_client_api_version`; heartbeat also returns a read-only `routes` summary for connected clients.
