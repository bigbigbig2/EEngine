// GI P2-2: contract of the GPU mesh SDF world planning (GiSdfLayout.ts), on a real Web cooker section.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const layout = await import("../../.test-dist/render/gi/GiSdfLayout.js");
const { giClipmapOrigins, giRingIndex } =
  await import("../../.test-dist/render/gi/GiClipmapWindowPlan.js");
const { GI_WORLD_DEFAULTS } = await import("../../.test-dist/render/gi/GiWorldSettings.js");
const sdfFormat = await import("../../.test-dist/assets/MeshSdfFormatV1.js");
const abi = await import("../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js");
const { cookWasmGeometryProductRevisionV1 } =
  await import("../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js");
const { writeGpuInstanceRecord, GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_FLAGS } =
  await import("../../.test-dist/gpu/GpuInstanceAbi.js");
const Module = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs"))
  .default;

const F = abi.WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
function cube(offset = [0, 0, 0], half = 1) {
  const positions = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1]
  ];
  const vertices = new Float32Array(positions.length * F);
  positions.forEach((p, i) => {
    vertices.set(
      p.map((v, axis) => v * half + offset[axis]),
      i * F
    );
    vertices[i * F + 6] = 1;
    vertices[i * F + 9] = 1;
    vertices.set([1, 1, 1, 1], i * F + 14);
  });
  return {
    materialId: 0,
    meshletFlags: abi.WEB_GEOMETRY_MESHLET_OPAQUE | abi.WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
    attributeMask: abi.WEB_GEOMETRY_ATTRIBUTE_POSITION,
    generateNormals: true,
    vertices,
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4,
      7
    ])
  };
}

let cached;
/** Two assets: a 2 m cube and a 0.5 m cube, scale 1. */
async function section() {
  if (cached) return cached;
  const wasm = await readFile(
    new URL("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
  );
  const module = await Module({
    instantiateWasm(info, receive) {
      WebAssembly.instantiate(wasm, info).then((result) => receive(result.instance));
      return {};
    }
  });
  const revision = await cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1([cube(), cube([0, 0, 0], 0.25)]),
    abi.encodeWebGeometryCookRecipeV1(),
    {
      producerId: "layout",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  try {
    const sdf = await revision.buildMeshSdf({ maxInstanceScales: [1, 1] });
    cached = { section: sdf.section, pages: sdf.pages.map((page) => new Uint8Array(page)) };
    return cached;
  } finally {
    revision.release();
  }
}

const settings = {
  baseVoxelSize: GI_WORLD_DEFAULTS.baseVoxelSize,
  levels: GI_WORLD_DEFAULTS.levels,
  logicalBricksPerAxis: GI_WORLD_DEFAULTS.logicalBricksPerAxis
};
const translate = (x, y, z, s = 1) => new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);
function geometryAt(camera) {
  return { origins: giClipmapOrigins(camera, settings), settings, camera };
}

test("levels sample mip min(level, 2) and window boxes follow the clipmap origins", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(layout.giSdfLevelMip), [0, 1, 2, 2, 2]);
  const geometry = geometryAt([0, 0, 0]);
  const level0 = layout.giLevelWindowBox(geometry, 0);
  assert.deepEqual(
    level0.slice(0, 3),
    geometry.origins[0].map((value) => value * 1.6)
  );
  assert.ok(Math.abs(level0[3] - level0[0] - 12 * 1.6) < 1e-9);
  const level4 = layout.giLevelWindowBox(geometry, 4);
  assert.ok(Math.abs(level4[3] - level4[0] - 12 * 1.6 * 16) < 1e-9);
});

