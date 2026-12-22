import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { zstdCompressSync } from "node:zlib";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const {
  buildGeometryOpacityMicromapN3,
  decodeSparseOpacityMicromapN3,
  packInstanceSwOmmTable,
  packVsmSwOmmTable
} = await import("../../.test-dist/geometry/SparseOpacityMicromap.js");
const {
  encodeMicroNtcTileRdo,
  unpackMicroNtcTilePayload
} = await import("../../.test-dist/assets/codec/MicroNtcGuidedBc.js");
const { cookPbrMaterialMicroNtc } = await import("../../.test-dist/assets/codec/ImageTextureCook.js");
const { AppearanceProgramRegistry } = await import("../../.test-dist/gpu/AppearanceProgramRegistry.js");
const { SceneRefinement } = await import("../../.test-dist/render/SceneRefinement.js");
const { GpuVramGovernor } = await import("../../.test-dist/gpu/GpuVramGovernor.js");
const { ResourceAccounting } = await import("../../.test-dist/gpu/ResourceAccounting.js");
const { negotiateVsmCapabilities } = await import("../../.test-dist/render/vsm/VsmCapabilities.js");
const {
  VSM_LOCAL_CLEAR_WGSL,
  vsmLocalRasterWgsl
} = await import("../../.test-dist/shaders/vsm/vsm_local_raster.js");
const { viewGeometryCullInstancesWgsl } = await import("../../.test-dist/shaders/view_geometry_cull.js");
const { nativePacketMrtShader } = await import("../../.test-dist/shaders/native/native_packet_visibility.js");

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

test("M1-1: OpenPBR 1.1 closure pool, alpha^2 Specular AA, linear sRGB mipmaps, and dielectric-only KHR_specular", () => {
  const nativeSurface = readFileSync(resolve(REPO_ROOT, "engine/src/shaders/native/native_surface.ts"), "utf8");
  const deferredLight = readFileSync(resolve(REPO_ROOT, "engine/src/shaders/opaque_deferred_lighting.ts"), "utf8");
  const packetVis = readFileSync(resolve(REPO_ROOT, "engine/src/shaders/native/native_packet_visibility.ts"), "utf8");
  const mipmap = readFileSync(resolve(REPO_ROOT, "engine/src/gpu/MipmapGenerator.ts"), "utf8");

  for (const symbol of ["diffuseRoughness", "f82Tint", "thinFilm", "coatDarkening", "fuzzWeight", "anisotropyStrength"]) {
    assert.ok(nativeSurface.includes(symbol), `native_surface.ts must reference OpenPBR 1.1 '${symbol}'`);
  }
  assert.ok(
    deferredLight.includes("eon") || deferredLight.includes("thin_film") || deferredLight.includes("fuzz_weight"),
    "opaque_deferred_lighting.ts must consume OpenPBR 1.1 closures"
  );
  assert.ok(
    packetVis.includes("base_alpha * base_alpha + spec_aa_var") &&
      packetVis.includes("coat_alpha * coat_alpha + coat_spec_aa_var") &&
      (packetVis.includes("dpdx(mapped_normal)") || packetVis.includes("dpdx(mapped_delta)")) &&
      packetVis.includes("toksvig_var"),
    "native_packet_visibility.ts must perform normal-map + Toksvig Specular AA in alpha^2 = r^4 space"
  );
  assert.ok(
    mipmap.includes("RENDERABLE_SRGB_FORMATS") && mipmap.includes("rgba8unorm-srgb"),
    "MipmapGenerator.ts must preserve hardware linear-light sRGB EOTF/OETF mipmap filtering"
  );
  assert.ok(
    nativeSurface.includes("revert_m1_openpbr") && nativeSurface.includes("1.0 - metallic"),
    "native_surface.ts must gate OpenPBR revert toggle and dielectric-only KHR_materials_specular"
  );
});

