import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, rm, cp, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const manifestName = ".build-identity.json";
async function hashFiles(root, files) {
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    const path = relative(root, file).replaceAll("\\", "/");
    const bytes = await readFile(file);
    hash.update(`${Buffer.byteLength(path)}:${path}:${bytes.length}:`);
    hash.update(bytes);
  }
  return hash.digest("hex");
}
async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(file)));
    else if (entry.name !== manifestName) files.push(file);
  }
  return files;
}
export async function sourceIdentity(root = REPO_ROOT) {
  const engine = resolve(root, "engine");
  const files = await walk(resolve(engine, "src"));
  for (const name of [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "tsconfig.test.json",
    "node_modules/typescript/package.json"
  ]) {
    const file = resolve(engine, name);
    if (existsSync(file)) files.push(file);
  }
  files.push(resolve(root, "tools/test-build.mjs"));
  return hashFiles(root, files);
}
export async function verifyTestBuild(root = REPO_ROOT) {
  const output = resolve(root, "engine/.test-dist");
  const path = resolve(output, manifestName);
  if (!existsSync(path)) throw new Error("test build identity missing; run npm run build:test in EEngine");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  if (manifest.schemaVersion !== 1 || manifest.sourceSha256 !== (await sourceIdentity(root))) {
    throw new Error("test build is stale: production input changed; run npm run build:test");
  }
  if (manifest.outputSha256 !== (await hashFiles(root, await walk(output)))) {
    throw new Error("test build output changed; run npm run build:test");
  }
  return manifest;
}
export async function buildTests(root = REPO_ROOT, { force = false } = {}) {
  // Unchanged source identity and untouched output: nothing to rebuild.
  if (!force) {
    try {
      const manifest = await verifyTestBuild(root);
      console.log(`test build up to date (${manifest.sourceSha256.slice(0, 12)}); --force rebuilds`);
      return manifest;
    } catch {}
  }
  const before = await sourceIdentity(root);
  const engine = resolve(root, "engine");
  const output = resolve(engine, ".test-dist");
  if (relative(engine, output) !== ".test-dist") throw new Error("invalid test output directory");
  // tsc does not remove output for deleted sources. Keep one fresh build tree.
  await rm(output, { recursive: true, force: true });
  const result = spawnSync(
    process.execPath,
    [resolve(engine, "node_modules/typescript/lib/tsc.js"), "-p", "tsconfig.test.json"],
    {
      cwd: engine,
      stdio: "inherit",
      windowsHide: true
    }
  );
  if (result.status !== 0)
    throw new Error(`test compilation failed: ${result.error?.message ?? result.status}`);
  // Browser codec Workers import this existing JS/WASM dependency; tsc only emits TS.
  const codecVendor = resolve(engine, "src/assets/codec/vendor");
  if (existsSync(codecVendor)) {
    await cp(codecVendor, resolve(output, "assets/codec/vendor"), { recursive: true });
  }
  // Procedural Mesh/GLB production now shares the native clod WASM producer.
  // The emitted Worker imports the paired JS/WASM relative to its own module.
  await cp(
    resolve(engine, "src/assets/web-cook/wasm/vendor"),
    resolve(output, "assets/web-cook/wasm/vendor"),
    { recursive: true }
  );
  await cp(resolve(engine,"src/render/assets/clouds"),resolve(output,"render/assets/clouds"),{recursive:true});
  const filterAssets = resolve(output, "render/assets/textures");
  await cp(resolve(engine, "src/render/assets/vsm"), resolve(output, "render/assets/vsm"), {
    recursive: true
  });
  await cp(resolve(engine, "src/render/assets/sssr"), resolve(output, "render/assets/sssr"), {
    recursive: true
  });
  await cp(resolve(engine, "src/render/assets/foliage"), resolve(output, "render/assets/foliage"), {
    recursive: true
  });
  await mkdir(filterAssets, { recursive: true });
  await cp(
    resolve(engine, "src/render/assets/textures/stbn_vec1.bin"),
    resolve(filterAssets, "stbn_vec1.bin")
  );
  if (before !== (await sourceIdentity(root)))
    throw new Error("source changed during test compilation; rebuild");
  const manifest = {
    schemaVersion: 1,
    recipe: "tsc -p tsconfig.test.json + pinned codec vendor + exact VSM and SSSR assets",
    node: process.version,
    dependencyScope: "conservative: engine src, configs, lock and compiler identity",
    sourceSha256: before,
    outputSha256: await hashFiles(root, await walk(output)),
    completedAt: new Date().toISOString()
  };
  await writeFile(resolve(output, manifestName), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildTests(REPO_ROOT, { force: process.argv.includes("--force") }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