test("demands follow the windows: a far instance only needs the coarse mip, priorities are coarse-first then nearest", async () => {
  const { section: value } = await section();
  const assets = [
    { key: "p/0", section: value, asset: 0 },
    { key: "p/1", section: value, asset: 1 }
  ];
  const near = { asset: 0, transform: translate(0, 0, 0), sceneSlot: 0 };
  // 60 m away: outside levels 0-2 (19.2 / 38.4 / 76.8 m windows centred near the camera) at mip 0/1.
  const far = { asset: 1, transform: translate(60, 0, 0), sceneSlot: 1 };
  const demands = layout.giSdfDemands(assets, [near, far], geometryAt([0, 0, 0]));
  const keys = demands.map((demand) => demand.key);
  assert.ok(keys.includes("p/0#0") && keys.includes("p/0#1") && keys.includes("p/0#2"));
  assert.ok(keys.includes("p/1#2") && !keys.includes("p/1#0") && !keys.includes("p/1#1"));
  assert.deepEqual(
    demands.map((demand) => demand.mip),
    [...demands.map((demand) => demand.mip)].sort((a, b) => b - a)
  );
  const mip2 = demands.filter((demand) => demand.mip === 2);
  assert.ok(mip2[0].distance <= mip2[1].distance);
  assert.equal(demands.find((demand) => demand.key === "p/0#0").bricks, value.assets[0].brickCount[0]);
  // A camera far away still keeps the near-origin instance at the coarse level: windows decide, not visibility.
  const behind = layout.giSdfDemands(assets, [near], geometryAt([0, 0, -100]));
  assert.deepEqual(
    behind.map((demand) => demand.key),
    ["p/0#2"]
  );
});

test("residency admits by priority within capacity, evicts the rest and keeps slots stable", async () => {
  const { section: value } = await section();
  const assets = [
    { key: "a/0", section: value, asset: 0 },
    { key: "a/1", section: value, asset: 1 }
  ];
  const instances = [
    { asset: 0, transform: translate(0, 0, 0), sceneSlot: 0 },
    { asset: 1, transform: translate(3, 0, 0), sceneSlot: 1 }
  ];
  const demands = layout.giSdfDemands(assets, instances, geometryAt([0, 0, 0]));
  const total = demands.reduce((sum, demand) => sum + demand.bricks, 0);
  const all = layout.planGiSdfResidency({ capacity: total, resident: new Map() }, demands);
  assert.equal(all.missing.length, 0);
  assert.equal(all.usedSlots, total);
  const used = new Set();
  for (const { slots } of all.admit) for (const slot of slots) used.add(slot);
  assert.equal(used.size, total, "slots are unique");
  assert.deepEqual(
    [...used].sort((a, b) => a - b),
    Array.from({ length: total }, (_, i) => i),
    "lowest slots first"
  );
  // Same demands against the resulting state: nothing moves.
  const again = layout.planGiSdfResidency({ capacity: total, resident: all.resident }, demands);
  assert.equal(again.admit.length, 0);
  assert.equal(again.evict.length, 0);
  assert.deepEqual(again.resident.get(demands[0].key), all.resident.get(demands[0].key));
  // Capacity for the coarse mips only: fine mips are missing, never a partial mip.
  const coarse = demands.filter((demand) => demand.mip === 2).reduce((sum, demand) => sum + demand.bricks, 0);
  const tight = layout.planGiSdfResidency({ capacity: coarse, resident: all.resident }, demands);
  assert.ok(tight.missing.every((demand) => demand.mip < 2));
  assert.ok([...tight.resident.keys()].every((key) => key.endsWith("#2")));
  assert.ok(tight.evict.length > 0 && tight.evict.every((key) => !key.endsWith("#2")));
  assert.equal(tight.admit.length, 0, "kept coarse mips keep their slots");
});

