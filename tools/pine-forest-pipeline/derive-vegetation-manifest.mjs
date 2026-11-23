/**
 * Derive the vegetation assembly manifest for Pine Forest from the frozen cook source.
 *
 *   node tools/pine-forest-pipeline/derive-vegetation-manifest.mjs <cook-source-dir> <source-v3-dir> <out-dir>
 *
 * Inputs (read-only): forest.gltf, placement-identities.u32.bin, placement-expected.f32.bin,
 * source-assembly.json from the cook source; prototypes.json and roots.f32.bin from source-v3.
 * Rows are grouped into plants by (prototype, source root ordinal); every prototype whose
 * template has more than one component is an assembly (Pine: 17). The plant transform is the
 * authored root; part transforms are recovered once per assembly and every row is checked
 * against the frozen placement (see the vegetation decision log, M1-2). High-count
 * single-component prototypes become scatter placements; everything else stays ordinary.
 * The frozen source is not modified; the manifest only names the glTF nodes it replaces.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ASSEMBLY_MANIFEST_SCHEMA,
  PLANT_ROW_BYTES,
  PLANT_ROW_FIELDS,
  SCATTER_ROW_BYTES,
  SCATTER_ROW_FIELDS,
  DEFAULT_PLANT_TINT,
  classifyAssembly,
  composePlacement,
  invertAffine,
  matrixError,
  mul4,
  placementWithinTolerance,
  plantSeed,
  sha256,
  validateAssemblyManifest
} from "../../engine/tools/vegetation/assembly-manifest.mjs";

/**
 * Scatter rule (decision log M1-2): single component, p95 world radius ≤ 1.5 m and at least
 * 32 roots. Patches mix every scatter prototype of a cell (§5.8), so low-count small props
 * join patches instead of staying top-level; hand-placed singletons and large props stay ordinary.
 */
export const SCATTER_MIN_ROOTS = 32;
export const SCATTER_MAX_RADIUS_METRES = 1.5;

const [sourceArg, metaArg, outArg] = process.argv.slice(2);
assert(sourceArg && metaArg && outArg, "usage: derive-vegetation-manifest.mjs <cook-source> <source-v3> <out>");
const source = resolve(sourceArg), meta = resolve(metaArg), out = resolve(outArg);
const json = async (p) => JSON.parse((await readFile(p, "utf8")).replace(/^\uFEFF/, ""));
const { mat4, glMatrix } = createRequire(resolve("engine/package.json"))("gl-matrix");
glMatrix.setMatrixArrayType(Array);

const gltf = await json(join(source, "forest.gltf"));
const assembly = await json(join(source, "source-assembly.json"));
const prototypes = await json(join(meta, "prototypes.json"));
const identities = await readFile(join(source, "placement-identities.u32.bin"));
const expected = await readFile(join(source, "placement-expected.f32.bin"));
const roots = await readFile(join(meta, "roots.f32.bin"));
const rowCount = identities.length / 24;
assert.equal(rowCount, assembly.componentPlacements);
assert.equal(expected.length, rowCount * 80);
assert.equal(assembly.matrixFallbacks, 0, "matrix fallback rows need per-row nodes; not expected in Pine");

// Same basis change as assemble-forest-source.mjs (Blender Z-up -> glTF Y-up), in f64.
const basis = mat4.fromValues(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);
const inverseBasis = mat4.invert(mat4.create(), basis);
const fromBlender = (flat) => {
  const column = Array.from({ length: 16 }, (_, i) => flat[(i % 4) * 4 + Math.floor(i / 4)]);
  return mat4.multiply(mat4.create(), mat4.multiply(mat4.create(), basis, column), inverseBasis);
};

const objectByName = new Map(assembly.objects.map((o) => [o.object, o]));
const nameOf = (prototypeIndex) => prototypes[prototypeIndex]?.object ?? null;
const rowMatrix = (row) => Array.from({ length: 16 }, (_, i) => expected.readFloatLE(row * 80 + 16 + i * 4));
const id = (row, field) => identities.readInt32LE(row * 24 + field * 4);

// Authored roots by (prototype, ordinal).
const rootMatrix = new Map();
for (let at = 0; at < roots.length; at += 80) {
  const proto = roots.readUInt32LE(at + 64), ordinal = roots.readUInt32LE(at + 72);
  rootMatrix.set(proto * 2 ** 24 + ordinal, at);
}

// Group rows: prototype -> ordinal -> rows.
const byPrototype = new Map();
for (let row = 0; row < rowCount; ++row) {
  const proto = id(row, 0), ordinal = id(row, 1);
  let plants = byPrototype.get(proto);
  if (!plants) byPrototype.set(proto, (plants = new Map()));
  let rows = plants.get(ordinal);
  if (!rows) plants.set(ordinal, (rows = []));
  rows.push(row);
}

