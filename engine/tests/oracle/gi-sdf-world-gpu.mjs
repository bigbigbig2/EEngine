// GI P2-2 real-GPU oracle: the mesh SDF world uploads a real Web-cooked SDF into the brick atlas
// and publishes tables that exactly match the CPU contract (GiSdfLayout.ts), across bounded
// multi-frame uploads, window moves (eviction and slot reuse), capacity refusal and retirement.
// Also covers the browser-only Model content-store copy of a Web SDF (needs a Dedicated Worker).
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE,
  WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
  WEB_GEOMETRY_ATTRIBUTE_POSITION
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { meshSdfSourceFromPagesV1 } from "../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js";
import { ReusableGeometryProducts } from "../../.test-dist/assets/geometry-product/ReusableGeometryProducts.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { GiSdfWorld } from "../../.test-dist/render/gi/GiSdfWorld.js";
import {
  GI_SDF_ASSET_MIP_RESIDENT,
  GI_SDF_ASSET_RECORD_BYTES,
  GI_SDF_INSTANCE_RECORD_BYTES,
  buildGiSdfInstanceGrid,
  encodeGiSdfInstances,
  encodeGiSdfTables,
  giSdfSceneInstances,
  giSdfSlotTexel
} from "../../.test-dist/render/gi/GiSdfLayout.js";
import { giClipmapOrigins } from "../../.test-dist/render/gi/GiClipmapWindowPlan.js";
import { GI_WORLD_DEFAULTS } from "../../.test-dist/render/gi/GiWorldSettings.js";
import {
  writeGpuInstanceRecord,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_FLAGS
} from "../../.test-dist/gpu/GpuInstanceAbi.js";

const F = WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
function check(condition, message) {
  if (!condition) throw new Error(`gi-sdf-world: ${message}`);
}
function cube(half) {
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
      p.map((v) => v * half),
      i * F
    );
    vertices[i * F + 6] = 1;
    vertices[i * F + 9] = 1;
    vertices.set([1, 1, 1, 1], i * F + 14);
  });
  return {
    materialId: 0,
    meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE | WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION,
    generateNormals: true,
    vertices,
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4,
      7
    ])
  };
}
const translate = (x, y, z, s = 1) => new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);

