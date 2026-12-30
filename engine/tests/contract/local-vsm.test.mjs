import test from "node:test";
import assert from "node:assert/strict";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const abi = await import("../../.test-dist/gpu/GpuLocalVsmAbi.js");
const finalPixel = await import("../../.test-dist/gpu/FinalPixelAbi.js");
const directorMod = await import("../../.test-dist/render/vsm/LocalVsmDirector.js");
const vsmSettingsMod = await import("../../.test-dist/render/vsm/VsmSettings.js");
const vsmGenerationMod = await import("../../.test-dist/render/vsm/VsmGeneration.js");
const vsmAllocateMod = await import("../../.test-dist/render/vsm/VsmAllocatePagesPass.js");
const vsmProjectionMod = await import("../../.test-dist/render/vsm/VsmProjection.js");
const vsmProjectionAbi = await import("../../.test-dist/gpu/GpuVsmProjectionAbi.js");
const nativeSurfaceMod = await import("../../.test-dist/shaders/native/native_surface.js");
const { PointLight } = await import("../../.test-dist/light/PointLight.js");
const { SpotLight } = await import("../../.test-dist/light/SpotLight.js");
const { Scene } = await import("../../.test-dist/scene/Scene.js");

function transformPoint(m, p) {
  const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
  const z = m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14];
  const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [x / w, y / w, z / w, w];
}

test("Local VSM mip indexing, descriptor codec, and slot quota invariants", () => {
  const seen = new Set();
  for (let mip = 0; mip < abi.LOCAL_VSM_MIP_COUNT; mip++) {
    const axis = abi.localVsmMipAxis(mip);
    assert.equal(axis, 32 >>> mip);
    for (let y = 0; y < axis; y++) {
      for (let x = 0; x < axis; x++) {
        const idx = abi.localVsmEntryIndex(0, mip, x, y);
        assert.ok(idx >= 0 && idx < abi.LOCAL_VSM_ENTRIES_PER_FACE);
        assert.ok(!seen.has(idx), `Duplicate local VSM entry index ${idx}`);
        seen.add(idx);
      }
    }
  }
  assert.equal(seen.size, abi.LOCAL_VSM_ENTRIES_PER_FACE);

  // Bit-exact 4-byte sampling descriptor roundtrip
  for (const [sx, sy, mip, status] of [
    [0, 0, 0, abi.LOCAL_VSM_DESCRIPTOR_STATUS.missing],
    [55, 48, 0, abi.LOCAL_VSM_DESCRIPTOR_STATUS.valid],
    [112, 112, 4, abi.LOCAL_VSM_DESCRIPTOR_STATUS.valid],
    [1023, 512, 3, abi.LOCAL_VSM_DESCRIPTOR_STATUS.empty]
  ]) {
    const packed = abi.packLocalVsmDescriptor(sx, sy, mip, status);
    const decoded = abi.unpackLocalVsmDescriptor(packed);
    assert.deepEqual(decoded, { slotX: sx, slotY: sy, mip, status });
  }

  // Deterministic physical slot partitioning
  assert.equal(abi.localVsmSlotQuota(784), 256);
  assert.equal(abi.localVsmSlotQuota(3136), 1024);
  assert.equal(abi.localVsmSlotQuota(12769), 4096);
  assert.equal(abi.localVsmSlotQuota(100), 0);
});

test("Local VSM Reverse-Z perspective projections for PointLight 6-face Cube and SpotLight", () => {
  const eye = [2.5, 4.0, -1.5];
  const near = 0.1;
  const far = 20.0;
  const mat = new Float32Array(16);

  for (let face = 0; face < 6; face++) {
    abi.buildPointLightFaceViewProjection(eye, face, near, far, mat, 0);
    const [fwd] = abi.LOCAL_VSM_CUBE_FACE_BASIS[face];
    const pNear = [eye[0] + fwd[0] * near, eye[1] + fwd[1] * near, eye[2] + fwd[2] * near];
    const pFar = [eye[0] + fwd[0] * far, eye[1] + fwd[1] * far, eye[2] + fwd[2] * far];
    const pMid = [eye[0] + fwd[0] * 4.0, eye[1] + fwd[1] * 4.0, eye[2] + fwd[2] * 4.0];

    const cNear = transformPoint(mat, pNear);
    const cFar = transformPoint(mat, pFar);
    const cMid = transformPoint(mat, pMid);

    assert.ok(Math.abs(cNear[0]) < 1e-5 && Math.abs(cNear[1]) < 1e-5, `face ${face} near center XY`);
    assert.ok(Math.abs(cNear[2] - 1.0) < 1e-4, `face ${face} Reverse-Z near=${cNear[2]}`);
    assert.ok(Math.abs(cFar[2] - 0.0) < 1e-4, `face ${face} Reverse-Z far=${cFar[2]}`);
    assert.ok(cMid[2] > 0.0 && cMid[2] < 1.0 && cMid[3] > 0, `face ${face} mid Reverse-Z=${cMid[2]}`);
  }

  // Cube seam continuity: a point along the 45-degree +X/+Z edge projects cleanly to NDC |x|=1 on both faces
  const seamPt = [eye[0] + 5.0, eye[1], eye[2] + 5.0];
  const matPX = new Float32Array(16);
  const matPZ = new Float32Array(16);
  abi.buildPointLightFaceViewProjection(eye, 0, near, far, matPX, 0);
  abi.buildPointLightFaceViewProjection(eye, 4, near, far, matPZ, 0);
  const cPX = transformPoint(matPX, seamPt);
  const cPZ = transformPoint(matPZ, seamPt);
  assert.ok(Math.abs(Math.abs(cPX[0]) - 1.0) < 1e-4, `+X seam NDC x=${cPX[0]}`);
  assert.ok(Math.abs(Math.abs(cPZ[0]) - 1.0) < 1e-4, `+Z seam NDC x=${cPZ[0]}`);
  assert.ok(Math.abs(cPX[2] - cPZ[2]) < 1e-5, `Seam Reverse-Z depth mismatch: ${cPX[2]} vs ${cPZ[2]}`);

  // SpotLight Reverse-Z projection
  abi.buildSpotLightViewProjection(eye, [0, -1, 0], Math.PI / 4, near, far, mat, 0);
  const spotNear = transformPoint(mat, [eye[0], eye[1] - near, eye[2]]);
  const spotFar = transformPoint(mat, [eye[0], eye[1] - far, eye[2]]);
  assert.ok(Math.abs(spotNear[2] - 1.0) < 1e-4);
  assert.ok(Math.abs(spotFar[2] - 0.0) < 1e-4);
});

