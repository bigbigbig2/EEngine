import assert from "node:assert/strict";
import test from "node:test";
import {
  buildVegetationLayout,
  encodeLayoutTables,
  choosePatchOrigin,
  lodFor,
  cellSizeFor,
  mulF32,
  PATCH_LIMITS,
  PATCH_INSTANCE_BYTES,
  PLANT_INSTANCE_BYTES
} from "../../tools/vegetation/cells.mjs";
import { PLANT_ROW_BYTES, SCATTER_ROW_BYTES, isScatterCandidate, SCATTER_RULE } from "../../tools/vegetation/assembly-manifest.mjs";
import {
  decodePlantRecord,
  decodeCellRecord,
  PLANT_RECORD_BYTES,
  CELL_RECORD_BYTES,
  PLANT_FLAGS
} from "../../.test-dist/assets/geometry-product/VegetationSections.js";

const f = Math.fround;
let state = 12345;
const rand = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32);

function trs(t, yaw, s) {
  const c = Math.cos(yaw) * s, n = Math.sin(yaw) * s;
  return [c, 0, -n, 0, 0, s, 0, 0, n, 0, c, 0, t[0], t[1], t[2], 1].map(f);
}

/** Two cells' worth of scatter (two prototypes, one heavy), adversarial coordinates, two tree plants. */
function synthetic() {
  const box = (min, max) => ({ min, max });
  const scene = {
    meshes: [
      { triangles: 20000, bounds: box([-1, 0, -1], [1, 8, 1]), primitiveBounds: [box([-1, 0, -1], [1, 8, 1])], materials: [0], class: "solid" },
      { triangles: 9000, bounds: box([-2, 4, -2], [2, 10, 2]), primitiveBounds: [box([-2, 4, -2], [2, 10, 2])], materials: [1], class: "foliageOnly" },
      { triangles: 500, bounds: box([-0.2, 0, -0.2], [0.2, 0.1, 0.2]), primitiveBounds: [box([-0.2, 0, -0.2], [0.2, 0.1, 0.2])], materials: [2], class: "foliageOnly" },
      { triangles: 3000, bounds: box([-0.3, 0, -0.3], [0.3, 0.6, 0.3]), primitiveBounds: [box([-0.3, 0, -0.3], [0.3, 0.6, 0.3]), box([-0.3, 0, -0.3], [0.3, 0.6, 0.3])], materials: [3, 4], class: "solid" }
    ]
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const manifest = {
    assemblies: [{ name: "tree", class: "tree", parts: [{ mesh: 0, primitive: 0, transform: identity }, { mesh: 1, primitive: 0, transform: identity }] }],
    plants: { uri: "plants.bin", count: 2 },
    scatter: [
      { name: "moss", mesh: 2, primitives: [0], placements: { uri: "s0.bin", count: 0 } },
      { name: "rock", mesh: 3, primitives: [0, 1], placements: { uri: "s1.bin", count: 0 } }
    ]
  };
  const plants = new Uint8Array(2 * PLANT_ROW_BYTES);
  const pv = new DataView(plants.buffer);
  [[5, 0, 5], [-20, 1, 40]].forEach((t, i) => {
    pv.setUint32(i * PLANT_ROW_BYTES, 0, true);
    pv.setUint32(i * PLANT_ROW_BYTES + 4, 1000 + i, true);
    pv.setUint32(i * PLANT_ROW_BYTES + 8, 0x00ffffff, true);
    pv.setUint32(i * PLANT_ROW_BYTES + 20, i, true);
    trs(t, i, 1 + 0.5 * i).forEach((v, k) => pv.setFloat32(i * PLANT_ROW_BYTES + 32 + k * 4, v, true));
  });
  const rows = [[], []];
  // Adversarial translations: near zero on both sides, negative sub-cell values, large values.
  for (const x of [-1e-7, -0.001, -15.999999, -16.000002, -31.999998, 1e-7, 0.001, 31.999998, 123.456789, -40.000004]) {
    for (const z of [-1e-6, 0.37, 33.3]) rows[0].push(trs([x, -0.0001 * rand(), z], rand() * 6, 0.8 + 0.4 * rand()));
  }
  for (let i = 0; i < 3000; ++i) rows[0].push(trs([-30 + 70 * rand(), 2 * rand() - 1, -10 + 60 * rand()], rand() * 6, 0.5 + rand()));
  for (let i = 0; i < 400; ++i) rows[1].push(trs([-30 + 70 * rand(), 0, -10 + 60 * rand()], rand() * 6, 0.5 + rand()));
  // A placement whose linear part contains −0.
  const negZero = trs([3, 0, 3], 0, 1);
  negZero[1] = -0;
  rows[0].push(negZero);
  const scatter = new Map();
  rows.forEach((list, s) => {
    manifest.scatter[s].placements.count = list.length;
    const bytes = new Uint8Array(list.length * SCATTER_ROW_BYTES);
    const v = new DataView(bytes.buffer);
    list.forEach((m, i) => {
      v.setUint32(i * SCATTER_ROW_BYTES, i, true);
      v.setUint32(i * SCATTER_ROW_BYTES + 8, 77 + i, true);
      m.forEach((x, k) => v.setFloat32(i * SCATTER_ROW_BYTES + 16 + k * 4, x, true));
    });
    scatter.set(manifest.scatter[s].placements.uri, bytes);
  });
  return { manifest, plants, scatter, scene, rows };
}

test("patches: every scatter placement in exactly one patch of one cell, reproduced exactly by plant × part", () => {
  const input = synthetic();
  const layout = buildVegetationLayout(input);
  const total = input.rows[0].length + input.rows[1].length;
  assert.equal(layout.stats.exactPlacements, total);
  assert.ok(layout.stats.signedZeroDifferences >= 1, "−0 in a linear part becomes +0 (value-exact, reported)");
  const seen = new Set();
  for (const patch of layout.patches) {
    assert.ok(patch.placements.length <= PATCH_LIMITS.maxInstances);
    assert.ok(patch.placements.length === 1 || patch.triangles <= PATCH_LIMITS.maxTriangles);
    const cells = new Set(patch.placements.map((p) => `${Math.floor((p.position[0] - layout.gridMin[0]) / layout.cellSize)},${Math.floor((p.position[2] - layout.gridMin[1]) / layout.cellSize)}`));
    assert.equal(cells.size, 1, "a patch never crosses a cell");
    for (const axis of [0, 1, 2]) assert.ok(patch.origin[axis] % 32 === 0, "origin is a multiple of 32 m or 0");
    const plant = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...patch.origin, 1];
    for (const p of patch.placements) {
      const key = `${p.scatterIndex}/${p.sourceRow}`;
      assert.ok(!seen.has(key));
      seen.add(key);
      const world = mulF32(plant, p.local);
      const source = input.rows[p.scatterIndex][p.sourceRow];
      for (let k = 0; k < 16; ++k) assert.ok(world[k] === source[k], `element ${k}: ${world[k]} vs ${source[k]}`); // ±0 compare equal
    }
  }
  assert.equal(seen.size, total);
  // Patch instance table round trip.
  const tables = encodeLayoutTables(layout);
  const pv = new DataView(tables.patchBytes.buffer);
  assert.equal(tables.patchBytes.length, total * PATCH_INSTANCE_BYTES);
  for (const patch of layout.patches)
    patch.placements.forEach((p, i) => {
      const at = (patch.firstInstance + i) * PATCH_INSTANCE_BYTES;
      assert.equal(pv.getUint32(at, true), p.scatterIndex);
      assert.equal(pv.getUint32(at + 4, true), p.sourceRow);
      assert.equal(pv.getFloat32(at + 8 + 9 * 4, true), p.local[12]);
    });
});

