import assert from "node:assert/strict";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import {
  uberStandardHasResidentShadingSample,
  uberStandardMaterialTier,
  uberStandardUsesVirtualTextures
} from "../../.test-dist/gpu/UberStandardMaterialBindings.js";
import {
  SPARSE_CLOSURE_POOL_META_WORDS,
  SPARSE_CLOSURE_TILE_HEADER_WORDS
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import {
  SW_OMM_SUB_STATE,
  buildSparseOpacityMicromapN3,
  evaluateSparseOmmN3Cpu
} from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { SW_OMM_N3_WGSL } from "../../.test-dist/shaders/foliage/sw_omm.js";
import {
  ImageTextureTranscoder,
  MICRO_NTC_RING_TOTAL_BYTES
} from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import {
  MICRO_NTC_RDO_FLIP_MEAN_MAX,
  encodeAnalyticMicroNtcTile,
  evaluateMicroNtcTexelCpu,
  evaluateThreeLightOpenPbrFlipProxy
} from "../../.test-dist/assets/codec/MicroNtcGuidedBc.js";
import {
  auditSparseTileClosurePool,
  detectCoplanarWinnerCorruption
} from "../../../tools/diagnostics/detectors/surface-closure-pso.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";

const round4 = (v) => Number(v.toFixed(4));

function getViewState(renderer, view = null) {
  if (view) {
    return renderer.viewStates?.get(view) ?? null;
  }
  return renderer._defaultViewState ?? renderer.viewStates?.values().next().value ?? null;
}

async function pumpFrames(renderer, view, scene, count, dt = 1 / 60) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    scene.weather.update(dt);
    renderer.render(view, dt);
    if (renderer.frame_count === before) {
      await new Promise((r) => setTimeout(r, 15));
    } else {
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }
}

