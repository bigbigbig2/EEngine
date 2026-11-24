/**
 * Vegetation layout: scatter patches, cells and Release side tables (implementation design
 * §5.8, §5.9, §3.10; vegetation M1-6).
 *
 *   node engine/tools/vegetation/cells.mjs <scene.gltf> <manifest-dir> <out-dir> [--cardify <dir>]
 *
 * Pure placement work, no geometry: cook stage A consumes the patches as assemblies
 * (assembly-stage-a.mjs --layout). Outputs in <out-dir>:
 *   vegetation-layout.json   cells, assemblies (manifest + patches), patches, statistics
 *   patch-instances.bin      per patch placement: scatter u32, sourceRow u32, 3x4 f32 (patch space), 56 B
 *   plant-instances.bin      Release instance rows: plant u32, assembly u32, domain u32, material u32, 4x4 f32, 80 B
 *   plant-records.bin        PlantRecord (32 B, VegetationSections codec)
 *   cell-records.bin         CellRecord (48 B, VegetationSections codec)
 *
 * Patch transform = translation o only (each axis a multiple of 32 m, or 0), part transform =
 * the source matrix with translation t − o. With an identity linear part the f32 composition
 * plant × part reproduces every source placement exactly; buildVegetationLayout verifies it
 * for every placement and falls back to o = 0 on an axis where t − o would round.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLANT_ROW_BYTES, SCATTER_ROW_BYTES, classifyAssembly, plantSeed } from "./assembly-manifest.mjs";
import {
  ASSEMBLY_CLASS,
  PLANT_FLAGS,
  PLANT_RECORD_BYTES,
  CELL_RECORD_BYTES,
  encodePlantRecord,
  encodeCellRecord
} from "../../.test-dist/assets/geometry-product/VegetationSections.js";

export const VEGETATION_LAYOUT_SCHEMA = "eengine-vegetation-layout-v1";
/**
 * Patch limits (decision log M1-6). Triangles are full-detail product triangles; the cap bounds
 * the patch's level-0 coarse input, while instance count and Morton order bound its extent.
 */
export const PATCH_LIMITS = Object.freeze({ minInstances: 64, maxInstances: 512, maxTriangles: 262_144 });
export const PATCH_ORIGIN_STEP = 32;
export const PATCH_INSTANCE_BYTES = 56;
export const PLANT_INSTANCE_BYTES = 80;
const CLASS_ID = Object.freeze({ tree: ASSEMBLY_CLASS.tree, foliageOnly: ASSEMBLY_CLASS.foliageOnly, solid: ASSEMBLY_CLASS.solid });
const f = Math.fround;

/** SmartImposter catalog.rs::lod_for (architecture design §2.2): lodScale and draw distance from height. */
export function lodFor(height) {
  const lodScale = Math.min(1.2, Math.max(0.25, height / 16));
  const cullDistance = height < 2 ? 120 + 60 * height : height < 6 ? 450 : 0;
  return { lodScale, cullDistance };
}

/** Cell edge: 32 m, 64 m when the XZ diagonal of the content exceeds 2 km (§5.9). */
export function cellSizeFor(min, max) {
  return Math.hypot(max[0] - min[0], max[2] - min[2]) > 2000 ? 64 : 32;
}

function spread21(v) {
  let x = BigInt(v) & 0x1fffffn;
  x = (x | (x << 32n)) & 0x1f00000000ffffn;
  x = (x | (x << 16n)) & 0x1f0000ff0000ffn;
  x = (x | (x << 8n)) & 0x100f00f00f00f00fn;
  x = (x | (x << 4n)) & 0x10c30c30c30c30c3n;
  x = (x | (x << 2n)) & 0x1249249249249249n;
  return x;
}
export function morton3(x, y, z) {
  return spread21(x) | (spread21(y) << 1n) | (spread21(z) << 2n);
}
function mortonIn(p, min, max) {
  const q = [0, 1, 2].map((k) => {
    const extent = Math.max(1e-9, max[k] - min[k]);
    return Math.floor(Math.min(1, Math.max(0, (p[k] - min[k]) / extent)) * 0x1fffff);
  });
  return morton3(q[0], q[1], q[2]);
}

