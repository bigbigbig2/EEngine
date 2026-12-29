import assert from "node:assert/strict";
import test from "node:test";
import {
  GiWorldSdf,
  giWorldSdfCompactRequests,
  giWorldSdfCompactTableResets,
  giWorldSdfPageCoord,
  giWorldSdfRingSlot,
  giWorldSdfScrollRequests,
  giWorldSdfStableOrigin,
} from "../../.test-dist/render/gi/GiWorldSdf.js";
import { giAssetDistanceMip, giBuildWorldSdfAssetDirectory } from "../../.test-dist/render/gi/GiAssetDistance.js";
import { MESH_SDF_ASSET_FLAGS, MESH_SDF_BRICK_BYTES_V1 } from "../../.test-dist/assets/MeshSdfFormatV1.js";
import {
  GI_WORLD_SDF_NO_INDEX,
} from "../../.test-dist/render/gi/GiAssetDistance.js";
import {
  GI_WORLD_SDF_ATLAS_HEIGHT,
  GI_WORLD_SDF_ATLAS_WIDTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_FAR_ATLAS_DEPTH,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_PARTIAL_BIT,
  GI_WORLD_SDF_PAGE_PROXY_BIT,
  GI_WORLD_SDF_PAGE_SLOT_MASK,
  GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY,
  GI_WORLD_SDF_PAGE_STATUS_PROXY_ONLY,
  GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE,
  GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED,
  GI_WORLD_SDF_PAGE_UNKNOWN,
  GI_WORLD_SDF_TABLE_SLOTS,
  giWorldSdfComposeWgsl,
} from "../../.test-dist/shaders/gi/gi_world_sdf.js";
import { GI_WORLD_TRACE_FAR_RADIUS, GI_WORLD_TRACE_WGSL } from "../oracle/reference/gi-world-sdf-legacy-trace.mjs";

function installWebGpuGlobals() {
  globalThis.GPUBufferUsage ??= {
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
  };
}

