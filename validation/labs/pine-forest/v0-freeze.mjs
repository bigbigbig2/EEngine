import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { hashFile } from "../../../engine/tools/asset-compiler-store.mjs";
import { pineV0Protocol } from "./v0-protocol.mjs";

const [sealPath, cameraPath, output] = process.argv.slice(2);
assert(sealPath && cameraPath && output, "Usage: v0-freeze.mjs <cook-input.json> <authored-cameras.json> <new-protocol.json>");
const readJson = (bytes) => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sealBytes = await readFile(sealPath);
const manifest = readJson(sealBytes);
assert.equal(manifest.status, "cook_input_ready");
const sourceRoot = await realpath(dirname(sealPath));
const files = new Set();
async function verify(entry, path) {
  const info = await stat(path);
  assert(info.isFile() && info.size === entry.bytes, `Frozen input size mismatch: ${entry.path}`);
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(await hashFile(path), entry.sha256, `Frozen input hash mismatch: ${entry.path}`);
}
for (const entry of manifest.files) {
  const path = await realpath(resolve(sourceRoot, entry.path));
  const local = relative(sourceRoot, path);
  assert(local && local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local), `Invalid frozen input: ${entry.path}`);
  assert(!files.has(path), `Duplicate frozen input: ${entry.path}`);
  await verify(entry, path);
  files.add(path);
}
const gltf = manifest.files.find((entry) => entry.path === "forest.gltf");
assert(gltf, "Missing forest.gltf from freeze seal");
await verify(manifest.immutableSource, manifest.immutableSource.path);
const cameraBytes = await readFile(cameraPath);
const protocol = pineV0Protocol(readJson(cameraBytes), {
  manifestSha256: sha256(sealBytes),
  sourceFiles: files.size,
  sourceBytes: manifest.files.reduce((bytes, entry) => bytes + entry.bytes, 0),
  gltfSha256: gltf.sha256,
  blendSha256: manifest.immutableSource.sha256,
  camerasSha256: sha256(cameraBytes)
});
const bytes = JSON.stringify(protocol, null, 2) + "\n";
await writeFile(output, bytes, { flag: "wx" });
console.log(JSON.stringify({ output, sha256: sha256(bytes), shots: Object.keys(protocol.shots) }));