/** f32 4x4 × 4x4 (column-major), each product and sum rounded in a fixed left-to-right order. */
export function mulF32(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; ++c)
    for (let r = 0; r < 4; ++r) {
      let s = f(a[r] * b[c * 4]);
      for (let k = 1; k < 4; ++k) s = f(s + f(a[k * 4 + r] * b[c * 4 + k]));
      out[c * 4 + r] = s;
    }
  return out;
}

const translationMatrix = (o) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, o[0], o[1], o[2], 1];

function extent(points) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of points)
    for (let k = 0; k < 3; ++k) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  return { min, max };
}

/** Patch origin per axis: a multiple of PATCH_ORIGIN_STEP whose subtraction is exact for every placement, else 0. */
export function choosePatchOrigin(translations) {
  const origin = [0, 0, 0];
  const { min } = extent(translations);
  for (let axis = 0; axis < 3; ++axis) {
    const o = Math.floor(min[axis] / PATCH_ORIGIN_STEP) * PATCH_ORIGIN_STEP;
    origin[axis] = translations.every((p) => f(f(p[axis] - o) + o) === p[axis] && f(p[axis] - o) === p[axis] - o) ? o : 0;
  }
  return origin;
}

/**
 * Pure layout build. `scene` gives, per glTF mesh: triangles (product geometry), bounds
 * {min, max}, materials (one per primitive) and class. Returns tables and statistics.
 */
