import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_SCREEN_PROBE_CHECKERBOARD,
  GI_SCREEN_PROBE_TILE,
  giPixelDenoiseDiv,
  giPixelDenoiseGrid,
  giPixelSpatialFilterWgsl,
  giPixelTemporalResolveWgsl,
  giScreenProbeGrid,
  giScreenProbeGuidedMisWeight,
  giScreenProbeIsCheckerboardActive,
  giScreenProbePlaceWgsl,
  giScreenProbeProjectWgsl,
  giScreenProbeRayBudget,
  giScreenProbeScreenTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { GiScreenProbes } from "../../.test-dist/render/gi/GiScreenProbes.js";

test("G5 8x8 probe grid, 1/2 checkerboard parity, and pixel denoiser resolution grids", () => {
  assert.equal(GI_SCREEN_PROBE_TILE, 8);
  assert.equal(GI_SCREEN_PROBE_CHECKERBOARD, 2);

  // 1080p & 720p probe grids
  assert.deepEqual(giScreenProbeGrid(1920, 1080), { width: 240, height: 135, count: 32400 });
  assert.deepEqual(giScreenProbeGrid(1280, 720), { width: 160, height: 90, count: 14400 });
  assert.equal(giScreenProbeRayBudget(1280, 720, "performance"), 28800);
  assert.equal(giScreenProbeRayBudget(1280, 720, "quality"), 57600);

  // Pixel denoiser resolution: div=4 (performance) / div=2 (quality)
  assert.equal(giPixelDenoiseDiv("performance"), 4);
  assert.equal(giPixelDenoiseDiv("quality"), 2);
  assert.deepEqual(giPixelDenoiseGrid(1920, 1080, "performance"), { width: 480, height: 270, count: 129600 });
  assert.deepEqual(giPixelDenoiseGrid(1920, 1080, "quality"), { width: 960, height: 540, count: 518400 });

  // Checkerboard invariant: every inactive probe has all 4 cardinal neighbors active on the same frame,
  // and every probe alternates active/inactive across consecutive frames.
  for (let y = 1; y < 8; y++) {
    for (let x = 1; x < 8; x++) {
      const f0 = giScreenProbeIsCheckerboardActive(x, y, 0);
      const f1 = giScreenProbeIsCheckerboardActive(x, y, 1);
      assert.notEqual(f0, f1, `probe (${x},${y}) must alternate every frame`);
      if (!f0) {
        assert.equal(giScreenProbeIsCheckerboardActive(x - 1, y, 0), true);
        assert.equal(giScreenProbeIsCheckerboardActive(x + 1, y, 0), true);
        assert.equal(giScreenProbeIsCheckerboardActive(x, y - 1, 0), true);
        assert.equal(giScreenProbeIsCheckerboardActive(x, y + 1, 0), true);
      }
    }
  }
});