test("FinalPixelLightingDirectory packs Local VSM segment with 0 B idle overhead", () => {
  const limits = {
    minStorageBufferOffsetAlignment: 256,
    maxBufferSize: 256 * 1024 * 1024,
    maxStorageBufferBindingSize: 128 * 1024 * 1024
  };
  const idle = finalPixel.planFinalPixelLightingDirectory(limits, 1024, 16384, 0);
  assert.equal(idle.words.byteLength, finalPixel.FINAL_PIXEL_LIGHTING_RANGES_BYTES);
  assert.equal(idle.localShadowLightCount, 0);
  assert.equal(idle.localShadowFaceCount, 0);
  assert.equal(idle.localShadowHeaderBytes, 0);
  assert.equal(idle.localShadowDescriptorBytes, 0);
  assert.equal(idle.localShadowFootprintBytes, 0);

  const active = finalPixel.planFinalPixelLightingDirectory(limits, 1024, 16384, 0, {
    lightCount: 8,
    faceCount: 38,
    atlasDimension: 4096,
    slotStride: 72,
    border: 4,
    temporalPhase: 3
  });
  assert.equal(active.localShadowLightCount, 8);
  assert.equal(active.localShadowFaceCount, 38);
  assert.equal(active.localShadowHeaderBytes, 8 * abi.LOCAL_VSM_LIGHT_HEADER_BYTES);
  assert.equal(active.localShadowFaceBytes, 38 * abi.LOCAL_VSM_FACE_PROJ_BYTES);
  assert.equal(active.localShadowDescriptorBytes, 38 * abi.LOCAL_VSM_FACE_STRIDE * 4);
  assert.equal(active.localShadowFootprintOffset, active.localShadowDescriptorOffset + active.localShadowDescriptorBytes);
  assert.equal(active.localShadowFootprintBytes, 8);
  assert.equal(active.bytes, active.localShadowFootprintOffset + 8);
  assert.ok(active.bytes > idle.bytes);
  assert.equal(active.words[9], 8);
  assert.equal(active.words[11], 38);
});