test("M1-2: SW-OMM N=3 achieves >= 90% sparse needle skip on 256x256 foliage card and packs multi-asset tables", () => {
  const w = 256, h = 256;
  const rgba = new Uint8Array(w * h * 4);
  // Crisp thin central pine twig on a 256x256 card (~4% opaque, ~96% empty).
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const inTwig = Math.abs(x - w / 2) <= 3 && y >= 48 && y <= h - 48;
      rgba[o] = 52;
      rgba[o + 1] = 120;
      rgba[o + 2] = 48;
      rgba[o + 3] = inTwig ? 255 : 0;
    }
  }
  // 4x4 grid card (32 triangles) typical of a pine-needle cluster meshlet.
  const grid = 4;
  const uvsArr = [];
  for (let gy = 0; gy <= grid; gy++) {
    for (let gx = 0; gx <= grid; gx++) {
      uvsArr.push(gx / grid, gy / grid);
    }
  }
  const idxArr = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const a = gy * (grid + 1) + gx;
      const b = a + 1;
      const c = a + (grid + 1);
      const d = c + 1;
      idxArr.push(a, b, d, a, d, c);
    }
  }
  const omm = buildGeometryOpacityMicromapN3({
    indices: new Uint32Array(idxArr),
    uvs: new Float32Array(uvsArr),
    alphaSource: { width: w, height: h, data: rgba, stride: 4, alphaOffset: 3 },
    alphaCutoff: 0.5,
    isAlphaTested: true
  });
  assert.equal(omm.triangleCount, 32);
  assert.ok(omm.theoreticalSkipRate >= 0.90, `expected >= 90% OMM skip rate on 256x256 needle card, got ${omm.theoreticalSkipRate}`);
  const decoded = decodeSparseOpacityMicromapN3(omm.packedWords);
  assert.equal(decoded.triangleCount, omm.triangleCount);
  assert.deepEqual(Array.from(decoded.packedWords), Array.from(omm.packedWords));

  const slotOmms = new Map([[0, omm], [3, omm]]);
  const swTable = packVsmSwOmmTable(slotOmms);
  const cwbvhTable = packInstanceSwOmmTable(slotOmms);
  assert.ok(swTable.byteLength > 0 && cwbvhTable.byteLength > 0);
  // Multi-asset deduplication: two slots sharing the exact same OMM reuse one packed blob.
  assert.equal(swTable[0], 4, "instanceMapLen should cover max slot + 1");
});

