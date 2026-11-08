import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import "../webgpu-test-globals.mjs";
import { AtmosphereLutResources } from "../../.test-dist/render/environment/AtmosphereLutResources.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 };
globalThis.GPUTextureUsage = { STORAGE_BINDING: 4, TEXTURE_BINDING: 8, COPY_SRC: 16 };

test("Non-Geospatial port has no direct or transitive Takram npm dependency", async () => {
  const lock = JSON.parse(
    readFileSync(new URL("../../../tools/atmosphere-port/package-lock.json", import.meta.url), "utf8"),
  );
  assert.equal(
    Object.keys(lock.packages).some((name) => name.includes("node_modules/@takram/")),
    false,
  );
  const manifest = JSON.parse(
    readFileSync(new URL("../../../tools/atmosphere-port/sources.json", import.meta.url), "utf8"),
  );
  assert.ok(manifest.files.some((file) => file.path.endsWith("NonGeospatial-Story.tsx")));
});

test("Takram copied assets match pinned LFS objects, not pointer files", async () => {
  const root = new URL("../../src/render/assets/takram/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("provenance.json", root), "utf8"));
  for (const file of manifest.files) {
    const data = readFileSync(new URL(file.path, root));
    assert.equal(data.length, file.bytes, file.path);
    assert.equal(createHash("sha256").update(data).digest("hex"), file.sha256, file.path);
  }
});

function harness() {
  const dispatches = [];
  let destroyed = 0;
  let destroyedTextures = 0;
  const textures = [];
  const device = {
    queue: { onSubmittedWorkDone: () => Promise.resolve() },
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
        createView: () => ({}),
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
    createBuffer: () => ({
      getMappedRange: () => new ArrayBuffer(96),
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
  return {
    device,
    encoder,
    dispatches,
    textures,
    destroyed: () => destroyed,
    destroyedTextures: () => destroyedTextures,
  };
}

test("aborted LUT encoding is regenerated; only successful submission publishes the complete generation", async () => {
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
    ["Atmosphere/MultipleScattering", [64, 64, 1]],
    ["Atmosphere/Scattering", [64, 32, 8]],
    ["Atmosphere/Irradiance", [8, 2, 1]],
  ]);
  assert.equal(h.dispatches.length, 8);
  luts.destroy();
  luts.destroy();
  assert.equal(h.destroyed(), 6);
  assert.throws(() => luts.record(h.encoder), /destroyed/);
});

test("unsupported atmosphere limits fail before allocating resources", async () => {
  const h = harness();
  h.device.limits.maxComputeWorkgroupSizeZ = 32;
  h.device.createTexture = () => assert.fail("allocation before capability check");
  assert.throws(() => new AtmosphereLutResources(h.device), /limits/);
});

test("sun and sky edits publish parameters without regenerating the fixed Earth LUT", async () => {
  const h = harness();
  const environment = new PhysicalEnvironmentRuntime(h.device);
  await environment.preparePipelines();
  const initial = {
    lutGeneration: 1,
    solarEnabled: true, source: "physical", timeSeconds: 0,
    worldToUnit: 0.001,
    sunDirectionWorld: [0, 1, 0],
    sunIrradiance: [1, 1, 1],
    skyLuminanceScale: 1,
    lightingDiagnostic: "all",
    aerialPerspectiveEnabled: true,
    shadowLength: [0, 0],
  };
  const first = environment.record(h.encoder, initial);
  environment.commit(first, Promise.resolve());
  const lutDispatches = () => h.dispatches.filter(([label]) => label.startsWith("Atmosphere/"));
  assert.equal(lutDispatches().length, 4);
  const second = environment.record(
    h.encoder,
    { ...initial, sunIrradiance: [2, 1, 1], skyLuminanceScale: 1.5 },
    [0, 0, 0],
  );
  let parameters;
  environment.writeParameters((_buffer, data) => {
    parameters = new DataView(data);
  });
  assert.equal(parameters.getFloat32(16, true), 2);
  assert.equal(parameters.getFloat32(32, true), 1.5);
  environment.commit(second, Promise.resolve());
  assert.equal(lutDispatches().length, 4);
  const dispatchCount = h.dispatches.length;
  const isolated = {
    ...initial,
    sunIrradiance: [2, 1, 1],
    skyLuminanceScale: 1.5,
    lightingDiagnostic: "specular-only",
    aerialPerspectiveEnabled: false,
  };
  const diagnostic = environment.record(h.encoder, isolated);
  environment.writeParameters((_buffer, data) => {
    parameters = new DataView(data);
  });
  assert.equal(parameters.getUint32(36, true), 3);
  assert.equal(parameters.getUint32(40, true), 1);
  environment.abort(diagnostic);
  assert.equal(environment.state.active.snapshot.lightingDiagnostic, "all");
  environment.commit(environment.record(h.encoder, isolated), Promise.resolve());
  assert.equal(h.dispatches.length, dispatchCount, "diagnostic must not regenerate LUT/IBL");
  environment.destroy();
});

test("replaced LUT generation retires only after the submitted frame completes", async () => {
  const h = harness();
  let complete;
  h.device.queue = {
    onSubmittedWorkDone: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  };
  const environment = new PhysicalEnvironmentRuntime(h.device);
  await environment.preparePipelines();
  const snapshot = {
    lutGeneration: 1,
    solarEnabled: true, source: "physical", timeSeconds: 0,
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
  // World LUT replacement alone retires five Earth LUTs on the submitted fence.
  // DFG is shared across generations and must remain alive.
  const retiredLabels = [
    "Atmosphere/transmittance",
    "Atmosphere/multipleScattering",
    "Atmosphere/scattering",
    "Atmosphere/higherOrderScattering",
    "Atmosphere/irradiance",
  ];
  assert.deepEqual(
    firstTextures
      .filter((texture) => texture.destroyed)
      .map((texture) => texture.label)
      .sort(),
    retiredLabels.sort(),
  );
  assert.equal(h.destroyedTextures(), 5);
  assert.equal(firstTextures.find((texture) => texture.label === "PhysicalSkyIBL/DFG").destroyed, false);
  assert.ok(h.textures.slice(firstTextures.length).every((texture) => !texture.destroyed));
  environment.destroy();
});
