/**
 * CC0 Poly Haven Broadleaf Woodland & Understory Asset Loader for `procedural-forest`.
 *
 * Loads 9 cohesive CC0 Poly Haven assets from `.local/assets/verdant-woodland/`:
 * - Hero broadleaf trees: `jacaranda_tree`, `island_tree_01`, `island_tree_02`, `tree_small_02`
 * - Mid-story woodland shrubs: `searsia_lucida` (3 variants), `searsia_burchellii` (2 variants)
 * - Ground-cover meadow & woodland herbs: `grass_medium_02` (2 tufts), `shrub_04`, `shrub_01`
 *
 * Preserves >88–100% leaf canopy surface area using exact 4-triangle curved-card collapse
 * on grid-leaf photogrammetry trees and attribute-preserving `MeshoptSimplifier` on branchlets.
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  decodePngAlphaMask,
  optimizeFoliageCards
} from "../../../engine/tools/foliage-cutout-optimizer.mjs";

const require = createRequire(import.meta.url);
const { MeshoptSimplifier } = require("../../../engine/node_modules/meshoptimizer");

function readGltfAccessorFloat(doc, binBuf, accIdx, comps) {
  const acc = doc.accessors[accIdx];
  const bv = doc.bufferViews[acc.bufferView];
  const byteOffset = binBuf.byteOffset + (bv.byteOffset || 0) + (acc.byteOffset || 0);
  if (bv.byteStride && bv.byteStride !== comps * 4) {
    const out = new Float32Array(acc.count * comps);
    const dv = new DataView(binBuf.buffer, byteOffset, acc.count * bv.byteStride);
    for (let i = 0; i < acc.count; i++) {
      for (let c = 0; c < comps; c++) {
        out[i * comps + c] = dv.getFloat32(i * bv.byteStride + c * 4, true);
      }
    }
    return out;
  }
  return new Float32Array(binBuf.buffer, byteOffset, acc.count * comps).slice();
}

function readGltfIndices(doc, binBuf, accIdx) {
  const acc = doc.accessors[accIdx];
  const bv = doc.bufferViews[acc.bufferView];
  const byteOffset = binBuf.byteOffset + (bv.byteOffset || 0) + (acc.byteOffset || 0);
  if (acc.componentType === 5125) {
    return new Uint32Array(binBuf.buffer, byteOffset, acc.count).slice();
  }
  const u16 = new Uint16Array(binBuf.buffer, byteOffset, acc.count);
  return Uint32Array.from(u16);
}

function compactIndexedMesh(pos, norm, uv, idx) {
  const vCount = pos.length / 3;
  const remap = new Int32Array(vCount);
  remap.fill(-1);
  let nextV = 0;
  const outIdx = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const oldV = idx[i];
    let nv = remap[oldV];
    if (nv < 0) {
      nv = nextV++;
      remap[oldV] = nv;
    }
    outIdx[i] = nv;
  }
  const outPos = new Float32Array(nextV * 3);
  const outNorm = new Float32Array(nextV * 3);
  const outUv = new Float32Array(nextV * 2);
  for (let oldV = 0; oldV < vCount; oldV++) {
    const nv = remap[oldV];
    if (nv < 0) continue;
    outPos[nv * 3 + 0] = pos[oldV * 3 + 0];
    outPos[nv * 3 + 1] = pos[oldV * 3 + 1];
    outPos[nv * 3 + 2] = pos[oldV * 3 + 2];
    outNorm[nv * 3 + 0] = norm[oldV * 3 + 0];
    outNorm[nv * 3 + 1] = norm[oldV * 3 + 1];
    outNorm[nv * 3 + 2] = norm[oldV * 3 + 2];
    outUv[nv * 2 + 0] = uv[oldV * 2 + 0];
    outUv[nv * 2 + 1] = uv[oldV * 2 + 1];
  }
  return { pos: outPos, norm: outNorm, uv: outUv, idx: outIdx };
}

function mergePrimitives(list) {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const m of list) {
    totalVerts += m.pos.length / 3;
    totalIdx += m.idx.length;
  }
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const idx = new Uint32Array(totalIdx);
  let vOff = 0;
  let iOff = 0;
  for (const m of list) {
    const vc = m.pos.length / 3;
    pos.set(m.pos, vOff * 3);
    norm.set(m.norm, vOff * 3);
    uv.set(m.uv, vOff * 2);
    for (let i = 0; i < m.idx.length; i++) {
      idx[iOff + i] = m.idx[i] + vOff;
    }
    vOff += vc;
    iOff += m.idx.length;
  }
  return { pos, norm, uv, idx };
}

function transformMesh(mesh, scale, offsetX = 0, offsetY = 0, offsetZ = 0) {
  const pos = new Float32Array(mesh.pos.length);
  for (let i = 0; i < mesh.pos.length; i += 3) {
    pos[i + 0] = (mesh.pos[i + 0] + offsetX) * scale;
    pos[i + 1] = (mesh.pos[i + 1] + offsetY) * scale;
    pos[i + 2] = (mesh.pos[i + 2] + offsetZ) * scale;
  }
  return { pos, norm: mesh.norm, uv: mesh.uv, idx: mesh.idx };
}

/** Strips flat ground-sand base skirt triangles on scanned coastal trunks (`island_tree_01/02`). */
function stripGroundSkirt(mesh, maxY = 0.055, minNormalY = 0.65, minRadius = 0.24) {
  const { pos, norm, uv, idx } = mesh;
  const kept = [];
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i], i1 = idx[i + 1], i2 = idx[i + 2];
    const cy = (pos[i0 * 3 + 1] + pos[i1 * 3 + 1] + pos[i2 * 3 + 1]) / 3;
    const cx = (pos[i0 * 3 + 0] + pos[i1 * 3 + 0] + pos[i2 * 3 + 0]) / 3;
    const cz = (pos[i0 * 3 + 2] + pos[i1 * 3 + 2] + pos[i2 * 3 + 2]) / 3;
    const ny = (norm[i0 * 3 + 1] + norm[i1 * 3 + 1] + norm[i2 * 3 + 1]) / 3;
    const r = Math.hypot(cx, cz);
    if (cy < maxY && ny > minNormalY && r > minRadius) {
      continue;
    }
    kept.push(i0, i1, i2);
  }
  if (kept.length === idx.length) return mesh;
  return compactIndexedMesh(pos, norm, uv, Uint32Array.from(kept));
}

