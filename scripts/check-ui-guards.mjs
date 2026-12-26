import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_ROOTS = ["web/src", "shared/design-system"];
export const DEFAULT_BASELINE_REL = "scripts/ui-guards-baseline.txt";

export const RULE_IDS = ["raw-control", "hardcoded-color", "font-11px", "page-status-color"];

const KNOWN_RULES = new Set(RULE_IDS);
const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const SCAN_EXT_RE = /\.(tsx|ts|css)$/;

const RAW_CONTROL_EXEMPT_PREFIXES = ["web/src/ui/", "shared/design-system/"];
const TOKENS_CSS_REL = "shared/design-system/tokens.css";
const PAGE_STATUS_PREFIXES = ["web/src/pages/", "web/src/components/"];

const RAW_CONTROL_RE = /<(button|input|select|table|textarea)[\s>/]/g;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\(/gi;
const CSS_CUSTOM_PROP_DECL_RE = /^\s*--[\w-]+\s*:/;
const HREF_PREFIX_RE = /href\s*=\s*(?:\{\s*)?["'`]?$/i;
const FONT_11PX_RE = /font-size:\s*11px\b|fontSize:\s*["']?11(?:px)?(?![\d.])/g;
const PAGE_STATUS_COLOR_RE =
  /--(?:status-(?:ok|active|queued|attention|fault|off|unknown)|palette-(?:good|bad|warn|info)|color-(?:success|danger|warning|error))\b/g;

export function normalizeRelPath(relPath) {
  return String(relPath).replaceAll("\\", "/");
}

export function makeRulePathKey(rule, relPath) {
  return `${rule}\t${normalizeRelPath(relPath)}`;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Masks comments with spaces while preserving line breaks and character offsets.
 * Handles `/* ... *\/` (including JSX `{/* ... *\/}`) for all extensions and `//`
 * line comments for `.ts`/`.tsx`, skipping quoted strings so URLs stay intact.
 */
export function maskComments(text, isCss = false) {
  const len = text.length;
  const out = new Array(len);
  let i = 0;
  let quote = "";
  let inBlock = false;
  let inLine = false;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : "";
    if (inBlock) {
      if (ch === "*" && next === "/") {
        out[i] = out[i + 1] = " ";
        i += 2;
        inBlock = false;
      } else {
        out[i] = ch === "\n" || ch === "\r" ? ch : " ";
        i += 1;
      }
      continue;
    }
    if (inLine) {
      if (ch === "\n" || ch === "\r") {
        out[i] = ch;
        inLine = false;
      } else {
        out[i] = " ";
      }
      i += 1;
      continue;
    }
    if (quote) {
      out[i] = ch;
      if (ch === "\\" && i + 1 < len) {
        out[i + 1] = next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = out[i + 1] = " ";
      i += 2;
      inBlock = true;
      continue;
    }
    if (!isCss && ch === "/" && next === "/" && (i === 0 || text[i - 1] !== ":")) {
      out[i] = out[i + 1] = " ";
      i += 2;
      inLine = true;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out[i] = ch;
    i += 1;
  }
  return out.join("");
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function isExcludedHexColor(lineText, colIndex) {
  if (colIndex > 0 && lineText[colIndex - 1] === "&") return true;
  return HREF_PREFIX_RE.test(lineText.slice(0, colIndex));
}

function collectRegexMatches(re, text, onMatch) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) onMatch(m);
}

export function scanFileContent(relPath, content) {
  const norm = normalizeRelPath(relPath);
  const isCss = norm.endsWith(".css");
  const isTsx = norm.endsWith(".tsx");
  const findings = [];

  const masked = maskComments(content, isCss);
  const lineStarts = buildLineStarts(content);
  const rawLines = content.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);

  const pushFinding = (rule, line) => {
    findings.push({ rule, path: norm, line, text: (rawLines[line - 1] ?? "").trim() });
  };

  // 1. raw-control (.tsx, exempt ui & design-system)
  if (isTsx && !RAW_CONTROL_EXEMPT_PREFIXES.some((p) => norm.startsWith(p))) {
    collectRegexMatches(RAW_CONTROL_RE, masked, (m) => {
      pushFinding("raw-control", offsetToLine(lineStarts, m.index));
    });
  }

  // 2. hardcoded-color (.css/.tsx/.ts, exempt tokens.css & CSS custom property declarations)
  if (norm !== TOKENS_CSS_REL) {
    for (let i = 0; i < maskedLines.length; i++) {
      const rawLine = rawLines[i] ?? "";
      const maskedLine = maskedLines[i] ?? "";
      if (isCss && CSS_CUSTOM_PROP_DECL_RE.test(rawLine)) continue;
      collectRegexMatches(HEX_COLOR_RE, maskedLine, (m) => {
        if (!isExcludedHexColor(maskedLine, m.index)) pushFinding("hardcoded-color", i + 1);
      });
      collectRegexMatches(FUNC_COLOR_RE, maskedLine, () => pushFinding("hardcoded-color", i + 1));
    }
  }

  // 3. font-11px (no exemptions)
  collectRegexMatches(FONT_11PX_RE, masked, (m) => {
    pushFinding("font-11px", offsetToLine(lineStarts, m.index));
  });

  // 4. page-status-color (web/src/pages/** and web/src/components/**)
  if (PAGE_STATUS_PREFIXES.some((p) => norm.startsWith(p))) {
    collectRegexMatches(PAGE_STATUS_COLOR_RE, masked, (m) => {
      pushFinding("page-status-color", offsetToLine(lineStarts, m.index));
    });
  }

  return findings;
}

export function collectUiViolations(repoRoot, roots = DEFAULT_ROOTS) {
  const findings = [];
  const existingFiles = new Set();

  const walk = (absDir) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          walk(path.join(absDir, ent.name));
        }
        continue;
      }
      if (!SCAN_EXT_RE.test(ent.name) || ent.name.endsWith(".d.ts")) {
        continue;
      }
      const absFile = path.join(absDir, ent.name);
      const relPath = normalizeRelPath(path.relative(repoRoot, absFile));
      existingFiles.add(relPath);
      const content = fs.readFileSync(absFile, "utf8");
      const fileFindings = scanFileContent(relPath, content);
      for (const item of fileFindings) {
        findings.push(item);
      }
    }
  };

  for (const relRoot of roots) {
    const absRoot = path.join(repoRoot, normalizeRelPath(relRoot));
    if (fs.existsSync(absRoot)) {
      walk(absRoot);
    }
  }

  return { findings, existingFiles };
}