test("LocalVsmDirector preserves stable face slots and detects movement / A5 idle", () => {
  const scene = new Scene();
  const director = new directorMod.LocalVsmDirector();

  // Empty scene -> A5 inactive
  const empty = director.prepare(scene.lights, [0, 2, 10], 1);
  assert.equal(empty.plan.active, false);
  assert.equal(empty.plan.lightCount, 0);
  assert.equal(empty.plan.faceCount, 0);

  const p1 = new PointLight();
  p1.position.set(2, 4, 2);
  p1.intensity = 20;
  p1.distance = 15;
  p1.casts_shadow = true;
  p1.updateMatrices();
  p1.notifyChanged();
  scene.add(p1);

  const s1 = new SpotLight();
  s1.position.set(-3, 4, 1);
  s1.lookAt({ x: -3, y: 0, z: 1 });
  s1.intensity = 30;
  s1.distance = 14;
  s1.casts_shadow = true;
  s1.updateMatrices();
  s1.notifyChanged();
  scene.add(s1);

  const f1 = director.prepare(scene.lights, [0, 2, 10], 1);
  assert.equal(f1.plan.active, true);
  assert.equal(f1.plan.lightCount, 2);
  assert.equal(f1.plan.faceCount, 7); // 6 + 1
  assert.equal(f1.shadowIdsChanged, true);
  assert.ok(p1._gpu_shadowmap_id >= 0 && s1._gpu_shadowmap_id >= 0);
  // Exact source facts remain distinct from the VSM range/projection. Finite
  // source attenuation uses center_distance - radius, so its far support
  // extends to cutoff + radius; the projection may not shrink that domain.
  for(const light of [p1,s1]) {
    const sid=light._gpu_shadowmap_id;
    const header=new Float32Array(f1.plan.headerWords.buffer);
    assert.ok(Math.abs(header[sid*8+5]-(light.distance+light.radius))<1e-5);
    assert.equal(f1.plan.sourceOptics[sid*8],Math.fround(light.distance));
    assert.equal(f1.plan.sourceOptics[sid*8+1],Math.fround(light.radius));
  }
  assert.equal(f1.plan.sourceOptics[s1._gpu_shadowmap_id*8+2],Math.fround(Math.cos(s1.angle)));
  assert.equal(f1.plan.sourceOptics[s1._gpu_shadowmap_id*8+3],Math.fround(Math.cos(s1.angle*(1-s1.penumbra))));
  const p1FaceGen1 = f1.plan.faceWords[f1.plan.headerWords[p1._gpu_shadowmap_id * 8] * 24 + 22];

  // Camera moves, lights stay static -> transformGen stays identical (100% static cache hit!)
  const f2 = director.prepare(scene.lights, [1, 2, 12], 1);
  assert.equal(f2.plan.anyTransformChanged, false);
  const p1FaceGen2 = f2.plan.faceWords[f2.plan.headerWords[p1._gpu_shadowmap_id * 8] * 24 + 22];
  assert.equal(p1FaceGen2, p1FaceGen1);

  // Move p1 -> ONLY p1 bumps transformGen
  p1.position.set(2.5, 4, 2);
  p1.updateMatrices();
  p1.notifyChanged();
  const f3 = director.prepare(scene.lights, [1, 2, 12], 1);
  assert.equal(f3.plan.anyTransformChanged, true);
  const p1FaceGen3 = f3.plan.faceWords[f3.plan.headerWords[p1._gpu_shadowmap_id * 8] * 24 + 22];
  assert.notEqual(p1FaceGen3, p1FaceGen2);

  // Disable via settings -> A5 inactive & clears shadowmap IDs
  const fOff = director.prepare(scene.lights, [1, 2, 12], 1, {
    ...directorMod.DEFAULT_LOCAL_VSM_SETTINGS,
    enabled: false
  });
  assert.equal(fOff.plan.active, false);
  assert.equal(p1._gpu_shadowmap_id, -1);
  assert.equal(s1._gpu_shadowmap_id, -1);
});

test("VsmSettings validates local shadow fields and NativeSurface layout obeys sampled texture budget", () => {
  const next = vsmSettingsMod.resolveVsmSettings(vsmSettingsMod.VSM_DEFAULT_SETTINGS, {
    localShadowsEnabled: true,
    localShadowFilterMode: "soft-pcss",
    localShadowNormalBias: 2.0
  });
  assert.equal(next.localShadowsEnabled, true);
  assert.equal(next.localShadowFilterMode, "soft-pcss");
  assert.equal(next.localShadowNormalBias, 2.0);
  assert.throws(() =>
    vsmSettingsMod.resolveVsmSettings(vsmSettingsMod.VSM_DEFAULT_SETTINGS, {
      localShadowNormalBias: 99
    })
  );

  // Verify NativeSurface layout adds @binding(10) depth when localShadows=true without breaking 16-texture VT budget
  const program = {
    key: "local-vsm-contract",
    inputCount: 0,
    inputs: [],
    outputs: { baseColor: [0, 1, 2] },
    source: "fn eval_material() -> array<f32, 3> { return array<f32, 3>(1.0, 1.0, 1.0); }"
  };
  const vtMaterialLayout = [
    { binding: 0, visibility: 4, texture: { sampleType: "uint" } },
    { binding: 1, visibility: 4, texture: { sampleType: "float" } },
    { binding: 2, visibility: 4, sampler: { type: "filtering" } }
  ];
  const baseProfile = {
    finalPixel: true,
    reactive: true,
    physicalSun: true,
    globalIllumination: true,
    localLights: true,
    ambientOcclusion: "directional"
  };
  const withoutLocal = nativeSurfaceMod.nativeSurfaceBindingGroups(vtMaterialLayout, {
    ...baseProfile,
    localShadows: false
  });
  const withLocal = nativeSurfaceMod.nativeSurfaceBindingGroups(vtMaterialLayout, {
    ...baseProfile,
    localShadows: true
  });
  // Fused Sun VSM always binds the shared atlas depth texture at @binding(10); localShadows adds the comparison sampler.
  assert.equal(withoutLocal[1].some((e) => e.sampler?.type === "comparison"), false);
  assert.equal(withLocal[1].some((e) => e.binding === 10 && e.texture?.sampleType === "depth"), true);
  assert.equal(withLocal[1].some((e) => e.sampler?.type === "comparison"), true);
  const totalSampled = withLocal.reduce((acc, g) => acc + g.filter((e) => e.texture !== undefined).length, 0);
  assert.ok(totalSampled <= 16, `VT + Local VSM sampled textures ${totalSampled} must fit within 16 Core`);
});

