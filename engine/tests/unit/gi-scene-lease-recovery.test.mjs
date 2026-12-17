import assert from "node:assert/strict";
import test from "node:test";
import { GiSceneLease } from "../../.test-dist/render/gi/GiSceneLease.js";
import { GiWorldSdf, giPairProductsWithLeases } from "../../.test-dist/render/gi/GiWorldSdf.js";
import { GiSurfaceCache } from "../../.test-dist/render/gi/GiSurfaceCache.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { GI_WORLD_SDF_PAGE_UNKNOWN } from "../../.test-dist/shaders/gi/gi_world_sdf.js";
import { giSurfaceCacheOwnerWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache.js";

function installWebGpuGlobals() {
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  globalThis.GPUShaderStage ??= {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };
}

function createMockDevice(customLimits = {}) {
  installWebGpuGlobals();
  const buffers = [];
  const textures = [];
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 4,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      ...customLimits,
    },
    queue: {
      writeBuffer: () => {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: (desc) => {
      const b = { label: desc.label ?? "", size: desc.size, usage: desc.usage, destroyed: false, destroy() { this.destroyed = true; } };
      buffers.push(b);
      return b;
    },
    createTexture: (desc) => {
      const t = {
        label: desc.label ?? "",
        size: desc.size,
        destroyed: false,
        createView: () => ({}),
        destroy() { this.destroyed = true; },
      };
      textures.push(t);
      return t;
    },
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createComputePipelineAsync: async (desc) => ({
      label: desc.label,
      getBindGroupLayout: () => ({}),
    }),
  };
  return { device, buffers, textures };
}

function createMockCommand() {
  const submissions = [];
  return {
    observeSubmission(obs) {
      submissions.push(obs);
    },
    beginComputePass() {
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        dispatchWorkgroupsIndirect() {},
        end() {},
      };
    },
    clearBuffer() {},
    copyBufferToBuffer() {},
    flushSubmitted() {
      for (const s of submissions) s.submitted?.(Promise.resolve());
    },
  };
}

test("GiSceneLease tryBuild never deadlocks pending.building on transient candidate-state or retirement races", () => {
  const requeued = [];
  let available = false;
  let throwOnRetain = false;
  let released = 0;
  const fakeProduct = {
    publicationActive: true,
    productTableSlot: 1,
    productGeneration: 1,
    queryPagesAvailable: () => available,
    retainQueryGeometry: () => {
      if (throwOnRetain) {
        available = false;
        throw new Error("Query pages require a committed publication or its exact open command");
      }
      return {
        productTableSlot: 1,
        productGeneration: 1,
        metadataByteLength: 0,
        cut: { assets: [], clusters: [] },
        release: () => {
          released++;
        },
      };
    },
  };
  const fakeStreaming = {
    requestQueryCut: (_product, cut, _now, _set, force) => {
      requeued.push({ cut, force });
      return 1;
    },
  };
  const lease = new GiSceneLease({}, {}, undefined, () => fakeStreaming);
  const pending = {
    tier: "coarse",
    reason: "refresh",
    window: { center: [0, 0, 0], half: 63 },
    queryBytes: 64 * 1024 * 1024,
    fineErrorIndex: 0,
    source: { count: 10, destroy: () => {} },
    products: [fakeProduct],
    sets: [{ product: fakeProduct, set: { retire: () => {} } }],
    cuts: [{ pages: [0, 1], assets: [], clusters: [], primitiveCount: 10 }],
    selectedErrors: [0.25],
    requested: [true],
    building: false,
    abandoned: false,
  };
  lease.pending = pending;

  lease.tryBuild(pending);
  assert.equal(pending.building, false);
  assert.equal(lease.pending, pending);
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].force, true);

  available = true;
  throwOnRetain = true;
  lease.tryBuild(pending);
  assert.equal(pending.building, false);
  assert.equal(lease.error, undefined);
  assert.equal(released, 0);
});