/** Uniformly scales each connected leaf island around its own centroid to preserve 3D twig silhouette fullness. */
function inflateLeafComponents(mesh, scale = 1.14) {
  const { pos, norm, uv, idx } = mesh;
  const vc = pos.length / 3;
  const par = new Int32Array(vc);
  for (let i = 0; i < vc; i++) par[i] = i;
  const find = (x) => {
    while (par[x] !== x) {
      par[x] = par[par[x]];
      x = par[x];
    }
    return x;
  };
  for (let i = 0; i < idx.length; i += 3) {
    const a = find(idx[i]), b = find(idx[i + 1]), c = find(idx[i + 2]);
    if (a !== b) par[b] = a;
    if (a !== c) par[c] = a;
  }
  const sumX = new Float64Array(vc);
  const sumY = new Float64Array(vc);
  const sumZ = new Float64Array(vc);
  const cnt = new Int32Array(vc);
  for (let v = 0; v < vc; v++) {
    const r = find(v);
    sumX[r] += pos[v * 3];
    sumY[r] += pos[v * 3 + 1];
    sumZ[r] += pos[v * 3 + 2];
    cnt[r]++;
  }
  const outPos = new Float32Array(pos.length);
  for (let v = 0; v < vc; v++) {
    const r = find(v);
    const inv = 1 / Math.max(1, cnt[r]);
    const cx = sumX[r] * inv;
    const cy = sumY[r] * inv;
    const cz = sumZ[r] * inv;
    outPos[v * 3 + 0] = cx + (pos[v * 3 + 0] - cx) * scale;
    outPos[v * 3 + 1] = cy + (pos[v * 3 + 1] - cy) * scale;
    outPos[v * 3 + 2] = cz + (pos[v * 3 + 2] - cz) * scale;
  }
  return { pos: outPos, norm, uv, idx };
}