test("tables: asset records, dense lookup and EMPTY cells match the section brick table", async () => {
  const { section: value } = await section();
  const assets = [
    { key: "t/0", section: value, asset: 0 },
    { key: "t/1", section: value, asset: 1 }
  ];
  const record = value.assets[0];
  const slots = Uint32Array.from({ length: record.brickCount[1] }, (_, i) => 1000 + i);
  const tables = layout.encodeGiSdfTables(assets, [{ asset: 0, mip: 1, slots }], 1 << 20);
  const view = new DataView(tables.assets.buffer);
  assert.equal(view.getFloat32(0, true), Math.fround(record.origin[0]));
  assert.equal(view.getFloat32(12, true), record.brixelSize);
  const flags = view.getUint32(52, true);
  assert.equal(flags & 7, layout.GI_SDF_ASSET_MIP_RESIDENT(1));
  assert.equal(view.getUint32(16 + 8, true), layout.GI_SDF_NO_LOOKUP, "mip 0 not published");
  const offset = view.getUint32(16 + 12 + 8, true);
  const dims = record.gridBricks[1];
  assert.equal(view.getUint32(16 + 12, true), dims[0] | (dims[1] << 16));
  assert.equal(view.getUint32(16 + 12 + 4, true), dims[2]);
  assert.equal(tables.lookupEntries, dims[0] * dims[1] * dims[2]);
  let filled = 0;
  for (let local = 0; local < slots.length; local++) {
    const brick = record.firstBrick[1] + local;
    const [x, y, z] = value.brickCoords.subarray(brick * 3, brick * 3 + 3);
    assert.equal(tables.lookup[offset + (z * dims[1] + y) * dims[0] + x], slots[local]);
    filled++;
  }
  assert.equal([...tables.lookup].filter((entry) => entry !== layout.GI_SDF_LOOKUP_EMPTY).length, filled);
  assert.ok(filled < tables.lookupEntries, "a hollow cube's interior cells stay EMPTY");
  // Asset 1 has no published mip: no lookup, no usable flag.
  const second = new DataView(tables.assets.buffer, layout.GI_SDF_ASSET_RECORD_BYTES);
  assert.equal(second.getUint32(52, true) & 7, 0);
  // Lookup budget refuses whole mips, never part of one.
  const refused = layout.encodeGiSdfTables(assets, [{ asset: 0, mip: 1, slots }], 4);
  assert.equal(refused.lookupOverflow.length, 1);
  assert.equal(new DataView(refused.assets.buffer).getUint32(52, true) & 7, 0);
  assert.throws(
    () => layout.encodeGiSdfTables(assets, [{ asset: 0, mip: 1, slots: slots.subarray(1) }], 1 << 20),
    /slots/
  );
});

