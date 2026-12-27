import assert from "node:assert/strict";
import test from "node:test";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { GpuVramGovernor } from "../../.test-dist/gpu/GpuVramGovernor.js";
import { GiSceneLease } from "../../.test-dist/render/gi/GiSceneLease.js";
import { buildSparseOpacityMicromapN3 } from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { GiWorldSdf, giPairProductsWithLeases } from "../../.test-dist/render/gi/GiWorldSdf.js";
import { GiSurfaceCache } from "../../.test-dist/render/gi/GiSurfaceCache.js";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import {
  WorldSceneQuery,
  hasActiveWorldSceneQueryConsumer
} from "../../.test-dist/render/WorldSceneQuery.js";
import { GI_WORLD_SDF_PAGE_UNKNOWN } from "../../.test-dist/shaders/gi/gi_world_sdf.js";
import { giSurfaceCacheOwnerWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {
  giCwbvh8RefractTraceCore8InlineWgsl,
  giCwbvh8RefractTraceInlineWgsl,
  GI_CWBVH8_SHADOW_TRACE_WGSL
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";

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
      const mapped = desc.mappedAtCreation ? new ArrayBuffer(desc.size) : null;
      const b = { label: desc.label ?? "", size: desc.size, usage: desc.usage, destroyed: false, getMappedRange: () => mapped, unmap() {}, destroy() { this.destroyed = true; } };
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
    flushSubmitted(fence = Promise.resolve()) {
      for (const s of submissions) s.submitted?.(fence);
    },
  };
}

test("World lease trusts exact ordinal/product/lifetime source proof when journal lacks a narrow hint", () => {
  const {device}=createMockDevice();
  const scene={queryBindingsReadable:()=>true};
  const product={publicationActive:true,productTableSlot:3,productGeneration:4};
  const world={}; const input={world,products:[product],window:{center:[0,0,0],half:10},trailingTransactions:false};
  const make=(accept)=>{
    const lease=new GiSceneLease(device,scene,undefined,()=>undefined);
    let valid=false,refreshes=0,tlases=0,begins=0;const proofs=[];
    const source={isCurrent:()=>valid,deltaFor:()=>null,refreshInPlace:(_,proof)=>{proofs.push(proof);if(accept&&proof){valid=true;return true}return false}};
    lease.current={serial:1,tier:"fine",domain:{low:[-64,-64,-64],high:[64,64,64]},source,transforms:{refresh:()=>{refreshes++}},query:{leasesValid:true,refreshInstanceSource:()=>{tlases++}},products:[product],leases:[{productTableSlot:3,productGeneration:4}]};
    lease.begin=()=>{begins++};
    return {lease,proofs,why:()=>({valid,refreshes,tlases,begins})};
  };
  const exact=make(true);exact.lease.frame(createMockCommand(),1,input);
  assert.deepEqual(exact.proofs,[true]);assert.deepEqual(exact.why(),{valid:true,refreshes:1,tlases:1,begins:0});
  const changed=make(false);changed.lease.frame(createMockCommand(),1,input);
  assert.deepEqual(changed.proofs,[true]);assert.deepEqual(changed.why(),{valid:false,refreshes:0,tlases:0,begins:1});
  const invalid=make(true);invalid.lease.current.query.leasesValid=false;invalid.lease.frame(createMockCommand(),1,input);
  assert.deepEqual(invalid.proofs,[]);assert.deepEqual(invalid.why(),{valid:false,refreshes:0,tlases:0,begins:1});
  const trailing=make(true);trailing.lease.frame(createMockCommand(),1,{...input,trailingTransactions:true});
  assert.deepEqual(trailing.proofs,[]);assert.deepEqual(trailing.why(),{valid:false,refreshes:0,tlases:0,begins:0});
});

