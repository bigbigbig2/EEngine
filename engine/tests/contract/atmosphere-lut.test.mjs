import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import "../webgpu-test-globals.mjs";
import {
  AtmosphereLutResources,
  WORLD_ATMOSPHERE_LUT_BYTES,
} from "../../.test-dist/render/environment/AtmosphereLutResources.js";
import {
  AtmosphereView,
  VIEW_ATMOSPHERE_LUT_BYTES,
} from "../../.test-dist/render/environment/AtmosphereView.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import {
  DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  packPhysicalAtmosphereUniform,
  PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../.test-dist/shaders/atmosphere/runtime.js";
import { ATMOSPHERE_CELESTIAL_WGSL } from "../../.test-dist/shaders/atmosphere/celestial.js";

globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, COPY_SRC: 4 };
globalThis.GPUTextureUsage = { STORAGE_BINDING: 4, TEXTURE_BINDING: 8, COPY_SRC: 16 };

test("Hillaire 2020 atmosphere port has MIT provenance and legacy Takram assets are retired", () => {
  const root = new URL("../../src/render/assets/atmosphere/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("source.json", root), "utf8"));
  assert.equal(manifest.name, "UnrealEngineSkyAtmosphere");
  assert.equal(manifest.repository, "https://github.com/sebh/UnrealEngineSkyAtmosphere");
  assert.equal(manifest.license, "MIT");
  assert.match(manifest.commit, /^[0-9a-f]{40}$/);
  const license = readFileSync(new URL("LICENSE-UnrealEngineSkyAtmosphere.txt", root), "utf8");
  assert.match(license, /MIT License/);
  const wickedRef = manifest.secondaryReferences?.find((entry) => entry.name === "WickedEngine");
  assert.ok(wickedRef, "W1-R WickedEngine secondary reference must be recorded");
  assert.equal(wickedRef.license, "MIT");
  assert.match(wickedRef.commit, /^[0-9a-f]{40}$/);
  const wickedLicense = readFileSync(new URL("LICENSE-WickedEngine.txt", root), "utf8");
  assert.match(wickedLicense, /MIT License/);
  assert.equal(existsSync(new URL("../../src/render/assets/takram", import.meta.url)), false);
  assert.equal(existsSync(new URL("../../src/shaders/atmosphere/lut.ts", import.meta.url)), false);
  assert.equal(WORLD_ATMOSPHERE_LUT_BYTES, (256 * 64 + 32 * 32 + 192 * 108 + 64 * 16) * 8);
  assert.equal(VIEW_ATMOSPHERE_LUT_BYTES, (192 * 108 + 32 * 32 * 32) * 8);
  // W1-R anti-regression: legacy hardcoded-Earth transitional helpers removed; no 128 km slice<0.5 jump.
  assert.equal(ATMOSPHERE_RUNTIME_WGSL.includes("atmosphere_cloud_segment"), false);
  assert.equal(ATMOSPHERE_RUNTIME_WGSL.includes("atmosphere_sky_transport_cloud"), false);
  assert.equal(ATMOSPHERE_RUNTIME_WGSL.includes("if (slice < 0.5)"), false);
  assert.equal(ATMOSPHERE_RUNTIME_WGSL.includes("vec3f(0.28, 0.42, 0.72)"), false);
  assert.ok(ATMOSPHERE_CELESTIAL_WGSL.includes("atmosphere_moon_crater_field"));
  assert.ok(ATMOSPHERE_CELESTIAL_WGSL.includes("for (var dy = -1; dy <= 1; dy++)"));
  assert.ok(ATMOSPHERE_CELESTIAL_WGSL.includes("time_seconds: f32"));
});

function harness() {
  const dispatches = [];
  const writes = [];
  let destroyed = 0;
  let destroyedTextures = 0;
  const textures = [];
  const device = {
    queue: {
      onSubmittedWorkDone: () => Promise.resolve(),
      writeBuffer: (buffer, offset, data) => writes.push({ buffer, offset, data }),
    },
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureDimension3D: 2048,
      maxTextureArrayLayers: 256,
      maxStorageTexturesPerShaderStage: 4,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeZ: 64,
      maxComputeWorkgroupStorageSize: 16384,
    },
    createTexture: (descriptor) => {
      const texture = {
        ...descriptor,
        destroyed: false,
        createView: () => ({ texture }),
        destroy: () => {
          assert.equal(texture.destroyed, false, `Texture destroyed twice: ${descriptor.label}`);
          texture.destroyed = true;
          destroyed++;
          destroyedTextures++;
        },
      };
      textures.push(texture);
      return texture;
    },
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBuffer: (descriptor) => ({
      label: descriptor?.label ?? "buffer",
      size: descriptor?.size ?? 208,
      getMappedRange: () => new ArrayBuffer(descriptor?.size ?? 208),
      unmap() {},
      destroy: () => destroyed++,
    }),
    createShaderModule: () => ({}),
    createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
  };
  const encoder = {
    beginComputePass: ({ label }) => ({
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups: (...size) => dispatches.push([label, size]),
      end() {},
    }),
  };
  const command = {
    gpu_encoder: encoder,
    writeBuffer: (buffer, offset, data) => writes.push({ buffer, offset, data }),
  };
  return {
    device,
    encoder,
    command,
    dispatches,
    writes,
    textures,
    destroyed: () => destroyed,
    destroyedTextures: () => destroyedTextures,
  };
}