test("instance records invert the placement and carry a conservative distance scale", () => {
  const angle = 0.7;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  // Rotation about z, non-uniform scale (2, 3, 0.5), translation.
  const m = new Float32Array([2 * c, 2 * s, 0, 0, -3 * s, 3 * c, 0, 0, 0, 0, 0.5, 0, 4, -2, 7, 1]);
  const bytes = layout.encodeGiSdfInstances([{ asset: 5, transform: m, sceneSlot: 9 }]);
  const view = new DataView(bytes.buffer);
  const p = [0.3, -1.2, 2.5];
  const world = [0, 1, 2].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
  const back = [0, 1, 2].map((r) => {
    const row = [0, 1, 2, 3].map((k) => view.getFloat32(r * 16 + k * 4, true));
    return row[0] * world[0] + row[1] * world[1] + row[2] * world[2] + row[3];
  });
  back.forEach((value, axis) => assert.ok(Math.abs(value - p[axis]) < 1e-4, `axis ${axis}`));
  assert.equal(view.getUint32(48, true), 5);
  assert.ok(Math.abs(view.getFloat32(52, true) - 0.5) < 1e-5);
  assert.equal(view.getUint32(56, true), 9);
  // A sheared map: the smallest singular value, not the smallest column.
  const shear = new Float32Array([1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const sigma = layout.giMinLinearScale(shear);
  assert.ok(Math.abs(sigma - Math.sqrt((3 - Math.sqrt(5)) / 2)) < 1e-5, `${sigma}`);
  for (let trial = 0; trial < 64; trial++) {
    const v = [Math.sin(trial * 1.3), Math.cos(trial * 0.7), Math.sin(trial * 2.1)];
    const length = Math.hypot(...v);
    const mapped = [v[0] + v[1], v[1], v[2]];
    assert.ok(Math.hypot(...mapped) >= sigma * length - 1e-9);
  }
  assert.throws(() => layout.giInvertAffine(new Float32Array(16)), /singular/);
});

test("instance grid lists exactly the instances whose level-mip box reaches each clipmap brick", async () => {
  const { section: value } = await section();
  const assets = [{ key: "g/0", section: value, asset: 0 }];
  const instances = [
    { asset: 0, transform: translate(0.4, 0.1, 0.2), sceneSlot: 0 },
    { asset: 0, transform: translate(9.5, 0.1, 0.2, 2), sceneSlot: 1 }
  ];
  const geometry = geometryAt([0, 1, 0]);
  const grid = layout.buildGiSdfInstanceGrid(assets, instances, geometry, 1 << 20);
  const dimension = settings.logicalBricksPerAxis;
  assert.equal(grid.offsets.length, settings.levels * dimension ** 3 + 1);
  let checked = 0;
  for (let level = 0; level < settings.levels; level++) {
    const edge = 8 * settings.baseVoxelSize * 2 ** level;
    const origin = geometry.origins[level];
    const mip = layout.giSdfLevelMip(level);
    for (let z = origin[2]; z < origin[2] + dimension; z++)
      for (let y = origin[1]; y < origin[1] + dimension; y++)
        for (let x = origin[0]; x < origin[0] + dimension; x++) {
          const row = giRingIndex(level, [x, y, z], dimension);
          const listed = [...grid.instances.subarray(grid.offsets[row], grid.offsets[row + 1])];
          const brick = [x * edge, y * edge, z * edge, (x + 1) * edge, (y + 1) * edge, (z + 1) * edge];
          const expected = instances
            .map((instance, index) => ({
              index,
              box: layout.giTransformAabb(layout.giSdfMipLocalBox(value.assets[0], mip), instance.transform)
            }))
            .filter(({ box }) => {
              // Brick membership: the box grown by one brick edge, floor of its bounds,
              // [low, high] inclusive brick indices.
              return [0, 1, 2].every(
                (axis) =>
                  Math.floor((box[axis] - edge) / edge) <= [x, y, z][axis] &&
                  [x, y, z][axis] <= Math.floor((box[3 + axis] + edge) / edge)
              );
            })
            .map(({ index }) => index);
          assert.deepEqual(listed, expected, `level ${level} brick ${x},${y},${z}`);
          void brick;
          checked += listed.length;
        }
  }
  assert.equal(checked, grid.entries);
  assert.ok(grid.entries > 0);
  assert.throws(() => layout.buildGiSdfInstanceGrid(assets, instances, geometry, 1), /exceeds/);
});

test("upload runs interleave x-consecutive slots of one brick row into one texel block", () => {
  const atlas = { bricks: [4, 2, 2] };
  const brick = (seed) => Uint8Array.from({ length: 512 }, (_, i) => (i * 7 + seed) & 255);
  const items = [5, 2, 3, 4, 9].map((slot) => ({ slot, bytes: brick(slot) }));
  const runs = layout.packGiSdfUploadRuns(atlas, items);
  // Slots 2,3 (row 0) | 4,5 (row 1, x restarts at slot 4) | 9.
  assert.deepEqual(
    runs.map((run) => [run.slot, run.bricks]),
    [
      [2, 2],
      [4, 2],
      [9, 1]
    ]
  );
  const run = runs[0];
  for (const [local, slot] of [
    [0, 2],
    [1, 3]
  ])
    for (let z = 0; z < 8; z++)
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++)
          assert.equal(run.texels[(z * 8 + y) * 16 + local * 8 + x], brick(slot)[(z * 8 + y) * 8 + x]);
  assert.deepEqual(layout.giSdfSlotTexel(atlas, 9), [8, 0, 8]);
  assert.equal(layout.giSdfAtlasCapacity(layout.GI_SDF_DEFAULT_ATLAS), 65536);
});

test("scene instances map Product table slots and asset references to plan assets", () => {
  const records = new Uint8Array(4 * GPU_INSTANCE_RECORD_STRIDE);
  const write = (slot, productTableSlot, geometryRecordIndex, flags, x) =>
    writeGpuInstanceRecord(records, slot * GPU_INSTANCE_RECORD_STRIDE, {
      geometryRecordIndex,
      geometryGeneration: 1,
      productTableSlot,
      materialHandle: 1,
      flags,
      debugId: slot,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-1, -1, -1],
      boundsMax: [1, 1, 1],
      currentObjectToWorld: translate(x, 0, 0),
      previousObjectToWorld: translate(x, 0, 0)
    });
  write(0, 3, 10, GPU_INSTANCE_FLAGS.Active, 1);
  write(1, 3, 11, GPU_INSTANCE_FLAGS.Active, 2);
  write(2, 3, 11, GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending, 3);
  write(3, 4, 0, GPU_INSTANCE_FLAGS.Active, 4);
  const { instances, unmapped } = layout.giSdfSceneInstances(new DataView(records.buffer), 4, [
    { productTableSlot: 3, assetReferenceBegin: 10, assetCount: 2, assetIndices: [7, -1] }
  ]);
  assert.deepEqual(
    instances.map((instance) => [instance.sceneSlot, instance.asset, instance.transform[12]]),
    [[0, 7, 1]]
  );
  assert.equal(unmapped, 2, "an asset without SDF and an unknown Product");
});
