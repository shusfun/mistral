import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENV_SANDBOX_ROOT, SANDBOX_PREFIX, removeSandboxRootSync } from "./safefs.mjs";

const CLEARED_ACCOUNT_VARS = [
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "UPDATE_SIGNING_KEY",
  "UPDATE_PUBLIC_KEY",
];

function preserveCaches(origHome) {
  for (const key of ["GOCACHE", "GOMODCACHE", "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "CARGO_TARGET_DIR"]) {
    const val = process.env[key];
    if (val) {
      process.env[key] = path.resolve(val);
    }
  }
  if (!process.env.CARGO_HOME && origHome) {
    process.env.CARGO_HOME = path.join(origHome, ".cargo");
  }
  if (!process.env.RUSTUP_HOME && origHome) {
    process.env.RUSTUP_HOME = path.join(origHome, ".rustup");
  }
}

function initSandbox() {
  if (process.env[ENV_SANDBOX_ROOT]) {
    return process.env[ENV_SANDBOX_ROOT];
  }
  const origTmp = os.tmpdir();
  const origHome = os.homedir();
  preserveCaches(origHome);

  const suffix = crypto.randomBytes(8).toString("hex");
  const rawRoot = path.join(origTmp, `${SANDBOX_PREFIX}${process.pid}-${suffix}`);
  fs.mkdirSync(rawRoot, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(rawRoot);

  const dirs = {
    APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"),
    USERPROFILE: path.join(root, "userprofile"),
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "xdg", "config"),
    XDG_DATA_HOME: path.join(root, "xdg", "data"),
    XDG_CACHE_HOME: path.join(root, "xdg", "cache"),
    XDG_STATE_HOME: path.join(root, "xdg", "state"),
    XDG_RUNTIME_DIR: path.join(root, "xdg", "runtime"),
    TMP: path.join(root, "tmp"),
    TEMP: path.join(root, "tmp"),
    TMPDIR: path.join(root, "tmp"),
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  process.env[ENV_SANDBOX_ROOT] = root;
  for (const [k, v] of Object.entries(dirs)) {
    process.env[k] = v;
  }
  if (process.platform === "win32") {
    const parsed = path.parse(dirs.USERPROFILE);
    const drive = parsed.root.replace(/[\\/]+$/, "");
    process.env.HOMEDRIVE = drive;
    process.env.HOMEPATH = dirs.USERPROFILE.slice(drive.length);
  }
  for (const k of CLEARED_ACCOUNT_VARS) {
    delete process.env[k];
  }
  process.once("exit", () => {
    try {
      removeSandboxRootSync(root);
    } catch {
      // Best-effort exit cleanup; never throw during process teardown.
    }
  });
  return root;
}

export const SANDBOX_ROOT = initSandbox();
