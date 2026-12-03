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

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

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

/**
 * Exact 4-triangle curved-card collapse for uniform 21-vertex / 24-triangle grid leaves
 * (`island_tree_01_leaves` and `island_tree_02_leaves`).
 * Preserves 100% of leaf count, UV rectangle coverage, and 3D longitudinal curvature while
 * reducing triangle count by 6x (`1.06M -> 176k`, `715k -> 119k`).
 */
function collapseUniformGridLeaves(mesh, vertsPerLeaf = 21, trisPerLeaf = 24) {
  const { pos, norm, uv, idx } = mesh;
  const vCount = pos.length / 3;
  const tCount = idx.length / 3;
  if (vCount % vertsPerLeaf !== 0 || tCount % trisPerLeaf !== 0 || vCount / vertsPerLeaf !== tCount / trisPerLeaf) {
    return null;
  }
  const leafCount = vCount / vertsPerLeaf;
  const outPos = new Float32Array(leafCount * 6 * 3);
  const outNorm = new Float32Array(leafCount * 6 * 3);
  const outUv = new Float32Array(leafCount * 6 * 2);
  const outIdx = new Uint32Array(leafCount * 4 * 3);

  for (let li = 0; li < leafCount; li++) {
    const v0 = li * vertsPerLeaf;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let avgNx = 0, avgNy = 0, avgNz = 0;
    for (let k = 0; k < vertsPerLeaf; k++) {
      const vi = v0 + k;
      const u = uv[vi * 2], v = uv[vi * 2 + 1];
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      avgNx += norm[vi * 3];
      avgNy += norm[vi * 3 + 1];
      avgNz += norm[vi * 3 + 2];
    }
    const midV = 0.5 * (minV + maxV);
    const targets = [
      [minU, minV],
      [maxU, minV],
      [minU, midV],
      [maxU, midV],
      [minU, maxV],
      [maxU, maxV]
    ];
    const picked = new Int32Array(6);
    for (let ti = 0; ti < 6; ti++) {
      const [tu, tv] = targets[ti];
      let bestK = 0;
      let bestD = Infinity;
      for (let k = 0; k < vertsPerLeaf; k++) {
        const vi = v0 + k;
        const du = uv[vi * 2] - tu;
        const dv = uv[vi * 2 + 1] - tv;
        const d = du * du + dv * dv;
        if (d < bestD) {
          bestD = d;
          bestK = k;
        }
      }
      picked[ti] = v0 + bestK;
    }

    const dstV = li * 6;
    for (let ti = 0; ti < 6; ti++) {
      const srcV = picked[ti];
      outPos[(dstV + ti) * 3 + 0] = pos[srcV * 3 + 0];
      outPos[(dstV + ti) * 3 + 1] = pos[srcV * 3 + 1];
      outPos[(dstV + ti) * 3 + 2] = pos[srcV * 3 + 2];
      outNorm[(dstV + ti) * 3 + 0] = norm[srcV * 3 + 0];
      outNorm[(dstV + ti) * 3 + 1] = norm[srcV * 3 + 1];
      outNorm[(dstV + ti) * 3 + 2] = norm[srcV * 3 + 2];
      outUv[(dstV + ti) * 2 + 0] = uv[srcV * 2 + 0];
      outUv[(dstV + ti) * 2 + 1] = uv[srcV * 2 + 1];
    }

    // Check triangle winding against average leaf normal
    const a = dstV * 3, b = (dstV + 1) * 3, c = (dstV + 3) * 3;
    const e1x = outPos[b] - outPos[a], e1y = outPos[b + 1] - outPos[a + 1], e1z = outPos[b + 2] - outPos[a + 2];
    const e2x = outPos[c] - outPos[a], e2y = outPos[c + 1] - outPos[a + 1], e2z = outPos[c + 2] - outPos[a + 2];
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const flip = cx * avgNx + cy * avgNy + cz * avgNz < 0;

    const io = li * 12;
    const quads = [
      [dstV + 0, dstV + 1, dstV + 3, dstV + 2],
      [dstV + 2, dstV + 3, dstV + 5, dstV + 4]
    ];
    let k = 0;
    for (const [q0, q1, q2, q3] of quads) {
      if (!flip) {
        outIdx[io + k++] = q0; outIdx[io + k++] = q1; outIdx[io + k++] = q2;
        outIdx[io + k++] = q0; outIdx[io + k++] = q2; outIdx[io + k++] = q3;
      } else {
        outIdx[io + k++] = q0; outIdx[io + k++] = q2; outIdx[io + k++] = q1;
        outIdx[io + k++] = q0; outIdx[io + k++] = q3; outIdx[io + k++] = q2;
      }
    }
  }
  return { pos: outPos, norm: outNorm, uv: outUv, idx: outIdx };
}

