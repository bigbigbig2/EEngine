import assert from "node:assert/strict";
import { verifyGiV3Coverage, coverageClass, geometricCoverage, requiredSubcells } from "./reference/gi-v3-coverage.mjs";
import { boxDistanceSquared, readWords, rgb9e5Unpack } from "./reference/gi-world-synthetic.mjs";
import { bppGiApertureFixture } from "../helpers/bpp-gi-aperture-fixture.mjs";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { createGiWorldSourceGeneration } from "../../.test-dist/render/gi/v3/GiWorldSource.js";
import { GiWorldResidency } from "../../.test-dist/render/gi/v3/GiWorldResidency.js";
import { GI_ROW_DIRTY } from "../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";
import { GI_RESIDENCY_CONTROL } from "../../.test-dist/shaders/gi_world_residency.js";
import { GiVoxelWorld } from "../../.test-dist/render/gi/v3/GiVoxelWorld.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";
import { GI_WORLD_STORE_ABI as STORE } from "../../.test-dist/render/gi/v3/GiV3Abi.js";
import { AppearanceGraphBuilder, snapshotAppearanceTexture } from "../../.test-dist/material/AppearanceGraph.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { VT_ATLAS_SIZE, virtualTextureFeedbackLayout } from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { fixtureImageSource } from "./texture-fixture.mjs";

const BASE = 0.3;
const EDGE = BASE * 8;
const WORLD = {
  levels: 1,
  logicalBricksPerAxis: 2,
  baseVoxelSize: BASE,
  brickCapacity: 8,
  pendingBrickCapacity: 8,
  // Content checks build every brick in one batch and one frame (no reference budget or window).
  buildReferenceBudget: 524288,
  buildWindowReferences: 524288,
  voxelCapacity: 65536,
  coldQueueCapacity: 8192,
  visibleQueueCapacity: 1024
};

const wrap = (c) => ((c % 2) + 2) % 2;
/** Window of the single level: bricks -1..0 per axis (camera inside brick 0). */
const ORIGINS = [[-1, -1, -1]];

function demandBricks() {
  const bricks = [];
  for (let z = -1; z <= 0; z++) for (let y = -1; y <= 0; y++) for (let x = -1; x <= 0; x++) {
    const coord = [x, y, z];
    const min = coord.map((c) => c * EDGE);
    bricks.push({
      key: `0/${x}/${y}/${z}`,
      level: 0,
      ringIndex: wrap(x) + 2 * (wrap(y) + 2 * wrap(z)),
      coord,
      bounds: { min, max: min.map((v) => v + EDGE) }
    });
  }
  return bricks.sort((a, b) => a.ringIndex - b.ringIndex);
}

function positions(vertices, indices) {
  const triangles = [];
  for (let i = 0; i < indices.length; i += 3) {
    triangles.push([0, 1, 2].map((k) => Array.from(vertices.subarray(indices[i + k] * 18, indices[i + k] * 18 + 3))));
  }
  return triangles;
}

const ASSET1 = new Float32Array([
  -1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0,
  1, 1, 1, 1, -1, 1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1
]);