test("aborted LUT encoding is regenerated; only successful submission publishes the complete Hillaire 4-LUT", async () => {
  const h = harness();
  const luts = new AtmosphereLutResources(h.device);
  await luts.preparePipelines();
  const first = luts.record(h.encoder);
  assert.equal(luts.ready, false);
  assert.throws(() => luts.record(h.encoder), /recorded/);
  luts.abort(first);
  const second = luts.record(h.encoder);
  assert.throws(() => luts.commit(first), /Stale/);
  luts.commit(second);
  assert.equal(luts.ready, true);
  assert.equal(luts.record(h.encoder), null);
  assert.deepEqual(h.dispatches.slice(0, 4), [
    ["Atmosphere/Transmittance", [32, 8, 1]],
    ["Atmosphere/MultiScattering", [32, 32, 1]],
    ["Atmosphere/WorldSkyView", [24, 14, 1]],
    ["Atmosphere/SkyIrradiance", [8, 2, 1]],
  ]);
  assert.equal(h.dispatches.length, 8);
  luts.destroy();
  luts.destroy();
  // 4 LUT textures + 1 skyViewUniform + 1 defaultParameters = 6 resources.
  assert.equal(h.destroyed(), 6);
  assert.equal(h.destroyedTextures(), 4);
  assert.throws(() => luts.record(h.encoder), /destroyed/);
});

test("unsupported atmosphere limits fail before allocating resources", async () => {
  const h = harness();
  h.device.limits.maxComputeWorkgroupSizeZ = 32;
  h.device.createTexture = () => assert.fail("allocation before capability check");
  assert.throws(() => new AtmosphereLutResources(h.device), /limits/);
});

test("split optical vs celestial dirty tracking updates only affected Hillaire LUTs", async () => {
  const h = harness();
  const environment = new PhysicalEnvironmentRuntime(h.device);
  await environment.preparePipelines();
  const initial = {
    lutGeneration: 1,
    solarEnabled: true,
    source: "physical",
    timeSeconds: 0,
    worldToUnit: 0.001,
    sunDirectionWorld: [0, 1, 0],
    sunIrradiance: [1, 1, 1],
    skyLuminanceScale: 1,
    lightingDiagnostic: "all",
    aerialPerspectiveEnabled: true,
    shadowLength: [0, 0],
  };

  // Frame 0: initial build dispatches all 4 World LUTs.
  const first = environment.record(h.encoder, initial);
  environment.commit(first, Promise.resolve());
  const lutDispatches = () => h.dispatches.filter(([label]) => label.startsWith("Atmosphere/"));
  assert.equal(lutDispatches().length, 4);

  // Diagnostic / luminance-scale edit: 0 LUT dispatches.
  const diagSnapshot = {
    ...initial,
    skyLuminanceScale: 1.5,
    lightingDiagnostic: "specular-only",
    aerialPerspectiveEnabled: false,
  };
  const diagnostic = environment.record(h.encoder, diagSnapshot);
  let parameters;
  environment.writeParameters((_buffer, data) => {
    parameters = new DataView(data);
  });
  assert.equal(parameters.byteLength, PHYSICAL_ATMOSPHERE_UNIFORM_BYTES);
  assert.equal(parameters.getFloat32(32, true), 1.5);
  assert.equal(parameters.getUint32(36, true), 3);
  assert.equal(parameters.getUint32(40, true), 1);
  environment.abort(diagnostic);
  assert.equal(environment.state.active.snapshot.lightingDiagnostic, "all");
  environment.commit(environment.record(h.encoder, diagSnapshot), Promise.resolve());
  assert.equal(lutDispatches().length, 4, "diagnostic/scale edit must not regenerate any LUT");

  // Advancing only timeSeconds (weather/wind/cloud clock) must hit the environment cache
  // so queryGeneration stays constant and GI does not trigger spurious lighting-event rebuilds.
  const genBeforeTick = environment.queryGeneration;
  const tickResult = environment.record(h.encoder, { ...diagSnapshot, timeSeconds: 12.5 });
  assert.equal(tickResult, null, "advancing only timeSeconds must hit PhysicalEnvironmentRuntime cache");
  assert.equal(environment.queryGeneration, genBeforeTick, "timeSeconds tick must keep queryGeneration stable");
  assert.equal(lutDispatches().length, 4, "timeSeconds tick must not regenerate any LUT");
  environment.commitViews(Promise.resolve());

  // Celestial / sun-direction edit: skips Transmittance & MultiScattering, updates only WorldSkyView & SkyIrradiance (2 dispatches).
  const beforeSun = lutDispatches().length;
  const sunEdited = {
    ...diagSnapshot,
    sunDirectionWorld: [0.6, 0.8, 0],
    sunIrradiance: [2, 1, 1],
    celestialRevision: 1,
  };
  environment.commit(environment.record(h.encoder, sunEdited), Promise.resolve());
  assert.deepEqual(
    lutDispatches().slice(beforeSun).map(([label]) => label),
    ["Atmosphere/WorldSkyView", "Atmosphere/SkyIrradiance"],
  );

  // Optical profile edit (haze / ozone): rebuilds all 4 World LUTs.
  const beforeOptical = lutDispatches().length;
  const hazy = {
    ...sunEdited,
    opticalRevision: 1,
    optical: {
      ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
      mieScattering: [0.012, 0.012, 0.012],
      mieExtinction: [0.014, 0.014, 0.014],
    },
  };
  environment.commit(environment.record(h.encoder, hazy), Promise.resolve());
  assert.deepEqual(
    lutDispatches().slice(beforeOptical).map(([label]) => label),
    [
      "Atmosphere/Transmittance",
      "Atmosphere/MultiScattering",
      "Atmosphere/WorldSkyView",
      "Atmosphere/SkyIrradiance",
    ],
  );
  environment.destroy();
});