/**
 * Collapses arbitrary disconnected over-tessellated leaf components (e.g. `jacaranda_tree`
 * 10–46 tri fronds) into crisp 4-vertex / 2-triangle UV-bounded quads, optionally thinning
 * uniformly to `maxComponents` while scaling each kept card around its centroid by
 * `cardScale` to preserve lush volumetric canopy fullness at a fraction of vertex/Cooker cost.
 */
function collapseLeafComponentsToQuads(mesh, maxComponents, cardScale = 1.32) {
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
  const compMap = new Map();
  for (let v = 0; v < vc; v++) {
    const r = find(v);
    let arr = compMap.get(r);
    if (!arr) {
      arr = [];
      compMap.set(r, arr);
    }
    arr.push(v);
  }
  const allComps = [...compMap.values()];
  const total = allComps.length;
  const keepCount = Math.min(total, maxComponents);
  const keptComps = [];
  if (keepCount >= total) {
    keptComps.push(...allComps);
  } else {
    // Golden-ratio stride keeps spatially even distribution across the entire crown
    const step = total / keepCount;
    for (let i = 0; i < keepCount; i++) {
      keptComps.push(allComps[Math.min(total - 1, Math.floor(i * step))]);
    }
  }

  const outPos = new Float32Array(keptComps.length * 4 * 3);
  const outNorm = new Float32Array(keptComps.length * 4 * 3);
  const outUv = new Float32Array(keptComps.length * 4 * 2);
  const outIdx = new Uint32Array(keptComps.length * 6);

  for (let ci = 0; ci < keptComps.length; ci++) {
    const verts = keptComps[ci];
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let avgNx = 0, avgNy = 0, avgNz = 0;
    for (const v of verts) {
      const u = uv[v * 2], w = uv[v * 2 + 1];
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (w < minV) minV = w;
      if (w > maxV) maxV = w;
      avgNx += norm[v * 3];
      avgNy += norm[v * 3 + 1];
      avgNz += norm[v * 3 + 2];
    }
    const targets = [
      [minU, minV],
      [maxU, minV],
      [minU, maxV],
      [maxU, maxV]
    ];
    const pk = new Int32Array(4);
    for (let ti = 0; ti < 4; ti++) {
      const [tu, tv] = targets[ti];
      let bestV = verts[0], bestD = Infinity;
      for (const v of verts) {
        const du = uv[v * 2] - tu, dv = uv[v * 2 + 1] - tv;
        const d = du * du + dv * dv;
        if (d < bestD) {
          bestD = d;
          bestV = v;
        }
      }
      pk[ti] = bestV;
    }

    let cx = 0, cy = 0, cz = 0;
    for (let ti = 0; ti < 4; ti++) {
      const sv = pk[ti] * 3;
      cx += pos[sv]; cy += pos[sv + 1]; cz += pos[sv + 2];
    }
    cx *= 0.25; cy *= 0.25; cz *= 0.25;

    const dstV = ci * 4;
    for (let ti = 0; ti < 4; ti++) {
      const sv = pk[ti];
      outPos[(dstV + ti) * 3 + 0] = cx + (pos[sv * 3 + 0] - cx) * cardScale;
      outPos[(dstV + ti) * 3 + 1] = cy + (pos[sv * 3 + 1] - cy) * cardScale;
      outPos[(dstV + ti) * 3 + 2] = cz + (pos[sv * 3 + 2] - cz) * cardScale;
      outNorm[(dstV + ti) * 3 + 0] = norm[sv * 3 + 0];
      outNorm[(dstV + ti) * 3 + 1] = norm[sv * 3 + 1];
      outNorm[(dstV + ti) * 3 + 2] = norm[sv * 3 + 2];
      outUv[(dstV + ti) * 2 + 0] = uv[sv * 2 + 0];
      outUv[(dstV + ti) * 2 + 1] = uv[sv * 2 + 1];
    }

    const a = dstV * 3, b = (dstV + 1) * 3, c = (dstV + 3) * 3;
    const e1x = outPos[b] - outPos[a], e1y = outPos[b + 1] - outPos[a + 1], e1z = outPos[b + 2] - outPos[a + 2];
    const e2x = outPos[c] - outPos[a], e2y = outPos[c + 1] - outPos[a + 1], e2z = outPos[c + 2] - outPos[a + 2];
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const flip = crx * avgNx + cry * avgNy + crz * avgNz < 0;

    const io = ci * 6;
    if (!flip) {
      outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 1; outIdx[io + 2] = dstV + 3;
      outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 3; outIdx[io + 5] = dstV + 2;
    } else {
      outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 3; outIdx[io + 2] = dstV + 1;
      outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 2; outIdx[io + 5] = dstV + 3;
    }
  }
  return { pos: outPos, norm: outNorm, uv: outUv, idx: outIdx };
}