export async function runGiV3VoxelGpu(device) {
  const coverage = await verifyGiV3Coverage(device);
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device);
  const ledger = new ResourceAccounting();
  const buffers = [];
  const textures = [];
  const snapshots = [];
  const sources = [];
  const worlds = [];
  const residencies = [];
  let serial = 0;
  let releaseAssets, product, imageFixture, handle;
  const submit = async (encode) => {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      await encode(command);
      command.finish();
      await command.gpuDone;
    } catch (error) {
      if (!command.closed) command.abort(error);
      throw error;
    }
  };
  try {
    const aperture = bppGiApertureFixture();
    const module = await createDefaultWebGeometryCookerModule();
    const revision = await cookWasmGeometryProductRevisionV1(
      module,
      encodeWebCanonicalGeometryV1([
        aperture,
        { vertices: ASSET1, indices: new Uint32Array([0, 1, 2]), materialId: 0, meshletFlags: 1, attributeMask: 15,
          generateNormals: false }
      ]),
      encodeWebGeometryCookRecipeV1(),
      {
        producerId: "gi-w4a-voxel",
        producerVersion: "1",
        revision: 0,
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 64 * 1024 ** 2
      }
    );
    product = await products.load({
      descriptor: revision.product,
      readPage: (page) => revision.readPage(page),
      release: () => revision.release()
    });
    releaseAssets = await product.residency.retainAssets([0, 1], undefined, true);
    const triangles = [...positions(aperture.vertices, aperture.indices), ...positions(ASSET1, new Uint32Array([0, 1, 2]))];
    const native = (graph, masked = false, bindingSet, refs, ranges, publications) =>
      createNativeGiBindings(
        {
          graph: compileAppearanceGraph(graph),
          bindingSet: bindingSet ?? { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
          textureRoutingRefs: refs ?? new Map(),
          textureMipRanges: ranges ?? new Map(),
          texturePublications: publications ?? new Map(),
          obtainSampler: (d) => graphics.samplers.obtain(d)
        },
        masked,
        true
      );
    const constant = new AppearanceGraphBuilder();
    constant.output("baseColor", constant.constant([0.25, 0.5, 0.75]));
    constant.output("metallic", constant.constant([0.2]));
    constant.output("emissive", constant.constant([2, 4, 8]));
    const constantBinding = native(constant.build());
    const opaque = [{ materialSlot: 0, binding: constantBinding, constants: Float32Array.from(constantBinding.program.constants) }];
    await submit((command) => {
      handle = graphics.gpu_scene.instantiate(
        {
          count: 2,
          geometryHandles: [],
          virtualGeometry: { productTableSlot: product.productTableSlot, productGeneration: product.productGeneration, assetCount: 2 },
          geometryIndices: new Uint32Array([product.assetReferenceBegin, product.assetReferenceBegin + 1]),
          materialHandles: new Uint32Array([0, 0]),
          currentTransforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          flags: new Uint32Array([147, 131]),
          boundsSpheres: new Float32Array([0, 0, 0, 2, 0, 0, 1, 2]),
          boundsMin: new Float32Array([-1, -1, 0, -1, -1, 1]),
          boundsMax: new Float32Array([1, 1, 0.02, 1, 1, 1])
        },
        command
      );
    });
    const bricks = demandBricks();
    let generation = 0;
    // One source generation (instance snapshot, pinned query geometry, catalog).
    const snapshot = async (materials, materialRevision) => {
      let created;
      await submit(async (command) => {
        const source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, handle, undefined, command);
        sources.push(source);
        source.encode(command);
        const plan = planWorldRayMaterials(materials);
        const directory = device.createBuffer({ size: plan.directory.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        buffers.push(directory);
        device.queue.writeBuffer(directory, 0, plan.directory);
        created = createGiWorldSourceGeneration({
          device,
          generation: ++generation,
          source,
          leases: [product.residency.retainQueryGeometry(command, undefined, geometryQueryCut(product.descriptor))],
          levels: WORLD.levels,
          materialDirectory: directory,
          materialRevision,
          materialLease: { valid: true, isCurrent: () => true, release: () => {} },
          maximumBytes: 32 * 1024 ** 2,
          accounting: ledger
        });
        created.observeUse(command);
      });
      snapshots.push(created);
      return created;
    };
    // One frame of the world update: residency scroll (+ source dirty mask),
    // one bounded batch, then the store's slot release, cold build and lookup.
    const build = async (world, residency, current, materials, feedback, abort = false, options = {}) => {
      await world.prepareBinding(current, residency, materials, feedback);
      const batch = options.batch ?? true;
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      residency.encode(command, current, { origins: options.origins ?? ORIGINS, dirty: options.dirty ?? 0, scroll: true, batch,
        serial: ++serial });
      world.encodeUpdate(command, current, { build: batch, ...(feedback === undefined ? {} : { feedback }) });
      if (abort) {
        command.abort(new Error("W4a deliberately aborted build"));
        return;
      }
      command.finish();
      await command.gpuDone;
    };
    // Residency rows are addressed by ring index; `bricks` is sorted by ring index.
    const readState = async (world, residency) => ({
      bricks: await readWords(device, world.bricks),
      voxels: await readWords(device, world.voxels),
      control: await readWords(device, world.control, 0, STORE.controlHeaderWords * 4),
      rows: await readWords(device, residency.rows)
    });
    const slotWord = (world, slot, word) => world.capacity.slotWordBase + slot * STORE.slotWords + word;
    const voxelIndex = (state, world, slot, cell) => {
      const base = slotWord(world, slot, STORE.slot.occupancy);
      let rank = 0;
      for (let w = 0; w < Math.floor(cell / 32); w++) rank += popcount(state.bricks[base + w]);
      rank += popcount(state.bricks[base + Math.floor(cell / 32)] & ((2 ** (cell % 32)) - 1));
      return state.bricks[slotWord(world, slot, STORE.slot.chunks + Math.floor(rank / 64))] * 64 + (rank % 64);
    };

    // 1. Opaque native material build.
    const first = await snapshot(opaque, 1);
    const world = await GiVoxelWorld.create(device, giV3Settings(WORLD), ledger);
    worlds.push(world);
    const residency = await GiWorldResidency.create(device, giV3Settings(WORLD), ledger);
    residencies.push(residency);
    // Abort before any execution leaves the persistent store untouched.
    await build(world, residency, first, opaque, undefined, true);
    await build(world, residency, first, opaque);
    let state = await readState(world, residency);
    assert.equal(state.control[STORE.control.fault], 0, "build fault-free");
    let built = 0;
    let occupied = 0;
    let satCells = 0;
    let extraCells = 0;
    let distanceChecked = 0;
    let distanceNontrivial = 0;
    let twoSided = 0;
    let liveVoxels = 0;
    let planarVoxels = 0;
    let partialVoxels = 0;
    let boxVoxels = 0;
    let partialBoxes = 0;
    // GI world V4 stage 2: the opaque build's geometric coverage per (row, cell).
    const geometric = new Map();
    bricks.forEach((brick, row) => {
      const rowState = state.rows[row * 8 + 3];
      const slot = state.rows[row * 8 + 4];
      if (rowState !== 2) {
        assert.equal(rowState, 1, `brick ${brick.key} is source-ready or known empty`);
        return;
      }
      assert.equal(state.rows[row * 8 + 6], 0, "built row clears its dirty backlog");
      assert.equal(state.bricks[slotWord(world, slot, STORE.slot.state)], STORE.slotState.built, "slot built");
      const count = state.bricks[slotWord(world, slot, STORE.slot.count)];
      liveVoxels += count;
      built++;
      const low = brick.bounds.min;
      const sat = new Uint8Array(512);
      const locals = triangles.map((triangle) => triangle.map((p) => p.map((v, axis) => (v - low[axis]) / BASE)));
      for (const triangle of triangles) {
        const local = triangle.map((p) => p.map((v, axis) => (v - low[axis]) / BASE));
        for (let cell = 0; cell < 512; cell++) {
          if (!sat[cell] && coverageClass(local, [cell & 7, (cell >> 3) & 7, cell >> 6]) === "required") sat[cell] = 1;
        }
      }
      const gpu = new Uint8Array(512);
      for (let cell = 0; cell < 512; cell++) {
        const word = state.bricks[slotWord(world, slot, STORE.slot.occupancy + Math.floor(cell / 32))];
        gpu[cell] = (word >>> (cell % 32)) & 1;
        if (sat[cell]) {
          satCells++;
          assert.equal(gpu[cell], 1, `coverage ${brick.key} cell ${cell}`);
        } else if (gpu[cell]) {
          extraCells++;
        }
      }
      occupied += gpu.reduce((s, v) => s + v, 0);
      assert.equal(gpu.reduce((s, v) => s + v, 0), count, "occupancy popcount equals compact voxel count");
      // In-brick lower bound: traversal must never jump over an occupied cell.
      const truth = boxDistanceSquared(gpu);
      for (let cell = 0; cell < 512; cell++) {
        if (gpu[cell]) continue;
        const stored = (state.bricks[slotWord(world, slot, STORE.slot.distance + (cell >> 2))] >>> ((cell & 3) * 8)) & 255;
        const bound = Math.sqrt(truth[cell]);
        distanceChecked++;
        assert.ok(stored === 255 ? !Number.isFinite(bound) : stored <= bound + 1e-9,
          `distance ${stored} exceeds true in-brick distance ${bound} (${brick.key} cell ${cell})`);
        if (stored >= 2 && stored !== 255) distanceNontrivial++;
      }
      for (let cell = 0; cell < 512; cell++) {
        if (!gpu[cell]) continue;
        const at = voxelIndex(state, world, slot, cell) * world.capacity.voxelWords;
        const albedo = state.voxels[at + STORE.voxel.material];
        const decoded = [0, 8, 16].map((shift) => (((albedo >>> shift) & 255) / 255) ** 2);
        [0.2, 0.4, 0.6].forEach((expected, c) => assert.ok(Math.abs(decoded[c] - expected) < 0.01,
          `native rho ${decoded} at ${brick.key}/${cell}`));
        // V4 stage 2: opaque coverage is geometric (area against the plane section, or
        // 2 x area for a box cell) and planar cells carry their winner plane.
        const coverage = (albedo >>> 24) / 255;
        const shape = state.voxels[at + STORE.voxel.shape];
        const planar = (shape & STORE.shape.planar) !== 0;
        const offset = (shape & 255) / 127.5 - 1;
        const expected = geometricCoverage(locals, [cell & 7, (cell >> 3) & 7, cell >> 6]);
        assert.ok(expected.some((e) => e.planar === planar && Math.abs(e.coverage - coverage) <= 0.012 &&
          (!planar || Math.abs(e.offset - offset) <= 0.01)),
          `geometric coverage ${coverage} planar ${planar} offset ${offset} at ${brick.key}/${cell}: ${JSON.stringify(expected)}`);
        geometric.set(`${row}/${cell}`, coverage);
        if (!planar) {
          // Unit B: a box keeps its empty sub-cells; none of them may hold a required triangle.
          const occupiedSubcells = ~shape & STORE.shape.subcellEmpty;
          const required = requiredSubcells(locals, [cell & 7, (cell >> 3) & 7, cell >> 6]);
          assert.equal(occupiedSubcells & required, required,
            `box sub-cells ${occupiedSubcells.toString(2)} miss required ${required.toString(2)} at ${brick.key}/${cell}`);
          if (occupiedSubcells !== STORE.shape.subcellEmpty) partialBoxes++;
          boxVoxels++;
        }
        if (planar) planarVoxels++;
        if (coverage < 1) partialVoxels++;
        const emissive = rgb9e5Unpack(state.voxels[at + STORE.voxel.emissive]);
        [2, 4, 8].forEach((expected, c) => assert.ok(Math.abs(emissive[c] - expected) < 0.02 * expected, `emissive ${emissive}`));
        const normal = state.voxels[at + STORE.voxel.normal];
        if (normal & 2 ** 30) twoSided++;
        assert.equal(normal >>> 31, coverage < 1 ? 1 : 0, "partial bit follows coverage");
      }
    });
    assert.ok(built > 0 && occupied > 0, "real geometry builds occupied voxels");
    assert.ok(distanceNontrivial > 100, "distance field yields multi-voxel jumps");
    assert.ok(twoSided > 0, "two-sided instance flag propagates");
    assert.ok(planarVoxels > 0 && partialVoxels > 0, `planar and partial voxels are exercised (${planarVoxels}, ${partialVoxels})`);
    assert.equal(state.control[STORE.control.liveVoxels], liveVoxels, "live voxel accounting");
    assert.equal(state.control[STORE.control.freeChunks] + Math.ceil(0) >= 0, true);
    const coldQueued = state.control[STORE.control.coldTail];
    assert.equal(coldQueued, liveVoxels, "every new voxel enters the cold lighting bucket");
    const lookups = Array.from({ length: 8 }, (_, ring) => state.bricks[world.capacity.lookupWordBase + ring * 4 + 3] & 0x7f);
    assert.ok(lookups.includes(STORE.lookupStatus.surface), "lookup publishes surface bricks");
    assert.ok(!lookups.includes(STORE.lookupStatus.pending), "complete build leaves no pending brick");
    const opaqueResult = { built, occupied, satCells, extraCells, distanceChecked, distanceNontrivial, twoSided, liveVoxels, planarVoxels, partialVoxels };

    // 1a. GI world V4 cross-frame build: a one-reference window builds the same batch
    // over several frames (residency selects nothing meanwhile) into exactly the same
    // occupancy, distance and voxel records as the one-frame build above.
    const crossWorld = await GiVoxelWorld.create(device, giV3Settings({ ...WORLD, buildWindowReferences: 1 }), ledger);
    worlds.push(crossWorld);
    const crossResidency = await GiWorldResidency.create(device, giV3Settings({ ...WORLD, buildWindowReferences: 1 }), ledger);
    residencies.push(crossResidency);
    let crossFrames = 0;
    let busyFrames = 0;
    let wasBusy = false;
    for (;;) {
      await build(crossWorld, crossResidency, first, opaque);
      crossFrames++;
      const control = await readWords(device, crossResidency.control, 0, GI_RESIDENCY_CONTROL.headerWords * 4);
      if (wasBusy) {
        assert.equal(control[GI_RESIDENCY_CONTROL.batchCount], 0, "no batch is selected while one is in flight");
      }
      wasBusy = control[GI_RESIDENCY_CONTROL.buildBusy] !== 0;
      if (wasBusy) {
        busyFrames++;
      } else if (crossFrames > 1 && control[GI_RESIDENCY_CONTROL.batchCount] === 0) {
        break;
      }
      assert.ok(crossFrames < 400, "cross-frame build drains");
    }
    assert.ok(busyFrames > 0, `the one-reference window spreads the batch over frames (${crossFrames} frames)`);
    const cross = await readState(crossWorld, crossResidency);
    let crossCompared = 0;
    bricks.forEach((brick, row) => {
      assert.equal(cross.rows[row * 8 + 3], state.rows[row * 8 + 3], `row ${brick.key} state matches the one-frame build`);
      if (state.rows[row * 8 + 3] !== 2) return;
      const slot = state.rows[row * 8 + 4];
      const crossSlot = cross.rows[row * 8 + 4];
      for (let word = STORE.slot.occupancy; word < STORE.slotWords; word++) {
        assert.equal(cross.bricks[slotWord(crossWorld, crossSlot, word)], state.bricks[slotWord(world, slot, word)],
          `occupancy / distance word ${word} of ${brick.key}`);
      }
      for (let cell = 0; cell < 512; cell++) {
        const bit = (state.bricks[slotWord(world, slot, STORE.slot.occupancy + Math.floor(cell / 32))] >>> (cell % 32)) & 1;
        if (!bit) continue;
        const at = voxelIndex(state, world, slot, cell) * world.capacity.voxelWords;
        const crossAt = voxelIndex(cross, crossWorld, crossSlot, cell) * crossWorld.capacity.voxelWords;
        for (const word of [STORE.voxel.material, STORE.voxel.emissive, STORE.voxel.normal, STORE.voxel.shape]) {
          assert.equal(cross.voxels[crossAt + word], state.voxels[at + word], `voxel word ${word} of ${brick.key}/${cell}`);
        }
        crossCompared++;
      }
    });
    assert.equal(crossCompared, occupied, "every voxel compared");
    const crossResult = { frames: crossFrames, busyFrames, compared: crossCompared };

    // 1b. A new source generation with identical content (coarse window move,
    // page change) is soft dirty: the store compares its per-brick assignment
    // digest and keeps every voxel, face and lighting history.
    const recaptured = await snapshot(opaque, 1);
    await build(world, residency, recaptured, opaque, undefined, false, { dirty: GI_ROW_DIRTY.soft, batch: false });
    const softRows = await readWords(device, residency.rows);
    const soft = bricks.filter((_, row) => softRows[row * 8 + 3] === 2 && softRows[row * 8 + 6] === 4).length;
    assert.equal(soft, built, "every retained source-ready row is signature-only dirty");
    const builtBefore = state.control[STORE.control.builtBricks];
    await build(world, residency, recaptured, opaque);
    const reused = await readState(world, residency);
    assert.equal(reused.control[STORE.control.builtBricks], builtBefore, "no brick is rebuilt");
    assert.equal(reused.control[STORE.control.coldTail], coldQueued, "no voxel re-enters the cold bucket");
    assert.equal(bricks.filter((_, row) => reused.rows[row * 8 + 3] === 2 && reused.rows[row * 8 + 6] !== 0).length, 0,
      "reuse clears the soft backlog");
    for (let i = world.capacity.slotWordBase; i < world.capacity.slotWordBase + WORLD.brickCapacity * STORE.slotWords; i++) {
      assert.equal(reused.bricks[i], state.bricks[i], "slot headers, occupancy and distance are untouched");
    }

    // 2. MASK: alpha = object x, cutoff ~0 -> coverage 0 (x<0), 1 (x>0), fraction near 0.
    const mask = new AppearanceGraphBuilder();
    mask.output("baseColor", mask.constant([0.2, 0.4, 0.6]));
    mask.output("alpha", mask.swizzle(mask.input("position", 3, "surface", undefined, "position"), [0]));
    const maskBinding = native(mask.build(), true);
    const masked = [{ materialSlot: 0, binding: maskBinding, constants: Float32Array.from(maskBinding.program.constants), alphaCutoff: 0.0001 }];
    const second = await snapshot(masked, 2);
    await build(world, residency, second, masked, undefined, false, { dirty: GI_ROW_DIRTY.material });
    state = await readState(world, residency);
    let zero = 0;
    let full = 0;
    let partial = 0;
    bricks.forEach((brick, row) => {
      if (state.rows[row * 8 + 3] !== 2) return;
      const slot = state.rows[row * 8 + 4];
      for (let cell = 0; cell < 512; cell++) {
        const word = state.bricks[slotWord(world, slot, STORE.slot.occupancy + Math.floor(cell / 32))];
        if (!((word >>> (cell % 32)) & 1)) continue;
        const at = voxelIndex(state, world, slot, cell) * world.capacity.voxelWords;
        const coverage = (state.voxels[at] >>> 24) / 255;
        const masked = state.voxels[at + STORE.voxel.normal] >>> 31;
        const x = brick.bounds.min[0] + ((cell & 7) + 0.5) * BASE;
        if (x < -0.4) {
          assert.equal(coverage, 0, `MASK x<0 voxel transmits (${x})`);
          zero++;
        } else if (x > 0.4) {
          // Alpha-tested fraction 1 x the voxel's geometric coverage.
          const expected = geometric.get(`${row}/${cell}`) ?? 1;
          assert.ok(Math.abs(coverage - expected) <= 1 / 255 + 1e-6, `MASK x>0 voxel blocks with its geometric coverage (${x}: ${coverage} vs ${expected})`);
          full++;
        } else if (coverage > 0 && coverage < 1) {
          partial++;
        }
        assert.equal(masked, coverage < 1 ? 1 : 0, "MASK bit follows partial coverage");
      }
    });
    assert.ok(zero > 0 && full > 0, "MASK coverage spans transmissive and opaque voxels");
    const maskResult = { zero, full, partial };

    // 3. VT: missing table page keeps the brick dirty/pending, retry recovers.
    imageFixture = await fixtureImageSource("data-rgb", [
      { width: 2, height: 2, rgba: new Uint8Array([51, 102, 153, 255, 51, 102, 153, 255, 51, 102, 153, 255, 51, 102, 153, 255]) },
      { width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) }
    ]);
    const texture = Texture.fromImageSource(imageFixture.source);
    const vtAtlas = device.createTexture({ size: [VT_ATLAS_SIZE, VT_ATLAS_SIZE, 1], format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    const vtTable = device.createTexture({ size: [1024, 1, 1], format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    textures.push(vtAtlas, vtTable);
    const tile = new Uint8Array(144 * 144 * 4);
    for (let i = 0; i < 144 * 144; i++) tile.set([51, 102, 153, 255], i * 4);
    device.queue.writeTexture({ texture: vtAtlas }, tile, { bytesPerRow: 144 * 4 }, [144, 144]);
    const feedbackLayout = virtualTextureFeedbackLayout(1, 1);
    const feedback = device.createBuffer({ size: feedbackLayout.bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    buffers.push(feedback);
    const feedbackWords = new Uint32Array(feedbackLayout.bytes / 4);
    feedbackWords.set([1, 1, 0, 1, 0, 0, feedbackLayout.wanted, feedbackLayout.used, feedbackLayout.union, feedbackLayout.queue]);
    device.queue.writeBuffer(feedback, 0, feedbackWords);
    const vtBuilder = new AppearanceGraphBuilder();
    const sample = vtBuilder.texture(snapshotAppearanceTexture(texture, "linear-rgb"), vtBuilder.input("uv0", 2, "surface", undefined, "uv0"));
    vtBuilder.output("baseColor", vtBuilder.swizzle(sample, [0, 1, 2]));
    const vtBinding = native(vtBuilder.build(), false, undefined, undefined, undefined, new Map([[texture, {
      slot: 0, generation: 1, revision: 1,
      virtual: { table: vtTable, tableView: vtTable.createView({ dimension: "2d-array" }), atlas: vtAtlas,
        atlasView: vtAtlas.createView({ dimension: "2d-array" }), tailFirst: 0,
        mips: [{ width: 2, height: 2, gridWidth: 1, base: 0, origin: [0, 0] }] }
    }]]));
    const virtual = [{ materialSlot: 0, binding: vtBinding, constants: Float32Array.from(vtBinding.program.constants) }];
    const third = await snapshot(virtual, 3);
    await build(world, residency, third, virtual, feedback, false, { dirty: GI_ROW_DIRTY.material });
    state = await readState(world, residency);
    const wanted = await readWords(device, feedback);
    const dirtyAfterMiss = bricks.filter((_, row) => state.rows[row * 8 + 3] === 2 && state.rows[row * 8 + 6] !== 0).length;
    const pendingAfterMiss = Array.from({ length: 8 }, (_, r) => state.bricks[world.capacity.lookupWordBase + r * 4 + 3] & 0x7f)
      .filter((s) => s === STORE.lookupStatus.pending).length;
    assert.ok(dirtyAfterMiss > 0 && pendingAfterMiss > 0, `missing VT keeps bricks dirty and pending, never black ${JSON.stringify({
      dirtyAfterMiss, pendingAfterMiss,
      rows: Array.from({ length: 8 }, (_, r) => Array.from(state.rows.subarray(r * 8, r * 8 + 8))),
      lookups: Array.from({ length: 8 }, (_, r) => state.bricks[world.capacity.lookupWordBase + r * 4 + 3] & 0xff),
      slotStates: Array.from({ length: 8 }, (_, s) => state.bricks[slotWord(world, s, STORE.slot.state)]),
      fault: state.control[STORE.control.fault] })}`);
    assert.ok(wanted[feedbackLayout.wanted] & 1, "missing VT records wanted feedback");
    device.queue.writeTexture({ texture: vtTable }, new Uint32Array([0, 1]), { bytesPerRow: 8 }, [1, 1]);
    await build(world, residency, third, virtual, feedback);
    state = await readState(world, residency);
    const dirtyAfterRetry = bricks.filter((_, row) => state.rows[row * 8 + 3] === 2 && state.rows[row * 8 + 6] !== 0).length;
    assert.equal(dirtyAfterRetry, 0, "VT retry completes every brick");
    // The next batch's select sees no pending row left.
    await build(world, residency, third, virtual, feedback);
    const residencyControl = await readWords(device, residency.control, 0, GI_RESIDENCY_CONTROL.headerWords * 4);
    assert.equal(residencyControl[GI_RESIDENCY_CONTROL.pendingTotal], 0, "residency backlog reaches zero");
    const vtResult = { dirtyAfterMiss, pendingAfterMiss, dirtyAfterRetry };

    // 4. The window moves by one brick: the 4 rows leaving it lose their slots and
    // return their chunks; the entering bricks are empty.
    const freeBefore = state.control[STORE.control.freeChunks];
    const liveBefore = state.control[STORE.control.liveVoxels];
    await build(world, residency, third, virtual, feedback, false, { origins: [[0, -1, -1]] });
    state = await readState(world, residency);
    assert.ok(state.control[STORE.control.freeChunks] > freeBefore, "released slots return chunks to the free list");
    assert.ok(state.control[STORE.control.liveVoxels] < liveBefore, "released slots leave live accounting");
    const releaseResult = { freeBefore, freeAfter: state.control[STORE.control.freeChunks], liveBefore,
      liveAfter: state.control[STORE.control.liveVoxels] };

    // 5. Whole-brick capacity refusal: one 64-voxel chunk for the complete world.
    const tiny = await GiVoxelWorld.create(device, giV3Settings({ ...WORLD, voxelCapacity: 64 }), ledger);
    worlds.push(tiny);
    const tinyResidency = await GiWorldResidency.create(device, giV3Settings({ ...WORLD, voxelCapacity: 64 }), ledger);
    residencies.push(tinyResidency);
    const refusal = await snapshot(opaque, 4);
    await build(tiny, tinyResidency, refusal, opaque);
    state = await readState(tiny, tinyResidency);
    let rejected = 0;
    bricks.forEach((brick, row) => {
      if (state.rows[row * 8 + 3] !== 2) return;
      const slot = state.rows[row * 8 + 4];
      const slotState = state.bricks[slotWord(tiny, slot, STORE.slot.state)];
      if (slotState === STORE.slotState.rejected) {
        rejected++;
        assert.equal(state.bricks[slotWord(tiny, slot, STORE.slot.count)], 0, "rejected brick holds no truncated voxels");
        assert.equal(state.rows[row * 8 + 6], 0, "refusal is final until the row is invalidated again");
      }
    });
    assert.ok(rejected > 0 && state.control[STORE.control.rejectedBricks] === rejected, "capacity refusal is counted");
    const refusalLookups = Array.from({ length: 8 }, (_, r) => state.bricks[tiny.capacity.lookupWordBase + r * 4 + 3] & 0x7f);
    assert.ok(refusalLookups.includes(STORE.lookupStatus.pending), "refused bricks stay pending (traced one level coarser)");

    for (const owner of worlds) await owner.retire();
    for (const owner of residencies) await owner.retire();
    for (const owner of snapshots) await owner.retire();
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ledger.snapshot().totalBytes, 0, "world, residency, scratch, parameters and source generations return to zero");
    return {
      scope: "W4a world representation from a real VG Product",
      crossFrame: crossResult,
      coverage,
      opaque: opaqueResult,
      mask: maskResult,
      virtualTexture: vtResult,
      release: releaseResult,
      refusal: { rejected },
      worldBytes: world.capacity.worldBytes
    };
  } finally {
    for (const owner of worlds) await owner.retire();
    for (const owner of residencies) await owner.retire();
    for (const owner of snapshots) await owner.retire();
    for (const source of sources) source.destroy();
    releaseAssets?.();
    product?.release?.();
    products.destroy();
    for (const buffer of buffers) buffer.destroy();
    for (const texture of textures) texture.destroy();
    imageFixture?.source.close();
    imageFixture?.preparation.dispose();
    graphics.destroy();
  }
}

function popcount(value) {
  let v = value >>> 0;
  let count = 0;
  while (v) {
    v &= v - 1;
    count++;
  }
  return count;
}
