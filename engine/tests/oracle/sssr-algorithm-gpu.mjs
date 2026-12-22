import { HybridReflectionsRuntime } from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_WORK_SURFACE_BYTES
} from "../../.test-dist/render/reflections/SssrAbi.js";
import {
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_TILE_FLAG_COAT,
  planSparseTileClosurePool,
  SPARSE_CLOSURE_POOL_META_WORDS,
  SPARSE_CLOSURE_SLAB_WORDS,
  SPARSE_CLOSURE_TILE_HEADER_WORDS,
  sparseClosurePoolMetaWords
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import {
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
export async function runSssrAlgorithmGpuOracle(device) {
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
  const readBuffer = async (encoder, source, size = source.size) => {
    const staging = makeBuffer("oracle/readbuf", size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyBufferToBuffer(source, 0, staging, 0, size);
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
    const poolPlan = planSparseTileClosurePool(width, height, true, false, { slab1Ratio: 1.0 });
    const poolWords = new Uint32Array(poolPlan.totalBytes / 4);
    poolWords.set(sparseClosurePoolMetaWords(poolPlan), 0);
    let slab1Cursor = 0;
    const depthF32 = new Float32Array(pixels);
    const idData = new Uint32Array(pixels);
    const prevIdData = new Uint32Array(pixels);
    const seedData = new Uint32Array(pixels * 2);

    for (let ty = 0; ty < poolPlan.tilesY; ty++) {
      for (let tx = 0; tx < poolPlan.tilesX; tx++) {
        let m1Lo = 0;
        let m1Hi = 0;
        const tileSlabs = [];
        for (let ly = 0; ly < 8; ly++) {
          const y = ty * 8 + ly;
          if (y >= height) continue;
          for (let lx = 0; lx < 8; lx++) {
            const x = tx * 8 + lx;
            if (x >= width) continue;
            const i = y * width + x;
            const r = roughnessFn(x, y);
            const n = normalFn(x, y);
            const coat = coatFn ? coatFn(x, y) : null;
            rt1Data.set([128, 128, 128, Math.max(0, Math.min(255, Math.round(Math.sqrt(Math.max(0, r)) * 255)))], i * 4);
            rt2Data.set([packOct16Snorm(n[0], n[1], n[2]), packRt2Flags(frameIndex, n, { coat: !!coat })], i * 2);
            if (coat) {
              const bit = (ly << 3) | lx;
              if (bit < 32) m1Lo = (m1Lo | (1 << bit)) >>> 0;
              else m1Hi = (m1Hi | (1 << (bit - 32))) >>> 0;
              const cn = coat.normal ?? n;
              const w1 = packUnorm8x4(coat.factor, Math.sqrt(Math.max(0, coat.roughness)), 1, 1 / 3);
              const w2 = ((packOct8(cn[0], cn[1], cn[2]) & 0xffff) | (CLOSURE_PIXEL_FLAG_COAT << 24)) >>> 0;
              tileSlabs.push([0, w1, w2, 0xffff]);
            }
            depthF32[i] = depthFn(x, y);
            idData[i] = idFn(x, y);
            prevIdData[i] = (prevIdFn ?? idFn)(x, y);
            const linearDepth = 4 * (1 - depthF32[i]);
            const packedSeed = packTemporalSeedCpu(0, 0, linearDepth);
            seedData[i * 2] = packedSeed[0];
            seedData[i * 2 + 1] = packedSeed[1];
          }
        }
        if (tileSlabs.length > 0 && slab1Cursor + tileSlabs.length <= poolPlan.slab1Cap) {
          const tileIdx = ty * poolPlan.tilesX + tx;
          const h = SPARSE_CLOSURE_POOL_META_WORDS + tileIdx * SPARSE_CLOSURE_TILE_HEADER_WORDS;
          poolWords[h] = m1Lo >>> 0;
          poolWords[h + 1] = m1Hi >>> 0;
          poolWords[h + 2] = slab1Cursor >>> 0;
          poolWords[h + 3] = CLOSURE_TILE_FLAG_COAT;
          for (const s of tileSlabs) {
            const wAt = poolPlan.slab1WordBase + slab1Cursor * SPARSE_CLOSURE_SLAB_WORDS;
            poolWords[wAt] = s[0];
            poolWords[wAt + 1] = s[1];
            poolWords[wAt + 2] = s[2];
            poolWords[wAt + 3] = s[3];
            slab1Cursor++;
          }
        }
      }
    }

    const gbufRt1 = makeTexture("oracle/rt1", width, height, OPAQUE_DEFERRED_RT1_FORMAT);
    const gbufRt2 = makeTexture("oracle/rt2", width, height, OPAQUE_DEFERRED_RT2_FORMAT);
    const gbufClosurePool = makeBuffer("oracle/closure-pool", poolPlan.totalBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, poolWords);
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
      gbufClosurePool,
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