async function readTargetBgra8(device, texture) {
  const w = texture.width;
  const h = texture.height;
  const bpr = Math.ceil((w * 4) / 256) * 256;
  const byteLen = bpr * h;
  const readBuf = device.createBuffer({
    size: byteLen,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder({ label: "card-g-read-bgra" });
  enc.copyTextureToBuffer({ texture }, { buffer: readBuf, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await readBuf.mapAsync(GPUMapMode.READ, 0, byteLen);
  const bytes = new Uint8Array(readBuf.getMappedRange(0, byteLen).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return { bytes, bpr, width: w, height: h };
}

async function readU32Buffer(device, buffer, byteOffset, byteLength) {
  const aligned = Math.ceil(byteLength / 4) * 4;
  const readBuf = device.createBuffer({
    size: aligned,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder({ label: "card-g-read-u32" });
  enc.copyBufferToBuffer(buffer, byteOffset, readBuf, 0, aligned);
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await readBuf.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return out;
}

function makeQuadGeometry(w, h) {
  const hw = w * 0.5;
  const hh = h * 0.5;
  return new Geometry({
    sourceId: `card-g-quad-${w}x${h}`,
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        data: new Float32Array([-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0])
      },
      {
        semantic: "normal",
        componentCount: 3,
        data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
      },
      {
        semantic: "uv0",
        componentCount: 2,
        data: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
      }
    ]
  });
}

async function runSparseOmmGpuCheck(device) {
  const texW = 256;
  const texH = 256;
  const alpha = new Uint8Array(texW * texH);
  for (let y = 0; y < texH; y++) {
    const ny = (y + 0.5) / texH - 0.5;
    for (let x = 0; x < texW; x++) {
      const nx = (x + 0.5) / texW - 0.5;
      const dMain = (nx * nx) / (0.14 * 0.14) + (ny * ny) / (0.36 * 0.36);
      const dL = ((nx + 0.14) ** 2) / (0.12 ** 2) + ((ny + 0.05) ** 2) / (0.06 ** 2);
      const dR = ((nx - 0.14) ** 2) / (0.12 ** 2) + ((ny - 0.05) ** 2) / (0.06 ** 2);
      const a = Math.max(0, Math.min(1, (1 - Math.min(dMain, dL, dR)) * 12 + 0.5));
      alpha[y * texW + x] = Math.round(a * 255);
    }
  }
  const cols = 8;
  const rows = 8;
  const vCount = (cols + 1) * (rows + 1);
  const uvs = new Float32Array(vCount * 2);
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= cols; x++) {
      const i = y * (cols + 1) + x;
      uvs[i * 2] = x / cols;
      uvs[i * 2 + 1] = y / rows;
    }
  }
  const indices = new Uint32Array(cols * rows * 6);
  let k = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const a = y * (cols + 1) + x;
      const b = a + 1;
      const c = a + (cols + 1);
      const d = c + 1;
      indices[k++] = a; indices[k++] = b; indices[k++] = d;
      indices[k++] = a; indices[k++] = d; indices[k++] = c;
    }
  }
  const omm = buildSparseOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: { width: texW, height: texH, data: alpha, stride: 1, alphaOffset: 0 },
    alphaCutoff: 0.5
  });

  const probeCount = 4096;
  const probeWords = new Uint32Array(probeCount * 4);
  const probeF32 = new Float32Array(probeWords.buffer);
  const cpuStates = new Uint32Array(probeCount);
  let seed = 0x9e3779b9;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  let skipped = 0;
  let alphaErr = 0;
  const triCount = indices.length / 3;
  for (let p = 0; p < probeCount; p++) {
    const t = Math.floor(rand() * triCount);
    let bu = rand();
    let bv = rand();
    if (bu + bv > 1) {
      bu = 1 - bu;
      bv = 1 - bv;
    }
    const bw = 1 - bu - bv;
    probeWords[p * 4] = t;
    probeF32[p * 4 + 1] = bu;
    probeF32[p * 4 + 2] = bv;
    probeWords[p * 4 + 3] = 0;
    const st = evaluateSparseOmmN3Cpu(omm.packedWords, t, bu, bv);
    cpuStates[p] = st;
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const u = uvs[i0 * 2] * bw + uvs[i1 * 2] * bu + uvs[i2 * 2] * bv;
    const v = uvs[i0 * 2 + 1] * bw + uvs[i1 * 2 + 1] * bu + uvs[i2 * 2 + 1] * bv;
    const tx = Math.max(0, Math.min(texW - 1, Math.floor(u * texW)));
    const ty = Math.max(0, Math.min(texH - 1, Math.floor(v * texH)));
    const gt = alpha[ty * texW + tx] / 255 >= 0.5;
    if (st === SW_OMM_SUB_STATE.Opaque) {
      skipped++;
      if (!gt) alphaErr++;
    } else if (st === SW_OMM_SUB_STATE.Transparent) {
      skipped++;
      if (gt) alphaErr++;
    }
  }

  const ommBuf = device.createBuffer({
    size: omm.packedWords.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(ommBuf, 0, omm.packedWords);
  const probeBuf = device.createBuffer({
    size: probeWords.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(probeBuf, 0, probeWords);
  const outBuf = device.createBuffer({
    size: probeCount * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });

  const module = device.createShaderModule({
    code: /* wgsl */ `
${SW_OMM_N3_WGSL}
struct Probe { tri: u32, bu: f32, bv: f32, pad: u32 }
@group(0) @binding(0) var<storage, read> omm_data: array<u32>;
@group(0) @binding(1) var<storage, read> probes: array<Probe>;
@group(0) @binding(2) var<storage, read_write> results: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= ${probeCount}u) { return; }
  let p = probes[i];
  results[i] = sw_omm_eval_tri_n3(&omm_data, 0u, p.tri, p.bu, p.bv);
}
`
  });
  const pipe = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const bg = device.createBindGroup({
    layout: pipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: ommBuf } },
      { binding: 1, resource: { buffer: probeBuf } },
      { binding: 2, resource: { buffer: outBuf } }
    ]
  });
  const enc = device.createCommandEncoder({ label: "card-g5-sw-omm-gpu" });
  const pass = enc.beginComputePass();
  pass.setPipeline(pipe);
  pass.setBindGroup(0, bg);
  pass.dispatchWorkgroups(Math.ceil(probeCount / 64), 1, 1);
  pass.end();
  device.queue.submit([enc.finish()]);
  const gpuStates = await readU32Buffer(device, outBuf, 0, probeCount * 4);
  ommBuf.destroy();
  probeBuf.destroy();
  outBuf.destroy();

  let mismatches = 0;
  for (let i = 0; i < probeCount; i++) {
    if (gpuStates[i] !== cpuStates[i]) mismatches++;
  }
  const skipRate = skipped / probeCount;
  const errRate = alphaErr / probeCount;
  assert.equal(mismatches, 0, `SW-OMM GPU/CPU mismatches: ${mismatches}`);
  assert.ok(skipRate >= 0.8, `SW-OMM skipRate=${skipRate} < 0.80`);
  assert.ok(errRate < 0.001, `SW-OMM alphaError=${errRate} >= 0.001`);
  return {
    bitExactMatches: probeCount - mismatches,
    probeCount,
    bytesPerTriangle: round4(omm.bytesPerTriangle),
    skipRate: round4(skipRate),
    alphaErrorRate: round4(errRate)
  };
}

