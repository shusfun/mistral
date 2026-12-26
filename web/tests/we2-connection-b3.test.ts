import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildClientColumns } from "../src/pages/connection/client-table";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stylesPath = path.resolve(__dirname, "../src/styles.css");

test("B3: 客户端列表列定义包含版本列与首次授权列且为 secondary，并有操作列", () => {
  const columns = buildClientColumns({
    en: false,
    bundleVersion: "0.2.12",
    onReview: () => {},
    onOpenDetail: () => {},
    onRevoke: () => {},
  });

  const versionCol = columns.find((c) => c.key === "version");
  assert.ok(versionCol, "缺少版本列 (key='version')");
  assert.equal(versionCol.priority, "secondary", "版本列必须是 priority='secondary'，窄屏换到第二行");

  const firstAuthCol = columns.find((c) => c.key === "first_authorized");
  assert.ok(firstAuthCol, "缺少首次授权列 (key='first_authorized')");
  assert.equal(firstAuthCol.priority, "secondary", "首次授权列必须是 priority='secondary'，窄屏换到第二行");

  const actionCol = columns.find((c) => c.key === "actions");
  assert.ok(actionCol, "缺少操作列 (key='actions')");
  assert.equal(actionCol.align, "end", "操作列应右对齐 (align='end')");
});

test("B3: styles.css 不再包含 .cl-row .cl-cell { display: none } 规则", () => {
  const css = fs.readFileSync(stylesPath, "utf8");
  const hasHideRule = /\.cl-row\s+\.cl-cell\s*\{[^}]*display\s*:\s*none/i.test(css);
  assert.equal(hasHideRule, false, "styles.css 仍存在 .cl-row .cl-cell { display: none }，会导致窄屏列消失");
  const hasFixedClRow = /\.cl-row\s*\{[^}]*grid-template-columns\s*:[^}]*104px/i.test(css);
  assert.equal(hasFixedClRow, false, "styles.css 仍存在 .cl-row 固定 104px 列宽");
});