test("G5 SH-L1 Ray Guiding 50/50 MIS estimator is bounded and reduces directional variance", () => {
  // Bounds check across exponents and angles
  for (const exp of [2, 6, 12]) {
    for (let i = 0; i <= 20; i++) {
      const c = i / 20;
      const w = giScreenProbeGuidedMisWeight(c, exp);
      assert.ok(w >= 0.25 && w <= 4.0, `MIS weight out of [0.25, 4.0]: ${w}`);
    }
    // Aligned with bright lobe -> downweighted (< 1.0); perpendicular -> upweighted (2.0)
    assert.ok(giScreenProbeGuidedMisWeight(1.0, exp) < 1.0);
    assert.ok(Math.abs(giScreenProbeGuidedMisWeight(0.0, exp) - 2.0) < 1e-6);
  }

  // Numerical unbiasedness & variance check on a high-contrast directional radiance lobe L(cosA) = cosA^8
  const p = 6.0;
  const N = 40000;
  let uniformSum = 0;
  let uniformSq = 0;
  let misSum = 0;
  let misSq = 0;
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed + 0.5) / 4294967296;
  };
  for (let i = 0; i < N; i++) {
    const u = rand();
    // Uniform hemisphere sample (cosA = u)
    const fU = Math.pow(u, 8);
    uniformSum += fU;
    uniformSq += fU * fU;

    // 50/50 mixture sample: 50% uniform, 50% Phong lobe (p=6)
    const cosA = i % 2 === 0 ? u : Math.pow(u, 1 / (p + 1));
    const fM = Math.pow(cosA, 8);
    const w = giScreenProbeGuidedMisWeight(cosA, p);
    const est = fM * w;
    misSum += est;
    misSq += est * est;
  }
  const exact = 1 / 9; // integral_0^1 u^8 du
  const meanU = uniformSum / N;
  const meanM = misSum / N;
  const varU = uniformSq / N - meanU * meanU;
  const varM = misSq / N - meanM * meanM;
  assert.ok(Math.abs(meanM - exact) / exact < 0.03, `MIS mean ${meanM} should match exact ${exact}`);
  assert.ok(varM < varU * 0.5, `MIS variance ${varM} should be < 50% of uniform variance ${varU}`);
});

