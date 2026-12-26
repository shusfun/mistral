# Using mistral & Qingyi

Download the installer for your platform from the [latest release](https://github.com/shusfun/mistral/releases/latest):

| System | Installer |
| --- | --- |
| Windows x64 | `mistral-windows-x64-setup.exe` |
| Intel Mac | `mistral-macos-x64.dmg` |
| Apple Silicon Mac | `mistral-macos-arm64.dmg` |

Closing the window hides `mistral` to the system tray; clicking **Quit** in **Updates & Settings** (or quitting from the tray) stops all running engines and exits the manager.

## 1. Configure Local Models & Cloud Channels

1. Launch `mistral` (browser console also available at `http://127.0.0.1:19820/manage`).
2. **Local inference**: In **Models & Runtime** or **Deployments**, select `HY-MT1.5-1.8B-Q4_K_M.gguf` (about 1.1 GiB) and click **Deploy & Start** (**Deploy & Restart** when running). `mistral` downloads the matching CUDA 12.x, Metal, or CPU runtime and recommends `Sequences` concurrency based on VRAM headroom.
3. **Cloud channels (optional)**: Open **Channels** in the sidebar and click **Add channel**:
   - Enter a **Name**, choose **Type** (**LLM** or **DeepL**), enter the **Service address** (for example `https://api.example.com` or `https://api-free.deepl.com`; only `https://` is accepted except `http://` on loopback hosts, and `/v1` or endpoint suffixes are optional), and provide an **API Key** (encrypted via OS DPAPI / Keychain and never returned in plaintext).
   - For LLM channels, select a **Protocol** (**Auto-detect**, `OpenAI Chat`, `OpenAI Responses`, `Anthropic`, or `Gemini`). Type a model ID directly, or fill in the service address and API key to auto-fetch the model list without saving first (you can also click **Fetch models** / **Refresh list** manually).
   - Under **Advanced**, toggle **Turn off thinking** (enabled by default; automatically retries without it if rejected) and set **Max output tokens** (`0` sizes it from the paragraph length, range `0–65536`).
   - Click **Test** to run a live translation check (`Hello, world.`) without saving first, in both add and edit modes, and view latency, effective protocol, and output.
4. **Route order**: Back in **Channels**, drag rows or use the up/down arrow buttons in **Route order** to prioritize the local model and cloud channels. Use the switches to enable or disable routes (disabled channels keep their position and are skipped). When the local model is first, toggle **Cold-start fast lane** as needed. Each cloud channel runs with concurrency **4**; `429`, `5xx`, timeouts, and network errors trigger cooldown (5 seconds doubling up to 5 minutes), while `401`, `403`, or config errors mark the channel failed until fixed and re-tested.

## 2. Pair the Bundled Qingyi Extension & T3 PowerTools

On startup, `mistral` writes the bundled Qingyi extension into a stable user folder (`%LOCALAPPDATA%\mistral\extension` on Windows, `~/Library/Application Support/mistral/extension` on macOS):

1. **Browser extension**: Click **Open extension folder** (**Open folder** once clients exist) in **API & Diagnostics**. Enable **Developer mode** on `chrome://extensions` (Chrome, Edge, or ego) and click **Load unpacked** once on that folder. In Qingyi Settings, click **Pair with mistral**, verify the 6-digit code in the `mistral` window, and click **Allow**. Future `mistral` updates refresh the unpacked folder and trigger `chrome.runtime.reload()`.
2. **T3 PowerTools**: Start pairing from T3 PowerTools (direct loopback HTTP without an `Origin` header), verify the 6-digit code in the `mistral` window, and click **Allow**.
3. **Manage clients**: View each client's online status and version under **Connected clients** in **API & Diagnostics**, and revoke individual clients anytime.

## 3. Translation Pipeline, Cache, Packs & Data

- **Batch lookup + streaming**: Pages run a single batch lookup against SQLite (User Revisions → Dictionary Packs → Cross-Site Model Cache in `route_order`). Misses follow your route order; when the local model is first with **Cold-start fast lane** enabled, viewport paragraphs use the next available cloud route during cold start while remaining paragraphs stream from the local model once ready. Background tabs continue at lower priority without cancelling.
- **Cache management**: In **Cache**, inspect total size, entries, and hit rates per route/model (hit counts reset when `mistral` restarts). Clear individual scopes or use **Clear all** (which also compacts the database). Toggle **Reuse translations from other models** (default on) and set **Cache limit** (default **512 MiB**, `32–16384 MiB`; least recently used model translations are evicted first while dictionaries and revisions are never evicted).
- **Dictionary packs & revisions**: In **API & Diagnostics**, click **Import Pack (.jsonl / .gz)** to load `qingyi-pack-v1` packs (with incremental updates and rollback to the previous snapshot), and manage the last 20 revisions per key.
- **Idle unload, usage & storage**: Models stop after **30 idle minutes** by default, returning GPU memory. Persistent data lives in `%APPDATA%\mistral` or `~/Library/Application Support/mistral`. **Updates & Settings** shows **Cloud usage today** (kept for 60 days) with **Reset counters**—there is no daily request or token cap. Legacy browser OPFS caches can be cleared in extension Diagnostics, and old `mistral-gui` folders can be removed from **Updates & Settings**. The Windows installer removes a legacy `mistral-gui` program and takes over its shortcuts while keeping its data folder.

## 4. Translation Workbench

- **Manual text translation**: Typing or pasting text does not trigger automatic requests. Click **Translate** or press `Ctrl+Enter` (`Cmd+Enter` on macOS) to start streaming translation. `Enter` and `Shift+Enter` insert newlines; `Esc` cancels an ongoing translation without clearing the source text.
- **Streaming & per-segment retry**: Cache and dictionary hits appear first, followed by remaining segments as they finish. If one segment fails, an inline error with **Retry** is shown for that segment without affecting the others. Editing the source text dims the previous translation with a prompt to update; when you translate again, unchanged segments stay intact without flashing.
- **Instant image & screenshot translation**: Pasting, dropping, selecting an image, or capturing a screenshot starts OCR and translation automatically under any routing mode. If local OCR is missing, an inline banner below the toolbar provides an **Install OCR** button. Cloud confirmation for OCR text is asked at most once per page load and kept in memory only.
- **Swap, limits & recent history**: When detected, the source label updates to `Auto (<language>)`, and the swap button moves the translation back to the input pane. The footer displays segment and character counts (showing the limit at 80% usage and blocking submission in red without truncating input when exceeded). **Recent** keeps the last 5 translations in memory only and clears on reload.
