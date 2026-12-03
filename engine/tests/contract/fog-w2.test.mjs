import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";
import "../webgpu-test-globals.mjs";
import { Scene, DEFAULT_LIGHT_SHAFTS_SETTINGS } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import {
  FROXEL_QUALITY_DIMS,
  FogView,
  froxelVolumeSetBytes,
  packFogParameters,
} from "../../.test-dist/render/environment/FogView.js";
import {
  GLOBAL_WIND_GUST_BYTES,
  GlobalWindField,
  packGlobalWindUniform,
} from "../../.test-dist/render/environment/GlobalWindField.js";
import { GLOBAL_WIND_UNIFORM_BYTES } from "../../.test-dist/shaders/atmosphere/wind.js";
import { FOG_UNIFORM_BYTES } from "../../.test-dist/shaders/atmosphere/height_fog.js";
import {
  VOLUMETRIC_FOG_INTEGRATE_WGSL,
  volumetricFogInjectScatterWgsl,
} from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import {
  LIGHT_SHAFTS_OCCLUSION_WGSL,
  LIGHT_SHAFTS_RADIAL_BLUR_WGSL,
  LIGHT_SHAFTS_UNIFORM_BYTES,
} from "../../.test-dist/shaders/atmosphere/light_shafts.js";
import { LightShaftsPass } from "../../.test-dist/render/environment/LightShaftsPass.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import {
  DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  PhysicalEnvironmentInput,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";

globalThis.GPUBufferUsage ??= { UNIFORM: 1, COPY_DST: 2, COPY_SRC: 4, STORAGE: 128 };
globalThis.GPUTextureUsage ??= { STORAGE_BINDING: 4, TEXTURE_BINDING: 8, COPY_SRC: 16, COPY_DST: 32 };

function createFakeGpuDevice() {
  let textureCount = 0;
  let bufferCount = 0;
  let computePasses = 0;
  const destroyedTextures = [];
  const destroyedBuffers = [];
  const makeView = () => ({ label: "view" });
  const device = {
    features: new Set(),
    limits: { maxStorageBuffersPerShaderStage: 16 },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
    },
    createShaderModule() {
      return { getCompilationInfo: async () => ({ messages: [] }) };
    },
    createBindGroupLayout() {
      return {};
    },
    createPipelineLayout() {
      return {};
    },
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBindGroup() {
      return {};
    },
    createSampler() {
      return {};
    },
    createBuffer(desc) {
      bufferCount++;
      const buf = {
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        getMappedRange() {
          return new ArrayBuffer(desc.size);
        },
        unmap() {},
        destroy() {
          this.destroyed = true;
          destroyedBuffers.push(this);
        },
      };
      return buf;
    },
    createTexture(desc) {
      textureCount++;
      const tex = {
        label: desc.label ?? "",
        size: desc.size,
        dimension: desc.dimension ?? "2d",
        format: desc.format,
        destroyed: false,
        createView: makeView,
        destroy() {
          this.destroyed = true;
          destroyedTextures.push(this);
        },
      };
      return tex;
    },
    createCommandEncoder() {
      return {
        beginComputePass() {
          computePasses++;
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
          };
        },
        finish() {
          return {};
        },
      };
    },
    get stats() {
      return { textureCount, bufferCount, computePasses, destroyedTextures, destroyedBuffers };
    },
  };
  return device;
}

function createFakeCommand(device) {
  const gpu_encoder = device.createCommandEncoder();
  return {
    device,
    gpu_encoder,
    writeBuffer() {},
  };
}