test("stale published world generation preserves bounded budget retry ladder until the actual target changes", () => {
  const {device}=createMockDevice();
  const scene={queryBindingsReadable:()=>true};
  const product={publicationActive:true,productTableSlot:3,productGeneration:4};
  const input={world:{},products:[product],window:{center:[0,0,0],half:10},trailingTransactions:false};
  const lease=new GiSceneLease(device,scene,undefined,()=>undefined);
  lease.current={
    serial:1,tier:"coarse",domain:{low:[-64,-64,-64],high:[64,64,64]},
    source:{isCurrent:()=>false,refreshInPlace:()=>false},query:{leasesValid:true},
    products:[product],leases:[{productTableSlot:3,productGeneration:4}]
  };
  const attempts=[];
  lease.begin=(_command,_input,tier,reason,bytes)=>{
    attempts.push({tier,reason,step:lease.fineErrorIndex});
    const pending={
      tier,reason,window:input.window,queryBytes:bytes,fineErrorIndex:lease.fineErrorIndex,
      source:{count:1,destroy(){}},products:[product],
      sets:[{product,set:{retire(){}}}],
      cuts:[{pages:[0],assets:[],clusters:[],primitiveCount:bytes}],selectedErrors:[0],
      requested:[true],building:false,abandoned:false
    };
    lease.pending=pending;
    if(tier==="fine")lease.tryBuild(pending); // actual aggregate budget overflow; no page admission
  };
  for(let frame=0;frame<5;frame++)lease.frame(createMockCommand(),frame,input);
  assert.deepEqual(attempts,[
    {tier:"fine",reason:"refresh",step:0},
    {tier:"fine",reason:"refresh",step:1},
    {tier:"fine",reason:"refresh",step:2},
    {tier:"fine",reason:"refresh",step:3},
    {tier:"fine",reason:"refresh",step:4}
  ]);
  assert.equal(lease.current.source.isCurrent(),false,"old generation must remain ineligible");
  assert.equal(lease.pending.budgetBlocked,true,"never publish an approximate proxy when exact budget is exhausted");
  // The pending candidate is abandoned after a real product generation change.
  lease.pending=null;product.productGeneration=5;
  lease.frame(createMockCommand(),5,input);
  assert.deepEqual(attempts.at(-1),{tier:"fine",reason:"refresh",step:0});
});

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