export function buildVegetationLayout({ manifest, plants, scatter, scene }) {
  const plantView = new DataView(plants.buffer, plants.byteOffset, plants.byteLength);
  const meshInfo = (mesh) => {
    const info = scene.meshes[mesh];
    if (!info) throw new RangeError(`Layout: mesh ${mesh} has no scene info`);
    return info;
  };
  const transformedBox = (bounds, m) => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let corner = 0; corner < 8; ++corner) {
      const p = [0, 1, 2].map((k) => ((corner >> k) & 1 ? bounds.max[k] : bounds.min[k]));
      for (let r = 0; r < 3; ++r) {
        const v = m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
        min[r] = Math.min(min[r], v);
        max[r] = Math.max(max[r], v);
      }
    }
    return { min, max };
  };

  // --- Assemblies from the manifest (templates) ---
  const assemblies = manifest.assemblies.map((a, index) => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const materials = new Set();
    for (const part of a.parts) {
      const box = transformedBox(meshInfo(part.mesh).primitiveBounds[part.primitive], part.transform);
      for (let k = 0; k < 3; ++k) { min[k] = Math.min(min[k], box.min[k]); max[k] = Math.max(max[k], box.max[k]); }
      materials.add(meshInfo(part.mesh).materials[part.primitive]);
    }
    const height = max[1] - min[1];
    return {
      index, name: a.name, kind: "assembly", class: a.class, materials: [...materials].sort((x, y) => x - y),
      boundsMin: min, boundsMax: max, height, ...lodFor(height)
    };
  });

  // --- Plants (tree instances) ---
  const items = [];
  for (let i = 0; i < manifest.plants.count; ++i) {
    const at = i * PLANT_ROW_BYTES;
    const transform = Array.from({ length: 16 }, (_, k) => plantView.getFloat32(at + 32 + k * 4, true));
    items.push({
      kind: "plant", assembly: plantView.getUint32(at, true), seed: plantView.getUint32(at + 4, true),
      tint: plantView.getUint32(at + 8, true), transform, position: [transform[12], transform[13], transform[14]],
      sourceKey: [plantView.getUint32(at + 16, true), plantView.getUint32(at + 20, true)]
    });
  }
  // --- Scatter placements ---
  const placements = [];
  manifest.scatter.forEach((entry, scatterIndex) => {
    const bytes = scatter.get(entry.placements.uri);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const info = meshInfo(entry.mesh);
    for (let i = 0; i < entry.placements.count; ++i) {
      const at = i * SCATTER_ROW_BYTES;
      const transform = Array.from({ length: 16 }, (_, k) => view.getFloat32(at + 16 + k * 4, true));
      const box = transformedBox(info.bounds, transform);
      placements.push({
        scatterIndex, mesh: entry.mesh, sourceRow: view.getUint32(at, true), seed: view.getUint32(at + 8, true),
        transform, position: [transform[12], transform[13], transform[14]], triangles: info.triangles, box
      });
    }
  });

  // --- Grid ---
  const { min: sceneMin, max: sceneMax } = extent([...items.map((p) => p.position), ...placements.map((p) => p.position)]);
  const cellSize = cellSizeFor(sceneMin, sceneMax);
  const gridMin = [Math.floor(sceneMin[0] / cellSize) * cellSize, Math.floor(sceneMin[2] / cellSize) * cellSize];
  const cellKey = (p) => {
    const cx = Math.floor((p[0] - gridMin[0]) / cellSize), cz = Math.floor((p[2] - gridMin[1]) / cellSize);
    return { cx, cz, key: `${cx},${cz}` };
  };

  // --- Patches: per cell, Morton order, balanced split under the limits ---
  const byCell = new Map();
  for (const p of placements) {
    const { key, cx, cz } = cellKey(p.position);
    let cell = byCell.get(key);
    if (!cell) byCell.set(key, (cell = { cx, cz, list: [] }));
    cell.list.push(p);
  }
  const patches = [];
  for (const [, cell] of [...byCell].sort((a, b) => (morton3(a[1].cx, 0, a[1].cz) < morton3(b[1].cx, 0, b[1].cz) ? -1 : 1))) {
    const y = extent(cell.list.map((p) => p.position));
    const lo = [gridMin[0] + cell.cx * cellSize, y.min[1], gridMin[1] + cell.cz * cellSize];
    const hi = [lo[0] + cellSize, y.max[1], lo[2] + cellSize];
    for (const p of cell.list) p.code = mortonIn(p.position, lo, hi);
    cell.list.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.scatterIndex - b.scatterIndex || a.sourceRow - b.sourceRow));
    const total = cell.list.reduce((s, p) => s + p.triangles, 0);
    // Smallest chunk count k whose triangle-balanced split of the Morton order fits the limits.
    let k = Math.max(1, Math.ceil(cell.list.length / PATCH_LIMITS.maxInstances), Math.ceil(total / PATCH_LIMITS.maxTriangles));
    let chunks;
    for (;; ++k) {
      chunks = [];
      let current = [], cumulative = 0;
      for (const p of cell.list) {
        const boundary = (total * (chunks.length + 1)) / k;
        if (current.length && cumulative + p.triangles / 2 > boundary && chunks.length < k - 1) {
          chunks.push(current);
          current = [];
        }
        current.push(p);
        cumulative += p.triangles;
      }
      if (current.length) chunks.push(current);
      const fits = chunks.every((c) => c.length <= PATCH_LIMITS.maxInstances &&
        (c.length === 1 || c.reduce((s, p) => s + p.triangles, 0) <= PATCH_LIMITS.maxTriangles));
      if (fits) break;
    }
    for (const list of chunks) {
      const origin = choosePatchOrigin(list.map((p) => p.position));
      const min3 = [Infinity, Infinity, Infinity], max3 = [-Infinity, -Infinity, -Infinity];
      let height = 0;
      const meshes = new Set();
      for (const p of list) {
        for (let a = 0; a < 3; ++a) { min3[a] = Math.min(min3[a], p.box.min[a]); max3[a] = Math.max(max3[a], p.box.max[a]); }
        height = Math.max(height, p.box.max[1] - p.box.min[1]);
        meshes.add(p.mesh);
      }
      const materials = new Set();
      for (const mesh of meshes) for (const m of meshInfo(mesh).materials) materials.add(m);
      const classes = [...meshes].map((m) => meshInfo(m).class);
      const klass = classes.every((c) => c === "foliageOnly") ? "foliageOnly" : classes.every((c) => c === "solid") ? "solid" : "tree";
      patches.push({
        index: patches.length, cellKey: `${cell.cx},${cell.cz}`, origin, placements: list,
        triangles: list.reduce((s, p) => s + p.triangles, 0), boundsMin: min3, boundsMax: max3, height,
        materials: [...materials].sort((x, y) => x - y), class: klass, ...lodFor(height)
      });
    }
  }

  // --- Bit-exact reconstruction of every scatter placement ---
  let exact = 0, signedZero = 0, fallbackAxes = 0;
  for (const patch of patches) {
    const lowest = extent(patch.placements.map((p) => p.position)).min;
    fallbackAxes += patch.origin.filter((o, axis) => o === 0 && Math.floor(lowest[axis] / PATCH_ORIGIN_STEP) !== 0).length;
    const plantMatrix = translationMatrix(patch.origin);
    for (const p of patch.placements) {
      p.local = p.transform.slice();
      for (let axis = 0; axis < 3; ++axis) p.local[12 + axis] = f(p.transform[12 + axis] - patch.origin[axis]);
      const world = mulF32(plantMatrix, p.local);
      for (let k = 0; k < 16; ++k) {
        if (world[k] !== p.transform[k]) throw new RangeError(`Layout: patch ${patch.index} placement ${p.sourceRow} element ${k} is not reproduced (${world[k]} vs ${p.transform[k]})`);
        if (!Object.is(world[k], p.transform[k])) signedZero++;
      }
      exact++;
    }
  }

  // --- Assemblies for patches, plant list, cells ---
  const patchAssemblyBase = assemblies.length;
  for (const patch of patches)
    assemblies.push({
      index: assemblies.length, name: `patch_${patch.index}`, kind: "patch", class: patch.class, materials: patch.materials,
      boundsMin: patch.boundsMin.map((v, a) => v - patch.origin[a]), boundsMax: patch.boundsMax.map((v, a) => v - patch.origin[a]),
      height: patch.height, lodScale: patch.lodScale, cullDistance: patch.cullDistance, patch: patch.index
    });
  const plantList = [
    ...items.map((p) => ({ ...p, cell: cellKey(p.position).key })),
    ...patches.map((patch) => ({
      kind: "patch", assembly: patchAssemblyBase + patch.index, seed: plantSeed(0xfffffffe, patch.index), tint: 0x00ffffff,
      transform: translationMatrix(patch.origin), position: patch.placements[0].position, cell: patch.cellKey, patch: patch.index,
      sourceKey: [0xfffffffe, patch.index]
    }))
  ];
  const cells = new Map();
  for (const p of plantList) {
    let cell = cells.get(p.cell);
    if (!cell) {
      const [cx, cz] = p.cell.split(",").map(Number);
      cells.set(p.cell, (cell = { cx, cz, plants: [] }));
    }
    cell.plants.push(p);
  }
  const orderedCells = [...cells.values()].sort((a, b) => (morton3(a.cx, 0, a.cz) < morton3(b.cx, 0, b.cz) ? -1 : 1));
  const plantRecords = [], cellRecords = [], instanceRows = [];
  for (const [cellIndex, cell] of orderedCells.entries()) {
    const lo = [gridMin[0] + cell.cx * cellSize, Infinity, gridMin[1] + cell.cz * cellSize];
    const hi = [lo[0] + cellSize, -Infinity, lo[2] + cellSize];
    const contentMin = [Infinity, Infinity, Infinity], contentMax = [-Infinity, -Infinity, -Infinity];
    for (const p of cell.plants) {
      const a = assemblies[p.assembly];
      const box = transformedBox({ min: a.boundsMin, max: a.boundsMax }, p.transform);
      for (let k = 0; k < 3; ++k) { contentMin[k] = Math.min(contentMin[k], box.min[k]); contentMax[k] = Math.max(contentMax[k], box.max[k]); }
      p.code = mortonIn(p.position, [lo[0], contentMin[1] - 1, lo[2]], [hi[0], contentMax[1] + 1, hi[2]]);
    }
    cell.plants.sort((x, y) => {
      const cx = CLASS_ID[assemblies[x.assembly].class], cy = CLASS_ID[assemblies[y.assembly].class];
      return cx - cy || x.assembly - y.assembly || (x.code < y.code ? -1 : x.code > y.code ? 1 : 0) ||
        x.sourceKey[0] - y.sourceKey[0] || x.sourceKey[1] - y.sourceKey[1];
    });
    let maxCull = 0, unlimited = false;
    const firstPlant = plantRecords.length;
    for (const p of cell.plants) {
      const a = assemblies[p.assembly];
      const scale = Math.max(Math.hypot(p.transform[0], p.transform[1], p.transform[2]), Math.hypot(p.transform[4], p.transform[5], p.transform[6]),
        Math.hypot(p.transform[8], p.transform[9], p.transform[10]));
      // Per-plant override when the plant scale changes lod_for by more than 1 %.
      const scaled = lodFor(a.height * scale);
      const overrideLod = Math.abs(scaled.lodScale - a.lodScale) > 0.01 * a.lodScale ? scaled.lodScale : 0;
      const overrideCull = Math.abs(scaled.cullDistance - a.cullDistance) > 0.01 * Math.max(1, a.cullDistance) ? scaled.cullDistance : 0;
      const cull = overrideCull || a.cullDistance;
      if (cull === 0) unlimited = true;
      maxCull = Math.max(maxCull, cull);
      const flags = (p.kind === "plant" ? PLANT_FLAGS.impostorAllowed : 0) | (cull > 0 ? PLANT_FLAGS.hasCullDistance : 0);
      plantRecords.push({
        firstInstanceRow: instanceRows.length, domainCount: a.materials.length, flags, assembly: p.assembly, cell: cellIndex,
        seed: p.seed, tint: p.tint, lodScale: overrideLod, cullDistance: overrideCull
      });
      a.materials.forEach((material, domain) =>
        instanceRows.push({ plant: plantRecords.length - 1, assembly: p.assembly, domain, material, transform: p.transform }));
    }
    cellRecords.push({
      boundsMin: [lo[0], contentMin[1], lo[2]], boundsMax: [hi[0], contentMax[1], hi[2]],
      firstPlant, plantCount: cell.plants.length, maxCullDistance: unlimited ? 0 : maxCull, firstGroundTile: 0, groundTileCount: 0,
      grid: [cell.cx, cell.cz]
    });
  }

  const counts = patches.map((p) => p.placements.length).sort((a, b) => a - b);
  const tris = patches.map((p) => p.triangles).sort((a, b) => a - b);
  const q = (list, x) => list[Math.min(list.length - 1, Math.floor(x * list.length))] ?? 0;
  return {
    cellSize, gridMin, assemblies, patches, plantRecords, cellRecords, instanceRows,
    stats: {
      plants: items.length, scatterPlacements: placements.length, patches: patches.length, cells: cellRecords.length,
      topLevelUnits: plantRecords.length, instanceRows: instanceRows.length,
      exactPlacements: exact, signedZeroDifferences: signedZero, originFallbackAxes: fallbackAxes,
      patchInstances: { min: counts[0] ?? 0, p50: q(counts, 0.5), max: counts.at(-1) ?? 0, belowMinimum: counts.filter((c) => c < PATCH_LIMITS.minInstances).length },
      patchTriangles: { min: tris[0] ?? 0, p50: q(tris, 0.5), max: tris.at(-1) ?? 0 }
    }
  };
}

