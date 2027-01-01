#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI_ROOT = path.resolve(REPO_ROOT, "berth", "ui");

function assertValidCheckFile(candidate, sourceLabel) {
  if (path.extname(candidate) !== ".mjs") {
    throw new Error(`${sourceLabel} must point to a .mjs file: ${candidate}`);
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new Error(`${sourceLabel} does not exist: ${candidate}`);
  }
  return path.resolve(candidate);
}

function resolveCheckBin() {
  if (process.env.BERTH_UI_SDK_CHECK) {
    return assertValidCheckFile(path.resolve(process.env.BERTH_UI_SDK_CHECK.trim()), "BERTH_UI_SDK_CHECK");
  }
  if (process.env.BERTH_REPO_DIR) {
    return assertValidCheckFile(
      path.resolve(process.env.BERTH_REPO_DIR.trim(), "packages", "ui-sdk", "bin", "check.mjs"),
      "BERTH_REPO_DIR",
    );
  }
  const localCandidate = path.resolve(UI_ROOT, "node_modules", "@berth", "ui-sdk", "bin", "check.mjs");
  if (fs.existsSync(localCandidate) && fs.statSync(localCandidate).isFile()) {
    return localCandidate;
  }
  const siblingCandidate = path.resolve(REPO_ROOT, "..", "berth", "packages", "ui-sdk", "bin", "check.mjs");
  if (fs.existsSync(siblingCandidate) && fs.statSync(siblingCandidate).isFile()) {
    return siblingCandidate;
  }
  throw new Error(`Could not locate @berth/ui-sdk/bin/check.mjs (checked ${localCandidate} and ${siblingCandidate}).`);
}

function hasAncestorPackage(startDir, packageName) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, "node_modules", packageName))) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function buildFallbackArgs(fallbackParentUrl) {
  const hooksSource = [
    `const fallbackParentUrl = ${JSON.stringify(fallbackParentUrl)};`,
    "export async function resolve(specifier, context, nextResolve) {",
    "  try {",
    "    return await nextResolve(specifier, context);",
    "  } catch (err) {",
    "    if (err && err.code === 'ERR_MODULE_NOT_FOUND' && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('#') && !specifier.includes(':')) {",
    "      return await nextResolve(specifier, { ...context, parentURL: fallbackParentUrl });",
    "    }",
    "    throw err;",
    "  }",
    "}",
  ].join("\n");
  const hooksUrl = `data:text/javascript;base64,${Buffer.from(hooksSource, "utf8").toString("base64")}`;
  const regSource = `import { register } from "node:module"; register(${JSON.stringify(hooksUrl)});`;
  const regUrl = `data:text/javascript;base64,${Buffer.from(regSource, "utf8").toString("base64")}`;
  return ["--import", regUrl];
}

const checkBin = resolveCheckBin();
const nodeArgs = ["--max-old-space-size=8192"];
const env = { ...process.env };
const uiNodeModules = path.join(UI_ROOT, "node_modules");
if (!hasAncestorPackage(path.dirname(checkBin), "typescript") && fs.existsSync(uiNodeModules)) {
  nodeArgs.push(...buildFallbackArgs(pathToFileURL(path.join(UI_ROOT, "package.json")).href));
  env.NODE_PATH = env.NODE_PATH ? `${uiNodeModules}${path.delimiter}${env.NODE_PATH}` : uiNodeModules;
}
nodeArgs.push(
  checkBin,
  "--root",
  UI_ROOT,
  "--namespace",
  "mistral",
  "--entry",
  "src/index.tsx",
  "--i18n-dir",
  "src/i18n",
);

const res = spawnSync(process.execPath, nodeArgs, {
  cwd: REPO_ROOT,
  env,
  stdio: "inherit",
});
process.exit(res.status ?? 1);