function simplifyMesh(mesh, targetTris, { maxError = 0.04, permissive = false } = {}) {
  const origTris = mesh.idx.length / 3;
  if (origTris <= targetTris * 1.05) {
    return mesh;
  }
  const vCount = mesh.pos.length / 3;
  const attrs = new Float32Array(vCount * 5);
  for (let v = 0; v < vCount; v++) {
    attrs[v * 5 + 0] = mesh.norm[v * 3 + 0];
    attrs[v * 5 + 1] = mesh.norm[v * 3 + 1];
    attrs[v * 5 + 2] = mesh.norm[v * 3 + 2];
    attrs[v * 5 + 3] = mesh.uv[v * 2 + 0];
    attrs[v * 5 + 4] = mesh.uv[v * 2 + 1];
  }
  const flags = permissive ? ["Permissive"] : [];
  const [simIdx] = MeshoptSimplifier.simplifyWithAttributes(
    mesh.idx,
    mesh.pos,
    3,
    attrs,
    5,
    [0.5, 0.5, 0.5, 2.0, 2.0],
    null,
    Math.max(12, Math.floor(targetTris)) * 3,
    maxError,
    flags
  );
  return compactIndexedMesh(mesh.pos, mesh.norm, mesh.uv, simIdx);
}

/** Splits an X-lined multi-stem ground-cover mesh (`shrub_01`, `shrub_04`) and returns a centered single lush stem cluster. */
function extractCenteredXCluster(mesh, xMin, xMax) {
  const { pos, norm, uv, idx } = mesh;
  const kept = [];
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i], i1 = idx[i + 1], i2 = idx[i + 2];
    const cx = (pos[i0 * 3] + pos[i1 * 3] + pos[i2 * 3]) / 3;
    if (cx >= xMin && cx <= xMax) {
      kept.push(i0, i1, i2);
    }
  }
  const sub = compactIndexedMesh(pos, norm, uv, Uint32Array.from(kept));
  let sumX = 0, sumZ = 0, minY = Infinity;
  const vc = sub.pos.length / 3;
  for (let v = 0; v < vc; v++) {
    sumX += sub.pos[v * 3];
    sumZ += sub.pos[v * 3 + 2];
    if (sub.pos[v * 3 + 1] < minY) minY = sub.pos[v * 3 + 1];
  }
  const cx = vc > 0 ? sumX / vc : 0;
  const cz = vc > 0 ? sumZ / vc : 0;
  return transformMesh(sub, 1.0, -cx, -minY, -cz);
}

async function readGltfAsset(assetDir) {
  const dirName = assetDir.split(/[\\/]/).pop();
  const gltfPath = join(assetDir, `${dirName}_2k.gltf`);
  const doc = JSON.parse(await readFile(gltfPath, "utf8"));
  const binBuf = await readFile(join(assetDir, doc.buffers[0].uri));
  return { doc, binBuf, assetDir };
}

function extractMeshPrimitive(doc, binBuf, meshIdx, primPredicate) {
  const m = doc.meshes[meshIdx];
  const results = [];
  for (const p of m.primitives) {
    const matName = doc.materials[p.material]?.name || "";
    if (!primPredicate(matName, p)) continue;
    const pos = readGltfAccessorFloat(doc, binBuf, p.attributes.POSITION, 3);
    const norm = readGltfAccessorFloat(doc, binBuf, p.attributes.NORMAL, 3);
    const uv = readGltfAccessorFloat(doc, binBuf, p.attributes.TEXCOORD_0, 2);
    const idx = readGltfIndices(doc, binBuf, p.indices);
    results.push({ matName, mesh: { pos, norm, uv, idx } });
  }
  return results;
}

function centerRootXZAndGroundY(woodMesh, leafMesh) {
  let minY = Infinity;
  let rootX = 0, rootZ = 0, rootCnt = 0;
  const vc = woodMesh.pos.length / 3;
  for (let v = 0; v < vc; v++) {
    const y = woodMesh.pos[v * 3 + 1];
    if (y < minY) minY = y;
  }
  const lowCut = minY + 0.35;
  for (let v = 0; v < vc; v++) {
    const y = woodMesh.pos[v * 3 + 1];
    if (y <= lowCut) {
      rootX += woodMesh.pos[v * 3 + 0];
      rootZ += woodMesh.pos[v * 3 + 2];
      rootCnt++;
    }
  }
  const ox = rootCnt > 0 ? -rootX / rootCnt : 0;
  const oz = rootCnt > 0 ? -rootZ / rootCnt : 0;
  const oy = -minY;
  return {
    ox,
    oy,
    oz,
    wood: transformMesh(woodMesh, 1.0, ox, oy, oz),
    leaves: transformMesh(leafMesh, 1.0, ox, oy, oz)
  };
}

