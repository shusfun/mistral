import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(repoRoot, "berth", "berth-plugin.json");

test("berth-plugin.json matches O6-H design section 2", () => {
  const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(m.schema, 1);
  assert.equal(m.id, "mistral");
  assert.ok(Array.isArray(m.permissions));
  assert.ok(m.permissions.includes("services:run"));
  assert.ok(m.permissions.includes("legacy:adopt"));
  assert.deepEqual(m.secrets, [
    "data/secrets.json",
    "data/secrets.json.bak",
    "data/secrets.json.*.tmp",
    "data/secrets.json.unreadable-*",
    "data/plugin-manage.key",
    "data/plugin-manage.key.*.tmp",
  ]);
  assert.ok(!m.summary.includes("mistral.rs"), "summary must not expose internal engine jargon");

  assert.ok(Array.isArray(m.services) && m.services.length === 1);
  const svc = m.services[0];
  assert.equal(svc.name, "infer");
  assert.deepEqual(svc.port, { policy: "fixed", preferred: 19820 });
  assert.equal(svc.health.http, "/healthz");
  assert.equal(svc.health.wake_timeout_s, 90);
  assert.equal(svc.idle.policy, "sleep_when_idle");
  assert.equal(svc.idle.idle_after_s, 900);
  assert.equal(svc.idle.wake_on_connect, true);
  assert.equal(svc.idle.max_conns, 64);
  assert.equal(svc.idle_signal, "proxy_traffic");

  const extFlagIdx = svc.command.indexOf("--extension-dir");
  assert.ok(extFlagIdx >= 0, "service command must include --extension-dir");
  assert.equal(svc.command[extFlagIdx + 1], "{work_dir}/extension");

  assert.ok(m.legacy && typeof m.legacy === "object");
  const raw = fs.readFileSync(manifestPath, "utf8");
  assert.ok(!raw.includes("{home}"), "legacy manifest must not use {home} placeholder");
  assert.deepEqual(m.legacy.install_dir, {
    os: "windows",
    registry: "Software\\mistral",
    value: "InstallDir",
    default: "{localappdata}/Programs/mistral",
  });
  assert.equal(m.legacy.data.length, 2);
  assert.ok(!m.legacy.data.some((d) => d.os === "linux"), "legacy.data must match platforms (windows, darwin)");
  for (const item of m.legacy.data) {
    assert.equal(item.into, "data");
    assert.equal(item.lock, "instance.lock");
    assert.deepEqual(item.skip, ["updates"]);
    assert.ok(!item.into.includes("/") && !item.into.includes(".."));
  }
  assert.equal(m.legacy.links.length, 2);
  for (const link of m.legacy.links) {
    assert.equal(link.into, "extension");
  }
  assert.equal(m.legacy.processes.length, 2);
  const winProc = m.legacy.processes.find((p) => p.os === "windows");
  const macProc = m.legacy.processes.find((p) => p.os === "darwin");
  assert.equal(winProc.path_prefix, "{install_dir}");
  assert.deepEqual(winProc.quit_args, ["--quit", "--data-dir", "{legacy_data}"]);
  assert.equal(macProc.path_prefix, "/Applications/mistral.app");
  assert.deepEqual(macProc.quit_args, ["--quit", "--data-dir", "{legacy_data}"]);
  assert.deepEqual(m.legacy.retire.windows.run_values, [
    { name: "mistral", expect_prefix: "{install_dir}" },
  ]);
  assert.deepEqual(m.legacy.retire.windows.files, [
    "{programs}/mistral",
    "{desktop}/mistral.lnk",
  ]);
  assert.deepEqual(m.legacy.retire.windows.dirs, ["{install_dir}"]);
  assert.deepEqual(m.legacy.retire.windows.registry_keys, [
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\mistral",
    "Software\\mistral",
  ]);
  assert.deepEqual(m.legacy.retire.darwin.launch_agents, ["com.shusfun.mistral"]);
  assert.deepEqual(m.legacy.retire.darwin.dirs, ["/Applications/mistral.app"]);
});
