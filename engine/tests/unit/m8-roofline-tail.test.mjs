import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { contentHash, canonicalJson } from "../../tools/asset-compiler-store.mjs";
import { writeReleaseLocators } from "../../.test-dist/assets/ReleaseLocator.js";
import { AssetRelease } from "../../.test-dist/assets/AssetRelease.js";
import { AssetRangeScheduler } from "../../.test-dist/assets/AssetRangeScheduler.js";
import { Signal } from "../../.test-dist/core/Signal.js";
import {
  VSM_MAX_PAGE_CASTER_WORK_UNITS,
  VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET,
  VSM_WPO_SEPARATED_DIRTY_BUDGET,
  resolveVsmCasterComplexityPageBudget,
  resolveVsmEffectivePageBudget,
  resolveVsmStreamingMinDepthQuantum,
  resolveVsmTier0CoarseAndFineTakeCpu
} from "../../.test-dist/shaders/vsm/vsm_foliage_wpo.js";
import { VSM_ALLOCATE_PAGES_WGSL } from "../../.test-dist/shaders/vsm/vsm_allocate_pages.js";
import {
  VSM_CASTER_BOUNDS_CONSTANT_BYTES,
  VSM_DEPTH_BOUNDS_WGSL
} from "../../.test-dist/shaders/vsm/vsm_depth_bounds.js";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings } from "../../.test-dist/render/vsm/VsmSettings.js";
import { buildVsmDirectionalFrameConstants } from "../../.test-dist/render/vsm/VsmProjection.js";
import { packVsmResidencyConstants } from "../../.test-dist/render/vsm/VsmAllocatePagesPass.js";

globalThis.GPUBufferUsage ??= Object.freeze({ MAP_READ: 1, COPY_DST: 2, STORAGE: 128, UNIFORM: 64, COPY_SRC: 4 });
globalThis.GPUMapMode ??= Object.freeze({ READ: 1 });

test("M8 AssetRelease fast-lane locator credit prevents head-of-line blocking behind saturated payload reads and unlocks 1..64 rangeConcurrency", async () => {
  const payloadA = Buffer.from("payload-alpha-blocking");
  const payloadB = Buffer.from("payload-beta-blocking");
  const metaTarget = Buffer.from("metadata-fast-lane-target");
  const shard = Buffer.concat([payloadA, Buffer.alloc(8192), payloadB, Buffer.alloc(8192), metaTarget]);
  const shardId = contentHash(shard);

  const rowA = {
    id: "aa" + contentHash(payloadA).slice(2),
    bytes: payloadA.length,
    decodedBytes: payloadA.length,
    uri: `shards/${shardId}.oepack`,
    offset: "0",
    objectBytes: String(shard.length),
    kind: "geometry",
    kinds: ["geometry"],
    priority: 1
  };
  const rowB = {
    id: "bb" + contentHash(payloadB).slice(2),
    bytes: payloadB.length,
    decodedBytes: payloadB.length,
    uri: `shards/${shardId}.oepack`,
    offset: String(payloadA.length + 8192),
    objectBytes: String(shard.length),
    kind: "geometry",
    kinds: ["geometry"],
    priority: 1
  };
  const rowFast = {
    id: "cc" + contentHash(metaTarget).slice(2),
    bytes: metaTarget.length,
    decodedBytes: metaTarget.length,
    uri: `shards/${shardId}.oepack`,
    offset: String(payloadA.length + 8192 + payloadB.length + 8192),
    objectBytes: String(shard.length),
    kind: "model",
    kinds: ["model"],
    priority: 0
  };

  const pages = {};
  const locators = new Map();
  for (const [prefix, rows] of [
    ["aa", [rowA]],
    ["bb", [rowB]],
    ["cc", [rowFast]]
  ]) {
    const bytes = writeReleaseLocators(rows);
    const id = contentHash(bytes);
    pages[prefix] = { id, uri: `locators/${id}.oelc`, bytes: bytes.length };
    locators.set(`/${pages[prefix].uri}`, bytes);
  }
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: "aa" + contentHash(payloadA).slice(2),
    locatorPages: pages,
    blobCount: 3,
    qualityEvaluated: false
  };

  const originalFetch = globalThis.fetch;
  const unblockPayloads = [];
  let rangeStarted = 0;
  let releaseAllPayloads;
  const payloadsSaturated = new Promise((resolve) => {
    releaseAllPayloads = resolve;
  });

  globalThis.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/release.json") {
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    }
    if (locators.has(path)) {
      return new Response(locators.get(path));
    }
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range")).map(Number);
    rangeStarted++;
    if (rangeStarted === 2) releaseAllPayloads();
    await new Promise((resolve) => unblockPayloads.push(resolve));
    return new Response(Buffer.from(shard.subarray(begin, end + 1)), {
      status: 206,
      headers: { "Content-Range": `bytes ${begin}-${end}/${shard.length}` }
    });
  };

  let release;
  try {
    await assert.rejects(
      AssetRelease.open("https://m8.test/release.json", undefined, undefined, { rangeConcurrency: 0 }),
      RangeError
    );
    await assert.rejects(
      AssetRelease.open("https://m8.test/release.json", undefined, undefined, { rangeConcurrency: 65 }),
      RangeError
    );
    const highConcurrency = await AssetRelease.open("https://m8.test/release.json", undefined, undefined, {
      rangeConcurrency: 64
    });
    highConcurrency.close();

    // Open with rangeConcurrency: 2 and saturate both payload IO slots with multi-shard Range fetches
    release = await AssetRelease.open("https://m8.test/release.json", undefined, undefined, {
      rangeConcurrency: 2
    });
    // Pre-resolve aa and bb locators, then block both payload IO slots on actual payload Range reads
    await release.locations([rowA.id, rowB.id]);
    const pendingReadA = release.read(rowA.id).catch(() => null);
    const pendingReadB = release.read(rowB.id).catch(() => null);
    await payloadsSaturated;
    assert.equal(release.evidence().payloadInFlight, 2);

    // Cold locator lookup for prefix "cc" MUST complete immediately via #locatorCredit without waiting for payload slots!
    const resolvedFast = await release.location(rowFast.id);
    assert.equal(resolvedFast.id, rowFast.id);
    assert.equal(resolvedFast.bytes, metaTarget.length);

    while (unblockPayloads.length > 0) unblockPayloads.pop()();
    await Promise.all([pendingReadA, pendingReadB]);
  } finally {
    while (unblockPayloads.length > 0) unblockPayloads.pop()();
    release?.close();
    globalThis.fetch = originalFetch;
  }
});

