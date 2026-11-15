/** Freeze the audited source and every authored root without evaluating GN again. */
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const audit = resolve("tools/pine-forest-audit/results-2026-11-14");
const raw = resolve("D:/data/opensourceModel/forest/audit-2026-11-14-independent");
const output = resolve(process.argv[2] ?? ".local/pine-forest/source-v1");
await mkdir(output, { recursive: true });
const read = async name => JSON.parse((await readFile(resolve(audit, name), "utf8")).replace(/^\uFEFF/, ""));
const [summary, assets, semantics, textures, usage] = await Promise.all([
  "summary.json", "assets.json", "render-semantics.json", "textures.json", "material-usage.json"
].map(read));
const sourceLookFile = resolve(process.argv[3] ?? "D:/data/opensourceModel/forest/pipeline-2026-11-14/source-look-readonly/source-look.json");
const sourceLook = JSON.parse(await readFile(sourceLookFile, "utf8"));
const digest = async file => {
  const h = createHash("sha256");
  for await (const bytes of createReadStream(file)) h.update(bytes);
  return h.digest("hex");
};
assert.equal(await digest(summary.source.path), summary.source.sha256, "source changed since audit");
const names = Object.keys(summary.layout.root_placements).sort();
const prototypes = names.map((name, index) => ({ index, object: name,
  count: summary.layout.root_placements[name], ...assets.find(a => a.blender_object === name) }));