test("M1-3: TV-MicroNTC + all-mode Guided-BC7 + RDO dual-gate compresses PBR bricks and produces aligned 3-plane sets", async () => {
  const S = 144;
  const p0Rgb = new Uint8Array(S * S * 3);
  const p1NormalXy = new Uint8Array(S * S * 2);
  const p2OrmRgb = new Uint8Array(S * S * 3);
  for (let y = 0; y < S; y++) {
    const row = Math.floor(y / 18);
    const mortarY = (y % 18) < 2;
    for (let x = 0; x < S; x++) {
      const sx = (x + (row & 1) * 18) % S;
      const mortarX = (sx % 36) < 2;
      const mortar = mortarX || mortarY;
      const p = y * S + x;
      p0Rgb[p * 3] = mortar ? 88 : 178;
      p0Rgb[p * 3 + 1] = mortar ? 84 : 92;
      p0Rgb[p * 3 + 2] = mortar ? 80 : 70;
      p1NormalXy[p * 2] = mortar ? 118 : 134;
      p1NormalXy[p * 2 + 1] = mortar ? 120 : 128;
      p2OrmRgb[p * 3] = 240;
      p2OrmRgb[p * 3 + 1] = mortar ? 220 : 145;
      p2OrmRgb[p * 3 + 2] = 0;
    }
  }
  const rdo = encodeMicroNtcTileRdo({
    width: S,
    height: S,
    p0Rgb,
    p1NormalXy,
    p2OrmRgb,
    bcZstdBytes: 56_000,
    compressZstd: (raw) => new Uint8Array(zstdCompressSync(raw)),
    steps: 10
  });
  assert.equal(rdo.decision.selectedKind, "ntc-guided-bc", `expected Brick PBR tile to pass RDO dual-gate: ${JSON.stringify(rdo.decision)}`);
  assert.ok(rdo.decision.byteRatio <= 0.85, `expected byteRatio <= 0.85, got ${rdo.decision.byteRatio}`);
  assert.ok(rdo.decision.tileFlipMean <= 0.045, `expected FLIP <= 0.045, got ${rdo.decision.tileFlipMean}`);
  assert.ok(rdo.decision.skirtMaxDelta <= 0.035, `expected 8px skirt <= 0.035, got ${rdo.decision.skirtMaxDelta}`);
  const unpacked = unpackMicroNtcTilePayload(rdo.rawBytes);
  assert.equal(unpacked.width, S);
  assert.equal(unpacked.height, S);

  // Test BOTH RDO guardrail outcomes:
  // (a) Flat constant PBR texture cleanly falls back to bc-page (Guardrail 5: no wasted NTC overhead)
  const constantMips = (r, g, b) => {
    const mips = [];
    for (let dim = 256; dim >= 1; dim >>= 1) {
      const out = new Uint8Array(dim * dim * 4);
      for (let i = 0; i < dim * dim; i++) {
        out[i * 4] = r;
        out[i * 4 + 1] = g;
        out[i * 4 + 2] = b;
        out[i * 4 + 3] = 255;
      }
      mips.push({ width: dim, height: dim, rgba: out });
    }
    return mips;
  };
  const constCooked = await cookPbrMaterialMicroNtc(
    {
      cookProfile: "release",
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false,
      quality: "high",
      toolHash: "a".repeat(64),
      baseColor: constantMips(170, 96, 74),
      normal: constantMips(128, 128, 255),
      orm: constantMips(240, 150, 0),
      trainingSteps: 4
    },
    {
      compressZstd: (raw) => new Uint8Array(zstdCompressSync(raw)),
      encodeBcPage: async () => new Uint8Array(16),
      encodeAvif: async () => new Uint8Array(16),
      put: async (uri) => uri
    }
  );
  assert.equal(constCooked.selectedCodec, "bc-page", "constant planes must cleanly fall back to bc-page");

  // (b) Textured Brick PBR set passes RDO dual-gate and writes shared CAS ntc-guided-bc blobs across all 3 planes
  const brickMips = (plane) => {
    const mips = [];
    for (let dim = 256; dim >= 1; dim >>= 1) {
      const out = new Uint8Array(dim * dim * 4);
      const stepY = Math.max(2, dim >> 3);
      const stepX = Math.max(4, dim >> 2);
      for (let y = 0; y < dim; y++) {
        const row = Math.floor((y + 4) / stepY);
        const mortarY = ((y + 4) % stepY) < 2 && dim >= 16;
        for (let x = 0; x < dim; x++) {
          const sx = (x + 4 + (row & 1) * (stepX >> 1)) % dim;
          const mortarX = (sx % stepX) < 2 && dim >= 16;
          const mortar = mortarX || mortarY;
          const o = (y * dim + x) * 4;
          if (plane === 0) {
            out[o] = mortar ? 112 : 178;
            out[o + 1] = mortar ? 96 : 112;
            out[o + 2] = mortar ? 88 : 92;
          } else if (plane === 1) {
            out[o] = mortar ? 120 : 134;
            out[o + 1] = mortar ? 122 : 128;
            out[o + 2] = 250;
          } else {
            out[o] = 240;
            out[o + 1] = mortar ? 190 : 145;
            out[o + 2] = 0;
          }
          out[o + 3] = 255;
        }
      }
      mips.push({ width: dim, height: dim, rgba: out });
    }
    return mips;
  };
  const writtenBlobs = new Map();
  const cooked = await cookPbrMaterialMicroNtc(
    {
      cookProfile: "release",
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false,
      quality: "high",
      toolHash: "a".repeat(64),
      baseColor: brickMips(0),
      normal: brickMips(1),
      orm: brickMips(2),
      trainingSteps: 12
    },
    {
      compressZstd: (raw) => new Uint8Array(zstdCompressSync(raw)),
      encodeBcPage: async () => new Uint8Array(16),
      encodeAvif: async () => new Uint8Array(16),
      put: async (uri, bytes) => {
        writtenBlobs.set(uri, bytes);
        return uri;
      }
    }
  );
  assert.equal(cooked.selectedCodec, "ntc-guided-bc", `expected brick PBR set to select ntc-guided-bc: ${cooked.reason}`);
  assert.equal(cooked.baseColor.directory.items.length, cooked.normal.directory.items.length);
  assert.equal(cooked.baseColor.directory.items.length, cooked.orm.directory.items.length);
  assert.ok(writtenBlobs.size > 0);
});

