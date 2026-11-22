# Using mistral & Qingyi

Download the installer for your platform from the [latest release](https://github.com/shusfun/mistral/releases/latest):

| System | Installer |
| --- | --- |
| Windows x64 | `mistral-windows-x64-setup.exe` |
| Intel Mac | `mistral-macos-x64.dmg` |
| Apple Silicon Mac | `mistral-macos-arm64.dmg` |

Closing the window hides `mistral` to the system tray; choosing **Quit** stops all running engines and exits the manager.

## 1. Configure Local Model or Cloud Service

1. Launch `mistral` (browser console also available at `http://127.0.0.1:19820/manage`).
2. **Local inference**: In **Models** or **Deployments**, select `HY-MT1.5-1.8B-Q4_K_M.gguf` and click **Deploy and start**. `mistral` downloads the matching CUDA 12.x, Metal, or CPU runtime and recommends `Sequences` concurrency based on VRAM headroom.
3. **Cloud fallback (optional)**: In **Settings**, configure an OpenAI-compatible Chat endpoint or DeepL API key (encrypted via OS DPAPI / Keychain), choose **Local First**, **Local Only**, or **Cloud Only**, and set optional daily request/token caps.

## 2. Load & Pair the Bundled Qingyi Extension

On startup, `mistral` writes the bundled Qingyi extension into a stable user folder (`%LOCALAPPDATA%\mistral\extension` on Windows, `~/Library/Application Support/mistral/extension` on macOS):

1. Click **Open Extension Folder** in `mistral` Overview or Connection page.
2. Enable **Developer mode** on `chrome://extensions` (Chrome, Edge, or ego) and click **Load unpacked** once on that folder.
3. Open Qingyi Settings, click **Pair with mistral**, and click **Allow Connection** in the `mistral` window. Future `mistral` updates automatically refresh the unpacked folder and trigger `chrome.runtime.reload()`.

## 3. Translation Pipeline, Packs & Data

- **Batch lookup + streaming**: Pages run a single batch lookup against SQLite (User Revisions → Dictionary Packs → Cross-Site Model Cache). Misses wake the local model immediately; in **Local First**, viewport paragraphs use cloud during cold start while remaining paragraphs stream from the local model once ready. Background tabs continue at lower priority without cancelling.
- **Idle unload & storage**: Models stop after **30 idle minutes** by default, returning all GPU memory. Persistent data lives in `%APPDATA%\mistral` or `~/Library/Application Support/mistral`. Legacy browser OPFS caches and old `mistral-gui` folders can be cleaned in one click from Settings. The Windows installer removes a legacy `mistral-gui` program and takes over its shortcuts; its data folder is kept.
