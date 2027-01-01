import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FRONTEND_HARD_LIMIT = 600;
export const FRONTEND_RATCHET_THRESHOLD = 550;
export const DEFAULT_ROOTS = ["berth/ui/src", "extension/src"];
export const DEFAULT_BASELINE_REL = "scripts/line-growth-baseline.txt";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "bin", "extdist"]);

export function countLines(text) {
  return text.split(/\r?\n/).length;
}

export function parseBaseline(text) {
  const baseline = new Map();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    if (parts.length !== 2) {
      throw new Error(`baseline line ${i + 1}: expected <lines>\\t<path>, got ${JSON.stringify(line)}`);
    }
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count <= 0) {
      throw new Error(`baseline line ${i + 1}: invalid line count ${JSON.stringify(parts[0])}`);
    }
    const relPath = parts[1];
    if (
      relPath === "" ||
      relPath.trim() !== relPath ||
      relPath.includes("\\") ||
      relPath.startsWith("/") ||
      relPath.includes("..")
    ) {
      throw new Error(`baseline line ${i + 1}: invalid path ${JSON.stringify(relPath)}`);
    }
    if (baseline.has(relPath)) {
      throw new Error(`baseline line ${i + 1}: duplicate path ${JSON.stringify(relPath)}`);
    }
    baseline.set(relPath, count);
  }
  return baseline;
}

export function collectFrontendLineCounts(repoRoot, roots = DEFAULT_ROOTS) {
  const counts = new Map();
  const walk = (absDir) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          walk(path.join(absDir, ent.name));
        }
        continue;
      }
      if (!/\.(ts|tsx)$/.test(ent.name) || ent.name.endsWith(".d.ts")) {
        continue;
      }
      const absFile = path.join(absDir, ent.name);
      const rel = path.relative(repoRoot, absFile).replaceAll("\\", "/");
      const text = fs.readFileSync(absFile, "utf8");
      counts.set(rel, countLines(text));
    }
  };
  for (const relRoot of roots) {
    const absRoot = path.join(repoRoot, relRoot);
    if (fs.existsSync(absRoot)) {
      walk(absRoot);
    }
  }
  return counts;
}

export function checkFrontendLineRatchet(
  actual,
  baseline,
  roots = DEFAULT_ROOTS,
  { threshold = FRONTEND_RATCHET_THRESHOLD, hardLimit = FRONTEND_HARD_LIMIT } = {},
) {
  const inScope = (relPath) =>
    (relPath.endsWith(".ts") || relPath.endsWith(".tsx")) &&
    roots.some((r) => relPath === r || relPath.startsWith(`${r}/`));

  const allPaths = new Set();
  for (const p of actual.keys()) allPaths.add(p);
  for (const p of baseline.keys()) {
    if (inScope(p)) allPaths.add(p);
  }

  const violations = [];
  for (const p of [...allPaths].sort()) {
    const hasActual = actual.has(p);
    const cur = actual.get(p);
    const hasBase = baseline.has(p);
    const base = baseline.get(p);
    if (hasBase && !hasActual) {
      violations.push(`${p}: deleted (baseline ${base}); remove via go run ./scripts/refresh_line_baseline.go`);
    } else if (hasBase && cur > base) {
      violations.push(`${p}: ${cur} lines > baseline ${base}; files over ${threshold} lines may only shrink, split first`);
    } else if (hasBase && cur <= threshold) {
      violations.push(`${p}: ${cur} lines <= ${threshold} (baseline ${base}); remove via go run ./scripts/refresh_line_baseline.go`);
    } else if (hasBase && cur < base) {
      violations.push(`${p}: ${cur} lines < baseline ${base}; tighten baseline via go run ./scripts/refresh_line_baseline.go`);
    } else if (!hasBase && hasActual && cur > hardLimit) {
      violations.push(`${p}: ${cur} lines > hard limit ${hardLimit} (and > ratchet ${threshold}, not in baseline); split file`);
    } else if (!hasBase && hasActual && cur > threshold) {
      violations.push(`${p}: ${cur} lines > ${threshold} and not in baseline; split to <= ${threshold} lines`);
    }
  }
  return violations;
}

function parseArgs(argv) {
  let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let baselinePath = null;
  let roots = DEFAULT_ROOTS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" && i + 1 < argv.length) {
      repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      baselinePath = argv[++i];
    } else if (arg === "--roots" && i + 1 < argv.length) {
      roots = argv[++i]
        .split(",")
        .map((s) => s.trim().replaceAll("\\", "/").replace(/\/+$/, ""))
        .filter(Boolean);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { repoRoot, baselinePath, roots };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { repoRoot, baselinePath, roots } = parseArgs(process.argv.slice(2));
  const resolvedBaseline = baselinePath
    ? path.isAbsolute(baselinePath)
      ? baselinePath
      : path.join(repoRoot, baselinePath)
    : path.join(repoRoot, DEFAULT_BASELINE_REL);

  let baseline = new Map();
  if (fs.existsSync(resolvedBaseline)) {
    baseline = parseBaseline(fs.readFileSync(resolvedBaseline, "utf8"));
  } else {
    console.warn(`baseline ${DEFAULT_BASELINE_REL} not found; checking all files against thresholds ${FRONTEND_RATCHET_THRESHOLD}/${FRONTEND_HARD_LIMIT}`);
  }
  const actual = collectFrontendLineCounts(repoRoot, roots);
  const violations = checkFrontendLineRatchet(actual, baseline, roots);
  if (violations.length > 0) {
    console.error(`Frontend line-growth ratchet failed (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  ${v}`);
    }
    process.exit(1);
  }
  console.log(`Frontend line-growth ratchet OK (${actual.size} files checked in ${roots.join(", ")})`);
}