/** Binary tables. Records use the production codecs (VegetationSections.ts). */
export function encodeLayoutTables(layout) {
  const plantBytes = new Uint8Array(layout.plantRecords.length * PLANT_RECORD_BYTES);
  const plantView = new DataView(plantBytes.buffer);
  layout.plantRecords.forEach((r, i) => encodePlantRecord(plantView, i * PLANT_RECORD_BYTES, r));
  const cellBytes = new Uint8Array(layout.cellRecords.length * CELL_RECORD_BYTES);
  const cellView = new DataView(cellBytes.buffer);
  layout.cellRecords.forEach((r, i) => encodeCellRecord(cellView, i * CELL_RECORD_BYTES, r));
  const rows = new Uint8Array(layout.instanceRows.length * PLANT_INSTANCE_BYTES);
  const rowView = new DataView(rows.buffer);
  layout.instanceRows.forEach((r, i) => {
    const at = i * PLANT_INSTANCE_BYTES;
    [r.plant, r.assembly, r.domain, r.material].forEach((v, k) => rowView.setUint32(at + k * 4, v, true));
    r.transform.forEach((v, k) => rowView.setFloat32(at + 16 + k * 4, v, true));
  });
  const patchCount = layout.patches.reduce((s, p) => s + p.placements.length, 0);
  const patchBytes = new Uint8Array(patchCount * PATCH_INSTANCE_BYTES);
  const patchView = new DataView(patchBytes.buffer);
  let at = 0;
  for (const patch of layout.patches) {
    patch.firstInstance = at / PATCH_INSTANCE_BYTES;
    for (const p of patch.placements) {
      patchView.setUint32(at, p.scatterIndex, true);
      patchView.setUint32(at + 4, p.sourceRow, true);
      [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14].forEach((k, i) => patchView.setFloat32(at + 8 + i * 4, p.local[k], true));
      at += PATCH_INSTANCE_BYTES;
    }
  }
  return { plantBytes, cellBytes, rows, patchBytes };
}