test("replaced LUT generation retires 4 Hillaire LUTs only after the submitted frame completes", async () => {
  const h = harness();
  let complete;
  h.device.queue = {
    writeBuffer() {},
    onSubmittedWorkDone: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  };
  const environment = new PhysicalEnvironmentRuntime(h.device);
  await environment.preparePipelines();
  const snapshot = {
    lutGeneration: 1,
    solarEnabled: true,
    source: "physical",
    timeSeconds: 0,
    worldToUnit: 0.001,
    sunDirectionWorld: [0, 1, 0],
    sunIrradiance: [1, 1, 1],
    skyLuminanceScale: 1,
    lightingDiagnostic: "all",
    aerialPerspectiveEnabled: true,
    shadowLength: [0, 0],
  };
  let submittedComplete;
  const submitted = new Promise((resolve) => {
    submittedComplete = resolve;
  });
  environment.commit(environment.record(h.encoder, snapshot), submitted);
  const firstTextures = h.textures.slice();
  environment.commit(environment.record(h.encoder, { ...snapshot, lutGeneration: 2 }), submitted);
  await Promise.resolve();
  assert.equal(h.destroyed(), 0);
  complete?.();
  submittedComplete();
  await Promise.resolve();
  const retiredLabels = [
    "Atmosphere/transmittance",
    "Atmosphere/multiScattering",
    "Atmosphere/worldSkyView",
    "Atmosphere/irradiance",
  ];
  assert.deepEqual(
    firstTextures
      .filter((texture) => texture.destroyed)
      .map((texture) => texture.label)
      .sort(),
    retiredLabels.sort(),
  );
  assert.equal(h.destroyedTextures(), 4);
  assert.equal(firstTextures.find((texture) => texture.label === "PhysicalSkyIBL/DFG").destroyed, false);
  assert.ok(h.textures.slice(firstTextures.length).every((texture) => !texture.destroyed));
  environment.destroy();
});

