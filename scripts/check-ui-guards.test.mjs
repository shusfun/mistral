import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  aggregateFindings,
  collectUiViolations,
  evaluateUiGuards,
  formatBaseline,
  makeRulePathKey,
  normalizeRelPath,
  parseBaseline,
  scanFileContent,
} from "./check-ui-guards.mjs";

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-ui-guards.mjs");

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-guards-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function runGuard(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

test("raw-control matches JSX raw tags, ignores comments, and exempts ui & design-system", () => {
  const hits = scanFileContent(
    "web/src/pages/Demo.tsx",
    [
      "export function Demo() {",
      "  // <button>ignored line comment</button>",
      "  {/* <input type=\"text\" /> ignored jsx comment */}",
      "  /*",
      "   <select><option>a</option></select>",
      "  */",
      "  return (",
      "    <div>",
      "      <button type=\"button\">ok</button>",
      "      <input",
      "        type=\"text\"",
      "      />",
      "      <select />",
      "      <table></table>",
      "      <textarea></textarea>",
      "      <Button>custom</Button>",
      "    </div>",
      "  );",
      "}",
    ].join("\n"),
  ).filter((f) => f.rule === "raw-control");

  assert.deepEqual(
    hits.map((h) => h.line),
    [9, 10, 13, 14, 15],
  );

  // Exempt directories
  assert.equal(
    scanFileContent("web/src/ui/x.tsx", "<button>primitive</button>").length,
    0,
  );
  assert.equal(
    scanFileContent("shared/design-system/components.tsx", "<input />").length,
    0,
  );
  // Non-tsx files ignored by raw-control
  assert.equal(
    scanFileContent("web/src/pages/demo.ts", "const s = '<button>';").length,
    0,
  );
});

test("hardcoded-color detects hex/rgb/hsl and enforces all exemptions", () => {
  const cssHits = scanFileContent(
    "web/src/styles.css",
    [
      ":root {",
      "  --palette-accent: #fff;",
      "  --bg-soft: rgba(0, 0, 0, 0.2);",
      "}",
      ".card {",
      "  color: #123456;",
      "  background: rgb(255, 255, 255);",
      "  border-color: hsla(120, 50%, 50%, 0.5);",
      "  outline-color: hsl(210, 10%, 20%);",
      "  /* #abcdef rgba(1, 2, 3, 0.5) ignored in comment */",
      "}",
    ].join("\n"),
  ).filter((f) => f.rule === "hardcoded-color");

  assert.deepEqual(
    cssHits.map((h) => h.line),
    [6, 7, 8, 9],
  );

  // Entire tokens.css exempt
  assert.equal(
    scanFileContent(
      "shared/design-system/tokens.css",
      ":root { --a: #fff; }\n.x { color: #fff; background: rgba(0,0,0,1); }",
    ).length,
    0,
  );

  // HTML entities, URL fragments, hash routes, single "#" exempt
  const tsxHits = scanFileContent(
    "web/src/pages/Links.tsx",
    [
      "export const Links = () => (",
      "  <div>",
      '    <a href="#top">top</a>',
      "    <a href='#abc123'>hex frag</a>",
      '    <a href={"#def"}>expr frag</a>',
      '    <a href="#/settings">route</a>',
      '    <a href="#">single</a>',
      "    <span>&#160;&#xfff;</span>",
      '    <span style={{ color: "#f00" }}>bad</span>',
      '    // const c = "#00ff00";',
      "  </div>",
      ");",
    ].join("\n"),
  ).filter((f) => f.rule === "hardcoded-color");

  assert.deepEqual(
    tsxHits.map((h) => h.line),
    [9],
  );

  // URL with // inside string must not break comment masking
  const urlHits = scanFileContent(
    "web/src/pages/Url.tsx",
    'const u = "https://example.com"; const c = "#abc";',
  ).filter((f) => f.rule === "hardcoded-color");
  assert.equal(urlHits.length, 1);
});

test("font-11px matches CSS and TSX inline without exemptions", () => {
  const cssHits = scanFileContent(
    "shared/design-system/tokens.css",
    ".tiny { font-size: 11px; }\n.ok { font-size: 12px; }\n.sub { font-size: 11.5px; }",
  ).filter((f) => f.rule === "font-11px");
  assert.deepEqual(
    cssHits.map((h) => h.line),
    [1],
  );

  const tsxHits = scanFileContent(
    "web/src/ui/Label.tsx",
    [
      "<span style={{ fontSize: 11 }}>a</span>",
      '<span style={{ fontSize: "11px" }}>b</span>',
      "<span style={{ fontSize: '11' }}>c</span>",
      "<span style={{ fontSize: 110 }}>ok</span>",
      "<span style={{ fontSize: 12 }}>ok</span>",
    ].join("\n"),
  ).filter((f) => f.rule === "font-11px");
  assert.deepEqual(
    tsxHits.map((h) => h.line),
    [1, 2, 3],
  );
});

test("page-status-color matches pages/components only and ignores other paths", () => {
  const pageHits = scanFileContent(
    "web/src/pages/Status.tsx",
    [
      'const a = "var(--status-ok)";',
      'const b = "var(--status-active)";',
      'const c = "var(--status-queued)";',
      'const d = "var(--status-attention)";',
      'const e = "var(--status-fault)";',
      'const f = "var(--status-off)";',
      'const g = "var(--status-unknown)";',
      'const h = "var(--palette-good)";',
      'const i = "var(--palette-bad)";',
      'const j = "var(--palette-warn)";',
      'const k = "var(--palette-info)";',
      'const l = "var(--color-success)";',
      'const m = "var(--color-danger)";',
      'const n = "var(--color-warning)";',
      'const o = "var(--color-error)";',
      'const ok = "var(--color-accent)";',
    ].join("\n"),
  ).filter((f) => f.rule === "page-status-color");
  assert.equal(pageHits.length, 15);

  const compHits = scanFileContent(
    "web/src/components/Row.tsx",
    'const x = "var(--color-danger)";',
  ).filter((f) => f.rule === "page-status-color");
  assert.equal(compHits.length, 1);

  // Exempt outside pages/ and components/
  assert.equal(
    scanFileContent("web/src/ui/StatusText.tsx", 'const x = "var(--status-ok)";').length,
    0,
  );
  assert.equal(
    scanFileContent("shared/design-system/components.css", ".x { color: var(--color-danger); }")
      .length,
    0,
  );
});

test("parseBaseline validates format, positive counts, known rules, paths, and duplicates", () => {
  const parsed = parseBaseline(
    "3\traw-control\tweb/src/App.tsx\r\n1\thardcoded-color\tweb/src/styles.css\n\n",
  );
  assert.equal(parsed.get(makeRulePathKey("raw-control", "web/src/App.tsx")), 3);
  assert.equal(parsed.get(makeRulePathKey("hardcoded-color", "web/src/styles.css")), 1);
  assert.equal(parsed.size, 2);

  const badCases = [
    ["missing column", "3\traw-control", /line 1/],
    ["extra column", "3\traw-control\tweb/src/a.tsx\textra", /line 1/],
    ["zero count", "0\traw-control\tweb/src/a.tsx", /line 1/],
    ["negative count", "-1\traw-control\tweb/src/a.tsx", /line 1/],
    ["non-integer count", "1.5\traw-control\tweb/src/a.tsx", /line 1/],
    ["non-numeric count", "abc\traw-control\tweb/src/a.tsx", /line 1/],
    ["unknown rule", "1\tunknown-rule\tweb/src/a.tsx", /line 1/],
    ["backslash path", "1\traw-control\tweb\\src\\a.tsx", /line 1/],
    ["absolute path", "1\traw-control\t/web/src/a.tsx", /line 1/],
    ["parent traversal", "1\traw-control\t../a.tsx", /line 1/],
    ["duplicate key", "1\traw-control\tweb/src/a.tsx\n2\traw-control\tweb/src/a.tsx", /line 2/],
  ];

  for (const [label, input, errRe] of badCases) {
    assert.throws(() => parseBaseline(input), errRe, label);
  }
});

test("evaluateUiGuards handles increase, new file, decrease, and deleted file", () => {
  const baseline = parseBaseline(
    [
      "1\tfont-11px\tweb/src/deleted.css",
      "1\traw-control\tweb/src/grew.tsx",
      "3\traw-control\tweb/src/shrank.tsx",
    ].join("\n"),
  );

  const existingFiles = new Set([
    "web/src/grew.tsx",
    "web/src/shrank.tsx",
    "web/src/new.tsx",
  ]);

  const findings = [
    { rule: "raw-control", path: "web/src/grew.tsx", line: 10, text: "<button>" },
    { rule: "raw-control", path: "web/src/grew.tsx", line: 20, text: "<input />" },
    { rule: "raw-control", path: "web/src/shrank.tsx", line: 5, text: "<button>" },
    { rule: "hardcoded-color", path: "web/src/new.tsx", line: 3, text: "#ff0" },
  ];

  const res = evaluateUiGuards(findings, baseline, { existingFiles });
  assert.equal(res.ok, false);
  assert.equal(res.addedViolations, 2); // grew +1, new +1
  assert.equal(res.failures.length, 2);
  assert.deepEqual(
    res.failures.map((f) => [f.kind, f.rule, f.path, f.baseline, f.actual]),
    [
      ["new", "hardcoded-color", "web/src/new.tsx", 0, 1],
      ["increased", "raw-control", "web/src/grew.tsx", 1, 2],
    ],
  );
  assert.equal(res.notices.length, 2);
  assert.deepEqual(
    res.notices.map((n) => [n.kind, n.rule, n.path, n.baseline, n.actual]),
    [
      ["deleted", "font-11px", "web/src/deleted.css", 1, 0],
      ["reduced", "raw-control", "web/src/shrank.tsx", 3, 1],
    ],
  );

  // When only reduced and deleted remain, evaluation passes
  const passRes = evaluateUiGuards(
    [
      { rule: "raw-control", path: "web/src/grew.tsx", line: 10, text: "<button>" },
      { rule: "raw-control", path: "web/src/shrank.tsx", line: 5, text: "<button>" },
    ],
    baseline,
    { existingFiles },
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.notices.length, 2);
});

test("Windows backslash paths are normalized to forward slashes", () => {
  assert.equal(normalizeRelPath("web\\src\\pages\\Foo.tsx"), "web/src/pages/Foo.tsx");
  const hits = scanFileContent("web\\src\\ui\\Btn.tsx", "<button>ok</button>");
  assert.equal(hits.length, 0);

  const pageHits = scanFileContent("web\\src\\pages\\Foo.tsx", 'const c = "var(--status-ok)";');
  assert.equal(pageHits.length, 1);
  assert.equal(pageHits[0].path, "web/src/pages/Foo.tsx");

  const { counts } = aggregateFindings([
    { rule: "raw-control", path: "web\\src\\a.tsx", line: 1, text: "<button>" },
  ]);
  assert.equal(formatBaseline(counts), "1\traw-control\tweb/src/a.tsx\n");
});

test("CLI --write-baseline, check pass/fail, --json, and skipped dirs work end-to-end", () => {
  const repo = makeTempRepo({
    "shared/design-system/card.css": ".card { color: #123456; }\n",
    "shared/design-system/components.tsx": "<button>ok</button>\n",
    "shared/design-system/node_modules/bad/C.css": ".x { color: #abcdef; }\n",
    "shared/design-system/dist/D.css": ".x { color: #abcdef; }\n",
    "shared/design-system/types.d.ts": "export const x = '#fff';\n",
    "shared/design-system/tokens.css": ":root { --x: #111; }\n",
  });
  try {
    const collected = collectUiViolations(repo);
    assert.equal(collected.existingFiles.has("shared/design-system/card.css"), true);
    assert.equal(collected.existingFiles.has("shared/design-system/node_modules/bad/C.css"), false);
    assert.equal(collected.existingFiles.has("shared/design-system/dist/D.css"), false);
    assert.equal(collected.existingFiles.has("shared/design-system/types.d.ts"), false);

    // 1. Write baseline (from subdir cwd to prove repoRoot flag works)
    const writeRes = runGuard(["--root", repo, "--write-baseline"], os.tmpdir());
    assert.equal(writeRes.status, 0, writeRes.stderr);
    const baselineText = fs.readFileSync(
      path.join(repo, "scripts/ui-guards-baseline.txt"),
      "utf8",
    );
    assert.equal(baselineText, "1\thardcoded-color\tshared/design-system/card.css\n");

    // 2. Re-check must pass
    const checkOk = runGuard(["--root", repo], os.tmpdir());
    assert.equal(checkOk.status, 0, checkOk.stderr);

    // 3. --json must be valid JSON
    const jsonOk = runGuard(["--root", repo, "--json"], os.tmpdir());
    assert.equal(jsonOk.status, 0, jsonOk.stderr);
    const parsedOk = JSON.parse(jsonOk.stdout);
    assert.equal(parsedOk.ok, true);
    assert.equal(parsedOk.byRule["hardcoded-color"], 1);

    // 4. Add a violation -> must fail with exact final line
    fs.writeFileSync(
      path.join(repo, "shared/design-system/card.css"),
      ".card { color: #123456; }\n.b { background: #654321; }\n",
      "utf8",
    );
    const checkFail = runGuard(["--root", repo], os.tmpdir());
    assert.equal(checkFail.status, 1);
    assert.match(checkFail.stderr, /shared\/design-system\/card\.css:2/);
    const lastLine = checkFail.stderr.trimEnd().split(/\r?\n/).at(-1);
    assert.equal(
      lastLine,
      "UI 守卫：1 处新增违规（见上），请改用公共原语或设计变量；确属收紧后的降低，运行 --write-baseline",
    );

    const jsonFail = runGuard(["--root", repo, "--json"], os.tmpdir());
    assert.equal(jsonFail.status, 1);
    const parsedFail = JSON.parse(jsonFail.stdout);
    assert.equal(parsedFail.ok, false);
    assert.equal(parsedFail.addedViolations, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("cjk-halfwidth-punct detects halfwidth punctuation adjacent to CJK and dot-middot splices", () => {
  const positives = [
    ["comma after CJK", 'const s = "3 个有效, 3 在线";', 1],
    ["open paren after CJK with space", 'const s = "客户端 (3)";', 1],
    ["colon after CJK", 'const s = "例如: 公司中转";', 1],
    ["ascii ellipsis after CJK", 'const s = "加载中...";', 1],
    ["question mark after CJK", 'const s = "好的?";', 1],
    ["period space middot", 'const s = "已保存。 · 耗时";', 1],
    ["period middot", 'const s = "已保存。·耗时";', 1],
    ["JSX text node ellipsis", "export const A = () => <div>加载中...</div>;", 1],
    ["JSX text node paren", "export const A = () => <span>客户端 (3)</span>;", 1],
    ["template literal static text", "export const s = `例如: ${name}`;", 1],
    ["extension/src ts file", 'export const s = "好的?";', 1],
    ["fullwidth punct adjacent to halfwidth punct", 'const s = "说明，(补充)";', 1],
  ];

  for (const [label, code, minHits] of positives) {
    const file = label.startsWith("extension/")
      ? "extension/src/Demo.ts"
      : label.startsWith("JSX")
        ? "web/src/Demo.tsx"
        : "web/src/Demo.ts";
    const hits = scanFileContent(file, code).filter((f) => f.rule === "cjk-halfwidth-punct");
    assert.ok(
      hits.length >= minHits,
      `expected >= ${minHits} hit(s) for ${label} (${code}), got ${hits.length}`,
    );
    assert.ok(Number.isInteger(hits[0].col) && hits[0].col >= 1, `missing col for ${label}`);
  }
});

test("cjk-halfwidth-punct respects exemptions and allows fullwidth punctuation", () => {
  const negatives = [
    ["English question", 'const s = "Retry?";'],
    ["English colon", 'const s = "a:b";'],
    ["URL with query and Chinese", 'const u = "https://example.com/路径?a=1,b=2";'],
    ["URL with port", 'const u = "http://127.0.0.1:8080/测试";'],
    ["aria-label English", 'export const A = () => <div aria-label="Close (Esc)" />;'],
    ["aria-label CJK", 'export const A = () => <div aria-label="关闭 (Esc)" />;'],
    ["data-* attr", 'export const A = () => <div data-tip="例如: 测试" />;'],
    ["className attr", 'export const A = () => <div className="客户端 (3)" />;'],
    ["class attr", 'export const A = () => <div class="例如: 样式" />;'],
    ["key attr", 'export const A = () => <div key="项:1" />;'],
    ["line comment", "// 例如: 公司中转\nexport const x = 1;"],
    ["block comment", "/* 好的? 加载中... */\nexport const x = 1;"],
    ["JSX comment", "export const A = () => <div>{/* 客户端 (3) */}</div>;"],
    ["template no CJK", "export const s = `${a}: ${b}`;"],
    ["template expr only", "export const s = `${fn(a, b)}`;"],
    ["fullwidth CJK", 'const s = "客户端（3）例如：公司中转，加载中…好的？";'],
    ["import path", 'import foo from "./组件(旧)";'],
    ["regex literal", "const re = /例如:好的?(测试)/;"],
    ["console.log args", 'console.log("例如: 调试", "好的?");'],
    ["console.warn args", "console.warn(`加载中... ${x}`);"],
    ["JSX English text with apostrophe", "export const A = () => <div>Don't wait, retry?</div>;"],
    ["English curly quotes", "export const s = `Delete “${label}”?`;"],
    ["English ellipsis in parens", 'const s = "Auto (detecting…)";'],
    ["English ellipsis before colon", 'const s = "…:fx";'],
  ];

  for (const [label, code] of negatives) {
    const file = code.includes("<div") ? "web/src/Demo.tsx" : "web/src/Demo.ts";
    const hits = scanFileContent(file, code).filter((f) => f.rule === "cjk-halfwidth-punct");
    assert.deepEqual(
      hits,
      [],
      `expected 0 hits for ${label} (${code}), got ${JSON.stringify(hits)}`,
    );
  }
});

test("cjk-halfwidth-punct cannot be baselined and CLI reports file:line:col and scans extension/src", () => {
  assert.throws(
    () => parseBaseline("1\tcjk-halfwidth-punct\tweb/src/a.tsx"),
    /cjk-halfwidth-punct/,
  );

  const { counts } = aggregateFindings([
    { rule: "cjk-halfwidth-punct", path: "web/src/a.tsx", line: 1, col: 5, text: "好的?" },
  ]);
  assert.equal(formatBaseline(counts), "");

  const repo = makeTempRepo({
    "web/src/pages/Clean.tsx": "export const Clean = () => <div>正常</div>;\n",
    "extension/src/options-app/Msg.tsx": "export const Msg = () => <div>客户端 (3)</div>;\n",
    "extension/src/ui/legacy.css": ".tiny { font-size: 11px; }\n",
  });
  try {
    const res = runGuard(["--root", repo], os.tmpdir());
    assert.equal(res.status, 1);
    assert.match(
      res.stderr,
      /extension\/src\/options-app\/Msg\.tsx:1:\d+  cjk-halfwidth-punct  /,
    );
    assert.doesNotMatch(res.stderr, /font-11px/);

    const writeRes = runGuard(["--root", repo, "--write-baseline"], os.tmpdir());
    assert.equal(writeRes.status, 0, writeRes.stderr);
    const written = fs.readFileSync(
      path.join(repo, "scripts/ui-guards-baseline.txt"),
      "utf8",
    );
    assert.equal(written, "");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