test("R2.01 WorldSceneQuery: zero consumer demand allocates 0 GPU resources and single owner preserves same-frame epochs + rejects stale leases", async () => {
  const { device, buffers, textures } = createMockDevice();
  device.lost = new Promise(() => {});

  // 1. No active consumers -> demand helper is strictly false (0 allocation contract).
  assert.equal(
    hasActiveWorldSceneQueryConsumer({
      gi: false,
      shadows: false,
      glass: false,
      fog: false,
      reflections: false,
      profile: "quality"
    }),
    false
  );
  assert.equal(
    hasActiveWorldSceneQueryConsumer({
      gi: false,
      shadows: false,
      glass: true,
      fog: false,
      reflections: false,
      profile: "quality"
    }),
    true
  );

  // 2. Constructing WorldSceneQuery and encoding with empty products allocates 0 buffers/textures
  //    and reports explicit unreadyReason (never ready / never forged escape).
  const accounting = new ResourceAccounting();
  const graphics = {
    device,
    gpu_scene: {
      queryBindingsReadable: () => true,
      effectiveContentRevision: () => 1,
      changesSince: () => ({ kind: "ok", fromRevision: 1, toRevision: 1, entries: [] })
    },
    resource_accounting: accounting,
    vram_governor: new GpuVramGovernor(accounting),
    texture_residency: { virtualTextures: null }
  };
  const wq = new WorldSceneQuery(graphics, () => undefined);
  const cmd0 = createMockCommand();
  const snapEmpty = wq.encodeFrame(cmd0, {
    runtime: { instanceHandle: {}, nativeMaterials: null, swOmmBySlot: null },
    products: [],
    cameraPosition: [0, 0, 0],
    trailingTransactions: false,
    demand: { gi: false, shadows: false, glass: true, fog: false, reflections: false, profile: "quality" }
  });
  assert.equal(snapEmpty.ready, false);
  assert.equal(snapEmpty.inlineReady, false);
  assert.equal(snapEmpty.inlineQuery, null);
  assert.equal(snapEmpty.unreadyReason, "uninitialized");
  assert.equal(buffers.length, 0, "Zero products must allocate 0 GPU buffers");
  assert.equal(textures.length, 0, "Zero products must allocate 0 GPU textures");

  // 3. Inject a live generation & verify same-frame snapshot consistency, GI OFF -> ON reuse,
  //    and negative controls (invalid lease -> stale-epoch, canEncodeCoreMeta=false -> no-inline-cache).
  let leasesValid = true;
  let coreMetaFits = true;
  let ensureTopCalls = 0;
  let setShadowCalls = [];
  const opticsBufA = device.createBuffer({ label: "opticsA", size: 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const fakeQuery = {
    byteLength: 4096,
    shadowInlineReady: true,
    get leasesValid() { return leasesValid; },
    addressEpoch: 0x12345678,
    hasTransparentShadowCasters: true,
    hasAlphaOmmShadowCasters: false,
    standaloneTraceReady: false,
    ensureStandaloneTrace: () => Promise.resolve(),
    canEncodeCoreMeta: () => coreMetaFits,
    invalidateTopLevel: () => {},
    ensureTopLevelBuilt: () => { ensureTopCalls++; },
    setShadowResources: (opts) => { setShadowCalls.push(opts); },
    retire: async () => {}
  };
  const fakeGen = {
    serial: 7,
    tier: "fine",
    domain: { low: [-63, -63, -63], high: [63, 63, 63] },
    support:{scope:"partial-exact-assets",exactAssetCount:1,omittedAssetCount:2,unrepresentedAssetCount:0,missingSubtreeCount:2,unmatchedInstanceCount:0,selectionDomain:{low:[-63,-63,-63],high:[63,63,63]}},
    source: {
      count: 4,
      pendingInstanceCount:0,
      currentContentRevision: 11,
      physicalSlots: new Uint32Array([1, 2, 3, 4]),
      geometryKeys: new Uint32Array(12),
      isCurrent: () => true,
      destroy: () => {}
    },
    transforms: { encode: () => {}, destroy: () => {} },
    query: fakeQuery,
    leases: [{ valid: true, productTableSlot: 1, productGeneration: 3, assetReferenceBegin: 0, release: () => {} }],
    products: [{ publicationActive: true, productTableSlot: 1, productGeneration: 3 }]
  };
  wq.lease = {
    generation: fakeGen,
    qualifiesGeneration:(_command,products)=>leasesValid && products.length===fakeGen.products.length && products.every((p,i)=>p===fakeGen.products[i]),
    predictedInlineCache: true,
    setNeedStandaloneTrace: () => {},
    frame: () => {},
    observe: () => {},
    retire: async () => {}
  };

  // GI OFF, Glass ON: single snapshot must publish aligned geometry/optics/addresses epochs!
  const cmd1 = createMockCommand();
  const runtime1 = {
    instanceHandle: {},
    nativeMaterials: {
      hasMask: false,
      identity: 42,
      revision: 9,
      opticsRevision:9,
      queryMaterialRevision:9,
      giContentRevision: 9,
      retainGiResources: () => ({ valid: true, isCurrent: () => true, release: () => {}, publication: { materialSlotCount: 1 } }),
      buildGiMaterialSources: () => [],
      publication: {
        ommWordsBuffer: null,
        shadowOpticsBuffer: opticsBufA,
        hasTransparentShadowOptics: true
      }
    },
    swOmmBySlot: null
  };
  const snapGlass = wq.encodeFrame(cmd1, {
    runtime: runtime1,
    products: fakeGen.products,
    cameraPosition: [0, 0, 0],
    trailingTransactions: false,
    demand: { gi: false, shadows: false, glass: true, fog: false, reflections: false, profile: "quality" }
  });
  assert.equal(snapGlass.ready, true);
  assert.equal(snapGlass.support.scope,"partial-exact-assets","execution readiness is not complete coverage");
  assert.equal(snapGlass.support.omittedAssetCount,2);
  assert.equal(snapGlass.inlineReady, true);
  assert.equal(snapGlass.inlineQuery, fakeQuery);
  assert.equal(snapGlass.epochsConsistent, true);
  assert.equal(snapGlass.unreadyReason, "none");
  assert.equal(snapGlass.epochs.leaseSerial, 7);
  assert.equal(snapGlass.epochs.geometryRevision, 11);
  assert.equal(snapGlass.epochs.addressEpoch, 0x12345678);
  assert.equal(snapGlass.epochs.opticsIdentity, 42);
  assert.equal(snapGlass.epochs.opticsRevision, 9);
  assert.equal(ensureTopCalls, 1);

  // Second view on SAME command reuses exact frozen snapshot without re-encoding TLAS!
  const snapSameCmd = wq.encodeFrame(cmd1, {
    runtime: runtime1,
    products: fakeGen.products,
    cameraPosition: [1, 0, 0],
    trailingTransactions: false,
    demand: { gi: false, shadows: false, glass: true, fog: false, reflections: false, profile: "quality" }
  });
  assert.equal(snapSameCmd, snapGlass);
  assert.equal(ensureTopCalls, 1);
  cmd1.flushSubmitted();

  // Negative control A: Core8 arena over budget -> inlineQuery MUST be null with unreadyReason="no-inline-cache".
  coreMetaFits = false;
  const cmd2 = createMockCommand();
  const snapNoMeta = wq.encodeFrame(cmd2, {
    runtime: runtime1,
    products: fakeGen.products,
    cameraPosition: [0, 0, 0],
    trailingTransactions: false,
    demand: { gi: false, shadows: true, glass: true, fog: false, reflections: false, profile: "quality" }
  });
  assert.equal(snapNoMeta.ready, true);
  assert.equal(snapNoMeta.inlineReady, false);
  assert.equal(snapNoMeta.inlineQuery, null);
  assert.equal(snapNoMeta.unreadyReason, "no-inline-cache");
  cmd2.flushSubmitted();
  coreMetaFits = true;

  // Actual stamped OMM source still needs ordinal publication before inline cache exists.
  const omm = buildSparseOpacityMicromapN3({indices:new Uint16Array([0,1,2]),uvs:new Float32Array([0,0,1,0,0,1]),alphaSource:{width:2,height:2,data:new Uint8Array([0,0,255,255]),stride:1},alphaCutoff:.5,isAlphaTested:true});
  assert.ok(omm.packedWords.length > 0);
  fakeGen.source.geometryKeys.set([1,3,0],0);
  runtime1.swOmmBySlot = new Map([[1,{...omm,binding:{productTableSlot:1,productGeneration:3,geometryIndex:0}}]]);
  fakeQuery.shadowInlineReady = false;
  const noInline = createMockCommand();
  const snapNoInline = wq.encodeFrame(noInline,{runtime:runtime1,products:fakeGen.products,cameraPosition:[0,0,0],trailingTransactions:false,demand:{gi:false,shadows:true,glass:true,fog:false,reflections:false,profile:"quality"}});
  assert.equal(snapNoInline.ready,true);assert.equal(snapNoInline.inlineReady,false);assert.equal(snapNoInline.unreadyReason,"no-inline-cache");
  assert.equal(snapNoInline.qualificationFailure,"inline-cache-unavailable");assert.equal(snapNoInline.epochs.ommSerial,fakeGen.serial);assert.ok(setShadowCalls.at(-1).ommWords?.getMappedRange()?.byteLength > 0,"same-generation actual remapped table was not published");
  const ommPublished = setShadowCalls.at(-1).ommWords;noInline.flushSubmitted();
  fakeQuery.shadowInlineReady = true;
  const inline = createMockCommand();
  const snapInline = wq.encodeFrame(inline,{runtime:runtime1,products:fakeGen.products,cameraPosition:[0,0,0],trailingTransactions:false,demand:{gi:false,shadows:true,glass:true,fog:false,reflections:false,profile:"quality"}});
  assert.equal(snapInline.inlineReady,true);assert.equal(setShadowCalls.at(-1).ommWords,ommPublished);inline.flushSubmitted();

  // Partial exact subtrees may execute (above), but whole unrepresented,
  // unmatched or pending geometry must never escape to ordinary consumers.
  for(const [owner,key] of [[fakeGen.support,"unrepresentedAssetCount"],
    [fakeGen.support,"unmatchedInstanceCount"],[fakeGen.source,"pendingInstanceCount"]]){
    owner[key]=1;
    const blocked=createMockCommand();
    const snapBlocked=wq.encodeFrame(blocked,{runtime:runtime1,products:fakeGen.products,
      cameraPosition:[0,0,0],trailingTransactions:false,
      demand:{gi:true,shadows:true,glass:true,fog:false,reflections:true,profile:"quality"}});
    assert.equal(snapBlocked.ready,false);assert.equal(snapBlocked.inlineReady,false);
    assert.equal(snapBlocked.query,null);assert.equal(snapBlocked.inlineQuery,null);
    assert.equal(snapBlocked.qualificationFailure,"geometry-support-incomplete");
    assert.equal(snapBlocked.support[key],1);assert.equal(wq.activeInlineQuery,null);
    blocked.flushSubmitted();
    owner[key]=0;
    const recovered=createMockCommand();
    const snapRecovered=wq.encodeFrame(recovered,{runtime:runtime1,products:fakeGen.products,
      cameraPosition:[0,0,0],trailingTransactions:false,
      demand:{gi:false,shadows:true,glass:true,fog:false,reflections:false,profile:"quality"}});
    assert.equal(snapRecovered.ready,true);assert.equal(snapRecovered.inlineQuery,fakeQuery);
    recovered.flushSubmitted();
  }

  // Negative control B: Page/product swap invalidates lease -> MUST reject stale generation immediately!
  leasesValid = false;
  const cmd3 = createMockCommand();
  const snapStale = wq.encodeFrame(cmd3, {
    runtime: runtime1,
    products: fakeGen.products,
    cameraPosition: [0, 0, 0],
    trailingTransactions: false,
    demand: { gi: true, shadows: true, glass: true, fog: true, reflections: true, profile: "quality" }
  });
  assert.equal(snapStale.ready, false);
  assert.equal(snapStale.inlineReady, false);
  assert.equal(snapStale.query, null);
  assert.equal(snapStale.inlineQuery, null);
  assert.equal(snapStale.unreadyReason, "stale-epoch");
  assert.equal(snapStale.qualificationFailure, "lease-invalid");
  assert.equal(snapStale.epochsConsistent, false);
  cmd3.flushSubmitted();

  await wq.releaseWorld(Promise.resolve());
  assert.equal(wq.retired, true);
  assert.equal(wq.byteLength, 0);
});

test("R2.01 Core8 prepareCoreMeta copies updated optics/omm on in-place epoch bump while preserving static triOrig/triNormals", () => {
  const { device } = createMockDevice();
  const makeBuf = (label, size) => device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  const top = makeBuf("top", 64);
  const inst = makeBuf("inst", 64);
  const snap = makeBuf("snap", 64);
  const recs = makeBuf("recs", 64);
  const optics = makeBuf("optics", 48);
  const omm = makeBuf("omm", 16);
  const bank0 = makeBuf("bank0", 64);
  const directories = makeBuf("directories", 64);
  const physToOrd = makeBuf("physToOrd", 16);
  const arena = makeBuf("arena", 4096);

  const query = Object.assign(Object.create(GiSceneQuery.prototype), {
    device,
    maximumBytes: 1024 * 1024,
    buffers: [],
    top,
    instanceCwbvh: inst,
    source: { sourceSnapshot: snap, records: recs, count: 1 },
    leases: [{ banks: [bank0] }],
    directories,
    clusterHeadersEnabled: true,
    clusterHeaderWordOffset: 0,
    outerClusterCount: 1,
    physToOrdinal: physToOrd,
    physToOrdinalCount: 4,
    emptyShadowOptics: optics,
    empty: omm,
    shadowOpticsBuffer: optics,
    shadowOmmWords: omm,
    shadowOpticsEpochValue: 1,
    shadowOmmEpochValue: 1,
    coreMetaSnapshots: [],
    coreMetaRevision: 1,
    coreMetaCommand: null,
    observe: () => {},
    ensureTopLevelBuilt: () => {},
    allocate: () => arena,
    releaseAfterFence: () => {}
  });

  const copies = [];
  const makeCmd = () => {
    const cmd = createMockCommand();
    cmd.copyBufferToBuffer = (src, _so, _dst, _do, size) => {
      copies.push({ label: src.label, size });
    };
    return cmd;
  };

  // Frame 1 (firstUse): copies all 9 segments.
  const cmd1 = makeCmd();
  const s1 = query.prepareCoreMeta(cmd1);
  assert.ok(s1 !== null);
  assert.equal(copies.length, 9);
  cmd1.flushSubmitted();

  // Frame 2 (same revision & same optics/omm epochs): 0 copies!
  copies.length = 0;
  const cmd2 = makeCmd();
  query.prepareCoreMeta(cmd2);
  assert.equal(copies.length, 0);
  cmd2.flushSubmitted();

  // Frame 3 (in-place optics content update on SAME GPUBuffer reference -> opticsEpoch increments):
  // MUST copy ONLY optics (never re-copy static triOrig/triNormals/physToOrdinal!).
  copies.length = 0;
  query.setShadowResources({ optics, ommWords: omm, opticsEpoch: 2, ommEpoch: 1 });
  const cmd3 = makeCmd();
  query.prepareCoreMeta(cmd3);
  assert.deepEqual(copies.map((c) => c.label), ["optics"]);
  cmd3.flushSubmitted();

  // Frame 4 (in-place OMM content update on SAME GPUBuffer reference -> ommEpoch increments):
  // MUST copy ONLY omm!
  copies.length = 0;
  query.setShadowResources({ optics, ommWords: omm, opticsEpoch: 2, ommEpoch: 2 });
  const cmd4 = makeCmd();
  query.prepareCoreMeta(cmd4);
  assert.deepEqual(copies.map((c) => c.label), ["omm"]);
  cmd4.flushSubmitted();
});

function coreMetaGenerationFixture() {
  const { device } = createMockDevice({ maxBufferSize: 1024 * 1024 });
  const make = (label, size = 16) => ({ ...device.createBuffer({ label, size, usage: 0 }), words: new Uint32Array(size / 4) });
  const optics = make("optics", 48);
  const omm = make("omm");
  const query = Object.assign(Object.create(GiSceneQuery.prototype), {
    device, maximumBytes: 1024 * 1024, buffers: [], textures: [],
    top: make("top"), instanceCwbvh: make("inst"),
    source: { sourceSnapshot: make("snapshot"), records: make("records"), count: 1 },
    leases: [{ banks: [make("bank0")] }], directories: make("directories"),
    clusterHeadersEnabled: true, clusterHeaderWordOffset: 0, outerClusterCount: 1,
    physToOrdinal: make("physToOrdinal"),
    cwbvh8Nodes: make("nodes"), cwbvh8Leaves: make("leaves"), physToOrdinalCount: 1,
    index: { primitives: 1 },
    shadowOpticsBuffer: optics, shadowOmmWords: omm, shadowOpticsEpochValue: 1, shadowOmmEpochValue: 1,
    emptyShadowOptics: make("default optics", 48), empty: make("default omm"),
    coreMetaSnapshots: [], coreMetaRevision: 1, coreMetaCommand: null,
    observe: () => {}, ensureTopLevelBuilt: () => {}, allocate: make,
    releaseAfterFence: (buffers, fence) => { void fence.then(() => buffers.forEach((buffer) => buffer.destroy())); }
  });
  device.createBindGroup = ({ entries }) => entries.map(({ resource }) => resource.buffer);
  const commands = () => {
    const command = createMockCommand();
    const copyOps = [];command.copyLabels=[];
    command.copyBufferToBuffer = (src, start, dst, offset, bytes) => {
      command.copyLabels.push(src.label);copyOps.push(() => dst.words.set(src.words.subarray(start / 4, (start + bytes) / 4), offset / 4));
    };
    command.writeOptics = (value) => copyOps.push(() => { optics.words[0] = value; });
    command.replay = () => copyOps.forEach((operation) => operation());
    return command;
  };
  return { query, optics, omm, make, commands };
}

test("R0.29 registered Core8 overrides inherit the producer epoch across submitted frames", () => {
  const { query, optics, omm, commands } = coreMetaGenerationFixture();
  const first = commands();
  first.writeOptics(41);
  query.prepareCoreMeta(first, { optics, ommWords: omm });
  first.replay();
  first.flushSubmitted();
  const second = commands();
  second.writeOptics(73);
  query.setShadowResources({ optics, ommWords: omm, opticsEpoch: 2, ommEpoch: 1 });
  const snapshot = query.prepareCoreMeta(second, { optics, ommWords: omm });
  second.replay();
  assert.equal(snapshot.arena.words[snapshot.offsets[4]], 73);
});

test("R0.29 Core8 groups prepared in one encoder retain their respective generations", async () => {
  const { query, optics, omm, commands } = coreMetaGenerationFixture();
  const command = commands();
  const shadeLayout = {};
  const shadowLayout = {};
  command.writeOptics(17);
  const oldShade = query.encodeInlineCore8ShadeGroup(command, shadeLayout, { optics, opticsEpoch: 1 });
  command.writeOptics(29);
  const newShadow = query.encodeInlineCore8ShadowGroup(command, shadowLayout, { optics, opticsEpoch: 2 });
  const oldShadow = query.encodeInlineCore8ShadowGroup(command, shadowLayout, { optics, opticsEpoch: 1 });
  command.replay();
  const opticsWord = 4 * 16 / 4;
  assert.deepEqual([oldShade[1].words[opticsWord], newShadow[3].words[opticsWord], oldShadow[3].words[opticsWord]], [17, 29, 17]);
  let complete;
  const fence = new Promise((resolve) => { complete = resolve; });
  command.flushSubmitted(fence);
  assert.equal(oldShade[1].destroyed, false);
  assert.equal(oldShade[2].destroyed, false);
  complete();
  await fence;
  assert.equal(oldShade[1].destroyed, true);
  assert.equal(oldShade[2].destroyed, true);
  assert.equal(newShadow[3].destroyed, false);
});

test("R0.29 Core8 rejects an independent override without its own epoch", () => {
  const { query, make, commands } = coreMetaGenerationFixture();
  const command = commands();
  const independent = make("independent optics", 48);
  assert.equal(query.prepareCoreMeta(command, { optics: independent }), null);
  assert.ok(query.prepareCoreMeta(command, { optics: independent, opticsEpoch: 1 }));
});

test("R2.01 CWBVH-8 shaders never forge escape on uninitialized TLAS, missing instance root, or invalid transform", () => {
  const core8Wgsl = giCwbvh8RefractTraceCore8InlineWgsl();
  assert.match(core8Wgsl.replace(/\s+/g, ""),
    /if\(leafLimit==0u\|\|leafLimit>0x80000u\|\|leafLimit\*2u\*8u>shi_core_cfg\.offsets0\.y-shi_core_cfg\.offsets0\.x\)\{returnrfr_query_without_hit\(tMaxIn,RFR_QUERY_UNRESOLVED\);/);
  assert.match(core8Wgsl, /if \(rootNode == 0xffffffffu \|\| !trValid\)\s*\{\s*unresT = min\(unresT, worldBox\.x\);/);
  assert.match(core8Wgsl, /unresT < 3\.0e38 && \(best\.status == RFR_QUERY_MISS \|\| unresT <= bitcast<f32>\(best\.key\.x\)\)/);

  const inlineWgsl = giCwbvh8RefractTraceInlineWgsl();
  assert.match(inlineWgsl, /if \(rootNode == 0xffffffffu \|\| !trValid\)\s*\{\s*unresT = min\(unresT, worldBox\.x\);/);
  assert.match(inlineWgsl, /result\.escaped = !hitFound && !truncated && !unresolvedBeforeBest;/);

  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /if \(sh_limits\.w == 0u\)/);
  assert.match(GI_CWBVH8_SHADOW_TRACE_WGSL, /if \(rootNode == 0xffffffffu \|\| !trValid\)/);
});

/** Fresh immutable optical rows do not invalidate the static Core8 geometry
 * arena. A different source handle in another submitted command is a range
 * update, not a new full arena; in the same command generations remain disjoint. */
test("Core8 same-layout immutable optics replacement copies only the changed range across submitted commands",async()=>{
  const {query,optics,omm,make,commands}=coreMetaGenerationFixture();
  optics.words[0]=41;const first=commands(),a=query.prepareCoreMeta(first);first.replay();first.flushSubmitted();
  assert.equal(a.arena.words[a.offsets[4]],41);
  const next=make("new immutable optics",48);next.words[0]=73;
  query.setShadowResources({optics:next,ommWords:omm,opticsEpoch:2,ommEpoch:1});
  const originalBudget=query.maximumBytes;query.maximumBytes=query.byteLength+96;
  assert.equal(query.canEncodeCoreMeta(next,omm),true,"preflight must admit same-layout reuse when a new full arena would exceed budget");
  query.maximumBytes=originalBudget;
  const second=commands(),b=query.prepareCoreMeta(second);
  assert.equal(b.arena,a.arena,"same layout must reuse one arena");
  assert.deepEqual(second.copyLabels,["new immutable optics"]);second.replay();assert.equal(b.arena.words[b.offsets[4]],73);
  // Another source pair handed out before submission cannot overwrite b even
  // with an identical layout; its consumer may dispatch later in this encoder.
  const other=make("independent optics",48);other.words[0]=99;
  const c=query.prepareCoreMeta(second,{optics:other,opticsEpoch:3});
  assert.notEqual(c.arena,b.arena);second.replay();assert.equal(b.arena.words[b.offsets[4]],73);assert.equal(c.arena.words[c.offsets[4]],99);
  second.flushSubmitted();
  const larger=make("larger optics",96);larger.words[0]=105;
  query.setShadowResources({optics:larger,ommWords:omm,opticsEpoch:4,ommEpoch:1});
  const third=commands(),d=query.prepareCoreMeta(third);assert.notEqual(d.arena,b.arena);assert.equal(third.copyLabels.length,9);
  third.replay();assert.equal(d.arena.words[d.offsets[4]],105);third.flushSubmitted();
});