const meshRadius = (mesh) =>
  Math.max(
    ...gltf.meshes[mesh].primitives.map((p) => {
      const a = gltf.accessors[p.attributes.POSITION];
      return Math.hypot(...a.max.map((v, i) => Math.max(Math.abs(v), Math.abs(a.min[i]))));
    })
  );
const maxScale = (m) => Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]));
const nodesByPrefix = (name) =>
  gltf.nodes.flatMap((node, index) => (node.name?.startsWith(`${name}/`) ? [index] : []));

const manifest = {
  schema: ASSEMBLY_MANIFEST_SCHEMA,
  source: { gltf: "forest.gltf", gltfSha256: assembly.gltfSha256, identitySidecarSha256: sha256(identities) },
  assemblies: [],
  plants: null,
  scatter: [],
  terrain: null,
  replacedNodes: []
};
const plantRows = [];
const scatterFiles = [];
const report = { assemblies: [], scatter: [], ordinary: [], rows: { assembly: 0, scatter: 0, ordinary: 0 } };
const rowOwner = new Uint8Array(rowCount); // 1 assembly, 2 scatter, 3 ordinary

for (const [proto, plants] of [...byPrototype].sort((a, b) => a[0] - b[0])) {
  const name = nameOf(proto) ?? assembly.objects.find((o) => o.firstPlacement === [...plants.values()][0][0])?.object;
  const object = objectByName.get(name);
  assert(object, `no source object for prototype ${proto}`);
  const nodes = nodesByPrefix(name);
  const rowsOf = [...plants.values()];
  if (object.components > 1) {
    // --- assembly: one template, every plant must carry exactly the same components.
    const index = manifest.assemblies.length;
    const [firstOrdinal, firstRows] = [...plants][0];
    const firstRoot = rootMatrix.get(proto * 2 ** 24 + firstOrdinal);
    assert(firstRoot !== undefined, `${name} root ${firstOrdinal} missing`);
    const plantTransform = (ordinal) => {
      const at = rootMatrix.get(proto * 2 ** 24 + ordinal);
      assert(at !== undefined, `${name} root ${ordinal} missing`);
      return fromBlender(Array.from({ length: 16 }, (_, i) => roots.readFloatLE(at + i * 4))).map(Math.fround);
    };
    const rootInverse = invertAffine(plantTransform(firstOrdinal));
    const componentKey = (row) => `${id(row, 3)}/${id(row, 4)}`;
    const template = [...firstRows]
      .sort((a, b) => id(a, 3) - id(b, 3) || id(a, 4) - id(b, 4))
      .map((row) => ({ key: componentKey(row), node: id(row, 3), mesh: id(row, 4), transform: mul4(rootInverse, rowMatrix(row)).map(Math.fround) }));
    assert.equal(template.length, object.components, `${name} template size`);
    assert.equal(new Set(template.map((t) => t.key)).size, template.length, `${name} duplicate components`);
    const templateByKey = new Map(template.map((t, i) => [t.key, i]));
    const parts = template.flatMap((t) =>
      gltf.meshes[t.mesh].primitives.map((_, primitive) => ({ mesh: t.mesh, primitive, transform: t.transform, sourceNode: t.node }))
    );
    let worst = { linear: 0, translation: 0 };
    for (const [ordinal, rows] of plants) {
      assert.equal(rows.length, template.length, `${name} plant ${ordinal} component count`);
      const plant = plantTransform(ordinal);
      const covered = new Set();
      for (const row of rows) {
        const slot = templateByKey.get(componentKey(row));
        assert(slot !== undefined && !covered.has(slot), `${name} plant ${ordinal} component mismatch`);
        covered.add(slot);
        const reference = rowMatrix(row);
        const error = matrixError(composePlacement(plant, template[slot].transform), reference);
        assert(placementWithinTolerance(error, reference), `${name} plant ${ordinal} row ${row}: ${JSON.stringify(error)}`);
        worst = { linear: Math.max(worst.linear, error.linear), translation: Math.max(worst.translation, error.translation) };
        rowOwner[row] = 1;
      }
      plantRows.push({ assembly: index, proto, ordinal, transform: plant });
    }
    manifest.assemblies.push({
      name,
      class: classifyAssembly(gltf, parts),
      parts,
      lodScale: null,
      cullDistance: null,
      sourcePrototype: proto
    });
    manifest.replacedNodes.push(...nodes);
    report.assemblies.push({ name, plants: plants.size, components: template.length, parts: parts.length, maxError: worst });
    report.rows.assembly += plants.size * template.length;
    continue;
  }
  // --- single component: scatter or ordinary.
  assert(rowsOf.every((rows) => rows.length === 1), `${name} single-component prototype with multi-row root`);
  const mesh = id(rowsOf[0][0], 4);
  const radii = rowsOf.map(([row]) => meshRadius(mesh) * maxScale(rowMatrix(row))).sort((a, b) => a - b);
  const p95 = radii[Math.min(radii.length - 1, Math.floor(radii.length * 0.95))];
  const isTerrain = name === "terrain_main";
  if (isTerrain) manifest.terrain = { mesh, primitive: 0 };
  if (!isTerrain && plants.size >= SCATTER_MIN_ROOTS && p95 <= SCATTER_MAX_RADIUS_METRES) {
    const bytes = Buffer.alloc(plants.size * SCATTER_ROW_BYTES);
    let i = 0;
    for (const [ordinal, [row]] of [...plants].sort((a, b) => a[0] - b[0])) {
      const at = i++ * SCATTER_ROW_BYTES;
      bytes.writeUInt32LE(row, at);
      bytes.writeUInt32LE(proto, at + 4);
      bytes.writeUInt32LE(plantSeed(proto, ordinal), at + 8);
      expected.copy(bytes, at + 16, row * 80 + 16, row * 80 + 80); // bit-exact source transform
      rowOwner[row] = 2;
    }
    const uri = `scatter-${String(manifest.scatter.length).padStart(3, "0")}-${name}.bin`;
    scatterFiles.push([uri, bytes]);
    manifest.scatter.push({
      name,
      mesh,
      primitives: gltf.meshes[mesh].primitives.map((_, p) => p),
      placements: { uri, stride: SCATTER_ROW_BYTES, fields: SCATTER_ROW_FIELDS, count: plants.size, sha256: sha256(bytes) },
      sourcePrototype: proto
    });
    manifest.replacedNodes.push(...nodes);
    report.scatter.push({ name, placements: plants.size, p95RadiusMetres: Number(p95.toFixed(3)) });
    report.rows.scatter += plants.size;
  } else {
    for (const [row] of rowsOf) rowOwner[row] = 3;
    report.ordinary.push({ name, placements: plants.size, p95RadiusMetres: Number(p95.toFixed(3)) });
    report.rows.ordinary += plants.size;
  }
}