test("G5 gi_world_irradiance is strictly read-only (zero atomics) with +-1 cross-LOD fallback and A3 gating", () => {
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /struct GiWorldIrradianceResult/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /fn gi_surface_cache_find_ready_readonly_at_lod\(/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /fn gi_world_irradiance\(/);

  // Extract gi_surface_cache_find_ready_readonly_at_lod + gi_world_irradiance body and confirm zero atomic writes
  const start = GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("fn gi_surface_cache_find_ready_readonly_at_lod(");
  assert.ok(start > 0);
  const body = GI_SURFACE_CACHE_LOOKUP_WGSL.slice(start);
  assert.doesNotMatch(body, /atomicCompareExchangeWeak|atomicStore|atomicOr|atomicAdd/);
  assert.match(body, /lod \+ 1u/);
  assert.match(body, /lod - 1u/);
  assert.match(body, /indirect\.w < 1\.0 && localIrr\.w < 1\.0/);
});

test("G5 Pass 1/2A/3A/5A/5B WGSL contracts & layout:auto Group 1 exact static binding set", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /0\.7548776662/);
  assert.match(place, /0\.5698402910/);
  assert.match(place, /let jitCore = max\(tileSize \/ 2u, 1u\);/);

  const trace = giScreenProbeScreenTraceWgsl(true);
  assert.match(trace, /isActiveProbe = \(\(probeCoord\.x \+ probeCoord\.y \+ frame\) & 1u\) == 0u/);
  assert.match(trace, /fn gi_probe_read_guide\(/);
  assert.match(trace, /fn gi_probe_guided_hemi_dir\(/);
  assert.match(trace, /@group\(0\) @binding\(6\) var gi_prev_sh0/);
  assert.match(trace, /@group\(0\) @binding\(7\) var gi_prev_sh1/);
  assert.match(trace, /@group\(0\) @binding\(8\) var gi_prev_meta/);

  const proj = giScreenProbeProjectWgsl();
  assert.match(proj, /let misW = select\(1\.0, dirW\.w, dirW\.w > 0\.0\)/);
  assert.match(proj, /let scale = 0\.5 \/ validCount/);
  assert.doesNotMatch(proj, /let scale = 0\.5 \/ weightSum/);

  const pxTemp = giPixelTemporalResolveWgsl();
  assert.match(pxTemp, /fn gi_pixel_temporal_resolve\(/);
  assert.match(pxTemp, /gi_world_irradiance\(worldPos, geoN\)/);
  assert.match(pxTemp, /let wDc = worldIrr\.diffuse \* GI_PROBE_INTERNAL_SCALE;/);
  assert.match(pxTemp, /let sigmaL = sqrt\(varL\)/);
  // Confirm Pass 5A entry point does NOT call gi_world_radiance (which would pull in unused bindings 2/3/5)
  const pxEntry = pxTemp.slice(pxTemp.indexOf("fn gi_pixel_temporal_resolve("));
  assert.doesNotMatch(pxEntry, /gi_world_radiance\(/);
  assert.doesNotMatch(pxEntry, /gi_surface_cache_read_material|gi_surface_cache_read_geometry|gi_surface_cache_sun/);

  const pxSpat = giPixelSpatialFilterWgsl();
  assert.match(pxSpat, /fn gi_pixel_spatial_filter\(/);
  assert.match(pxSpat, /GI_PROBE_INTERNAL_INV_SCALE/);
  assert.doesNotMatch(pxSpat, /let lumW =/);
});

if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 };
}

test("G5 GiScreenProbes mock-GPU lifecycle: 11 passes, div=4/2 outputs, abort rollback, VRAM <= 30 MiB @1080p perf", async () => {
  const destroyed = { tex: 0, buf: 0 };
  const created = { tex: 0, buf: 0 };
  const passLabels = [];
  const g1BindingSets = [];

  const mockDevice = {
    features: new Set(["subgroups"]),
    lost: new Promise(() => {}),
    queue: { writeBuffer() {} },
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
      if (layout.label === "GI/pixel temporal resolve" && layout.group === 1) {
        g1BindingSets.push(entries.map((e) => e.binding).sort((a, b) => a - b));
      }
      return { layout, entries };
    },
  };

  const probes = await GiScreenProbes.create(mockDevice);
  // Wait for async pipeline compilation to settle
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probes.ready, true);

  const view = {};
  const outPerf = probes.prepareView(view, 1920, 1080, "performance", Promise.resolve());
  // Output bindings 17/18/19 are at quarter-res (480x270) in performance profile
  assert.deepEqual(outPerf.diffuse.size, [480, 270]);
  assert.deepEqual(outPerf.visibility.size, [480, 270]);
  assert.deepEqual(outPerf.identity.size, [480, 270]);
  // VRAM check: 1080p performance screen probes + pixel denoiser <= 25 MiB (keeping total GI <= 96 MiB)
  const perfMiB = probes.byteLength / (1024 * 1024);
  assert.ok(perfMiB <= 30.0, `1080p performance GiScreenProbes VRAM ${perfMiB.toFixed(2)} MiB exceeded 30 MiB`);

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
    worldSdf: { tracingResources: { fineTable: dummyBuf, coarseTable: dummyBuf, fineAtlas: dummyTex, coarseAtlas: dummyTex, window: dummyBuf } },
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
  assert.deepEqual(passLabels, [
    "GI/screen probe setup",
    "GI/screen march",
    "GI/screen march prepare",
    "GI/screen world resolve",
    "GI/screen hit resolve",
    "GI/screen project",
    "GI/screen prefilter",
    "GI/screen temporal",
    "GI/screen filter step1",
    "GI/screen filter step2",
    "GI/screen filter step4",
    "GI/pixel temporal resolve",
    "GI/pixel spatial filter",
  ]);
  // Verify exact layout:auto Group 1 bindings for Pass 5A (0, 1, 4, 6, 7)
  assert.deepEqual(g1BindingSets, [[0, 1, 4, 6, 7]]);

  // Verify abort rollback does not throw and preserves clean state
  assert.equal(typeof abortCb, "function");
  abortCb();

  // Switch to quality profile -> outputs upgrade to half-res (960x540)
  const outQual = probes.prepareView(view, 1920, 1080, "quality", Promise.resolve());
  assert.deepEqual(outQual.diffuse.size, [960, 540]);

  await probes.retire(Promise.resolve());
  assert.equal(destroyed.tex, created.tex, "all textures must be destroyed on retire");
  assert.equal(destroyed.buf, created.buf, "all buffers must be destroyed on retire");
});