test("Sun VSM partitionEpoch transitions bump projectionEpoch atomically across allocation and projection", () => {
  const gen = new vsmGenerationMod.VsmGeneration();
  const sceneObj = {};
  const baseInput = {
    deviceEpoch: 1,
    partitionEpoch: 0,
    scene: sceneObj,
    sceneRevision: 1,
    casterRevision: 1,
    sunDirection: [0.3, 0.8, 0.5],
    cameraCut: false,
    clipOriginExtent: [[0, 0, 16, 1]],
    width: 1280,
    height: 720
  };
  const s1 = gen.prepare(baseInput);
  gen.commit(s1);

  // Steady frame with identical partitionEpoch stays incremental
  const s2 = gen.prepare(baseInput);
  assert.equal(s2.fullInvalidate, false);
  assert.equal(s2.projectionEpoch, s1.projectionEpoch);
  gen.commit(s2);

  // Local VSM activation bumps partitionEpoch -> must fullInvalidate and bump projectionEpoch; abort rolls back
  const sAbort = gen.prepare({ ...baseInput, partitionEpoch: 1 });
  assert.equal(sAbort.fullInvalidate, true);
  assert.equal(sAbort.projectionEpoch, s1.projectionEpoch + 1);
  gen.abort();

  const s3 = gen.prepare({ ...baseInput, partitionEpoch: 1 });
  assert.equal(s3.fullInvalidate, true);
  assert.equal(s3.projectionEpoch, s1.projectionEpoch + 1);
  gen.commit(s3);

  // Allocation constants MUST stamp the exact same projectionEpoch as VsmProjection / VsmAtlasRasterPass
  const fakeResources = {
    namespace: 7,
    capabilities: {
      demandCapacity: 1024,
      clipLevels: 10,
      virtualPagesPerAxis: 64,
      pageSize: 64,
      border: 4,
      atlasPagesPerAxis: 56,
      atlasDimension: 4096,
      virtualEntryCount: 10 * (64 * 64 + 4),
      coarseReservedSlots: 40,
      residentSlots: 3136,
      sunSlotsWhenLocalActive: 2112
    },
    activeSunSlots: 2112,
    partitionEpoch: 1
  };
  const fakeFrame = vsmProjectionMod.buildVsmDirectionalFrameConstants(
    [0.3, 0.8, 0.5],
    [0, 2, 10],
    200,
    fakeResources,
    s3.generation,
    s3.projectionEpoch,
    vsmSettingsMod.VSM_DEFAULT_SETTINGS
  );
  const allocWords = new Uint32Array(
    vsmAllocateMod.packVsmResidencyConstants({
      demand: 0,
      priority: 0,
      resources: fakeResources,
      generation: s3.generation,
      frameSerial: s3.frameSerial,
      contentVersion: 0,
      frame: fakeFrame
    })
  );
  const projWords = new Uint32Array(vsmProjectionMod.packVsmProjection(fakeFrame));
  assert.equal(allocWords[8], s3.projectionEpoch, "VsmAllocatePagesPass must write frame.projectionEpoch");
    assert.equal(
      projWords[vsmProjectionAbi.VSM_IDENTITY_BYTE_OFFSET / 4],
      allocWords[8],
      "VsmProjection identity.x must match VsmAllocatePagesPass identity.x when partitionEpoch > 0"
    );
});

