import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";
import {
  PhysicalEnvironmentInput,
  PhysicalEnvironmentState,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import {
  CLOUD_PARAMETERS_BYTES,
  CLOUD_QUALITY_SPECS,
  packCloudParameters,
  resolveCloudGridSpec,
} from "../../.test-dist/render/environment/PhysicalWeather.js";
import { CloudResources } from "../../.test-dist/render/environment/CloudResources.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";
import {
  CLOUD_BAKE_BASE_SHAPE_WGSL,
  CLOUD_BAKE_CURL_WGSL,
  CLOUD_BAKE_DETAIL_EROSION_WGSL,
  CLOUD_BAKE_WEATHER_MAP_WGSL,
} from "../../.test-dist/shaders/atmosphere/cloud_noise.js";
import { CLOUD_DENSITY_AND_LIGHTING_WGSL, CLOUD_IBL_WGSL, CLOUD_SOLAR_WGSL } from "../../.test-dist/shaders/clouds.js";

test("weather snapshots isolate authored bytes, profiles and abort/retry time", () => {
  const input = new PhysicalEnvironmentInput();
  const rgba = new Uint8Array([255, 128, 64, 255]);
  input.weather.setField({ width: 1, height: 1, rgba });
  input.weather.configure({ enabled: true, wind: [20, -3], quality: "quality", cirrusCoverage: 0.4 });
  input.timeSeconds = 9.75;
  const first = input.snapshot();
  rgba[0] = 0;
  first.weather.field.rgba[1] = 0;
  const next = input.snapshot();
  assert.equal(next.weather.field.rgba[0], 255);
  assert.equal(next.weather.field.rgba[1], 128);
  assert.equal(next.weather.quality, "quality");
  assert.equal(next.weather.cirrusCoverage, 0.4);
  assert.equal("layers" in next.weather, false);
  assert.equal("prefixBudgetBytes" in next.weather, false);
  assert.equal("silverLiningBoost" in next.weather, false);
  const state = new PhysicalEnvironmentState();
  const generation = state.stage(next, true);
  state.abort(generation);
  assert.equal(state.stage(input.snapshot(), true), generation);
  const committed = state.commit(generation);
  assert.equal(committed.snapshot.timeSeconds, 9.75);
  input.weather.configure({ coverage: 0.9 });
  assert.notEqual(committed.snapshot.weather.revision, input.snapshot().weather.revision);
});

test("W3-R cloud admission, 3-tier quality specs, and 288 B ABI packing (incl. W6 lightning slot)", () => {
  const weather = new PhysicalEnvironmentInput().weather;
  const initial = weather.snapshot();
  for (const bad of [
    { coverage: NaN },
    { cloudType: -0.1 },
    { cirrusCoverage: 1.5 },
    { cloudBaseAltitude: 50 },
    { cloudThickness: 100 },
    { quality: "ultra" },
    { wind: [NaN, 0] },
    { densityScale: -1 },
    { multiScatterBoost: 1.5 },
    { multiScatterExtinction: 0.05 },
  ]) {
    assert.throws(() => weather.configure(bad), RangeError);
    assert.equal(weather.snapshot(), initial);
  }
  assert.throws(() => weather.setField({ width: 2, height: 2, rgba: new Uint8Array(15) }), RangeError);

  // Explicit W3-R 3-tier specs: performance (1/4 2x2), balanced (1/2 2x2), quality (1/2 full-rate 1x1)
  assert.deepEqual(CLOUD_QUALITY_SPECS.performance, {
    viewDivisor: 4,
    viewPhaseStride: 2,
    maxSteps: 36,
    sunLightSteps: 4,
  });
  assert.deepEqual(CLOUD_QUALITY_SPECS.balanced, {
    viewDivisor: 2,
    viewPhaseStride: 2,
    maxSteps: 50,
    sunLightSteps: 4,
  });
  assert.deepEqual(CLOUD_QUALITY_SPECS.quality, {
    viewDivisor: 2,
    viewPhaseStride: 1,
    maxSteps: 54,
    sunLightSteps: 4,
  });

  weather.configure({
    enabled: true,
    quality: "balanced",
    coverage: 0.52,
    cloudType: 0.65,
    cirrusCoverage: 0.35,
    cloudBaseAltitude: 1400,
    cloudThickness: 2400,
    lightningPosition: [100, 2200, -500],
    lightningRadius: 1200,
    lightningColor: [18, 22, 34],
    lightningIntensity: 0.8,
  });
  const snap = weather.snapshot();
  assert.deepEqual(resolveCloudGridSpec(snap), CLOUD_QUALITY_SPECS.balanced);

  const data = packCloudParameters(snap, 12.5, 0.001, [0, 1, 0], [1, 2, 3], [10, 20, 30], {
    windAdvectXZ: [45, -18],
    windDir: [0.8, 0.6],
  });
  assert.equal(CLOUD_PARAMETERS_BYTES, 320);
  assert.equal(data.byteLength, 320);
  assert.equal(data[0], 1); // enabled
  assert.equal(data[1], Math.fround(0.52)); // coverage
  assert.equal(data[2], 12.5); // time
  assert.equal(data[12], 1400); // base_m
  assert.equal(data[13], 3800); // top_m = 1400 + 2400
  assert.equal(data[15], Math.fround(0.35)); // cirrus_coverage
  assert.equal(data[16], Math.fround(0.65)); // cloud_type
  // Energy-conserving MS bounds: msScattering <= 0.82, msExtinction in [0.15, 0.85]
  assert.ok(data[27] > 0 && data[27] <= 0.8201, `msScattering must stay energy-conserving: ${data[27]}`);
  assert.ok(data[31] >= 0.149 && data[31] <= 0.8501, `msExtinction out of range: ${data[31]}`);
  // W6 lightning slots: vec4 #16 (floats 64..67) & vec4 #17 (floats 68..71)
  assert.deepEqual([...data.slice(64, 68)], [100, 2200, -500, 1200]);
  assert.deepEqual([...data.slice(68, 72)], [18, 22, 34, Math.fround(0.8)]);
});

test("W3-R provenance manifests exist and retired legacy binary cloud assets remain absent", async () => {
  const retired = new URL("../../src/render/assets/clouds/shape.bin", import.meta.url);
  await assert.rejects(() => access(retired), /ENOENT/);

  for (const file of [
    "LICENSE-WickedEngine.txt",
    "LICENSE-TileableVolumeNoise.txt",
    "LICENSE-Takram.txt",
    "source.json",
  ]) {
    const url = new URL(`../../src/render/assets/clouds/${file}`, import.meta.url);
    await access(url);
  }
  const sourceJson = JSON.parse(
    await readFile(new URL("../../src/render/assets/clouds/source.json", import.meta.url), "utf8")
  );
  assert.equal(sourceJson.upstreams.length, 3);
  assert.ok(sourceJson.upstreams.some((u) => u.commit === "accaa68f838f95ec4b381f877cc86fcee9f4b60b"));
  assert.ok(sourceJson.upstreams.some((u) => u.commit === "1f879a26b89aaa4b5a7f112f14ec149d08057661"));
  assert.ok(sourceJson.upstreams.some((u) => u.commit === "b012ad06d858fc035d88aacfd73f092f93c994e4"));
});

test("W3-R anti-shortcut WGSL contracts: WickedEngine 4-octave MS, sebh tiling, Takram resolve, Gaussian bilateral upsample", async () => {
  // 1. Noise bake: WickedEngine + sebh positive-modulo tiling, zero [0.50, 0.96] truncation
  assert.match(CLOUD_BAKE_BASE_SHAPE_WGSL, /cloud_dilate_perlin_worley/);
  assert.match(CLOUD_BAKE_BASE_SHAPE_WGSL, /cloud_get_perlin_7_octaves/);
  assert.match(CLOUD_BAKE_BASE_SHAPE_WGSL, /cloud_get_worley_3_octaves/);
  assert.match(CLOUD_BAKE_BASE_SHAPE_WGSL, /cloud_pos_mod3/);
  assert.doesNotMatch(CLOUD_BAKE_BASE_SHAPE_WGSL, /0\.50,\s*0\.96/);
  assert.match(CLOUD_BAKE_DETAIL_EROSION_WGSL, /cloud_get_worley_3_octaves/);
  assert.match(CLOUD_BAKE_CURL_WGSL, /cloud_curl_noise/);
  assert.match(CLOUD_BAKE_WEATHER_MAP_WGSL, /cloud_dilate_perlin_worley/);

  // 2. Clouds lighting: 4-octave MS, VolumetricGroundContribution, SampleAmbientLight, 3-channel BSM, lightweight IBL
  assert.match(CLOUD_DENSITY_AND_LIGHTING_WGSL, /cloud_sample_anvil_deformation/);
  assert.match(CLOUD_DENSITY_AND_LIGHTING_WGSL, /cloud_sample_participating_media/);
  assert.match(CLOUD_DENSITY_AND_LIGHTING_WGSL, /cloud_volumetric_shadow/);
  assert.match(CLOUD_DENSITY_AND_LIGHTING_WGSL, /cloud_volumetric_ground_contribution/);
  assert.match(CLOUD_DENSITY_AND_LIGHTING_WGSL, /cloud_sample_ambient_light/);
  assert.match(CLOUD_SOLAR_WGSL, /cloud_bsm_optical_depth/);
  assert.doesNotMatch(CLOUD_DENSITY_AND_LIGHTING_WGSL, /silver_boost|silver_lining/);
  assert.doesNotMatch(CLOUD_DENSITY_AND_LIGHTING_WGSL, /\*\s*2\.8/);
  assert.doesNotMatch(CLOUD_DENSITY_AND_LIGHTING_WGSL, /\*\s*1\.45/);
  // Lightweight IBL must NOT delegate to full cloud_march_ray; USGRF Pillar 1 reads 1-tap CloudLightGrid
  assert.doesNotMatch(CLOUD_IBL_WGSL, /cloud_march_ray/);
  assert.match(CLOUD_IBL_WGSL, /cloud_sample_light_grid/);

  // 3. CloudView: HZB single-tap depth, Takram 5-tap Catmull-Rom + clipAABB + getClosestFragment, zero nested depth loop
  const cloudViewSrc = await readFile(
    new URL("../../src/render/environment/CloudView.ts", import.meta.url),
    "utf8"
  );
  assert.match(cloudViewSrc, /cloud_sample_catmull_rom/);
  assert.match(cloudViewSrc, /cloud_clip_aabb/);
  assert.match(cloudViewSrc, /cloud_get_closest_fragment/);
  assert.match(cloudViewSrc, /cloud_sample_farthest_reverse_z/);
  assert.doesNotMatch(cloudViewSrc, /for\s*\(var dy = 0u;\s*dy < divisor/);

  // 4. EnvironmentResolvePass: WickedEngine Gaussian bilateral upsample
  const resolveSrc = await readFile(
    new URL("../../src/render/passes/EnvironmentResolvePass.ts", import.meta.url),
    "utf8"
  );
  assert.match(resolveSrc, /cloud_upsample_gaussian/);
  assert.match(resolveSrc, /cloud_upsample_bilateral/);
});

test("W3-R CloudResources & CloudView enforce strictly distinct 3-tier VRAM and 0 B idle release (Anchor A5)", (t) => {
  const prevBuf = globalThis.GPUBufferUsage;
  const prevTex = globalThis.GPUTextureUsage;
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8, STORAGE: 128, COPY_SRC: 4 };
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_DST: 2, COPY_SRC: 1 };
  t.after(() => {
    if (prevBuf === undefined) delete globalThis.GPUBufferUsage;
    else globalThis.GPUBufferUsage = prevBuf;
    if (prevTex === undefined) delete globalThis.GPUTextureUsage;
    else globalThis.GPUTextureUsage = prevTex;
  });

  const destroyedTextures = [];
  const mockDevice = {
    limits: { maxTextureDimension3D: 2048, maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 },
    createBuffer: ({ size }) => ({
      size,
      destroy() {},
    }),
    createTexture: ({ size, format }) => {
      const tex = {
        width: size[0],
        height: size[1],
        depthOrArrayLayers: size[2] ?? 1,
        format,
        createView: () => ({}),
        destroy() {
          destroyedTextures.push(tex);
        },
      };
      return tex;
    },
    createSampler: () => ({}),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  };

  const resources = new CloudResources(mockDevice);
  assert.equal(resources.evidence.noiseBaked, false);
  assert.equal(resources.evidence.bytes, 0);

  const view = new CloudView(mockDevice);
  assert.equal(view.allocatedBytes, 0);
  assert.equal(view.evidence, null);

  // Verify 1080p 3-tier VRAM is strictly monotonic: performance < balanced < quality
  const perfSpec = CLOUD_QUALITY_SPECS.performance;
  view.allocate(1920, 1080, perfSpec.viewDivisor, perfSpec.viewPhaseStride);
  const perfBytes = view.allocatedBytes;
  assert.equal(view.evidence.width, 480);
  assert.equal(view.evidence.renderWidth, 240);

  const balSpec = CLOUD_QUALITY_SPECS.balanced;
  view.allocate(1920, 1080, balSpec.viewDivisor, balSpec.viewPhaseStride);
  const balBytes = view.allocatedBytes;
  assert.equal(view.evidence.width, 960);
  assert.equal(view.evidence.renderWidth, 480);

  const qualSpec = CLOUD_QUALITY_SPECS.quality;
  view.allocate(1920, 1080, qualSpec.viewDivisor, qualSpec.viewPhaseStride);
  const qualBytes = view.allocatedBytes;
  assert.equal(view.evidence.width, 960);
  assert.equal(view.evidence.renderWidth, 960);

  assert.ok(
    perfBytes < balBytes && balBytes < qualBytes,
    `3-tier CloudView VRAM must be strictly monotonic: perf=${perfBytes}, bal=${balBytes}, qual=${qualBytes}`
  );

  resources.releaseIdle(Promise.resolve());
  view.release(Promise.resolve());
  assert.equal(resources.evidence.bytes, 0);
  assert.equal(view.allocatedBytes, 0);

  resources.destroy();
  view.destroy();
  assert.ok(destroyedTextures.length >= 1);
});
