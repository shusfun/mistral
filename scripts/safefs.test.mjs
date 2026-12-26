import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ENV_SANDBOX_ROOT, safeRename, safeRm, safeUnlink } from "./safefs.mjs";

test("node test sandbox redirects user and temp dirs", () => {
  const root = process.env[ENV_SANDBOX_ROOT];
  assert.ok(root && path.isAbsolute(root));
  for (const k of [
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "TMP",
    "TEMP",
    "TMPDIR",
  ]) {
    const v = process.env[k];
    assert.ok(v, `${k} must be set`);
    const rel = path.relative(root, v);
    assert.ok(!rel.startsWith(".."), `${k}=${v} must be inside ${root}`);
  }
});

test("node safefs blocks outside sandbox, trash, and missing root", async () => {
  const root = process.env[ENV_SANDBOX_ROOT];
  const probeDir = path.join(
    path.dirname(root),
    `sandbox-gate-probe-${crypto.randomBytes(8).toString("hex")}`,
  );
  const probeFile = path.join(probeDir, "x");
  assert.equal(fs.existsSync(probeDir), false);

  await assert.rejects(() => safeRm(probeDir, { recursive: true, force: true }), /临时根之外/);
  await assert.rejects(() => safeUnlink(probeFile), /临时根之外/);
  await assert.rejects(
    () => safeRename(path.join(os.tmpdir(), "a"), probeFile),
    /临时根之外/,
  );
  await assert.rejects(() => safeRm("\\\\?\\C:\\fake\\a"), /不安全路径/);
  await assert.rejects(() => safeRm(path.join(root, ".Trash", "a")), /回收站/);
  await assert.rejects(() => safeRm(path.join(root, ".local", "share", "Trash", "a")), /回收站/);
  assert.equal(fs.existsSync(probeDir), false);

  const saved = process.env[ENV_SANDBOX_ROOT];
  delete process.env[ENV_SANDBOX_ROOT];
  try {
    await assert.rejects(() => safeUnlink(path.join(root, "tmp", "x")), /测试未经沙箱入口启动/);
  } finally {
    process.env[ENV_SANDBOX_ROOT] = saved;
  }
});
