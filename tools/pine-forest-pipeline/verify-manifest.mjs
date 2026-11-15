import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const directory = resolve(process.argv[2] ?? ".local/pine-forest/source-v2");
const read = async name => JSON.parse((await readFile(resolve(directory, name), "utf8")).replace(/^\uFEFF/, ""));
const manifest = await read("manifest.json");
async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
for (const [name, hash] of Object.entries(manifest.products)) assert.equal(await digest(resolve(directory, name)), hash, name);
assert.equal(await digest(manifest.source.path), manifest.source.sha256);
const [prototypes, materials, members, cameras, look] = await Promise.all([
  "prototypes.json", "materials.json", "members.json", "cameras.json", "source-look.json"
].map(read));
assert.equal(prototypes.length, 131);
assert.equal(cameras.cameras.length, 8);
assert.equal(new Set(cameras.cameras.map(c => c.id)).size, 8);
assert.equal(materials.length, 46);
assert.equal(materials.filter(m => m.forest_material).length, 31);
assert.equal(members.ordinary.length, 140);
assert(members.ordinary.every(m => m.baseline_preserved));
assert.equal(members.ordinary.filter(m => m.publish).length, 11);
assert.equal(members.ordinary.filter(m => !m.publish).length, 129);
assert.equal(members.generated_globals.length, 1);
assert(look.compositor.nodes.length > 0);
assert.equal(look.lights.length, 2);
const materialNames = new Set(materials.map(m => m.name));
for (const member of members.ordinary) for (const name of member.materials) assert(materialNames.has(name), `${member.object}/${name}`);
for (const material of materials) {
  assert(material.source_graph, material.name);
  for (const node of material.source_graph.nodes) if (node.node_tree)
    assert(look.shader_groups.some(g => g.name === node.node_tree.name), `missing group ${material.name}/${node.node_tree.name}`);
}
const rootFile = resolve(directory, "roots.f32.bin");
assert.equal((await stat(rootFile)).size, 881649 * 80);
const rootBytes = await readFile(rootFile);
let count = 0;
const counts = new Uint32Array(131), seen = new Set();
const lines = createInterface({ input: createReadStream("D:/data/opensourceModel/forest/audit-2026-11-14-independent/census-final/layout-placements.jsonl"), crlfDelay: Infinity });
const ids = new Map(prototypes.map(p => [p.object, p.index]));
for await (const line of lines) {
  const row = JSON.parse(line);
  const pid = row.persistent_id.filter(v => v !== 2147483647);
  if (row.parent !== "terrain_main" || pid.length !== 1) continue;
  const offset = count * 80;
  const prototype = rootBytes.readUInt32LE(offset + 64);
  assert.equal(prototype, ids.get(row.object));
  assert.equal(rootBytes.readInt32LE(offset + 68), pid[0]);
  assert.equal(rootBytes.readUInt32LE(offset + 72), count);
  assert.equal(rootBytes.readUInt32LE(offset + 76), 0);
  row.matrix.flat().forEach((value, axis) => assert(Object.is(rootBytes.readFloatLE(offset + axis * 4), Math.fround(value)), `${count}/${axis}`));
  const key = `${prototype}/${pid[0]}`;
  assert(!seen.has(key));
  seen.add(key);
  counts[prototype]++;
  count++;
}
assert.equal(count, 881649);
for (const p of prototypes) assert.equal(counts[p.index], p.count, p.object);
const report = { status: "passed", root_count: count, matrix_f32_components_checked: count * 16,
  prototype_count: prototypes.length, material_count: materials.length,
  ordinary_members: members.ordinary.length, source_blend_unchanged: true,
  note: "Source closure and exact binary identity verification; not conversion/image/performance qualification" };
await writeFile(resolve(directory, "verification.json"), JSON.stringify(report, null, 2) + "\n");
console.log(report);