const indices = new Map(names.map((name, i) => [name, i]));
const counts = new Uint32Array(names.length);
const seen = new Set();
const camera = semantics.cameras[0];
const origin = camera.matrix_world.slice(0, 3).map(r => r[3]);
const forward = camera.matrix_world.slice(0, 3).map(r => -r[2]);
const selected = {};
const rootFile = resolve(output, "roots.f32.bin");
const file = await open(rootFile, "wx");
let page = Buffer.alloc(80 * 4096), used = 0, roots = 0;
try {
  const lines = createInterface({ input: createReadStream(resolve(raw, "census-final/layout-placements.jsonl")), crlfDelay: Infinity });
  for await (const line of lines) {
    const row = JSON.parse(line);
    const pid = row.persistent_id.filter(v => v !== 2147483647);
    if (row.parent !== "terrain_main" || pid.length !== 1) continue;
    const prototype = indices.get(row.object);
    assert.notEqual(prototype, undefined, row.object);
    const key = `${prototype}/${pid[0]}`;
    assert(!seen.has(key), `duplicate root ${key}`);
    seen.add(key);
    const offset = used * 80;
    row.matrix.flat().forEach((v, axis) => {
      assert(Number.isFinite(v));
      page.writeFloatLE(v, offset + axis * 4);
    });
    page.writeUInt32LE(prototype, offset + 64);
    page.writeInt32LE(pid[0], offset + 68);
    page.writeUInt32LE(roots, offset + 72);
    page.writeUInt32LE(0, offset + 76);
    counts[prototype]++;
    roots++;
    if (++used === 4096) { await file.write(page); used = 0; }
    const position = row.matrix.slice(0, 3).map(r => r[3]);
    const delta = position.map((v, i) => v - origin[i]);
    const distance = Math.hypot(...delta);
    const facing = delta.reduce((n, v, i) => n + v * forward[i], 0) / Math.max(distance, 1e-6);
    const type = prototypes[prototype].type;
    if (distance > 3 && facing > .15 && ["large_tree", "grass", "rock"].includes(type) &&
        (!selected[type] || distance < selected[type].distance))
      selected[type] = { object: row.object, root_key: key, position, distance,
        bounds: prototypes[prototype].bounds_metres };
  }
  if (used) await file.write(page.subarray(0, used * 80));
  await file.sync();
} finally { await file.close(); }
assert.equal(roots, 881649);
for (const p of prototypes) assert.equal(counts[p.index], p.count, p.object);
const towardCamera = point => {
  const d = [origin[0] - point[0], origin[1] - point[1], 0];
  const n = Math.hypot(...d);
  return d.map(v => v / n);
};
const pose = (anchor, distance, height, targetHeight) => {
  assert(anchor, "representative camera anchor missing");
  const direction = towardCamera(anchor.position);
  return { eye: anchor.position.map((v, i) => v + direction[i] * distance + (i === 2 ? height : 0)),
    target: anchor.position.map((v, i) => v + (i === 2 ? targetHeight : 0)), up: [0, 0, 1],
    anchor: anchor.root_key, lens: 35 };
};
const tree = selected.large_tree;
const cameras = [
  { id: "trunk-near", purpose: "near trunk, bark normal and displacement", ...pose(tree, 3, 1.7, 1.9) },
  { id: "canopy-up", purpose: "canopy silhouette, needles and fine branches", ...pose(tree, 4, 1.7, tree.bounds[2] * .65) },
  { id: "dense-forest", purpose: "authored camera, dense forest and water", matrix_world: camera.matrix_world, ...camera.data },
  { id: "grass-near", purpose: "grass and ground cover at grazing angle", ...pose(selected.grass, .8, .45, .15) },
  { id: "road-rock", purpose: "rock contact, terrain and path blend", ...pose(selected.rock, 4, 1.7, .4) },
  { id: "terrain-far", purpose: "terrain extent and distant canopy", eye: [40, -60, 35], target: [-20, -15, 4], up: [0, 0, 1], lens: 25 },
  { id: "needle-backlight", purpose: "needle coverage and transmitted light", ...pose(tree, 6, 2, tree.bounds[2] * .45) },
  { id: "lod-transition", purpose: "fixed near/far transition path", ...pose(tree, 18, 1.7, tree.bounds[2] * .45),
    trajectory: { anchor: tree.root_key, distances: [4, 8, 12, 18, 25, 40], seconds: 12 } }
];
const write = (name, value) => writeFile(resolve(output, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
await write("cameras.json", { frame: 37, resolution: [1920, 1080], seed: 0,
  view: semantics.render_settings.main_scene.view, cameras, selected,
  gn_selection_camera: "Camera1 remains unchanged; comparison cameras have independent names" });
const materials = summary.literal_render_materials.map(name => {
  const measured = sourceLook.materials.find(m => m.name === name);
  assert(measured, `missing literal material ${name}`);
  const forest = semantics.materials.find(m => m.name === name);
  return { ...forest, name, forest_material: summary.forest_materials.includes(name),
  publish: summary.forest_materials.includes(name),
  source_parameters: measured.parameters, source_graph: measured.graph,
  linked_inputs: usage.find(u => u.name === name),
  policy: "preserve source shader for reference; conversion must retain or explicitly validate every lobe",
  spec_status: "source expression frozen; conversion/bake output not yet qualified" };
});
await write("materials.json", materials);
const members = semantics.members.map(m => {
  const publish = m.collections.includes('hand_placed_assets') || m.object === 'terrain_main';
  if (!publish) {
    const [x, y] = m.matrix_world.slice(0, 2).map(row => row[3]);
    assert(x > 112 && x < 121 && y > -107 && y < -96,
      `ordinary member outside measured display area requires review: ${m.object}`);
  }
  return { ...m, baseline_preserved: true, publish,
    publication_reason: publish ? 'authored terrain or hand_placed_assets' :
      'source-library display placement in measured x112..121/y-107..-96 workshop; preserve referenced definitions, exclude only this ordinary display row; not an optimization saving' };
});
assert.equal(members.filter(m => m.publish).length, 11);
await write("members.json", { ordinary: members,
  generated_globals: [{ object: "river_water", publish: true, frame: 37, triangles: 483328 }],
  policy: "all 140 literal ordinary members remain in source baseline; release 11 authored members + water, exclude 129 explicit workshop displays; preserve all 881649 scatter roots and every referenced prototype definition" });
await write("prototypes.json", prototypes);
await write("textures.json", textures);
await write("source-look.json", sourceLook);
const products = {};
for (const name of ["roots.f32.bin", "cameras.json", "materials.json", "members.json", "prototypes.json", "textures.json", "source-look.json"])
  products[name] = await digest(resolve(output, name));
await write("manifest.json", { schema: "pine-source-manifest-v1", source: summary.source,
  frame: 37, gn_camera: "Camera1", root_count: roots, prototype_count: prototypes.length,
  root_layout: { stride: 80, matrix: "16 little-endian f32 row-major Blender world metres",
    prototype: 64, persistent_id: 68, persistent_id_type: "signed i32 little-endian", source_ordinal: 72, reserved: 76,
    identity: "prototype object name + full one-term persistent ID; never truncated or regenerated" },
  material_count: materials.length, forest_material_count: summary.forest_materials.length,
  publication_material_count: materials.filter(m => m.publish).length,
  publication_ordinary_mesh_count: members.filter(m => m.publish).length,
  excluded_workshop_display_placements: members.filter(m => !m.publish).length,
  products, baseline: "unmodified source Render graph; Cycles material displacement is evaluated by reference renderer",
  quality: { silhouette_iou_proposal: .99, regional_coverage_relative_error_proposal: .02,
    require_visual_review: true, forbid_missing_roots: true } });
console.log({ output, roots, prototypes: prototypes.length, cameras: cameras.length, selected });