test("origin choice falls back to 0 on an axis where t − o would round", () => {
  // −1e-7 − (−32) is not representable; the axis must use origin 0.
  assert.deepEqual(choosePatchOrigin([[-1e-7, 5, 40.5], [-3, 6, 41]].map((p) => p.map(f))), [0, 0, 32]);
  assert.deepEqual(choosePatchOrigin([[-20.5, 64.25, 100], [-1.5, 70, 127]].map((p) => p.map(f))), [-32, 64, 96]);
});

test("plant and cell records: contiguous rows and plants, sort order, flags, draw distances, codec round trip", () => {
  const input = synthetic();
  const layout = buildVegetationLayout(input);
  const tables = encodeLayoutTables(layout);
  const plantView = new DataView(tables.plantBytes.buffer), cellView = new DataView(tables.cellBytes.buffer);
  const plants = layout.plantRecords.map((_, i) => decodePlantRecord(plantView, i * PLANT_RECORD_BYTES));
  const cells = layout.cellRecords.map((_, i) => decodeCellRecord(cellView, i * CELL_RECORD_BYTES));
  assert.equal(plants.length, 2 + layout.patches.length);
  assert.equal(tables.rows.length, layout.instanceRows.length * PLANT_INSTANCE_BYTES);
  let row = 0, plant = 0;
  for (const [ci, cell] of cells.entries()) {
    assert.equal(cell.firstPlant, plant);
    let unlimited = false, maxCull = 0;
    let previousKey = null;
    for (let i = 0; i < cell.plantCount; ++i, ++plant) {
      const p = plants[plant];
      const a = layout.assemblies[p.assembly];
      assert.equal(p.cell, ci);
      assert.equal(p.firstInstanceRow, row);
      assert.equal(p.domainCount, a.materials.length);
      row += p.domainCount;
      const key = [{ tree: 0, foliageOnly: 1, solid: 2 }[a.class], p.assembly];
      if (previousKey) assert.ok(previousKey[0] < key[0] || (previousKey[0] === key[0] && previousKey[1] <= key[1]), "sorted by (class, assembly)");
      previousKey = key;
      const isPatch = a.kind === "patch";
      assert.equal((p.flags & PLANT_FLAGS.impostorAllowed) !== 0, !isPatch, "patches have no impostor (I20)");
      const cull = p.cullDistance || a.cullDistance;
      assert.equal((p.flags & PLANT_FLAGS.hasCullDistance) !== 0, cull > 0);
      if (cull === 0) unlimited = true;
      maxCull = Math.max(maxCull, cull);
    }
    assert.equal(cell.maxCullDistance, unlimited ? 0 : Math.fround(maxCull));
  }
  assert.equal(plant, plants.length);
  assert.equal(row, layout.instanceRows.length);
  // The tree is 10 m tall: unlimited draw distance, impostor allowed.
  assert.equal(layout.assemblies[0].cullDistance, 0);
  assert.ok(cells.some((c) => c.maxCullDistance === 0));
});

test("lod_for, cell size and the scatter rule", () => {
  assert.deepEqual(lodFor(0.3), { lodScale: 0.25, cullDistance: 138 });
  assert.deepEqual(lodFor(4), { lodScale: 0.25, cullDistance: 450 });
  assert.deepEqual(lodFor(24), { lodScale: 1.2, cullDistance: 0 });
  assert.equal(cellSizeFor([0, 0, 0], [300, 10, 300]), 32);
  assert.equal(cellSizeFor([0, 0, 0], [1500, 10, 1500]), 64);
  assert.ok(isScatterCandidate({ roots: 32, p95RadiusMetres: 1.5, triangles: SCATTER_RULE.maxTriangles }));
  assert.ok(!isScatterCandidate({ roots: 32, p95RadiusMetres: 0.2, triangles: SCATTER_RULE.maxTriangles + 1 }));
  assert.equal(SCATTER_RULE.maxTriangles * PATCH_LIMITS.minInstances, PATCH_LIMITS.maxTriangles);
});