export function parseBaseline(text) {
  const baseline = new Map();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i].replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    if (parts.length !== 3) {
      throw new Error(
        `baseline line ${lineNo}: expected <count>\\t<rule>\\t<path>, got ${JSON.stringify(line)}`,
      );
    }
    const [countStr, rule, relPath] = parts;
    if (!/^[1-9]\d*$/.test(countStr)) {
      throw new Error(
        `baseline line ${lineNo}: invalid count ${JSON.stringify(countStr)} (must be positive integer)`,
      );
    }
    const count = Number(countStr);
    if (!KNOWN_RULES.has(rule)) {
      throw new Error(`baseline line ${lineNo}: unknown rule ${JSON.stringify(rule)}`);
    }
    if (
      relPath === "" ||
      relPath.trim() !== relPath ||
      relPath.includes("\\") ||
      relPath.startsWith("/") ||
      relPath.split("/").includes("..")
    ) {
      throw new Error(`baseline line ${lineNo}: invalid path ${JSON.stringify(relPath)}`);
    }
    const key = makeRulePathKey(rule, relPath);
    if (baseline.has(key)) {
      throw new Error(`baseline line ${lineNo}: duplicate entry for (${rule}, ${relPath})`);
    }
    baseline.set(key, count);
  }
  return baseline;
}

export function aggregateFindings(findings) {
  const counts = new Map();
  const grouped = new Map();
  for (const item of findings) {
    const normPath = normalizeRelPath(item.path);
    const key = makeRulePathKey(item.rule, normPath);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push({ line: item.line, text: item.text });
  }
  return { counts, grouped };
}