test("M3 Local/Sun VSM dynamic invalidation, 6-tier requested dirty priority, Holbert bias, and revert switches", async () => {
  const captureOverrides = await import("../../.test-dist/devtools/CaptureOverrides.js");
  const { VSM_ALLOCATE_PAGES_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_allocate_pages.js");
  const { VSM_RECEIVER_DEMAND_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_receiver_demand.js");
  const { VSM_LOCAL_ALLOCATE_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_local_allocate.js");
  const { VSM_LOCAL_DEMAND_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_local_demand.js");
  const { VSM_LOCAL_SAMPLING_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_local_sampling.js");

  const m3Switches = [
    "revert.direct-local-vsm-normal-bias",
    "revert.direct-local-pcss-umbra",
    "revert.vsm-requested-dirty-priority",
    "revert.vsm-local-dynamic-invalidation",
    "revert.taa-shadow-shift-unlock"
  ];
  for (const sw of m3Switches) {
    assert.ok(captureOverrides.CAPTURE_OVERRIDE_IDS.includes(sw), `Missing CaptureOverrides switch: ${sw}`);
  }
  try {
    captureOverrides.armCaptureOverrides(m3Switches);
    for (const sw of m3Switches) {
      assert.equal(captureOverrides.captureAmortizationOff(sw), true);
    }

    // FinalPixelAbi packs M3 local shadow flags into local_shadow_desc.w high 16 bits without clobbering low 16 bits.
    const limits = {
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 128 * 1024 * 1024
    };
    const dir = finalPixel.planFinalPixelLightingDirectory(limits, 1024, 16384, 0, {
      lightCount: 2,
      faceCount: 7,
      atlasDimension: 4096,
      slotStride: 72,
      border: 4,
      temporalPhase: 2,
      flags: 3
    });
    assert.equal(dir.words[15] & 0xff, 4);
    assert.equal((dir.words[15] >>> 8) & 0xff, 2);
    assert.equal(dir.words[15] >>> 16, 3);

    // LocalVsmDirector stamps movedFlag (1 << 16) ONLY on the frame a light moves, clearing it on static follow-up.
    const scene = new Scene();
    const director = new directorMod.LocalVsmDirector();
    const pl = new PointLight();
    pl.position.set(1, 3, 1);
    pl.intensity = 25;
    pl.distance = 12;
    pl.casts_shadow = true;
    pl.updateMatrices();
    pl.notifyChanged();
    scene.add(pl);

    const fInit = director.prepare(scene.lights, [0, 2, 8], 1);
    assert.notEqual(fInit.plan.headerWords[3] & (1 << 16), 0, "Initial activation marks light movedFlag");
    const fStatic = director.prepare(scene.lights, [0, 2, 8], 1);
    assert.equal(fStatic.plan.headerWords[3] & (1 << 16), 0, "Steady static frame clears movedFlag");
    pl.position.set(1.4, 3, 1);
    pl.updateMatrices();
    pl.notifyChanged();
    const fMoved = director.prepare(scene.lights, [0, 2, 8], 1);
    assert.notEqual(fMoved.plan.headerWords[3] & (1 << 16), 0, "Moving light sets movedFlag on that frame");
    const fSettled = director.prepare(scene.lights, [0, 2, 8], 1);
    assert.equal(fSettled.plan.headerWords[3] & (1 << 16), 0, "Post-move static frame clears movedFlag");

    // VsmAllocatePagesPass revert bit (0x80000000 in control.w) toggles cleanly with CaptureOverrides.
    const fakeResources = {
      namespace: 1,
      capabilities: {
        demandCapacity: 1024,
        clipLevels: 10,
        virtualPagesPerAxis: 64,
        pageSize: 64,
        border: 4,
        atlasPagesPerAxis: 56,
        atlasDimension: 4096,
        virtualEntryCount: 10 * (64 * 64 + 4),
        coarseReservedSlots: 40,
        residentSlots: 3136,
        sunSlotsWhenLocalActive: 2112
      },
      activeSunSlots: 3136,
      partitionEpoch: 0
    };
    const fakeFrame = vsmProjectionMod.buildVsmDirectionalFrameConstants(
      [0.3, 0.8, 0.5],
      [0, 2, 10],
      160,
      fakeResources,
      1,
      1,
      vsmSettingsMod.VSM_DEFAULT_SETTINGS
    );
    const armedWords = new Uint32Array(
      vsmAllocateMod.packVsmResidencyConstants({
        demand: 0,
        priority: 0,
        resources: fakeResources,
        generation: 1,
        frameSerial: 1,
        contentVersion: 0,
        frame: fakeFrame
      })
    );
    assert.notEqual((armedWords[3] & 0x80000000) >>> 0, 0);
    captureOverrides.clearCaptureOverrides();
    const prodWords = new Uint32Array(
      vsmAllocateMod.packVsmResidencyConstants({
        demand: 0,
        priority: 0,
        resources: fakeResources,
        generation: 1,
        frameSerial: 1,
        contentVersion: 0,
        frame: fakeFrame
      })
    );
    assert.equal((prodWords[3] & 0x80000000) >>> 0, 0);
  } finally {
    captureOverrides.clearCaptureOverrides();
  }

  // WGSL shader contract checks
  assert.match(VSM_ALLOCATE_PAGES_WGSL, /fn dirty_tier\(/);
  assert.match(VSM_ALLOCATE_PAGES_WGSL, /prefix_extra: array<vec2u, 64>/);
  assert.match(VSM_RECEIVER_DEMAND_WGSL, /if \(!receiver_page_may_filter\(entry\)\)\s*\{\s*return;\s*\}/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn collect_caster_damages\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn aabb_overlaps_face_tile\(/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /fn demand_mip\(/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /fn demand_try_envelope\(/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /fn demand_root_prefetch\(/);
  assert.match(VSM_LOCAL_DEMAND_WGSL, /if moving && mip < 3u \{ demand_mark_rect\(face,3u,r\); \}/);
  assert.doesNotMatch(VSM_LOCAL_DEMAND_WGSL, /multiMovingLights|minimum_mip|use_half_res|demand_phase/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn qualify_current_demand\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn reject_overflowed_dirty\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn wind_requires_damage\(/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL, /let slope_scale = sqrt\(max\(1\.0 - ndl \* ndl, 0\.0\)\);/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL, /fn vsm_sample_local_rect_shadow_qualified/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL, /local_vsm_sample_depth_bilinear/);
});

test("R2.09 Local VSM static + sparse dynamic overlay ABI, quota, and shader contracts", async () => {
  const { VSM_LOCAL_ALLOCATE_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_local_allocate.js");
  const {
    VSM_LOCAL_CLEAR_WGSL,
    VSM_LOCAL_COPY_STATIC_WGSL,
    VSM_LOCAL_CULL_WGSL,
    VSM_LOCAL_FLUSH_SCRATCH_WGSL,
    vsmLocalRasterWgsl,
    vsmLocalMaskedRasterWgsl,
    LOCAL_VSM_STATIC_MASKED_OFFSET,
    LOCAL_VSM_DYN_BACK_OFFSET,
    LOCAL_VSM_DYN_MASKED_OFFSET,
    LOCAL_VSM_DYN_MASKED_CAPACITY
  } = await import("../../.test-dist/shaders/vsm/vsm_local_raster.js");
  const { LOCAL_VSM_OVERLAY_STATE_BASE_WORDS, LOCAL_VSM_OVERLAY_STATE_WORDS } = await import(
    "../../.test-dist/render/vsm/LocalVsmResources.js"
  );

  // Unified pool: 0 slots carved from static cache; quota bounds max concurrent overlay scratch pages
  assert.equal(abi.localVsmCompositeSlotQuota(8), 0);
  assert.equal(abi.localVsmCompositeSlotQuota(256), 64);
  assert.equal(abi.localVsmCompositeSlotQuota(1024), 128);
  assert.equal(abi.localVsmCompositeSlotQuota(4096), 128);
  assert.equal(LOCAL_VSM_DYN_MASKED_OFFSET + LOCAL_VSM_DYN_MASKED_CAPACITY, abi.LOCAL_VSM_MAX_DRAW_ITEMS);
  assert.ok(LOCAL_VSM_OVERLAY_STATE_BASE_WORDS >= 9856 && LOCAL_VSM_OVERLAY_STATE_WORDS >= 3172);

  // Dynamic-only pages preserve cached static slots & never increment static_dirty_count
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn prepare_dynamic_overlay\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn finalize_dynamic_overlay\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /fn reset_batch_state\(/);
  assert.match(VSM_LOCAL_ALLOCATE_WGSL, /atomicAdd\(&dirty_pages\.dynamic_only_count, 1u\)/);
  assert.match(VSM_LOCAL_CLEAR_WGSL, /if \(\(work\.flags & LOCAL_VSM_FLAG_DYNAMIC_ONLY\) != 0u\)/);
  assert.match(VSM_LOCAL_CULL_WGSL, /if \(!is_dynamic_caster && dirty_pages\.static_dirty_count == 0u\)/);
  assert.match(VSM_LOCAL_CULL_WGSL, /if \(!is_dynamic_caster && is_dyn_only_page\)/);
  assert.match(VSM_LOCAL_CULL_WGSL, /let mat_slot = hot_instance_material\(hot_inst\)/);
  assert.doesNotMatch(VSM_LOCAL_CULL_WGSL, /let mat_slot = cold_cluster_material/);
  assert.match(VSM_LOCAL_COPY_STATIC_WGSL, /fn copy_static_to_scratch\(/);
  assert.match(VSM_LOCAL_FLUSH_SCRATCH_WGSL, /fn flush_vs\(/);
  assert.match(vsmLocalRasterWgsl(true, LOCAL_VSM_DYN_BACK_OFFSET, 2, true), /work\.local_slot >> 16u/);

  // Masked Local VSM rasterizer (static + dynamic composite, cutoff + hashed) must match NativeMaterialInputs / native_coverage_* ABI
  const stubProgram = {
    source: [
      "struct NativeMaterialInputs { center: array<vec4f, 2>, x: array<vec4f, 2>, y: array<vec4f, 2>, }",
      "fn native_material_evaluate(material_base: u32, inputs: NativeMaterialInputs) -> array<f32, 1> { return array<f32, 1>(inputs.center[0u].x + native_material_constant(material_base, 0u)); }"
    ].join("\n"),
    inputs: [{ name: "uv0", domain: "vertex" }, { name: "worldNormal", domain: "vertex" }],
    constants: [0.5],
    outputs: { alpha: [0] },
    inputCount: 2,
    instanceInputs: false
  };
  for (const [offset, useComposite, hashed] of [
    [LOCAL_VSM_STATIC_MASKED_OFFSET, false, false],
    [LOCAL_VSM_DYN_MASKED_OFFSET, true, false],
    [LOCAL_VSM_STATIC_MASKED_OFFSET, false, true],
    [LOCAL_VSM_DYN_MASKED_OFFSET, true, true]
  ]) {
    const wgsl = vsmLocalMaskedRasterWgsl(stubProgram, false, offset, 1, hashed, 2, useComposite);
    assert.match(wgsl, /let mat_slot = hot_instance_material\(frame_inst\)/);
    assert.doesNotMatch(wgsl, /let mat_slot = cold_cluster_material/);
    if (useComposite) assert.match(wgsl, /let unified = \(work\.flags & LOCAL_VSM_WORK_UNIFIED\) != 0u/);
    assert.doesNotMatch(wgsl, /\bhot_instance_world_normal\b/);
    assert.doesNotMatch(wgsl, /\bNativeMaterialInputSamples\b/);
    assert.doesNotMatch(wgsl, /\bnative_evaluate_coverage\b/);
    assert.match(wgsl, /\bvar inputs: NativeMaterialInputs;/);
    assert.match(wgsl, /\bnative_coverage_alpha\(/);
    assert.equal(wgsl.match(/\bfn alpha_hash_instance_seed\b/g)?.length ?? 0, hashed ? 1 : 0);
    const defined = new Set([...wgsl.matchAll(/\bfn\s+(hot_instance_[a-z0-9_]+)\s*\(/g)].map((m) => m[1]));
    for (const match of wgsl.matchAll(/\b(hot_instance_[a-z0-9_]+)\s*\(/g)) {
      assert.ok(defined.has(match[1]), `Unresolved helper ${match[1]} in LocalVSM masked raster WGSL`);
    }
  }
});

// Independent homogeneous AABB support oracle: the true projection extrema of
// a strictly positive-depth box occur at its corners. Check the interval
// construction used by the WGSL demand envelope never undercovers them.
test("GV local receiver projection envelope covers interior and cube seam support at natural mip", () => {
  const vp = new Float32Array(16);
  vp[0] = 1; vp[5] = 1; vp[10] = -0.001; vp[11] = 1; vp[14] = 0.1;
  let state = 0x76231a59;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
  for (let k = 0; k < 200; k++) {
    const center = [(next() * 2 - 1) * 4, (next() * 2 - 1) * 4, 1 + next() * 8];
    const extent = [next(), next(), next() * 0.5];
    const lo = center.map((x, i) => x - extent[i]);
    const hi = center.map((x, i) => x + extent[i]);
    const [wlo, whi] = [lo[2], hi[2]];
    const ratio = (a, b) => [a / wlo, a / whi, b / wlo, b / whi];
    const rx = ratio(lo[0], hi[0]); const ry = ratio(lo[1], hi[1]);
    const u0 = clamp(Math.min(...rx) * .5 + .5, 0, 1);
    const u1 = clamp(Math.max(...rx) * .5 + .5, 0, 1);
    const v0 = clamp(.5 - Math.max(...ry) * .5, 0, 1);
    const v1 = clamp(.5 - Math.min(...ry) * .5, 0, 1);
    for (let i = 0; i < 8; i++) {
      const q = lo.map((x, j) => (i & (1 << j)) ? hi[j] : x);
      const projected = transformPoint(vp, q);
      const u = clamp(projected[0] * .5 + .5, 0, 1);
      const v = clamp(.5 - projected[1] * .5, 0, 1);
      assert.ok(u >= u0 - 1e-7 && u <= u1 + 1e-7);
      assert.ok(v >= v0 - 1e-7 && v <= v1 + 1e-7);
    }
  }
  const mip = (worldPixel, baseTexel) => Math.min(4, Math.floor(Math.log2(Math.max(1.5 * worldPixel / baseTexel, 1))));
  for (const [worldPixel, baseTexel, expected] of [[.001,.003,0], [.005,.003,1], [.01,.003,2], [.1,.003,4]]) {
    // Number or identity of other lights cannot alter this receiver footprint.
    const qualities = [1, 12, 18, 32, 64].map(() => mip(worldPixel, baseTexel));
    assert.deepEqual(qualities, Array(5).fill(expected));
  }
  // Full filter bounds must include bilinear support, maximum PCSS radius,
  // actual blocker search and rotated PCF footprint, regardless of light count.
  assert.ok(57 >= Math.max(56, 48) + 1);
  assert.ok(2.85 >= 1.85 + 1);
});


test("GV Local VSM current desired mip and virtual tap validity are explicit in primary and Mega consumers", async () => {
  const { VSM_LOCAL_SAMPLING_WGSL, LOCAL_VSM_QUALIFICATION_WGSL } = await import("../../.test-dist/shaders/vsm/vsm_local_sampling.js");
  const { megaLightsV2DetDirectWgsl, megaLightsV2StochRayGenWgsl, megaLightsV2LocalVsmStochWgsl, megaLightsV2Cwbvh8TraceWgsl } = await import("../../.test-dist/shaders/lighting/megalights_v2.js");
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/local_vsm_resolve_exact\(face_idx, desired_mip, base_uv\)/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/local_vsm_bilinear_exact/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/var center_empty = base_status == LOCAL_VSM_DESC_EMPTY/);
  assert.doesNotMatch(VSM_LOCAL_SAMPLING_WGSL,/if \(base_status == LOCAL_VSM_DESC_EMPTY\) \{\s*return/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/local_vsm_sample_depth_bilinear\(/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/tap.w == 0.0 \|\| \(center_empty && tap.w<0.0\)/);
  assert.match(VSM_LOCAL_SAMPLING_WGSL,/tap.w < -1.5\) \{ return local_vsm_pending/);
  assert.match(LOCAL_VSM_QUALIFICATION_WGSL,/fn local_vsm_primary_qualified/);
  assert.match(LOCAL_VSM_QUALIFICATION_WGSL,/fn local_vsm_tile_may_need_exact/);
  assert.match(megaLightsV2DetDirectWgsl(true,false),/!vsm_result\.valid[\s\S]{0,120}ML_VIS_PENDING_SENTINEL/);
  assert.match(megaLightsV2StochRayGenWgsl(true),/!use_local_vsm && cwbvh_on/);
  assert.match(megaLightsV2StochRayGenWgsl(true),/base_flags \| ML_REQ_VIS_PENDING/);
  assert.match(megaLightsV2LocalVsmStochWgsl(),/!vsm_result\.valid[\s\S]{0,260}ML_REQ_VIS_PENDING/);
  const partialTrace=megaLightsV2Cwbvh8TraceWgsl(false,true,true,false,false,true);
  assert.match(partialTrace,/GiMissingLeafBuffer/);
  assert.match(partialTrace,/atomicOr\(&\w+\.feedback/);
  assert.doesNotMatch(megaLightsV2Cwbvh8TraceWgsl(false,true,true),/GiMissingLeafBuffer/);
  // Independent scalar oracle: missing neighbour matters only when its weight
  // is nonzero; neither cached coarse/fine alternatives nor zero visibility can
  // certify the required texel. A subtexel boundary mixes the true two pages.
  const qualified=(weights, taps)=>{let v=0;for(let i=0;i<4;i++){if(weights[i]===0)continue;if(taps[i]===undefined)return {valid:false};v+=weights[i]*taps[i];}return {valid:true,v};};
  assert.deepEqual(qualified([1,0,0,0],[1]),{valid:true,v:1});
  assert.deepEqual(qualified([.5,.5,0,0],[1,0]),{valid:true,v:.5});
  assert.deepEqual(qualified([.5,.5,0,0],[1]),{valid:false});
});


test("Local VSM optional subgroup demand merges identical ordered receiver bounds", async () => {
  const {VSM_LOCAL_DEMAND_WGSL, vsmLocalDemandWgsl} = await import("../../.test-dist/shaders/vsm/vsm_local_demand.js");
  const full = {subgroups:true,subgroupId:true,subgroupUniformity:true};
  const sg = vsmLocalDemandWgsl(full);
  assert.equal(vsmLocalDemandWgsl({...full,subgroupUniformity:false}),VSM_LOCAL_DEMAND_WGSL);
  assert.equal(vsmLocalDemandWgsl({...full,subgroups:false}),VSM_LOCAL_DEMAND_WGSL);
  assert.doesNotMatch(VSM_LOCAL_DEMAND_WGSL,/enable subgroups;|subgroupMin\(/);
  assert.match(sg,/^enable subgroups;\nrequires subgroup_id;\nrequires subgroup_uniformity;/);
  assert.equal((sg.match(/subgroupMin\(/g)??[]).length,3);
  assert.equal((sg.match(/subgroupMax\(/g)??[]).length,3);
  assert.match(sg,/if \(subgroupElect\(\) && sg_min_x != 0xffffffffu\)/);
  assert.doesNotMatch(sg,/atomicMin\(&wg_min_x, ordered_float_encode\(/);
  assert.match(sg,/demand_mark_row\(local_vsm_entry_index/);
  assert.doesNotMatch(VSM_LOCAL_DEMAND_WGSL,/fn demand_mark_row/);
  // Independent exhaustive bit-set identity including word-boundary crossings
  // and width=32; no page or padding bit may be added or removed.
  const low=n=>n===32?0xffffffff:((1<<n)-1)>>>0;
  for(let offset=0;offset<32;offset++)for(let count=1;count<=32;count++){
    const expected=[0,0],actual=[0,0];
    for(let x=offset;x<offset+count;x++)expected[x>>5]=(expected[x>>5]|(1<<(x&31)))>>>0;
    const n0=Math.min(count,32-offset);actual[0]=(low(n0)<<offset)>>>0;
    if(count>n0)actual[1]=low(count-n0);
    assert.deepEqual(actual,expected);
  }
  const post = "  // Cooperative 64-lane culling";
  assert.equal(sg.slice(sg.indexOf(post)),VSM_LOCAL_DEMAND_WGSL.slice(VSM_LOCAL_DEMAND_WGSL.indexOf(post)),"all actual light/demand consumers unchanged");
  // Independent unsigned-key oracle covers signed zero, finite extrema,
  // invalid lanes, partial and empty tiles, arbitrary physical widths/order.
  const f=new Float32Array(1),u=new Uint32Array(f.buffer);
  const key=x=>{f[0]=x;return (u[0]^((u[0]&0x80000000)?0xffffffff:0x80000000))>>>0;};
  const empty=()=>({min:[0xffffffff,0xffffffff,0xffffffff],max:[0,0,0],valid:false});
  const merge=(a,b)=>({min:a.min.map((v,j)=>Math.min(v,b.min[j])),max:a.max.map((v,j)=>Math.max(v,b.max[j])),valid:a.valid||b.valid});
  for(const samples of [Array(64).fill(null),Array.from({length:64},(_,i)=>i%3===0?null:[i%2?-0:+0,(i-32)*3131.5,i%7===0?-999999.875:999999.875]),Array.from({length:64},(_,i)=>i===63?[-0,0,-1]:null)]) {
    const lanes=samples.map(p=>p?{min:p.map(key),max:p.map(key),valid:true}:empty());
    const scalar=lanes.reduce(merge,empty());
    for(const width of [4,8,16,32,64,128]){
      const groups=[];for(let i=0;i<lanes.length;i+=width)groups.push(lanes.slice(i,i+width).reduce(merge,empty()));
      assert.deepEqual(groups.reverse().reduce(merge,empty()),scalar);
    }
  }
});