test("GlobalWindField packs 64B uniform, integrates advection monotonically without teleporting, and handles abort/retry", async () => {
  assert.equal(GLOBAL_WIND_UNIFORM_BYTES, 64);
  assert.equal(GLOBAL_WIND_GUST_BYTES, 256 * 256 * 8);

  const bytes = packGlobalWindUniform(
    {
      revision: 3,
      direction: [0.6, 0.8],
      speedMetersPerSecond: 10,
      gustStrength: 0.4,
      gustFrequencyHz: 0.25,
    },
    5.0,
    12.5,
    -4.25
  );
  assert.equal(bytes.byteLength, 64);
  const f32 = new Float32Array(bytes);
  assert.ok(Math.abs(f32[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(f32[1] - 0.8) < 1e-6);
  assert.equal(f32[2], 10);
  assert.ok(Math.abs(f32[3] - 0.4) < 1e-6);
  assert.equal(f32[4], 12.5);
  assert.equal(f32[5], -4.25);
  assert.equal(f32[6], 5.0);
  assert.equal(f32[7], 0.25);

  const device = createFakeGpuDevice();
  const wind = new GlobalWindField(device);
  await wind.preparePipelines();

  const enc = device.createCommandEncoder();
  const writes = [];
  const writeBuf = (_buf, data) => writes.push(new Float32Array(data.slice(0)));

  const w1 = { revision: 1, direction: [1, 0], speedMetersPerSecond: 10, gustStrength: 0.2, gustFrequencyHz: 0.1 };
  wind.record(enc, w1, 0.0, writeBuf);
  wind.commit();
  assert.deepEqual(wind.advectOffsetMeters, [0, 0]);

  wind.record(enc, w1, 2.0, writeBuf);
  wind.commit();
  assert.ok(Math.abs(wind.advectOffsetMeters[0] - 20.0) < 1e-6);

  // Changing wind speed dramatically from 10 to 50 m/s at t=3.0 must add only +50 m (total 70), NOT jump to 50*3=150!
  const w2 = { revision: 2, direction: [1, 0], speedMetersPerSecond: 50, gustStrength: 0.2, gustFrequencyHz: 0.1 };
  wind.record(enc, w2, 3.0, writeBuf);
  // Abort before commit restores prior offset (20.0).
  wind.abort();
  assert.ok(Math.abs(wind.advectOffsetMeters[0] - 20.0) < 1e-6);

  wind.record(enc, w2, 3.0, writeBuf);
  wind.commit();
  assert.ok(Math.abs(wind.advectOffsetMeters[0] - 70.0) < 1e-6);
  wind.destroy();
});

test("SceneVolumetrics validates dual-layer height fog, Froxel tiers, and independent light shafts", () => {
  const scene = new Scene();
  assert.equal(scene.volumetrics.enabled, false);
  assert.equal(scene.volumetrics.lightShaftsEnabled, false);
  assert.equal(scene.volumetrics.heightFog.froxelQuality, "balanced");
  assert.equal(scene.volumetrics.heightFog.froxelMaxDistance, 300.0);
  assert.equal(DEFAULT_LIGHT_SHAFTS_SETTINGS.enabled, false);

  // Light shafts can be enabled independently of fog.
  scene.volumetrics.configureLightShafts({ enabled: true, intensity: 0.75, decay: 0.94 });
  assert.equal(scene.volumetrics.lightShaftsEnabled, true);
  assert.equal(scene.volumetrics.enabled, false);
  assert.equal(scene.volumetrics.lightShafts.intensity, 0.75);

  // Reject invalid parameters without mutating current state.
  const prevFog = scene.volumetrics.heightFog;
  for (const bad of [
    { froxelNear: 100, froxelMaxDistance: 50 },
    { froxelQuality: "ultra" },
    { temporalBlend: 1.5 },
    { secondDensity: -0.1 },
    { skyContribution: NaN },
    { startDistance: -5 },
    { maxOpacity: 1.2 },
    { maxOpacity: -0.1 },
    { inscatterExponent: -1 },
    { inscatterColor: [-0.5, 1, 1] },
    { emissiveColor: [-0.1, 0, 0] },
    { emissiveColor: [0, NaN, 0] },
  ]) {
    assert.throws(() => scene.volumetrics.configureHeight(bad), RangeError);
  }
  assert.deepEqual(scene.volumetrics.heightFog, prevFog);

  // Accept valid WickedEngine/UE5 height fog controls and Godot spatialFilter toggle.
  scene.volumetrics.configureHeight({
    startDistance: 25,
    maxOpacity: 0.75,
    inscatterColor: [1.0, 0.85, 0.6],
    emissiveColor: [0.08, 0.12, 0.18],
    inscatterExponent: 6,
    spatialFilter: false,
  });
  assert.equal(scene.volumetrics.heightFog.startDistance, 25);
  assert.equal(scene.volumetrics.heightFog.maxOpacity, 0.75);
  assert.deepEqual(scene.volumetrics.heightFog.inscatterColor, [1.0, 0.85, 0.6]);
  assert.deepEqual(scene.volumetrics.heightFog.emissiveColor, [0.08, 0.12, 0.18]);
  assert.equal(scene.volumetrics.heightFog.inscatterExponent, 6);
  assert.equal(scene.volumetrics.heightFog.spatialFilter, false);

  const prevShafts = scene.volumetrics.lightShafts;
  for (const bad of [
    { decay: 0.1 },
    { decay: 1.0 },
    { intensity: -1 },
    { maxDistance: 0 },
  ]) {
    assert.throws(() => scene.volumetrics.configureLightShafts(bad), RangeError);
  }
  assert.deepEqual(scene.volumetrics.lightShafts, prevShafts);
});

test("FogView respects exact 3-tier VRAM footprints and guarantees 0 VRAM when disabled", async () => {
  assert.equal(FOG_UNIFORM_BYTES, 320);
  assert.equal(LIGHT_SHAFTS_UNIFORM_BYTES, 48);

  // Exact VRAM footprints for 3 × rgba16float 3D volumes (scatterA, scatterB, integrated):
  assert.deepEqual(FROXEL_QUALITY_DIMS.performance, [128, 72, 64]);
  assert.deepEqual(FROXEL_QUALITY_DIMS.balanced, [160, 90, 64]);
  assert.deepEqual(FROXEL_QUALITY_DIMS.quality, [160, 90, 96]);
  assert.equal(froxelVolumeSetBytes("performance"), 128 * 72 * 64 * 8 * 3); // 14,155,776 B (13.50 MiB)
  assert.equal(froxelVolumeSetBytes("balanced"), 160 * 90 * 64 * 8 * 3); // 22,118,400 B (21.09 MiB)
  assert.equal(froxelVolumeSetBytes("quality"), 160 * 90 * 96 * 8 * 3); // 33,177,600 B (31.64 MiB)

  const device = createFakeGpuDevice();
  const fogView = new FogView(device);
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 16 / 9, 0.5, 5000);
  const command = createFakeCommand(device);

  // Disabled fog allocates strictly 0 Froxel VRAM (only 1x1x1 dummy view).
  const disabledFrame = fogView.stage(command, scene, camera);
  assert.equal(disabledFrame.enabled, false);
  assert.equal(disabledFrame.froxelEnabled, false);
  assert.equal(fogView.allocatedFroxelBytes, 0);

  // Enabling balanced Froxel allocates exact 21.09 MiB.
  scene.volumetrics.configureHeight({ enabled: true, froxelEnabled: true, froxelQuality: "balanced" });
  const activeFrame = fogView.stage(command, scene, camera);
  assert.equal(activeFrame.enabled, true);
  assert.equal(activeFrame.froxelEnabled, true);
  assert.equal(fogView.allocatedFroxelBytes, froxelVolumeSetBytes("balanced"));
  fogView.commit(Promise.resolve());

  // Releasing when turned off returns VRAM to 0 after fence.
  scene.volumetrics.configureHeight({ enabled: false });
  fogView.release(Promise.resolve());
  await Promise.resolve();
  assert.equal(fogView.allocatedFroxelBytes, 0);

  // LightShaftsPass disabled allocates strictly 0 VRAM and encodes 0 passes.
  const shafts = new LightShaftsPass(device);
  assert.equal(shafts.allocatedBytes, 0);
  const out = shafts.encode(command, {
    settings: scene.volumetrics.lightShafts,
    environment: scene.physical_environment.snapshot(),
    viewProjection: camera.projectionMatrix,
    cameraPosition: [0, 2, 0],
    cameraForward: [0, 0, -1],
    sceneDepth: { label: "depth" },
    internalWidth: 1920,
    internalHeight: 1080,
    frameIndex: 0,
  });
  assert.equal(out, null);
  assert.equal(shafts.allocatedBytes, 0);

  const packed = packFogParameters({
    invViewProj: new Float32Array(16),
    prevViewProj: new Float32Array(16),
    cameraWorld: [1, 2, 3],
    prevCameraWorld: [4, 5, 6],
    cameraForward: [0, 0, -1],
    startDistance: 12.5,
    froxelNear: 0.5,
    froxelFar: 300,
    grid: [160, 90, 64],
    primaryScattering: [0.004, 0.0045, 0.005],
    primaryExtinction: [0.005, 0.0055, 0.006],
    g: 0.65,
    baseHeight: 0,
    heightFalloff: 0.02,
    secondBaseHeight: -10,
    secondHeightFalloff: 0.1,
    secondDensity: 0.5,
    noiseStrength: 0.3,
    noiseScale: 0.02,
    temporalBlend: 0.9,
    maxDistance: 50000,
    flags: 1,
    volumeCount: 0,
    frameIndex: 7,
    localLightCount: 0,
    lightningFlash: [0, 0, 0],
    skyContribution: 1.0,
    inscatterColor: [1.0, 0.8, 0.5],
    emissiveColor: [0.1, 0.2, 0.3],
    maxOpacity: 0.65,
    inscatterExponent: 4.0,
    spatialFilterStrength: 1.0,
  });
  assert.equal(packed.byteLength, 320);
  const f32 = new Float32Array(packed);
  assert.equal(f32[66], -1);
  assert.equal(f32[67], 12.5);
  assert.ok(Math.abs(f32[69] - 0.8) < 1e-6);
  assert.ok(Math.abs(f32[71] - 0.65) < 1e-6);
  assert.equal(f32[72], 4.0);
  assert.equal(f32[73], 1.0);
  assert.ok(Math.abs(f32[74] - 0.1) < 1e-6);
  assert.ok(Math.abs(f32[75] - 0.2) < 1e-6);
  assert.equal(f32[76], 4.0);
  assert.equal(f32[77], 5.0);
  assert.equal(f32[78], 6.0);
  assert.ok(Math.abs(f32[79] - 0.3) < 1e-6);

  fogView.destroy();
  shafts.destroy();
});

test("PhysicalEnvironmentRuntime syncs aerialStartDistanceKm (Anchor A3) without rebuilding World optical LUTs", async () => {
  const device = createFakeGpuDevice();
  const runtime = new PhysicalEnvironmentRuntime(device);
  await runtime.preparePipelines(false);

  const input = new PhysicalEnvironmentInput();
  const enc = device.createCommandEncoder();
  const writeBuf = () => {};

  const snap0 = input.snapshot();
  const gen0 = runtime.record(enc, snap0, writeBuf);
  runtime.commit(gen0, Promise.resolve());
  const passesAfterInitial = device.stats.computePasses;
  assert.ok(passesAfterInitial > 0, "Initial record builds World LUTs");

  // Sync aerialStartDistanceKm from 0.0 to 0.3 (Froxel active) — must NOT rebuild World LUTs!
  const snap1 = {
    ...snap0,
    optical: { ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE, aerialStartDistanceKm: 0.3 },
  };
  const gen1 = runtime.record(enc, snap1, writeBuf);
  runtime.commit(gen1, Promise.resolve());
  assert.equal(
    device.stats.computePasses,
    passesAfterInitial,
    "Changing aerialStartDistanceKm must not rebuild World optical LUTs"
  );
  runtime.destroy();
});

test("Retired W2 legacy files (WeatherEndpoints, CloudDemand) are deleted from disk (Anchor A6)", async () => {
  const retired = [
    "../../src/render/environment/WeatherEndpoints.ts",
    "../../src/shaders/weather_endpoints.ts",
    "../../src/shaders/weather_endpoint_abi.ts",
    "../../src/render/environment/CloudDemand.ts",
  ];
  for (const rel of retired) {
    await assert.rejects(
      () => access(new URL(rel, import.meta.url)),
      { code: "ENOENT" },
      `Retired file must not exist: ${rel}`
    );
  }
});

test("W2-R faithful Godot 4 + WickedEngine shader provenance and anti-shortcut markers hold", async () => {
  const injectWgsl = volumetricFogInjectScatterWgsl(false, true);
  assert.match(injectWgsl, /FOG_HALTON_MAP/, "Must use Godot 4 16-frame Halton table");
  assert.match(injectWgsl, /0x45d9f3bu/, "Must use Godot 4 integer hash3f");
  assert.match(injectWgsl, /reproject_amount/, "Must use reprojection-first conditional jitter");
  assert.match(injectWgsl, /local_light_cluster\(/, "Must use 3D clustered LocalLightWork lookup");
  assert.match(injectWgsl, /local_light_lookup/, "Must read LocalLightLookup cluster table");
  assert.match(injectWgsl, /prev_camera_world_and_pad/, "Must compute view-ray parallax against previous camera world position");
  assert.doesNotMatch(injectWgsl, /43758\.5453/, "Must not use legacy sin-dot pseudo-random jitter");
  assert.doesNotMatch(injectWgsl, /min\(fog\.control_and_counts\.w,\s*64u\)/, "Must not cap local lights at 64");

  assert.match(VOLUMETRIC_FOG_INTEGRATE_WGSL, /FOG_FLAG_SPATIAL_FILTER_BIT/, "Integrate must support spatial cross filter");
  assert.match(VOLUMETRIC_FOG_INTEGRATE_WGSL, /fog_sanitize_vec4/, "Integrate must sanitize NaN/Inf");
  assert.match(LIGHT_SHAFTS_OCCLUSION_WGSL, /cloud_luminance/, "LightShafts occlusion must couple cloud transmittance");
  assert.match(LIGHT_SHAFTS_RADIAL_BLUR_WGSL, /sample_count:\s*u32\s*=\s*48u/, "LightShafts blur must use 48 taps");

  for (const rel of [
    "../../src/render/assets/fog/LICENSE",
    "../../src/render/assets/fog/LICENSE-WickedEngine.txt",
    "../../src/render/assets/fog/source.json",
  ]) {
    await access(new URL(rel, import.meta.url));
  }
  const sourceJson = JSON.parse(
    await readFile(new URL("../../src/render/assets/fog/source.json", import.meta.url), "utf8")
  );
  assert.equal(sourceJson.commit, "40be60ed71f431c4907e4e3f82607fd2d62f4387");
  assert.equal(sourceJson.secondaryReferences[0].commit, "accaa68f838f95ec4b381f877cc86fcee9f4b60b");
});
