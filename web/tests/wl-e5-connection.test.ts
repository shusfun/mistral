import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const srcRoot = resolve(import.meta.dirname, "../src");

function lineCount(absPath: string): number {
  return readFileSync(absPath, "utf8").split(/\r?\n/).length;
}

test("WL-E5 #11: ClientsTab 计数统一为「N 个有效，M 个在线」", () => {
  const src = readFileSync(resolve(srcRoot, "pages/connection/ClientsTab.tsx"), "utf8");
  assert.equal(
    src.includes("个有效`") && src.includes("共 ${clients.length} 个有效"),
    false,
    "ClientsTab 不应再写「共 N 个有效」",
  );
  // WL 视觉复审 C #4 规则变更：有效/在线计数只在页头写一处（ConnectionPage），表格工具栏不再重复，
  // 只在列表含待审批行时说明「含 N 个待审批」。
  const page = readFileSync(resolve(srcRoot, "pages/ConnectionPage.tsx"), "utf8");
  assert.match(page, /个有效，\$\{onlineCount\} 个在线/);
  assert.doesNotMatch(src, /个有效，\$\{onlineCount\} 个在线/);
  assert.match(src, /含 \$\{pending\.length\} 个待审批/);
});

test("WL-E5 #11: 900 宽下客户端列表副行允许换行且不截断", () => {
  const cssPath = resolve(srcRoot, "pages/connection/connection.css");
  assert.equal(existsSync(cssPath), true, "缺少 web/src/pages/connection/connection.css");
  const css = readFileSync(cssPath, "utf8");
  // WL 视觉复审 C #3 规则变更：1280 宽也被截断，副行改为任何宽度都换行，不再限定 900 媒体查询。
  const narrow = css;
  assert.match(narrow, /\.conn-row-sub\s*\{[^}]*white-space\s*:\s*normal/);
  assert.match(narrow, /\.conn-row-sub\s*\{[^}]*text-overflow\s*:\s*clip/);
  assert.equal(/\.conn-row-sub\s*\{[^}]*line-clamp\s*:/.test(narrow), false, "副行不应被 line-clamp 截断");
});

test("WL-E5 #17: connection/model.ts 拆为两个文件，各 <= 400 行且不留转发壳", async () => {
  const modelPath = resolve(srcRoot, "pages/connection/model.ts");
  const tablePath = resolve(srcRoot, "pages/connection/client-table.ts");
  assert.equal(existsSync(tablePath), true, "缺少 web/src/pages/connection/client-table.ts");

  const modelLines = lineCount(modelPath);
  const tableLines = lineCount(tablePath);
  assert.ok(modelLines <= 400, `model.ts 行数 ${modelLines} > 400`);
  assert.ok(tableLines <= 400, `client-table.ts 行数 ${tableLines} > 400`);

  const modelMod = (await import("../src/pages/connection/model")) as Record<string, unknown>;
  const tableMod = (await import("../src/pages/connection/client-table")) as Record<string, unknown>;
  assert.equal(typeof tableMod.buildClientColumns, "function");
  assert.equal(typeof tableMod.buildClientTableRows, "function");
  assert.equal("buildClientColumns" in modelMod, false, "model.ts 不得再转发 buildClientColumns");
  assert.equal("buildClientTableRows" in modelMod, false, "model.ts 不得再转发 buildClientTableRows");
});