test("AtmosphereView isolates per-View SkyView & AerialPerspective and skips redundant SkyView passes", async () => {
  const h = harness();
  const luts = new AtmosphereLutResources(h.device);
  await luts.preparePipelines();
  luts.commit(luts.record(h.encoder));
  const viewA = new AtmosphereView(h.device);
  const viewB = new AtmosphereView(h.device);
  await Promise.all([viewA.preparePipelines(), viewB.preparePipelines()]);
  const params = h.device.createBuffer({ size: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES });
  const invVP = new Float32Array(16);
  invVP[0] = invVP[5] = invVP[10] = invVP[15] = 1;
  const snapshot = {
    lutGeneration: 1,
    solarEnabled: true,
    source: "physical",
    timeSeconds: 0,
    worldToUnit: 0.001,
    sunDirectionWorld: [0, 1, 0],
    sunIrradiance: [1.474, 1.8504, 1.91198],
    skyLuminanceScale: 1,
    lightingDiagnostic: "all",
    aerialPerspectiveEnabled: true,
    shadowLength: [0, 0],
  };

  h.dispatches.length = 0;
  viewA.encode(h.command, {
    parameters: params,
    luts,
    snapshot,
    cameraPosition: [0, 2, 0],
    inverseViewProjection: invVP,
    environmentGeneration: 1,
  });
  viewB.encode(h.command, {
    parameters: params,
    luts,
    snapshot,
    cameraPosition: [0, 2500, 0],
    inverseViewProjection: invVP,
    environmentGeneration: 1,
  });
  assert.deepEqual(
    h.dispatches.map(([label]) => label),
    [
      "AtmosphereView/SkyView",
      "AtmosphereView/AerialPerspective",
      "AtmosphereView/SkyView",
      "AtmosphereView/AerialPerspective",
    ],
  );
  // Abort viewA, commit viewB: next frame viewA must rebuild SkyView while viewB skips SkyView.
  viewA.abort();
  viewB.commit();
  h.dispatches.length = 0;
  viewA.encode(h.command, {
    parameters: params,
    luts,
    snapshot,
    cameraPosition: [0, 2, 0],
    inverseViewProjection: invVP,
    environmentGeneration: 1,
  });
  viewB.encode(h.command, {
    parameters: params,
    luts,
    snapshot,
    cameraPosition: [10, 2502, 0],
    inverseViewProjection: invVP,
    environmentGeneration: 1,
  });
  assert.deepEqual(
    h.dispatches.map(([label]) => label),
    [
      "AtmosphereView/SkyView",
      "AtmosphereView/AerialPerspective",
      "AtmosphereView/AerialPerspective",
    ],
  );
  viewA.commit();
  viewB.commit();
  // Completely stationary frame on committed viewB must skip both SkyView and AerialPerspective.
  h.dispatches.length = 0;
  viewB.encode(h.command, {
    parameters: params,
    luts,
    snapshot,
    cameraPosition: [10, 2502, 0],
    inverseViewProjection: invVP,
    environmentGeneration: 1,
  });
  assert.deepEqual(h.dispatches, []);
  viewA.destroy();
  viewB.destroy();
  luts.destroy();
});

test("packPhysicalAtmosphereUniform encodes 208 B with stable legacy words and dynamic optical/celestial/ground fields", () => {
  const buf = packPhysicalAtmosphereUniform(
    {
      lutGeneration: 3,
      solarEnabled: true,
      source: "physical",
      timeSeconds: 12,
      worldToUnit: 0.001,
      sunDirectionWorld: [0, 0.8, 0.6],
      sunIrradiance: [1.5, 1.8, 1.9],
      skyLuminanceScale: 1.25,
      skyIblScale: 0.9,
      lightingDiagnostic: "all",
      aerialPerspectiveEnabled: true,
      shadowLength: [0, 0],
      optical: {
        ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
        miePhaseG: 0.85,
        aerialStartDistanceKm: 0.3,
        aerialMaxDistanceKm: 48.0,
      },
      celestial: {
        moonDirectionWorld: [0, -0.6, 0.8],
        moonIntensity: 0.12,
        nightAirglow: [0.001, 0.002, 0.003],
        starIntensity: 0.75,
        lightningSkyFlash: 0.5,
      },
    },
    7,
  );
  assert.equal(buf.byteLength, 208);
  const view = new DataView(buf);
  assert.ok(Math.abs(view.getFloat32(4, true) - 0.8) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(12, true) - 0.001) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(32, true) - 1.25) < 1e-6);
  assert.equal(view.getUint32(44, true), 0); // solar_disabled = 0
  assert.ok(Math.abs(view.getFloat32(48, true) - 0.9) < 1e-6); // sky_ibl_scale
  assert.ok(Math.abs(view.getFloat32(60, true) - 0.85) < 1e-6); // mie_phase_g
  assert.ok(Math.abs(view.getFloat32(108, true) - 0.3) < 1e-6); // aerial_start_distance_km
  assert.ok(Math.abs(view.getFloat32(124, true) - 48.0) < 1e-6); // aerial_max_distance_km
  assert.ok(Math.abs(view.getFloat32(140, true) - 0.12) < 1e-6); // moon_intensity
  assert.ok(Math.abs(view.getFloat32(156, true) - 0.75) < 1e-6); // star_intensity
  assert.ok(Math.abs(view.getFloat32(172, true) - 0.5) < 1e-6); // lightning_sky_flash
});