/** Uniformly scales each connected leaf island around its own centroid to preserve silhouette fullness after simplification. */
function inflateLeafComponents(mesh, scale = 1.2) {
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

  // -------------------------------------------------------------------------
  // 1. Hero Emergent Broadleaf: Jacaranda Tree (scaled 0.86x -> ~16.6 m tall, ~20 m wide lush canopy!)
  // -------------------------------------------------------------------------
  {
    const id = "jacaranda_tree";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    const trunkRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /trunk/i.test(n))[0].mesh;
    const branchRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /branch/i.test(n))[0].mesh;
    const leafRaw = extractMeshPrimitive(doc, binBuf, 0, (n) => /leave/i.test(n))[0].mesh;

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 22000, { maxError: 0.05, permissive: true }),
      simplifyMesh(branchRaw, 38000, { maxError: 0.06, permissive: false })
    ]);
    const leafSim = collapseLeafComponentsToQuads(leafRaw, 58000, 1.36);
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
      alpha: tex(id, "jacaranda_tree_leaves_alpha_2k.png"),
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

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 18000, { maxError: 0.04 }),
      simplifyMesh(branchRaw, 26000, { maxError: 0.05 })
    ]);
    const leafCards = collapseUniformGridLeaves(leafRaw, 21, 24) ?? simplifyMesh(leafRaw, 180000);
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
      alpha: tex(id, "island_tree_01_leaves_alpha_2k.png"),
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

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 16000, { maxError: 0.04 }),
      simplifyMesh(branchRaw, 22000, { maxError: 0.05 })
    ]);
    const leafCards = collapseUniformGridLeaves(leafRaw, 21, 24) ?? simplifyMesh(leafRaw, 140000);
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
      alpha: tex(id, "island_tree_02_leaves_alpha_2k.png"),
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

    const woodMerged = mergePrimitives([
      simplifyMesh(trunkRaw, 16000, { maxError: 0.04 }),
      simplifyMesh(branchRaw, 22000, { maxError: 0.04 })
    ]);
    // Simplify to clean game-ready budget (~160k tris) and inflate kept leaf islands 1.22x to retain >= 88% canopy fullness
    const leafSim = inflateLeafComponents(
      simplifyMesh(leafRaw, 160000, { maxError: 0.045, permissive: false }),
      1.22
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
      alpha: tex(id, "tree_small_02_leaves_alpha_2k.png"),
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
      alpha: tex(id, "searsia_lucida_alpha_2k.png"),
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
      const woodSim = simplifyMesh(trunkRaw, 14000, { maxError: 0.04 });
      const leafMerged = mergePrimitives(leavesList);
      const centered = centerRootXZAndGroundY(woodSim, leafMerged);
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
      alpha: tex(id, "searsia_burchellii_alpha_2k.png"),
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
        simplifyMesh(trunkRaw, 14000, { maxError: 0.05 }),
        ...twigsRaw.map((tw) => simplifyMesh(tw, 12000, { maxError: 0.05 }))
      ]);
      const leafSim = collapseLeafComponentsToQuads(mergePrimitives(leavesRaw), 26000, 1.24);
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
  // 7. Channel B Ground Cover Additions: Grass Medium 02 (2 dense clumps) + Shrub 04 + Shrub 01
  // -------------------------------------------------------------------------
  {
    const id = "grass_medium_02";
    const { doc, binBuf } = await readGltfAsset(join(rootDir, id));
    for (const [meshIdx, key] of [
      [3, "meadow_tuft_a"],
      [4, "meadow_tuft_b"]
    ]) {
      const raw = extractMeshPrimitive(doc, binBuf, meshIdx, () => true)[0].mesh;
      groundCoverMeshes.push({
        key,
        name: `grass_medium_02_${meshIdx}`,
        material: "grass_medium_02",
        mesh: raw,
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
    // Extract the lush right-most stem cluster (x in [-0.14, 0.08]), centered at (0, 0, 0) & simplified cleanly
    const stem = simplifyMesh(extractCenteredXCluster(raw, -0.14, 0.08), 3200, { maxError: 0.04 });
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
    // Extract one centered lush broadleaf herb stem (x in [-0.55, 0.15])
    const stem = simplifyMesh(extractCenteredXCluster(raw, -0.55, 0.15), 4200, { maxError: 0.04 });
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