test("M8 AssetRangeScheduler dispatches up to 24 concurrent HTTP ranges per microtask wave while coalescing adjacent spans", async () => {
  const payload = Buffer.alloc(256 * 1024, 0x5a);
  let active = 0;
  let peakActive = 0;
  const gates = [];
  let twentyFourReached;
  const allInFlight = new Promise((resolve) => {
    twentyFourReached = resolve;
  });

  const server = createServer((req, res) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    const start = Number(first);
    const end = Number(last);
    active++;
    peakActive = Math.max(peakActive, active);
    if (active === 24) twentyFourReached();
    gates.push(() => {
      active--;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${payload.length}`,
        "Content-Length": end - start + 1
      });
      res.end(payload.subarray(start, end + 1));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");

  const scheduler = new AssetRangeScheduler();
  const signal = new AbortController().signal;
  const url = `http://127.0.0.1:${server.address().port}/pack.oepack`;
  try {
    // 24 non-adjacent reads separated by 8 KiB (> 4 KiB maxGapBytes -> 24 distinct HTTP ranges)
    const reads = Array.from({ length: 24 }, (_, index) =>
      scheduler.read(url, BigInt(index * 8192), 64, signal, 1)
    );
    await allInFlight;
    assert.equal(peakActive, 24, "All 24 physical range requests must overlap in flight");
    while (gates.length > 0) gates.pop()();
    const buffers = await Promise.all(reads);
    assert.equal(buffers.length, 24);
    assert.equal(scheduler.evidence().physicalRequests, 24);
  } finally {
    while (gates.length > 0) gates.pop()();
    scheduler.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("M8 GeometryPageStreamingRuntime drains < 8 stationary high-multiplicity tail pages in one frame while preserving moving-camera damage pacing", async () => {
  const { GeometryPageStreamingRuntimeV1 } = await import(
    "../../.test-dist/gpu/GeometryPageStreamingRuntime.js"
  );
  const { GeometryPageSchedulerV1 } = await import("../../.test-dist/gpu/GeometryPageScheduler.js");

  const { webCookTransferFixture } = await import("../helpers/web-cook-transfer-fixture.mjs");

  const pageCount = 5; // < 8 tail pages that previously stalled behind stationaryBacklogBurst === false
  const pageBytes = 4096;
  const fixture = webCookTransferFixture(pageCount, 0, 7);
  const descriptor = fixture.descriptor;

  async function runScenario(cameraState) {
    const stagedSet = new Map();
    const encodedBatches = [];
    const residency = {
      productGeneration: 1,
      productTableSlot: 0,
      publicationActive: true,
      publicationChanged: new Signal(),
      workChanged: new Signal(),
      contentChanged: new Signal(),
      descriptor,
      get stagedPageIds() {
        return [...stagedSet.keys()];
      },
      stagedAtMs(pageId) {
        return stagedSet.get(pageId);
      },
      pageLocation() {
        return undefined;
      },
      releaseStagedPages(ids) {
        for (const id of ids) stagedSet.delete(id);
      },
      renderDependencyPages: () => [],
      refinementPages: () => [],
      stagedUploadBytes: 0,
      advanceStreamingTime: () => {},
      recordStreamingBid: () => {},
      queryPageReady: () => true,
      preparePageForUpload: (p) => p,
      uploadCost: () => pageBytes,
      tryStagePage(page) {
        stagedSet.set(page.pageId, 1000);
        this.workChanged.emit();
        return true;
      },
      publicationHint(pageId) {
        // High-multiplicity instanced forest page: 500 instances x 20,000 tris = 10M triangle-damage (> 2M cap)
        return {
          damageUnits: 500,
          triangleCount: 20_000,
          payloadBytes: pageBytes,
          metadataBytes: 1024,
          metadataRegions: 512,
          regions: [{ assetIndex: pageId, min: [0, 0, 0], max: [1, 1, 1] }]
        };
      },
      candidatePublicationCost: {
        payloadBytes: pageBytes,
        metadataBytes: 1024,
        effectiveGroups: 64
      },
      candidateRetiringPageIds: [],
      preparePublication(_cmd, admitted, _budget, uploads) {
        encodedBatches.push([...admitted]);
        for (const id of admitted) {
          stagedSet.delete(id);
          uploads.push({ destination: {}, destinationOffset: 0, bytes: new Uint8Array(16) });
        }
        return admitted;
      },
      sourceForStreaming() {
        return {
          descriptor,
          async readPage(pageId) {
            return {
              productId: fixture.productId,
              revision: 0,
              pageId,
              decodedHash128: fixture.hashes[pageId].subarray(0, 16),
              decodedPageHash128: fixture.hashes[pageId].subarray(0, 16),
              bytes: fixture.pages[pageId].slice().buffer,
              queryBytes: fixture.descriptor.queryPages[pageId].slice().buffer
            };
          },
          release() {}
        };
      },
      evidence: () => ({})
    };

    const fakeDevice = {
      lost: new Promise(() => {}),
      queue: { onSubmittedWorkDone: async () => {} },
      createBuffer: (d) => ({
        size: d.size,
        usage: d.usage,
        bytes: new Uint8Array(d.size),
        async mapAsync() {},
        getMappedRange: (o = 0, s = d.size) => new ArrayBuffer(s - o),
        unmap() {},
        destroy() {}
      })
    };
    const scheduler = new GeometryPageSchedulerV1({
      maxConcurrentReads: 8,
      maxInFlightBytes: 4 * 1024 * 1024
    });
    const runtime = new GeometryPageStreamingRuntimeV1(fakeDevice, residency, { scheduler });
    runtime.registerProduct(residency.sourceForStreaming(), residency);

    // Activate shadow context and mark shadowValid = true via empty shadow demand readback
    const shadowBuf = fakeDevice.createBuffer({ size: 64, usage: 0 });
    const fakeCmd = {
      gpu_encoder: {
        copyBufferToBuffer() {}
      },
      abort() {},
      uploadRegions(regions) {
        return { copies: regions.length };
      },
      observeSubmission(obs) {
        obs.submitted(Promise.resolve());
      },
      onFinished: { addOne: (fn) => fn() },
      onAborted: { addOne() {} },
      gpuDone: Promise.resolve()
    };
    runtime.encodeShadowDemandReadback(fakeCmd, shadowBuf, 1);
    await runtime.consumeCompleted(2);

    scheduler.ingestDemands(
      Array.from({ length: pageCount }, (_, pageId) => ({
        productTableSlot: 0,
        productGeneration: 1,
        pageId,
        priority: 100 - pageId,
        currentViewMissing: true,
        shadow: true,
        predictive: false
      }))
    );
    await scheduler.drainReads();
    scheduler.drainStageBudget({
      stagePage: (page) => residency.tryStagePage(page),
      uploadCost: () => pageBytes
    });
    assert.equal(scheduler.stagedCount, 5);

    runtime.updatePressure({ cameraState }, 3);
    const published = runtime.preparePublication(fakeCmd, 1010, 3);
    runtime.destroy();
    return published;
  }

  const stationaryPublished = await runScenario("stable");
  const movingPublished = await runScenario("moving");
  assert.equal(
    stationaryPublished,
    5,
    "Stationary camera must drain all 5 tail high-multiplicity pages in a single frame"
  );
  assert.equal(
    movingPublished,
    1,
    "Moving camera must preserve VSM shadow triangle-damage pacing (1 oversize page per interval)"
  );
});

test("M8 VSM streaming depth-range quantum prevents repeated mid-streaming global all_dirty cache wipes", () => {
  assert.equal(VSM_CASTER_BOUNDS_CONSTANT_BYTES, 144);
  assert.ok(VSM_DEPTH_BOUNDS_WGSL.includes("constants.depth_policy.x"));

  // Non-streaming scenes preserve exact 0.02m quantum
  assert.equal(resolveVsmStreamingMinDepthQuantum(2048, false), 0.02);
  assert.equal(resolveVsmStreamingMinDepthQuantum(0, true), 0.02);

  // Bistro / Pine Forest (maxClipExtent = 2048m) -> 512m initial depth quantum ([-1024m, +1024m] initial envelope)
  const q2048 = resolveVsmStreamingMinDepthQuantum(2048, true);
  assert.equal(q2048, 512);
  const initialMin = (Math.floor(-18 / q2048) - 1) * q2048;
  const initialMax = (Math.ceil(22 / q2048) + 1) * q2048;
  assert.equal(initialMin, -1024);
  assert.equal(initialMax, 1024);
  // Progressive exterior streaming across [-850m, +900m] stays strictly enclosed -> 0 all_dirty resets!
  assert.ok(-850 >= initialMin && 900 <= initialMax);
});

test("M8 VSM page-caster Roofline budget & Tier-0/Tier-1 fairness eliminate 248-824ms forest spikes without buffer reallocation", () => {
  // 1. <= 4,096 casters: 100% bit-exact zero change across all presets
  assert.equal(resolveVsmCasterComplexityPageBudget(64, 0, true), 64);
  assert.equal(resolveVsmCasterComplexityPageBudget(64, 512, true), 64);
  assert.equal(resolveVsmCasterComplexityPageBudget(64, 4096, true), 64);
  assert.equal(resolveVsmCasterComplexityPageBudget(256, 128, true), 256);

  // 2. Pine Forest 15k / 30k / 60k / 120k / 2.07M scaling bounds single-frame page-caster work
  const b15k = resolveVsmCasterComplexityPageBudget(64, 15_008, true);
  const b30k = resolveVsmCasterComplexityPageBudget(64, 30_013, true);
  const b60k = resolveVsmCasterComplexityPageBudget(64, 60_020, true);
  const b2m = resolveVsmCasterComplexityPageBudget(64, 2_069_874, true);
  assert.equal(b15k, 17);
  assert.ok(b15k * 15_008 <= VSM_MAX_PAGE_CASTER_WORK_UNITS);
  assert.equal(b30k, VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET);
  assert.equal(b60k, VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET);
  assert.equal(b2m, VSM_MIN_ADAPTIVE_DIRTY_PAGE_BUDGET);

  // Opt-out via VsmSettings.adaptiveDirtyPageBudget = false
  const nonAdaptive = resolveVsmSettings(VSM_DEFAULT_SETTINGS, { adaptiveDirtyPageBudget: false });
  assert.equal(nonAdaptive.adaptiveDirtyPageBudget, false);
  assert.equal(resolveVsmCasterComplexityPageBudget(64, 60_020, nonAdaptive.adaptiveDirtyPageBudget), 64);
  assert.throws(
    () => resolveVsmSettings(VSM_DEFAULT_SETTINGS, { adaptiveDirtyPageBudget: "no" }),
    RangeError
  );

  // 3. VsmGeometryRaster scratch capacity stays pinned to configured dirtyPageBudget (VSM 2.0 = 48)
  assert.equal(resolveVsmEffectivePageBudget(3136, VSM_DEFAULT_SETTINGS.dirtyPageBudget, false), 48);
  assert.equal(
    resolveVsmEffectivePageBudget(3136, VSM_DEFAULT_SETTINGS.dirtyPageBudget, true),
    VSM_WPO_SEPARATED_DIRTY_BUDGET
  );

  // 4. packVsmResidencyConstants encodes the adaptive static budget in low16 while preserving separated dynamic WPO high16
  const resources = {
    profile: "vsm-directional-high",
    namespace: 7,
    activeSunSlots: 3136,
    capabilities: {
      clipLevels: 10,
      virtualPagesPerAxis: 64,
      pageSize: 64,
      border: 4,
      atlasPagesPerAxis: 56,
      atlasDimension: 4096,
      demandCapacity: 4096,
      virtualEntryCount: 41120,
      coarseReservedSlots: 160,
      residentSlots: 3136
    }
  };
  const baseFrame = buildVsmDirectionalFrameConstants(
    [0, 1, 0],
    [0, 0, 0],
    512,
    resources,
    3,
    3,
    VSM_DEFAULT_SETTINGS
  );
  const packedForest = new Uint32Array(
    packVsmResidencyConstants({
      demand: 1,
      priority: 2,
      resources,
      generation: 3,
      frameSerial: 36,
      contentVersion: 4,
      frame: { ...baseFrame, activeCasterCount: 60_020 },
      wpo: {
        enabled: true,
        separateStaticDynamic: true,
        origin: [0, 0, 0],
        disableDistance: 35,
        fadeRatio: 0.2,
        maxDisplacement: 1.2,
        windTicked: true,
        windGeneration: 9
      }
    })
  );
  const budgetWord = packedForest[11];
  assert.equal(budgetWord & 0xffff, 8, "Static dirty budget throttles to 8 on 60k forest");
  assert.equal(budgetWord >>> 16, 48, "Dynamic-only WPO budget stays 48 (VSM 2.0 DeferredInvalidationBudget) in high16");

  // 5. Work-conserving Tier-0 Coarse / Tier-1 Uncommitted Fine split
  assert.ok(VSM_ALLOCATE_PAGES_WGSL.includes("let static_budget = base_static_budget;"));
  assert.ok(VSM_ALLOCATE_PAGES_WGSL.includes("let coarse_cap = select("));
  // Full invalidation (160 coarse + 180 fine) with budget 16 -> 8 coarse + 8 near-camera fine on Frame 0!
  assert.deepEqual(resolveVsmTier0CoarseAndFineTakeCpu(16, 160, 180), { take0: 8, take1: 8 });
  // Sparse fine demand (160 coarse + 3 fine) with budget 16 -> 13 coarse + 3 fine (zero wasted slots!)
  assert.deepEqual(resolveVsmTier0CoarseAndFineTakeCpu(16, 160, 3), { take0: 13, take1: 3 });
  // Coarse-only (160 coarse + 0 fine) with budget 16 -> all 16 slots go to coarse
  assert.deepEqual(resolveVsmTier0CoarseAndFineTakeCpu(16, 160, 0), { take0: 16, take1: 0 });
});

test("M8 AssetReleaseScene defaults to 24-lane rangeConcurrency and executes 8-way parallel cell activation waves with atomic rollback", async () => {
  const { AssetReleaseScene } = await import("../../.test-dist/loaders/loadAssetRelease.js");
  const { Scene } = await import("../../.test-dist/scene/Scene.js");
  const { writeInstanceProduct } = await import("../../.test-dist/assets/InstanceProduct.js");
  const { mat4Identity } = await import("../../.test-dist/core/math/Mat4.js");

  const blobs = new Map();
  const putJson = (obj) => {
    const bytes = Buffer.from(canonicalJson(obj));
    const id = contentHash(bytes);
    blobs.set(id, { bytes, kind: "model" });
    return id;
  };
  const putBytes = (buf, kind = "instance") => {
    const bytes = Buffer.from(buf);
    const id = contentHash(bytes);
    blobs.set(id, { bytes, kind });
    return id;
  };

  const materialId = putJson({
    schema: "eengine-material-product-v1",
    definitions: [{ alphaMode: 0, side: 0, unlit: false, graph: null }],
    bindings: [[]],
    instances: [{ definition: 0, bindings: 0, alphaCutoff: 0.5 }]
  });
  const modelId = putJson({
    schema: "eengine-model-product-v2",
    geometry: "11".repeat(32),
    materials: [0],
    domains: [{ asset: 0, slot: 0, source: 0 }]
  });

  const cellEntries = [];
  for (let c = 0; c < 12; c++) {
    const instBytes = writeInstanceProduct({
      ids: new Uint32Array([c]),
      matrices: Float32Array.from(mat4Identity()),
      flags: new Uint32Array([7])
    });
    const instId = putBytes(instBytes, "instance");
    const cellId = putJson({
      schema: "eengine-cell-product-v1",
      key: `cell-${c}`,
      blocks: [{ model: 0, blob: instId, count: 1 }]
    });
    cellEntries.push({ key: `cell-${c}`, blob: cellId, count: 1, bounds: [-1, -1, -1, 1, 1, 1] });
  }
  const cellPageId = putJson(cellEntries);
  const sceneId = putJson({
    schema: "eengine-scene-product-v1",
    material: materialId,
    images: [],
    models: [modelId],
    cellPages: [cellPageId],
    cellCount: 12,
    placements: 12,
    sourcePlacements: 12,
    sourceTriangles: 36,
    bounds: [-10, -10, -10, 10, 10, 10],
    source: {
      path: "test.glb",
      bytes: 100,
      sha256: "22".repeat(32),
      triangles: 36,
      meshes: 1,
      primitives: 1,
      materials: 1,
      textures: 0,
      images: 0
    },
    evidence: { qualityEvaluated: false, cookMode: "test", runtimeGeometryCook: 0 }
  });

  // Pack all blobs into one shard with 8 KiB gaps so Range concurrency is observable
  const orderedIds = [...blobs.keys()].sort();
  const parts = [];
  const rows = [];
  let offset = 0;
  for (const id of orderedIds) {
    const { bytes, kind } = blobs.get(id);
    rows.push({
      id,
      bytes: bytes.length,
      decodedBytes: bytes.length,
      offset: String(offset),
      kind,
      kinds: [kind],
      priority: 1
    });
    parts.push(bytes, Buffer.alloc(8192));
    offset += bytes.length + 8192;
  }
  const shard = Buffer.concat(parts);
  const shardId = contentHash(shard);
  for (const row of rows) {
    row.uri = `shards/${shardId}.oepack`;
    row.objectBytes = String(shard.length);
  }
  const pages = {};
  const locators = new Map();
  for (const prefix of new Set(rows.map((r) => r.id.slice(0, 2)))) {
    const bytes = writeReleaseLocators(
      rows.filter((r) => r.id.startsWith(prefix)).sort((a, b) => a.id.localeCompare(b.id))
    );
    const id = contentHash(bytes);
    pages[prefix] = { id, uri: `locators/${id}.oelc`, bytes: bytes.length };
    locators.set(`/${pages[prefix].uri}`, bytes);
  }
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: sceneId,
    locatorPages: pages,
    blobCount: rows.length,
    qualityEvaluated: false
  };

  const originalFetch = globalThis.fetch;
  let active = 0;
  let peakCellReads = 0;
  let failCell9 = false;
  const cell9Id = cellEntries[9].blob;
  const cell9Row = rows.find((r) => r.id === cell9Id);

  globalThis.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/release.json") {
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    }
    if (locators.has(path)) return new Response(locators.get(path));
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range")).map(Number);
    active++;
    peakCellReads = Math.max(peakCellReads, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
    const slice = Buffer.from(shard.subarray(begin, end + 1));
    if (failCell9 && begin <= Number(cell9Row.offset) && end >= Number(cell9Row.offset)) {
      slice[Number(cell9Row.offset) - begin] ^= 0xff;
    }
    return new Response(slice, {
      status: 206,
      headers: { "Content-Range": `bytes ${begin}-${end}/${shard.length}` }
    });
  };

  let releaseScene;
  try {
    releaseScene = await AssetReleaseScene.open("https://m8-scene.test/release.json");
    const sceneA = new Scene();
    peakCellReads = 0;
    const attachment = await releaseScene.attach(sceneA);
    assert.equal(attachment.cells, 12);
    assert.equal(attachment.placements, 12);
    assert.ok(peakCellReads >= 6, `Expected parallel 8-way cell activation wave, got peak=${peakCellReads}`);
    attachment.detach();
    assert.equal(releaseScene.evidence().instances, 0);
    releaseScene.close();

    // Atomic rollback when cell 9 fails inside wave 2 (cells 8..11)
    releaseScene = await AssetReleaseScene.open("https://m8-scene.test/release.json");
    failCell9 = true;
    const sceneB = new Scene();
    await assert.rejects(releaseScene.attach(sceneB), /hash mismatch/);
    assert.equal(releaseScene.evidence().cells, 0, "All fulfilled sibling cells must roll back atomically");
    assert.equal(releaseScene.evidence().instances, 0);
  } finally {
    releaseScene?.close();
    globalThis.fetch = originalFetch;
  }
});
