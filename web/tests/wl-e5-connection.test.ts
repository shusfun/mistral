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
  assert.match(src, /\$\{clients\.length\} 个有效，\$\{onlineCount\} 个在线/);
  assert.match(src, /\$\{clients\.length\} active, \$\{onlineCount\} online/);
});

test("WL-E5 #11: 900 宽下客户端列表副行允许换行且不截断", () => {
  const cssPath = resolve(srcRoot, "pages/connection/connection.css");
  assert.equal(existsSync(cssPath), true, "缺少 web/src/pages/connection/connection.css");
  const css = readFileSync(cssPath, "utf8");
  const mqStart = css.indexOf("@media (max-width: 900px)");
  assert.ok(mqStart >= 0, "缺少 @media (max-width: 900px)");
  const narrow = css.slice(mqStart);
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