/**
 * Loads all curated CC0 broadleaf trees, mid-story woodland shrubs, and ground-cover
 * clumps from `verdantDir` (`D:/shu/engine/.local/assets/verdant-woodland`).
 */
export async function loadVerdantWoodlandAssets(verdantDir) {
  await MeshoptSimplifier.ready;
  const rootDir = resolve(verdantDir);
  if (!existsSync(join(rootDir, "tree_small_02"))) {
    throw new Error(`Verdant woodland CC0 directory missing: ${rootDir}`);
  }

  /** @type {Record<string, { baseColor: string, normal: string|null, alpha: string|null, isFoliage: boolean, baseColorFactor: number[], roughnessFactor: number, alphaCutoff?: number, translucencyWeight?: number }>} */
  const materials = {};
  /** @type {Array<{ speciesName: string, tier: string, trunkName: string, canopyName: string, trunkMat: string, canopyMat: string, trunk: any, canopy: any }>} */
  const treeSpecies = [];
  /** @type {Array<{ key: string, name: string, material: string, mesh: any, baseColor: string, normal: string|null, alpha: string|null, alphaCutoff: number }>} */
  const groundCoverMeshes = [];

  const tex = (id, file) => join(rootDir, id, "textures", file);
  const alphaMaskCache = new Map();
  const loadAlphaMask = (alphaPath) => {
    let mask = alphaMaskCache.get(alphaPath);
    if (!mask) {
      mask = decodePngAlphaMask(readFileSync(alphaPath));
      alphaMaskCache.set(alphaPath, mask);
    }
    return mask;
  };
  const optimizeCanopy = (rawMesh, alphaPath, opts) => {
    const res = optimizeFoliageCards(rawMesh, {
      alphaMask: loadAlphaMask(alphaPath),
      padTexels: 2,
      ...opts
    });
    console.log(
      `[verdant-woodland/R1] ${opts.label}: cards ${res.stats.inputCards}->${res.stats.outputCards} ` +
        `(empty=${res.stats.droppedEmptyCards}), tris ${res.stats.inputTriangles}->${res.stats.outputTriangles}, ` +
        `trimArea=${(res.stats.avgTrimAreaRatio * 100).toFixed(1)}%, scale=${res.stats.cardScale}`
    );
    return res.mesh;
  };

  // -------------------------------------------------------------------------
  // 1. Hero Emergent Broadleaf: Jacaranda Tree (scaled 0.86x -> ~16.6 m tall, ~20 m wide lush canopy!)
  // -------------------------------------------------------------------------
  {
    const id = "jacaranda_tree";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const trunkRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /trunk/i.test(n))[0].mesh;
    const branchRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /branch/i.test(n))[0].mesh;
    const leafRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /leave/i.test(n))[0].mesh;
    const leafAlpha = tex(id, "jacaranda_tree_leaves_alpha_2k.png");

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 9000, { maxError: 0.05, permissive: true }),
      simplifyMesh(branchRaw, 12000, { maxError: 0.06, permissive: false })
    ]);
    // 24k compound curved 4-tri fronds (2x fewer VG clusters, slightly fuller scale for rich silhouette)
    const leafSim = optimizeCanopy(leafRaw, leafAlpha, {
      label: "jacaranda_giant",
      curved: true,
      maxCards: 24000,
      alphaCutoff: 0.24,
      targetCoverage: 1.08,
      maxCardScale: 1.48
    });
    const centered = centerRootXZAndGroundY(woodMerged, leafSim);
    const scale = 0.86;
    const wood = transformMesh(centered.wood, scale);
    const canopy = transformMesh(centered.leaves, scale);

    materials.jacaranda_wood = {
      baseColor: tex(id, "jacaranda_tree_trunk_diff_2k.jpg"),
      normal: tex(id, "jacaranda_tree_trunk_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.86, 0.84, 0.80, 1],
      roughnessFactor: 0.88
    };
    materials.jacaranda_leaves = {
      baseColor: tex(id, "jacaranda_tree_leaves_diff_2k.jpg"),
      normal: tex(id, "jacaranda_tree_leaves_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.92, 1.0, 0.72, 1],
      roughnessFactor: 0.42,
      alphaCutoff: 0.30,
      translucencyWeight: 0.62
    };
    treeSpecies.push({
      speciesName: "jacaranda_giant",
      tier: "emergent",
      trunkName: "jacaranda_giant_trunk",
      canopyName: "jacaranda_giant_canopy",
      trunkMat: "jacaranda_wood",
      canopyMat: "jacaranda_leaves",
      trunk: wood,
      canopy
    });
  }

  // -------------------------------------------------------------------------
  // 2. Hero Broadleaf Oak-Like #1: Island Tree 01 (gnarled trunk + huge oak-like crown, scaled 2.05x -> ~10.2 m)
  // -------------------------------------------------------------------------
  {
    const id = "island_tree_01";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const trunkRaw = stripGroundSkirt(
      extractMeshPrimitive(doc, binBuf, 0, (n) => n === "island_tree_01")[0].mesh
    );
    const branchRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /branch/i.test(n))[0].mesh;
    const leafRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /leave/i.test(n))[0].mesh;
    const leafAlpha = tex(id, "island_tree_01_leaves_alpha_2k.png");

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 8000, { maxError: 0.05 }),
      simplifyMesh(branchRaw, 10000, { maxError: 0.06 })
    ]);
    // 22k compound 4-tri curved oak cards (2x fewer VG clusters with fuller leaf clusters)
    const leafCards = optimizeCanopy(leafRaw, leafAlpha, {
      label: "broadleaf_oak_01",
      curved: true,
      maxCards: 22000,
      alphaCutoff: 0.24,
      targetCoverage: 1.08,
      maxCardScale: 1.38
    });
    const centered = centerRootXZAndGroundY(woodMerged, leafCards);
    const scale = 2.05;
    const wood = transformMesh(centered.wood, scale);
    const canopy = transformMesh(centered.leaves, scale);

    materials.island_oak01_wood = {
      baseColor: tex(id, "island_tree_01_diff_2k.jpg"),
      normal: tex(id, "island_tree_01_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.82, 0.80, 0.76, 1],
      roughnessFactor: 0.88
    };
    materials.island_oak01_leaves = {
      baseColor: tex(id, "island_tree_01_leaves_diff_2k.jpg"),
      normal: tex(id, "island_tree_01_leaves_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.88, 1.0, 0.74, 1],
      roughnessFactor: 0.40,
      alphaCutoff: 0.30,
      translucencyWeight: 0.60
    };
    treeSpecies.push({
      speciesName: "broadleaf_oak_01",
      tier: "broadleaf",
      trunkName: "broadleaf_oak_01_trunk",
      canopyName: "broadleaf_oak_01_canopy",
      trunkMat: "island_oak01_wood",
      canopyMat: "island_oak01_leaves",
      trunk: wood,
      canopy
    });
  }

  // -------------------------------------------------------------------------
  // 3. Hero Broadleaf Spreading #2: Island Tree 02 (wide full canopy, scaled 2.35x -> ~8.0 m)
  // -------------------------------------------------------------------------
  {
    const id = "island_tree_02";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const trunkRaw = stripGroundSkirt(
      extractMeshPrimitive(doc, binBuf, 0, (n) => n === "island_tree_02")[0].mesh
    );
    const branchRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /branch/i.test(n))[0].mesh;
    const leafRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /leave/i.test(n))[0].mesh;
    const leafAlpha = tex(id, "island_tree_02_leaves_alpha_2k.png");

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 7000, { maxError: 0.05 }),
      simplifyMesh(branchRaw, 10000, { maxError: 0.06 })
    ]);
    // 17k compound 4-tri curved oak cards (nearly 2x fewer VG clusters with fuller leaf clusters)
    const leafCards = optimizeCanopy(leafRaw, leafAlpha, {
      label: "broadleaf_oak_02",
      curved: true,
      maxCards: 17000,
      alphaCutoff: 0.24,
      targetCoverage: 1.08,
      maxCardScale: 1.32
    });
    const centered = centerRootXZAndGroundY(woodMerged, leafCards);
    const scale = 2.35;
    const wood = transformMesh(centered.wood, scale);
    const canopy = transformMesh(centered.leaves, scale);

    materials.island_oak02_wood = {
      baseColor: tex(id, "island_tree_02_diff_2k.jpg"),
      normal: tex(id, "island_tree_02_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.84, 0.82, 0.78, 1],
      roughnessFactor: 0.88
    };
    materials.island_oak02_leaves = {
      baseColor: tex(id, "island_tree_02_leaves_diff_2k.jpg"),
      normal: tex(id, "island_tree_02_leaves_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.90, 1.0, 0.72, 1],
      roughnessFactor: 0.40,
      alphaCutoff: 0.30,
      translucencyWeight: 0.60
    };
    treeSpecies.push({
      speciesName: "broadleaf_oak_02",
      tier: "broadleaf",
      trunkName: "broadleaf_oak_02_trunk",
      canopyName: "broadleaf_oak_02_canopy",
      trunkMat: "island_oak02_wood",
      canopyMat: "island_oak02_leaves",
      trunk: wood,
      canopy
    });
  }

  // -------------------------------------------------------------------------
  // 4. Upright Woodland Beech/Ash: Tree Small 02 (classic natural temperate broadleaf, scaled 2.15x -> ~9.7 m)
  // -------------------------------------------------------------------------
  {
    const id = "tree_small_02";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const trunkRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /trunk/i.test(n))[0].mesh;
    const branchRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /branch/i.test(n))[0].mesh;
    const leafRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /leave/i.test(n))[0].mesh;
    const leafAlpha = tex(id, "tree_small_02_leaves_alpha_2k.png");

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 7000, { maxError: 0.05 }),
      simplifyMesh(branchRaw, 10000, { maxError: 0.055 })
    ]);
    // Preserve 3D branched multi-leaf twigs at 78k tris (2x fewer VG clusters) + 1.18x island fullness
    const leafSim = inflateLeafComponents(
      simplifyMesh(leafRaw, 78000, { maxError: 0.06, permissive: false }),
      1.18
    );
    console.log(
      `[verdant-woodland] woodland_beech_01: preserved 3D multi-leaf twigs (${leafRaw.idx.length / 3}->${leafSim.idx.length / 3} tris)`
    );
    const centered = centerRootXZAndGroundY(woodMerged, leafSim);
    const scale = 2.15;
    const wood = transformMesh(centered.wood, scale);
    const canopy = transformMesh(centered.leaves, scale);

    materials.woodland_beech_wood = {
      baseColor: tex(id, "tree_small_02_diff_2k.jpg"),
      normal: tex(id, "tree_small_02_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.85, 0.83, 0.78, 1],
      roughnessFactor: 0.88
    };
    materials.woodland_beech_leaves = {
      baseColor: tex(id, "tree_small_02_leaves_diff_2k.jpg"),
      normal: tex(id, "tree_small_02_leaves_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.92, 1.0, 0.76, 1],
      roughnessFactor: 0.42,
      alphaCutoff: 0.30,
      translucencyWeight: 0.62
    };
    treeSpecies.push({
      speciesName: "woodland_beech_01",
      tier: "broadleaf",
      trunkName: "woodland_beech_01_trunk",
      canopyName: "woodland_beech_01_canopy",
      trunkMat: "woodland_beech_wood",
      canopyMat: "woodland_beech_leaves",
      trunk: wood,
      canopy
    });
  }

  // -------------------------------------------------------------------------
  // 5. Dense Mid-Story Woodland Understory Shrubs: Searsia Lucida (3 lush variants, 2.4–3.4 m)
  // -------------------------------------------------------------------------
  {
    const id = "searsia_lucida";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const leafAlpha = tex(id, "searsia_lucida_alpha_2k.png");
    materials.searsia_lucida_wood = {
      baseColor: tex(id, "searsia_lucida_diff_2k.jpg"),
      normal: tex(id, "searsia_lucida_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.84, 0.80, 0.74, 1],
      roughnessFactor: 0.88
    };
    materials.searsia_lucida_foliage = {
      baseColor: tex(id, "searsia_lucida_diff_2k.jpg"),
      normal: tex(id, "searsia_lucida_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.88, 1.0, 0.72, 1],
      roughnessFactor: 0.42,
      alphaCutoff: 0.28,
      translucencyWeight: 0.58
    };
    const specs = [
      { meshIdx: 0, name: "searsia_shrub_a", scale: 1.45 },
      { meshIdx: 1, name: "searsia_shrub_b", scale: 1.40 },
      { meshIdx: 2, name: "searsia_shrub_c", scale: 1.38 }
    ];
    for (const sp of specs) {
      const trunkRaw = extractMeshPrimitive(doc, binBuf, sp.meshIdx, (n) => n === "searsia_lucida")[0].mesh;
      const leavesList = extractMeshPrimitive(doc, binBuf, sp.meshIdx, (n) => /leave|twig/i.test(n)).map((x) => x.mesh);
      const woodSim = simplifyMesh(trunkRaw, 4500, { maxError: 0.055 });
      // Keep 3D curved leaves+twigs lean (13k vs 28k) across 965 understory shrub placements
      const leafMerged = mergePrimitives(leavesList);
      const leafOpt = inflateLeafComponents(
        simplifyMesh(leafMerged, 13000, { maxError: 0.065, permissive: true }),
        1.16
      );
      console.log(
        `[verdant-woodland] ${sp.name}: preserved 3D leaves+twigs (${leafMerged.idx.length / 3}->${leafOpt.idx.length / 3} tris)`
      );
      const centered = centerRootXZAndGroundY(woodSim, leafOpt);
      treeSpecies.push({
        speciesName: sp.name,
        tier: "shrub",
        trunkName: `${sp.name}_trunk`,
        canopyName: `${sp.name}_canopy`,
        trunkMat: "searsia_lucida_wood",
        canopyMat: "searsia_lucida_foliage",
        trunk: transformMesh(centered.wood, sp.scale),
        canopy: transformMesh(centered.leaves, sp.scale)
      });
    }
  }

  // -------------------------------------------------------------------------
  // 6. Wide Spreading Woodland Thicket Bushes: Searsia Burchellii (2 variants, 2.8–3.8 m)
  // -------------------------------------------------------------------------
  {
    const id = "searsia_burchellii";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const leafAlpha = tex(id, "searsia_burchellii_alpha_2k.png");
    materials.searsia_burchellii_wood = {
      baseColor: tex(id, "searsia_burchellii_diff_2k.jpg"),
      normal: tex(id, "searsia_burchellii_nor_gl_2k.jpg"),
      alpha: null,
      isFoliage: false,
      baseColorFactor: [0.82, 0.78, 0.72, 1],
      roughnessFactor: 0.88
    };
    materials.searsia_burchellii_foliage = {
      baseColor: tex(id, "searsia_burchellii_diff_2k.jpg"),
      normal: tex(id, "searsia_burchellii_nor_gl_2k.jpg"),
      alpha: leafAlpha,
      isFoliage: true,
      baseColorFactor: [0.86, 1.0, 0.70, 1],
      roughnessFactor: 0.44,
      alphaCutoff: 0.28,
      translucencyWeight: 0.56
    };
    const specs = [
      { meshIdx: 0, name: "thicket_bush_a", scale: 1.15 },
      { meshIdx: 1, name: "thicket_bush_b", scale: 1.18 }
    ];
    for (const sp of specs) {
      const trunkRaw = extractMeshPrimitive(doc, binBuf, sp.meshIdx, (n) => n === "searsia_burchellii")[0].mesh;
      const twigsRaw = extractMeshPrimitive(doc, binBuf, sp.meshIdx, (n) => /twig/i.test(n)).map((x) => x.mesh);
      const leavesRaw = extractMeshPrimitive(doc, binBuf, sp.meshIdx, (n) => /leave/i.test(n)).map((x) => x.mesh);
      const woodSim = mergePrimitives([
        simplifyMesh(trunkRaw, 4500, { maxError: 0.06 }),
        ...twigsRaw.map((tw) => simplifyMesh(tw, 4500, { maxError: 0.06 }))
      ]);
      // 16k compound tight-trimmed cards (2x fewer shrub clusters with fuller card scale)
      const leafSim = optimizeCanopy(mergePrimitives(leavesRaw), leafAlpha, {
        label: sp.name,
        maxCards: 16000,
        alphaCutoff: 0.22,
        targetCoverage: 1.06,
        maxCardScale: 1.48
      });
      const centered = centerRootXZAndGroundY(woodSim, leafSim);
      treeSpecies.push({
        speciesName: sp.name,
        tier: "shrub",
        trunkName: `${sp.name}_trunk`,
        canopyName: `${sp.name}_canopy`,
        trunkMat: "searsia_burchellii_wood",
        canopyMat: "searsia_burchellii_foliage",
        trunk: transformMesh(centered.wood, sp.scale),
        canopy: transformMesh(centered.leaves, sp.scale)
      });
    }
  }

  // -------------------------------------------------------------------------
  // 7. Channel B Ground Cover Additions: Decimated 3D Grass Tufts & Woodland Herbs (320-520 tris/clump)
  // -------------------------------------------------------------------------
  {
    const id = "grass_medium_02";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    for (const [meshIdx, key, targetTris] of [
      [3, "meadow_tuft_a", 400],
      [4, "meadow_tuft_b", 320]
    ]) {
      const raw = extractMeshPrimitive(doc, binBuf, meshIdx, () => true)[0].mesh;
      const decimated = inflateLeafComponents(
        simplifyMesh(raw, targetTris, { maxError: 0.09, permissive: true }),
        1.14
      );
      console.log(
        `[verdant-woodland/GC] ${key}: decimated ${raw.idx.length / 3}->${decimated.idx.length / 3} tris`
      );
      groundCoverMeshes.push({
        key,
        name: `grass_medium_02_${meshIdx}`,
        material: "grass_medium_02",
        mesh: decimated,
        baseColor: tex(id, "grass_medium_02_diff_2k.jpg"),
        normal: tex(id, "grass_medium_02_nor_gl_2k.jpg"),
        alpha: tex(id, "grass_medium_02_alpha_2k.png"),
        alphaCutoff: 0.30
      });
    }
  }
  {
    const id = "shrub_04";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const raw = extractMeshPrimitive(doc, binBuf, 0, () => true)[0].mesh;
    // Extract the lush right-most stem cluster (x in [-0.14, 0.08]), decimated 7x for fast Channel B scatter
    const cluster = extractCenteredXCluster(raw, -0.14, 0.08);
    const stem = inflateLeafComponents(
      simplifyMesh(cluster, 460, { maxError: 0.09, permissive: true }),
      1.16
    );
    console.log(
      `[verdant-woodland/GC] woodland_sapling_04: decimated ${cluster.idx.length / 3}->${stem.idx.length / 3} tris`
    );
    groundCoverMeshes.push({
      key: "woodland_sapling_04",
      name: "shrub_04_sapling",
      material: "shrub_04",
      mesh: stem,
      baseColor: tex(id, "shrub_04_diff_2k.jpg"),
      normal: tex(id, "shrub_04_nor_gl_2k.jpg"),
      alpha: tex(id, "shrub_04_alpha_2k.png"),
      alphaCutoff: 0.32
    });
  }
  {
    const id = "shrub_01";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const raw = extractMeshPrimitive(doc, binBuf, 0, () => true)[0].mesh;
    // Extract one centered lush broadleaf herb stem (x in [-0.55, 0.15]), decimated 8x for fast Channel B scatter
    const cluster = extractCenteredXCluster(raw, -0.55, 0.15);
    const stem = inflateLeafComponents(
      simplifyMesh(cluster, 520, { maxError: 0.09, permissive: true }),
      1.16
    );
    console.log(
      `[verdant-woodland/GC] woodland_herb_01: decimated ${cluster.idx.length / 3}->${stem.idx.length / 3} tris`
    );
    groundCoverMeshes.push({
      key: "woodland_herb_01",
      name: "shrub_01_herb",
      material: "shrub_01",
      mesh: stem,
      baseColor: tex(id, "shrub_01_diff_2k.jpg"),
      normal: tex(id, "shrub_01_nor_gl_2k.jpg"),
      alpha: tex(id, "shrub_01_alpha_2k.png"),
      alphaCutoff: 0.32
    });
  }

  return { materials, treeSpecies, groundCoverMeshes };
}
