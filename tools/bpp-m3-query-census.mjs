// Diagnostic only: actual pinned WASM cooker, no production query switch.
import { bppGiApertureFixture } from "../engine/tests/helpers/bpp-gi-aperture-fixture.mjs";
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
const domain = bppGiApertureFixture();
const verts = domain.vertices,
  idx = domain.indices;
const cookStart = performance.now();
const result = cookWebGeometryWasmV1(
  module,
  encodeWebCanonicalGeometryV1([domain]),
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
  // Independent test-only plane intersection and dominant XY projection.
  // All fixture triangles are XY-parallel; precompute once rather than
  // allocating vectors per ray. This is never a production query algorithm.
  const prepare = (triangles) =>
    triangles.map(([a, b, c]) => {
      const ex = b[0] - a[0],
        ey = b[1] - a[1],
        fx = c[0] - a[0],
        fy = c[1] - a[1];
      return { x: a[0], y: a[1], z: a[2], ex, ey, fx, fy, det: ex * fy - ey * fx };
    });
  const hit = (triangles, x, y, reverse, slope) => {
    let distance = Infinity;
    for (const a of triangles) {
      if (Math.abs(a.det) < 1e-15) continue;
      const t = reverse ? a.z + 1 : 1 - a.z;
      if (t < 0 || t >= distance) continue;
      const dx = x + t * slope - a.x,
        dy = y + t * slope * 0.37 - a.y;
      const u = (dx * a.fy - dy * a.fx) / a.det,
        v = (a.ex * dy - a.ey * dx) / a.det;
      if (u >= -1e-10 && v >= -1e-10 && u + v <= 1 + 1e-10) distance = t;
    }
    return distance;
  };
  const candidates = [
    { name: "protected-cluster-root", triangles: root },
    { name: "hybrid-thin-wall-aperture-exact-leaves", triangles: exact },
  ];
  const results = [];
  const door = [
    [
      [-1 / 6, -1 / 3, 0.01],
      [1 / 6, -1 / 3, 0.01],
      [-1 / 6, 1 / 3, 0.01],
    ],
    [
      [1 / 6, -1 / 3, 0.01],
      [1 / 6, 1 / 3, 0.01],
      [-1 / 6, 1 / 3, 0.01],
    ],
  ];
  for (const closed of [false, true])
    for (const candidate of candidates) {
      let rays = 0,
        falseHit = 0,
        falseMiss = 0,
        distanceOver1mm = 0,
        maximumDistanceError = 0;
      const truthGeometry = prepare(closed ? [...original, ...door] : original);
      const queryGeometry = prepare(closed ? [...candidate.triangles, ...door] : candidate.triangles);
      for (const slope of [0, 0.75, -0.75, 8])
        for (const reverse of [false, true])
          for (let y = 0; y < 33; y++)
            for (let x = 0; x < 33; x++) {
              // Deliberately off source vertices and aperture contour, full source extent.
              const centerT = reverse ? 1.01 : 0.99;
              const px = -1.03 + ((x + 0.37) * 2.06) / 33 - slope * centerT,
                py = -1.03 + ((y + 0.61) * 2.06) / 33 - slope * 0.37 * centerT;
              const truth = hit(truthGeometry, px, py, reverse, slope),
                actual = hit(queryGeometry, px, py, reverse, slope);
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
        door: closed ? "closed-exact-instance" : "open",
        triangles: candidate.triangles.length,
        rays,
        falseHit,
        falseMiss,
        distanceOver1mm,
        maximumDistanceError,
      });
    }
  if (exact.length !== idx.length / 3) throw new Error("Exact leaf source coverage changed");
  for (const hybrid of results.filter((result) => result.name.startsWith("hybrid"))) {
    if (hybrid.falseHit || hybrid.falseMiss || hybrid.distanceOver1mm)
      throw new Error("Exact hybrid fails source truth");
  }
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
          "Plane-projected axial/oblique/grazing source truth with open/closed exact door; no GPU travel, MASK, runtime transform or proxy publication qualification",
      },
      null,
      2,
    ),
  );
} finally {
  result.release();
}