test("M1-4: Single-module WGSL override MRT shader, AppearanceProgramRegistry constants, and single-call-site Uber-VT", async () => {
  const packetVisSrc = readFileSync(resolve(REPO_ROOT, "engine/src/shaders/native/native_packet_visibility.ts"), "utf8");
  const packetPipeSrc = readFileSync(resolve(REPO_ROOT, "engine/src/gpu/NativePacketPipelines.ts"), "utf8");
  assert.ok(packetVisSrc.includes("override MRT_IS_MASKED: bool = false;"), "MRT shader must specialize masked via WGSL override");
  assert.ok(packetVisSrc.includes("fragmentConstants: Object.freeze({ MRT_IS_MASKED"), "native_packet_visibility must emit fragmentConstants.MRT_IS_MASKED");
  assert.ok(packetPipeSrc.includes("shader.fragmentConstants"), "NativePacketPipelines must bind shader.fragmentConstants");
  assert.equal(typeof nativePacketMrtShader, "function");

  let shaderModuleCount = 0;
  let pipelineCount = 0;
  const mockDevice = /** @type {any} */ ({
    lost: new Promise(() => {}),
    limits: { maxColorAttachments: 8, maxBindGroups: 4, maxBindingsPerBindGroup: 1000, maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, maxStorageBuffersPerShaderStage: 16, maxUniformBuffersPerShaderStage: 12 },
    createShaderModule: (desc) => ({
      id: ++shaderModuleCount,
      code: desc.code,
      getCompilationInfo: async () => ({ messages: [] })
    }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (desc) => ({ id: ++pipelineCount, desc }),
    createRenderPipelineAsync: async (desc) => ({ id: ++pipelineCount, desc })
  });
  const registry = new AppearanceProgramRegistry(mockDevice);
  const sharedSource = "override MRT_IS_MASKED: bool = false; @vertex fn vs() -> @builtin(position) vec4f { return vec4f(0.0); } @fragment fn fs() {}";
  const baseDesc = {
    source: sharedSource,
    groups: [[]],
    vertexEntry: "vs",
    fragmentEntry: "fs",
    targets: [{ format: "rgba8unorm" }],
    cullModes: ["back"]
  };
  const lease0 = registry.acquireRender({ ...baseDesc, constants: { MRT_IS_MASKED: 0 } });
  const lease1 = registry.acquireRender({ ...baseDesc, constants: { MRT_IS_MASKED: 1 } });
  const lease0Again = registry.acquireRender({ ...baseDesc, constants: { MRT_IS_MASKED: 0 } });
  const [p0, p1, p0Again] = await Promise.all([lease0.ready, lease1.ready, lease0Again.ready]);
  assert.equal(shaderModuleCount, 1, "Two override specializations must share ONE GPUShaderModule");
  assert.equal(pipelineCount, 2, "Distinct override constants must produce 2 distinct cached render pipelines");
  assert.equal(p0.pipelines[0], p0Again.pipelines[0], "Identical override constants must hit the pipeline cache");
  assert.notEqual(p0.pipelines[0], p1.pipelines[0], "Different override constants must not collide in pipeline cache");
  lease0.release();
  lease1.release();
  lease0Again.release();
  registry.destroy();

  const uberSrc = readFileSync(resolve(REPO_ROOT, "engine/src/gpu/UberStandardMaterialBindings.ts"), "utf8");
  assert.ok(uberSrc.includes("fn uber_sample_vt_slot"), "Uber-VT must use single-call-site VT sampling loop");
});

test("M1-5: Progressive geometry streaming settlement, light-view instance culling, non-square 4096x2048 VSM & VramGovernor", () => {
  // 1. SceneRefinement progressive geometry publication must not bump epoch or discard prior frames.
  const ref = new SceneRefinement();
  ref.begin("view-1", "mat-1", 10);
  ref.noteGeometryPublication(12);
  assert.equal(ref.evidence().epoch, 1, "geometry page publication must not bump view epoch");
  const sample = (frame, extra = {}) => ({
    frame,
    mainFrame: frame,
    shadowFrame: frame,
    mainComplete: true,
    shadowComplete: true,
    shadowRequired: true,
    vsmFrame: frame,
    vsmValid: true,
    texturesFull: true,
    pendingGeometry: 0,
    stagedGeometry: 0,
    limited: false,
    error: null,
    ...extra
  });
  ref.completed(sample(11), 110);
  assert.equal(ref.evidence().completedFrame, 11, "prior in-flight frame observation must still record");
  assert.equal(ref.evidence().geometryTarget, false, "must wait until observation >= last published geometry frame");
  ref.completed(sample(12), 120);
  assert.equal(ref.evidence().phase, "refining");
  ref.completed(sample(13), 130);
  assert.equal(ref.evidence().phase, "view-settled");

  // 2. Non-square 4096x2048 32 MiB emergency VSM profile + independent inv_dim_x/inv_dim_y shaders.
  const mockDevice = /** @type {any} */ ({
    limits: {
      maxTextureDimension2D: 8192,
      maxUniformBufferBindingSize: 65536,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxBufferSize: 512 * 1024 * 1024,
      maxStorageBuffersPerShaderStage: 16,
      maxComputeWorkgroupsPerDimension: 65535,
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupStorageSize: 16384
    }
  });
  const caps32 = negotiateVsmCapabilities(mockDevice, { atlasMiB: 32 });
  assert.equal(caps32.atlasWidth, 4096);
  assert.equal(caps32.atlasHeight, 2048);
  const oddBudget = 29.375;
  const bounded = negotiateVsmCapabilities(mockDevice, { atlasMiB: oddBudget });
  assert.equal(bounded.profile, "vsm-directional-bounded");
  assert.ok(bounded.atlasWidth * bounded.atlasHeight * 4 <= oddBudget * 1024 ** 2);
  assert.equal(negotiateVsmCapabilities(mockDevice, { atlasMiB: 0.5 }).profile, "shadow-disabled");
  assert.equal(caps32.residentSlots, caps32.atlasPagesPerAxis * caps32.atlasPagesY);
  assert.ok(VSM_LOCAL_CLEAR_WGSL.includes("inv_dim_x") && VSM_LOCAL_CLEAR_WGSL.includes("inv_dim_y"));
  const rasterWgsl = vsmLocalRasterWgsl(true, 0, 4);
  assert.ok(rasterWgsl.includes("inv_dim_x") && rasterWgsl.includes("inv_dim_y"));

  // 3. GpuVramGovernor triggers setMemoryPressure(true) above soft watermark and releases below hysteresis.
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, { budgetBytes: 512 * 1024 * 1024 });
  const transitions = [];
  const handle = accounting.created({
    owner: "test",
    label: "big-buf",
    kind: "buffer",
    category: "resident",
    bytes: 460 * 1024 * 1024
  });
  governor.tick(1, { virtualTextures: { setMemoryPressure: high => transitions.push(high) } });
  assert.deepEqual(transitions, [true]);
  accounting.destroyed(handle);
  governor.tick(2, { virtualTextures: { setMemoryPressure: high => transitions.push(high) } });
  assert.deepEqual(transitions, [true, false]);

  // 4. Light-view instance culling includes tight sphere dirty-tile + sub-texel cull.
  const shadowCullWgsl = viewGeometryCullInstancesWgsl(undefined, true);
  assert.ok(shadowCullWgsl.includes("hierarchy_shadow_texel_layer(padded_ws, static_only)"));
  assert.ok(shadowCullWgsl.includes("padded_ws.radius * 2.0) < shadow_texel * cull.wind.y"));
});
