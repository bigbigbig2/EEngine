import {giReceiverAtlasLayout} from "../../.test-dist/shaders/gi/gi_receiver_atlas.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_SCREEN_PROBE_OCT_SIZE,
  GI_SCREEN_PROBE_TILE,
  giEdgeStabilizeWgsl,
  giPixelDenoiseDiv,
  giPixelDenoiseGrid,
  giScreenProbeGrid,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbeRayBudget,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeShSpatialWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { GiScreenProbes } from "../../.test-dist/render/gi/GiScreenProbes.js";

test("G6-P 16x16 octahedral probe grid, structured ray budgets, and pixel denoiser resolution grids", () => {
  assert.equal(GI_SCREEN_PROBE_TILE, 16);
  assert.equal(GI_SCREEN_PROBE_OCT_SIZE, 8);

  // 1080p & 720p probe grids (16 px tiles, all probes active every frame)
  assert.deepEqual(giScreenProbeGrid(1920, 1080), { width: 120, height: 68, count: 8160 });
  assert.deepEqual(giScreenProbeGrid(1280, 720), { width: 80, height: 45, count: 3600 });
  assert.equal(giScreenProbeRayBudget(1280, 720, "performance"), 28800);
  assert.equal(giScreenProbeRayBudget(1280, 720, "quality"), 115200);

  // The fine lattice is invariant; actual work is selected by geometry/radiance, never viewport area.
  assert.equal(giPixelDenoiseDiv("performance"), 2);
  assert.equal(giPixelDenoiseDiv("performance", 1286, 723), 2);
  assert.equal(giPixelDenoiseDiv("quality"), 2);
  assert.deepEqual(giPixelDenoiseGrid(1920, 1080, "performance"), { width: 960, height: 540, count: 518400 });
  assert.deepEqual(giPixelDenoiseGrid(1286, 723, "performance"), { width: 643, height: 362, count: 232766 });
  for(const w of [1099,1100,1101,1200])assert.equal(giPixelDenoiseGrid(w,1000,"performance").width,Math.ceil(w/2));
  assert.deepEqual(giPixelDenoiseGrid(1920, 1080, "quality"), { width: 960, height: 540, count: 518400 });
});

