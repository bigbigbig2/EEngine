import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const MANIFEST_PATH = path.join(REPO_ROOT, ".local", "tools", "toolchain-manifest.json");

export async function loadPlaywright() {
  const pwPath = path.join(REPO_ROOT, "validation", "node_modules", "playwright-core", "index.mjs");
  if (!fs.existsSync(pwPath)) {
    throw new Error(`playwright-core not found at ${pwPath}`);
  }
  return import(pathToFileURL(pwPath).href);
}

let cachedManifest = null;

export function loadToolchainManifest() {
  if (cachedManifest) {
    return cachedManifest;
  }
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Toolchain manifest not found at ${MANIFEST_PATH}`);
  }
  cachedManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  return cachedManifest;
}

export function runAuditPython(scriptPath, args = [], options = {}) {
  const manifest = loadToolchainManifest();
  const py = manifest.pythonAudit;
  if (!py?.ready) {
    throw new Error("Python audit stack is not ready in toolchain-manifest.json");
  }
  const env = {
    ...process.env,
    ...(options.env || {}),
    PYTHONPATH: py.sitePackages,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1"
  };
  const result = spawnSync(py.exe, [scriptPath, ...args], {
    cwd: options.cwd || REPO_ROOT,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 600_000
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowNonZero) {
    const tail = `${result.stdout || ""}\n${result.stderr || ""}`.trim().slice(-2000);
    throw new Error(`Python exited ${result.status} (${path.basename(scriptPath)}):\n${tail}`);
  }
  return result;
}

export function runBlenderHeadless(scriptPath, scriptArgs = [], options = {}) {
  const manifest = loadToolchainManifest();
  const blender = manifest.blender;
  if (!blender?.ready) {
    throw new Error("Blender is not ready in toolchain-manifest.json");
  }
  const result = spawnSync(blender.exe, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", scriptPath, "--", ...scriptArgs], {
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 600_000
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowNonZero) {
    const tail = `${result.stdout || ""}\n${result.stderr || ""}`.trim().slice(-2000);
    throw new Error(`Blender exited ${result.status}:\n${tail}`);
  }
  return result;
}