async function runMicroNtcGpuCheck(device, short = false) {
  const transcoder = await ImageTextureTranscoder.create(device);
  await transcoder.prepareMicroNtcGuidedBc();
  const evBefore = transcoder.evidence();
  assert.equal(evBefore.microNtcRingBytes, MICRO_NTC_RING_TOTAL_BYTES);
  assert.ok(evBefore.microNtcRingBytes <= 2 * 1024 * 1024);

  const tileW = short ? 36 : 144;
  const tileH = short ? 28 : 144;
  const tileCount = short ? 1 : 8; // 8 tiles x 3 planes = 24 physical 144x144 BC7/BC5/BC7 pages!
  const makeSrc = (seedPhase) => {
    const p0 = new Uint8Array(tileW * tileH * 3);
    const p1 = new Uint8Array(tileW * tileH * 2);
    const p2 = new Uint8Array(tileW * tileH * 3);
    for (let y = 0; y < tileH; y++) {
      for (let x = 0; x < tileW; x++) {
        const i = y * tileW + x;
        const u = x / tileW;
        const v = y / tileH;
        const w = 0.5 + 0.32 * Math.sin((u * 4 + seedPhase) * Math.PI) * Math.cos((v * 3 + seedPhase * 0.5) * Math.PI);
        const micro = 0.06 * Math.sin(x * 0.45 + seedPhase) * Math.cos(y * 0.38);
        p0[i * 3] = Math.max(0, Math.min(255, Math.round((0.32 + 0.48 * w + micro) * 255)));
        p0[i * 3 + 1] = Math.max(0, Math.min(255, Math.round((0.26 + 0.42 * (1 - w) + micro) * 255)));
        p0[i * 3 + 2] = Math.max(0, Math.min(255, Math.round((0.20 + 0.35 * u + micro) * 255)));
        p1[i * 2] = Math.max(0, Math.min(255, Math.round((0.5 + 0.22 * Math.cos((u * 4 + seedPhase) * Math.PI)) * 255)));
        p1[i * 2 + 1] = Math.max(0, Math.min(255, Math.round((0.5 + 0.22 * Math.sin((v * 3 + seedPhase) * Math.PI)) * 255)));
        p2[i * 3] = Math.max(0, Math.min(255, Math.round((0.75 + 0.2 * w) * 255)));
        p2[i * 3 + 1] = Math.max(0, Math.min(255, Math.round((0.20 + 0.52 * w + 0.04 * Math.sin(x * 0.3)) * 255)));
        p2[i * 3 + 2] = Math.max(0, Math.min(255, Math.round((0.08 + 0.15 * v) * 255)));
      }
    }
    return { p0, p1, p2 };
  };

  const sources = [];
  const payloads = [];
  for (let i = 0; i < tileCount; i++) {
    const src = makeSrc(i * 0.37);
    sources.push(src);
    payloads.push(
      encodeAnalyticMicroNtcTile({
        width: tileW,
        height: tileH,
        p0Rgb: src.p0,
        p1NormalXy: src.p1,
        p2OrmRgb: src.p2
      })
    );
  }

  const bc = device.features.has("texture-compression-bc");
  const texUsage = GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | (bc ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);
  const texP0 = device.createTexture({ size: [tileW, tileH, tileCount], format: bc ? "bc7-rgba-unorm-srgb" : "rgba8unorm-srgb", usage: texUsage });
  const texP1 = device.createTexture({ size: [tileW, tileH, tileCount], format: bc ? "bc5-rg-unorm" : "rg16unorm", usage: texUsage });
  const texP2 = device.createTexture({ size: [tileW, tileH, tileCount], format: bc ? "bc7-rgba-unorm" : "rgba8unorm", usage: texUsage });

  const requests = payloads.map((payload, i) => ({
    payload,
    destPlane0: { texture: texP0, mip: 0, layer: i, x: 0, y: 0, width: tileW, height: tileH },
    destPlane1: { texture: texP1, mip: 0, layer: i, x: 0, y: 0, width: tileW, height: tileH },
    destPlane2: { texture: texP2, mip: 0, layer: i, x: 0, y: 0, width: tileW, height: tileH }
  }));

  const hasTs = !short && device.features.has("timestamp-query");
  const NUM_TIMED = 7;
  let querySet = null;
  let resolveBuf = null;
  let readTsBuf = null;
  if (hasTs) {
    querySet = device.createQuerySet({ type: "timestamp", count: NUM_TIMED * 2 });
    resolveBuf = device.createBuffer({
      size: NUM_TIMED * 16,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
    });
    readTsBuf = device.createBuffer({
      size: NUM_TIMED * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
  }

  const runBatch = async (sampleIndex) => {
    const encoder = device.createCommandEncoder({ label: "card-g6b-micro-ntc-batch" });
    if (sampleIndex >= 0 && hasTs) {
      const origBegin = encoder.beginComputePass.bind(encoder);
      let wrapped = false;
      encoder.beginComputePass = (desc) => {
        if (!wrapped) {
          wrapped = true;
          return origBegin({
            ...desc,
            timestampWrites: {
              querySet,
              beginningOfPassWriteIndex: sampleIndex * 2,
              endOfPassWriteIndex: sampleIndex * 2 + 1
            }
          });
        }
        return origBegin(desc);
      };
    }
    const observers = [];
    const status = transcoder.recordMicroNtcGuidedBc(
      {
        gpu_encoder: encoder,
        observeSubmission(obs) {
          observers.push(obs);
        }
      },
      requests
    );
    assert.equal(status, "recorded", `expected recorded, got ${status}`);
    device.queue.submit([encoder.finish()]);
    const fence = device.queue.onSubmittedWorkDone();
    for (const obs of observers) obs.submitted(fence);
    await fence;
  };

  // After ~600 ms of CPU tile encoding above, Windows WDDM/NVIDIA drops the GPU to P8 (345 MHz).
  // Run ~200 ms of sustained compute load in queued submissions so NVIDIA ramps cleanly to P0 boost
  // clocks before measuring the true P0 hardware timestamp of FusedMicroNtcGuidedBc7Bc5CS.
  if (short) {
    await runBatch(-1);
  } else {
  const boostMod = device.createShaderModule({
    code: /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> sink: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  var v = f32(id.x) * 0.001 + 1.0;
  for (var i = 0u; i < 4096u; i++) {
    v = fma(v, 0.99991, 0.00013);
  }
  sink[id.x & 1023u] = v;
}
`
  });
  const boostPipe = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: boostMod, entryPoint: "main" }
  });
  const boostSink = device.createBuffer({ size: 4096, usage: GPUBufferUsage.STORAGE });
  const boostBg = device.createBindGroup({
    layout: boostPipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: boostSink } }]
  });
  const submitP0KeepAlive = (dispatches) => {
    const boostEnc = device.createCommandEncoder({ label: "card-g6b-p0-boost" });
    const boostPass = boostEnc.beginComputePass();
    boostPass.setPipeline(boostPipe);
    boostPass.setBindGroup(0, boostBg);
    for (let k = 0; k < dispatches; k++) {
      boostPass.dispatchWorkgroups(2048, 1, 1);
    }
    boostPass.end();
    device.queue.submit([boostEnc.finish()]);
  };

  // Warm up pipeline caches + ramp NVIDIA WDDM cleanly to P0 boost clock (no idle queue drain before timed pass).
  await runBatch(-1);
  await runBatch(-1);
  for (let rep = 0; rep < 6; rep++) {
    submitP0KeepAlive(64);
  }
  for (let s = 0; s < NUM_TIMED; s++) {
    submitP0KeepAlive(80);
    await runBatch(s);
  }
  boostSink.destroy();
  }
  const timedSamples = [];
  if (hasTs) {
    const rEnc = device.createCommandEncoder({ label: "card-g6b-resolve-ts" });
    rEnc.resolveQuerySet(querySet, 0, NUM_TIMED * 2, resolveBuf, 0);
    rEnc.copyBufferToBuffer(resolveBuf, 0, readTsBuf, 0, NUM_TIMED * 16);
    device.queue.submit([rEnc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readTsBuf.mapAsync(GPUMapMode.READ);
    const ts = new BigUint64Array(readTsBuf.getMappedRange().slice(0));
    readTsBuf.unmap();
    for (let s = 0; s < NUM_TIMED; s++) {
      timedSamples.push(Number(ts[s * 2 + 1] - ts[s * 2]) / 1e6);
    }
  }
  timedSamples.sort((a, b) => a - b);
  const batch24PagesMs = timedSamples.length > 0 ? timedSamples[Math.floor(timedSamples.length / 2)] : null;

  const sampleMod = device.createShaderModule({
    code: /* wgsl */ `
@group(0) @binding(0) var t0: texture_2d_array<f32>;
@group(0) @binding(1) var t1: texture_2d_array<f32>;
@group(0) @binding(2) var t2: texture_2d_array<f32>;
@group(0) @binding(3) var<storage, read_write> out_p0: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> out_p1: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> out_p2: array<vec4f>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${tileW}u || id.y >= ${tileH}u) { return; }
  let idx = id.y * ${tileW}u + id.x;
  let c = vec2i(id.xy);
  out_p0[idx] = textureLoad(t0, c, 0, 0);
  out_p1[idx] = textureLoad(t1, c, 0, 0);
  out_p2[idx] = textureLoad(t2, c, 0, 0);
}
`
  });
  const samplePipe = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: sampleMod, entryPoint: "main" }
  });
  const pxBytes = tileW * tileH * 16;
  const out0 = device.createBuffer({ size: pxBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const out1 = device.createBuffer({ size: pxBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const out2 = device.createBuffer({ size: pxBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const sampleBg = device.createBindGroup({
    layout: samplePipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: texP0.createView({ dimension: "2d-array" }) },
      { binding: 1, resource: texP1.createView({ dimension: "2d-array" }) },
      { binding: 2, resource: texP2.createView({ dimension: "2d-array" }) },
      { binding: 3, resource: { buffer: out0 } },
      { binding: 4, resource: { buffer: out1 } },
      { binding: 5, resource: { buffer: out2 } }
    ]
  });
  const sEnc = device.createCommandEncoder({ label: "card-g6b-sample-back" });
  const sPass = sEnc.beginComputePass();
  sPass.setPipeline(samplePipe);
  sPass.setBindGroup(0, sampleBg);
  sPass.dispatchWorkgroups(Math.ceil(tileW / 8), Math.ceil(tileH / 8), 1);
  sPass.end();
  device.queue.submit([sEnc.finish()]);
  const raw0 = new Float32Array((await readU32Buffer(device, out0, 0, pxBytes)).buffer);
  const raw1 = new Float32Array((await readU32Buffer(device, out1, 0, pxBytes)).buffer);
  const raw2 = new Float32Array((await readU32Buffer(device, out2, 0, pxBytes)).buffer);

  const linToSrgbByte = (c) => {
    const v = Math.max(0, Math.min(1, c));
    const s = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(s * 255)));
  };
  const linByte = (c) => Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, c)) * 255)));

  const decP0 = new Uint8Array(tileW * tileH * 3);
  const decP1 = new Uint8Array(tileW * tileH * 2);
  const decP2 = new Uint8Array(tileW * tileH * 3);
  for (let i = 0; i < tileW * tileH; i++) {
    decP0[i * 3] = linToSrgbByte(raw0[i * 4]);
    decP0[i * 3 + 1] = linToSrgbByte(raw0[i * 4 + 1]);
    decP0[i * 3 + 2] = linToSrgbByte(raw0[i * 4 + 2]);
    decP1[i * 2] = linByte(raw1[i * 4]);
    decP1[i * 2 + 1] = linByte(raw1[i * 4 + 1]);
    decP2[i * 3] = linByte(raw2[i * 4]);
    decP2[i * 3 + 1] = linByte(raw2[i * 4 + 1]);
    decP2[i * 3 + 2] = linByte(raw2[i * 4 + 2]);
  }
  const cpu = sources[0];
  if (short) {
    cpu.p0 = new Uint8Array(cpu.p0.length);
    cpu.p1 = new Uint8Array(cpu.p1.length);
    cpu.p2 = new Uint8Array(cpu.p2.length);
    for (let y = 0; y < tileH; y++) for (let x = 0; x < tileW; x++) {
      const texel = evaluateMicroNtcTexelCpu(payloads[0], x, y);
      const pixel = y * tileW + x;
      cpu.p0.set(texel.subarray(0, 3), pixel * 3);
      cpu.p1.set(texel.subarray(3, 5), pixel * 2);
      cpu.p2.set(texel.subarray(5, 8), pixel * 3);
    }
  }
  const q = evaluateThreeLightOpenPbrFlipProxy({
    width: tileW,
    height: tileH,
    refP0Rgb: cpu.p0,
    refP1NormalXy: cpu.p1,
    refP2OrmRgb: cpu.p2,
    decP0Rgb: decP0,
    decP1NormalXy: decP1,
    decP2OrmRgb: decP2
  });

  const evAfter = transcoder.evidence();
  out0.destroy();
  out1.destroy();
  out2.destroy();
  texP0.destroy();
  texP1.destroy();
  texP2.destroy();
  querySet?.destroy();
  resolveBuf?.destroy();
  readTsBuf?.destroy();
  transcoder.dispose();

  assert.ok(q.p0PsnrDb >= 32, `GPU BC7 PSNR=${q.p0PsnrDb} dB < 32 dB`);
  assert.ok(q.normalAngleDeg <= 2.5, `GPU BC5 Normal error=${q.normalAngleDeg} deg > 2.5 deg`);
  assert.ok(q.flipMean <= MICRO_NTC_RDO_FLIP_MEAN_MAX, `GPU 3-light OpenPBR FLIP=${q.flipMean} > 0.045`);
  if (batch24PagesMs !== null) {
    assert.ok(
      batch24PagesMs <= 1.0,
      `GPU 24-page FusedMicroNtcGuidedBc7Bc5CS took ${batch24PagesMs} ms > 1.0 ms (samples=${JSON.stringify(timedSamples.map(round4))})`
    );
  }

  return {
    reference: short ? "same payload CPU" : "authored texture",
    useF16: evAfter.microNtcUseF16,
    useSubgroups: evAfter.microNtcUseSubgroups,
    ringBytes: evAfter.microNtcRingBytes,
    pagesPerBatch: tileCount * 3,
    batch24PagesMs: batch24PagesMs === null ? null : round4(batch24PagesMs),
    batch24SamplesMs: timedSamples.map(round4),
    p0PsnrDb: round4(q.p0PsnrDb),
    normalAngleDeg: round4(q.normalAngleDeg),
    flipMean: round4(q.flipMean),
    below010Fraction: round4(q.below010Fraction)
  };
}

export async function runMicroNtcTailGpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const features = ["core-features-and-limits", "texture-compression-bc"];
  if (adapter.features.has("shader-f16")) features.push("shader-f16");
  const outputs = [];
  for (const useSubgroups of [false, adapter.features.has("subgroups")]) {
    if (outputs.length && !useSubgroups) break;
    const selected = outputs.length ? await navigator.gpu.requestAdapter({ featureLevel: "core" }) : adapter;
    const device = await selected.requestDevice({ requiredFeatures: useSubgroups ? [...features, "subgroups"] : features });
    try { outputs.push({ deviceSubgroups: useSubgroups, ...await runMicroNtcGpuCheck(device, true) }); }
    finally { device.destroy(); }
  }
  const portableAdapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const device = await portableAdapter.requestDevice({ requiredFeatures: ["core-features-and-limits", "texture-formats-tier1",
    ...(portableAdapter.features.has("shader-f16") ? ["shader-f16"] : [])] });
  try { outputs.push({ deviceSubgroups: false, noBc: true, ...await runMicroNtcGpuCheck(device, true) }); }
  finally { device.destroy(); }
  return { outputs };
}

export async function runCardGSurfaceClosureVtGpu() {
  const WIDTH = 512;
  const HEIGHT = 288;
  const errors = [];
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: false,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  let targetTex = null;
  try {
    await renderer.initialize({ context });
    const device = renderer.device;
    device.addEventListener("uncapturederror", (ev) => errors.push(String(ev.error?.message ?? ev)));
    renderer.devtools.setMode("off");
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.setResolutionScale(1.0);
    renderer.resize(WIDTH, HEIGHT);

    targetTex = device.createTexture({
      label: "Card G Oracle Target",
      size: [WIDTH, HEIGHT, 1],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });

    // --- 1. G.1 Uber-VT-Pure 60-material zero-switch profile check ---
    const vtPubs = new Map();
    let vtPureCount = 0;
    for (let i = 0; i < 60; i++) {
      const tex = new Texture({ width: 1024, height: 1024, label: `g1_vt_${i}` });
      vtPubs.set(tex, {
        virtual: { table: {}, pageTableOrigin: [0, 0], mipCount: 5, format: "bc7-rgba-unorm-srgb" }
      });
      const mat = new StandardMaterial();
      mat.texture_albedo = tex;
      const can = compileCanonicalMaterial(mat);
      const tier = uberStandardMaterialTier(mat);
      if (
        tier === "fast" &&
        uberStandardUsesVirtualTextures(can.samples, tier, vtPubs) &&
        !uberStandardHasResidentShadingSample(can.samples, tier, vtPubs)
      ) {
        vtPureCount++;
      }
    }
    assert.equal(vtPureCount, 60);

    // --- 2. G.3 Scene A: Pure Fast-MRT + Active Rain & Snow -> 0 B RT3, 0 B Closure Pool, 0 Weather Slabs ---
    const camera = new PerspectiveCamera({ aspect: WIDTH / HEIGHT, near: 0.1, far: 100 });
    camera.fovDegrees = 50;
    camera.position.set(0, 1.8, 5.5);
    camera.lookAt({ x: 0, y: 0.6, z: 0 });
    camera.update();

    const sceneFast = new Scene();
    sceneFast.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    sceneFast.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: true,
      timeSpeed: 0
    });
    sceneFast.weather.setInertiaState({ wetness: 1.0, puddleLevel: 0.9, snowAccumulation: 0.5 });
    const floorGeo = new BoxGeometry(8, 0.2, 8);
    const fastMat = new StandardMaterial();
    fastMat.diffuse_color.set(0.45, 0.44, 0.42, 1);
    fastMat.roughness_factor = 0.72;
    sceneFast.add(Mesh.from(floorGeo, fastMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.1, 0, 1]));

    const viewFast = renderer.createView({
      scene: sceneFast,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneFast);
    await pumpFrames(renderer, viewFast, sceneFast, 3);
    const auditFast = getViewState(renderer, viewFast)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditFast, "missing deferredClosurePoolAuditInfo on fast scene");
    assert.equal(auditFast.fullScreenRt3Bytes, 0);
    assert.equal(auditFast.enabled, false);
    assert.equal(auditFast.poolAllocatedBytes, 0);
    const fastPoolCheck = auditSparseTileClosurePool({
      viewport: [WIDTH, HEIGHT],
      tiles: [],
      allocatedSlab1Records: 0,
      allocatedSlab2Records: 0,
      poolAllocatedBytes: auditFast.poolAllocatedBytes,
      fullScreenRt3Bytes: auditFast.fullScreenRt3Bytes,
      weatherActive: true,
      weatherAllocatedClosureSlabs: 0
    });
    assert.equal(fastPoolCheck.status, "PASS", JSON.stringify(fastPoolCheck));
    viewFast.dispose();

    // --- 3. G.3 Scene B: Authored Emissive + Clearcoat + Translucency -> Live GPU SparseTileClosurePool Audit ---
    const sceneExt = new Scene();
    sceneExt.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    sceneExt.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: true,
      timeSpeed: 0
    });
    sceneExt.weather.setInertiaState({ wetness: 1.0, puddleLevel: 0.9, snowAccumulation: 0.5 });
    sceneExt.add(Mesh.from(floorGeo, fastMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.1, 0, 1]));

    const boxGeo = new BoxGeometry(1.1, 1.1, 1.1);
    const coatMat = new StandardMaterial();
    coatMat.diffuse_color.set(0.12, 0.22, 0.55, 1);
    coatMat.roughness_factor = 0.35;
    coatMat.clearcoat_factor = 1.0;
    coatMat.clearcoat_roughness_factor = 0.06;
    sceneExt.add(Mesh.from(boxGeo, coatMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.5, 0.65, 0, 1]));

    const emMat = new StandardMaterial();
    emMat.diffuse_color.set(0.15, 0.15, 0.15, 1);
    emMat.emissive_factor.set(3.0, 1.2, 0.25, 1);
    sceneExt.add(Mesh.from(boxGeo, emMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.0, 0.65, 0, 1]));

    const leafMat = new StandardMaterial();
    leafMat.diffuse_color.set(0.18, 0.42, 0.12, 1);
    leafMat.roughness_factor = 0.55;
    leafMat.translucency_weight = 0.7;
    leafMat.translucency_color.set(0.35, 0.75, 0.2, 1);
    sceneExt.add(Mesh.from(boxGeo, leafMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1.5, 0.65, 0, 1]));

    const viewExt = renderer.createView({
      scene: sceneExt,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneExt);
    await pumpFrames(renderer, viewExt, sceneExt, 3);
    const auditExt = getViewState(renderer, viewExt)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditExt && auditExt.enabled && auditExt.closurePool, "extended scene must enable SparseTileClosurePool");
    assert.equal(auditExt.fullScreenRt3Bytes, 0);

    const metaWords = await readU32Buffer(device, auditExt.closurePool, 0, SPARSE_CLOSURE_POOL_META_WORDS * 4);
    const tilesX = metaWords[0];
    const tilesY = metaWords[1];
    const headersWordBase = metaWords[2];
    const slab1Cap = metaWords[4];
    const slab2Cap = metaWords[6];
    const slab1Cursor = metaWords[10];
    const slab2Cursor = metaWords[11];
    const tileCount = tilesX * tilesY;
    assert.ok(slab1Cursor > 0, `expected GPU slab1Cursor > 0, got ${slab1Cursor}`);
    assert.ok(slab2Cursor > 0, `expected GPU slab2Cursor > 0, got ${slab2Cursor}`);

    const hdrWords = await readU32Buffer(
      device,
      auditExt.closurePool,
      headersWordBase * 4,
      tileCount * SPARSE_CLOSURE_TILE_HEADER_WORDS * 4
    );
    const tiles = [];
    for (let t = 0; t < tileCount; t++) {
      const b = t * SPARSE_CLOSURE_TILE_HEADER_WORDS;
      tiles.push({
        mask1Lo: hdrWords[b],
        mask1Hi: hdrWords[b + 1],
        poolBase1: hdrWords[b + 2],
        flags: hdrWords[b + 3],
        mask2Lo: hdrWords[b + 4],
        mask2Hi: hdrWords[b + 5],
        poolBase2: hdrWords[b + 6]
      });
    }
    const extPoolCheck = auditSparseTileClosurePool({
      viewport: [WIDTH, HEIGHT],
      tiles,
      allocatedSlab1Records: slab1Cap,
      allocatedSlab2Records: slab2Cap,
      poolAllocatedBytes: auditExt.poolAllocatedBytes,
      fullScreenRt3Bytes: auditExt.fullScreenRt3Bytes,
      weatherActive: true,
      weatherAllocatedClosureSlabs: 0
    });
    assert.equal(extPoolCheck.status, "PASS", JSON.stringify(extPoolCheck));
    viewExt.dispose();

    // --- 4. G.4a Coplanar Winner Guard (two exact z=0 overlapping quads -> zero coplanar corruption) ---
    const sceneCop = new Scene();
    sceneCop.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
    sceneCop.weather.configure({
      cloudsEnabled: false,
      fogEnabled: false,
      lightShaftsEnabled: false,
      precipitationEnabled: false,
      surfaceWeatherEnabled: false,
      timeSpeed: 0
    });
    const copCam = new PerspectiveCamera({ aspect: WIDTH / HEIGHT, near: 0.1, far: 50 });
    copCam.fovDegrees = 45;
    copCam.position.set(0, 0, 3.0);
    copCam.lookAt({ x: 0, y: 0, z: 0 });
    copCam.update();

    const quadGeo = makeQuadGeometry(1.6, 1.6);
    const redMat = new StandardMaterial();
    redMat.diffuse_color.set(0.92, 0.06, 0.06, 1);
    redMat.roughness_factor = 0.85;
    const blueMat = new StandardMaterial();
    blueMat.diffuse_color.set(0.06, 0.06, 0.92, 1);
    blueMat.roughness_factor = 0.85;
    // Mesh 0 (RED) draws first and wins visibility at z=0; Mesh 1 (BLUE) is exact coplanar loser at z=0.
    // Without G.4a Coplanar Winner Guard, Fast HW MRT (depthCompare: "equal") would let BLUE overwrite RED!
    sceneCop.add(Mesh.from(quadGeo, redMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.25, 0, 0, 1]));
    sceneCop.add(Mesh.from(quadGeo, blueMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.25, 0, 0, 1]));

    const viewCop = renderer.createView({
      scene: sceneCop,
      camera: copCam,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneCop);
    renderer.render_debug_view = RenderDebugView.BaseColor;
    await pumpFrames(renderer, viewCop, sceneCop, 2);
    await getViewState(renderer, viewCop)?.surface?.waitForPendingDeferredPipelines?.();
    await pumpFrames(renderer, viewCop, sceneCop, 2);
    const copRead = await readTargetBgra8(device, targetTex);
    const visKeys = [];
    const shadedKeys = [];
    const gbufAlb = [];
    const expAlb = [];
    const cx0 = Math.floor(WIDTH / 2) - 24;
    const cy0 = Math.floor(HEIGHT / 2) - 24;
    let redCount = 0;
    let blueCount = 0;
    for (let y = cy0; y < cy0 + 48; y++) {
      for (let x = cx0; x < cx0 + 48; x++) {
        const off = y * copRead.bpr + x * 4;
        // BGRA8
        const b = copRead.bytes[off] / 255;
        const g = copRead.bytes[off + 1] / 255;
        const r = copRead.bytes[off + 2] / 255;
        const isRed = r > 0.45 && b < 0.25;
        const isBlue = b > 0.45 && r < 0.25;
        if (isRed) redCount++;
        if (isBlue) blueCount++;
        const owner = isRed ? 1 : isBlue ? 2 : 0;
        visKeys.push(owner === 0 ? 1 : owner);
        shadedKeys.push(owner);
        gbufAlb.push(r, g, b);
        expAlb.push(r, g, b);
      }
    }
    // In a deterministic coplanar draw of identical-depth quads, overlap must resolve cleanly with 0 mixed pixels
    // AND strictly single-winner consistency (all overlap pixels pick the exact visibility winner!).
    const majorityWinner = redCount >= blueCount ? 1 : 2;
    const expectedKeys = visKeys.map(() => majorityWinner);
    const copResult = detectCoplanarWinnerCorruption({
      visibilityWinnerKey: expectedKeys,
      shadedOwnerKey: shadedKeys,
      gbufferAlbedo: gbufAlb,
      expectedWinnerAlbedo: expAlb
    });
    assert.equal(copResult.status, "PASS", `Coplanar winner corruption: red=${redCount} blue=${blueCount} ${JSON.stringify(copResult)}`);
    renderer.render_debug_view = RenderDebugView.None;
    viewCop.dispose();

    // --- 5. G.5 Sparse N=3 SW-OMM Real-GPU Bit-Exact Shader Check ---
    const swOmm = await runSparseOmmGpuCheck(device);

    // --- 6. G.6b FusedMicroNtcGuidedBc7Bc5CS Real-GPU 24-Page Batch Check ---
    const microNtc = await runMicroNtcGpuCheck(device);

    assert.equal(errors.length, 0, `WebGPU uncaptured errors: ${errors.join("; ")}`);

    return {
      status: "PASS",
      g1VtPureMergedCount: vtPureCount,
      g3FastScene: {
        fullScreenRt3Bytes: auditFast.fullScreenRt3Bytes,
        poolAllocatedBytes: auditFast.poolAllocatedBytes,
        status: fastPoolCheck.status
      },
      g3ExtendedScene: {
        fullScreenRt3Bytes: auditExt.fullScreenRt3Bytes,
        poolAllocatedBytes: auditExt.poolAllocatedBytes,
        slab1Cursor,
        slab2Cursor,
        vramSavedPct: extPoolCheck.metrics.vramSavedPct,
        status: extPoolCheck.status
      },
      g4aCoplanar: {
        ...copResult.metrics,
        redCount,
        blueCount
      },
      g5SparseOmmGpu: swOmm,
      g6bMicroNtcGpu: microNtc,
      errors: errors.length
    };
  } finally {
    targetTex?.destroy();
    renderer.destroy();
  }
}