test("giWorldSdfPageCoord: fine (0.1 m voxel, 0.7 m page span) and coarse (0.5 m voxel, 3.5 m page span)", () => {
  assert.deepEqual(giWorldSdfPageCoord([0, 0, 0], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([0.69, 0, 0], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([0.71, 0, 0], 0), [1, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([-0.01, 0, 0], 0), [-1, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([3.49, 0, 0], 1), [0, 0, 0]);
  assert.deepEqual(giWorldSdfPageCoord([3.51, 0, 0], 1), [1, 0, 0]);
});

test("giWorldSdfRingSlot: wraps toroidally and is always within [0, dim^3)", () => {
  const dim = 23;
  assert.equal(giWorldSdfRingSlot([0, 0, 0], dim), 0);
  assert.equal(giWorldSdfRingSlot([dim, 0, 0], dim), giWorldSdfRingSlot([0, 0, 0], dim));
  const negative = giWorldSdfRingSlot([-1, -1, -1], dim);
  assert.ok(negative >= 0 && negative < dim ** 3);
  assert.equal(negative, giWorldSdfRingSlot([dim - 1, dim - 1, dim - 1], dim));
});

test("giWorldSdfScrollRequests: cold start, 1-page shift, zero movement, full jump, reversal compaction, and Schmitt hysteresis", () => {
  const dim = 5;
  const requests = giWorldSdfScrollRequests(null, [0, 0, 0], dim);
  assert.equal(requests.length, dim ** 3);
  const seen = new Set(requests.map((r) => r.join(",")));
  assert.equal(seen.size, dim ** 3);

  const shift = giWorldSdfScrollRequests([0, 0, 0], [1, 0, 0], dim);
  assert.equal(shift.length, dim * dim);
  assert.ok(shift.every((r) => r[0] === 3));
  assert.equal(giWorldSdfScrollRequests([4, -3, 2], [4, -3, 2], 7).length, 0);
  assert.equal(giWorldSdfScrollRequests([0, 0, 0], [100, 100, 100], 3).length, 27);

  const d23 = 23;
  const origin = [0, 0, 0];
  const neighbor = [1, 0, 0];
  const outbound = giWorldSdfScrollRequests(origin, neighbor, d23).slice(256).map((coord) => ({ coord, level: 0 }));
  const returning = giWorldSdfScrollRequests(neighbor, origin, d23).map((coord) => ({ coord, level: 0 }));
  const current = returning.find(({ coord }) => coord[1] === outbound[0].coord[1] && coord[2] === outbound[0].coord[2]);
  const coarse = { coord: current.coord, level: 1 };
  const pending = [current, ...returning, coarse, ...outbound];
  giWorldSdfCompactRequests(pending, [origin, origin], d23, new Uint8Array(2 * d23 ** 3));
  assert.deepEqual(pending, [current, ...returning.filter((r) => r !== current), coarse]);

  const start = giWorldSdfStableOrigin(null, [0.35, 0.35, 0.35], 0);
  assert.deepEqual(giWorldSdfStableOrigin(start, [1.9, 0.35, 0.35], 0), [0, 0, 0]);
  assert.deepEqual(giWorldSdfStableOrigin(start, [2.15, 0.35, 0.35], 0), [3, 0, 0]);
});

test("C5 counterexample 1: valid cooked MASK (maskCoverage) SDF is admitted while maskExcluded, missing mip0 proxy, and proven-empty MASK are explicitly distinguished", async () => {
  installWebGpuGlobals();
  const writes = new Map();
  const mockDevice = {
    limits: { maxStorageBufferBindingSize: 64 * 1024 * 1024 },
    queue: {
      writeBuffer: (buf, offset, data) => {
        const u8 = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
        writes.set(buf.label, { offset, words: new Uint32Array(u8.slice().buffer) });
      },
    },
    createBuffer: (desc) => ({ label: desc.label, size: desc.size, destroy() {} }),
  };

  // 4 assets in one section:
  // [0]: valid cardified MASK asset (`maskCoverage`, 2 bricks at mip0, 1 brick at mip2) -> exact representation (status 0)
  // [1]: unresolved MASK asset (`maskExcluded`, 0 bricks) -> missing representation (status 1)
  // [2]: resolved empty MASK asset (`maskCoverage`, 0 bricks) -> proven empty (status 0)
  // [3]: architectural asset whose mip0 exceeds budget (100 bricks at mip0, 1 brick at mip2) -> coarse proxy (status 2)
  const section = {
    assets: [
      {
        flags: MESH_SDF_ASSET_FLAGS.maskCoverage,
        brixelSize: 0.1,
        origin: [-1, -1, -1],
        gridBricks: [[2, 1, 1], [1, 1, 1], [1, 1, 1]],
        firstBrick: [0, 0, 2],
        brickCount: [2, 0, 1],
      },
      {
        flags: MESH_SDF_ASSET_FLAGS.maskExcluded,
        brixelSize: 0.1,
        origin: [-1, -1, -1],
        gridBricks: [[1, 1, 1], [1, 1, 1], [1, 1, 1]],
        firstBrick: [0, 0, 0],
        brickCount: [0, 0, 0],
      },
      {
        flags: MESH_SDF_ASSET_FLAGS.maskCoverage,
        brixelSize: 0.1,
        origin: [-1, -1, -1],
        gridBricks: [[1, 1, 1], [1, 1, 1], [1, 1, 1]],
        firstBrick: [0, 0, 0],
        brickCount: [0, 0, 0],
      },
      {
        flags: 0,
        brixelSize: 0.1,
        origin: [-2, -2, -2],
        gridBricks: [[10, 10, 1], [1, 1, 1], [1, 1, 1]],
        firstBrick: [3, 0, 103],
        brickCount: [100, 0, 1],
      },
    ],
    brickCoords: new Uint16Array(104 * 3),
    pages: [{ decodedBytes: 104 * MESH_SDF_BRICK_BYTES_V1 }],
  };
  const source = {
    section,
    readPage: async () => new Uint8Array(104 * MESH_SDF_BRICK_BYTES_V1),
  };

  // giAssetDistanceMip must admit valid `maskCoverage` asset [0] and reject `maskExcluded` asset [1].
  assert.notEqual(giAssetDistanceMip(source, 0, 0, 1024 * 1024), null, "valid maskCoverage SDF must be admitted");
  assert.equal(giAssetDistanceMip(source, 1, 0, 1024 * 1024), null, "maskExcluded asset must stay excluded");

  // Tight budget: enough for mip2 of assets [0] & [3] + mip0 of asset [0], but NOT 100-brick mip0 of asset [3]!
  const tightBudget = 6 * MESH_SDF_BRICK_BYTES_V1 + 512;
  const dir = await giBuildWorldSdfAssetDirectory(
    mockDevice,
    [{
      product: { openMeshSdf: async () => source },
      lease: {
        productTableSlot: 1,
        productGeneration: 1,
        assetReferenceBegin: 0,
        cut: { assets: [{ active: true }, { active: true }, { active: true }, { active: true }] },
      },
    }],
    tightBudget
  );
  assert.equal(dir.rows, 4);
  assert.equal(dir.mip0FallbackRows, 1);

  const dirWords = writes.get("GI world SDF asset directory").words;
  // Each row is 8 u32 words: [slot, gen, ref, status, mip0.x, mip0.y, mip2.x, mip2.y]
  // Row 0 (`maskCoverage` with bricks): status = 0, mip0 != NO_INDEX, mip2 != NO_INDEX
  assert.equal(dirWords[3], 0);
  assert.notEqual(dirWords[4], GI_WORLD_SDF_NO_INDEX);
  assert.notEqual(dirWords[6], GI_WORLD_SDF_NO_INDEX);
  // Row 1 (`maskExcluded`): status = 1 (MISSING_REPRESENTATION), mip0 == NO_INDEX, mip2 == NO_INDEX
  assert.equal(dirWords[8 + 3], 1);
  assert.equal(dirWords[8 + 4], GI_WORLD_SDF_NO_INDEX);
  assert.equal(dirWords[8 + 6], GI_WORLD_SDF_NO_INDEX);
  // Row 2 (`maskCoverage` proven 0 bricks): status = 0 (PROVEN_EMPTY), mip0 == NO_INDEX, mip2 == NO_INDEX
  assert.equal(dirWords[16 + 3], 0);
  assert.equal(dirWords[16 + 4], GI_WORLD_SDF_NO_INDEX);
  assert.equal(dirWords[16 + 6], GI_WORLD_SDF_NO_INDEX);
  // Row 3 (mip0 dropped by budget, mip2 resident): status = 2 (COARSE_PROXY), mip0 == NO_INDEX, mip2 != NO_INDEX
  assert.equal(dirWords[24 + 3], 2);
  assert.equal(dirWords[24 + 4], GI_WORLD_SDF_NO_INDEX);
  assert.notEqual(dirWords[24 + 6], GI_WORLD_SDF_NO_INDEX);
  dir.destroy();
});

test("C5 counterexample 2: scroll + dirty-box hitting same ring slots deduplicates pendingTableResets & backlog independently across L0/L1/L2 without truncating tail slots", () => {
  const slots = GI_WORLD_SDF_TABLE_SLOTS;
  const farSlots = GI_WORLD_SDF_FAR_TABLE_SLOTS;
  const maxSlots = 2 * slots + farSlots;
  const resets = [];
  for (let dup = 0; dup < 10000; dup++) {
    resets.push(0);
    resets.push((1 << 30) >>> 0);
    resets.push((2 << 30) >>> 0);
  }
  for (let s = 0; s < slots; s++) {
    resets.push(s >>> 0);
    resets.push(((1 << 30) | s) >>> 0);
  }
  for (let s = 0; s < farSlots; s++) {
    resets.push(((2 << 30) | s) >>> 0);
  }
  assert.ok(resets.length > maxSlots, "uncompacted reset queue exceeds L0+L1+L2 slots");

  const resetSeen = new Uint8Array(maxSlots);
  const composeSeen = new Uint8Array(maxSlots);
  const composeQueue = [
    { coord: [0, 0, 0], level: 0 },
    { coord: [0, 0, 0], level: 0 },
    { coord: [1, 0, 0], level: 1 },
    { coord: [2, -1, 3], level: 2 },
    { coord: [2, -1, 3], level: 2 },
  ];

  giWorldSdfCompactTableResets(resets, slots, resetSeen, farSlots);
  giWorldSdfCompactRequests(composeQueue, [[0, 0, 0], [0, 0, 0], [0, 0, 0]], 23, composeSeen);

  assert.equal(resets.length, maxSlots, "every single unique L0, L1, and L2 ring slot must survive without tail truncation");
  assert.equal(new Set(resets).size, maxSlots);
  assert.equal(composeQueue.length, 3, "compose backlog compaction stays completely independent of reset compaction");
});

test("C4 Level-2 +-161.0 m Far Sparse World SDF: 2.0 m voxel, 14.0 m page span, 23x9x23 pages, +4.00 MiB r8unorm pool, and < 150 KiB Plane-1 4 B coverage directory", () => {
  assert.equal(GI_WORLD_SDF_FAR_VOXEL, 2.0);
  assert.equal(GI_WORLD_SDF_FAR_TABLE_DIM_XZ, 23);
  assert.equal(GI_WORLD_SDF_FAR_TABLE_DIM_Y, 9);
  assert.equal(GI_WORLD_SDF_FAR_TABLE_SLOTS, 4761);
  assert.equal(GI_WORLD_TRACE_FAR_RADIUS, 161.0);
  assert.equal(
    GI_WORLD_SDF_ATLAS_WIDTH * GI_WORLD_SDF_ATLAS_HEIGHT * GI_WORLD_SDF_FAR_ATLAS_DEPTH,
    4 * 1024 * 1024,
    "L2 brick pool increment must be exactly +4.00 MiB r8unorm ([256, 256, 64])"
  );
  const oldTableBytes = 2 * GI_WORLD_SDF_TABLE_SLOTS * 4;
  const newTableBytes =
    2 * GI_WORLD_SDF_TABLE_SLOTS * 4 + 2 * GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS * 4;
  assert.ok(
    newTableBytes - oldTableBytes < 150 * 1024,
    `L2 + Plane-1 4 B status directory table delta ${newTableBytes - oldTableBytes} B must stay < 150 KiB`
  );
  assert.deepEqual(giWorldSdfPageCoord([13.99, -0.01, 140.01], 2), [0, -1, 10]);
  const farCold = giWorldSdfScrollRequests(null, [0, 0, 0], [23, 9, 23]);
  assert.equal(farCold.length, 4761);
  const farShiftX = giWorldSdfScrollRequests([0, 0, 0], [1, 0, 0], [23, 9, 23]);
  assert.equal(farShiftX.length, 9 * 23);
  assert.equal(
    new Set([
      GI_WORLD_SDF_PAGE_STATUS_UNRESOLVED,
      GI_WORLD_SDF_PAGE_STATUS_PROVEN_EMPTY,
      GI_WORLD_SDF_PAGE_STATUS_SAMPLABLE,
      GI_WORLD_SDF_PAGE_STATUS_PROXY_ONLY,
    ]).size,
    4
  );
  assert.match(GI_WORLD_TRACE_WGSL, /fn gi_world_trace_has_far/);
  assert.match(GI_WORLD_TRACE_WGSL, /fn gi_world_trace_far_ring_slot/);
});

test("C5 counterexample 3: compose & trace WGSL stream 4x256 (1,024) candidates, flag 32,768-visit truncation, and separate EMPTY / UNKNOWN / PROXY / PARTIAL pages", () => {
  assert.equal(GI_WORLD_SDF_PAGE_SLOT_MASK & GI_WORLD_SDF_PAGE_PROXY_BIT, 0);
  assert.equal(GI_WORLD_SDF_PAGE_SLOT_MASK & GI_WORLD_SDF_PAGE_PARTIAL_BIT, 0);
  assert.ok(GI_WORLD_SDF_TABLE_SLOTS <= GI_WORLD_SDF_PAGE_SLOT_MASK);
  assert.notEqual(GI_WORLD_SDF_PAGE_EMPTY, GI_WORLD_SDF_PAGE_UNKNOWN);

  const composeWgsl = giWorldSdfComposeWgsl();
  assert.match(composeWgsl, /for \(var batch = 0u; batch < 4u; batch\+\+\)/);
  assert.match(composeWgsl, /visited >= 32768u/);
  assert.match(composeWgsl, /atomicStore\(&gi_world_sdf_incomplete, 1u\)/);
  assert.match(composeWgsl, new RegExp(String(GI_WORLD_SDF_PAGE_PROXY_BIT)));
  assert.match(composeWgsl, new RegExp(String(GI_WORLD_SDF_PAGE_PARTIAL_BIT)));

  assert.match(GI_WORLD_TRACE_WGSL, /GI_WORLD_TRACE_PAGE_PARTIAL_BIT/);
  assert.match(GI_WORLD_TRACE_WGSL, /GI_WORLD_TRACE_PAGE_PROXY_BIT/);
  assert.match(GI_WORLD_TRACE_WGSL, /if exitedBrick && partialBrick/);
});

test("GI cold publication cannot skip an empty queue before the first directory or after reset", () => {
  const owner = Object.create(GiWorldSdf.prototype);
  const generation = { serial: 2 };
  Object.assign(owner, { stopped: false, currentInstanceOverflow: false, diagnosticResetPending: false,
    pipeline: {}, directory: null, directoryGeneration: -1, directoryPending: null, pendingTableResets: [],
    previousOrigin: [null, null, null], backlog: [], tilesComposed: 0, coarseAndFarOnlyMode: true });
  assert.equal(owner.pendingBacklog, 0);
  assert.equal(owner.hasPendingWork(generation), true);
  Object.assign(owner, { directory: {}, directoryGeneration: 2, previousOrigin: [null, [0, 0, 0], [0, 0, 0]], tilesComposed: 1 });
  assert.equal(owner.ready, true);
  assert.equal(owner.hasPendingWork(generation), false);
  assert.equal(owner.hasPendingWork({ serial: 3 }), true);
  owner.diagnosticResetPending = true;
  assert.equal(owner.ready, false);
  assert.equal(owner.hasPendingWork(generation), true);
});
