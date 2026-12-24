import fs from "node:fs";
import path from "node:path";

export const ENV_SANDBOX_ROOT = "MISTRAL_TEST_SANDBOX_ROOT";
export const SANDBOX_PREFIX = "mistral-test-sandbox-";

export function isTestMode() {
  if (process.env[ENV_SANDBOX_ROOT]) return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.env.VITEST) return true;
  if (process.execArgv.includes("--test") || process.argv.includes("--test")) return true;
  return false;
}

function hasUnsafePrefix(raw) {
  if (typeof raw !== "string" || raw.length === 0) return true;
  if (raw.includes("\0")) return true;
  if (
    raw.startsWith("\\\\?\\") ||
    raw.startsWith("\\\\.\\") ||
    raw.startsWith("//?/") ||
    raw.startsWith("//./")
  ) {
    return true;
  }
  if (raw.startsWith("\\\\") || raw.startsWith("//")) return true;
  return false;
}

export function checkTrashPath(rawTarget) {
  const parts = String(rawTarget)
    .replace(/\\/g, "/")
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === "$recycle.bin" || seg === ".trash" || seg === ".trashes") {
      throw new Error(`safefs: 测试模式下拒绝回收站操作: ${rawTarget}`);
    }
    if (
      seg === ".local" &&
      i + 2 < parts.length &&
      parts[i + 1] === "share" &&
      parts[i + 2] === "trash"
    ) {
      throw new Error(`safefs: 测试模式下拒绝回收站操作: ${rawTarget}`);
    }
  }
}

function resolveWithAncestors(absTarget) {
  let cur = path.normalize(absTarget);
  const tails = [];
  for (;;) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(cur);
          if (hasUnsafePrefix(real)) {
            throw new Error(`safefs: 测试模式下拒绝不安全路径: ${real}`);
          }
          return path.resolve(real, ...tails.reverse());
        } catch (err) {
          if (err && err.code === "ENOENT") {
            const linkTarget = fs.readlinkSync(cur);
            const resolved = path.isAbsolute(linkTarget)
              ? path.normalize(linkTarget)
              : path.resolve(path.dirname(cur), linkTarget);
            if (hasUnsafePrefix(resolved)) {
              throw new Error(`safefs: 测试模式下拒绝不安全路径: ${resolved}`);
            }
            return path.resolve(resolved, ...tails.reverse());
          }
          throw err;
        }
      }
      const real = fs.realpathSync(cur);
      if (hasUnsafePrefix(real)) {
        throw new Error(`safefs: 测试模式下拒绝不安全路径: ${real}`);
      }
      return path.resolve(real, ...tails.reverse());
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
      const parent = path.dirname(cur);
      if (parent === cur) {
        throw new Error(`safefs: 测试模式下拒绝操作临时根之外的路径: ${absTarget}`);
      }
      tails.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isStrictlyInside(target, root) {
  const isWin = process.platform === "win32";
  const t = isWin ? path.resolve(target).toLowerCase() : path.resolve(target);
  const r = isWin ? path.resolve(root).toLowerCase() : path.resolve(root);
  const rel = path.relative(r, t);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(".." + path.sep)) {
    return false;
  }
  if (path.isAbsolute(rel)) return false;
  return true;
}

export function validatePath(target) {
  if (!isTestMode()) return;
  const root = process.env[ENV_SANDBOX_ROOT];
  if (!root) {
    throw new Error("safefs: 测试未经沙箱入口启动（缺少 MISTRAL_TEST_SANDBOX_ROOT）");
  }
  if (hasUnsafePrefix(target) || hasUnsafePrefix(root)) {
    throw new Error(`safefs: 测试模式下拒绝不安全路径: ${target}`);
  }
  checkTrashPath(target);
  const absTarget = path.resolve(target);
  const absRoot = path.resolve(root);
  checkTrashPath(absTarget);
  const realRoot = resolveWithAncestors(absRoot);
  const realTarget = resolveWithAncestors(absTarget);
  checkTrashPath(realTarget);
  if (!isStrictlyInside(realTarget, realRoot)) {
    throw new Error(`safefs: 测试模式下拒绝操作临时根之外的路径: ${target}`);
  }
}

export async function safeRm(target, options) {
  validatePath(target);
  return fs.promises.rm(target, options);
}

export async function safeUnlink(target) {
  validatePath(target);
  return fs.promises.unlink(target);
}

export async function safeRename(oldPath, newPath) {
  validatePath(oldPath);
  validatePath(newPath);
  return fs.promises.rename(oldPath, newPath);
}

export function removeSandboxRootSync(root) {
  if (!isTestMode()) return;
  const envRoot = process.env[ENV_SANDBOX_ROOT];
  if (!envRoot) {
    throw new Error("safefs: 测试未经沙箱入口启动（缺少 MISTRAL_TEST_SANDBOX_ROOT）");
  }
  if (hasUnsafePrefix(root) || hasUnsafePrefix(envRoot)) {
    throw new Error(`safefs: 测试模式下拒绝不安全路径: ${root}`);
  }
  checkTrashPath(root);
  const absRoot = path.resolve(root);
  const absEnv = path.resolve(envRoot);
  if (!fs.existsSync(absRoot)) return;
  const realRoot = fs.realpathSync(absRoot);
  const realEnv = fs.realpathSync(absEnv);
  if (!path.basename(realRoot).startsWith(SANDBOX_PREFIX)) {
    throw new Error(`safefs: 测试模式下拒绝删除非沙箱根目录: ${realRoot}`);
  }
  const same =
    process.platform === "win32"
      ? realRoot.toLowerCase() === realEnv.toLowerCase()
      : realRoot === realEnv;
  if (!same) {
    throw new Error(`safefs: 测试模式下拒绝删除非本进程沙箱根目录: ${realRoot}`);
  }
  checkTrashPath(realRoot);
  fs.rmSync(realRoot, { recursive: true, force: true });
}
