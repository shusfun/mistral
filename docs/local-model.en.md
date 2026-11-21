# Qingyi Extension & mistral Manager Guide

Starting in `0.2.0`, Qingyi and the desktop manager are unified into a single product, [mistral](https://github.com/shusfun/mistral), with `mistral` as a required component.

## One-Time Unpacked Load & Automatic Reload

1. Install and launch `mistral`. It automatically extracts the bundled extension to:
   - Windows: `%LOCALAPPDATA%\mistral\extension`
   - macOS: `~/Library/Application Support/mistral/extension`
2. Enable **Developer mode** in Chrome, Edge, or ego extensions page and click **Load unpacked** on that directory once.
3. Click **Pair with mistral** in Qingyi Settings and approve the 6-digit request in the `mistral` desktop window. Pairing tokens are stored only in `chrome.storage.local` and DPAPI/Keychain—never written into the unpacked directory.
4. Whenever `mistral` updates (via installer or signed Wails self-update), it atomically updates the extension directory and triggers `chrome.runtime.reload()`.

## Routing, Cache & Scheduling

- **Lookup order**: User revisions → enabled `qingyi-pack-v1` dictionary packs → cross-site SQLite model cache (local partition keyed strictly by weight revision + prompt policy) → live inference.
- **Cold-start fast path**: On lookup miss, `mistral` starts warming the local model immediately. In **Local First** mode with cloud configured, viewport paragraphs translate via cloud while weights load, and remaining paragraphs switch to local inference once ready.
- **Background tabs**: Switching tabs lowers priority instead of cancelling queued segments.