/** Scene info from glTF: per mesh triangle count (cardified when available), bounds, materials, class. */
export async function sceneInfo(gltfPath, cardifyDir = null) {
  const gltf = JSON.parse(await readFile(gltfPath, "utf8"));
  const cardified = new Map();
  if (cardifyDir) {
    const report = JSON.parse(await readFile(join(cardifyDir, "cardify-report.json"), "utf8"));
    const part = new Set(report.materials.filter((m) => m.mode === "part").map((m) => m.material));
    for (const p of report.primitives) if (part.has(p.material)) cardified.set(`${p.mesh}/${p.primitive}`, p.outputTriangles);
  }
  const meshes = gltf.meshes.map((mesh, index) => {
    const primitiveBounds = mesh.primitives.map((p) => ({ min: gltf.accessors[p.attributes.POSITION].min, max: gltf.accessors[p.attributes.POSITION].max }));
    const min = [0, 1, 2].map((k) => Math.min(...primitiveBounds.map((b) => b.min[k])));
    const max = [0, 1, 2].map((k) => Math.max(...primitiveBounds.map((b) => b.max[k])));
    const triangles = mesh.primitives.reduce((s, p, i) => s + (cardified.get(`${index}/${i}`) ?? gltf.accessors[p.indices].count / 3), 0);
    const parts = mesh.primitives.map((_, primitive) => ({ mesh: index, primitive }));
    return { triangles, bounds: { min, max }, primitiveBounds, materials: mesh.primitives.map((p) => p.material ?? 0xffffffff), class: classifyAssembly(gltf, parts) };
  });
  return { gltf, meshes };
}

