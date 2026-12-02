import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE,
  writeGpuInstanceRecord,
  packGpuWindParams,
  unpackGpuWindParams
} = await import("../../.test-dist/gpu/GpuInstanceAbi.js");
const { FoliageWindInput, isWindSnapshotActive } = await import("../../.test-dist/render/foliage/WindState.js");
const { planGlobalWindStep, writeWindUniformBuffer } = await import("../../.test-dist/render/foliage/GlobalWindField.js");
const {
  WIND_FIELD_FLAG_ACTIVE,
  WIND_FIELD_FLAG_CLEAR_TO_REST,
  WIND_FIELD_FLAG_FIRST_ACTIVE,
  WIND_FIELD_UNIFORM_BYTES
} = await import("../../.test-dist/shaders/foliage/foliage_wind.js");
const {
  nativeSurfaceBindingGroups,
  nativeSurfacePublicationDescriptors
} = await import("../../.test-dist/shaders/native/native_surface.js");
const { StandardMaterial } = await import("../../.test-dist/material/StandardMaterial.js");
const { compileCanonicalMaterial } = await import("../../.test-dist/material/CanonicalMaterial.js");
const { lowerNativeMaterial } = await import("../../.test-dist/shaders/native/native_material.js");

test("GPU instance wind ABI packs into bounds_max.w with f16 precision and vertex-color flag", () => {
  assert.equal(GPU_INSTANCE_FLAGS.WindAnimated, 1 << 13);
  assert.equal(GPU_INSTANCE_FLAGS.HasImpostor, 1 << 15);
  assert.notEqual(GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK & GPU_INSTANCE_FLAGS.WindAnimated, 0);
  assert.equal(GPU_INSTANCE_RECORD_OFFSETS.wind_params, 60);
  assert.equal(packGpuWindParams(0, 0, false), 0);
  assert.equal(packGpuWindParams(0, 0, true), 0);

  for (const [strength, flutter, vc] of [
    [0.75, 0.25, false],
    [1.5, 0.85, true],
    [0, 1.25, true],
    [4.0, 4.0, false],
    [9.0, 9.0, true]
  ]) {
    const packed = packGpuWindParams(strength, flutter, vc);
    const unpacked = unpackGpuWindParams(packed);
    assert.equal(unpacked.vertexColorWeights, vc);
    assert.ok(Math.abs(unpacked.windStrength - Math.min(strength, 4)) <= 1e-3);
    assert.ok(Math.abs(unpacked.windFlutter - Math.min(flutter, 4)) <= 1e-3);
  }

  assert.throws(() => packGpuWindParams(-0.1, 0), RangeError);
  assert.throws(() => packGpuWindParams(Number.NaN, 0), RangeError);
  assert.throws(() => packGpuWindParams(0, Number.POSITIVE_INFINITY), RangeError);

  const bytes = new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);
  const packed = packGpuWindParams(1.2, 0.6, true);
  writeGpuInstanceRecord(bytes, 0, {
    geometryRecordIndex: 0,
    geometryGeneration: 1,
    materialHandle: 0,
    flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.WindAnimated,
    debugId: 7,
    boundsSphere: [0, 0, 0, 2],
    boundsMin: [-1, 0, -1],
    boundsMax: [1, 5, 1],
    windParams: packed,
    currentObjectToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    previousObjectToWorld: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  });
  const view = new DataView(bytes.buffer);
  assert.equal(view.getFloat32(48, true), 1);
  assert.equal(view.getFloat32(52, true), 5);
  assert.equal(view.getFloat32(56, true), 1);
  assert.equal(view.getUint32(60, true), packed);
});