// Every replaced node must hold only rows of its own prototype; every row has one owner.
manifest.replacedNodes.sort((a, b) => a - b);
assert.equal(new Set(manifest.replacedNodes).size, manifest.replacedNodes.length);
assert(rowOwner.every((owner) => owner !== 0), "a placement row has no owner");
let replacedInstances = 0;
for (const node of manifest.replacedNodes) {
  const attributes = gltf.nodes[node].extensions?.EXT_mesh_gpu_instancing?.attributes;
  assert(attributes, `replaced node ${node} is not an instanced node`);
  replacedInstances += gltf.accessors[attributes.TRANSLATION].count;
}
assert.equal(replacedInstances, report.rows.assembly + report.rows.scatter, "replaced nodes cover exactly the moved rows");

const plants = Buffer.alloc(plantRows.length * PLANT_ROW_BYTES);
plantRows.forEach((plant, i) => {
  const at = i * PLANT_ROW_BYTES;
  plants.writeUInt32LE(plant.assembly, at);
  plants.writeUInt32LE(plantSeed(plant.proto, plant.ordinal), at + 4);
  plants.writeUInt32LE(DEFAULT_PLANT_TINT, at + 8);
  plants.writeUInt32LE(0, at + 12);
  plants.writeUInt32LE(plant.proto, at + 16);
  plants.writeUInt32LE(plant.ordinal, at + 20);
  plant.transform.forEach((v, k) => plants.writeFloatLE(v, at + 32 + k * 4));
});
manifest.plants = { uri: "plants.bin", stride: PLANT_ROW_BYTES, fields: PLANT_ROW_FIELDS, count: plantRows.length, sha256: sha256(plants) };

const binaries = new Map([["plants.bin", plants], ...scatterFiles]);
const summary = validateAssemblyManifest(manifest, binaries, gltf);
await mkdir(out, { recursive: true });
for (const [uri, bytes] of binaries) await writeFile(join(out, uri), bytes);
await writeFile(join(out, "assembly-manifest.json"), JSON.stringify(manifest, null, 2));
const receipt = {
  schema: "pine-vegetation-manifest-receipt-v1",
  rows: rowCount,
  ...report.rows,
  assemblies: summary.assemblies,
  plants: summary.plants,
  scatterPrototypes: manifest.scatter.length,
  scatterPlacements: summary.scatterPlacements,
  ordinaryPrototypes: report.ordinary.length,
  replacedNodes: manifest.replacedNodes.length,
  rule: { scatterMinRoots: SCATTER_MIN_ROOTS, scatterMaxRadiusMetres: SCATTER_MAX_RADIUS_METRES },
  detail: report
};
await writeFile(join(out, "manifest-receipt.json"), JSON.stringify(receipt, null, 2));
console.log(JSON.stringify({ ...receipt, detail: undefined }, null, 2));
