/**
 * Generic glTF -> vegetation assembly manifest (implementation design §5.2).
 *
 *   node engine/tools/vegetation/scene-assembly-input.mjs <scene.gltf> <out-dir>
 *
 * Assemblies: a node subtree with at least two mesh components whose template (meshes and
 * relative transforms) repeats at least twice in the scene. Each occurrence is a plant; the
 * plant transform is the subtree root's world matrix. The outermost repeating subtree wins;
 * descendants of an assembly root are never considered again.
 * Scatter: a mesh that satisfies SCATTER_RULE (assembly-manifest.mjs) over its placements
 * (plain nodes or EXT_mesh_gpu_instancing) outside assemblies. Everything else stays ordinary.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSEMBLY_MANIFEST_SCHEMA,
  PLANT_ROW_BYTES,
  PLANT_ROW_FIELDS,
  SCATTER_ROW_BYTES,
  SCATTER_ROW_FIELDS,
  DEFAULT_PLANT_TINT,
  classifyAssembly,
  invertAffine,
  isScatterCandidate,
  meshTriangles,
  mul4,
  plantSeed,
  sha256,
  validateAssemblyManifest
} from "./assembly-manifest.mjs";

const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function trsMatrix(t = [0, 0, 0], r = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = r;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1
  ];
}

const localMatrix = (node) => node.matrix ?? trsMatrix(node.translation, node.rotation, node.scale);
const quantize = (m) => m.map((v) => Math.round(v * 1e5)).join(",");
const maxScale = (m) => Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]));

/**
 * Pure derivation. `readInstanceTransforms(node)` returns the instance matrices of an
 * EXT_mesh_gpu_instancing node (column-major, node-local), or null for a plain node.
 * Returns the manifest and the binaries it references.
 */
