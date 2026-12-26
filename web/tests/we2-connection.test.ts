import assert from "node:assert/strict";
import test from "node:test";
import { buildClientTableRows } from "../src/pages/connection/client-table";
import {
  formatIdleExpiry,
  getClientDisplayName,
  getClientStatusPresentation,
  getClientSubtitle,
  humanizeClientEventKind,
  humanizeEndReason,
  humanizeScopes,
  isMigratedUnused,
  tokenMaskHint,
} from "../src/pages/connection/model";
import {
  pairingCodeHint,
  pairingExeDir,
  pairingReauthorizeNote,
  pairingRisk,
  pairingSignerStatusLabel,
} from "../src/pairing-copy";
import type { ClientPairingTicket, ClientView } from "../src/llm-types";

const NOW = Date.parse("2026-12-26T12:00:00Z");

function makeClient(overrides: Partial<ClientView> = {}): ClientView {
  return {
    id: "g_abc123",
    client_type: "t3_powertools",
    client_id: "t3-client-01",
    display_name: "",
    label: "T3 · 工作站",
    client_version: "1.5.0",
    token_hint: "mst_…abcd",
    scopes: ["status", "translate"],
    approved_exe: "C:\\Apps\\t3.exe",
    approved_signer: "Example Corp",
    approved_signer_valid: true,
    approved_parent: "explorer.exe",
    first_authorized_at: "2026-12-20T12:00:00Z",
    last_reauthorized_at: null,
    reauthorize_count: 0,
    last_used_at: "2026-12-26T10:00:00Z",
    last_used_exe: "C:\\Apps\\t3.exe",
    expires_policy: "idle:90d",
    expires_at: "2027-03-26T12:00:00Z",
    status: "active",
    ended_at: null,
    end_reason: "",
    online: false,
    migrated: false,
    ...overrides,
  };
}

test("状态判定四态及负向用例", () => {
  const online = getClientStatusPresentation(makeClient({ online: true }), false, NOW);
  assert.equal(online.state, "active");
  assert.equal(online.label, "正在使用");

  const migratedUnused = makeClient({ migrated: true, last_used_at: null, online: false });
  assert.equal(isMigratedUnused(migratedUnused), true);
  const unusedPres = getClientStatusPresentation(migratedUnused, false, NOW);
  assert.equal(unusedPres.state, "attention");
  assert.equal(unusedPres.label, "升级后没用过");

  // 负向：migrated 但已经用过，不能再标为「升级后没用过」
  const migratedUsed = makeClient({ migrated: true, last_used_at: "2026-12-26T10:00:00Z", online: false });
  assert.equal(isMigratedUnused(migratedUsed), false);
  const usedPres = getClientStatusPresentation(migratedUsed, false, NOW);
  assert.equal(usedPres.state, "ok");
  assert.match(usedPres.label, /^最近使用 /);

  const ended = getClientStatusPresentation(
    makeClient({ status: "revoked", end_reason: "user", online: false }),
    false,
    NOW,
  );
  assert.equal(ended.state, "off");
  assert.equal(ended.label, "已失效");
  assert.equal(ended.title, "手动撤销");
});

test("scopes、end_reason 与 event kind 人话映射", () => {
  assert.deepEqual(humanizeScopes(["status", "translate", "events", "revise", "self"], false), [
    "查看状态",
    "翻译",
    "接收实时进度",
    "提交人工修订",
    "自行退出",
  ]);
  assert.equal(humanizeEndReason("idle", false), "长时间未使用已过期");
  assert.equal(humanizeEndReason("replaced", false), "已被重新授权替换");
  assert.equal(humanizeEndReason("client_logout", false), "客户端自行退出");
  assert.equal(humanizeEndReason("revoke_all", false), "批量撤销");

  assert.equal(humanizeClientEventKind("authorized", false), "授权");
  assert.equal(humanizeClientEventKind("reauthorized", false), "重新授权");
  assert.equal(humanizeClientEventKind("revoked", false), "撤销");
  assert.equal(humanizeClientEventKind("expired", false), "过期失效");
  assert.equal(humanizeClientEventKind("rejected", false), "拒绝");
  assert.equal(humanizeClientEventKind("replaced", false), "被替换");
});