test("G5 gi_world_irradiance is strictly read-only (zero atomics) with +-1 cross-LOD fallback and A3 gating", () => {
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /struct GiWorldIrradianceResult/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /fn gi_surface_cache_find_ready_readonly_at_lod\(/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /fn gi_world_irradiance\(/);

  // Extract the actual read-only lookup and irradiance region; the old bounce-hit keep-alive helper now lives exclusively in its independent reference.
  const start = GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("fn gi_surface_cache_find_ready_readonly_cell(");
  const irradiance = GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("fn gi_world_irradiance(");
  assert.ok(irradiance > start);
  const bodyStart=GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("{",irradiance);
  let end=bodyStart+1,depth=1;
  while(end<GI_SURFACE_CACHE_LOOKUP_WGSL.length&&depth){
    const c=GI_SURFACE_CACHE_LOOKUP_WGSL[end++];
    if(c==="{")depth++;else if(c==="}")depth--;
  }
  assert.equal(depth,0);
  assert.ok(start > 0 && end > start);
  const body = GI_SURFACE_CACHE_LOOKUP_WGSL.slice(start, end);
  assert.doesNotMatch(body, /atomicCompareExchangeWeak|atomicStore|atomicOr|atomicAdd/);
  assert.match(body, /fn gi_surface_cache_sample_indirect_readonly_at_lod\(/);
  assert.match(body, /lod \+ 1u/);
  assert.match(body, /lod - 1u/);
  assert.match(body, /ind\.w <= 0\.05/);
  assert.doesNotMatch(body, /gi_surface_cache_read_local/);
});

test("G6-P Pass 1/2A/3A/3B/5A/5B WGSL contracts & layout:auto Group 1 exact static binding set", () => {
  const place = giScreenProbePlaceWgsl();
  assert.doesNotMatch(place, /0\.7548776662/);
  assert.match(place, /gi_probe_sample_offset\(/);
  assert.match(place, /let encodedSub = f32\(1 \+ subPx\.y \* 16 \+ subPx\.x \+ select\(0, 256, isDynProbe\)\);/);

  const trace = giScreenProbeScreenTraceWgsl(true);
  assert.match(trace, /var blockIdx = localRay & 15u;/);
  assert.match(trace, /var<workgroup> wg_top_blocks: array<vec4u, 8>/);
  assert.match(trace, /gi_hemi_oct_decode\(/);
  assert.match(trace, /gi_probe_basis\(/);
  assert.match(trace, /gi_probe_ray_queue\[qLen - 1u - hitSlot\]/);

  const octTemp = giScreenProbeOctTemporalWgsl();
  assert.match(octTemp, /@workgroup_size\(8, 8, 1\)/);
  assert.match(octTemp, /var<workgroup> wg_new_rad: array<vec3f, 64>/);
  assert.match(octTemp, /all\(abs\(prevPx - curPxF\) < vec2f\(0\.75\)\);/);
  assert.match(octTemp, /let decayRate = select\(0\.75, 0\.50, lightingResponseStage == 1u\);/);
  assert.match(octTemp, /let rem = wg_prev_hist\[pSlot\] \* decayRate - select\(1\.0, 0\.25, lightingResponseStage == 1u\);/);

  const octSpat = giScreenProbeOctSpatialShWgsl();
  assert.match(octSpat, /@workgroup_size\(8, 8, 1\)/);
  assert.match(octSpat, /let planeDist = abs\(dot\(nPos - cPos, cN\)\);/);
  assert.match(octSpat, /if fcLen <= 0\.03 \|\| dot\(fromCenter, cN\) <= 0\.0/);
  assert.match(octSpat, /let sh_r = local_sh_r_sum \* inv4Pi;/);

  const edgeStab = giEdgeStabilizeWgsl();
  assert.match(edgeStab, /fn gi_edge_stabilize\(/);
  assert.match(edgeStab, /gi_world_irradiance\(worldPos, geoN\)/);
  assert.match(edgeStab, /let polishW = select\(1\.0, saturate\(\(6\.0 - cHist\) \/ 5\.0\), cValid\);/);
  // Confirm Edge Stabilizer entry point does NOT call gi_world_radiance (read-only lookup only)
  const stabEntry = edgeStab.slice(edgeStab.indexOf("fn gi_edge_stabilize("));
  assert.doesNotMatch(stabEntry, /gi_world_radiance\(/);
  assert.doesNotMatch(stabEntry, /gi_surface_cache_read_material|gi_surface_cache_read_geometry|gi_surface_cache_sun/);

  const probeShS2 = giScreenProbeShSpatialWgsl(2);
  assert.match(probeShS2, /fn gi_screen_probe_sh_spatial\(/);
  assert.match(probeShS2, /let planeDist = abs\(dot\(deltaP, cN\)\);/);
  assert.match(probeShS2, /for \(var m = 1; m < stepI; m\+\+\)/);
});

if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
}

test("Wave 3 GiScreenProbes mock-GPU lifecycle: 1 coalesced Compute Pass Scope, fixed receiver lattice outputs, abort rollback, legacy VRAM cap", async () => {
  const destroyed = { tex: 0, buf: 0 };
  const created = { tex: 0, buf: 0 };
  const passLabels = [];
  const g1BindingSets = [];

  const mockDevice = {
    features: new Set(["subgroups"]),
    lost: new Promise(() => {}),
    queue: { writeBuffer() {}, writeTexture() {} },
    createShaderModule({ label, code }) {
      return { label, code };
    },
    async createComputePipelineAsync({ label }) {
      return {
        label,
        getBindGroupLayout(group) {
          return { label, group };
        },
      };
    },
    createTexture(desc) {
      created.tex++;
      return {
        ...desc,
        mipLevelCount: 1,
        createView() { return { label: desc.label }; },
        destroy() { destroyed.tex++; },
      };
    },
    createBuffer(desc) {
      created.buf++;
      return {
        ...desc,
        destroy() { destroyed.buf++; },
      };
    },
    createBindGroup({ layout, entries }) {
      if (layout.label === "GI/edge stabilize" && layout.group === 1) {
        g1BindingSets.push(entries.map((e) => e.binding).sort((a, b) => a - b));
      }
      return { layout, entries };
    },
  };

  const probes = await GiScreenProbes.create(mockDevice);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probes.ready, true);

  const view = {};
  const outPerf = probes.prepareView(view, 1920, 1080, "performance", Promise.resolve());
  assert.equal(outPerf.diffuse.size[0],960);
  assert.equal(outPerf.visibility.size[0],960);
  assert.deepEqual(outPerf.identity.size,outPerf.visibility.size);
  assert.ok(outPerf.diffuse.size[1]>outPerf.identity.size[1],"compact SH0 directory is an actual physical prefix");
  assert.ok(outPerf.identity.size[0]*outPerf.identity.size[1]>=480*270,"all parent records resident");
  // VRAM check: 1080p performance GiScreenProbes (M3: 8x8 octHistory[2] + CWBVH-8 hits + separated env SH) <= 36 MiB (total GI <= 96 MiB)
  const perfMiB = probes.byteLength / (1024 * 1024);
  assert.ok(perfMiB <= 36.0, `1080p performance GiScreenProbes VRAM ${perfMiB.toFixed(2)} MiB exceeded 36 MiB`);

  let abortCb = null;
  const mockCommand = {
    clearBuffer() {},
    beginComputePass({ label }) {
      passLabels.push(label);
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        dispatchWorkgroupsIndirect() {},
        end() {},
      };
    },
    observeSubmission(obs) {
      abortCb = obs.aborted;
    },
  };

  const dummyBuf = { size: 64 };
  const dummyTex = { mipLevelCount: 4, createView() { return {}; } };
  const encodeInput = {
    view,
    width: 1920,
    height: 1080,
    profile: "performance",
    frameIndex: 1,
    resetHistory: false,
    lightingResponse: 0,
    viewProjectionMatrix: new Float32Array(16),
    depth: dummyTex,
    nearest: dummyTex,
    camera: dummyBuf,
    geometry: { instances: dummyBuf, residentClusters: dummyBuf, banks: [dummyBuf, dummyBuf, dummyBuf, dummyBuf] },
    visibility: dummyTex,
    worldSdf: {
      tracingResources: {
        fineTable: dummyBuf,
        coarseTable: dummyBuf,
        fineAtlas: dummyTex,
        coarseAtlas: dummyTex,
        fineAtlasView: {},
        coarseAtlasView: {},
        window: dummyBuf,
        linearSampler: {},
        sdfBlob: dummyBuf,
      },
    },
    surfaceCache: {
      lookupResources: {
        keys: dummyBuf, life: dummyBuf, geometry: dummyBuf, material: dummyBuf,
        indirect: dummyBuf, sun: dummyBuf, worldUniform: dummyBuf, local: dummyBuf,
      },
    },
    physical: null,
    authoredEnvironment: {},
  };

  probes.encode(mockCommand, encodeInput);
  assert.deepEqual(passLabels, ["GI/ScreenProbes"]);
  // Group 1 binds keys(0), life(1), geometry Plane-1 identity(2), indirect(4), worldUniform(6).
  assert.deepEqual(g1BindingSets, [[0, 1, 2, 4, 6]]);

  assert.equal(typeof abortCb, "function");
  abortCb();

  const outQual = probes.prepareView(view, 1920, 1080, "quality", Promise.resolve());
  assert.deepEqual(outQual.diffuse.size, [960, 540]);

  await probes.retire(Promise.resolve());
  assert.equal(destroyed.tex, created.tex, "all textures must be destroyed on retire");
  assert.equal(destroyed.buf, created.buf, "all buffers must be destroyed on retire");
});


test("R5 receiver adaptive product preserves full fine fallback and distinguishes coarse absence",()=>{
 const s=giEdgeStabilizeWgsl();
 assert.match(s,/all\(firstTile==lastTile\)/);
 assert.match(s,/any\(raw0!=base0\)/);
 assert.match(s,/any\(tapKey!=key\)/);
 assert.match(s,/canCoarse=canCoarse&&witness/);
 assert.match(s,/doResolve=!skipChildren&&lid!=leader/);
 assert.match(s,/sampleWinner\.positionDepth\.w,-1\.0/);
 assert.match(s,/ownerCode = outReceiverCode \| select\(0u, 32u, directSupport\)/);
});


test("R5 sparse exact atlas cost and fine capacity are explicit",()=>{
 const a=giReceiverAtlasLayout(1920,1080,0),b=giReceiverAtlasLayout(1920,1080,8640);
 assert.equal(a.parentCount,129600);assert.equal(a.fineCapacity,0);
 assert.equal(a.directoryTexels,32400);assert.equal(b.fineCapacity,8640);
 assert.ok(b.bytes-a.bytes>=8640*80);
 assert.ok(b.sh0Height>b.recordHeight);
});
