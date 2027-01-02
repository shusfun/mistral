import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(repoRoot, "berth", "berth-plugin.json");

const VALID_RISKS = new Set(["local_read", "credential_read", "egress_read", "local_action", "mutation"]);
const VALID_POLICIES = new Set(["auto", "once_per_plugin", "always"]);

test("berth-plugin.json matches Berth native plugin contract", () => {
  const raw = fs.readFileSync(manifestPath, "utf8");
  const m = JSON.parse(raw);

  assert.equal(m.schema, 1);
  assert.equal(m.id, "mistral");
  assert.equal(m.ui, "native");
  assert.equal(m.namespace, "mistral");
  assert.equal(m.capability, "mistral");
  assert.equal(m.entry, "dist/ui/index.mjs");
  assert.equal(m.style_entry, "dist/ui/style.css");
  assert.deepEqual(m.slots, ["workspace.view"]);
  assert.deepEqual(m.provides, ["workbench"]);
  assert.equal(m.page, undefined, "native plugin must not declare legacy sandbox page");

  assert.ok(Array.isArray(m.permissions));
  assert.ok(m.permissions.includes("sidecar:invoke"));
  assert.ok(m.permissions.includes("services:run"));
  assert.ok(m.permissions.includes("files:pick"));
  assert.ok(m.permissions.includes("files:stage"));
  assert.ok(!m.permissions.includes("legacy:adopt"), "standalone legacy:adopt permission must be removed");
  assert.deepEqual(m.files_stage, {
    max_file_mb: 256,
    allowed_extensions: [".png", ".jpg", ".jpeg", ".webp", ".jsonl", ".gz", ".jsonl.gz"],
  });
  assert.deepEqual(m.secrets, [
    "data/secrets.json",
    "data/secrets.json.bak",
    "data/secrets.json.*.tmp",
    "data/secrets.json.unreadable-*",
  ]);
  assert.ok(!m.summary.includes("mistral.rs"), "summary must not expose internal engine jargon");

  // Disclosures checks aligned with Berth internal/pluginmanifest/disclosures.go
  assert.ok(m.disclosures && Array.isArray(m.disclosures.network_egress) && m.disclosures.network_egress.length > 0);
  assert.ok(Array.isArray(m.disclosures.data_egress) && m.disclosures.data_egress.length > 0);
  for (const eg of m.disclosures.network_egress) {
    if (eg.target_kind === "fixed") {
      assert.ok(Array.isArray(eg.hosts) && eg.hosts.length > 0);
      const sorted = [...new Set(eg.hosts)].sort();
      assert.deepEqual(eg.hosts, sorted, "fixed egress hosts must be sorted and unique");
      for (const h of eg.hosts) {
        assert.equal(h, h.toLowerCase());
        assert.ok(!h.includes("*"));
      }
    } else if (eg.target_kind === "user_configured") {
      assert.deepEqual(eg.hosts, []);
    } else {
      assert.fail(`unexpected target_kind: ${eg.target_kind}`);
    }
  }

  // Sidecar checks aligned with Berth internal/pluginmanifest/sidecar_meta.go
  assert.equal(typeof m.sidecar.command, "string");
  assert.equal(m.sidecar.command, "bin/mistral-berth-sidecar");
  assert.deepEqual(m.sidecar.args, ["--data-dir", "{work_dir}/data"]);
  assert.equal(m.sidecar.mode, "daemon");
  assert.ok(m.sidecar.timeout_sec >= 210);
  assert.ok(Array.isArray(m.sidecar.methods) && m.sidecar.methods.length > 0);
  assert.ok(Array.isArray(m.sidecar.read_methods) && m.sidecar.read_methods.length > 0);
  assert.ok(!m.sidecar.methods.includes("mistral.open_manage"), "legacy browser-jump method must be removed");
  assert.ok(m.sidecar.methods.includes("mistral.translate.stream"));
  assert.ok(m.sidecar.methods.includes("mistral.models.import"));
  assert.ok(m.sidecar.methods.includes("mistral.packs.import"));

  const methodSet = new Set(m.sidecar.methods);
  const readSet = new Set(m.sidecar.read_methods);
  assert.equal(methodSet.size, m.sidecar.methods.length, "sidecar.methods must not have duplicates");
  assert.equal(readSet.size, m.sidecar.read_methods.length, "sidecar.read_methods must not have duplicates");

  assert.ok(!readSet.has("mistral.token.get"), "mistral.token.get must not be auto-approved in read_methods");
  assert.equal(m.sidecar.method_meta["mistral.token.get"]?.risk, "local_action");
  assert.equal(m.sidecar.method_meta["mistral.token.get"]?.confirm_policy, "always");

  for (const rm of readSet) {
    assert.ok(methodSet.has(rm), `read_method ${rm} must be listed in methods`);
  }
  assert.ok(m.sidecar.method_meta && typeof m.sidecar.method_meta === "object");
  for (const method of methodSet) {
    const meta = m.sidecar.method_meta[method];
    assert.ok(meta, `missing method_meta for ${method}`);
    assert.ok(typeof meta.title === "string" && meta.title.length >= 1 && meta.title.length <= 80);
    assert.ok(typeof meta.consequence === "string" && meta.consequence.length >= 1 && meta.consequence.length <= 240);
    assert.ok(VALID_RISKS.has(meta.risk), `invalid risk for ${method}: ${meta.risk}`);
    assert.ok(VALID_POLICIES.has(meta.confirm_policy), `invalid confirm_policy for ${method}: ${meta.confirm_policy}`);
    if (readSet.has(method)) {
      assert.equal(meta.risk, "local_read", `read_method ${method} must have risk=local_read`);
      assert.equal(meta.confirm_policy, "auto", `read_method ${method} must have confirm_policy=auto`);
    } else if (meta.risk === "local_read") {
      assert.fail(`local_read method ${method} must be listed in read_methods`);
    } else if (meta.risk === "mutation") {
      assert.equal(meta.confirm_policy, "always", `mutation method ${method} must have confirm_policy=always`);
    }
  }
  for (const metaKey of Object.keys(m.sidecar.method_meta)) {
    assert.ok(methodSet.has(metaKey), `extra method_meta key ${metaKey} not in methods`);
  }

  // Managed service checks: always_on so native UI can always invoke sidecar without sleeping service
  assert.ok(Array.isArray(m.services) && m.services.length === 1);
  const svc = m.services[0];
  assert.equal(svc.name, "infer");
  assert.deepEqual(svc.port, { policy: "fixed", preferred: 19820 });
  assert.equal(svc.health.http, "/healthz");
  assert.equal(svc.idle.policy, "always_on");
  assert.equal(svc.idle_signal, undefined);

  assert.ok(!svc.command.includes("--plugin-mode"), "service command must not carry legacy --plugin-mode flag");
  assert.ok(!svc.command.includes("--no-open"), "service command must not carry legacy --no-open flag");

  const extFlagIdx = svc.command.indexOf("--extension-dir");
  assert.ok(extFlagIdx >= 0, "service command must include --extension-dir");
  assert.equal(svc.command[extFlagIdx + 1], "{work_dir}/extension");

  assert.equal(m.legacy, undefined, "legacy standalone adoption block must be removed");
});
