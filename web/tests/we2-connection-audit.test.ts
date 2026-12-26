import assert from "node:assert/strict";
import test from "node:test";
import * as model from "../src/pages/connection/model";
import { buildClientColumns } from "../src/pages/connection/client-table";
import type { ClientView } from "../src/llm-types";

type ModelWithAudit = typeof model & {
  localTokenHint?: (tokenValue?: string | null, en?: boolean) => string;
};

const m = model as ModelWithAudit;

function makeClient(overrides: Partial<ClientView> = {}): ClientView {
  return {
    id: "g_audit",
    client_type: "browser_extension",
    client_id: "ext-01",
    display_name: "我的 Edge",
    label: "Edge",
    client_version: "0.2.11",
    token_hint: "mst_…04c2",
    scopes: ["status", "translate"],
    approved_exe: "",
    approved_signer: "",
    approved_signer_valid: null,
    approved_parent: "",
    first_authorized_at: "2026-11-02T00:00:00Z",
    last_reauthorized_at: null,
    reauthorize_count: 0,
    last_used_at: null,
    last_used_exe: "",
    expires_policy: "idle:90d",
    expires_at: "2027-01-31T00:00:00Z",
    status: "active",
    ended_at: null,
    end_reason: "",
    online: false,
    migrated: false,
    ...overrides,
  };
}

function estimateZhWidthPx(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      width += 14;
    } else if (ch === " ") {
      width += 4;
    } else if (ch === "·") {
      width += 6;
    } else {
      width += 8;
    }
  }
  return width;
}

test("WE2-R5: localTokenHint 未显示前不含伪前缀，显示后按真实前缀与末 4 位截断", () => {
  assert.equal(typeof m.localTokenHint, "function", "缺少 localTokenHint 纯函数导出");
  assert.equal(m.localTokenHint!(undefined), "已设置 · 点「显示」查看");
  assert.equal(m.localTokenHint!(""), "已设置 · 点「显示」查看");
  assert.equal(m.localTokenHint!(undefined, true), "Set · click Reveal to view");

  const mstToken = "mst_" + "a".repeat(35) + "wxyz";
  assert.equal(mstToken.length, 43);
  assert.equal(m.localTokenHint!(mstToken), "mst_…wxyz");

  const hexToken = "0123456789abcdef".repeat(3) + "fedcba9876541234";
  assert.equal(hexToken.length, 64);
  const hexHint = m.localTokenHint!(hexToken);
  assert.equal(hexHint, "…1234");
  assert.equal(hexHint.includes("mst_"), false, `hex token 不应包含 mst_ 前缀: ${hexHint}`);

  assert.equal(m.tokenMaskHint("", ""), "已设置 · 点「显示」查看");
  assert.equal(m.tokenMaskHint("", "").includes("mst_"), false);
  assert.equal(m.tokenMaskHint("", "").includes("•"), false);
});

test("WE2-R5: 迁移且无程序路径时第二行显示旧版授权文案，非迁移仍显示未知程序", () => {
  const migratedSub = m.getClientSubtitle(makeClient({ migrated: true, approved_exe: "" }), false);
  assert.equal(migratedSub, "旧版授权 · 未记录程序");
  const migratedSubEn = m.getClientSubtitle(makeClient({ migrated: true, approved_exe: "" }), true);
  assert.equal(migratedSubEn, "Legacy authorization · program not recorded");

  const normalUnknown = m.getClientSubtitle(makeClient({ migrated: false, approved_exe: "" }), false);
  assert.equal(normalUnknown, "未知程序");
});

test("WE2-R5: 状态列宽足够容纳最长中文状态文案，操作列表头可见且撤销在详情右侧带危险样式", () => {
  const buttons: Array<{ label: string; variant: string }> = [];
  const statusNodes: Array<{ label: string; title?: string }> = [];

  const columns = buildClientColumns({
    en: false,
    bundleVersion: "0.2.12",
    onReview: () => {},
    onOpenDetail: () => {},
    onRevoke: () => {},
    renderStatus: (p) => {
      statusNodes.push({ label: p.label, title: p.title });
      return null;
    },
    renderActionButton: (p) => {
      buttons.push({ label: p.label, variant: p.variant });
      return null;
    },
  });

  const statusCol = columns.find((c) => c.key === "status");
  assert.ok(statusCol?.width, "状态列应显式设置宽度");
  const statusWidth = Number.parseFloat(statusCol.width!);
  const minNeeded = estimateZhWidthPx("已授权 · 还没用过") + 14 + 24;
  assert.ok(
    statusWidth >= minNeeded,
    `状态列宽 ${statusWidth}px 小于按 14px 字号估算的所需宽度 ${minNeeded}px`,
  );

  const actionCol = columns.find((c) => c.key === "actions");
  assert.ok(actionCol, "缺少操作列");
  assert.equal(actionCol.header, "操作", "操作列表头应为可见文本「操作」，不应包在 ui-sr-only 内");

  const migratedRow = {
    kind: "client" as const,
    key: "client:g_audit",
    client: makeClient({ migrated: true, last_used_at: null }),
  };
  actionCol.render(migratedRow);
  assert.deepEqual(buttons, [
    { label: "详情", variant: "secondary" },
    { label: "撤销", variant: "danger" },
  ]);

  const versionCol = columns.find((c) => c.key === "version");
  assert.ok(versionCol, "缺少版本列");
  versionCol.render(migratedRow);
  assert.equal(statusNodes[0]?.label, "比随附版本旧");
  assert.ok(
    statusNodes[0]?.title?.includes("去扩展页刷新"),
    `版本提示 title 应包含「去扩展页刷新」: ${statusNodes[0]?.title}`,
  );
});
