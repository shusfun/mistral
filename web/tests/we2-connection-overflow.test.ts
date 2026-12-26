import assert from "node:assert/strict";
import test from "node:test";
import * as model from "../src/pages/connection/model";
import { pairingDialogTitle, pairingReauthorizeNote } from "../src/pairing-copy";

const NOW = Date.parse("2026-12-26T12:00:00Z");

type ModelWithHelpers = typeof model & {
  exeBaseName?: (raw: string | null | undefined) => string;
  getClientSubtitleTitle?: (
    client: {
      approved_exe: string;
      approved_signer: string;
      approved_parent: string;
    },
    en: boolean,
  ) => string;
  getPendingSubtitle?: (
    ticket: {
      code: string;
      requester?: { exe?: string; signer?: string };
    },
    en: boolean,
  ) => string;
  getAuthorizedProgramNotice?: (
    client: { migrated: boolean; approved_exe: string },
    en: boolean,
  ) => string | null;
  humanizeEventDetail?: (detail: string | null | undefined, en?: boolean) => string;
};

const m = model as ModelWithHelpers;

test("WE2-R1: exeBaseName 同时识别 Windows 与 POSIX 路径并处理空值", () => {
  assert.equal(typeof m.exeBaseName, "function", "缺少 exeBaseName 纯函数导出");
  assert.equal(m.exeBaseName!("C:\\devtools\\x\\node.exe"), "node.exe");
  assert.equal(m.exeBaseName!("/usr/bin/curl"), "curl");
  assert.equal(m.exeBaseName!("/usr/bin/curl/"), "curl");
  assert.equal(m.exeBaseName!(""), "");
  assert.equal(m.exeBaseName!("   "), "");
  assert.equal(m.exeBaseName!(null), "");
  assert.equal(m.exeBaseName!(undefined), "");
});

test("WE2-R1: getClientSubtitle 只输出文件名，完整路径保留在 title 辅助函数", () => {
  const client = {
    approved_exe: "C:\\devtools\\x\\node.exe",
    approved_signer: "OpenJS Foundation",
    approved_parent: "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  };
  const sub = m.getClientSubtitle(client, false);
  assert.equal(sub.includes("\\"), false, `第二行不应含反斜杠路径: ${sub}`);
  assert.ok(sub.includes("node.exe"), `第二行应含 node.exe: ${sub}`);
  assert.ok(sub.includes("bash.exe"), `第二行应含 bash.exe: ${sub}`);
  assert.equal(sub, "node.exe · OpenJS Foundation · 由\u00a0bash.exe\u00a0启动" /* WL 复审 C #3：不换行空格，规则变了 */);

  const subEn = m.getClientSubtitle(client, true);
  assert.equal(subEn, "node.exe · OpenJS Foundation · started by\u00a0bash.exe" /* WL 复审 C #3 */);

  assert.equal(
    m.getClientSubtitle({ approved_exe: "", approved_signer: "", approved_parent: "" }, false),
    "未知程序",
  );

  assert.equal(typeof m.getClientSubtitleTitle, "function", "缺少 getClientSubtitleTitle 辅助函数");
  const fullTitle = m.getClientSubtitleTitle!(client, false);
  assert.ok(fullTitle.includes("C:\\devtools\\x\\node.exe"));
  assert.ok(fullTitle.includes("C:\\Program Files\\Git\\usr\\bin\\bash.exe"));
});

test("WE2-R1: 待审批行第二行只输出文件名", () => {
  assert.equal(typeof m.getPendingSubtitle, "function", "缺少 getPendingSubtitle 纯函数导出");
  const sub = m.getPendingSubtitle!(
    {
      code: "868830",
      requester: {
        exe: "C:\\devtools\\x\\node.exe",
        signer: "OpenJS Foundation",
      },
    },
    false,
  );
  assert.equal(sub.includes("\\"), false, `待审批第二行不应含反斜杠路径: ${sub}`);
  assert.equal(sub, "node.exe · OpenJS Foundation · 核对码\u00a0868830" /* WL 复审 C #3 */);
});

test("WE2-R1: 迁移授权未记录程序时整段只显示旧版授权文案且不含未签名", () => {
  assert.equal(typeof m.getAuthorizedProgramNotice, "function", "缺少 getAuthorizedProgramNotice 导出");
  const notice = m.getAuthorizedProgramNotice!({ migrated: true, approved_exe: "" }, false);
  assert.equal(notice, "旧版授权，没有记录申请程序。下次重新授权时会记录。");
  assert.equal(notice?.includes("旧版授权"), true);
  assert.equal(notice?.includes("未签名"), false);

  const recorded = m.getAuthorizedProgramNotice!(
    { migrated: false, approved_exe: "C:\\devtools\\x\\node.exe" },
    false,
  );
  assert.equal(recorded, null);
});

test("WE2-R1: humanizeEventDetail 映射已知值且未知值返回空串", () => {
  assert.equal(typeof m.humanizeEventDetail, "function", "缺少 humanizeEventDetail 导出");
  assert.equal(m.humanizeEventDetail!("migrated"), "从旧版迁移");
  assert.equal(m.humanizeEventDetail!("migrated", true), "Migrated from legacy version");
  assert.equal(m.humanizeEventDetail!("user"), "手动撤销");
  assert.equal(m.humanizeEventDetail!("idle"), "长时间未使用已过期");
  assert.equal(m.humanizeEventDetail!("g_abc123"), "");
  assert.equal(m.humanizeEventDetail!("browser_extension:ext1"), "");
  assert.equal(m.humanizeEventDetail!("unknown_detail_xyz"), "");
  assert.equal(m.humanizeEventDetail!(""), "");
  assert.equal(m.humanizeEventDetail!(null), "");
});

test("WE2-R1: 配对重新授权标题不含 Token 且未用过旧凭证文案更新", () => {
  assert.equal(pairingDialogTitle(true, false), "重新授权这个客户端？");
  assert.equal(pairingDialogTitle(true, true), "Reauthorize this client?");
  assert.equal(/token/i.test(pairingDialogTitle(true, false)), false);
  assert.equal(/token/i.test(pairingDialogTitle(true, true)), false);

  assert.equal(
    pairingReauthorizeNote(null, false, NOW),
    "这个客户端的旧凭证从未使用过。批准后换发新凭证，旧凭证立即失效。",
  );
  assert.equal(
    pairingReauthorizeNote("2026-12-23T12:00:00Z", false, NOW),
    "上次使用是 3 天前，批准后换发新凭证，旧凭证立即失效。",
  );
});
