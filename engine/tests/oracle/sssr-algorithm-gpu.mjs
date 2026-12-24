import { HybridReflectionsRuntime } from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_WORK_SURFACE_BYTES,
  SSSR_TRACE_RAYS_ARGS_OFFSET,
  REFL_RAY_ENTRY_BYTES,
  REFL_SEC_DENOISE_ARGS_OFFSET,
  REFL_SECONDARY_PENDING,
  reflSecondaryPoolWgsl
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { CLOSURE_PIXEL_FLAG_COAT } from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import { SSSR_LOBE_FORMAT } from "../../.test-dist/shaders/sssr/sssr_surface_lobes.js";
import { reflClassifyBinHistWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { OPAQUE_DEFERRED_SECONDARY_COMPOSITE_WGSL } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../../.test-dist/shaders/working_color.js";
import {
  DEFERRED_RGB9E5_CODEC_WGSL,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../../.test-dist/shaders/deferred_surface_read.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES,
  packNativeTemporalSeedView,
  packTemporalSeedCpu
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { encodeFloat16, decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { FULLSCREEN_TRIANGLE_VERTEX_WGSL } from "../../.test-dist/shaders/fullscreen_triangle.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

const I = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function packOct16Snorm(nx, ny, nz) {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
  let ox = nx / l1;
  let oy = ny / l1;
  if (nz < 0) {
    const sx = ox >= 0 ? 1 : -1;
    const sy = oy >= 0 ? 1 : -1;
    const nextX = (1 - Math.abs(oy)) * sx;
    const nextY = (1 - Math.abs(ox)) * sy;
    ox = nextX;
    oy = nextY;
  }
  const qx = Math.max(-32767, Math.min(32767, Math.round(ox * 32767))) & 0xffff;
  const qy = Math.max(-32767, Math.min(32767, Math.round(oy * 32767))) & 0xffff;
  return (qx | (qy << 16)) >>> 0;
}

function packOct8(nx, ny, nz) {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
  let ox = nx / l1;
  let oy = ny / l1;
  if (nz < 0) {
    const sx = ox >= 0 ? 1 : -1;
    const sy = oy >= 0 ? 1 : -1;
    const nextX = (1 - Math.abs(oy)) * sx;
    const nextY = (1 - Math.abs(ox)) * sy;
    ox = nextX;
    oy = nextY;
  }
  const qx = Math.max(0, Math.min(254, Math.round(ox * 127) + 127));
  const qy = Math.max(0, Math.min(254, Math.round(oy * 127) + 127));
  return (qx | (qy << 8)) >>> 0;
}

function packRt2Flags(frameIndex, geomNormal, { coat = false, motionValid = true } = {}) {
  const frameTag = ((frameIndex & OPAQUE_DEFERRED_FRAME_TAG_MASK) << OPAQUE_DEFERRED_FRAME_TAG_SHIFT) >>> 0;
  const geomOct = packOct8(geomNormal[0], geomNormal[1], geomNormal[2]);
  return (
    OPAQUE_DEFERRED_FLAG_VALID |
    frameTag |
    (coat ? OPAQUE_DEFERRED_FLAG_COAT : 0) |
    (motionValid ? 8 : 0) |
    (geomOct << 8)
  ) >>> 0;
}

function packUnorm8x4(r, g, b, a) {
  const q = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return (q(r) | (q(g) << 8) | (q(b) << 16) | (q(a) << 24)) >>> 0;
}

/**
 * Wave 3 Real-GPU Algorithm Oracle (`sssr-algorithm`):
 * Validates the 2-Pass Unified Single-Lobe Half-Res Hybrid Reflections (`SssrRuntime`):
 *   1. Split Unified MRT (`RT1/RT2/RT3`) ingestion & 16 B compact `SssrWorkSurface`;
 *   2. Clearcoat-priority single-lobe selection (`allowCoat` true -> lobe 1, false -> base lobe 0);
 *   3. Exact 2 Compute Pass Scopes (`Refl/Trace` + `Refl/Denoise`) + active tile & mirror queue compaction;
 *   4. 48-step HiZ screen-space reflection hit against `UnifiedDepthPyramid` + shared `PrevLitHistory`;
 *   5. Roughness-adaptive pre-temporal bilateral (mirror bypass) + FFX dual-motion temporal accumulation,
 *      exposure ratio rescaling, identity/reset invalidation, abort/retry phase stability, and diagnostics.
 */
export function runSssrSecondaryCliffGpuOracle(device) {
  return runSssrAlgorithmGpuOracle(device, { secondaryCliff: true });
}

export async function runSssrAlgorithmGpuOracle(device, { secondaryCliff = false } = {}) {
  const errors = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const runtime = await HybridReflectionsRuntime.create(device);
  const resources = [];
  const results = [];

  const makeBuffer = (label, size, usage, data) => {
    const buf = device.createBuffer({ label, size, usage });
    resources.push(buf);
    if (data) device.queue.writeBuffer(buf, 0, data);
    return buf;
  };
  const makeTexture = (label, width, height, format, mipLevelCount = 1, extraUsage = 0) => {
    const tex = device.createTexture({
      label,
      size: [width, height],
      format,
      mipLevelCount,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        extraUsage
    });
    resources.push(tex);
    return tex;
  };
  const readBuffer = async (encoder, source, size = source.size, offset = 0) => {
    const staging = makeBuffer("oracle/readbuf", size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyBufferToBuffer(source, offset, staging, 0, size);
    return async () => {
      await staging.mapAsync(GPUMapMode.READ);
      const copy = staging.getMappedRange().slice(0);
      staging.unmap();
      return copy;
    };
  };
  const readTexture = (encoder, tex) => {
    const bpp = tex.format === "rgba16float" ? 8 : tex.format === "r16float" ? 2 : 4;
    const pitch = Math.ceil((tex.width * bpp) / 256) * 256;
    const staging = makeBuffer("oracle/readtex", pitch * tex.height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow: pitch }, [tex.width, tex.height]);
    return async () => {
      await staging.mapAsync(GPUMapMode.READ);
      const copy = staging.getMappedRange().slice(0);
      staging.unmap();
      const view = new DataView(copy);
      const half = tex.format.endsWith("16float");
      const unorm8 = tex.format === "rgba8unorm";
      const out = [];
      for (let y = 0; y < tex.height; y++) {
        if (unorm8) {
          for (let x = 0; x < tex.width * 4; x++) {
            out.push(view.getUint8(y * pitch + x) / 255);
          }
        } else {
          for (let x = 0; x < tex.width * bpp; x += half ? 2 : 4) {
            out.push(half ? decodeFloat16(view.getUint16(y * pitch + x, true)) : view.getFloat32(y * pitch + x, true));
          }
        }
      }
      return out;
    };
  };

  const depthPipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module: device.createShaderModule({ code: FULLSCREEN_TRIANGLE_VERTEX_WGSL }),
      entryPoint: "main"
    },
    fragment: {
      module: device.createShaderModule({
        code: `@group(0) @binding(0) var src: texture_2d<f32>;
@fragment fn main(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  return textureLoad(src, vec2i(pos.xy), 0).x;
}`
      }),
      entryPoint: "main",
      targets: []
    },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
  });

  // Orthographic reverse-Z: view z in [-4, 0] -> ndc z = 1 + 0.25*z (z=-2 => 0.5, z=-1 => 0.75).
  const projection = I.slice();
  projection[10] = 0.25;
  projection[14] = 1.0;
  const inverseProjection = I.slice();
  inverseProjection[10] = 4.0;
  inverseProjection[14] = -4.0;
  const camera = {
    projection,
    inverseProjection,
    view: I,
    inverseView: I,
    inverseViewProjection: inverseProjection,
    viewProjection: projection
  };

  const buildSceneFixture = ({
    width,
    height,
    frameIndex = 1,
    exposure = 1,
    prevExposure = exposure,
    roughnessFn = () => 0.06,
    normalFn = () => [0, 0.85, 0.5267827],
    coatFn = null,
    depthFn = (_x, y) => (y < height / 2 ? 0.45 : 0.5),
    prevLitRgbFn = (_x, y) => (y < height / 4 ? [6, 1.5, 0.5] : [0.2, 0.3, 0.4]),
    idFn = (_x, y) => (y < height / 2 ? 2 : 1),
    prevIdFn = null,
    allowCoat = true,
    resolution = "low-rate"
  }) => {
    const pixels = width * height;
    const rt1Data = new Uint8Array(pixels * 4);
    const rt2Data = new Uint32Array(pixels * 2);
    const lobes = new Uint32Array(pixels * 2);
    const depthF32 = new Float32Array(pixels);
    const idData = new Uint32Array(pixels);
    const prevIdData = new Uint32Array(pixels);
    const seedData = new Uint32Array(pixels * 2);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const r = roughnessFn(x, y);
        const n = normalFn(x, y);
        const coat = coatFn?.(x, y);
        rt1Data.set([128, 128, 128, Math.max(0, Math.min(255, Math.round(Math.sqrt(Math.max(0, r)) * 255)))], i * 4);
        rt2Data.set([packOct16Snorm(n[0], n[1], n[2]), packRt2Flags(frameIndex, n, { coat: !!coat })], i * 2);
        if (coat) {
          const cn = coat.normal ?? n;
          const params = packUnorm8x4(coat.factor, Math.sqrt(Math.max(0, coat.roughness)), 0, 0);
          lobes[i * 2] = params | (packOct8(cn[0], cn[1], cn[2]) << 16);
          lobes[i * 2 + 1] = CLOSURE_PIXEL_FLAG_COAT << 24;
        }
        depthF32[i] = depthFn(x, y);
        idData[i] = idFn(x, y);
        prevIdData[i] = (prevIdFn ?? idFn)(x, y);
        const linearDepth = 4 * (1 - depthF32[i]);
        const packedSeed = packTemporalSeedCpu(0, 0, linearDepth);
        seedData.set(packedSeed, i * 2);
      }
    }

    const gbufRt1 = makeTexture("oracle/rt1", width, height, OPAQUE_DEFERRED_RT1_FORMAT);
    const gbufRt2 = makeTexture("oracle/rt2", width, height, OPAQUE_DEFERRED_RT2_FORMAT);
    const gbufReflectionLobes = makeTexture("oracle/reflection lobes", width, height, SSSR_LOBE_FORMAT);
    device.queue.writeTexture({ texture: gbufReflectionLobes }, lobes, { bytesPerRow: width * 8 }, [width, height]);
    const depth = makeTexture("oracle/depth", width, height, "depth32float", 1, GPUTextureUsage.RENDER_ATTACHMENT);
    const depthUpload = makeTexture("oracle/depth-src", width, height, "r32float");
    const identity = makeTexture("oracle/id", width, height, NATIVE_TEMPORAL_IDENTITY_FORMAT);
    const previousIdentity = makeTexture("oracle/prev-id", width, height, NATIVE_TEMPORAL_IDENTITY_FORMAT);
    const seed = makeTexture("oracle/seed", width, height, NATIVE_TEMPORAL_SEED_FORMAT);

    device.queue.writeTexture({ texture: gbufRt1 }, rt1Data, { bytesPerRow: width * 4 }, [width, height]);
    device.queue.writeTexture({ texture: gbufRt2 }, rt2Data, { bytesPerRow: width * 8 }, [width, height]);
    device.queue.writeTexture({ texture: depthUpload }, depthF32, { bytesPerRow: width * 4 }, [width, height]);
    device.queue.writeTexture({ texture: identity }, idData, { bytesPerRow: width * 4 }, [width, height]);
    device.queue.writeTexture({ texture: previousIdentity }, prevIdData, { bytesPerRow: width * 4 }, [width, height]);
    device.queue.writeTexture({ texture: seed }, seedData, { bytesPerRow: width * 8 }, [width, height]);

    const halfW = Math.max(1, width >> 1);
    const halfH = Math.max(1, height >> 1);
    const pyrMips = Math.max(1, Math.min(6, Math.floor(Math.log2(Math.max(width, height)))));
    const nearestDepth = makeTexture("oracle/nearest-depth", halfW, halfH, "rg32float", pyrMips);
    // Populate all pyramid mips conservatively (x = nearest/max reverse-Z, y = farthest/min reverse-Z).
    let prevMax = depthF32;
    let prevMin = depthF32;
    let pw = width;
    let ph = height;
    for (let mip = 0; mip < pyrMips; mip++) {
      const mw = Math.max(1, halfW >> mip);
      const mh = Math.max(1, halfH >> mip);
      const nextMax = new Float32Array(mw * mh);
      const nextMin = new Float32Array(mw * mh);
      const rg = new Float32Array(mw * mh * 2);
      for (let y = 0; y < mh; y++) {
        for (let x = 0; x < mw; x++) {
          let zMax = 0;
          let zMin = 1;
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const sx = Math.min(pw - 1, x * 2 + dx);
              const sy = Math.min(ph - 1, y * 2 + dy);
              zMax = Math.max(zMax, prevMax[sy * pw + sx]);
              zMin = Math.min(zMin, prevMin[sy * pw + sx]);
            }
          }
          nextMax[y * mw + x] = zMax;
          nextMin[y * mw + x] = zMin;
          // UnifiedDepthPyramid layout: .r = minReverseZ (farthest), .g = maxReverseZ (nearest).
          rg[(y * mw + x) * 2] = zMin;
          rg[(y * mw + x) * 2 + 1] = zMax;
        }
      }
      device.queue.writeTexture({ texture: nearestDepth, mipLevel: mip }, rg, { bytesPerRow: mw * 8 }, [mw, mh]);
      prevMax = nextMax;
      prevMin = nextMin;
      pw = mw;
      ph = mh;
    }

    const prevLitHdr = makeTexture("oracle/prev-lit-hdr", halfW, halfH, "rgba16float");
    const prevLitDepth = makeTexture("oracle/prev-lit-depth", halfW, halfH, "r32float");
    const litHdrData = new Uint16Array(halfW * halfH * 4);
    const litDepthData = new Float32Array(halfW * halfH);
    for (let y = 0; y < halfH; y++) {
      for (let x = 0; x < halfW; x++) {
        const rgb = prevLitRgbFn(x, y);
        const i = y * halfW + x;
        litHdrData.set([encodeFloat16(rgb[0]), encodeFloat16(rgb[1]), encodeFloat16(rgb[2]), encodeFloat16(1)], i * 4);
        litDepthData[i] = depthFn(Math.min(width - 1, x * 2), Math.min(height - 1, y * 2));
      }
    }
    device.queue.writeTexture({ texture: prevLitHdr }, litHdrData, { bytesPerRow: halfW * 8 }, [halfW, halfH]);
    device.queue.writeTexture({ texture: prevLitDepth }, litDepthData, { bytesPerRow: halfW * 4 }, [halfW, halfH]);

    // Upload depth32float attachment via render pass.
    const enc = device.createCommandEncoder();
    const rp = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: { view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0 }
    });
    rp.setPipeline(depthPipeline);
    rp.setBindGroup(
      0,
      device.createBindGroup({
        layout: depthPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: depthUpload.createView() }]
      })
    );
    rp.draw(3);
    rp.end();
    device.queue.submit([enc.finish()]);

    const currentExposure = makeBuffer("oracle/exp", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, new Float32Array([exposure]));
    const previousExposure = makeBuffer("oracle/prev-exp", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, new Float32Array([prevExposure]));
    const seedViewBytes = packNativeTemporalSeedView(width, height, true, [inverseProjection, I, I, projection]);
    const seedView = makeBuffer("oracle/seed-view", NATIVE_TEMPORAL_SEED_VIEW_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, seedViewBytes);
    const settings = resolveScreenSpaceReflectionsSettings(SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, {
      enabled: true,
      reflectionResolution: resolution
    });
    return {
      allowCoat,
      width,
      height,
      gbufRt1,
      gbufRt2,
      gbufReflectionLobes,
      gbufFrameIndex: frameIndex,
      depth,
      nearestDepth,
      prevLit: {
        hdr: prevLitHdr,
        hdrView: prevLitHdr.createView(),
        depth: prevLitDepth,
        depthView: prevLitDepth.createView(),
        width: halfW,
        height: halfH,
        valid: true,
        viewProjection: projection
      },
      seed,
      seedView,
      identity,
      previousIdentity,
      currentExposure,
      previousExposure,
      camera,
      settings
    };
  };

  try {
    if (secondaryCliff) {
      // The test must exercise the downstream filter even when background compilation loses the race.
      await Promise.all([1, 2, 3].map((level) => runtime.compileStage(`secAtrous${level}`)));
      const width = 1280;
      const height = 720;
      const tilesX = width / 16;
      const tileCount = tilesX * (height / 16);
      const targetTile = 22 * tilesX + 40;
      const targetX = (targetTile % tilesX) * 16;
      const targetY = Math.floor(targetTile / tilesX) * 16;
      const composedBytes = 16 * 16 * 16;
      const composePipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: `
          @group(0) @binding(0) var<storage, read> refl_secondary_base: array<u32>;
          @group(0) @binding(1) var<uniform> product: vec4u; // rate, trace mode, history bank, filtered
          @group(0) @binding(2) var<storage, read_write> output: array<vec4f>;
          ${DEFERRED_RGB9E5_CODEC_WGSL}
          ${LINEAR_REC2020_TO_REC709_WGSL}
          ${reflSecondaryPoolWgsl("refl_secondary_base")}
          ${OPAQUE_DEFERRED_SECONDARY_COMPOSITE_WGSL}
          @compute @workgroup_size(8, 8)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            let work = (vec2u(${targetX}u, ${targetY}u) + id.xy) / product.x;
            let trace = work >> vec2u(select(0u, 1u, product.y >= 1u), select(0u, 1u, product.y == 2u));
            output[id.y * 16u + id.x] = deferred_composite_secondary(
              work, trace, product.y, product.z, product.w != 0u, false, false,
              0.75, 1.0, vec3f(0.125, 0.25, 0.5)
            );
          }` }), entryPoint: "main" }
      });
      const composeRegion = (encoder, resolved) => {
        const output = makeBuffer("oracle/linear composed ROI", composedBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
        const params = makeBuffer("oracle/composite input", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          new Uint32Array([resolved.rate, resolved.traceMode, resolved.secMapBank, Number(resolved.secFiltered)]));
        const pass = encoder.beginComputePass({ label: "R0.28 production secondary composite" });
        pass.setPipeline(composePipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout: composePipeline.getBindGroupLayout(0), entries: [
          { binding: 0, resource: { buffer: resolved.secondaryBase } },
          { binding: 1, resource: { buffer: params } },
          { binding: 2, resource: { buffer: output } }
        ] }));
        pass.dispatchWorkgroups(2, 2);
        pass.end();
        return readBuffer(encoder, output);
      };
      // Use production classification in two dispatches. The test-only entry mapping
      // guarantees the same receiver is classified after the other 900 tiles.
      const targetGroup = `vec2u(${targetTile % tilesX}u, ${Math.floor(targetTile / tilesX)}u)`;
      const classifyLayout = device.createPipelineLayout({ bindGroupLayouts: [runtime.programs.classifyG0Layout, runtime.programs.classifyG1Layout] });
      const makeOrderedClassify = async (targetOnly) => {
        const code = reflClassifyBinHistWgsl()
          .replace("@builtin(workgroup_id) group: vec3u", "@builtin(workgroup_id) dispatched: vec3u")
          .replace("  atomicStore(&wg_bin_hist[lane], 0u);", `  let group = ${targetOnly ? `vec3u(${targetGroup}, 0u)` : "dispatched"};
  ${targetOnly ? "" : `if (all(group.xy == ${targetGroup})) { return; }`}
  atomicStore(&wg_bin_hist[lane], 0u);`);
        return device.createComputePipelineAsync({ layout: classifyLayout, compute: { module: device.createShaderModule({ code }), entryPoint: "main" } });
      };
      const [remoteClassify, targetClassify] = await Promise.all([makeOrderedClassify(false), makeOrderedClassify(true)]);
      const evidence = [];
      const cases = [[899, "early"], [900, "early"], [901, "early"], [901, "late"]];
      let recovery;
      let cost;
      const trials = [
        ...[0, 1].flatMap((phase) => cases.map(([n, place]) => [n, place, phase, "cold"])),
        [901, "late", 1, "history"],
        [901, "late", 1, "poisonPrimaryAux"]
      ];
      for (const [candidates, placement, wantedPhase, mode] of trials) {
        runtime.invalidate();
        const caseResources = resources.length;
        const tiles = new Set([targetTile, targetTile + 1]);
        for (let rank = 0; tiles.size < candidates; rank++) {
          tiles.add(placement === "early" ? rank : tileCount - 1 - rank);
        }
        const tileAt = (x, y) => Math.floor(y / 16) * tilesX + Math.floor(x / 16);
        const scene = {
          width,
          height,
          frameIndex: 7,
          roughnessFn: (x, y) => tiles.has(tileAt(x, y)) ? 0.16 : 0.95,
          // Orthographic reverse Z: the base lobe points +X and toward the camera,
          // above the receiver until it reaches the camera-facing edge of the stripe.
          // The coat points in +Y instead. The stripe is outside both measured tiles.
          normalFn: (x) => x >= 688 && x < 696 ? [-1, 0, 0] : [0.6, 0, 0.8],
          depthFn: (x) => x >= 688 && x < 696 ? 0.51 : 0.5,
          prevLitRgbFn: (x) => x >= 344 && x < 348 ? [12, 4, 1] : [0, 0, 0],
          coatFn: (x, y) => tiles.has(tileAt(x, y))
            ? { factor: 0.85, roughness: 0.065, normal: [0, 0.6, 0.8] }
            : null,
          allowCoat: true
        };
        const fixture = buildSceneFixture(scene);
        if (wantedPhase !== 0) {
          const warmFixture = mode === "cold" ? fixture : buildSceneFixture({ ...scene,
            prevLitRgbFn: (x) => x >= 344 && x < 348 ? [24, 8, 2] : [0, 0, 0]
          });
          check(runtime.prepare({ ...warmFixture, reset: true }), "secondary cliff warmup prepare failed");
          const warmup = device.createCommandEncoder({ label: "R0.28 advance submitted phase" });
          const warmResult = runtime.encode(warmup);
          if (mode !== "cold") {
            // Isolate secondary motion from the primary sample-age ramp: the same known
            // nonzero previous age in both histories makes valid history influence the result.
            const age8 = 8 << 5;
            const stats = makeBuffer("oracle/history age", warmResult.statistics.size,
              GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
              new Uint32Array(warmResult.statistics.size / 4).fill(age8 | (age8 << 16)));
            warmup.copyBufferToBuffer(stats, 0, warmResult.statistics, 0, stats.size);
          }
          device.queue.submit([warmup.finish()]);
          const warmupDone = device.queue.onSubmittedWorkDone();
          runtime.commit(warmupDone);
          await warmupDone;
        }
        const phase = runtime.phase;
        check(phase === wantedPhase, "fixture did not advance the submitted phase");
        const injectSpatial = phase === 0;
        check(runtime.prepare({ ...fixture, reset: mode === "cold" }), "secondary cliff prepare failed");
        const frame = runtime.frame;
        check(frame.historyValid === (mode !== "cold"), "history fixture took the wrong branch");
        const { capacity } = frame;
        const workset = runtime.pending.set;
        check(workset.secondaryBatchIndices?.size === capacity.secondaryContinuationCount * capacity.chunkUniformStride,
          "actual secondary uniform allocation differs from the capacity plan");
        check(capacity.secondaryLayout.maxSecondaryTiles === 900, "expected production 720p low-rate capacity");
        const encoder = device.createCommandEncoder({ label: "R0.28 secondary cliff" });
        const beginComputePass = encoder.beginComputePass;
        const batches = [];
        const primaryProducts = [];
        const spatial = [];
        const { secondaryLayout } = capacity;
        const historyBytes = secondaryLayout.historyBankWords * 4;
        const historyOffset = secondaryLayout.historyOffsetWords * 4 + frame.resolved.secMapBank * historyBytes;
        const directionOffset = secondaryLayout.directionOffsetWords * 4;
        // Known linear grey step at the shared edge; last stage must see it independently of
        // actual tracing and of whether either tile happened to land in the tail batch.
        const temporalInput = new Uint32Array(capacity.tracePixels);
        const grey = (mantissa) => ((16 << 27) | (mantissa << 18) | (mantissa << 9) | mantissa) >>> 0;
        for (let y = 0; y < capacity.traceHeight; y++) {
          for (let x = 0; x < capacity.traceWidth; x++) {
            const tile = Math.floor(y / 8) * tilesX + Math.floor(x / 8);
            if (tiles.has(tile)) temporalInput[y * capacity.traceWidth + x] = grey(tile === targetTile + 1 ? 128 : 96);
          }
        }
        const injectedHistory = makeBuffer("oracle/spatial input", historyBytes,
          GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, temporalInput);
        const skyWords = Math.ceil(capacity.traceWidth / 4) * capacity.traceHeight;
        // The fixture can produce zero for miss-only pixels. Seed distinctly nonzero primary
        // products at this boundary so an unauthorized write of zero remains observable.
        const probeMarker = 0x7a625b49;
        const markerSize = Math.max(frame.statistics.size, skyWords * 4);
        const markers = makeBuffer("oracle/primary write-domain marker", markerSize,
          GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, new Uint32Array(markerSize / 4).fill(probeMarker));
        const capturePrimary = () => ({
          statistics: readBuffer(encoder, frame.statistics),
          sky: readBuffer(encoder, frame.resolved.secondaryBase, skyWords * 4, capacity.secondaryLayout.skyOffsetWords * 4)
        });
        let classifyRead;
        let poolRead;
        const { rawAndAux, rayAndMissBuf } = runtime.pending.set;
        const poisonWords = new Uint32Array(capacity.tracePixels * 2);
        // A primary distance of 2 m in the public logarithmic auxiliary encoding.
        const distance2m = 1 + Math.round(Math.log2(2 * 250) * 1021 / 17);
        for (let i = 1; i < poisonWords.length; i += 2) poisonWords[i] = (distance2m << 2) | 3;
        const poison = mode === "poisonPrimaryAux" ? makeBuffer("oracle/invalid primary aux dependency",
          poisonWords.byteLength, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, poisonWords) : null;
        encoder.beginComputePass = function (descriptor) {
          if (descriptor?.label === "Refl/ClassifyBinSort" && candidates === 901 && placement === "late") {
            const pass = beginComputePass.call(this, descriptor);
            const dispatch = pass.dispatchWorkgroups;
            let classified = false;
            pass.dispatchWorkgroups = function (x, y = 1, z = 1) {
              if (!classified) {
                classified = true;
                this.setPipeline(remoteClassify);
                dispatch.call(this, x, y, z);
                this.setPipeline(targetClassify);
                dispatch.call(this, 1, 1, 1);
              } else {
                dispatch.call(this, x, y, z);
              }
            };
            return pass;
          }
          if (descriptor?.label === "Refl/TraceHiz") {
            // Read after scatter and before TraceHiz or A-Trous reuses queue storage.
            classifyRead ??= readBuffer(this, rawAndAux, capacity.tracePixels * 8);
            poolRead ??= readBuffer(this, frame.resolved.secondaryBase);
            batches.push({
              counts: readBuffer(this, frame.counts, SSSR_COUNT_BYTES),
              args: readBuffer(this, frame.args, SSSR_TRACE_RAYS_ARGS_OFFSET + 16),
              queue: readBuffer(this, rayAndMissBuf, capacity.rayQueueCapacity * REFL_RAY_ENTRY_BYTES)
            });
          }
          if (descriptor?.label === "Refl/SecondarySpatialPolish") {
            const base = frame.resolved.secondaryBase;
            spatial.push({
              pendingTailCount: primaryProducts.length,
              requested: readBuffer(this, base, candidates * 4, secondaryLayout.secondaryTilesOffsetWords * 4),
              args: readBuffer(this, frame.args, REFL_SEC_DENOISE_ARGS_OFFSET + 16),
              temporal: readBuffer(this, base, historyBytes, historyOffset)
            });
            if (injectSpatial) this.copyBufferToBuffer(injectedHistory, 0, base, historyOffset, historyBytes);
          }
          if (descriptor?.label !== "Refl/SecondaryTemporalBatch") return beginComputePass.call(this, descriptor);
          if (poison) this.copyBufferToBuffer(poison, 0, rawAndAux, 0, poison.size);
          if (injectSpatial) {
            this.copyBufferToBuffer(markers, 0, frame.statistics, 0, frame.statistics.size);
            this.copyBufferToBuffer(markers, 0, frame.resolved.secondaryBase, capacity.secondaryLayout.skyOffsetWords * 4, skyWords * 4);
          }
          const before = capturePrimary();
          const pass = beginComputePass.call(this, descriptor);
          const end = pass.end;
          pass.end = function () {
            end.call(this);
            primaryProducts.push({ before, after: capturePrimary() });
          };
          return pass;
        };
        const resolved = runtime.encode(encoder);
        const composited = composeRegion(encoder, resolved);
        const secondaryRead = readBuffer(encoder, frame.resolved.secondaryBase);
        device.queue.submit([encoder.finish()]);
        const done = device.queue.onSubmittedWorkDone();
        runtime.commit(done);
        await done;
        check(batches.length > 0 && classifyRead && poolRead, "missing production classify-to-trace readback");
        const raw = new Uint32Array(await (await classifyRead)());
        const classified = new Uint32Array(await (await poolRead)());
        const secondaryByTile = new Map();
        const targetBatches = new Set();
        const seen = new Uint8Array(capacity.tracePixels);
        const faults = { unexpected: 0, duplicate: 0, sub: 0, bin: 0, primaryInTail: 0 };
        const batchCounts = [];
        for (const [batch, capture] of batches.entries()) {
          const counts = new Uint32Array(await (await capture.counts)());
          const args = new Uint32Array(await (await capture.args)());
          const queue = new Uint32Array(await (await capture.queue)());
          const count = args[SSSR_TRACE_RAYS_ARGS_OFFSET / 4 + 3];
          check(count === counts[68] && count <= capacity.rayQueueCapacity, "inconsistent trace extent");
          check(counts[3] === candidates, "wrong request population");
          const histogram = new Uint32Array(64);
          let secondaryRays = 0;
          for (let slot = 0; slot < count; slot++) {
            const trace = queue[2 * slot];
            const meta = queue[2 * slot + 1];
            const sub = meta & 3;
            const bin = (meta >>> 2) & 63;
            const secondary = (meta & 256) !== 0;
            histogram[bin]++;
            if (slot < counts[72 + bin] || slot >= counts[136 + bin]) faults.bin++;
            if (batch > 0 && !secondary) faults.primaryInTail++;
            if (!secondary) continue;
            secondaryRays++;
            const x = trace % capacity.traceWidth;
            const y = Math.floor(trace / capacity.traceWidth);
            const tile = Math.floor(y / 8) * tilesX + Math.floor(x / 8);
            if (trace >= capacity.tracePixels || !tiles.has(tile) || (meta >>> 9) !== 0) {
              faults.unexpected++;
              continue;
            }
            if (seen[trace]++) faults.duplicate++;
            if (sub !== ((raw[2 * trace + 1] >>> 6) & 3)) faults.sub++;
            if (bin !== ((raw[2 * trace + 1] >>> 10) & 63)) faults.bin++;
            secondaryByTile.set(tile, (secondaryByTile.get(tile) ?? 0) + 1);
            if (tile === targetTile) targetBatches.add(batch);
          }
          for (let bin = 0; bin < 64; bin++) {
            if (histogram[bin] !== counts[4 + bin]) faults.bin++;
          }
          batchCounts.push({ count, secondaryRays, tiles: counts[393] });
        }
        const missing = [...tiles].filter((tile) => secondaryByTile.get(tile) !== 64);
        const product = new Uint32Array(await (await secondaryRead)());
        const layout = capacity.secondaryLayout;
        const bank = frame.resolved.secMapBank;
        const mapBase = layout.mapOffsetWords + bank * layout.mapBankWords;
        const pending = [];
        for (let tile = 0; tile < layout.mapBankWords; tile++) {
          if (product[mapBase + tile] === REFL_SECONDARY_PENDING) pending.push(tile);
        }
        const targetTraceX = (targetTile % tilesX) * 8;
        const targetTraceY = Math.floor(targetTile / tilesX) * 8;
        const targetDirections = [];
        for (let ly = 0; ly < 8; ly++) {
          for (let lx = 0; lx < 8; lx++) {
            const traceIndex = (targetTraceY + ly) * capacity.traceWidth + targetTraceX + lx;
            targetDirections.push(classified[layout.directionOffsetWords + traceIndex]);
          }
        }
        const targetRays = secondaryByTile.get(targetTile) ?? 0;
        faults.targetDidNotSpill = Number(candidates === 901 && placement === "late" && !targetBatches.has(1));
        const primaryWrites = { statistics: 0, sky: 0 };
        check(primaryProducts.length === batches.length - 1, "missing primary product snapshots for continuation");
        for (const { before, after } of primaryProducts) {
          for (const field of Object.keys(primaryWrites)) {
            const oldWords = new Uint32Array(await (await before[field])());
            const newWords = new Uint32Array(await (await after[field])());
            for (let i = 0; i < oldWords.length; i++) {
              if (injectSpatial) check(oldWords[i] === probeMarker, "missing primary write-domain marker");
              primaryWrites[field] += Number(oldWords[i] !== newWords[i]);
            }
          }
        }
        Object.assign(faults, { primaryStatisticsChanged: primaryWrites.statistics, primarySkyChanged: primaryWrites.sky });
        check(spatial.length === 1 && resolved.secFiltered, "missing published secondary spatial product");
        const [filter] = spatial;
        check(filter.pendingTailCount === batches.length - 1, "spatial pass preceded temporal continuation");
        const requested = new Uint32Array(await (await filter.requested)());
        const args = new Uint32Array(await (await filter.args)()).slice(REFL_SEC_DENOISE_ARGS_OFFSET / 4);
        check(args[3] === candidates && args[0] * args[1] >= candidates && args[2] === 1, "spatial dispatch missed requested tiles");
        const requestedTiles = new Set();
        for (const packed of requested) requestedTiles.add((packed >>> 16) * tilesX + (packed & 0xffff));
        faults.spatialMissingTile = [...tiles].filter((tile) => !requestedTiles.has(tile)).length;
        faults.spatialChangedHistory = 0;
        faults.spatialCoverage = 0;
        const actualTemporal = new Uint32Array(await (await filter.temporal)());
        const spatialInput = injectSpatial ? temporalInput : actualTemporal;
        for (let i = 0; i < spatialInput.length; i++) {
          faults.spatialChangedHistory += Number(spatialInput[i] !== product[historyOffset / 4 + i]);
          faults.spatialCoverage += Number(Boolean(spatialInput[i]) !== Boolean(product[directionOffset / 4 + i]));
        }
        const interior = targetTraceY * capacity.traceWidth + targetTraceX;
        const edge = interior + 7;
        const filteredInterior = product[directionOffset / 4 + interior];
        const filteredEdge = product[directionOffset / 4 + edge];
        const decodeRed = (word) => (word & 511) * 2 ** ((word >>> 27) - 24);
        faults.spatialIgnoredNeighbor = Number(injectSpatial && !(decodeRed(filteredEdge) > decodeRed(filteredInterior)));
        const targetWords = (words, offset) => Array.from({ length: 64 }, (_, i) => words[offset + interior + (i & 7) + (i >>> 3) * capacity.traceWidth]);
        const targetTemporal = targetWords(actualTemporal, 0);
        const targetSpatial = targetWords(product, directionOffset / 4);
        const targetTemporalHits = targetTemporal.filter(Boolean).length;
        const targetTemporalPeak = Math.max(...targetTemporal.map(decodeRed));
        const composed = new Float32Array(await (await composited)());
        faults.invalidComposite = Number(composed.some((value, i) => !Number.isFinite(value) || (i % 4 === 3 && value !== -1 && value !== 0.75)));
        faults.missingComposite = Number(!composed.some((value, i) => i % 4 === 0 && value > (injectSpatial ? 0.125 : 0.5)));
        faults.missingBrightStripe = Number(targetTemporalHits === 0 || targetTemporalPeak <= 0.5);
        evidence.push({ candidates, placement, phase, mode, allocatedTiles: secondaryByTile.size, missing, pending, targetTile, targetRays, targetBatches: [...targetBatches], targetDirections, targetTemporal, targetSpatial, targetComposed: Array.from(composed), targetTemporalHits, targetTemporalPeak, filteredInterior, filteredEdge, batches: batchCounts, faults });
        if (candidates === 899 && phase === 1 && mode === "cold") {
          check(batchCounts.slice(1).every(({ count, tiles }) => count === 0 && tiles === 0), "cost fixture has nonempty continuations");
          const timing = device.createQuerySet({ type: "timestamp", count: 2 });
          resources.push(timing);
          const timestamps = makeBuffer("oracle/continuation timestamps", 16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
          const samples = [];
          for (let sample = 0; sample < 10; sample++) {
            check(runtime.prepare({ ...fixture, reset: true }), "no-overflow replay did not prepare");
            const timingEncoder = device.createCommandEncoder();
            const beginPass = timingEncoder.beginComputePass;
            let first = true;
            let continuationEnds = 0;
            timingEncoder.beginComputePass = function (descriptor) {
              if (first && descriptor?.label === "Refl/PrepareSecondaryBatch") {
                first = false;
                return beginPass.call(this, { ...descriptor, timestampWrites: { querySet: timing, beginningOfPassWriteIndex: 0 } });
              }
              if (descriptor?.label === "Refl/SecondaryTemporalBatch" && ++continuationEnds === capacity.secondaryContinuationCount) {
                return beginPass.call(this, { ...descriptor, timestampWrites: { querySet: timing, endOfPassWriteIndex: 1 } });
              }
              return beginPass.call(this, descriptor);
            };
            const beginCpu = performance.now();
            runtime.encode(timingEncoder);
            const encodeWallMs = performance.now() - beginCpu;
            check(!first && continuationEnds === capacity.secondaryContinuationCount, "invalid continuation timing extent");
            timingEncoder.resolveQuerySet(timing, 0, 2, timestamps, 0);
            const time = readBuffer(timingEncoder, timestamps);
            const queued = readBuffer(timingEncoder, runtime.frame.counts, 4, 12);
            device.queue.submit([timingEncoder.finish()]);
            const timeDone = device.queue.onSubmittedWorkDone();
            runtime.commit(timeDone);
            await timeDone;
            const ticks = new BigUint64Array(await (await time)());
            check(ticks[1] > ticks[0] && new Uint32Array(await (await queued)())[0] === 899, "invalid no-overflow measurement");
            if (sample >= 2) samples.push({ continuationWindowMs: Number(ticks[1] - ticks[0]) / 1e6, encodeWallMs });
          }
          const oldBytes = runtime.allocatedBytes;
          const resized = buildSceneFixture({ width: 1920, height: 1080, allowCoat: false, roughnessFn: () => 0.95 });
          check(runtime.prepare({ ...resized, reset: true }), "replacement workset did not fit");
          const peakBytes = runtime.allocatedBytes;
          const resizeEncoder = device.createCommandEncoder();
          runtime.encode(resizeEncoder);
          device.queue.submit([resizeEncoder.finish()]);
          const resizeDone = device.queue.onSubmittedWorkDone();
          runtime.commit(resizeDone);
          const inFlightBytes = runtime.allocatedBytes;
          await resizeDone;
          const settledBytes = runtime.allocatedBytes;
          check(peakBytes === inFlightBytes && peakBytes > Math.max(oldBytes, settledBytes), "missing simultaneous workset lifetime");
          cost = { candidates, warmup: 2, samples, emptyBatches: capacity.secondaryContinuationCount, oldBytes, peakBytes, inFlightBytes, settledBytes };
        }
        if (mode === "history") {
          const emptyDepth = makeTexture("oracle/empty depth", width, height, "depth32float");
          const missingLobes = makeTexture("oracle/pending coat closure", width, height, SSSR_LOBE_FORMAT);
          recovery = [];
          for (const [event, overrides] of [
            ["empty", { depth: emptyDepth }],
            ["pending-coat", { gbufReflectionLobes: missingLobes }],
            ["reopen", {}]
          ]) {
            check(runtime.prepare({ ...fixture, ...overrides }), `secondary recovery prepare failed: ${event}`);
            check(runtime.frame.historyValid, `secondary recovery must reuse history transaction: ${event}`);
            const recoverEncoder = device.createCommandEncoder({ label: `R0.28 ${event}` });
            const recovered = runtime.encode(recoverEncoder);
            check(recovered.secFiltered, "missing recovered spatial product");
            const history = readBuffer(recoverEncoder, recovered.secondaryBase, historyBytes,
              (layout.historyOffsetWords + recovered.secMapBank * layout.historyBankWords) * 4);
            const filtered = readBuffer(recoverEncoder, recovered.secondaryBase, historyBytes, directionOffset);
            const requests = readBuffer(recoverEncoder, runtime.frame.counts, 4, 12);
            const composite = composeRegion(recoverEncoder, recovered);
            device.queue.submit([recoverEncoder.finish()]);
            const recoveryDone = device.queue.onSubmittedWorkDone();
            runtime.commit(recoveryDone);
            await recoveryDone;
            const historyWords = new Uint32Array(await (await history)());
            const filteredWords = new Uint32Array(await (await filtered)());
            const compositeWords = new Float32Array(await (await composite)());
            recovery.push({ event, phase: runtime.phase - 1, requests: new Uint32Array(await (await requests)())[0],
              historyPixels: historyWords.reduce((n, x) => n + Number(x !== 0), 0),
              spatialPixels: filteredWords.reduce((n, x) => n + Number(x !== 0), 0),
              composedPixels: compositeWords.filter((x, i) => i % 4 === 3 && x === 0.75).length,
              backgroundDrift: compositeWords.filter((x, i) => x !== [0.125, 0.25, 0.5, -1][i % 4]).length,
              targetPeak: Math.max(...targetWords(filteredWords, 0).map(decodeRed)) });
          }
        }
        for (const resource of resources.splice(caseResources)) resource.destroy();
      }
      check(errors.length === 0, errors.join("; "));
      const targetDrift = evidence.some((sample) => {
        const reference = evidence.find(({ phase, mode }) => phase === sample.phase && mode === (sample.mode === "cold" ? "cold" : "history"));
        return ["targetDirections", "targetTemporal", "targetSpatial", "targetComposed"].some((field) =>
          sample[field].some((value, i) => value !== reference[field][i]));
      });
      const warm = evidence.find(({ mode }) => mode === "history");
      const cold = evidence.find(({ mode, phase }) => mode === "cold" && phase === warm.phase);
      const warmHistoryChanged = warm.targetTemporal.some((value, i) => value !== cold.targetTemporal[i]);
      const recoveryFailed = recovery.some(({ event, requests, historyPixels, spatialPixels, targetPeak, composedPixels, backgroundDrift }) => event === "reopen"
        ? requests !== 901 || historyPixels === 0 || spatialPixels !== historyPixels || targetPeak <= 0.5 || composedPixels === 0
        : requests !== 0 || historyPixels !== 0 || spatialPixels !== 0 || targetPeak !== 0 || composedPixels !== 0 || backgroundDrift !== 0);
      if (!warmHistoryChanged || targetDrift || recoveryFailed || evidence.some(({ missing, pending, faults }) =>
        missing.length !== 0 || pending.length !== 0 || Object.values(faults).some(Boolean))) {
        const error = new Error("Ray coverage or product ownership failed at the production capacity cliff");
        error.oracleSummary = { capacity: 900, warmHistoryChanged, targetDrift, recovery, cost, evidence };
        throw error;
      }
      return { capacity: 900, warmHistoryChanged, targetDrift, recovery, cost, evidence };
    }
    // 1. Single-lobe half-res MRT ingestion, 2-Pass scopes, clearcoat priority, and HiZ screen hit
    {
      const W = 64;
      const H = 64;
      const fixture = buildSceneFixture({
        width: W,
        height: H,
        frameIndex: 3,
        exposure: 1,
        // Bottom half (y >= 32) is glossy upward-tilted reflector; top half (y < 32) is bright closer wall (z=0.75)
        roughnessFn: (_x, y) => (y >= 32 ? 0.05 : 0.92),
        normalFn: (_x, y) => (y >= 32 ? [0, 0.85, 0.5267827] : [0, 0, 1]),
        coatFn: (x, y) => (y >= 32 && x >= 32 ? { factor: 0.85, roughness: 0.08, normal: [0, 0.85, 0.5267827] } : null),
        depthFn: (_x, y) => (y < 32 ? 0.45 : 0.5),
        prevLitRgbFn: (_x, y) => (y < 16 ? [8, 2, 0.5] : [0.1, 0.1, 0.1]),
        allowCoat: true,
        resolution: "low-rate"
      });
      check(runtime.prepare(fixture), "Wave 3 SssrRuntime prepare failed");
      const frame = runtime.frame;
      check(frame.capacity.lobeCount === 1, `expected single lobe, got ${frame.capacity.lobeCount}`);
      check(frame.capacity.rate === 2 && frame.capacity.workWidth === 32 && frame.capacity.workHeight === 32, "expected half-res work dimensions");
      check(frame.capacity.receiverBytes === 0 && frame.capacity.depthBytes === 0, "expected 0 legacy receiver/depth bytes");
      check(frame.historyValid === false, "cold frame must have historyValid === false");

      const encoder = device.createCommandEncoder();
      const passLabels = [];
      const origBegin = encoder.beginComputePass.bind(encoder);
      encoder.beginComputePass = (desc) => {
        passLabels.push(desc?.label ?? "");
        return origBegin(desc);
      };
      const resolved = runtime.encode(encoder);
      const getCounts = await readBuffer(encoder, frame.counts, SSSR_COUNT_BYTES);
      const getArgs = await readBuffer(encoder, frame.args, SSSR_INDIRECT_ARGS_BYTES);
      const getSurfaces = await readBuffer(encoder, resolved.workSurface, frame.capacity.workPixels * SSSR_WORK_SURFACE_BYTES);
      const getRadiances = readTexture(encoder, resolved.radiance);
      const getStats = readTexture(encoder, frame.statistics);
      const getVmotion = readTexture(encoder, frame.virtualMotion);
      device.queue.submit([encoder.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      runtime.commit(done);
      await done;

      check(passLabels.length === 4, `expected strictly 4 base compute passes without world fallback, got ${passLabels.length}: ${passLabels.join(", ")}`);
      check(
        passLabels[0] === "Refl/ClassifyBinSort" &&
          passLabels[1] === "Refl/TraceHiz" &&
          passLabels[2] === "Refl/ShadeScreen" &&
          passLabels[3] === "Refl/Denoise",
        `unexpected pass labels: ${passLabels.join(", ")}`
      );

      const counts = new Uint32Array(await getCounts());
      const args = new Uint32Array(await getArgs());
      const surfU32 = new Uint32Array(await getSurfaces());
      const rad = await getRadiances();
      const stats = await getStats();
      const vmotion = await getVmotion();

      check(counts[0] > 0 && args[11] === counts[0], `expected active tiles > 0, counts=${counts[0]}, args[11]=${args[11]}`);
      let baseEligible = 0;
      let coatSelected = 0;
      let skippedRough = 0;
      let brightHits = 0;
      let maxR = 0;
      for (let wy = 0; wy < 32; wy++) {
        for (let wx = 0; wx < 32; wx++) {
          const idx = wy * 32 + wx;
          const meta = surfU32[idx * 4 + 3];
          const eligible = (meta & 0x40000) !== 0;
          const lobe = (meta >> 16) & 1;
          if (wy < 16) {
            if (!eligible) skippedRough++;
          } else if (eligible) {
            if (lobe === 1) coatSelected++;
            else baseEligible++;
          }
          const r = rad[idx * 4];
          const a = rad[idx * 4 + 3];
          check(Number.isFinite(r) && Number.isFinite(a), "non-finite reflection radiance");
          check(Number.isFinite(vmotion[idx * 4 + 2]), "non-finite R9 virtualMotion dominance");
          if (wy >= 16 && r > 1.0 && a > 0.5) brightHits++;
          if (r > maxR) maxR = r;
        }
      }
      check(skippedRough === 16 * 32, `rough top half must be skipped (${skippedRough})`);
      check(baseEligible > 100 && coatSelected > 100, `expected both base (${baseEligible}) and coat-priority (${coatSelected}) work pixels`);
      check(brightHits > 0 && maxR > 1.5, `expected HiZ screen hit on bright upper target (brightHits=${brightHits}, maxR=${maxR})`);
      results.push({ test: "mrt-single-lobe-hiz-hit", passLabels, activeTiles: counts[0], mirrorMisses: counts[1], baseEligible, coatSelected, brightHits, maxR: +maxR.toFixed(3), statCount: +(stats[(20 * 32 + 10) * 4 + 1] * 64).toFixed(2) });

      // 2. Warm temporal accumulation + exposure ratio scaling (1 -> 4)
      const warmFixture = buildSceneFixture({
        width: W,
        height: H,
        frameIndex: 4,
        exposure: 4,
        prevExposure: 1,
        roughnessFn: (_x, y) => (y >= 32 ? 0.05 : 0.92),
        normalFn: (_x, y) => (y >= 32 ? [0, 0.85, 0.5267827] : [0, 0, 1]),
        coatFn: (x, y) => (y >= 32 && x >= 32 ? { factor: 0.85, roughness: 0.08, normal: [0, 0.85, 0.5267827] } : null),
        depthFn: (_x, y) => (y < 32 ? 0.45 : 0.5),
        prevLitRgbFn: (_x, y) => (y < 16 ? [8, 2, 0.5] : [0.1, 0.1, 0.1]),
        allowCoat: true,
        resolution: "low-rate"
      });
      check(runtime.prepare(warmFixture), "warm frame prepare failed");
      check(runtime.frame.historyValid === true, "warm frame must retain historyValid === true");
      const enc2 = device.createCommandEncoder();
      const res2 = runtime.encode(enc2);
      const getRad2 = readTexture(enc2, res2.radiance);
      const getStat2 = readTexture(enc2, runtime.frame.statistics);
      device.queue.submit([enc2.finish()]);
      const done2 = device.queue.onSubmittedWorkDone();
      runtime.commit(done2);
      await done2;
      const rad2 = await getRad2();
      const stat2 = await getStat2();
      let maxR2 = 0;
      let maxSampleCount = 0;
      for (let i = 16 * 32; i < 32 * 32; i++) {
        check(Number.isFinite(rad2[i * 4]), "non-finite warm radiance");
        if (rad2[i * 4] > maxR2) maxR2 = rad2[i * 4];
        if (stat2[i * 4 + 1] * 64 > maxSampleCount) maxSampleCount = stat2[i * 4 + 1] * 64;
      }
      check(maxSampleCount > 1.5, `temporal accumulation sample count did not grow (${maxSampleCount})`);
      check(maxR2 > maxR * 2.5, `exposure 4x scaling did not propagate (${maxR} -> ${maxR2})`);
      results.push({ test: "temporal-accumulation-and-exposure", maxR1: +maxR.toFixed(2), maxR2: +maxR2.toFixed(2), maxSampleCount: +maxSampleCount.toFixed(2) });

      // 3. allowCoat=false falls back to base lobe 0 and invalidates history cleanly
      const noCoatFixture = buildSceneFixture({
        width: W,
        height: H,
        frameIndex: 5,
        exposure: 1,
        roughnessFn: (_x, y) => (y >= 32 ? 0.12 : 0.92),
        normalFn: (_x, y) => (y >= 32 ? [0, 0.85, 0.5267827] : [0, 0, 1]),
        coatFn: (x, y) => (y >= 32 && x >= 32 ? { factor: 0.85, roughness: 0.08 } : null),
        allowCoat: false,
        resolution: "low-rate"
      });
      check(runtime.prepare(noCoatFixture), "no-coat prepare failed");
      check(runtime.frame.historyValid === false, "allowCoat flip must invalidate history");
      const enc3 = device.createCommandEncoder();
      const res3 = runtime.encode(enc3);
      const getSurf3 = await readBuffer(enc3, res3.workSurface, runtime.frame.capacity.workPixels * SSSR_WORK_SURFACE_BYTES);
      device.queue.submit([enc3.finish()]);
      const done3 = device.queue.onSubmittedWorkDone();
      runtime.commit(done3);
      await done3;
      const surf3 = new Uint32Array(await getSurf3());
      let coatCount3 = 0;
      for (let i = 0; i < 32 * 32; i++) {
        if ((surf3[i * 4 + 3] & 0x40000) !== 0 && ((surf3[i * 4 + 3] >> 16) & 1) === 1) coatCount3++;
      }
      check(coatCount3 === 0, `allowCoat=false must emit 0 coat lobes, got ${coatCount3}`);
      results.push({ test: "coat-toggle-fallback", coatCount3 });

      // 4. Abort / retry phase preservation + diagnostics + signal capture + resize
      const phaseBeforeAbort = runtime.phase;
      const diagBuf = makeBuffer("oracle/diag", 32 * 32 * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
      const capTex = makeTexture("oracle/cap", 32, 32, "rgba16float");
      check(
        runtime.prepare({
          ...noCoatFixture,
          gbufFrameIndex: 6,
          diagnostic: { mode: "hit-confidence", buffer: diagBuf },
          capture: { mode: "reprojected", texture: capTex }
        }),
        "abort-test prepare failed"
      );
      runtime.abort();
      check(runtime.phase === phaseBeforeAbort, "abort() must not advance submitted phase");

      for (const mode of ["hit-confidence", "history-acceptance", "sampling", "reprojection-reason", "endpoint-length"]) {
        check(
          runtime.prepare({
            ...noCoatFixture,
            gbufFrameIndex: 6,
            diagnostic: { mode, buffer: diagBuf },
            capture: { mode: mode === "sampling" ? "raw" : "reprojected", texture: capTex }
          }),
          `diagnostic prepare failed for ${mode}`
        );
        const encD = device.createCommandEncoder();
        runtime.encode(encD);
        device.queue.submit([encD.finish()]);
        const doneD = device.queue.onSubmittedWorkDone();
        runtime.commit(doneD);
        await doneD;
      }

      // 5. Full-rate resize & mirror-miss queue emission (r=0.04 looking into sky/empty miss)
      const resized = buildSceneFixture({
        width: 48,
        height: 48,
        frameIndex: 7,
        roughnessFn: () => 0.04,
        normalFn: () => [0, 0, 1],
        depthFn: () => 0.5,
        allowCoat: false,
        resolution: "full-rate"
      });
      check(runtime.prepare(resized), "resized full-rate prepare failed");
      check(runtime.frame.capacity.rate === 1 && runtime.frame.capacity.workWidth === 48, "full-rate resize dimensions mismatch");
      check(runtime.frame.historyValid === false, "resize must invalidate history");
      const encR = device.createCommandEncoder();
      runtime.encode(encR);
      const getCountsR = await readBuffer(encR, runtime.frame.counts, SSSR_COUNT_BYTES);
      device.queue.submit([encR.finish()]);
      const doneR = device.queue.onSubmittedWorkDone();
      runtime.commit(doneR);
      await doneR;
      const countsR = new Uint32Array(await getCountsR());
      check(countsR[0] > 0 && countsR[1] === 0, `full-rate resize without GI worldFallback must emit active tiles (${countsR[0]}) and 0 mirror queue items (${countsR[1]})`);
      results.push({ test: "diagnostics-abort-resize-zero-mirror-when-gi-off", activeTiles: countsR[0], mirrorQueueItems: countsR[1] });
    }

    await device.queue.onSubmittedWorkDone();
    check(errors.length === 0, `WebGPU validation errors: ${errors.join("; ")}`);
    return { passed: true, checks: results.length, results };
  } finally {
    runtime.destroy();
    await device.queue.onSubmittedWorkDone();
    for (const r of resources) r.destroy();
  }
}