async function readBuffer(device, buffer, bytes) {
  const staging = device.createBuffer({
    size: Math.ceil(bytes / 4) * 4,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffer, 0, staging, 0, staging.size);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = new Uint8Array(staging.getMappedRange().slice(0, bytes));
  staging.destroy();
  return copy;
}

async function readAtlas(device, world) {
  const [w, h, d] = world.settings.atlas.bricks.map((count) => count * 8);
  check(w % 256 === 0, "oracle atlas rows must be 256-byte aligned");
  const staging = device.createBuffer({
    size: w * h * d,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture: world.atlas },
    { buffer: staging, bytesPerRow: w, rowsPerImage: h },
    { width: w, height: h, depthOrArrayLayers: d }
  );
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const texels = new Uint8Array(staging.getMappedRange().slice(0));
  staging.destroy();
  return { texels, w, h };
}

function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export async function runGiSdfWorldGpu(device) {
  const graphics = new GraphicsContext(device);
  const accounting = new ResourceAccounting();
  const module = await createDefaultWebGeometryCookerModule();
  const revision = await cookWasmGeometryProductRevisionV1(
    module,
    encodeWebCanonicalGeometryV1([cube(1), cube(0.25)]),
    encodeWebGeometryCookRecipeV1(),
    {
      producerId: "gi-sdf-oracle",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  const sdf = await revision.buildMeshSdf(
    { maxInstanceScales: [2, 1] },
    { assetsPerStep: 1, yieldStep: () => new Promise((r) => setTimeout(r, 0)) }
  );
  revision.release();
  const source = meshSdfSourceFromPagesV1(
    sdf.sectionBytes,
    2,
    sdf.pages.map((page) => page.slice(0))
  );
  const pages = [];
  for (let page = 0; page < source.section.pageCount; page++) pages.push(await source.readPage(page));
  const brickBytes = (brick) =>
    pages[Math.floor(brick / 128)].subarray((brick % 128) * 512, (brick % 128) * 512 + 512);

  const records = new Uint8Array(3 * GPU_INSTANCE_RECORD_STRIDE);
  const place = (slot, asset, transform) =>
    writeGpuInstanceRecord(records, slot * GPU_INSTANCE_RECORD_STRIDE, {
      geometryRecordIndex: 10 + asset,
      geometryGeneration: 1,
      productTableSlot: 2,
      materialHandle: 1,
      flags: GPU_INSTANCE_FLAGS.Active,
      debugId: slot,
      boundsSphere: [0, 0, 0, 2],
      boundsMin: [-1, -1, -1],
      boundsMax: [1, 1, 1],
      currentObjectToWorld: transform,
      previousObjectToWorld: transform
    });
  place(0, 0, translate(0, 0, 0));
  place(1, 1, translate(3, 0, 0));
  place(2, 0, translate(40, 0, 0, 2));
  const settings = {
    baseVoxelSize: GI_WORLD_DEFAULTS.baseVoxelSize,
    levels: GI_WORLD_DEFAULTS.levels,
    logicalBricksPerAxis: GI_WORLD_DEFAULTS.logicalBricksPerAxis
  };
  const product = {
    key: "oracle",
    productTableSlot: 2,
    assetReferenceBegin: 10,
    assetCount: 2,
    openMeshSdf: async () => source
  };
  const geometryAt = (camera, previous) => ({
    origins: giClipmapOrigins(camera, settings, previous),
    settings,
    camera
  });

  const world = new GiSdfWorld(
    device,
    { atlas: { bricks: [32, 8, 8] }, uploadBricksPerFrame: 64 },
    accounting
  );
  const assets = [
    { key: "oracle/0", section: source.section, asset: 0 },
    { key: "oracle/1", section: source.section, asset: 1 }
  ];
  const { instances } = giSdfSceneInstances(new DataView(records.buffer), 3, [
    { productTableSlot: 2, assetReferenceBegin: 10, assetCount: 2, assetIndices: [0, 1] }
  ]);
  check(instances.length === 3, "scene instances map to the oracle Product");

  /** Atlas texels, tables and grid against the CPU contract for the current residency. */
  const verify = async (geometry, label) => {
    const bindings = world.bindings();
    check(bindings !== null, `${label}: tables are published`);
    const published = [];
    for (let asset = 0; asset < 2; asset++)
      for (let mip = 0; mip < 3; mip++) {
        const slots = world.publishedSlots(`oracle/${asset}`, mip);
        if (slots !== undefined) published.push({ asset, mip, slots });
      }
    const tables = encodeGiSdfTables(assets, published, world.settings.maxLookupEntries);
    const gpuAssets = await readBuffer(device, bindings.assets, tables.assets.byteLength);
    check(sameBytes(gpuAssets, tables.assets), `${label}: asset records match the CPU encoding`);
    const gpuLookup = await readBuffer(device, bindings.lookup, tables.lookup.byteLength);
    check(
      sameBytes(gpuLookup, new Uint8Array(tables.lookup.buffer)),
      `${label}: brick lookup matches the CPU encoding`
    );
    const gpuInstances = await readBuffer(device, bindings.instances, 3 * GI_SDF_INSTANCE_RECORD_BYTES);
    check(sameBytes(gpuInstances, encodeGiSdfInstances(instances)), `${label}: instance records match`);
    const grid = buildGiSdfInstanceGrid(assets, instances, geometry, world.settings.maxGridEntries);
    check(
      sameBytes(
        await readBuffer(device, bindings.gridOffsets, grid.offsets.byteLength),
        new Uint8Array(grid.offsets.buffer)
      ),
      `${label}: grid offsets match`
    );
    check(
      sameBytes(
        await readBuffer(device, bindings.gridInstances, grid.instances.byteLength),
        new Uint8Array(grid.instances.buffer)
      ),
      `${label}: grid instances match`
    );
    const { texels, w, h } = await readAtlas(device, world);
    let bricks = 0;
    for (const { asset, mip, slots } of published) {
      const first = source.section.assets[asset].firstBrick[mip];
      for (let local = 0; local < slots.length; local++) {
        const [ox, oy, oz] = giSdfSlotTexel(world.settings.atlas, slots[local]);
        const expected = brickBytes(first + local);
        for (let z = 0; z < 8; z++)
          for (let y = 0; y < 8; y++)
            for (let x = 0; x < 8; x++)
              if (texels[((oz + z) * h + oy + y) * w + ox + x] !== expected[(z * 8 + y) * 8 + x])
                throw new Error(
                  `gi-sdf-world: ${label}: asset ${asset} mip ${mip} brick ${local} texel ${x},${y},${z} differs`
                );
        bricks++;
      }
    }
    return {
      published,
      bricks,
      flags: [0, 1].map((asset) => new DataView(tables.assets.buffer).getUint32(asset * GI_SDF_ASSET_RECORD_BYTES + 52, true) & 7)
    };
  };

  const frame = async () => {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    world.encode(command);
    command.finish();
    await command.gpuDone;
  };

  // 1. Initial plan, bounded upload over several frames; a mip appears only when complete.
  let geometry = geometryAt([0, 1, 0]);
  check(
    await world.prepare({
      products: [product],
      records: new DataView(records.buffer),
      recordCount: 3,
      geometry
    }),
    "first prepare plans"
  );
  check(
    !(await world.prepare({
      products: [product],
      records: new DataView(records.buffer),
      recordCount: 3,
      geometry
    })),
    "a pending plan blocks the next prepare"
  );
  await frame();
  const first = world.evidence();
  check(first.pendingUploadBricks > 0, "the 64-brick frame budget leaves work for later frames");
  const partial = await verify(geometry, "partial upload");
  let frames = 1;
  while (world.evidence().pendingUploadBricks > 0) {
    await frame();
    frames++;
    check(frames < 200, "uploads drain");
  }
  await frame();
  const full = await verify(geometry, "complete upload");
  check(full.bricks === world.evidence().residentBricks, "every resident brick is published once uploaded");
  check(partial.bricks < full.bricks, "the partial publication withheld incomplete mips");
  check(full.flags[0] === 7 && full.flags[1] === 7, "both assets have every mip usable near the camera");

  // 2. Move the window far away: fine mips of the near assets leave, slots are reused, contents stay exact.
  geometry = geometryAt([120, 1, 0], geometry.origins);
  check(
    await world.prepare({
      products: [product],
      records: new DataView(records.buffer),
      recordCount: 3,
      geometry
    }),
    "moved prepare plans"
  );
  for (
    let i = 0;
    i < 100 && (world.hasPreparedPlan || world.evidence().pendingUploadBricks > 0 || i === 0);
    i++
  )
    await frame();
  await frame();
  const moved = await verify(geometry, "moved window");
  check(world.evidence().evictedMips > 0, "the move evicted fine mips");
  check(moved.flags[0] !== 7, "far assets lost their fine mips");

  // 3. Capacity refusal keeps whole coarse mips and reports the rest as missing.
  const small = new GiSdfWorld(device, { atlas: { bricks: [32, 1, 1] } }, accounting);
  check(
    await small.prepare({
      products: [product],
      records: new DataView(records.buffer),
      recordCount: 3,
      geometry: geometryAt([0, 1, 0])
    }),
    "small prepare plans"
  );
  const smallCommand = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  small.encode(smallCommand);
  smallCommand.finish();
  await smallCommand.gpuDone;
  const smallEvidence = small.evidence();
  check(
    smallEvidence.missingMips > 0 && smallEvidence.residentBricks <= 32,
    "over-capacity mips are missing, never partial"
  );

  // 4. Model content store (browser: cooked-asset Dedicated Worker) copies a Web SDF before
  //    releasing its non-replayable producer.
  // A real one-asset Web Product is the non-replayable producer (as the Worker provider is).
  const producer = await cookWasmGeometryProductRevisionV1(
    module,
    encodeWebCanonicalGeometryV1([cube(1)]),
    encodeWebGeometryCookRecipeV1(),
    {
      producerId: "gi-sdf-oracle",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  const built = await producer.buildMeshSdf({ maxInstanceScales: [1] });
  const oneAsset = meshSdfSourceFromPagesV1(
    built.sectionBytes,
    1,
    built.pages.map((page) => page.slice(0))
  );
  let producerReleased = false;
  let resolveSdf;
  const pendingSdf = new Promise((resolve) => (resolveSdf = resolve));
  const webSource = {
    descriptor: producer.product,
    readPage: (pageId) => producer.readPage(pageId),
    openMeshSdf: () => pendingSdf,
    release() {
      producerReleased = true;
      producer.release();
    }
  };
  const content = new ReusableGeometryProducts(
    {
      async *revisions() {
        yield webSource;
      }
    },
    new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 4 * 1024 * 1024 })
  );
  const reader = content.acquire();
  const lease = (await reader.revisions()[Symbol.asyncIterator]().next()).value;
  await new Promise((resolve) => setTimeout(resolve, 30));
  check(!producerReleased, "the producer stays alive while its SDF is pending");
  resolveSdf(oneAsset);
  await content.settled;
  check(producerReleased, "the producer is released once its SDF is copied");
  const copy = await lease.openMeshSdf();
  check(
    copy !== null && copy.section.brickCount === oneAsset.section.brickCount,
    "the lease serves the copied SDF"
  );
  check(sameBytes(await copy.readPage(0), await oneAsset.readPage(0)), "copied pages are identical");
  check(content.meshSdfBytes === oneAsset.section.brickCount * 512, "the store accounts the copy");
  lease.release();
  reader.release();
  content.release();

  // 5. Retirement returns every accounted byte.
  const evidence = world.evidence();
  await Promise.all([world.retire(), small.retire()]);
  await device.queue.onSubmittedWorkDone();
  const remaining = Object.values(accounting.snapshot().owners["GI/sdf"] ?? {}).reduce(
    (sum, bytes) => sum + bytes,
    0
  );
  check(remaining === 0, `GI/sdf releases its atlas and buffers (${remaining} B left)`);
  return {
    frames,
    residentBricks: evidence.residentBricks,
    uploadedBricks: evidence.uploadedBricks,
    evictedMips: evidence.evictedMips,
    lookupEntries: evidence.lookupEntries,
    gridEntries: evidence.gridEntries,
    smallMissingMips: smallEvidence.missingMips,
    partialBricks: partial.bricks,
    publishedBricks: full.bricks
  };
}