export async function writeVegetationLayout(gltfPath, manifestDir, outDir, { cardifyDir = null } = {}) {
  const manifest = JSON.parse(await readFile(join(manifestDir, "assembly-manifest.json"), "utf8"));
  const plants = new Uint8Array(await readFile(join(manifestDir, manifest.plants.uri)));
  const scatter = new Map();
  for (const entry of manifest.scatter) scatter.set(entry.placements.uri, new Uint8Array(await readFile(join(manifestDir, entry.placements.uri))));
  const scene = await sceneInfo(gltfPath, cardifyDir);
  const layout = buildVegetationLayout({ manifest, plants, scatter, scene });
  const tables = encodeLayoutTables(layout);
  await mkdir(outDir, { recursive: true });
  const files = { "patch-instances.bin": tables.patchBytes, "plant-instances.bin": tables.rows, "plant-records.bin": tables.plantBytes, "cell-records.bin": tables.cellBytes };
  const hashes = {};
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(outDir, name), bytes);
    hashes[name] = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  const json = {
    schema: VEGETATION_LAYOUT_SCHEMA, cellSize: layout.cellSize, gridMin: layout.gridMin, limits: PATCH_LIMITS, originStep: PATCH_ORIGIN_STEP,
    files: hashes, stats: layout.stats,
    assemblies: layout.assemblies.map(({ index, name, kind, class: klass, materials, boundsMin, boundsMax, height, lodScale, cullDistance, patch }) =>
      ({ index, name, kind, class: klass, materials, boundsMin, boundsMax, height, lodScale, cullDistance, ...(patch !== undefined ? { patch } : {}) })),
    patches: layout.patches.map((p) => ({ index: p.index, cell: p.cellKey, origin: p.origin, firstInstance: p.firstInstance, instances: p.placements.length,
      triangles: p.triangles, scatterPrototypes: [...new Set(p.placements.map((x) => x.scatterIndex))].sort((a, b) => a - b) })),
    cells: layout.cellRecords.map((c) => ({ grid: c.grid, boundsMin: c.boundsMin, boundsMax: c.boundsMax, firstPlant: c.firstPlant, plantCount: c.plantCount, maxCullDistance: c.maxCullDistance }))
  };
  await writeFile(join(outDir, "vegetation-layout.json"), JSON.stringify(json, null, 2));
  return json;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gltfArg, manifestArg, outArg, ...rest] = process.argv.slice(2);
  if (!outArg) throw new Error("usage: cells.mjs <scene.gltf> <manifest-dir> <out-dir> [--cardify <dir>]");
  const i = rest.indexOf("--cardify");
  const json = await writeVegetationLayout(resolve(gltfArg), resolve(manifestArg), resolve(outArg), { cardifyDir: i >= 0 ? resolve(rest[i + 1]) : null });
  console.log(JSON.stringify({ cellSize: json.cellSize, ...json.stats }, null, 2));
}