test("C3 counterexample 1: same GiWorldSdf owner transitions 65535 -> 65536 -> 65537 -> smaller domain without stale borrowing and recovers readiness", async () => {
  const { device } = createMockDevice();
  const worldSdf = await GiWorldSdf.create(device);
  await new Promise((r) => setTimeout(r, 10));

  const prod = {
    publicationActive: true,
    productTableSlot: 3,
    productGeneration: 7,
    openMeshSdf: async () => null,
  };
  const leaseEntry = {
    productTableSlot: 3,
    productGeneration: 7,
    assetReferenceBegin: 0,
    cut: { assets: [{ active: true }] },
  };
  const makeGen = (serial, count) => ({
    serial,
    tier: "fine",
    domain: { low: [-50, -50, -50], high: [50, 50, 50] },
    source: { count, currentContentRevision: serial },
    transforms: {},
    query: {
      ensureTopLevelBuilt: () => {},
      topLevelCandidates: { top: {}, limits: {}, instances: {}, transforms: {} },
    },
    leases: [leaseEntry],
    products: [prod],
  });

  // 1. 65,535 instances: build async directory, then compose -> ready === true!
  const cmd1 = createMockCommand();
  worldSdf.compose(cmd1, makeGen(1, 65535), [prod], [0, 0, 0]);
  await new Promise((r) => setTimeout(r, 10));
  worldSdf.compose(cmd1, makeGen(1, 65535), [prod], [0, 0, 0]);
  assert.equal(worldSdf.currentInstanceOverflow, false);
  assert.equal(worldSdf.ready, true);
  assert.ok(worldSdf.tilesComposed > 0);
  assert.ok(worldSdf.diagnostics.fineMirrorComposed > 0);

  // 2. 65,536 instances (exact capacity boundary): still valid and ready!
  worldSdf.compose(cmd1, makeGen(2, 65536), [prod], [0, 0, 0]);
  assert.equal(worldSdf.currentInstanceOverflow, false);
  assert.equal(worldSdf.ready, true);

  // 3. 65,537 instances (overflow): refuses composition AND clears live tables so 0 prior-generation tiles remain readable!
  worldSdf.compose(cmd1, makeGen(3, 65537), [prod], [0, 0, 0]);
  worldSdf.compose(cmd1, makeGen(3, 65537), [prod], [0, 0, 0]); // repeated frame on same serial counts once
  assert.equal(worldSdf.currentInstanceOverflow, true);
  assert.equal(worldSdf.instanceOverflowGenerations, 1);
  assert.equal(worldSdf.ready, false, "overflowing generation must not report ready or borrow old tiles");
  assert.equal(worldSdf.tilesComposed, 0);
  assert.equal(worldSdf.diagnostics.fineMirrorComposed, 0);
  assert.equal(worldSdf.diagnostics.coarseMirrorComposed, 0);
  assert.equal(worldSdf.fineTableLocal[0], GI_WORLD_SDF_PAGE_UNKNOWN);

  // 4. Shrink back to smaller domain (e.g. 512 instances): same owner recovers readiness cleanly!
  worldSdf.compose(cmd1, makeGen(4, 512), [prod], [0, 0, 0]);
  await new Promise((r) => setTimeout(r, 10));
  worldSdf.compose(cmd1, makeGen(4, 512), [prod], [0, 0, 0]);
  assert.equal(worldSdf.currentInstanceOverflow, false);
  assert.equal(worldSdf.instanceOverflowGenerations, 1);
  assert.equal(worldSdf.ready, true, "same owner must recover readiness once count <= 65536");
  assert.ok(worldSdf.tilesComposed > 0);

  await worldSdf.retire();
});

