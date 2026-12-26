import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import * as copy from "../src/pairing-copy";
import type { ClientPairingTicket } from "../src/llm-types";

type PairingCopyWithE5 = typeof copy & {
  splitProgramPath?: (raw: string | undefined | null) => { dir: string; file: string };
  pairingClientMeta?: (
    ticket: Pick<ClientPairingTicket, "client_type" | "version" | "client_id" | "extension_id">,
    en: boolean,
  ) => string;
  pairingFacts?: (
    ticket: Pick<ClientPairingTicket, "requester">,
    en: boolean,
    opts?: { location?: string | null },
  ) => Array<{
    key: string;
    label: string;
    value: string;
    dir?: string;
    file?: string;
  }>;
};

const pc = copy as PairingCopyWithE5;

test("WL-E5 #8: splitProgramPath 正确拆分 Windows、POSIX、根路径与边界输入", () => {
  assert.equal(typeof pc.splitProgramPath, "function", "缺少 splitProgramPath 纯函数导出");

  assert.deepEqual(
    pc.splitProgramPath!("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"),
    { dir: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application", file: "msedge.exe" },
  );
  assert.deepEqual(pc.splitProgramPath!("C:\\foo.exe"), { dir: "C:\\", file: "foo.exe" });
  assert.deepEqual(pc.splitProgramPath!("/usr/local/bin/node"), {
    dir: "/usr/local/bin",
    file: "node",
  });
  assert.deepEqual(pc.splitProgramPath!("/node"), { dir: "/", file: "node" });
  assert.deepEqual(pc.splitProgramPath!("node.exe"), { dir: "", file: "node.exe" });
  assert.deepEqual(pc.splitProgramPath!("  "), { dir: "", file: "" });
  assert.deepEqual(pc.splitProgramPath!(""), { dir: "", file: "" });
  assert.deepEqual(pc.splitProgramPath!(null), { dir: "", file: "" });
  assert.deepEqual(pc.splitProgramPath!(undefined), { dir: "", file: "" });
});

test("WL-E5 #8: pairingClientMeta 副行只留类型与版本，不含内部 client_id / extension_id", () => {
  assert.equal(typeof pc.pairingClientMeta, "function", "缺少 pairingClientMeta 纯函数导出");

  const metaZh = pc.pairingClientMeta!(
    {
      client_type: "t3_powertools",
      version: "0.2.15",
      client_id: "t3pt-dev-pending",
      extension_id: "ext-secret-id",
    },
    false,
  );
  assert.equal(metaZh, "T3 PowerTools · v0.2.15");
  assert.equal(metaZh.includes("t3pt-dev-pending"), false);
  assert.equal(metaZh.includes("ext-secret-id"), false);

  const metaEn = pc.pairingClientMeta!(
    {
      client_type: "browser_extension",
      version: "v1.2.3",
      client_id: "internal-999",
    },
    true,
  );
  assert.equal(metaEn, "Browser extension · v1.2.3");
  assert.equal(metaEn.includes("internal-999"), false);

  const noVer = pc.pairingClientMeta!(
    {
      client_type: "browser_extension",
      client_id: "internal-000",
    },
    false,
  );
  assert.equal(noVer, "浏览器扩展");
});

test("WL-E5 #8: pairingFacts 当位置与申请程序目录相同时去重，不同则保留", () => {
  assert.equal(typeof pc.pairingFacts, "function", "缺少 pairingFacts 纯函数导出");

  const ticket = {
    requester: {
      exe: "C:\\Tools\\node.exe",
      signer: "OpenJS Foundation",
      signer_valid: true,
      parent_exe: "C:\\Windows\\explorer.exe",
    },
  };

  const factsSame = pc.pairingFacts!(ticket, false);
  const prog = factsSame.find((f) => f.key === "program");
  assert.ok(prog, "缺少 program 行");
  assert.equal(prog.dir, "C:\\Tools");
  assert.equal(prog.file, "node.exe");
  assert.equal(
    factsSame.some((f) => f.key === "location"),
    false,
    "位置与申请程序目录相同时不应重复显示位置行",
  );

  const factsDupExplicit = pc.pairingFacts!(ticket, false, { location: "C:\\Tools" });
  assert.equal(
    factsDupExplicit.some((f) => f.key === "location"),
    false,
    "显式传入与目录相同的位置时也应去重",
  );

  const factsDiff = pc.pairingFacts!(ticket, false, { location: "C:\\OtherDir" });
  const loc = factsDiff.find((f) => f.key === "location");
  assert.ok(loc, "位置与申请程序目录不同时应保留位置行");
  assert.equal(loc.value, "C:\\OtherDir");
});

test("WL-E5 #8: PairingDialog 副行不含 client_id，并提供带 aria-label 与 title 的复制客户端 ID 图标按钮", () => {
  const src = readFileSync(
    resolve(import.meta.dirname, "../src/components/PairingDialog.tsx"),
    "utf8",
  );
  assert.equal(
    /pair-client-meta[\s\S]{0,220}(?:client_id|extension_id)/.test(src),
    false,
    "pair-client-meta 副行不得直接露出 client_id 或 extension_id",
  );
  assert.match(src, /pairingClientMeta\(/, "PairingDialog 应复用 pairingClientMeta");
  assert.match(src, /pairingFacts\(/, "PairingDialog 应复用 pairingFacts");
  assert.match(src, /复制客户端 ID/, "PairingDialog 应提供「复制客户端 ID」按钮文案");
  assert.match(src, /aria-label=/, "复制客户端 ID 图标按钮必须有 aria-label");
  assert.match(src, /title=/, "复制客户端 ID 图标按钮必须有 title");
});
