/** Exact-matrix placement pilot for one validated, normalized single-mesh source.
 * Small explicit nodes are intentional here: no approximate TRS conversion is
 * introduced just to exercise EXT. The full forest's bounded EXT path is pending.
 */
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, open } from "node:fs/promises";
import { resolve, dirname, relative, isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { readOfflineCatalog } from "../../engine/tools/offline-asset-catalog.mjs";

const [object, sourceArg, outputArg] = process.argv.slice(2);
assert(object && sourceArg && outputArg, "object prototype.gltf output-directory");
const source = resolve(sourceArg), output = resolve(outputArg);
await mkdir(output, { recursive: true });
const manifestDirectory = resolve(".local/pine-forest/source-v3");
const prototypes = JSON.parse(await readFile(join(manifestDirectory, "prototypes.json"), "utf8"));
const prototype = prototypes.find(p => p.object === object);
assert(prototype && prototype.count <= 4096, "single-prototype pilot capacity");
const document = JSON.parse(await readFile(source, "utf8"));
assert.equal(document.meshes.length, 1);
assert.equal(document.nodes.length, 1, "pilot requires a normalized one-node source");
const sourceCatalog = await readOfflineCatalog(source);
try {
  assert.equal(sourceCatalog.placements.length, 1);
  for await (const row of sourceCatalog.placements)
    assert.deepEqual(row.transform, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
} finally { await sourceCatalog.close(); }
function remapUri(uri) {
  assert(!isAbsolute(uri) && !uri.includes(":"), "prototype source must have relative dependencies");
  const path = resolve(dirname(source), decodeURIComponent(uri));
  return relative(output, path).replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/");
}
for (const item of [...document.buffers, ...(document.images ?? [])]) if (item.uri) item.uri = remapUri(item.uri);
const nodes = [], identities = [], expectedMatrices = [];
const file = await open(join(manifestDirectory, "roots.f32.bin"), "r");
try {
  const page = Buffer.alloc(80 * 4096);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await file.read(page, 0, page.length, offset);
    if (!bytesRead) break;
    assert.equal(bytesRead % 80, 0);
    for (let at = 0; at < bytesRead; at += 80) {
      if (page.readUInt32LE(at + 64) !== prototype.index) continue;
      const matrix = Array.from({ length: 16 }, (_, axis) => page.readFloatLE(at + axis * 4));
      // B: Blender (x,y,z) -> glTF (x,z,-y); M' = B M B^-1.
      const axes = [0, 2, 1], signs = [1, 1, -1], gltf = Array(16).fill(0);
      for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 3; column++)
          gltf[column * 4 + row] = signs[row] * signs[column] * matrix[axes[row] * 4 + axes[column]];
        gltf[12 + row] = signs[row] * matrix[axes[row] * 4 + 3];
      }
      gltf[15] = 1;
      nodes.push({ name: `${object}/${page.readInt32LE(at + 68)}`, mesh: 0, matrix: gltf });
      identities.push({ node: nodes.length - 1, object, persistent_id: page.readInt32LE(at + 68),
        source_ordinal: page.readUInt32LE(at + 72) });
      expectedMatrices.push(gltf);
    }
    offset += bytesRead;
  }
} finally { await file.close(); }
assert.equal(nodes.length, prototype.count);
document.nodes = nodes;
document.scene = 0;
document.scenes = [{ name: `${object}-authored-placement-pilot`, nodes: nodes.map((_, i) => i) }];
const path = join(output, "scene.gltf");
await writeFile(path, JSON.stringify(document), { flag: "wx" });
const catalog = await readOfflineCatalog(path);
try {
  assert.deepEqual(catalog.tasks.map(t => [t.mesh, t.primitive, t.material, t.triangles]),
    sourceCatalog.tasks.map(t => [t.mesh, t.primitive, t.material, t.triangles]));
  assert.equal(catalog.placements.length, prototype.count);
  let i = 0;
  for await (const row of catalog.placements) {
    assert.equal(row.node, i);
    assert.equal(row.mesh, 0);
    for (let axis = 0; axis < 16; axis++)
      assert(Object.is(row.transform[axis], expectedMatrices[i][axis]) ||
        (row.transform[axis] === 0 && expectedMatrices[i][axis] === 0), `world matrix ${i}/${axis}`);
    i++;
  }
  assert.equal(i, prototype.count);
} finally { await catalog.close(); }
await writeFile(join(output, "source-map.json"), JSON.stringify({ object, identities }, null, 2) + "\n", { flag: "wx" });
const report = { status: "passed", object, root_count: nodes.length, meshes: document.meshes.length,
  triangles_cooked: 0, matrix_components_checked: nodes.length * 16,
  source_gltf_sha256: createHash("sha256").update(await readFile(source)).digest("hex"),
  output_gltf_sha256: createHash("sha256").update(await readFile(path)).digest("hex"),
  scope: "single-prototype shared-mesh and external-image Catalog verification; this command does not run Cook or full forest assembly" };
await writeFile(join(output, "verification.json"), JSON.stringify(report, null, 2) + "\n");
console.log(report);