function splitRulePathKey(key) {
  const tab = key.indexOf("\t");
  return { rule: key.slice(0, tab), path: key.slice(tab + 1) };
}

function sortKeys(keys) {
  return [...keys].sort((ka, kb) => {
    const a = splitRulePathKey(ka);
    const b = splitRulePathKey(kb);
    const byRule = compareText(a.rule, b.rule);
    return byRule !== 0 ? byRule : compareText(a.path, b.path);
  });
}

export function formatBaseline(countsMap) {
  const lines = sortKeys(countsMap.keys())
    .filter((key) => countsMap.get(key) > 0)
    .map((key) => {
      const { rule, path: relPath } = splitRulePathKey(key);
      return `${countsMap.get(key)}\t${rule}\t${relPath}`;
    });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function summarizeByRule(countsMap) {
  const byRule = {};
  for (const rule of RULE_IDS) {
    byRule[rule] = 0;
  }
  for (const [key, count] of countsMap.entries()) {
    const { rule } = splitRulePathKey(key);
    byRule[rule] = (byRule[rule] ?? 0) + count;
  }
  return byRule;
}

export function diffBaselines(oldBaseline, newCounts) {
  const allKeys = sortKeys(new Set([...oldBaseline.keys(), ...newCounts.keys()]));
  const added = [];
  const removed = [];
  const increased = [];
  const decreased = [];

  for (const key of allKeys) {
    const oldVal = oldBaseline.get(key) ?? 0;
    const newVal = newCounts.get(key) ?? 0;
    const { rule, path: relPath } = splitRulePathKey(key);
    if (oldVal === 0 && newVal > 0) {
      added.push({ rule, path: relPath, from: 0, to: newVal });
    } else if (oldVal > 0 && newVal === 0) {
      removed.push({ rule, path: relPath, from: oldVal, to: 0 });
    } else if (newVal > oldVal) {
      increased.push({ rule, path: relPath, from: oldVal, to: newVal });
    } else if (newVal < oldVal) {
      decreased.push({ rule, path: relPath, from: oldVal, to: newVal });
    }
  }
  return { added, removed, increased, decreased };
}

export function evaluateUiGuards(findings, baseline, { existingFiles = null } = {}) {
  const { counts, grouped } = aggregateFindings(findings);
  const allKeys = sortKeys(new Set([...counts.keys(), ...baseline.keys()]));
  const failures = [];
  const notices = [];
  let addedViolations = 0;
  let totalViolations = 0;

  for (const key of allKeys) {
    const { rule, path: relPath } = splitRulePathKey(key);
    const actual = counts.get(key) ?? 0;
    const hasBase = baseline.has(key);
    const base = hasBase ? baseline.get(key) : 0;
    totalViolations += actual;

    if (!hasBase && actual > 0) {
      addedViolations += actual;
      failures.push({ rule, path: relPath, baseline: 0, actual, delta: actual, kind: "new", matches: grouped.get(key) ?? [] });
    } else if (hasBase && actual > base) {
      const delta = actual - base;
      addedViolations += delta;
      failures.push({ rule, path: relPath, baseline: base, actual, delta, kind: "increased", matches: grouped.get(key) ?? [] });
    } else if (hasBase && actual < base) {
      const deleted = actual === 0 && existingFiles !== null && !existingFiles.has(relPath);
      notices.push({ rule, path: relPath, baseline: base, actual, kind: deleted ? "deleted" : "reduced" });
    }
  }

  return {
    ok: failures.length === 0,
    totalViolations,
    addedViolations,
    byRule: summarizeByRule(counts),
    failures,
    notices,
  };
}

function parseArgs(argv) {
  let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let baselinePath = null;
  let roots = DEFAULT_ROOTS;
  let writeBaseline = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" && i + 1 < argv.length) {
      repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      baselinePath = argv[++i];
    } else if (arg === "--roots" && i + 1 < argv.length) {
      roots = argv[++i]
        .split(",")
        .map((s) => normalizeRelPath(s.trim()).replace(/\/+$/, ""))
        .filter(Boolean);
    } else if (arg === "--write-baseline") {
      writeBaseline = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { repoRoot, baselinePath, roots, writeBaseline, json };
}

function runCli() {
  const { repoRoot, baselinePath, roots, writeBaseline, json } = parseArgs(process.argv.slice(2));
  const resolvedBaseline = baselinePath
    ? path.isAbsolute(baselinePath)
      ? baselinePath
      : path.join(repoRoot, baselinePath)
    : path.join(repoRoot, DEFAULT_BASELINE_REL);

  const { findings, existingFiles } = collectUiViolations(repoRoot, roots);
  const { counts } = aggregateFindings(findings);

  if (writeBaseline) {
    let oldBaseline = new Map();
    if (fs.existsSync(resolvedBaseline)) {
      oldBaseline = parseBaseline(fs.readFileSync(resolvedBaseline, "utf8"));
    }
    const content = formatBaseline(counts);
    fs.mkdirSync(path.dirname(resolvedBaseline), { recursive: true });
    fs.writeFileSync(resolvedBaseline, content, "utf8");
    const diff = diffBaselines(oldBaseline, counts);
    const byRule = summarizeByRule(counts);
    const lines = content === "" ? 0 : content.trimEnd().split("\n").length;

    const relBase = normalizeRelPath(path.relative(repoRoot, resolvedBaseline));
    if (json) {
      console.log(JSON.stringify({ ok: true, mode: "write-baseline", baselinePath: relBase, scannedFiles: existingFiles.size, entries: lines, totalViolations: findings.length, byRule, diff }, null, 2));
      return;
    }
    console.log(`已写入基线 ${relBase}（${lines} 条记录，共 ${findings.length} 处违规，扫描 ${existingFiles.size} 个文件）`);
    console.log(`按规则汇总：${RULE_IDS.map((r) => `${r}=${byRule[r] ?? 0}`).join(", ")}`);
    console.log(`变更摘要：新增 ${diff.added.length} 项，移除 ${diff.removed.length} 项，增加 ${diff.increased.length} 项，减少 ${diff.decreased.length} 项`);
    return;
  }

  let baseline = new Map();
  let baselineMissing = false;
  if (fs.existsSync(resolvedBaseline)) {
    baseline = parseBaseline(fs.readFileSync(resolvedBaseline, "utf8"));
  } else {
    baselineMissing = true;
  }

  const result = evaluateUiGuards(findings, baseline, { existingFiles });
  if (json) {
    console.log(JSON.stringify({ ...result, scannedFiles: existingFiles.size, baselineEntries: baseline.size, baselineMissing }, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  if (baselineMissing) {
    console.warn(`警告：未找到基线文件 ${DEFAULT_BASELINE_REL}，按空基线检查`);
  }

  for (const notice of result.notices) {
    if (notice.kind === "deleted") {
      console.log(
        `提示（可收紧，文件已删）：[${notice.rule}] ${notice.path} 基线 ${notice.baseline} -> 0`,
      );
    } else {
      console.log(
        `提示（可收紧）：[${notice.rule}] ${notice.path} ${notice.actual} < 基线 ${notice.baseline}`,
      );
    }
  }

  if (!result.ok) {
    for (const f of result.failures) {
      const label =
        f.kind === "new"
          ? `新增 [${f.rule}] ${f.path}: ${f.actual} 处（基线无记录）`
          : `超基线 [${f.rule}] ${f.path}: ${f.actual} > 基线 ${f.baseline}（+${f.delta}）`;
      console.error(label);
      for (const m of f.matches) {
        console.error(`  ${f.path}:${m.line}  ${m.text}`);
      }
    }
    console.error(
      `UI 守卫：${result.addedViolations} 处新增违规（见上），请改用公共原语或设计变量；确属收紧后的降低，运行 --write-baseline`,
    );
    process.exit(1);
  }

  console.log(
    `UI 守卫通过（扫描 ${existingFiles.size} 个文件，基线 ${baseline.size} 项，当前违规 ${result.totalViolations} 处，${RULE_IDS.map((r) => `${r}=${result.byRule[r] ?? 0}`).join(", ")}）`,
  );
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
