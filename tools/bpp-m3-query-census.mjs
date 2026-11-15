// Diagnostic only: actual pinned WASM cooker, no production query switch.
import { readFile } from "node:fs/promises";
import Module from "../engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs";
import {
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  cookWebGeometryWasmV1,
} from "../engine/.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { decodeGroupHeaderV4, decodeMeshletHeaderV4 } from "../engine/.test-dist/assets/GeometryAbiV4.js";
const wasm = await readFile("engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm");
const module = await Module({
  instantiateWasm(info, receive) {
    WebAssembly.instantiate(wasm, info).then((r) => receive(r.instance));
    return {};
  },
});
const verts = [],
  idx = [],
  size = 48;
for (let side = 0; side < 2; side++)
  for (let y = 0; y <= size; y++)
    for (let x = 0; x <= size; x++)
      verts.push(
        (x / size - 0.5) * 2,
        (y / size - 0.5) * 2,
        side * 0.02,
        0,
        0,
        side ? -1 : 1,
        1,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        1,
        1,
        1,
      );
for (let side = 0; side < 2; side++)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      if (x >= 20 && x < 28 && y >= 16 && y < 32) continue;
      const a = side * (size + 1) ** 2 + y * (size + 1) + x,
        b = a + 1,
        c = a + size + 1,
        d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
const cookStart = performance.now();
const result = cookWebGeometryWasmV1(
  module,
  encodeWebCanonicalGeometryV1([
    {
      materialId: 0,
      meshletFlags: 25,
      attributeMask: 3,
      generateNormals: false,
      vertices: new Float32Array(verts),
      indices: new Uint32Array(idx),
    },
  ]),
  encodeWebGeometryCookRecipeV1(),
  64 * 1024 ** 2,
);
const cookMilliseconds = performance.now() - cookStart;
try {
  const sections = result.descriptorSections(),
    directory = new DataView(sections.groupDirectory.buffer);
  const groups = [],
    refined = new Set(),
    pages = new Map();
  for (let g = 0; g < sections.groupDirectory.length / 16; g++) {
    const pageId = directory.getUint32(g * 16, true);
    if (!pages.has(pageId)) pages.set(pageId, result.copyPage(pageId));
    const view = new DataView(pages.get(pageId), directory.getUint32(g * 16 + 4, true));
    const header = decodeGroupHeaderV4(view),
      triangles = [];
    for (let m = 0; m < header.meshletCount; m++) {
      const meshlet = decodeMeshletHeaderV4(view, header.meshletHeaderOffset + m * 44);
      if (meshlet.refineGroupId !== 0xffffffff) refined.add(meshlet.refineGroupId);
      const positions = [];
      for (let vertex = 0; vertex < meshlet.vertexCount; vertex++)
        positions.push(
          [0, 1, 2].map((axis) =>
            view.getFloat32(meshlet.vertexByteOffset + (axis * meshlet.vertexCount + vertex) * 4, true),
          ),
        );
      for (let t = 0; t < meshlet.triangleCount; t++)
        triangles.push(
          [0, 1, 2].map((c) => positions[view.getUint8(meshlet.triangleByteOffset + t * 3 + c)]),
        );
    }
    groups.push({ lod: header.lodLevel, triangles });
  }
  const root = groups.flatMap((g, i) => (refined.has(i) ? [] : g.triangles));
  const exact = groups.flatMap((g) => (g.lod === 0 ? g.triangles : []));
  const original = [];
  for (let t = 0; t < idx.length; t += 3)
    original.push([0, 1, 2].map((c) => verts.slice(idx[t + c] * 18, idx[t + c] * 18 + 3)));
  // Independent axial-ray oracle: barycentric projection onto the known XY
  // fixture planes, with closest depth along each of the two ray directions.
  // This is test geometry truth, not a replacement production query algorithm.
  const hit = (triangles, x, y, reverse) => {
    let distance = Infinity;
    for (const [a, b, c] of triangles) {
      const ax = b[0] - a[0],
        ay = b[1] - a[1],
        bx = c[0] - a[0],
        by = c[1] - a[1];
      const determinant = ax * by - ay * bx;
      if (Math.abs(determinant) < 1e-15) continue;
      const dx = x - a[0],
        dy = y - a[1];
      const u = (dx * by - dy * bx) / determinant,
        v = (ax * dy - ay * dx) / determinant;
      if (u < -1e-10 || v < -1e-10 || u + v > 1 + 1e-10) continue;
      const z = a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]);
      const t = reverse ? z + 1 : 1 - z;
      if (t >= 0) distance = Math.min(distance, t);
    }
    return distance;
  };
  const candidates = [
    { name: "protected-cluster-root", triangles: root },
    { name: "hybrid-thin-wall-aperture-exact-leaves", triangles: exact },
  ];
  const results = [];
  for (const candidate of candidates) {
    let rays = 0,
      falseHit = 0,
      falseMiss = 0,
      distanceOver1mm = 0,
      maximumDistanceError = 0;
    for (const reverse of [false, true])
      for (let y = 0; y < 65; y++)
        for (let x = 0; x < 65; x++) {
          // Deliberately off source vertices and aperture contour, full source extent.
          const px = -1.03 + ((x + 0.37) * 2.06) / 65,
            py = -1.03 + ((y + 0.61) * 2.06) / 65;
          const truth = hit(original, px, py, reverse),
            actual = hit(candidate.triangles, px, py, reverse);
          if (Number.isFinite(truth) && !Number.isFinite(actual)) falseMiss++;
          if (!Number.isFinite(truth) && Number.isFinite(actual)) falseHit++;
          if (Number.isFinite(truth) && Number.isFinite(actual)) {
            const error = Math.abs(truth - actual);
            maximumDistanceError = Math.max(maximumDistanceError, error);
            if (error > 0.001) distanceOver1mm++;
          }
          rays++;
        }
    results.push({
      name: candidate.name,
      triangles: candidate.triangles.length,
      rays,
      falseHit,
      falseMiss,
      distanceOver1mm,
      maximumDistanceError,
    });
  }
  if (exact.length !== idx.length / 3) throw new Error("Exact leaf source coverage changed");
  const hybrid = results[1];
  if (hybrid.falseHit || hybrid.falseMiss || hybrid.distanceOver1mm)
    throw new Error("Exact hybrid fails source truth");
  console.log(
    JSON.stringify(
      {
        fixture: "2cm-double-surface-aperture",
        sourceTriangles: idx.length / 3,
        sourceBytes: verts.length * 4 + idx.length * 4,
        cookMilliseconds,
        decodedPages: pages.size,
        decodedPageBytes: [...pages.values()].reduce((n, p) => n + p.byteLength, 0),
        metadataBytes: Object.values(sections).reduce((n, v) => n + (v?.byteLength ?? 0), 0),
        groupCount: groups.length,
        results,
        limits:
          "Axial source truth only; no GPU travel, MASK, dynamic door or independent proxy publication qualification",
      },
      null,
      2,
    ),
  );
} finally {
  result.release();
}