export function deriveSceneAssemblyManifest(gltf, readInstanceTransforms = () => null) {
  const nodes = gltf.nodes ?? [];
  const scene = gltf.scenes?.[gltf.scene ?? 0] ?? { nodes: [] };
  const world = new Array(nodes.length);
  const parent = new Array(nodes.length).fill(-1);
  const order = [];
  const visit = (index, parentWorld) => {
    world[index] = mul4(parentWorld, localMatrix(nodes[index]));
    order.push(index);
    for (const child of nodes[index].children ?? []) {
      parent[child] = index;
      visit(child, world[index]);
    }
  };
  for (const root of scene.nodes) visit(root, IDENTITY);

  // Template signature: mesh components of the subtree relative to its root.
  const signature = new Map();
  const components = new Map();
  for (const index of order) {
    const inverse = invertAffine(world[index]);
    const list = [];
    const collect = (n) => {
      if (nodes[n].mesh !== undefined && !nodes[n].extensions?.EXT_mesh_gpu_instancing) {
        list.push({ node: n, mesh: nodes[n].mesh, transform: mul4(inverse, world[n]) });
      }
      for (const child of nodes[n].children ?? []) collect(child);
    };
    collect(index);
    list.sort((a, b) => a.mesh - b.mesh || quantize(a.transform).localeCompare(quantize(b.transform)));
    components.set(index, list);
    if (list.length >= 2) signature.set(index, list.map((c) => `${c.mesh}@${quantize(c.transform)}`).join("|"));
  }
  const occurrences = new Map();
  for (const index of order) {
    const key = signature.get(index);
    if (key === undefined) continue;
    let list = occurrences.get(key);
    if (!list) occurrences.set(key, (list = []));
    list.push(index);
  }

  const inAssembly = new Uint8Array(nodes.length);
  const replaced = new Set();
  const assemblies = [];
  const plants = [];
  const templateIndex = new Map();
  for (const index of order) {
    if (inAssembly[index]) continue;
    const key = signature.get(index);
    // Count every occurrence: earlier occurrences are already marked as assembly members.
    if (key === undefined || occurrences.get(key).length < 2) continue;
    let assembly = templateIndex.get(key);
    if (assembly === undefined) {
      const parts = components.get(index).flatMap((c) =>
        gltf.meshes[c.mesh].primitives.map((_, primitive) => ({
          mesh: c.mesh, primitive, transform: c.transform.map(Math.fround), sourceNode: c.node
        }))
      );
      assembly = assemblies.length;
      templateIndex.set(key, assembly);
      assemblies.push({ name: nodes[index].name ?? `assembly_${assembly}`, class: classifyAssembly(gltf, parts), parts, lodScale: null, cullDistance: null });
    }
    plants.push({ assembly, node: index, transform: world[index].map(Math.fround) });
    const mark = (n) => {
      // S1: instanced mesh nodes are not assembly parts; leave them (and their subtree) ordinary so no geometry is dropped.
      if (nodes[n].mesh !== undefined && nodes[n].extensions?.EXT_mesh_gpu_instancing) return;
      inAssembly[n] = 1;
      if (nodes[n].mesh !== undefined) replaced.add(n);
      for (const child of nodes[n].children ?? []) mark(child);
    };
    mark(index);
  }

  // Scatter candidates: placements per mesh outside assemblies.
  const placements = new Map();
  const add = (mesh, node, matrix) => {
    let list = placements.get(mesh);
    if (!list) placements.set(mesh, (list = []));
    list.push({ node, matrix });
  };
  for (const index of order) {
    const node = nodes[index];
    if (inAssembly[index] || node.mesh === undefined) continue;
    const instances = node.extensions?.EXT_mesh_gpu_instancing ? readInstanceTransforms(index) : null;
    if (node.extensions?.EXT_mesh_gpu_instancing && !Array.isArray(instances)) {
      throw new Error(`scene-assembly-input: EXT_mesh_gpu_instancing node ${index} has no readable instance transforms`);
    }
    if (instances) for (const m of instances) add(node.mesh, index, mul4(world[index], m));
    else add(node.mesh, index, world[index]);
  }
  const radius = (mesh) =>
    Math.max(...gltf.meshes[mesh].primitives.map((p) => {
      const a = gltf.accessors[p.attributes.POSITION];
      return Math.hypot(...a.max.map((v, i) => Math.max(Math.abs(v), Math.abs(a.min[i]))));
    }));
  const scatter = [];
  const binaries = new Map();
  for (const [mesh, list] of [...placements].sort((a, b) => a[0] - b[0])) {
    const nodesOfMesh = new Set(list.map((p) => p.node));
    // A node holding several meshes' placements cannot be split; only whole nodes move.
    if ([...nodesOfMesh].some((n) => nodes[n].mesh !== mesh)) continue;
    const radii = list.map((p) => radius(mesh) * maxScale(p.matrix)).sort((a, b) => a - b);
    const p95 = radii[Math.min(radii.length - 1, Math.floor(radii.length * 0.95))];
    if (!isScatterCandidate({ roots: list.length, p95RadiusMetres: p95, triangles: meshTriangles(gltf, mesh) })) continue;
    const bytes = new Uint8Array(list.length * SCATTER_ROW_BYTES);
    const view = new DataView(bytes.buffer);
    list.forEach((p, i) => {
      const at = i * SCATTER_ROW_BYTES;
      view.setUint32(at, i, true);
      view.setUint32(at + 4, mesh, true);
      view.setUint32(at + 8, plantSeed(mesh, i), true);
      p.matrix.forEach((v, k) => view.setFloat32(at + 16 + k * 4, v, true));
    });
    const uri = `scatter-${String(scatter.length).padStart(3, "0")}-mesh${mesh}.bin`;
    binaries.set(uri, bytes);
    scatter.push({
      name: gltf.meshes[mesh].name ?? `mesh_${mesh}`,
      mesh,
      primitives: gltf.meshes[mesh].primitives.map((_, p) => p),
      placements: { uri, stride: SCATTER_ROW_BYTES, fields: SCATTER_ROW_FIELDS, count: list.length, sha256: sha256(bytes) }
    });
    for (const n of nodesOfMesh) replaced.add(n);
  }

  const plantBytes = new Uint8Array(plants.length * PLANT_ROW_BYTES);
  const plantView = new DataView(plantBytes.buffer);
  plants.forEach((plant, i) => {
    const at = i * PLANT_ROW_BYTES;
    plantView.setUint32(at, plant.assembly, true);
    plantView.setUint32(at + 4, plantSeed(plant.assembly, plant.node), true);
    plantView.setUint32(at + 8, DEFAULT_PLANT_TINT, true);
    plantView.setUint32(at + 16, plant.node, true);
    plant.transform.forEach((v, k) => plantView.setFloat32(at + 32 + k * 4, v, true));
  });
  binaries.set("plants.bin", plantBytes);
  const manifest = {
    schema: ASSEMBLY_MANIFEST_SCHEMA,
    assemblies,
    plants: { uri: "plants.bin", stride: PLANT_ROW_BYTES, fields: PLANT_ROW_FIELDS, count: plants.length, sha256: sha256(plantBytes) },
    scatter,
    terrain: null,
    replacedNodes: [...replaced].sort((a, b) => a - b)
  };
  if (assemblies.length > 0 || scatter.length > 0) validateAssemblyManifest(manifest, binaries, gltf);
  return { manifest, binaries };
}