test("显示名、第二行程序信息与闲置失效文案", () => {
  assert.equal(getClientDisplayName(makeClient({ display_name: "我的浏览器", label: "旧名" }), false), "我的浏览器");
  assert.equal(getClientDisplayName(makeClient({ display_name: "  ", label: "旧名" }), false), "旧名");
  assert.equal(getClientDisplayName(makeClient({ display_name: "", label: "", client_type: "browser_extension" }), false), "浏览器扩展");
  assert.equal(getClientDisplayName(makeClient({ display_name: "", label: "", client_type: "t3_powertools" }), false), "T3 PowerTools");

  assert.equal(
    getClientSubtitle(makeClient(), false),
    "t3.exe · Example Corp · 由\u00a0explorer.exe\u00a0启动" /* WL 复审 C #3 */,
  );
  assert.equal(
    getClientSubtitle({ approved_exe: "", approved_signer: "", approved_parent: "" }, false),
    "未知程序",
  );

  assert.equal(formatIdleExpiry(makeClient({ expires_policy: "never" }), false, NOW), "永不过期");
  assert.equal(
    formatIdleExpiry(makeClient({ expires_at: "2027-01-05T12:00:00Z" }), false, NOW),
    "10 天后失效",
  );
  assert.equal(
    formatIdleExpiry(makeClient({ status: "expired" }), false, NOW),
    "—",
  );
});

test("pairingRisk: 签名缺失/无效或浏览器扩展由非浏览器发起时告警", () => {
  const extNode = pairingRisk({
    client_type: "browser_extension",
    requester: { exe: "C:\\Tools\\node.exe", signer: "OpenJS", signer_valid: true, parent_exe: "cmd.exe" },
  });
  assert.equal(extNode.warn, true);
  assert.ok(extNode.reasons.some((r) => r.includes("node.exe")));

  const extEdgeValid = pairingRisk({
    client_type: "browser_extension",
    requester: {
      exe: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      signer: "Microsoft Corporation",
      signer_valid: true,
      parent_exe: "explorer.exe",
    },
  });
  assert.equal(extEdgeValid.warn, false);
  assert.deepEqual(extEdgeValid.reasons, []);

  const unsigned = pairingRisk({
    client_type: "t3_powertools",
    requester: { exe: "C:\\Apps\\t3.exe", signer: "", signer_valid: null, parent_exe: "explorer.exe" },
  });
  assert.equal(unsigned.warn, true);
  assert.ok(unsigned.reasons.length >= 1);

  const invalidSig = pairingRisk({
    client_type: "t3_powertools",
    requester: { exe: "C:\\Apps\\t3.exe", signer: "Unknown", signer_valid: false, parent_exe: "explorer.exe" },
  });
  assert.equal(invalidSig.warn, true);

  assert.equal(pairingSignerStatusLabel("", null, false).text, "未签名");
  assert.equal(pairingSignerStatusLabel("Microsoft", true, false).text, "签名有效");
  assert.equal(pairingSignerStatusLabel("Microsoft", false, false).text, "签名无效");
  assert.equal(pairingExeDir("C:\\Apps\\Edge\\msedge.exe"), "C:\\Apps\\Edge");
});

test("重新授权说明与核对码说明", () => {
  const note = pairingReauthorizeNote("2026-12-23T12:00:00Z", false, NOW);
  assert.match(note, /3 天前/);
  assert.match(note, /旧凭证立即失效/);

  const neverUsed = pairingReauthorizeNote(null, false, NOW);
  assert.match(neverUsed, /从未使用/);
  assert.match(neverUsed, /旧凭证立即失效/);

  assert.match(pairingCodeHint(false), /自动连接的客户端不显示核对码/);
});

test("待审批行置顶与 Token 掩码提示", () => {
  const pending: ClientPairingTicket[] = [
    {
      request_id: "r1",
      code: "123456",
      client_type: "t3_powertools",
      status: "pending",
      created_at: "2026-12-26T11:55:00Z",
      expires_at: "2026-12-26T12:05:00Z",
    },
    {
      request_id: "r2",
      code: "654321",
      client_type: "browser_extension",
      status: "approved",
      created_at: "2026-12-26T11:50:00Z",
      expires_at: "2026-12-26T12:00:00Z",
    },
  ];
  const rows = buildClientTableRows(pending, [makeClient({ id: "c1" })]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "pending");
  assert.equal(rows[1].kind, "client");

  assert.equal(tokenMaskHint("mst_000000000000abcd", ""), "mst_…abcd");
  assert.equal(tokenMaskHint("", "mst_…9f0c"), "mst_…9f0c");
  // WE2-R5 规则变更：未显示前不显示伪前缀或圆点
  assert.equal(tokenMaskHint("", ""), "已设置 · 点「显示」查看");
});