test("C3 counterexample 2: same-length product reordering pairs by identity and late/cancelled async directory completion never overwrites newer generation", async () => {
  const prodA = {
    publicationActive: true,
    productTableSlot: 10,
    productGeneration: 2,
    openMeshSdf: async () => null,
  };
  const prodB = {
    publicationActive: true,
    productTableSlot: 20,
    productGeneration: 5,
    openMeshSdf: async () => null,
  };
  const leaseA = { productTableSlot: 10, productGeneration: 2, assetReferenceBegin: 0, cut: { assets: [] } };
  const leaseB = { productTableSlot: 20, productGeneration: 5, assetReferenceBegin: 0, cut: { assets: [] } };
  const fakeGen = { leases: [leaseA, leaseB] };

  // Reordered incoming products [prodB, prodA] still pair leaseA->prodA and leaseB->prodB by identity!
  const paired = giPairProductsWithLeases(fakeGen, [prodB, prodA]);
  assert.ok(paired !== null);
  assert.equal(paired[0].product, prodA);
  assert.equal(paired[0].lease, leaseA);
  assert.equal(paired[1].product, prodB);
  assert.equal(paired[1].lease, leaseB);

  // Stale generation mismatch returns null rather than pairing wrong product by index.
  const prodBNewGen = { ...prodB, productGeneration: 6 };
  assert.equal(giPairProductsWithLeases(fakeGen, [prodA, prodBNewGen]), null);

  // Interleaved async cancellation: Gen 1's slow openMeshSdf resolves AFTER Gen 2 is already observed.
  const { device } = createMockDevice();
  const worldSdf = await GiWorldSdf.create(device);
  await new Promise((r) => setTimeout(r, 10));

  let resolveSlowGen1;
  let gen1Aborted = false;
  const slowProd1 = {
    publicationActive: true,
    productTableSlot: 1,
    productGeneration: 1,
    openMeshSdf: (signal) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          gen1Aborted = true;
        });
        resolveSlowGen1 = () => resolve(null);
      }),
  };
  const fastProd2 = {
    publicationActive: true,
    productTableSlot: 2,
    productGeneration: 1,
    openMeshSdf: async () => null,
  };
  const makeGenFor = (serial, p) => ({
    serial,
    tier: "fine",
    domain: { low: [-10, -10, -10], high: [10, 10, 10] },
    source: { count: 8, currentContentRevision: serial },
    transforms: {},
    query: {
      ensureTopLevelBuilt: () => {},
      topLevelCandidates: { top: {}, limits: {}, instances: {}, transforms: {} },
    },
    leases: [{ productTableSlot: p.productTableSlot, productGeneration: p.productGeneration, assetReferenceBegin: 0, cut: { assets: [{ active: true }] } }],
    products: [p],
  });

  const cmd = createMockCommand();
  worldSdf.compose(cmd, makeGenFor(1, slowProd1), [slowProd1], [0, 0, 0]);
  // Gen 2 arrives while Gen 1 is still awaiting openMeshSdf -> must abort Gen 1!
  worldSdf.compose(cmd, makeGenFor(2, fastProd2), [fastProd2], [0, 0, 0]);
  assert.equal(gen1Aborted, true, "superseded async directory build must abort immediately");

  // Resolve Gen 1 late, then pump Gen 2 -> Gen 1 must NOT become directoryGeneration!
  resolveSlowGen1();
  await new Promise((r) => setTimeout(r, 10));
  worldSdf.compose(cmd, makeGenFor(2, fastProd2), [fastProd2], [0, 0, 0]);
  await new Promise((r) => setTimeout(r, 10));
  worldSdf.compose(cmd, makeGenFor(2, fastProd2), [fastProd2], [0, 0, 0]);
  assert.equal(worldSdf.directoryGeneration, 2);
  assert.equal(worldSdf.ready, true);

  await worldSdf.retire();
});

test("C3 counterexample 3: insufficient device binding capacity fails cleanly before allocating any buffers or textures", async () => {
  const lowBuf = createMockDevice({ maxStorageBuffersPerShaderStage: 4 });
  assert.throws(() => new GiSceneLease(lowBuf.device, {}, undefined, () => undefined), /maxStorageBuffersPerShaderStage/);
  assert.equal(lowBuf.buffers.length, 0);

  await assert.rejects(() => GiWorldSdf.create(lowBuf.device), /maxStorageBuffersPerShaderStage/);
  assert.equal(lowBuf.buffers.length, 0);
  assert.equal(lowBuf.textures.length, 0);

  const lowTex = createMockDevice({ maxStorageBuffersPerShaderStage: 12, maxStorageTexturesPerShaderStage: 1 });
  await assert.rejects(() => GiWorldSdf.create(lowTex.device), /maxStorageTexturesPerShaderStage/);
  assert.equal(lowTex.buffers.length, 0);
  assert.equal(lowTex.textures.length, 0);

  const lowSurf = createMockDevice({ maxStorageBuffersPerShaderStage: 8 });
  await assert.rejects(() => GiSurfaceCache.create(lowSurf.device), /maxStorageBuffersPerShaderStage >= 14/);
  assert.equal(lowSurf.buffers.length, 0);

  const lowMat = createMockDevice({ maxStorageBuffersPerShaderStage: 5 });
  await assert.rejects(
    () => GiSceneMaterials.create(lowMat.device, { publication: { materialSlotCount: 1 }, release() {} }, [], 64, 1024 * 1024),
    /maxStorageBuffersPerShaderStage >= 6/
  );
  assert.equal(lowMat.buffers.length, 0);
});

test("GiSurfaceCache decay grants 48-frame grace to newly discovered moving-camera cells", () => {
  const wgsl = giSurfaceCacheOwnerWgsl(true);
  assert.match(wgsl, /GI_SURFACE_CACHE_LIFE - 48u/);
});