const COMPONENT = {
  5126: { size: 4, read: (d, o) => d.getFloat32(o, true), norm: null },
  5120: { size: 1, read: (d, o) => d.getInt8(o), norm: (c) => Math.max(c / 127, -1) },
  5121: { size: 1, read: (d, o) => d.getUint8(o), norm: (c) => c / 255 },
  5122: { size: 2, read: (d, o) => d.getInt16(o, true), norm: (c) => Math.max(c / 32767, -1) },
  5123: { size: 2, read: (d, o) => d.getUint16(o, true), norm: (c) => c / 65535 }
};

/**
 * S2: reads an accessor as float vectors honouring componentType and normalized
 * (glTF 2.0 §3.11 decoding; EXT_mesh_gpu_instancing allows normalized byte/short ROTATION/SCALE).
 * Non-normalized integer components are rejected: they are not valid instance TRS.
 */
export function readAccessorVectors(gltf, buffers, accessor, width) {
  const a = gltf.accessors[accessor], v = gltf.bufferViews[a.bufferView];
  const c = COMPONENT[a.componentType];
  if (!c) throw new Error(`scene-assembly-input: accessor ${accessor} has unsupported componentType ${a.componentType}`);
  if (c.norm && !a.normalized) throw new Error(`scene-assembly-input: accessor ${accessor} integer componentType ${a.componentType} must be normalized`);
  const elementBytes = Math.ceil((c.size * width) / 4) * 4;
  const stride = v.byteStride ?? elementBytes;
  const base = (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const b = buffers[v.buffer];
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Array.from({ length: a.count }, (_, i) => Array.from({ length: width }, (_, k) => {
    const raw = c.read(d, base + i * stride + k * c.size);
    return c.norm ? c.norm(raw) : raw;
  }));
}

async function main() {
  const [gltfArg, outArg] = process.argv.slice(2);
  if (!gltfArg || !outArg) throw new Error("usage: scene-assembly-input.mjs <scene.gltf> <out-dir>");
  const path = resolve(gltfArg);
  const gltf = JSON.parse(await readFile(path, "utf8"));
  const buffers = await Promise.all((gltf.buffers ?? []).map((b) => readFile(join(dirname(path), decodeURIComponent(b.uri)))));
  const readVec = (accessor, width) => readAccessorVectors(gltf, buffers, accessor, width);
  const readInstanceTransforms = (index) => {
    const attributes = gltf.nodes[index].extensions.EXT_mesh_gpu_instancing.attributes;
    const t = attributes.TRANSLATION !== undefined ? readVec(attributes.TRANSLATION, 3) : null;
    const r = attributes.ROTATION !== undefined ? readVec(attributes.ROTATION, 4) : null;
    const s = attributes.SCALE !== undefined ? readVec(attributes.SCALE, 3) : null;
    const count = (t ?? r ?? s).length;
    return Array.from({ length: count }, (_, i) => trsMatrix(t?.[i], r?.[i], s?.[i]));
  };
  const { manifest, binaries } = deriveSceneAssemblyManifest(gltf, readInstanceTransforms);
  const out = resolve(outArg);
  await mkdir(out, { recursive: true });
  for (const [uri, bytes] of binaries) await writeFile(join(out, uri), bytes);
  await writeFile(join(out, "assembly-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ assemblies: manifest.assemblies.length, plants: manifest.plants.count, scatter: manifest.scatter.length, replacedNodes: manifest.replacedNodes.length }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
