export interface LegacyCacheStatus {
  hasOpfsCache: boolean;
  opfsBytes: number;
  legacyStorageKeys: string[];
}

const LEGACY_STORAGE_KEYS = [
  "settings.v3",
  "usage.v1",
  "migration.legacy",
  "migration.result",
  "sync.status",
  "pack.source",
];

export async function inspectLegacyBrowserCache(): Promise<LegacyCacheStatus> {
  let hasOpfsCache = false;
  let opfsBytes = 0;
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      const cacheDir = await root.getDirectoryHandle(".qingyi-cache-v3");
      hasOpfsCache = true;
      for await (const [, handle] of (cacheDir as any).entries()) {
        if (handle.kind === "file") {
          const f = await handle.getFile();
          opfsBytes += f.size || 0;
        }
      }
    }
  } catch {
    // directory does not exist or unsupported
  }

  let legacyStorageKeys: string[] = [];
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const stored = await chrome.storage.local.get(LEGACY_STORAGE_KEYS);
      legacyStorageKeys = LEGACY_STORAGE_KEYS.filter(
        (k) => stored[k] !== undefined,
      );
    }
  } catch {
    // ignore
  }

  return { hasOpfsCache, opfsBytes, legacyStorageKeys };
}

export async function clearLegacyBrowserCache(): Promise<{
  removedOpfs: boolean;
  removedKeys: number;
}> {
  let removedOpfs = false;
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(".qingyi-cache-v3", { recursive: true });
      removedOpfs = true;
    }
  } catch {
    // already absent
  }

  let removedKeys = 0;
  try {
    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      const stored = await chrome.storage.local.get(LEGACY_STORAGE_KEYS);
      const present = LEGACY_STORAGE_KEYS.filter(
        (k) => stored[k] !== undefined,
      );
      if (present.length > 0) {
        await chrome.storage.local.remove(present);
        removedKeys = present.length;
      }
    }
  } catch {
    // ignore
  }

  return { removedOpfs, removedKeys };
}
