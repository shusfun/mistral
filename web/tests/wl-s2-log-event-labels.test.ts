// WL-S2 DOM 核验 #20 复现：运行日志只翻了 6 个事件名，`http.request`（186 行）、`translation.stage`、
// `request.start/end` 等仍原样露出。改为机械锁：扫 Go 源码里所有日志事件名，每个都必须有中文说法。
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { humanizeLogEvent } from "../src/pages/tasks/log-lines";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function goFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) goFiles(p, out);
    else if (name.endsWith(".go") && !name.endsWith("_test.go")) out.push(p);
  }
  return out;
}

function collectEventNames(): string[] {
  const names = new Set<string>();
  for (const f of [...goFiles(join(repoRoot, "internal")), ...goFiles(join(repoRoot, "cmd"))]) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/slog\.(?:Info|Warn|Error|Debug)(?:Context)?\(\s*"([a-z_]+(?:\.[a-z_]+)+)"/g)) {
      names.add(m[1]);
    }
    for (const m of src.matchAll(/\bPhase\(ctx,\s*"([a-z_]+)"/g)) names.add(`update.${m[1]}`);
  }
  const ui = readFileSync(join(repoRoot, "internal/app/ui_events.go"), "utf8");
  const block = ui.slice(ui.indexOf("phases := map[string]bool{"), ui.indexOf("outcomes :="));
  for (const m of block.matchAll(/"([a-z_]+(?:\.[a-z_]+)+)":\s*true/g)) names.add(m[1]);
  return [...names].sort();
}

test("WL-S2 #20: Go 源码里的每个日志事件名都有中文说法（机械锁，新增事件名必须同步补词典）", () => {
  const names = collectEventNames();
  assert.ok(names.length >= 50, `事件名扫描异常：只扫到 ${names.length} 个`);
  const missing = names.filter((n) => !humanizeLogEvent(n, undefined, "zh-CN").mapped);
  assert.deepEqual(missing, [], `以下事件名没有中文说法：${missing.join(", ")}`);
  const missingEn = names.filter((n) => !humanizeLogEvent(n, undefined, "en").mapped);
  assert.deepEqual(missingEn, []);
});

test("WL-S2 #20: 中文说法不再露出原始点分事件名", () => {
  for (const n of collectEventNames()) {
    const { text } = humanizeLogEvent(n, undefined, "zh-CN");
    assert.doesNotMatch(text, /^[a-z_]+\.[a-z_.]+$/, `${n} → ${text}`);
  }
  assert.equal(humanizeLogEvent("operation.end", "boom", "zh-CN").text, "任务失败");
  assert.equal(humanizeLogEvent("operation.end", "", "zh-CN").text, "任务结束");
  assert.equal(humanizeLogEvent("some.unknown_event", undefined, "zh-CN").mapped, false);
});