test("FoliageWindInput validates bounds and rejects non-finite or zero direction", () => {
  const wind = new FoliageWindInput();
  assert.equal(isWindSnapshotActive(wind.snapshot()), false);
  wind.setDirection(3, 4);
  assert.ok(Math.abs(wind.direction[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(wind.direction[1] - 0.8) < 1e-6);
  wind.configure({ speed: 6, gust: 1.2, timeSeconds: 2.5, maxDisplacement: 1.8 });
  assert.equal(isWindSnapshotActive(wind.snapshot()), true);

  assert.throws(() => wind.setDirection(0, 0), RangeError);
  assert.throws(() => wind.setDirection(Number.NaN, 1), RangeError);
  assert.throws(() => {
    wind.speed = -1;
  }, RangeError);
  assert.throws(() => {
    wind.gust = 5;
  }, RangeError);
  assert.throws(() => {
    wind.worldExtent = 0;
  }, RangeError);
  assert.throws(() => {
    wind.timeSeconds = Number.POSITIVE_INFINITY;
  }, RangeError);
});

test("GlobalWindField transition planner handles idle, first-frame prev==curr, sudden turn, abort, and return-to-rest", () => {
  const wind = new FoliageWindInput();
  let committed = { active: false, returnToRestPending: false, timeSeconds: 0, generation: 0 };

  const idlePlan = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(idlePlan.needsDispatch, false);
  assert.equal(idlePlan.needsCopyPrev, false);
  assert.equal(idlePlan.flags, 0);
  assert.equal(idlePlan.activeMaxDisplacement, 0);

  wind.configure({ direction: [1, 0], speed: 5, gust: 0.8, timeSeconds: 10.0, maxDisplacement: 1.5 });
  const firstPlan = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(firstPlan.needsDispatch, true);
  assert.equal(firstPlan.needsCopyPrev, false);
  assert.equal(firstPlan.flags, WIND_FIELD_FLAG_ACTIVE | WIND_FIELD_FLAG_FIRST_ACTIVE);
  assert.equal(firstPlan.prevTimeSeconds, 10.0);
  assert.equal(firstPlan.currTimeSeconds, 10.0);
  assert.equal(firstPlan.activeMaxDisplacement, 1.5);

  // Simulated abort leaves committed unchanged -> next frame still runs as FIRST_ACTIVE.
  const retryAfterAbort = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(retryAfterAbort.flags, WIND_FIELD_FLAG_ACTIVE | WIND_FIELD_FLAG_FIRST_ACTIVE);

  committed = { ...firstPlan.nextState };

  // Sudden 90-degree turn + speed double copies committed curr.rg to prev before update.
  wind.configure({ direction: [0, 1], speed: 10, gust: 1.5, timeSeconds: 10.016 });
  const turnPlan = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(turnPlan.needsDispatch, true);
  assert.equal(turnPlan.needsCopyPrev, true);
  assert.equal(turnPlan.flags, WIND_FIELD_FLAG_ACTIVE);
  assert.equal(turnPlan.prevTimeSeconds, 10.0);
  assert.equal(turnPlan.currTimeSeconds, 10.016);
  committed = { ...turnPlan.nextState };

  const uniformBytes = new ArrayBuffer(WIND_FIELD_UNIFORM_BYTES);
  writeWindUniformBuffer(uniformBytes, wind.snapshot(), turnPlan);
  const f32 = new Float32Array(uniformBytes);
  const u32 = new Uint32Array(uniformBytes);
  assert.ok(Math.abs(f32[0] - 0) < 1e-6 && Math.abs(f32[1] - 1) < 1e-6);
  assert.equal(f32[2], 10);
  assert.equal(u32[10], WIND_FIELD_FLAG_ACTIVE);
  assert.equal(u32[11], committed.generation);

  // Wind turns off -> 1 return-to-rest frame, then 1 final zero clear, then 0-dispatch idle.
  wind.configure({ speed: 0, gust: 0, timeSeconds: 10.032 });
  const returnPlan = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(returnPlan.flags, WIND_FIELD_FLAG_CLEAR_TO_REST);
  assert.equal(returnPlan.needsCopyPrev, true);
  assert.equal(returnPlan.needsDispatch, true);
  committed = { ...returnPlan.nextState };

  const finalZeroPlan = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(finalZeroPlan.flags, 0);
  assert.equal(finalZeroPlan.needsCopyPrev, false);
  assert.equal(finalZeroPlan.needsDispatch, true);
  committed = { ...finalZeroPlan.nextState };

  const backToIdle = planGlobalWindStep(committed, wind.snapshot());
  assert.equal(backToIdle.needsDispatch, false);
  assert.equal(backToIdle.flags, 0);
});

test("NativeSurface wind binding budget isolates non-wind bins and enforces 16-texture floor", () => {
  const baseProfile = {
    compact: true,
    reactive: true,
    finalPixel: true,
    unlit: false,
    physicalSun: true,
    globalIllumination: true,
    ambientOcclusion: "directional"
  };
  const nonWindGroups = nativeSurfaceBindingGroups([], { ...baseProfile, wind: false });
  const windGroups = nativeSurfaceBindingGroups([], { ...baseProfile, wind: true });

  const countTextures = (groups) =>
    groups.reduce((sum, g) => sum + g.filter((entry) => entry.texture !== undefined).length, 0);
  const countSamplers = (groups) =>
    groups.reduce((sum, g) => sum + g.filter((entry) => entry.sampler !== undefined).length, 0);
  const countStorage = (groups) =>
    groups.reduce((sum, g) => sum + g.filter((entry) => entry.buffer?.type?.includes("storage")).length, 0);

  assert.equal(nonWindGroups.length, 4);
  assert.equal(windGroups.length, 4);
  assert.equal(countTextures(nonWindGroups), 9);
  assert.equal(countTextures(windGroups), 10);
  assert.equal(countSamplers(windGroups) - countSamplers(nonWindGroups), 1);
  assert.equal(countStorage(windGroups), countStorage(nonWindGroups));
  assert.equal(nonWindGroups[2].some((entry) => entry.binding === 5), false);
  assert.equal(windGroups[2].some((entry) => entry.binding === 5), true);

  const material = new StandardMaterial();
  material.wind_strength = 1.0;
  const program = lowerNativeMaterial(compileCanonicalMaterial(material).appearance);
  const sevenMaterialTextures = Array.from({ length: 7 }, (_, i) => ({
    binding: i,
    visibility: 4,
    texture: { sampleType: "float" }
  }));
  assert.throws(
    () =>
      nativeSurfacePublicationDescriptors(program, sevenMaterialTextures, { ...baseProfile, wind: true }, {
        maxSampledTexturesPerShaderStage: 16,
        maxComputeWorkgroupStorageSize: 16384
      }),
    RangeError
  );
  const sixMaterialTextures = sevenMaterialTextures.slice(0, 6);
  const admitted = nativeSurfacePublicationDescriptors(
    program,
    sixMaterialTextures,
    { ...baseProfile, wind: true },
    { maxSampledTexturesPerShaderStage: 16, maxComputeWorkgroupStorageSize: 16384 }
  );
  assert.ok(admitted.descriptor.source.includes("foliage_wind_displace"));
});
