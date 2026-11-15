/** Assemble a self-contained standard glTF source with content-shared geometry.
 * Root identities remain in a binary sidecar; EXT contains only standard TRS.
 * Non-TRS matrices use ordinary matrix nodes without loss or shear flattening.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile, open, mkdir, copyFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { contentHash, hashFile } from "../../engine/tools/asset-compiler-store.mjs";

const [geometryArg, materialArg, outputArg] = process.argv.slice(2);
assert(geometryArg && materialArg && outputArg);
const geometryRoot = resolve(geometryArg), materialRoot = resolve(materialArg), output = resolve(outputArg);
const { mat4, vec3, quat, glMatrix } = createRequire(resolve("engine/package.json"))("gl-matrix");
glMatrix.setMatrixArrayType(Array);
const json = async p => JSON.parse((await readFile(p, "utf8")).replace(/^\uFEFF/, ""));
const sourceRoot = resolve(".local/pine-forest/source-v3");
const manifest = await json(join(sourceRoot, "manifest.json"));
const prototypes = await json(join(sourceRoot, "prototypes.json"));
const members = await json(join(sourceRoot, "members.json"));
const library = await json(join(geometryRoot, "geometry-library.json"));
const terrainOverride = process.argv[5] ? await json(resolve(process.argv[5])) : null;
if (terrainOverride) {
  assert.equal(await hashFile(terrainOverride.gltf), terrainOverride.gltf_sha256);
  library.objects.find(o => o.object === "terrain_main").gltf = terrainOverride.gltf;
}
const geometrySelection = process.argv[6] ? await json(resolve(process.argv[6])) : null;
for (const replacement of geometrySelection?.replacements ?? []) {
  assert.equal(await hashFile(replacement.gltf), replacement.sha256);
  const entry = library.objects.find(o => o.object === replacement.object);
  assert(entry && entry.component_count === 1);
  Object.assign(entry, { gltf: replacement.gltf, logical_triangles: replacement.triangles,
    unique_mesh_triangles: replacement.triangles });
}
const materialDocument = await json(join(materialRoot, "materials.gltf.json"));
await mkdir(output);
await mkdir(join(output, "images"));
const document = { asset: { version: "2.0", generator: "EEngine Pine offline source assembly" },
  scene: 0, scenes: [{ name: "PineForest", nodes: [] }], nodes: [], meshes: [],
  buffers: [{ uri: "geometry.bin", byteLength: 0 }, { uri: "placements.bin", byteLength: 0 }],
  bufferViews: [], accessors: [], images: materialDocument.images, textures: materialDocument.textures,
  samplers: materialDocument.samplers, materials: materialDocument.materials,
  extensionsUsed: ["EXT_mesh_gpu_instancing"], extensionsRequired: ["EXT_mesh_gpu_instancing"] };
// User explicitly excluded water after the first complete-layout diagnostic.
// Keep its immutable source recipe for traceability, not in published membership.
await writeFile(join(output, "water-source.json"), JSON.stringify((await json(join(sourceRoot, "materials.json"))).find(m => m.name === "river_flow"), null, 2));
for (const image of new Set(document.images.map(i => i.uri))) await copyFile(join(materialRoot, image), join(output, image));
const materialIds = new Map(document.materials.map((m, i) => [m.name, i]));
const geometry = await open(join(output, "geometry.bin"), "wx");
const placement = await open(join(output, "placements.bin"), "wx");
const expected = await open(join(output, "placement-expected.f32.bin"), "wx");
const identities = await open(join(output, "placement-identities.u32.bin"), "wx");
const views = new Map(), meshCache = new Map(), templates = new Map();
let geometryBytes = 0, placementBytes = 0, rows = 0, matrixFallbacks = 0, maxTrsError = 0;
const objectReceipts = [];
const identity = mat4.create();
const basis = mat4.fromValues(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);
const inverseBasis = mat4.invert(mat4.create(), basis);
const fromBlender = matrix => {
  const source = matrix[0] instanceof Array ? matrix.flat() : matrix;
  const column = Array.from({ length: 16 }, (_, i) => source[(i % 4) * 4 + Math.floor(i / 4)]);
  return mat4.multiply(mat4.create(), mat4.multiply(mat4.create(), basis, column), inverseBasis);
};
function nodeMatrix(node) {
  return node.matrix ?? mat4.fromRotationTranslationScale(mat4.create(), node.rotation ?? [0, 0, 0, 1], node.translation ?? [0, 0, 0], node.scale ?? [1, 1, 1]);
}
async function internView(bytes, target) {
  const key = contentHash(bytes) + "/" + (target ?? 0);
  if (views.has(key)) return views.get(key);
  const padding = (4 - geometryBytes % 4) % 4;
  if (padding) { await geometry.write(Buffer.alloc(padding)); geometryBytes += padding; }
  const id = document.bufferViews.push({ buffer: 0, byteOffset: geometryBytes, byteLength: bytes.length, ...(target ? { target } : {}) }) - 1;
  await geometry.write(bytes);
  geometryBytes += bytes.length;
  views.set(key, id);
  return id;
}
try {
  for (const entry of library.objects) {
    if (entry.object === 'river_water') continue;
    const source = await json(entry.gltf);
    const buffers = await Promise.all(source.buffers.map(b => readFile(join(dirname(entry.gltf), decodeURIComponent(b.uri)))));
    const accessors = new Map();
    async function accessor(index) {
      if (accessors.has(index)) return accessors.get(index);
      const a = source.accessors[index], v = source.bufferViews[a.bufferView];
      assert(!a.sparse && !v.byteStride, "Source exporter requires tightly packed accessors");
      const bytes = buffers[v.buffer].subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
      const view = await internView(bytes, v.target);
      const id = document.accessors.push({ ...a, bufferView: view }) - 1;
      accessors.set(index, id);
      return id;
    }
    const meshMap = new Map();
    for (let index = 0; index < source.meshes.length; index++) {
      const primitives = [];
      for (const primitive of source.meshes[index].primitives) {
        const attributes = {};
        for (const [name, sourceAccessor] of Object.entries(primitive.attributes)) {
          // The current Geometry Product consumes UV0/UV1 and one color. Extra
          // source audit attributes stay in geometry-source.json, never guessed.
          if (!['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0', 'TEXCOORD_1', 'COLOR_0'].includes(name)) continue;
          attributes[name] = await accessor(sourceAccessor);
        }
        const materialName = source.materials[primitive.material].name;
        assert(materialIds.has(materialName), `Missing converted material ${materialName}`);
        primitives.push({ attributes, indices: await accessor(primitive.indices), material: materialIds.get(materialName) });
      }
      const signature = JSON.stringify(primitives.map(p => ({ ...p,
        attributes: Object.fromEntries(Object.entries(p.attributes).map(([n, id]) => [n, document.accessors[id]])),
        indices: document.accessors[p.indices] })));
      let mesh = meshCache.get(signature);
      if (mesh === undefined) {
        mesh = document.meshes.push({ name: `${entry.object}/${source.meshes[index].name}`, primitives }) - 1;
        meshCache.set(signature, mesh);
      }
      meshMap.set(index, mesh);
    }
    const nodes = [];
    function visit(index, parent) {
      const node = source.nodes[index];
      const matrix = mat4.multiply(mat4.create(), parent, nodeMatrix(node));
      if (node.mesh !== undefined) nodes.push({ mesh: meshMap.get(node.mesh), matrix, sourceNode: index });
      for (const child of node.children ?? []) visit(child, matrix);
    }
    for (const index of source.scenes[source.scene ?? 0].nodes) visit(index, identity);
    assert.equal(nodes.length, entry.component_count);
    templates.set(entry.object, nodes);
    objectReceipts.push({ object: entry.object, components: nodes.length, logicalTriangles: entry.logical_triangles,
      uniqueMeshTriangles: entry.unique_mesh_triangles });
  }
  const roots = await readFile(join(sourceRoot, "roots.f32.bin"));
  assert.equal(contentHash(roots), manifest.products['roots.f32.bin']);
  const rootOffsets = Array.from({ length: prototypes.length }, () => []);
  for (let at = 0; at < roots.length; at += 80) rootOffsets[roots.readUInt32LE(at + 64)].push(at);
  const inputs = prototypes.map(p => ({ name: p.object, index: p.index, roots: rootOffsets[p.index], count: p.count }));
  for (const member of members.ordinary.filter(m => m.publish)) inputs.push({ name: member.object, index: inputs.length,
    ordinary: member.matrix_world, count: 1 });
  for (const input of inputs) {
    const components = templates.get(input.name);
    assert(components, input.name);
    const grouped = new Map();
    for (const component of components) {
      let group = grouped.get(component.mesh);
      if (!group) grouped.set(component.mesh, group = []);
      group.push(component);
    }
    const first = rows;
    for (const [mesh, group] of grouped) {
      const count = group.length * input.count;
      const trs = Buffer.alloc(count * 40), rowBuffer = Buffer.alloc(count * 80), ids = Buffer.alloc(count * 24);
      let used = 0;
      const fallbacks = [];
      for (let rootIndex = 0; rootIndex < input.count; rootIndex++) {
        const at = input.roots?.[rootIndex];
        const root = input.roots ? fromBlender(Array.from({ length: 16 }, (_, i) => roots.readFloatLE(at + i * 4)))
          : input.alreadyGltf ? identity : fromBlender(input.ordinary);
        const ordinal = input.roots ? roots.readUInt32LE(at + 72) : manifest.root_count + input.index - prototypes.length;
        const pid = input.roots ? roots.readInt32LE(at + 68) : -1;
        for (const component of group) {
          const matrix = mat4.multiply(mat4.create(), root, component.matrix);
          const translation = mat4.getTranslation(vec3.create(), matrix), scale = mat4.getScaling(vec3.create(), matrix);
          if (mat4.determinant(matrix) < 0) scale[0] = -scale[0];
          const rotationMatrix = [...matrix];
          for (let column = 0; column < 3; column++) for (let row = 0; row < 3; row++) rotationMatrix[column * 4 + row] /= scale[column];
          const rotation = quat.normalize(quat.create(), mat4.getRotation(quat.create(), rotationMatrix));
          const packed = [...translation, ...rotation, ...scale].map(Math.fround);
          const reconstructed = mat4.fromRotationTranslationScale(mat4.create(), packed.slice(3, 7), packed.slice(0, 3), packed.slice(7));
          const error = Math.max(...matrix.map((v, i) => Math.abs(v - reconstructed[i])));
          const row = { matrix: matrix.map(Math.fround), ordinal, pid, component: component.sourceNode };
          // At 200m this bounds TRS quantization to 0.02mm/axis; genuine shear
          // is preserved by ordinary matrix nodes, never silently orthogonalized.
          if (error > 2e-5) { fallbacks.push(row); continue; }
          maxTrsError = Math.max(maxTrsError, error);
          packed.forEach((v, i) => trs.writeFloatLE(v, used * 40 + i * 4));
          rowBuffer.writeUInt32LE(mesh, used * 80);
          rowBuffer.writeUInt32LE(ordinal, used * 80 + 4);
          row.matrix.forEach((v, i) => rowBuffer.writeFloatLE(v, used * 80 + 16 + i * 4));
          [input.index, ordinal, pid, component.sourceNode, mesh, 0].forEach((v, i) => ids.writeInt32LE(v, used * 24 + i * 4));
          used++;
        }
      }
      if (used) {
        const view = document.bufferViews.push({ buffer: 1, byteOffset: placementBytes, byteLength: used * 40, byteStride: 40 }) - 1;
        await placement.write(trs.subarray(0, used * 40));
        placementBytes += used * 40;
        const attributes = {};
        for (const [name, type, offset] of [["TRANSLATION", "VEC3", 0], ["ROTATION", "VEC4", 12], ["SCALE", "VEC3", 28]]) {
          attributes[name] = document.accessors.push({ bufferView: view, byteOffset: offset, componentType: 5126, count: used, type }) - 1;
        }
        document.scenes[0].nodes.push(document.nodes.push({ name: `${input.name}/mesh-${mesh}`, mesh,
          extensions: { EXT_mesh_gpu_instancing: { attributes } } }) - 1);
        await expected.write(rowBuffer.subarray(0, used * 80));
        await identities.write(ids.subarray(0, used * 24));
        rows += used;
      }
      for (const row of fallbacks) {
        document.scenes[0].nodes.push(document.nodes.push({ name: `${input.name}/${row.ordinal}/${row.component}`, mesh, matrix: row.matrix }) - 1);
        const bytes = Buffer.alloc(80), id = Buffer.alloc(24);
        bytes.writeUInt32LE(mesh); bytes.writeUInt32LE(row.ordinal, 4);
        row.matrix.forEach((v, i) => bytes.writeFloatLE(v, 16 + i * 4));
        [input.index, row.ordinal, row.pid, row.component, mesh, 1].forEach((v, i) => id.writeInt32LE(v, i * 4));
        await expected.write(bytes); await identities.write(id);
        rows++; matrixFallbacks++;
      }
    }
    Object.assign(objectReceipts.find(o => o.object === input.name), { sourceRootCount: input.count, firstPlacement: first, componentPlacements: rows - first });
    console.log("FOREST_LAYOUT", input.name, rows - first);
  }
  document.buffers[0].byteLength = geometryBytes;
  document.buffers[1].byteLength = placementBytes;
  const bytes = Buffer.from(JSON.stringify(document));
  assert(bytes.length < 64 * 1024 ** 2, "Source metadata exceeds Native catalog admission");
  await writeFile(join(output, "forest.gltf"), bytes, { flag: "wx" });
  await writeFile(join(output, "source-assembly.json"), JSON.stringify({ schema: "pine-forest-source-assembly-v1",
    status: "assembled_pending_final_verification", roots: manifest.root_count,
    ordinaryMembers: 11, generatedWaterMembers: 0, componentPlacements: rows,
    excludedWater: { object: 'river_water', material: 'river_flow', reason: 'Explicit user instruction: 水体可以不要' },
    matrixFallbacks, maxTrsComponentError: maxTrsError, identityStride: 24,
    identityFields: ["prototypeIndex", "sourceRootOrdinal", "fullPersistentId", "sourceComponentNode", "mesh", "matrixFallback"],
    expectedMatrixStride: 80, objects: objectReceipts, meshes: document.meshes.length,
    sourceGeometryBytes: geometryBytes, placementBytes, gltfBytes: bytes.length,
    gltfSha256: contentHash(bytes), sourceManifestSha256: await hashFile(join(sourceRoot, "manifest.json")),
    unresolved: [...(terrainOverride ? ["Terrain displacement baked; final contact and material normal comparison pending"] : ["Terrain source shader displacement not yet baked to geometry"]),
      "Full forest native presentation is deferred to Showcase integration"], terrainBake: terrainOverride,
    geometrySelection }, null, 2));
} finally {
  await Promise.all([geometry.close(), placement.close(), expected.close(), identities.close()]);
}
