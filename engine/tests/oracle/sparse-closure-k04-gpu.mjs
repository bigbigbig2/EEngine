import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import {
  CLOSURE_PIXEL_FLAG_CANOPY,
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_PIXEL_FLAG_EMISSIVE,
  CLOSURE_PIXEL_FLAG_EON,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  CLOSURE_PIXEL_FLAG_TRANSLUCENCY,
  CLOSURE_TILE_FLAG_CANOPY,
  CLOSURE_TILE_FLAG_COAT,
  CLOSURE_TILE_FLAG_DIRECT_64,
  CLOSURE_TILE_FLAG_EMISSIVE,
  CLOSURE_TILE_FLAG_EON,
  CLOSURE_TILE_FLAG_SLAB2,
  CLOSURE_TILE_FLAG_TRANSLUCENCY,
  SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET,
  SPARSE_CLOSURE_CTRL_META_WORDS,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
  SPARSE_CLOSURE_POOL_CODEC_WGSL,
  SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL,
  SPARSE_CLOSURE_POOL_META_BYTES,
  SPARSE_CLOSURE_POOL_META_WORDS,
  SPARSE_CLOSURE_POOL_READ_WGSL,
  SPARSE_CLOSURE_POOL_WRITE_WGSL,
  SPARSE_CLOSURE_TILE_HEADER_WORDS,
  TILE_CLOSURE_COMPACT_MIXED_WGSL,
  planSparseTileClosurePool,
  sparseClosureCtrlInitWords,
  sparseClosurePoolMetaWords
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import { DEFERRED_CODEC_WGSL } from "../../.test-dist/shaders/deferred_surface_read.js";
import { auditSparseTileClosurePool } from "../../../tools/diagnostics/detectors/surface-closure-pso.mjs";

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

async function readU32Buffer(device, buffer, byteOffset, byteLength) {
  const aligned = Math.ceil(byteLength / 4) * 4;
  const readBuf = device.createBuffer({
    size: aligned,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder({ label: "k04-read-u32" });
  enc.copyBufferToBuffer(buffer, byteOffset, readBuf, 0, aligned);
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await readBuf.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  readBuf.destroy();
  return out;
}

async function readTargetRgba8(device, texture) {
  const w = texture.width;
  const h = texture.height;
  const bpr = Math.ceil((w * 4) / 256) * 256;
  const byteLen = bpr * h;
  const readBuf = device.createBuffer({
    size: byteLen,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder({ label: "k04-read-bgra" });
  enc.copyTextureToBuffer({ texture }, { buffer: readBuf, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await readBuf.mapAsync(GPUMapMode.READ, 0, byteLen);
  const raw = new Uint8Array(readBuf.getMappedRange(0, byteLen).slice(0));
  readBuf.unmap();
  readBuf.destroy();
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = y * bpr;
    const dstRow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      // bgra8unorm -> rgba8
      rgba[d] = raw[s + 2];
      rgba[d + 1] = raw[s + 1];
      rgba[d + 2] = raw[s];
      rgba[d + 3] = 255;
    }
  }
  return { width: w, height: h, rgba };
}

function rgbaToBase64(rgba) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < rgba.length; i += chunk) {
    bin += String.fromCharCode(...rgba.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function makeQuadGeometry(id, w, h) {
  const hw = w * 0.5;
  const hh = h * 0.5;
  return new Geometry({
    sourceId: id,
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
        semantic: "uv",
        componentCount: 2,
        data: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
      }
    ]
  });
}

function createPoolAndCtrl(device, plan, labelPrefix) {
  const pool = device.createBuffer({
    label: `${labelPrefix}/pool`,
    size: plan.totalBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true
  });
  new Uint32Array(pool.getMappedRange(0, SPARSE_CLOSURE_POOL_META_BYTES)).set(sparseClosurePoolMetaWords(plan));
  pool.unmap();

  const ctrl = device.createBuffer({
    label: `${labelPrefix}/ctrl`,
    size: plan.ctrlBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true
  });
  new Uint32Array(ctrl.getMappedRange(0, SPARSE_CLOSURE_CTRL_META_WORDS * 4)).set(sparseClosureCtrlInitWords(plan));
  ctrl.unmap();

  const indirect = device.createBuffer({
    label: `${labelPrefix}/indirect`,
    size: 16,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
  });

  return { pool, ctrl, indirect };
}

function encodeClearPool(encoder, pool, ctrl, plan) {
  encoder.clearBuffer(ctrl, 0, 16);
  encoder.clearBuffer(ctrl, SPARSE_CLOSURE_CTRL_META_WORDS * 4, plan.ctrlHeadClearBytes);
  encoder.clearBuffer(pool, SPARSE_CLOSURE_POOL_META_BYTES, plan.headerClearBytes);
}

/**
 * Shared WGSL generator for deterministic per-pixel identity Slab 1 + Slab 2 records across all 4 zones.
 * Every pixel `(x, y)` encodes its own exact identity hash across ALL Slab 1 & Slab 2 words/fields.
 */
const K04_SYNTHETIC_PIXELS_WGSL = /* wgsl */ `
struct K04PixelSpec {
  has_s1: bool,
  has_s2: bool,
  tflags: u32,
  s1: vec4u,
  s2: vec4u,
}

fn k04_pixel_spec(px: vec2u, width: u32, height: u32) -> K04PixelSpec {
  if (px.x >= width || px.y >= height) {
    return K04PixelSpec(false, false, 0u, vec4u(0u), vec4u(0u));
  }
  let tx = px.x >> 3u;
  let ty = px.y >> 3u;
  let zone = (tx & 1u) | ((ty & 1u) << 1u); // 0=uniform SW, 1=3-bin mixed SW, 2=prealloc+mixed+neutral, 3=fragment fast+fallback
  let bit = ((px.y & 7u) << 3u) | (px.x & 7u);
  // Zone 2 every 8th pixel is dynamically neutral (has_s1=false) even when pre-allocated!
  if (zone == 2u && (bit & 7u) == 7u) {
    return K04PixelSpec(false, false, 0u, vec4u(0u), vec4u(0u));
  }
  let pid = px.y * width + px.x + 1u;
  let h1 = pid * 1664525u + 1013904223u;
  let h2 = (pid ^ 0x5bd1e995u) * 2246822519u;
  // Every active pixel exercises Slab 1; 75% also exercise Slab 2 (far above old 37.5% cap!).
  let has_s2 = ((px.x + px.y * 3u) & 3u) != 0u;
  let pflags =
    ${CLOSURE_PIXEL_FLAG_EMISSIVE}u |
    ${CLOSURE_PIXEL_FLAG_COAT}u |
    ${CLOSURE_PIXEL_FLAG_CANOPY}u |
    ${CLOSURE_PIXEL_FLAG_EON}u |
    ${CLOSURE_PIXEL_FLAG_THIN_FILM}u |
    select(0u, ${CLOSURE_PIXEL_FLAG_SLAB2}u | ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u, has_s2);
  let tflags =
    ${CLOSURE_TILE_FLAG_EMISSIVE}u |
    ${CLOSURE_TILE_FLAG_COAT}u |
    ${CLOSURE_TILE_FLAG_CANOPY}u |
    ${CLOSURE_TILE_FLAG_EON}u |
    select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u | ${CLOSURE_TILE_FLAG_TRANSLUCENCY}u, has_s2);
  // Construct exact Slab 1 vec4u with unique per-pixel identity in all 4 words + non-zero pflags in w2[31:24].
  let coat_r_u8 = 16u + (h1 & 239u);
  let s1 = vec4u(
    (h1 & 0x07ffffffu) | 0x08000000u,
    (h1 & 0xffff00ffu) | (coat_r_u8 << 8u),
    (h2 & 0x00ffffffu) | (pflags << 24u),
    (h1 ^ h2) | 1u
  );
  let s2 = select(
    vec4u(0u),
    vec4u(
      (h2 ^ 0xa5a5a5a5u) | 1u,
      ((h1 * 3u) ^ 0x3c3c3c3cu) | 1u,
      ((h2 * 5u) ^ 0x0f0f0f0fu) | 1u,
      ((h1 + h2) ^ 0x99999999u) | 1u
    ),
    has_s2
  );
  return K04PixelSpec(true, has_s2, tflags, s1, s2);
}
`;

async function runLabDenseParity(device) {
  // 768 x 512 = 393,216 pixels (> 300k old threshold!), 96 x 64 = 6,144 tiles.
  const width = 768;
  const height = 512;
  const pixels = width * height;
  const plan = planSparseTileClosurePool(width, height, true, true);
  assert.equal(plan.slab1Cap, plan.tileCount * 64);
  assert.equal(plan.slab2Cap, plan.tileCount * 64);
  assert.equal(plan.mixedNodesCap, 0);
  assert.equal(plan.mixedTilesCap, plan.tileCount);

  const { pool, ctrl, indirect } = createPoolAndCtrl(device, plan, "k04-dense");
  const denseS1 = device.createBuffer({
    label: "k04-dense/s1",
    size: pixels * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const denseS2 = device.createBuffer({
    label: "k04-dense/s2",
    size: pixels * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const stats = device.createBuffer({
    label: "k04-dense/stats",
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });
  const paramsBuf = device.createBuffer({
    label: "k04-dense/params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  const fragTarget = device.createTexture({
    label: "k04-dense/frag-dummy",
    size: [width, height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT
  });

  // 1) Dense reference + Zone 0 (Uniform SW) + Zone 1 (3-bin Mixed SW) + Zone 2 (Pre-alloc + Mixed merge + Neutral)
  const swWriteWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_WRITE_WGSL}
${K04_SYNTHETIC_PIXELS_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u; // (width, height, pass_mode, bin_id)
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> dense_s1: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> dense_s2: array<vec4u>;

@compute @workgroup_size(64)
fn write_sw(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let width = params.x;
  let height = params.y;
  let pass_mode = params.z;
  let bin_id = params.w;
  let px = vec2u(group.x * 8u + (lane & 7u), group.y * 8u + (lane >> 3u));
  let tx = group.x;
  let ty = group.y;
  let zone = (tx & 1u) | ((ty & 1u) << 1u);
  let spec = k04_pixel_spec(px, width, height);

  if (pass_mode == 0u) {
    // Write exact dense reference for ALL zones + Zone 0 uniform SW tiles + Zone 2 first half (uniform pre-populate).
    if (px.x < width && px.y < height) {
      let idx = px.y * width + px.x;
      dense_s1[idx] = select(vec4u(0u), spec.s1, spec.has_s1);
      dense_s2[idx] = select(vec4u(0u), spec.s2, spec.has_s1 && spec.has_s2);
    }
    let write_z0 = zone == 0u;
    let write_z2_first = zone == 2u && lane < 32u;
    // Zone 2 also pre-allocates the neutral pixel (bit 7, 15, 23, 31) with zero slab1 via direct header?
    // Even stronger: Zone 2 uniform writes lanes < 32 (including real extended pixels), and pass_mode 2 merges lanes >= 32!
    let emit_here = (write_z0 || write_z2_first) && spec.has_s1;
    let is_uniform = write_z0 || write_z2_first;
    // Note: for Zone 3 (fragment test), also pre-allocate EVEN rows of Zone 3 tiles with Direct-64 header (minus Slab 2 on lane 0 to test s2_prealloc fallback!).
    if (zone == 3u) {
      if (lane == 0u) {
        let tile_idx = ty * (width >> 3u) + tx;
        let base_slot = tile_idx * 64u;
        // Pre-allocate bits 0..31 in Slab 1, bits 1..31 in Slab 2 (deliberately omit bit 0 from Slab 2 to test fragment s2_prealloc fallback!)
        // Also pre-allocate bit 32 as a dynamically-neutral slot that fragment will zero!
        let m1_lo = 0xffffffffu;
        let m1_hi = 0u;
        let m2_lo = 0xfffffffeu;
        let m2_hi = 0u;
        let h_v4 = 4u + tile_idx * 2u;
        let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${CLOSURE_TILE_FLAG_SLAB2}u | ${CLOSURE_TILE_FLAG_DIRECT_64}u;
        deferred_closure_pool[h_v4] = vec4u(m1_lo, m1_hi, base_slot, tf);
        deferred_closure_pool[h_v4 + 1u] = vec4u(m2_lo, m2_hi, base_slot, ${CLOSURE_TILE_FLAG_DIRECT_64}u);
        atomicAdd(&deferred_closure_ctrl[0u], 32u);
        atomicAdd(&deferred_closure_ctrl[1u], 31u);
      }
      return;
    }
    closure_pool_emit_workgroup(lane, is_uniform, px, emit_here, spec.has_s2, spec.tflags, spec.s1, spec.s2);
    return;
  }

  if (pass_mode == 1u) {
    // Zone 1: 3-bin mixed SW tiles (bin_id in 0..2), 100% of Zone 1 tiles are mixed (~98,304 pixels > 25x old 1% cap!)
    let emit_here = zone == 1u && ((px.x + px.y) % 3u) == bin_id && spec.has_s1;
    closure_pool_emit_workgroup(lane, false, px, emit_here, spec.has_s2, spec.tflags, spec.s1, spec.s2);
    return;
  }

  if (pass_mode == 2u) {
    // Zone 2 second half (lanes >= 32): merges wait-free mixed pixels onto existing Direct-64 uniform header!
    let emit_here = zone == 2u && lane >= 32u && spec.has_s1;
    closure_pool_emit_workgroup(lane, false, px, emit_here, spec.has_s2, spec.tflags, spec.s1, spec.s2);
  }
}
`;

  // 2) Fragment writer pass for Zone 3 (exercises BOTH pre-allocated Direct-64 fast path AND wait-free mixed fallback + s2_prealloc fallback!)
  const fragWriteWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL}
${K04_SYNTHETIC_PIXELS_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u;
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  let pos = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(pos[vid], 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) frag_pos: vec4f) -> @location(0) vec4f {
  let px = vec2u(frag_pos.xy);
  let tx = px.x >> 3u;
  let ty = px.y >> 3u;
  let zone = (tx & 1u) | ((ty & 1u) << 1u);
  if (zone == 3u) {
    let spec = k04_pixel_spec(px, params.x, params.y);
    closure_pool_write_fragment(px, spec.has_s1, spec.has_s2, spec.tflags, spec.s1, spec.s2);
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}
`;

  // 3) Reader parity verifier using PRODUCTION SPARSE_CLOSURE_POOL_READ_WGSL + direct coat roughness consumer check!
  const verifyWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u;
@group(0) @binding(1) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read> dense_s1: array<vec4u>;
@group(0) @binding(3) var<storage, read> dense_s2: array<vec4u>;
@group(0) @binding(4) var<storage, read_write> stats: array<atomic<u32>>;

fn direct_or_popc_coat_r_check(pixel: vec2u) -> f32 {
  let meta0 = deferred_closure_pool[0u];
  let tiles_x = meta0.x;
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let h_v4 = 4u + tile_idx * 2u;
  let h0 = deferred_closure_pool[h_v4];
  if ((h0.w & 0x7fffffffu) == 0u) { return 0.36; }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  if (!closure_mask_has_bit(h0.x, h0.y, bit)) { return 0.36; }
  let is_direct = (h0.w & ${CLOSURE_TILE_FLAG_DIRECT_64}u) != 0u;
  let idx1 = h0.z + select(closure_popc_before(h0.x, h0.y, bit), bit, is_direct);
  let s1 = deferred_closure_pool[(meta0.w >> 2u) + idx1];
  if (((s1.z >> 24u) & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) { return 0.36; }
  let enc = unpack4x8unorm(s1.y).y;
  return max(0.002, enc * enc);
}

@compute @workgroup_size(8, 8)
fn verify_dense(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.x || gid.y >= params.y) { return; }
  let idx = gid.y * params.x + gid.x;
  let ref_s1 = dense_s1[idx];
  let ref_s2 = dense_s2[idx];
  let exp_valid1 = ((ref_s1.z >> 24u) & 255u) != 0u;
  let exp_valid2 = exp_valid1 && (((ref_s1.z >> 24u) & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u);

  let got1 = closure_pool_load_slab1(gid.xy);
  let got2 = closure_pool_load_slab2(got1);

  if (exp_valid1) {
    atomicAdd(&stats[0u], 1u);
    if (!got1.valid || any(got1.slab1 != ref_s1)) {
      atomicAdd(&stats[2u], 1u); // s1 mismatch
    } else {
      let coat_r_direct = direct_or_popc_coat_r_check(gid.xy);
      let ref_enc = unpack4x8unorm(ref_s1.y).y;
      let ref_r = max(0.002, ref_enc * ref_enc);
      if (abs(coat_r_direct - ref_r) > 1.0e-5) {
        atomicAdd(&stats[5u], 1u); // half_gi/vbao direct coat_r mismatch
      }
    }
  } else {
    atomicAdd(&stats[4u], 1u); // expected neutral count
    if (got1.valid) {
      atomicAdd(&stats[2u], 1u); // false positive on neutral pixel
    }
  }

  if (exp_valid2) {
    atomicAdd(&stats[1u], 1u);
    if (!got2.valid || any(got2.slab2 != ref_s2)) {
      atomicAdd(&stats[3u], 1u); // s2 mismatch
    }
  } else if (got2.valid) {
    atomicAdd(&stats[3u], 1u);
  }
}
`;

  const swLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const swPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [swLayout] }),
    compute: { module: device.createShaderModule({ code: swWriteWgsl }), entryPoint: "write_sw" }
  });

  const fragLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "storage" } }
    ]
  });
  const fragMod = device.createShaderModule({ code: fragWriteWgsl });
  const fragPipe = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [fragLayout] }),
    vertex: { module: fragMod, entryPoint: "vs_main" },
    fragment: { module: fragMod, entryPoint: "fs_main", targets: [{ format: "rgba8unorm" }] }
  });

  const compactLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const compactPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [compactLayout] }),
    compute: { module: device.createShaderModule({ code: TILE_CLOSURE_COMPACT_MIXED_WGSL }), entryPoint: "compact_mixed_tiles" }
  });

  const verifyLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const verifyPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [verifyLayout] }),
    compute: { module: device.createShaderModule({ code: verifyWgsl }), entryPoint: "verify_dense" }
  });

  const swBg = device.createBindGroup({
    layout: swLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: ctrl } },
      { binding: 3, resource: { buffer: denseS1 } },
      { binding: 4, resource: { buffer: denseS2 } }
    ]
  });
  const fragBg = device.createBindGroup({
    layout: fragLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: ctrl } }
    ]
  });
  const compactBg = device.createBindGroup({
    layout: compactLayout,
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });
  const verifyBg = device.createBindGroup({
    layout: verifyLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: denseS1 } },
      { binding: 3, resource: { buffer: denseS2 } },
      { binding: 4, resource: { buffer: stats } }
    ]
  });

  const submitPass = (mode, binId) => {
    device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([width, height, mode, binId]));
    const enc = device.createCommandEncoder({ label: `k04-sw-${mode}-${binId}` });
    if (mode === 0) {
      encodeClearPool(enc, pool, ctrl, plan);
      enc.clearBuffer(stats, 0, 32);
    }
    const p = enc.beginComputePass();
    p.setPipeline(swPipe);
    p.setBindGroup(0, swBg);
    p.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
    p.end();
    device.queue.submit([enc.finish()]);
  };

  // Frame 1 execution (single shot, ZERO warm-up!)
  submitPass(0, 0); // dense ref + Zone 0 uniform + Zone 2 first half + Zone 3 pre-alloc
  submitPass(1, 0); // Zone 1 mixed bin 0
  submitPass(1, 1); // Zone 1 mixed bin 1
  submitPass(1, 2); // Zone 1 mixed bin 2
  submitPass(2, 0); // Zone 2 second half mixed merge

  // Zone 3 fragment pass (fast path + mixed fallback + s2_prealloc fallback)
  device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([width, height, 3, 0]));
  {
    const enc = device.createCommandEncoder({ label: "k04-frag-compact-verify" });
    const rp = enc.beginRenderPass({
      colorAttachments: [
        { view: fragTarget.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }
      ]
    });
    rp.setPipeline(fragPipe);
    rp.setBindGroup(0, fragBg);
    rp.draw(3, 1, 0, 0);
    rp.end();

    // Production indirect compaction from ctrl[8..10]
    enc.copyBufferToBuffer(ctrl, SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET, indirect, 0, 12);
    const cp = enc.beginComputePass();
    cp.setPipeline(compactPipe);
    cp.setBindGroup(0, compactBg);
    cp.dispatchWorkgroupsIndirect(indirect, 0);
    cp.end();

    // Mirror counters into pool[10..13] just like NativeSurface.ts
    enc.copyBufferToBuffer(ctrl, 0, pool, 40, 16);

    // Verify all 393,216 pixels against dense reference
    const vp = enc.beginComputePass();
    vp.setPipeline(verifyPipe);
    vp.setBindGroup(0, verifyBg);
    vp.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
    vp.end();
    device.queue.submit([enc.finish()]);
  }
  await device.queue.onSubmittedWorkDone();

  const statWords = await readU32Buffer(device, stats, 0, 32);
  const ctrlHead = await readU32Buffer(device, ctrl, 0, 48);
  const hdrWords = await readU32Buffer(
    device,
    pool,
    plan.headersWordBase * 4,
    plan.tileCount * SPARSE_CLOSURE_TILE_HEADER_WORDS * 4
  );

  const tiles = [];
  for (let t = 0; t < plan.tileCount; t++) {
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
  const audit = auditSparseTileClosurePool({
    viewport: [width, height],
    tiles,
    allocatedSlab1Records: plan.slab1Cap,
    allocatedSlab2Records: plan.slab2Cap,
    poolAllocatedBytes: plan.totalBytes,
    fullScreenRt3Bytes: 0,
    weatherActive: false,
    weatherAllocatedClosureSlabs: 0
  });

  const expectedActiveS1 = statWords[0];
  const expectedActiveS2 = statWords[1];
  const s1Mismatches = statWords[2];
  const s2Mismatches = statWords[3];
  const neutralCount = statWords[4];
  const coatDirectMismatches = statWords[5];

  const slab1Cursor = ctrlHead[0];
  const slab2Cursor = ctrlHead[1];
  const mixedTileCount = ctrlHead[3];
  const indirectX = ctrlHead[8];
  const indirectY = ctrlHead[9];
  const indirectZ = ctrlHead[10];

  assert.equal(s1Mismatches, 0, `Slab 1 dense mismatch count=${s1Mismatches}`);
  assert.equal(s2Mismatches, 0, `Slab 2 dense mismatch count=${s2Mismatches}`);
  assert.equal(coatDirectMismatches, 0, `Direct coat roughness consumer mismatch count=${coatDirectMismatches}`);
  assert.equal(audit.status, "PASS", `auditSparseTileClosurePool failed: ${JSON.stringify(audit)}`);
  assert.ok(expectedActiveS1 > 380_000, `expected >380k active Slab 1 pixels (>96% screen), got ${expectedActiveS1}`);
  assert.ok(expectedActiveS2 > 280_000, `expected >280k active Slab 2 pixels (>71% screen), got ${expectedActiveS2}`);
  assert.ok(neutralCount > 10_000, `expected >10k neutral pixels tested, got ${neutralCount}`);
  // Mixed tiles: Zone 1 (1536) + Zone 2 (1536) + Zone 3 (1536) = 4,608 tiles (75% of viewport!)
  assert.equal(mixedTileCount, 4608, `expected 4608 mixed tiles across Zones 1-3, got ${mixedTileCount}`);
  assert.equal(indirectX, Math.min(Math.ceil(4608 / 64), SPARSE_CLOSURE_DISPATCH_X_STRIDE));
  assert.equal(indirectY, 1);
  assert.equal(indirectZ, 1);
  // Note: Zone 3 pre-alloc counted 32 pixels including dynamically-neutral/non-s2 pixels; Slab 1 active cursor >= expectedActiveS1.
  assert.ok(slab1Cursor >= expectedActiveS1, `slab1Cursor=${slab1Cursor} < expectedActiveS1=${expectedActiveS1}`);
  assert.ok(slab2Cursor >= expectedActiveS2, `slab2Cursor=${slab2Cursor} < expectedActiveS2=${expectedActiveS2}`);

  pool.destroy();
  ctrl.destroy();
  indirect.destroy();
  denseS1.destroy();
  denseS2.destroy();
  stats.destroy();
  paramsBuf.destroy();
  fragTarget.destroy();

  return {
    viewport: [width, height],
    tileCount: plan.tileCount,
    expectedActiveS1,
    expectedActiveS2,
    neutralCount,
    slab1Cursor,
    slab2Cursor,
    mixedTileCount,
    indirectArgs: [indirectX, indirectY, indirectZ],
    s1Mismatches,
    s2Mismatches,
    coatDirectMismatches,
    auditStatus: audit.status
  };
}

async function runLargeTileList2DStress(device) {
  // 2560 x 1664 = 320 x 208 = 66,560 tiles (> 65,535 WebGPU 1D workgroup dimension limit!).
  // Slab 1 only = 70.29 MiB (< 128 MiB core maxStorageBufferBindingSize!).
  const width = 2560;
  const height = 1664;
  const plan = planSparseTileClosurePool(width, height, true, false);
  assert.equal(plan.tileCount, 66560);
  assert.ok(plan.tileCount > 65535);
  assert.equal(plan.mixedTilesCap, 66560);
  assert.equal(plan.slab2Cap, 0);

  const { pool, ctrl, indirect } = createPoolAndCtrl(device, plan, "k04-66k");
  const stats = device.createBuffer({
    label: "k04-66k/stats",
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });
  const paramsBuf = device.createBuffer({
    label: "k04-66k/params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });

  // Stage 2 mixed pixels (bit 0 and bit 63) into EVERY ONE of the 66,560 tiles via wait-free mixed path!
  const write66kWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_WRITE_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u; // (tiles_x, tiles_y, 0, 0)
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;

@compute @workgroup_size(64)
fn stage_all_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tiles_x = params.x;
  let tiles_y = params.y;
  let tile_count = tiles_x * tiles_y;
  let tile_idx = (group.y * 256u + group.x) * 64u + lane;
  let in_bounds = tile_idx < tile_count;
  let tx = select(0u, tile_idx % tiles_x, in_bounds);
  let ty = select(0u, tile_idx / tiles_x, in_bounds);
  let px0 = vec2u(tx * 8u, ty * 8u);
  let px63 = vec2u(tx * 8u + 7u, ty * 8u + 7u);
  let pflags = ${CLOSURE_PIXEL_FLAG_EMISSIVE}u | ${CLOSURE_PIXEL_FLAG_COAT}u;
  let tflags = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u;
  let s1_a = vec4u(tile_idx + 1u, (tile_idx ^ 0x13579bdfu) | 1u, (tile_idx & 0x00ffffffu) | (pflags << 24u), 0xaaaa0001u);
  let s1_b = vec4u(tile_idx + 100001u, (tile_idx ^ 0x2468ace0u) | 1u, ((tile_idx ^ 0x555555u) & 0x00ffffffu) | (pflags << 24u), 0x55550002u);

  closure_pool_emit_workgroup(lane, false, px0, in_bounds, false, tflags, s1_a, vec4u(0u));
  closure_pool_emit_workgroup(lane, false, px63, in_bounds, false, tflags, s1_b, vec4u(0u));
}
`;

  const verify66kWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u;
@group(0) @binding(1) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> stats: array<atomic<u32>>;

@compute @workgroup_size(64)
fn verify_all_tiles(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tiles_x = params.x;
  let tiles_y = params.y;
  let tile_count = tiles_x * tiles_y;
  let tile_idx = (group.y * 256u + group.x) * 64u + lane;
  if (tile_idx >= tile_count) { return; }
  let tx = tile_idx % tiles_x;
  let ty = tile_idx / tiles_x;
  let pflags = ${CLOSURE_PIXEL_FLAG_EMISSIVE}u | ${CLOSURE_PIXEL_FLAG_COAT}u;
  let exp_a = vec4u(tile_idx + 1u, (tile_idx ^ 0x13579bdfu) | 1u, (tile_idx & 0x00ffffffu) | (pflags << 24u), 0xaaaa0001u);
  let exp_b = vec4u(tile_idx + 100001u, (tile_idx ^ 0x2468ace0u) | 1u, ((tile_idx ^ 0x555555u) & 0x00ffffffu) | (pflags << 24u), 0x55550002u);

  let got_a = closure_pool_load_slab1(vec2u(tx * 8u, ty * 8u));
  let got_b = closure_pool_load_slab1(vec2u(tx * 8u + 7u, ty * 8u + 7u));
  let got_empty = closure_pool_load_slab1(vec2u(tx * 8u + 3u, ty * 8u + 4u));

  if (!got_a.valid || any(got_a.slab1 != exp_a)) {
    atomicAdd(&stats[0u], 1u);
  } else {
    atomicAdd(&stats[3u], 1u);
  }
  if (!got_b.valid || any(got_b.slab1 != exp_b)) {
    atomicAdd(&stats[1u], 1u);
  } else {
    atomicAdd(&stats[4u], 1u);
  }
  if (got_empty.valid) {
    atomicAdd(&stats[2u], 1u);
  }
}
`;

  const wLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const wPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [wLayout] }),
    compute: { module: device.createShaderModule({ code: write66kWgsl }), entryPoint: "stage_all_tiles" }
  });
  const cLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const cPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [cLayout] }),
    compute: { module: device.createShaderModule({ code: TILE_CLOSURE_COMPACT_MIXED_WGSL }), entryPoint: "compact_mixed_tiles" }
  });
  const vLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const vPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [vLayout] }),
    compute: { module: device.createShaderModule({ code: verify66kWgsl }), entryPoint: "verify_all_tiles" }
  });

  device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([plan.tilesX, plan.tilesY, 0, 0]));
  const totalWg = Math.ceil(plan.tileCount / 64);
  const wgY = Math.ceil(totalWg / 256);

  const enc = device.createCommandEncoder({ label: "k04-66k-run" });
  encodeClearPool(enc, pool, ctrl, plan);
  enc.clearBuffer(stats, 0, 32);

  const wp = enc.beginComputePass();
  wp.setPipeline(wPipe);
  wp.setBindGroup(
    0,
    device.createBindGroup({
      layout: wLayout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: pool } },
        { binding: 2, resource: { buffer: ctrl } }
      ]
    })
  );
  wp.dispatchWorkgroups(256, wgY, 1);
  wp.end();

  enc.copyBufferToBuffer(ctrl, SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET, indirect, 0, 12);
  const cp = enc.beginComputePass();
  cp.setPipeline(cPipe);
  cp.setBindGroup(
    0,
    device.createBindGroup({
      layout: cLayout,
      entries: [
        { binding: 0, resource: { buffer: pool } },
        { binding: 1, resource: { buffer: ctrl } }
      ]
    })
  );
  cp.dispatchWorkgroupsIndirect(indirect, 0);
  cp.end();

  const vp = enc.beginComputePass();
  vp.setPipeline(vPipe);
  vp.setBindGroup(
    0,
    device.createBindGroup({
      layout: vLayout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: pool } },
        { binding: 2, resource: { buffer: stats } }
      ]
    })
  );
  vp.dispatchWorkgroups(256, wgY, 1);
  vp.end();

  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();

  const ctrlHead = await readU32Buffer(device, ctrl, 0, 48);
  const statWords = await readU32Buffer(device, stats, 0, 32);

  const slab1Cursor = ctrlHead[0];
  const mixedTileCount = ctrlHead[3];
  const indirectX = ctrlHead[8];
  const indirectY = ctrlHead[9];
  const indirectZ = ctrlHead[10];

  assert.equal(mixedTileCount, 66560, `expected 66560 mixed tiles, got ${mixedTileCount}`);
  assert.equal(slab1Cursor, 66560 * 2, `expected exact 133120 Slab 1 pixels, got ${slab1Cursor}`);
  assert.equal(indirectX, SPARSE_CLOSURE_DISPATCH_X_STRIDE);
  assert.equal(indirectY, Math.ceil(Math.ceil(66560 / 64) / SPARSE_CLOSURE_DISPATCH_X_STRIDE));
  assert.equal(indirectZ, 1);
  assert.ok(indirectX <= 65535 && indirectY <= 65535 && indirectZ <= 65535, "2D indirect args must stay <= 65535");
  assert.equal(statWords[0], 0, `bit-0 mismatches=${statWords[0]}`);
  assert.equal(statWords[1], 0, `bit-63 mismatches=${statWords[1]}`);
  assert.equal(statWords[2], 0, `false positives on empty pixel=${statWords[2]}`);
  assert.equal(statWords[3], 66560);
  assert.equal(statWords[4], 66560);

  pool.destroy();
  ctrl.destroy();
  indirect.destroy();
  stats.destroy();
  paramsBuf.destroy();

  return {
    viewport: [width, height],
    tileCount: plan.tileCount,
    poolBytes: plan.totalBytes,
    ctrlBytes: plan.ctrlBytes,
    slab1Cursor,
    mixedTileCount,
    indirectArgs: [indirectX, indirectY, indirectZ],
    verifiedBit0Tiles: statWords[3],
    verifiedBit63Tiles: statWords[4],
    mismatches: statWords[0] + statWords[1] + statWords[2]
  };
}

async function runProductionFirstFrameTest() {
  // 1024 x 512 = 524,288 pixels (> 300k old 37.5% drop threshold!).
  const WIDTH = 1024;
  const HEIGHT = 512;
  const errors = [];
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: false,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: true },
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
      label: "k04-prod/target",
      size: [WIDTH, HEIGHT, 1],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
    });
    const camera = new PerspectiveCamera({ aspect: WIDTH / HEIGHT, near: 0.1, far: 50 });
    camera.fovDegrees = 50;
    camera.position.set(0, 0, 2.2);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();

    const makeBaseScene = () => {
      const scene = new Scene();
      scene.weather.setPreset("clear", { syncTimeOfDay: false, syncSurface: true });
      scene.weather.configure({
        cloudsEnabled: false,
        fogEnabled: false,
        lightShaftsEnabled: false,
        precipitationEnabled: false,
        surfaceWeatherEnabled: true,
        timeSpeed: 0
      });
      scene.weather.setInertiaState({ wetness: 0.0, puddleLevel: 0.0, snowAccumulation: 0.0 });
      return scene;
    };

    // 1) Closed state: 0 B closure pool, 0 B RT3 even with surfaceWeatherEnabled=true
    const sceneClosed = makeBaseScene();
    sceneClosed.weather.setInertiaState({ wetness: 1.0, puddleLevel: 0.85, snowAccumulation: 0.3 });
    const wallGeo = makeQuadGeometry("k04-wall", 8, 5);
    const fastMat = new StandardMaterial();
    fastMat.diffuse_color.set(0.35, 0.36, 0.38, 1);
    fastMat.roughness_factor = 0.65;
    sceneClosed.add(Mesh.from(wallGeo, fastMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));

    const viewClosed = renderer.createView({
      scene: sceneClosed,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneClosed);
    await pumpFrames(renderer, viewClosed, sceneClosed, 1);
    const auditClosed = getViewState(renderer, viewClosed)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditClosed, "missing deferredClosurePoolAuditInfo on closed scene");
    assert.equal(auditClosed.enabled, false);
    assert.equal(auditClosed.poolAllocatedBytes, 0);
    assert.equal(auditClosed.slab1Cap, 0);
    assert.equal(auditClosed.slab2Cap, 0);
    assert.equal(auditClosed.fullScreenRt3Bytes, 0);
    viewClosed.dispose();

    // 2) Slab-1-only full-screen extended scene on Frame 1 (0 B Slab 2!)
    const sceneS1 = makeBaseScene();
    const s1Mat = new StandardMaterial();
    s1Mat.diffuse_color.set(0.1, 0.2, 0.45, 1);
    s1Mat.roughness_factor = 0.45;
    s1Mat.clearcoat_factor = 1.0;
    s1Mat.clearcoat_roughness_factor = 0.05;
    s1Mat.emissive_factor.set(0.35, 0.15, 0.05, 1);
    sceneS1.add(Mesh.from(wallGeo, s1Mat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));

    const viewS1 = renderer.createView({
      scene: sceneS1,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneS1);
    await pumpFrames(renderer, viewS1, sceneS1, 1);
    const auditS1 = getViewState(renderer, viewS1)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditS1 && auditS1.enabled && auditS1.closurePool);
    assert.equal(auditS1.slab1Cap, WIDTH * HEIGHT);
    assert.equal(auditS1.slab2Cap, 0, "Slab 2 must be 0 B when no Slab 2 material exists");
    const s1Meta = await readU32Buffer(device, auditS1.closurePool, 0, SPARSE_CLOSURE_POOL_META_WORDS * 4);
    assert.equal(s1Meta[10], WIDTH * HEIGHT, `Frame 1 full-screen Slab 1 must cover all ${WIDTH * HEIGHT} px, got ${s1Meta[10]}`);
    viewS1.dispose();

    // 3) Full-screen Slab 1 + Slab 2 + Multi-Material Mixed-Tile Grid on Frame 1 vs Frame 2 (ZERO Frame-2 growth!)
    const buildGridScene = (extended) => {
      const scene = makeBaseScene();
      const cols = 16;
      const rows = 8;
      const tileW = 4.6 / cols;
      const tileH = 2.4 / rows;
      const tileGeo = new BoxGeometry(tileW * 0.99, tileH * 0.99, 0.12);

      const mCoat = new StandardMaterial();
      mCoat.diffuse_color.set(0.12, 0.24, 0.55, 1);
      mCoat.roughness_factor = 0.5;
      if (extended) {
        mCoat.clearcoat_factor = 1.0;
        mCoat.clearcoat_roughness_factor = 0.04;
      }

      const mEmissive = new StandardMaterial();
      mEmissive.diffuse_color.set(0.12, 0.12, 0.12, 1);
      mEmissive.roughness_factor = 0.6;
      if (extended) {
        mEmissive.emissive_factor.set(2.4, 1.0, 0.2, 1);
      }

      const mSlab2Leaf = new StandardMaterial();
      mSlab2Leaf.diffuse_color.set(0.16, 0.42, 0.14, 1);
      mSlab2Leaf.roughness_factor = 0.48;
      if (extended) {
        mSlab2Leaf.translucency_weight = 0.85;
        mSlab2Leaf.translucency_color.set(0.45, 0.85, 0.22, 1);
        mSlab2Leaf.clearcoat_factor = 0.5;
        mSlab2Leaf.clearcoat_roughness_factor = 0.12;
      }

      const mSlab2Fuzz = new StandardMaterial();
      mSlab2Fuzz.diffuse_color.set(0.45, 0.14, 0.36, 1);
      mSlab2Fuzz.roughness_factor = 0.7;
      if (extended) {
        mSlab2Fuzz.fuzz_weight = 0.9;
        mSlab2Fuzz.fuzz_roughness = 0.4;
        mSlab2Fuzz.fuzz_color.set(0.95, 0.55, 0.85, 1);
        mSlab2Fuzz.emissive_factor.set(0.15, 0.05, 0.35, 1);
      }

      const mats = [mCoat, mEmissive, mSlab2Leaf, mSlab2Fuzz];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = -2.3 + (c + 0.5) * tileW;
          const y = -1.2 + (r + 0.5) * tileH;
          const mat = mats[(c + r) & 3];
          scene.add(Mesh.from(tileGeo, mat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1]));
        }
      }
      return scene;
    };

    const sceneFastCtrl = buildGridScene(false);
    const viewFastCtrl = renderer.createView({
      scene: sceneFastCtrl,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneFastCtrl);
    await pumpFrames(renderer, viewFastCtrl, sceneFastCtrl, 1);
    const fastImg = await readTargetRgba8(device, targetTex);
    viewFastCtrl.dispose();

    const sceneGridExt = buildGridScene(true);
    const viewGridExt = renderer.createView({
      scene: sceneGridExt,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    await renderer.prepare(sceneGridExt);
    await pumpFrames(renderer, viewGridExt, sceneGridExt, 1);
    const auditF1 = getViewState(renderer, viewGridExt)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditF1 && auditF1.enabled && auditF1.closurePool);
    const f1Meta = await readU32Buffer(device, auditF1.closurePool, 0, SPARSE_CLOSURE_POOL_META_WORDS * 4);
    const f1Img = await readTargetRgba8(device, targetTex);

    const tileCount = f1Meta[0] * f1Meta[1];
    const hdrWords = await readU32Buffer(
      device,
      auditF1.closurePool,
      f1Meta[2] * 4,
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
    const f1PoolAudit = auditSparseTileClosurePool({
      viewport: [WIDTH, HEIGHT],
      tiles,
      allocatedSlab1Records: f1Meta[4],
      allocatedSlab2Records: f1Meta[6],
      poolAllocatedBytes: auditF1.poolAllocatedBytes,
      fullScreenRt3Bytes: 0,
      weatherActive: false,
      weatherAllocatedClosureSlabs: 0
    });
    assert.equal(f1PoolAudit.status, "PASS", JSON.stringify(f1PoolAudit));

    // Render Frame 2 of identical static scene -> MUST be bit-identical to Frame 1 (proving zero Frame-2 growth!)
    await pumpFrames(renderer, viewGridExt, sceneGridExt, 1);
    const f2Meta = await readU32Buffer(device, auditF1.closurePool, 0, SPARSE_CLOSURE_POOL_META_WORDS * 4);
    const f2Img = await readTargetRgba8(device, targetTex);

    let maxDiffF1F2 = 0;
    let diffPixelsF1F2 = 0;
    let meanDiffExtVsFast = 0;
    let changedPixelsExtVsFast = 0;
    for (let i = 0; i < f1Img.rgba.length; i += 4) {
      const d12 = Math.max(
        Math.abs(f1Img.rgba[i] - f2Img.rgba[i]),
        Math.abs(f1Img.rgba[i + 1] - f2Img.rgba[i + 1]),
        Math.abs(f1Img.rgba[i + 2] - f2Img.rgba[i + 2])
      );
      if (d12 > maxDiffF1F2) maxDiffF1F2 = d12;
      if (d12 > 0) diffPixelsF1F2++;

      const df = Math.max(
        Math.abs(f1Img.rgba[i] - fastImg.rgba[i]),
        Math.abs(f1Img.rgba[i + 1] - fastImg.rgba[i + 1]),
        Math.abs(f1Img.rgba[i + 2] - fastImg.rgba[i + 2])
      );
      meanDiffExtVsFast += df;
      if (df >= 8) changedPixelsExtVsFast++;
    }
    meanDiffExtVsFast /= WIDTH * HEIGHT;

    // Frame 1 MUST cover > 95% of 524,288 pixels (> 2.5x old 37.5% drop threshold!) AND > 45% Slab 2 (> old 37.5% drop threshold!)
    assert.ok(f1Meta[10] > 490_000, `Frame 1 slab1Cursor=${f1Meta[10]} expected > 490000 (>93% of 524288)`);
    assert.ok(f1Meta[11] > 235_000, `Frame 1 slab2Cursor=${f1Meta[11]} expected > 235000 (>45% of 524288)`);
    assert.equal(f1Meta[10], f2Meta[10], `Frame 1 vs Frame 2 slab1Cursor drifted: ${f1Meta[10]} vs ${f2Meta[10]}`);
    assert.equal(f1Meta[11], f2Meta[11], `Frame 1 vs Frame 2 slab2Cursor drifted: ${f1Meta[11]} vs ${f2Meta[11]}`);
    // Note: IGN dither uses frame_index so +/- 1 LSB on 8-bit base color is expected; extended drops would cause >20 LSB jumps!
    assert.ok(maxDiffF1F2 <= 2, `Frame 1 vs Frame 2 max RGB diff=${maxDiffF1F2} (expected <= 2 LSB dither, 0 dropped extended tiles)`);
    assert.ok(meanDiffExtVsFast > 15, `Extended Frame 1 vs Fast control mean diff too small: ${meanDiffExtVsFast}`);
    assert.ok(changedPixelsExtVsFast > 200_000, `Expected >200k visibly extended pixels on Frame 1, got ${changedPixelsExtVsFast}`);

    viewGridExt.dispose();
    assert.equal(errors.length, 0, `uncaptured WebGPU errors: ${errors.join("; ")}`);

    return {
      viewport: [WIDTH, HEIGHT],
      closedPoolBytes: auditClosed.poolAllocatedBytes,
      slab1OnlySlab2Cap: auditS1.slab2Cap,
      slab1OnlyFrame1Cursor: s1Meta[10],
      gridFrame1Slab1Cursor: f1Meta[10],
      gridFrame1Slab2Cursor: f1Meta[11],
      gridFrame1MixedTiles: f1Meta[13],
      gridFrame2Slab1Cursor: f2Meta[10],
      gridFrame2Slab2Cursor: f2Meta[11],
      gridFrame1PoolAudit: f1PoolAudit.status,
      maxDiffF1F2,
      diffPixelsF1F2,
      meanDiffExtVsFast: round4(meanDiffExtVsFast),
      changedPixelsExtVsFast,
      images: {
        width: WIDTH,
        height: HEIGHT,
        frame1ExtRgbaBase64: rgbaToBase64(f1Img.rgba),
        frame2ExtRgbaBase64: rgbaToBase64(f2Img.rgba),
        fastControlRgbaBase64: rgbaToBase64(fastImg.rgba)
      }
    };
  } finally {
    targetTex?.destroy();
    renderer.destroy();
  }
}

async function runK04CliffBoundarySweep(device) {
  // Exact K04 cliff counts at 768 x 512 (393,216 px > 300k old threshold):
  //   37.5% - 1 = 147,455, 37.5% + 1 = 147,457, 1% - 1 = 3,931 mixed, 1% + 1 = 3,933 mixed, 100% = 393,216.
  const width = 768;
  const height = 512;
  const pixels = width * height;
  const slabCliff = Math.floor(pixels * 0.375);
  const mixedCliff = Math.floor(pixels * 0.01);
  const cases = [
    { name: "slab_37_5_minus_1", count: slabCliff - 1, mixed: false },
    { name: "slab_37_5_plus_1", count: slabCliff + 1, mixed: false },
    { name: "mixed_1_0_minus_1", count: mixedCliff - 1, mixed: true },
    { name: "mixed_1_0_plus_1", count: mixedCliff + 1, mixed: true },
    { name: "full_100_clearcoat_slab2", count: pixels, mixed: false },
    { name: "full_100_mixed_slab2", count: pixels, mixed: true }
  ];

  const plan = planSparseTileClosurePool(width, height, true, true);
  const { pool, ctrl, indirect } = createPoolAndCtrl(device, plan, "k04-cliff");
  const stats = device.createBuffer({
    label: "k04-cliff/stats",
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });
  const paramsBuf = device.createBuffer({
    label: "k04-cliff/params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });

  const cliffWriteWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_WRITE_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u; // (width, height, active_count, is_mixed)
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;

@compute @workgroup_size(64)
fn write_cliff(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let width = params.x;
  let height = params.y;
  let active_count = params.z;
  let is_mixed = params.w != 0u;
  let px = vec2u(group.x * 8u + (lane & 7u), group.y * 8u + (lane >> 3u));
  let pid = px.y * width + px.x;
  let is_active = px.x < width && px.y < height && pid < active_count;
  let pflags = ${CLOSURE_PIXEL_FLAG_COAT}u | ${CLOSURE_PIXEL_FLAG_SLAB2}u;
  let tflags = ${CLOSURE_TILE_FLAG_COAT}u | ${CLOSURE_TILE_FLAG_SLAB2}u;
  let s1 = vec4u(pid + 7u, ((pid * 3u) & 0xffff00ffu) | (0x40u << 8u), (pid & 0x00ffffffu) | (pflags << 24u), 0x00ff1234u);
  let s2 = vec4u(pid ^ 0x11223344u, pid ^ 0x55667788u, pid ^ 0x99aabbccu, pid ^ 0xddeeff01u);
  closure_pool_emit_workgroup(lane, !is_mixed, px, is_active, is_active, tflags, s1, s2);
}
`;

  const cliffVerifyWgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> params: vec4u;
@group(0) @binding(1) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> stats: array<atomic<u32>>;

@compute @workgroup_size(8, 8)
fn verify_cliff(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.x || gid.y >= params.y) { return; }
  let pid = gid.y * params.x + gid.x;
  let exp_active = pid < params.z;
  let pflags = ${CLOSURE_PIXEL_FLAG_COAT}u | ${CLOSURE_PIXEL_FLAG_SLAB2}u;
  let exp_s1 = vec4u(pid + 7u, ((pid * 3u) & 0xffff00ffu) | (0x40u << 8u), (pid & 0x00ffffffu) | (pflags << 24u), 0x00ff1234u);
  let exp_s2 = vec4u(pid ^ 0x11223344u, pid ^ 0x55667788u, pid ^ 0x99aabbccu, pid ^ 0xddeeff01u);
  let g1 = closure_pool_load_slab1(gid.xy);
  let g2 = closure_pool_load_slab2(g1);
  if (exp_active) {
    if (!g1.valid || any(g1.slab1 != exp_s1)) { atomicAdd(&stats[0u], 1u); }
    if (!g2.valid || any(g2.slab2 != exp_s2)) { atomicAdd(&stats[1u], 1u); }
  } else {
    if (g1.valid || g2.valid) { atomicAdd(&stats[2u], 1u); }
  }
}
`;

  const wLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const wPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [wLayout] }),
    compute: { module: device.createShaderModule({ code: cliffWriteWgsl }), entryPoint: "write_cliff" }
  });
  const cLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const cPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [cLayout] }),
    compute: { module: device.createShaderModule({ code: TILE_CLOSURE_COMPACT_MIXED_WGSL }), entryPoint: "compact_mixed_tiles" }
  });
  const vLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const vPipe = await device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [vLayout] }),
    compute: { module: device.createShaderModule({ code: cliffVerifyWgsl }), entryPoint: "verify_cliff" }
  });

  const wBg = device.createBindGroup({
    layout: wLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: ctrl } }
    ]
  });
  const cBg = device.createBindGroup({
    layout: cLayout,
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });
  const vBg = device.createBindGroup({
    layout: vLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: stats } }
    ]
  });

  const results = [];
  for (const c of cases) {
    device.queue.writeBuffer(paramsBuf, 0, new Uint32Array([width, height, c.count, c.mixed ? 1 : 0]));
    const enc = device.createCommandEncoder({ label: `k04-cliff/${c.name}` });
    encodeClearPool(enc, pool, ctrl, plan);
    enc.clearBuffer(stats, 0, 16);
    const wp = enc.beginComputePass();
    wp.setPipeline(wPipe);
    wp.setBindGroup(0, wBg);
    wp.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
    wp.end();
    enc.copyBufferToBuffer(ctrl, SPARSE_CLOSURE_CTRL_INDIRECT_BYTE_OFFSET, indirect, 0, 12);
    const cp = enc.beginComputePass();
    cp.setPipeline(cPipe);
    cp.setBindGroup(0, cBg);
    cp.dispatchWorkgroupsIndirect(indirect, 0);
    cp.end();
    const vp = enc.beginComputePass();
    vp.setPipeline(vPipe);
    vp.setBindGroup(0, vBg);
    vp.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
    vp.end();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();

    const s = await readU32Buffer(device, stats, 0, 16);
    const ch = await readU32Buffer(device, ctrl, 0, 48);
    assert.equal(s[0], 0, `${c.name}: s1 mismatches=${s[0]}`);
    assert.equal(s[1], 0, `${c.name}: s2 mismatches=${s[1]}`);
    assert.equal(s[2], 0, `${c.name}: false positives=${s[2]}`);
    assert.equal(ch[0], c.count, `${c.name}: slab1Cursor=${ch[0]} != ${c.count}`);
    assert.equal(ch[1], c.count, `${c.name}: slab2Cursor=${ch[1]} != ${c.count}`);
    results.push({
      name: c.name,
      count: c.count,
      mixed: c.mixed,
      slab1Cursor: ch[0],
      slab2Cursor: ch[1],
      mixedTileCount: ch[3],
      indirectArgs: [ch[8], ch[9], ch[10]],
      mismatches: s[0] + s[1] + s[2]
    });
  }

  pool.destroy();
  ctrl.destroy();
  indirect.destroy();
  stats.destroy();
  paramsBuf.destroy();
  return results;
}

export async function runSparseClosureK04GpuOracle(device) {
  const cliffBoundaries = await runK04CliffBoundarySweep(device);
  const denseLab = await runLabDenseParity(device);
  const largeTileList2D = await runLargeTileList2DStress(device);
  const productionFrame1 = await runProductionFirstFrameTest();

  return {
    status: "PASS",
    cliffBoundaries,
    denseLab,
    largeTileList2D,
    productionFrame1
  };
}
