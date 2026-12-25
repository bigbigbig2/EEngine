import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { HybridReflectionsRuntime } from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { MEGALIGHTS_V2_REQ_FLAGS } from "../../.test-dist/shaders/lighting/megalights_v2.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, matte, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { ROOM_SKY, ROOM_SUN } from "./fixtures/gi-screen-room.mjs";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import {
  CLOSURE_PIXEL_FLAG_CANOPY,
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL,
  CLOSURE_PIXEL_FLAG_EMISSIVE,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  CLOSURE_PIXEL_FLAG_TRANSLUCENCY,
  CLOSURE_TILE_FLAG_CANOPY,
  CLOSURE_TILE_FLAG_COAT,
  CLOSURE_TILE_FLAG_EMISSIVE,
  CLOSURE_TILE_FLAG_THIN_FILM,
  CLOSURE_TILE_FLAG_SLAB2,
  CLOSURE_TILE_FLAG_TRANSLUCENCY,
  SPARSE_CLOSURE_CTRL_META_WORDS,
  SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
  SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS,
  SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
  SPARSE_CLOSURE_POOL_CODEC_WGSL,
  SPARSE_CLOSURE_POOL_ATOMIC_ACCESS_WGSL,
  SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL,
  SPARSE_CLOSURE_POOL_META_BYTES,
  SPARSE_CLOSURE_POOL_META_WORDS,
  SPARSE_CLOSURE_POOL_READ_WGSL,
  SPARSE_CLOSURE_POOL_WRITE_WGSL,
  SPARSE_CLOSURE_SLAB_WORDS,
  SPARSE_CLOSURE_TILE_HEADER_WORDS,
  SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET,
  SPARSE_CLOSURE_WAVE_INDIRECT_BYTES,
  SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET,
  SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET,
  TILE_CLOSURE_WAVE_PLAN_WGSL,
  TILE_CLOSURE_WAVE_PREPARE_WGSL,
  planSparseTileClosurePool,
  sparseClosureCtrlInitWords,
  sparseClosurePoolMetaWords
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_PACK_MRT_WGSL,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_FRAME_TAG_MASK
} from "../../.test-dist/shaders/deferred_surface_read.js";
import { LIGHTING_BRDF_TYPES_WGSL } from "../../.test-dist/shaders/lighting_brdf.js";
import { SSSR_LOBE_BYTES, SSSR_LOBE_FORMAT, SSSR_PACK_LOBES_WGSL, SSSR_SURFACE_LOBES_WGSL } from "../../.test-dist/shaders/sssr/sssr_surface_lobes.js";
import { auditSparseTileClosurePool } from "../../../tools/diagnostics/detectors/surface-closure-pso.mjs";

const round4 = (v) => Number(v.toFixed(4));
const MiB = 1024 * 1024;

function getViewState(renderer, view = null) {
  if (view) {
    return renderer.viewStates?.get(view) ?? null;
  }
  return renderer._defaultViewState ?? renderer.viewStates?.values().next().value ?? null;
}

async function pumpFrames(renderer, view, scene, count, dt = 1 / 60, advanceWeather = true) {
  const goal = renderer.frame_count + count;
  const deadline = performance.now() + 90_000;
  while (renderer.frame_count < goal) {
    assert.ok(
      performance.now() < deadline,
      `pumpFrames timeout (frame=${renderer.frame_count}/${goal}, deferral=${renderer._lastFrameDeferral})`
    );
    const before = renderer.frame_count;
    if (advanceWeather) scene.weather.update(dt);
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

  const waveIndirect = device.createBuffer({
    label: `${labelPrefix}/waveIndirect`,
    size: SPARSE_CLOSURE_WAVE_INDIRECT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });

  return { pool, ctrl, waveIndirect };
}

function encodeClearPool(encoder, pool, ctrl, plan) {
  encoder.clearBuffer(ctrl, 0, 16);
  encoder.clearBuffer(ctrl, SPARSE_CLOSURE_CTRL_META_WORDS * 4, plan.ctrlHeadClearBytes);
  encoder.clearBuffer(pool, SPARSE_CLOSURE_POOL_META_BYTES, plan.headerClearBytes);
}

async function createWavePipelines(device) {
  const prepMod = device.createShaderModule({ label: "k04/wave-prep", code: TILE_CLOSURE_WAVE_PREPARE_WGSL });
  const planMod = device.createShaderModule({ label: "k04/wave-plan", code: TILE_CLOSURE_WAVE_PLAN_WGSL });
  for (const [label, mod] of [["k04/wave-prep", prepMod], ["k04/wave-plan", planMod]]) {
    const info = await mod.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === "error");
    if (errs.length > 0) {
      throw new Error(`${label} WGSL errors:\n` + errs.map((e) => `L${e.lineNum}:${e.linePos} ${e.message}`).join("\n"));
    }
  }
  const [prepare, finalize, clearPrev, planSpill] = await Promise.all([
    device.createComputePipelineAsync({ layout: "auto", compute: { module: prepMod, entryPoint: "prepare_wave_clear_indirect" } }),
    device.createComputePipelineAsync({ layout: "auto", compute: { module: prepMod, entryPoint: "finalize_wave_tile_indirect" } }),
    device.createComputePipelineAsync({ layout: "auto", compute: { module: planMod, entryPoint: "clear_prev_wave_headers" } }),
    device.createComputePipelineAsync({ layout: "auto", compute: { module: planMod, entryPoint: "plan_spill_wave" } })
  ]);
  return { prepare, finalize, clearPrev, planSpill };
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
  let zone = (tx & 1u) | ((ty & 1u) << 1u); // 0=uniform SW, 1=3-bin mixed SW, 2=prealloc+spill-merge+neutral, 3=fragment fast+spill
  let bit = ((px.y & 7u) << 3u) | (px.x & 7u);
  // Zone 2 every 8th pixel is dynamically neutral (has_s1=false) even when pre-allocated!
  if (zone == 2u && (bit & 7u) == 7u) {
    return K04PixelSpec(false, false, 0u, vec4u(0u), vec4u(0u));
  }
  let pid = px.y * width + px.x + 1u;
  let h1 = pid * 1664525u + 1013904223u;
  let h2 = (pid ^ 0x5bd1e995u) * 2246822519u;
  let has_s2 = ((px.x + px.y * 3u) & 3u) != 0u;
  let pflags =
    ${CLOSURE_PIXEL_FLAG_EMISSIVE}u |
    ${CLOSURE_PIXEL_FLAG_COAT}u |
    ${CLOSURE_PIXEL_FLAG_CANOPY}u |
    ${CLOSURE_PIXEL_FLAG_THIN_FILM}u |
    select(0u, ${CLOSURE_PIXEL_FLAG_SLAB2}u | ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u, has_s2);
  let tflags =
    ${CLOSURE_TILE_FLAG_EMISSIVE}u |
    ${CLOSURE_TILE_FLAG_COAT}u |
    ${CLOSURE_TILE_FLAG_CANOPY}u |
    ${CLOSURE_TILE_FLAG_THIN_FILM}u |
    select(0u, ${CLOSURE_TILE_FLAG_SLAB2}u | ${CLOSURE_TILE_FLAG_TRANSLUCENCY}u, has_s2);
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

/**
 * PART 1: Pure-POPC + Count-Prefix Wave Spill Dense Parity across all 4 zones (`768x512 = 393,216` px)
 * inside a true sparse 12.5% pool (~1.8 MiB, 8 waves on Frame 1!).
 * Verifies every pixel's Slab 1, Slab 2, pure-POPC coat roughness reader, zero double-resolution,
 * and zero dropped pixels against exact dense reference.
 */
async function runLabDenseParity(device, wavePipes) {
  const WIDTH = 768;
  const HEIGHT = 512;
  const PIXELS = WIDTH * HEIGHT;
  const plan = planSparseTileClosurePool(WIDTH, HEIGHT, true, true);
  assert.ok(plan.slab1Cap < PIXELS, "must use truly sparse per-wave pool");
  assert.ok(plan.maxWaves >= 8, `expected multi-wave plan, got maxWaves=${plan.maxWaves}`);

  const { pool, ctrl, waveIndirect } = createPoolAndCtrl(device, plan, "k04-lab");
  const paramsBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    mappedAtCreation: true
  });
  new Uint32Array(paramsBuf.getMappedRange()).set([WIDTH, HEIGHT, plan.tilesX, plan.tilesY]);
  paramsBuf.unmap();

  // Per-pixel resolved counter (1 word/pixel) to prove EVERY pixel resolves EXACTLY ONCE across waves!
  const seenBuf = device.createBuffer({
    size: PIXELS * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const reflectionRecords = device.createTexture({
    label: "k04-lab/reflection attributes across waves",
    size: [WIDTH, HEIGHT],
    format: "rg32uint",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
  });
  const reflectionRecordsView = reflectionRecords.createView();
  // Counters: [0]=s1_mismatch, [1]=s2_mismatch, [2]=coat_r_mismatch, [3]=neutral_mismatch,
  //           [4]=resolved_s1, [5]=resolved_s2, [6]=double_resolved, [7]=missing_active
  const statsBuf = device.createBuffer({
    size: 36,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });

  const wgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL.replace(/deferred_closure_pool\[([^\]\n]+)\]/g,"closure_pool_load_v4($1)")}
${SSSR_PACK_LOBES_WGSL}
${SPARSE_CLOSURE_POOL_WRITE_WGSL}
${SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL.replace(SPARSE_CLOSURE_POOL_ATOMIC_ACCESS_WGSL, "")}
${K04_SYNTHETIC_PIXELS_WGSL}

struct LabParams { width: u32, height: u32, tiles_x: u32, tiles_y: u32 }
@group(0) @binding(0) var<uniform> params: LabParams;
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> seen: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> stats: array<atomic<u32>>;
@group(0) @binding(5) var reflection_out: texture_storage_2d<rg32uint, write>;
@group(0) @binding(6) var reflection_in: texture_2d<u32>;

// Pure POPC coat roughness reader (matching inline_vbao.ts & opaque_deferred_lighting.ts — ZERO bit31 Direct-64!).
fn verify_popc_coat_roughness(pixel: vec2u) -> f32 {
  let meta0 = closure_pool_load_v4(0u);
  let tile_idx = (pixel.y >> 3u) * meta0.x + (pixel.x >> 3u);
  let h_v4 = 4u + tile_idx * 2u;
  let h0 = closure_pool_load_v4(h_v4);
  if (h0.w == 0u) { return -1.0; }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  if (!closure_mask_has_bit(h0.x, h0.y, bit)) { return -1.0; }
  let idx1 = h0.z + closure_popc_before(h0.x, h0.y, bit);
  let s1 = closure_pool_load_v4((meta0.w >> 2u) + idx1);
  if (((s1.z >> 24u) & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) { return -1.0; }
  let enc = unpack4x8unorm(s1.y).y;
  return max(0.002, enc * enc);
}

// Wave 0: Zone 2 partial PreAlloc (even bits only) + Zone 3 fragment PreAlloc (full tile) via pure POPC!
@compute @workgroup_size(8, 8)
fn wave0_prealloc(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  if (zone != 2u && zone != 3u) { return; }
  if (lane == 0u) {
    let tile_idx = g.y * params.tiles_x + g.x;
    let m1_lo = select(0x55555555u, 0xffffffffu, zone == 3u);
    let m1_hi = select(0x55555555u, 0xffffffffu, zone == 3u);
    let m2_lo = m1_lo;
    let m2_hi = m1_hi;
    let c1 = countOneBits(m1_lo) + countOneBits(m1_hi);
    let c2 = countOneBits(m2_lo) + countOneBits(m2_hi);
    let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${CLOSURE_TILE_FLAG_SLAB2}u;
    let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    atomicStore(&deferred_closure_ctrl[st + 1u], m1_lo);
    atomicStore(&deferred_closure_ctrl[st + 2u], m1_hi);
    atomicStore(&deferred_closure_ctrl[st + 3u], m2_lo);
    atomicStore(&deferred_closure_ctrl[st + 4u], m2_hi);
    atomicStore(&deferred_closure_ctrl[st + 5u], tf);
    let meta1 = closure_pool_load_v4(1u);
    var ok = false;
    var b1 = 0u;
    var b2 = 0u;
    if (atomicLoad(&deferred_closure_ctrl[0u]) + c1 <= meta1.x && atomicLoad(&deferred_closure_ctrl[1u]) + c2 <= meta1.z) {
      b1 = atomicAdd(&deferred_closure_ctrl[0u], c1);
      if (b1 + c1 <= meta1.x) {
        b2 = atomicAdd(&deferred_closure_ctrl[1u], c2);
        if (b2 + c2 <= meta1.z) { ok = true; }
      }
    }
    if (ok) {
      let h_v4 = 4u + tile_idx * 2u;
      closure_pool_store_v4(h_v4, vec4u(m1_lo, m1_hi, b1, tf));
      closure_pool_store_v4(h_v4 + 1u, vec4u(m2_lo, m2_hi, b2, 0u));
      atomicStore(&deferred_closure_ctrl[st], 1u);
      atomicAdd(&deferred_closure_ctrl[16u], c1);
      atomicAdd(&deferred_closure_ctrl[17u], c2);
      atomicMax(&deferred_closure_ctrl[15u], 1u);
      let w_slot = atomicAdd(&deferred_closure_ctrl[3u], 1u);
      let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
      atomicStore(&deferred_closure_ctrl[wt_base + w_slot], tile_idx);
    } else {
      closure_pool_enqueue_spill_tile(tile_idx, m1_lo, m1_hi, m2_lo, m2_hi, tf);
    }
  }
}

// Wave 0 Zone 0: Uniform single-bin SW tiles (auto-spills to Wave 1+ when sparse pool fills!)
@compute @workgroup_size(8, 8)
fn wave0_zone0(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  if (zone != 0u) { return; }
  let px = g.xy * 8u + lid.xy;
  let sp = k04_pixel_spec(px, params.width, params.height);
  closure_pool_emit_workgroup(lane, true, px, sp.has_s1, sp.has_s2, sp.tflags, sp.s1, sp.s2);
}

// Wave 0 Zone 1 (3-bin mixed SW without PreAlloc) & Zone 2 (odd bits added to pre-allocated tile -> spill-merge!)
@compute @workgroup_size(8, 8)
fn wave0_mixed_bin0(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  let px = g.xy * 8u + lid.xy;
  let bit = (lid.y << 3u) | lid.x;
  let is_active = (zone == 1u && (bit % 3u) == 0u) || (zone == 2u && (bit & 1u) == 0u);
  let sp = k04_pixel_spec(px, params.width, params.height);
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && sp.has_s2, sp.tflags, select(vec4u(0u), sp.s1, sp.has_s1), sp.s2);
}

@compute @workgroup_size(8, 8)
fn wave0_mixed_bin1(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  let px = g.xy * 8u + lid.xy;
  let bit = (lid.y << 3u) | lid.x;
  let is_active = (zone == 1u && (bit % 3u) == 1u) || (zone == 2u && (bit & 1u) == 1u);
  let sp = k04_pixel_spec(px, params.width, params.height);
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && sp.has_s2, sp.tflags, select(vec4u(0u), sp.s1, sp.has_s1), sp.s2);
}

@compute @workgroup_size(8, 8)
fn wave0_mixed_bin2(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  let px = g.xy * 8u + lid.xy;
  let bit = (lid.y << 3u) | lid.x;
  let is_active = zone == 1u && (bit % 3u) == 2u;
  let sp = k04_pixel_spec(px, params.width, params.height);
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && sp.has_s2, sp.tflags, select(vec4u(0u), sp.s1, sp.has_s1), sp.s2);
}

// Wave 0 Zone 3: Fragment writer (pre-allocated fast path + spill fallback)
@compute @workgroup_size(8, 8)
fn wave0_zone3_frag(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let zone = (g.x & 1u) | ((g.y & 1u) << 1u);
  if (zone != 3u) { return; }
  let px = g.xy * 8u + lid.xy;
  let sp = k04_pixel_spec(px, params.width, params.height);
  closure_pool_write_fragment(px, sp.has_s1, sp.has_s2, sp.tflags, sp.s1, sp.s2);
}

// Spill Wave w >= 1: Shade ONLY wave_tiles[] lock-free into pre-allocated pure-POPC slots!
@compute @workgroup_size(64)
fn wave_spill_shade(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let wave_count = atomicLoad(&deferred_closure_ctrl[3u]);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let in_wave = linear_wg < wave_count;
  var px = vec2u(0u);
  var sp = K04PixelSpec(false, false, 0u, vec4u(0u), vec4u(0u));
  if (in_wave) {
    let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
    let tile_idx = atomicLoad(&deferred_closure_ctrl[wt_base + linear_wg]);
    px = vec2u((tile_idx % params.tiles_x) * 8u + (lane & 7u), (tile_idx / params.tiles_x) * 8u + (lane >> 3u));
    sp = k04_pixel_spec(px, params.width, params.height);
  }
  closure_pool_emit_workgroup(lane, false, px, in_wave, in_wave && sp.has_s2, sp.tflags, select(vec4u(0u), sp.s1, sp.has_s1), sp.s2);
}

fn check_and_record_pixel(px: vec2u, is_spill_wave: bool) {
  let tile_idx = (px.y >> 3u) * params.tiles_x + (px.x >> 3u);
  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  // On Wave 0, skip any tile that was promoted to spill_pending (state == 2u) so it resolves ONCE on its spill wave!
  if (!is_spill_wave && atomicLoad(&deferred_closure_ctrl[st]) == 2u) {
    return;
  }
  let s1 = closure_pool_load_slab1(px);
  let sp = k04_pixel_spec(px, params.width, params.height);
  if (!sp.has_s1) {
    if (s1.valid) {
      atomicAdd(&stats[3u], 1u);
    }
    return;
  }
  if (!s1.valid) {
    return;
  }
  let p_idx = px.y * params.width + px.x;
  let prev = atomicAdd(&seen[p_idx], 1u);
  if (prev != 0u) {
    atomicAdd(&stats[6u], 1u);
  }
  atomicAdd(&stats[4u], 1u);
  if (any(s1.slab1 != sp.s1)) {
    atomicAdd(&stats[0u], 1u);
  }
  let coat_r = verify_popc_coat_roughness(px);
  let expected_enc = unpack4x8unorm(sp.s1.y).y;
  let expected_r = max(0.002, expected_enc * expected_enc);
  if (abs(coat_r - expected_r) > 1.0e-5) {
    atomicAdd(&stats[2u], 1u);
  }
  let s2 = closure_pool_load_slab2(s1);
  let reflection = sssr_pack_lobes(s1.slab1, s2.slab2);
  textureStore(reflection_out, vec2i(px), vec4u(reflection, 0u, 0u));
  if (sp.has_s2) {
    if (!s2.valid || any(s2.slab2 != sp.s2)) {
      atomicAdd(&stats[1u], 1u);
    } else {
      atomicAdd(&stats[5u], 1u);
    }
  } else if (s2.valid) {
    atomicAdd(&stats[1u], 1u);
  }
}

@compute @workgroup_size(8, 8)
fn wave0_resolve_verify(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) { return; }
  check_and_record_pixel(id.xy, false);
}

@compute @workgroup_size(64)
fn wave_spill_resolve_verify(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let wave_count = atomicLoad(&deferred_closure_ctrl[3u]);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  if (linear_wg >= wave_count) { return; }
  let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
  let tile_idx = atomicLoad(&deferred_closure_ctrl[wt_base + linear_wg]);
  let px = vec2u((tile_idx % params.tiles_x) * 8u + (lane & 7u), (tile_idx / params.tiles_x) * 8u + (lane >> 3u));
  if (px.x >= params.width || px.y >= params.height) { return; }
  check_and_record_pixel(px, true);
}

@compute @workgroup_size(8, 8)
fn final_coverage_audit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) { return; }
  let sp = k04_pixel_spec(id.xy, params.width, params.height);
  let p_idx = id.y * params.width + id.x;
  let cnt = atomicLoad(&seen[p_idx]);
  if (sp.has_s1 && cnt != 1u) {
    atomicAdd(&stats[7u], 1u);
  } else if (!sp.has_s1 && cnt != 0u) {
    atomicAdd(&stats[3u], 1u);
  }
  let got = textureLoad(reflection_in, vec2i(id.xy), 0).xy;
  let s2 = select(vec4u(0u), sp.s2, sp.has_s2);
  let expected = select(vec2u(0u), vec2u(
    (sp.s1.y & 0xffffu) | ((sp.s1.z & 0xffffu) << 16u),
    (s2.y & 0xffffu) | (((s2.x >> 24u) & 255u) << 16u) | (sp.s1.z & 0xff000000u)
  ), sp.has_s1);
  if (any(got != expected)) {
    atomicAdd(&stats[8u], 1u);
  }
}
`;

  const mod = device.createShaderModule({ label: "k04-lab-wgsl", code: wgsl });
  {
    const info = await mod.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === "error");
    if (errs.length > 0) {
      throw new Error("k04-lab-wgsl errors:\n" + errs.map((e) => `L${e.lineNum}:${e.linePos} ${e.message}`).join("\n"));
    }
  }
  const makePipe = (entryPoint) => device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint } });
  const [pPre, pZ0, pB0, pB1, pB2, pZ3, pWaveShade, pRes0, pWaveRes, pFinal] = await Promise.all([
    makePipe("wave0_prealloc"),
    makePipe("wave0_zone0"),
    makePipe("wave0_mixed_bin0"),
    makePipe("wave0_mixed_bin1"),
    makePipe("wave0_mixed_bin2"),
    makePipe("wave0_zone3_frag"),
    makePipe("wave_spill_shade"),
    makePipe("wave0_resolve_verify"),
    makePipe("wave_spill_resolve_verify"),
    makePipe("final_coverage_audit")
  ]);

  const bgFor = (pipe) => {
    const entries = [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: { buffer: pool } },
      { binding: 2, resource: { buffer: ctrl } }
    ];
    if (pipe === pRes0 || pipe === pWaveRes || pipe === pFinal) {
      entries.push(
        { binding: 3, resource: { buffer: seenBuf } },
        { binding: 4, resource: { buffer: statsBuf } }
      );
    }
    if (pipe === pRes0 || pipe === pWaveRes) {
      entries.push({ binding: 5, resource: reflectionRecordsView });
    }
    return device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: pipe === pFinal ? [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 3, resource: { buffer: seenBuf } },
        { binding: 4, resource: { buffer: statsBuf } },
        { binding: 6, resource: reflectionRecordsView }
      ] : entries
    });
  };

  const prepBg = device.createBindGroup({
    layout: wavePipes.prepare.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } },
      { binding: 2, resource: { buffer: waveIndirect } }
    ]
  });
  const finBg = device.createBindGroup({
    layout: wavePipes.finalize.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } },
      { binding: 2, resource: { buffer: waveIndirect } }
    ]
  });
  const clearBg = device.createBindGroup({
    layout: wavePipes.clearPrev.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });
  const planBg = device.createBindGroup({
    layout: wavePipes.planSpill.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });

  const enc = device.createCommandEncoder({ label: "k04-lab-enc" });
  encodeClearPool(enc, pool, ctrl, plan);
  enc.clearBuffer(seenBuf);
  enc.clearBuffer(statsBuf);

  const pass = enc.beginComputePass({ label: "k04-lab/wave0-and-spill" });
  for (const pipe of [pPre, pZ0, pB0, pB1, pB2, pZ3, pRes0]) {
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bgFor(pipe));
    pass.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
  }
  const shadeBg = bgFor(pWaveShade);
  const waveResBg = bgFor(pWaveRes);
  for (let w = 1; w < plan.maxWaves + 1; w++) {
    pass.setPipeline(wavePipes.prepare);
    pass.setBindGroup(0, prepBg);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(wavePipes.clearPrev);
    pass.setBindGroup(0, clearBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET);

    pass.setPipeline(wavePipes.planSpill);
    pass.setBindGroup(0, planBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET);

    pass.setPipeline(wavePipes.finalize);
    pass.setBindGroup(0, finBg);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(pWaveShade);
    pass.setBindGroup(0, shadeBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);

    pass.setPipeline(pWaveRes);
    pass.setBindGroup(0, waveResBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);
  }
  pass.end();
  const audit = enc.beginComputePass({ label: "k04-lab/verify-retained-reflection-attributes" });
  audit.setPipeline(pFinal);
  audit.setBindGroup(0, bgFor(pFinal));
  audit.dispatchWorkgroups(plan.tilesX, plan.tilesY, 1);
  audit.end();

  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();

  const stats = await readU32Buffer(device, statsBuf, 0, 36);
  const meta = await readU32Buffer(device, pool, 0, SPARSE_CLOSURE_POOL_META_BYTES);

  // Expected active pixels: Zone 2 (1/4 of tiles) drops 1/8 of its pixels (dynamic neutral) => 31/32 of total.
  const expectedActive = PIXELS - (PIXELS / 4) / 8;
  assert.equal(stats[0], 0, `Slab 1 mismatches: ${stats[0]}`);
  assert.equal(stats[1], 0, `Slab 2 mismatches: ${stats[1]}`);
  assert.equal(stats[2], 0, `Pure-POPC coat roughness mismatches: ${stats[2]}`);
  assert.equal(stats[3], 0, `Dynamic neutral pixel mismatches: ${stats[3]}`);
  assert.equal(stats[6], 0, `Double-resolved pixels across waves: ${stats[6]}`);
  assert.equal(stats[7], 0, `Missing active pixels across waves: ${stats[7]}`);
  assert.equal(stats[8], 0, `Retained reflection attributes differ from dense reference at ${stats[8]} pixels`);
  assert.equal(stats[4], expectedActive, `Expected ${expectedActive} resolved Slab 1 pixels, got ${stats[4]}`);
  assert.ok(meta[12] >= 2 && meta[12] <= plan.maxWaves + 1, `Expected multi-wave execution, got waves=${meta[12]}`);

  pool.destroy();
  ctrl.destroy();
  waveIndirect.destroy();
  paramsBuf.destroy();
  seenBuf.destroy();
  statsBuf.destroy();
  reflectionRecords.destroy();

  return {
    viewport: [WIDTH, HEIGHT],
    poolBytes: plan.totalBytes,
    ctrlBytes: plan.ctrlBytes,
    slab1Cap: plan.slab1Cap,
    slab2Cap: plan.slab2Cap,
    wavesExecuted: meta[12],
    resolvedSlab1: stats[4],
    resolvedSlab2: stats[5],
    reflectionRecordPixels: PIXELS,
    reflectionRecordMismatches: stats[8],
    expectedActive,
    mismatches: stats[0] + stats[1] + stats[2] + stats[3] + stats[6] + stats[7]
  };
}

/**
 * Shared Count-Prefix Pure-POPC + Wave Spill harness for arbitrary `(width, height, activePixels, mode, hasSlab2, options)`.
 * Proves exact per-pixel identity, zero drops, zero double-resolves, exact wave count, and VRAM / binding limits.
 */
async function runGenericWaveSpillCase(device, wavePipes, {
  label,
  width,
  height,
  activePixels,
  mixed3Bin = false,
  hasSlab2 = true,
  planOptions = undefined
}) {
  const maxStorageBytes = Math.min(
    Number(device.limits.maxBufferSize),
    Number(device.limits.maxStorageBufferBindingSize)
  );
  const plan = planSparseTileClosurePool(width, height, true, hasSlab2, {
    maxStorageBytes,
    ...planOptions
  });
  assert.ok(plan.totalBytes <= maxStorageBytes, `${label}: pool (${plan.totalBytes} B) > limit (${maxStorageBytes} B)`);
  assert.ok(plan.ctrlBytes <= maxStorageBytes, `${label}: ctrl (${plan.ctrlBytes} B) > limit (${maxStorageBytes} B)`);

  const { pool, ctrl, waveIndirect } = createPoolAndCtrl(device, plan, label);
  const paramsBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    mappedAtCreation: true
  });
  new Uint32Array(paramsBuf.getMappedRange()).set([width, height, plan.tilesX, activePixels]);
  paramsBuf.unmap();

  const statsBuf = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  });

  const wgsl = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL.replace(/deferred_closure_pool\[([^\]\n]+)\]/g,"closure_pool_load_v4($1)")}
${SPARSE_CLOSURE_POOL_WRITE_WGSL}

struct CaseParams { width: u32, height: u32, tiles_x: u32, active_pixels: u32 }
@group(0) @binding(0) var<uniform> params: CaseParams;
@group(0) @binding(1) var<storage, read_write> deferred_closure_pool: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> stats: array<atomic<u32>>;

fn case_expected_s1(pid: u32) -> vec4u {
  let h = pid * 2654435761u + 17u;
  let pf = ${CLOSURE_PIXEL_FLAG_EMISSIVE}u | ${CLOSURE_PIXEL_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_PIXEL_FLAG_SLAB2}u` : "0u"};
  return vec4u((h & 0x07ffffffu) | 0x08000000u, (h & 0xffff00ffu) | 0x4000u, (h & 0x00ffffffu) | (pf << 24u), h | 1u);
}

fn case_expected_s2(pid: u32) -> vec4u {
  let h = (pid ^ 0x9e3779b9u) * 2246822519u;
  return vec4u(h | 1u, (h * 3u) | 1u, (h * 5u) | 1u, (h * 7u) | 1u);
}

// 2D-dispatched Wave 0 writer (safe beyond 65,535 tiles!)
@compute @workgroup_size(64)
fn wave0_write(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile_idx = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  let in_tile = tile_idx < tile_cap;
  let safe_tile = select(0u, tile_idx, in_tile);
  let tx = safe_tile % params.tiles_x;
  let ty = safe_tile / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  let pid = px.y * params.width + px.x;
  let is_active = in_tile && px.x < params.width && px.y < params.height && pid < params.active_pixels;
  let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_TILE_FLAG_SLAB2}u` : "0u"};
  let s1 = select(vec4u(0u), case_expected_s1(pid + 1u), is_active);
  let s2 = select(vec4u(0u), case_expected_s2(pid + 1u), is_active && ${hasSlab2 ? "true" : "false"});
  closure_pool_emit_workgroup(lane, ${mixed3Bin ? "false" : "true"}, px, is_active, is_active && ${hasSlab2 ? "true" : "false"}, tf, s1, s2);
}

@compute @workgroup_size(64)
fn wave0_write_bin1(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile_idx = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  let in_tile = tile_idx < tile_cap;
  let safe_tile = select(0u, tile_idx, in_tile);
  let tx = safe_tile % params.tiles_x;
  let ty = safe_tile / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  let pid = px.y * params.width + px.x;
  let is_active = in_tile && px.x < params.width && px.y < params.height && pid < params.active_pixels && (lane % 3u) == 1u;
  let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_TILE_FLAG_SLAB2}u` : "0u"};
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && ${hasSlab2 ? "true" : "false"}, tf, case_expected_s1(pid + 1u), case_expected_s2(pid + 1u));
}

@compute @workgroup_size(64)
fn wave0_write_bin2(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile_idx = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  let in_tile = tile_idx < tile_cap;
  let safe_tile = select(0u, tile_idx, in_tile);
  let tx = safe_tile % params.tiles_x;
  let ty = safe_tile / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  let pid = px.y * params.width + px.x;
  let is_active = in_tile && px.x < params.width && px.y < params.height && pid < params.active_pixels && (lane % 3u) == 2u;
  let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_TILE_FLAG_SLAB2}u` : "0u"};
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && ${hasSlab2 ? "true" : "false"}, tf, case_expected_s1(pid + 1u), case_expected_s2(pid + 1u));
}

@compute @workgroup_size(64)
fn wave0_write_bin0(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile_idx = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  let in_tile = tile_idx < tile_cap;
  let safe_tile = select(0u, tile_idx, in_tile);
  let tx = safe_tile % params.tiles_x;
  let ty = safe_tile / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  let pid = px.y * params.width + px.x;
  let is_active = in_tile && px.x < params.width && px.y < params.height && pid < params.active_pixels && (lane % 3u) == 0u;
  let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_TILE_FLAG_SLAB2}u` : "0u"};
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && ${hasSlab2 ? "true" : "false"}, tf, case_expected_s1(pid + 1u), case_expected_s2(pid + 1u));
}

@compute @workgroup_size(64)
fn wave_spill_shade(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let wave_count = atomicLoad(&deferred_closure_ctrl[3u]);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let in_wave = linear_wg < wave_count;
  var px = vec2u(0u);
  var pid = 0u;
  var is_active = false;
  if (in_wave) {
    let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
    let tile_idx = atomicLoad(&deferred_closure_ctrl[wt_base + linear_wg]);
    let tx = tile_idx % params.tiles_x;
    let ty = tile_idx / params.tiles_x;
    px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
    pid = px.y * params.width + px.x;
    is_active = px.x < params.width && px.y < params.height && pid < params.active_pixels;
  }
  let tf = ${CLOSURE_TILE_FLAG_EMISSIVE}u | ${CLOSURE_TILE_FLAG_COAT}u | ${hasSlab2 ? `${CLOSURE_TILE_FLAG_SLAB2}u` : "0u"};
  closure_pool_emit_workgroup(lane, false, px, is_active, is_active && ${hasSlab2 ? "true" : "false"}, tf, case_expected_s1(pid + 1u), case_expected_s2(pid + 1u));
}

fn verify_active_pixel(px: vec2u) {
  if (px.x >= params.width || px.y >= params.height) { return; }
  let pid = px.y * params.width + px.x;
  let s1 = closure_pool_load_slab1(px);
  if (pid >= params.active_pixels) {
    if (s1.valid) { atomicAdd(&stats[2u], 1u); }
    return;
  }
  if (!s1.valid) { return; }
  atomicAdd(&stats[0u], 1u);
  if (any(s1.slab1 != case_expected_s1(pid + 1u))) {
    atomicAdd(&stats[1u], 1u);
  }
  ${
    hasSlab2
      ? `let s2 = closure_pool_load_slab2(s1);
  if (!s2.valid || any(s2.slab2 != case_expected_s2(pid + 1u))) {
    atomicAdd(&stats[3u], 1u);
  } else {
    atomicAdd(&stats[4u], 1u);
  }`
      : `let s2 = closure_pool_load_slab2(s1);
  if (s2.valid) { atomicAdd(&stats[3u], 1u); }`
  }
}

@compute @workgroup_size(64)
fn wave0_verify(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile_idx = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  let tile_cap = atomicLoad(&deferred_closure_ctrl[6u]);
  if (tile_idx >= tile_cap) { return; }
  let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
  if (atomicLoad(&deferred_closure_ctrl[st]) != 1u) { return; }
  let tx = tile_idx % params.tiles_x;
  let ty = tile_idx / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  verify_active_pixel(px);
}

@compute @workgroup_size(64)
fn wave_spill_verify(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let wave_count = atomicLoad(&deferred_closure_ctrl[3u]);
  let linear_wg = group.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + group.x;
  if (linear_wg >= wave_count) { return; }
  let wt_base = atomicLoad(&deferred_closure_ctrl[7u]);
  let tile_idx = atomicLoad(&deferred_closure_ctrl[wt_base + linear_wg]);
  let tx = tile_idx % params.tiles_x;
  let ty = tile_idx / params.tiles_x;
  let px = vec2u(tx * 8u + (lane & 7u), ty * 8u + (lane >> 3u));
  verify_active_pixel(px);
}
`;

  const mod = device.createShaderModule({ label: `${label}/wgsl`, code: wgsl });
  {
    const info = await mod.getCompilationInfo();
    const errs = info.messages.filter((m) => m.type === "error");
    if (errs.length > 0) {
      throw new Error(`${label}/wgsl errors:\n` + errs.map((e) => `L${e.lineNum}:${e.linePos} ${e.message}`).join("\n"));
    }
  }
  const mk = (entryPoint) => device.createComputePipelineAsync({ layout: "auto", compute: { module: mod, entryPoint } });
  const [pW, pB0, pB1, pB2, pShade, pV0, pVW] = await Promise.all([
    mk("wave0_write"),
    mk("wave0_write_bin0"),
    mk("wave0_write_bin1"),
    mk("wave0_write_bin2"),
    mk("wave_spill_shade"),
    mk("wave0_verify"),
    mk("wave_spill_verify")
  ]);

  const makeBg = (pipe, withStats) =>
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: { buffer: pool } },
        { binding: 2, resource: { buffer: ctrl } },
        ...(withStats ? [{ binding: 3, resource: { buffer: statsBuf } }] : [])
      ]
    });

  const prepBg = device.createBindGroup({
    layout: wavePipes.prepare.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } },
      { binding: 2, resource: { buffer: waveIndirect } }
    ]
  });
  const finBg = device.createBindGroup({
    layout: wavePipes.finalize.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } },
      { binding: 2, resource: { buffer: waveIndirect } }
    ]
  });
  const clearBg = device.createBindGroup({
    layout: wavePipes.clearPrev.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });
  const planBg = device.createBindGroup({
    layout: wavePipes.planSpill.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: pool } },
      { binding: 1, resource: { buffer: ctrl } }
    ]
  });

  const dx = Math.min(plan.tileCount, SPARSE_CLOSURE_DISPATCH_X_STRIDE);
  const dy = Math.ceil(plan.tileCount / SPARSE_CLOSURE_DISPATCH_X_STRIDE);
  assert.ok(dx <= 65535 && dy <= 65535, `${label}: 2D dispatch (${dx},${dy}) exceeds 65535`);

  const enc = device.createCommandEncoder({ label: `${label}/enc` });
  encodeClearPool(enc, pool, ctrl, plan);
  enc.clearBuffer(statsBuf);

  const pass = enc.beginComputePass({ label: `${label}/pass` });
  if (mixed3Bin) {
    for (const pipe of [pB0, pB1, pB2]) {
      pass.setPipeline(pipe);
      pass.setBindGroup(0, makeBg(pipe, false));
      pass.dispatchWorkgroups(dx, dy, 1);
    }
  } else {
    pass.setPipeline(pW);
    pass.setBindGroup(0, makeBg(pW, false));
    pass.dispatchWorkgroups(dx, dy, 1);
  }
  pass.setPipeline(pV0);
  pass.setBindGroup(0, makeBg(pV0, true));
  pass.dispatchWorkgroups(dx, dy, 1);

  const shadeBg = makeBg(pShade, false);
  const vwBg = makeBg(pVW, true);
  // Note: When mixed3Bin writes without PreAlloc, Wave 0 queues all tiles into spill_list_a,
  // so 1 extra wave beyond `plan.maxWaves` lets Waves 1..maxWaves drain 100%.
  const spillIterations = mixed3Bin ? plan.maxWaves : Math.max(0, plan.maxWaves - 1);
  for (let w = 0; w < spillIterations; w++) {
    pass.setPipeline(wavePipes.prepare);
    pass.setBindGroup(0, prepBg);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(wavePipes.clearPrev);
    pass.setBindGroup(0, clearBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_CLEAR_INDIRECT_OFFSET);

    pass.setPipeline(wavePipes.planSpill);
    pass.setBindGroup(0, planBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_PLAN_INDIRECT_OFFSET);

    pass.setPipeline(wavePipes.finalize);
    pass.setBindGroup(0, finBg);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(pShade);
    pass.setBindGroup(0, shadeBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);

    pass.setPipeline(pVW);
    pass.setBindGroup(0, vwBg);
    pass.dispatchWorkgroupsIndirect(waveIndirect, SPARSE_CLOSURE_WAVE_TILE_INDIRECT_OFFSET);
  }
  pass.end();
  // Mirror telemetry for single-wave cases where spill loop ran 0 iterations.
  if (spillIterations === 0) {
    enc.copyBufferToBuffer(ctrl, 64, pool, 40, 8);
    enc.copyBufferToBuffer(ctrl, 60, pool, 48, 4);
    enc.copyBufferToBuffer(ctrl, 12, pool, 52, 4);
  }

  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();

  const stats = await readU32Buffer(device, statsBuf, 0, 32);
  const meta = await readU32Buffer(device, pool, 0, SPARSE_CLOSURE_POOL_META_BYTES);
  const ctrlHead = await readU32Buffer(device, ctrl, 0, 80);

  // Verify remaining spill count in BOTH ping-pong banks is strictly 0!
  assert.equal(ctrlHead[2], 0, `${label}: remaining spill_count_a=${ctrlHead[2]} (expected 0)`);
  assert.equal(ctrlHead[11], 0, `${label}: remaining spill_count_b=${ctrlHead[11]} (expected 0)`);
  assert.equal(stats[0], activePixels, `${label}: verified Slab 1 pixels=${stats[0]} !== expected ${activePixels}`);
  assert.equal(stats[1], 0, `${label}: Slab 1 payload mismatches=${stats[1]}`);
  assert.equal(stats[2], 0, `${label}: false-positive inactive pixels=${stats[2]}`);
  assert.equal(stats[3], 0, `${label}: Slab 2 mismatches=${stats[3]}`);
  if (hasSlab2) {
    assert.equal(stats[4], activePixels, `${label}: verified Slab 2 pixels=${stats[4]} !== expected ${activePixels}`);
  }

  // Run formal Ruler-v2 POPC auditor on the final pool state (proves pure POPC & mask2 ⊆ mask1 & collision-free!).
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
  const poolAudit = auditSparseTileClosurePool({
    viewport: [width, height],
    tiles,
    allocatedSlab1Records: plan.slab1Cap,
    allocatedSlab2Records: plan.slab2Cap,
    poolAllocatedBytes: plan.totalBytes,
    fullScreenRt3Bytes: 0,
    weatherActive: false,
    weatherAllocatedClosureSlabs: 0
  });
  assert.equal(poolAudit.status, "PASS", `${label}: poolAudit failed: ${JSON.stringify(poolAudit)}`);

  pool.destroy();
  ctrl.destroy();
  waveIndirect.destroy();
  paramsBuf.destroy();
  statsBuf.destroy();

  return {
    label,
    viewport: [width, height],
    tileCount: plan.tileCount,
    activePixels,
    hasSlab2,
    mixed3Bin,
    poolBytes: plan.totalBytes,
    poolMiB: round4(plan.totalBytes / MiB),
    ctrlBytes: plan.ctrlBytes,
    ctrlMiB: round4(plan.ctrlBytes / MiB),
    maxStorageLimitMiB: round4(maxStorageBytes / MiB),
    withinCore128MiB: plan.totalBytes <= SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES && plan.ctrlBytes <= SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES,
    slab1Cap: plan.slab1Cap,
    slab2Cap: plan.slab2Cap,
    maxWaves: plan.maxWaves,
    wavesExecuted: meta[12],
    wave0SpilledTiles: ctrlHead[18],
    verifiedSlab1: stats[0],
    verifiedSlab2: stats[4],
    mismatches: stats[1] + stats[2] + stats[3],
    poolAudit: poolAudit.status
  };
}

/**
 * PART 2: K04 Cliff Boundary Sweep (`768x512 = 393,216` px):
 *   37.5%-1, 37.5%+1, 1%-1 mixed, 1%+1 mixed, 100% uniform, 100% 3-bin mixed.
 */
async function runK04CliffBoundarySweep(device, wavePipes) {
  const WIDTH = 768;
  const HEIGHT = 512;
  const PIXELS = WIDTH * HEIGHT;
  const cases = [
    { label: "slab-37.5pct-minus-1", activePixels: Math.floor(PIXELS * 0.375) - 1, mixed3Bin: false },
    { label: "slab-37.5pct-plus-1", activePixels: Math.floor(PIXELS * 0.375) + 1, mixed3Bin: false },
    { label: "mixed-1pct-minus-1", activePixels: Math.floor(PIXELS * 0.01) - 1, mixed3Bin: true },
    { label: "mixed-1pct-plus-1", activePixels: Math.floor(PIXELS * 0.01) + 1, mixed3Bin: true },
    { label: "slab-100pct-uniform", activePixels: PIXELS, mixed3Bin: false },
    { label: "mixed-100pct-3bin", activePixels: PIXELS, mixed3Bin: true }
  ];
  const results = [];
  for (const c of cases) {
    results.push(
      await runGenericWaveSpillCase(device, wavePipes, {
        label: c.label,
        width: WIDTH,
        height: HEIGHT,
        activePixels: c.activePixels,
        mixed3Bin: c.mixed3Bin,
        hasSlab2: true
      })
    );
  }
  return results;
}

/**
 * PART 3: 1080p Low-Coverage (1% / 5%) Sparse VRAM Receipt & 4K (3840x2160) 128 MiB Binding Limit + Lossless Spill Receipt.
 */
async function run1080pAnd4kReceipts(device, wavePipes) {
  const legacyRt31080p = 1920 * 1080 * 16; // 31.64 MiB
  const direct641080p = Math.ceil(1920 / 8) * Math.ceil(1080 / 8) * 64 * 32; // 63.28 MiB slabs alone

  // 1080p 1% (20,736 px) & 5% (103,680 px) — BOTH Slab1-only and Slab1+2!
  const p1080_1pct_s1 = await runGenericWaveSpillCase(device, wavePipes, {
    label: "1080p-1pct-slab1-only",
    width: 1920,
    height: 1080,
    activePixels: Math.round(1920 * 1080 * 0.01),
    hasSlab2: false
  });
  const p1080_1pct_s12 = await runGenericWaveSpillCase(device, wavePipes, {
    label: "1080p-1pct-slab12",
    width: 1920,
    height: 1080,
    activePixels: Math.round(1920 * 1080 * 0.01),
    hasSlab2: true
  });
  const p1080_5pct_s12 = await runGenericWaveSpillCase(device, wavePipes, {
    label: "1080p-5pct-slab12",
    width: 1920,
    height: 1080,
    activePixels: Math.round(1920 * 1080 * 0.05),
    hasSlab2: true
  });

  // Strict true-sparse VRAM assertions: << 31.64 MiB RT3 and << 64.3 MiB Direct-64, AND 1 single wave (0 spill)!
  assert.ok(p1080_1pct_s1.poolBytes < legacyRt31080p * 0.2, "1080p Slab1-only must be < 20% of retired RT3");
  assert.ok(p1080_1pct_s12.poolBytes < legacyRt31080p * 0.3, "1080p Slab1+2 must be < 30% of retired RT3");
  assert.ok(p1080_1pct_s12.poolBytes < direct641080p * 0.16, "1080p Slab1+2 must be < 16% of rejected Direct-64");
  assert.equal(p1080_1pct_s1.wavesExecuted, 1, "1080p 1% Slab1-only must finish in 1 wave (0 spill)");
  assert.equal(p1080_1pct_s12.wavesExecuted, 1, "1080p 1% Slab1+2 must finish in 1 wave (0 spill)");
  assert.equal(p1080_5pct_s12.wavesExecuted, 1, "1080p 5% Slab1+2 must finish in 1 wave (0 spill)");
  assert.equal(p1080_1pct_s1.wave0SpilledTiles, 0);
  assert.equal(p1080_1pct_s12.wave0SpilledTiles, 0);
  assert.equal(p1080_5pct_s12.wave0SpilledTiles, 0);

  // 4K (3840x2160 = 129,600 tiles = 8,294,400 px): 100% Slab 1 + 100% Slab 2 (253.125 MiB logical data!)
  // Must stay strictly <= 128 MiB per storage buffer binding AND resolve ALL 8,294,400 pixels losslessly!
  const p4k_100pct = await runGenericWaveSpillCase(device, wavePipes, {
    label: "4k-100pct-slab12-core128",
    width: 3840,
    height: 2160,
    activePixels: 3840 * 2160,
    hasSlab2: true,
    planOptions: { maxStorageBytes: SPARSE_CLOSURE_DEFAULT_MAX_STORAGE_BYTES }
  });
  assert.equal(p4k_100pct.withinCore128MiB, true, "4K Slab1+2 must fit strictly <= 128 MiB Core limit");
  assert.equal(p4k_100pct.verifiedSlab1, 3840 * 2160);
  assert.equal(p4k_100pct.verifiedSlab2, 3840 * 2160);
  assert.ok(p4k_100pct.wavesExecuted >= 2 && p4k_100pct.wavesExecuted <= 8);

  // 4K under tight 16 MiB storage binding cap (proving capability-based scaling!)
  const p4k_tight16 = await runGenericWaveSpillCase(device, wavePipes, {
    label: "4k-100pct-slab12-tight16MiB",
    width: 3840,
    height: 2160,
    activePixels: 3840 * 2160,
    hasSlab2: true,
    planOptions: { maxStorageBytes: 16 * MiB }
  });
  assert.ok(p4k_tight16.poolBytes <= 16 * MiB);
  assert.ok(p4k_tight16.ctrlBytes <= 16 * MiB);
  assert.equal(p4k_tight16.verifiedSlab1, 3840 * 2160);
  assert.equal(p4k_tight16.verifiedSlab2, 3840 * 2160);

  // >65,535 tile viewport (2560x1664 = 66,560 tiles) with 100% 3-bin mixed tiles!
  const pLarge2D = await runGenericWaveSpillCase(device, wavePipes, {
    label: "2560x1664-gt65535-tiles-3bin-mixed",
    width: 2560,
    height: 1664,
    activePixels: 2560 * 1664,
    mixed3Bin: true,
    hasSlab2: true
  });
  assert.ok(pLarge2D.tileCount > 65535);
  assert.equal(pLarge2D.verifiedSlab1, 2560 * 1664);

  return {
    legacyRt31080pMiB: round4(legacyRt31080p / MiB),
    direct641080pMiB: round4((direct641080p + 32400 * 32) / MiB),
    p1080_1pct_s1,
    p1080_1pct_s12,
    p1080_5pct_s12,
    p4k_100pct,
    p4k_tight16,
    pLarge2D
  };
}

/**
 * PART 4: Production `Renderer` End-to-End Frame-1 Verification:
 *   1. Closed state (`!hasExtended` + `surfaceWeatherEnabled=true`) => strictly `0 B` pool, `0 B` RT3.
 *   2. Real 1080p 1% & 5% low-coverage extended scene => true sparse `~8.90 MiB << 31.64 MiB RT3`, 1 wave (0 spill!).
 *   3. `1024x512` Slab-1-only 100% extended => `0 B` Slab 2, Frame 1 resolves ALL 524,288 px across 8 spill waves.
 *   4. `1024x512` 16x8 4-material full-screen Slab 1 + Slab 2 grid (with InlineVbao ON!) =>
 *      sparse 12.5% pool (`~2.25 MiB`) resolves 100% on Frame 1 across 8 spill waves;
 *      Frame 1 vs Frame 2 bit-identical (`maxDiffF1F2 <= 2` LSB dither, ZERO Frame-2 growth!),
 *      plus RGBA8 PNG exports for visual audit (original + 4x crop + heatmap).
 */
async function runProductionFirstFrameTest({
  checkReflectionInput = false,
  disableScheme2B = false,
  enableGi = false,
  localLightCount = 0,
  anisotropy = false,
  mixedCoat = false,
  waterOnly = false,
  denseClosure = false,
  captureOutput = false,
  captureFrameOffset = 0
} = {}) {
  const WIDTH = 1024;
  const HEIGHT = 512;
  const enableMegaLights = localLightCount === 64;
  const errors = [];
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    diagnosticExperiment: { disableScheme2B, closurePoolDense: denseClosure },
    enableVsm: false,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: true },
    globalIllumination: enableGi ? { enabled: true, profile: "performance" } : { enabled: false },
    screenSpaceReflections: { enabled: false },
    autoExposure: false,
    fixedExposure: 1,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  let targetTex = null;
  let target1080 = null;
  try {
    await renderer.initialize({ context });
    const device = renderer.device;
    if (captureOutput || enableGi) {
      const createTexture = device.createTexture;
      device.createTexture = function (descriptor) {
        const copySource = (captureOutput && descriptor.label === "NativeSurface/deferred local direct FP16") ||
          (enableGi && /^Opaque deferred\/half-res GI (diffuse|specular|meta)$/.test(descriptor.label));
        return createTexture.call(this, copySource
          ? { ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC }
          : descriptor);
      };
    }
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
      scene.lights.environment = constantEnvironment(ROOM_SKY);
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun(ROOM_SUN.direction, ROOM_SUN.irradiance);
      // Keep a real scene product behind the full-screen coat wall so RendererCore
      // can establish the GI WorldSceneQuery without changing the captured coat pixels.
      scene.add(boxMesh(new BoxGeometry(), matte(0.45), [-8, -8, -12], [8, 8, -11]));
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

    const wallGeo = makeQuadGeometry("k04-wall", 8, 5);
    let auditClosed, audit1080Low, meta1080Low;
    if (!captureOutput) {
      // 1) Closed state: 0 B closure pool, 0 B RT3 even with surfaceWeatherEnabled=true
      const sceneClosed = makeBaseScene();
      sceneClosed.weather.setInertiaState({ wetness: 1.0, puddleLevel: 0.85, snowAccumulation: 0.3 });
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
      auditClosed = getViewState(renderer, viewClosed)?.surface?.deferredClosurePoolAuditInfo;
      assert.ok(auditClosed, "missing deferredClosurePoolAuditInfo on closed scene");
      assert.equal(auditClosed.enabled, false);
      assert.equal(auditClosed.poolAllocatedBytes, 0);
      assert.equal(auditClosed.slab1Cap, 0);
      assert.equal(auditClosed.slab2Cap, 0);
      assert.equal(auditClosed.fullScreenRt3Bytes, 0);
      viewClosed.dispose();

      // 2) Production 1080p low-coverage (~3% extended hero quad on fast background): proves true sparse 8.90 MiB << 31.64 MiB RT3 & 1 wave!
      target1080 = device.createTexture({
        label: "k04-prod/target-1080p",
        size: [1920, 1080, 1],
        format: "bgra8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
      });
      const cam1080 = new PerspectiveCamera({ aspect: 1920 / 1080, near: 0.1, far: 50 });
      cam1080.fovDegrees = 50;
      cam1080.position.set(0, 0, 2.2);
      cam1080.lookAt({ x: 0, y: 0, z: 0 });
      cam1080.update();
      const scene1080Low = makeBaseScene();
      scene1080Low.add(Mesh.from(wallGeo, fastMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -0.5, 1]));
      const smallExtGeo = makeQuadGeometry("k04-1080-hero", 0.55, 0.35);
      const smallExtMat = new StandardMaterial();
      smallExtMat.diffuse_color.set(0.15, 0.38, 0.16, 1);
      smallExtMat.clearcoat_factor = 0.9;
      smallExtMat.clearcoat_roughness_factor = 0.06;
      smallExtMat.translucency_weight = 0.8;
      smallExtMat.translucency_color.set(0.4, 0.9, 0.25, 1);
      scene1080Low.add(Mesh.from(smallExtGeo, smallExtMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.2, 1]));

      const view1080Low = renderer.createView({
        scene: scene1080Low,
        camera: cam1080,
        target: target1080,
        renderScale: 1.0,
        temporal: false,
        jitter: false,
        fixedExposure: 1.0
      });
      await renderer.prepare(scene1080Low);
      await pumpFrames(renderer, view1080Low, scene1080Low, 1);
      audit1080Low = getViewState(renderer, view1080Low)?.surface?.deferredClosurePoolAuditInfo;
      assert.ok(audit1080Low && audit1080Low.enabled && audit1080Low.closurePool);
      meta1080Low = await readU32Buffer(device, audit1080Low.closurePool, 0, SPARSE_CLOSURE_POOL_META_BYTES);
      assert.ok(
        audit1080Low.poolAllocatedBytes < 10 * MiB,
        `1080p low-coverage production pool (${audit1080Low.poolAllocatedBytes} B) must be < 10 MiB (vs 31.64 MiB RT3)`
      );
      assert.equal(meta1080Low[12], 1, `1080p low-coverage must finish in 1 wave (0 spill), got ${meta1080Low[12]}`);
      assert.ok(meta1080Low[10] > 5_000 && meta1080Low[10] < 200_000, `expected ~1-5% extended px at 1080p, got ${meta1080Low[10]}`);
      view1080Low.dispose();
      target1080.destroy();
      target1080 = null;
    }

    // 3) Slab-1-only full-screen extended scene on Frame 1 (0 B Slab 2! 8 spill waves inside sparse 12.5% pool!)
    const sceneS1 = makeBaseScene();
    const s1Mat = new StandardMaterial();
    s1Mat.diffuse_color.set(0.1, 0.2, 0.45, 1);
    // Keep the base lobe outside the SSSR roughness range for the reflection-input case.
    s1Mat.roughness_factor = checkReflectionInput ? 0.9 : 0.45;
    s1Mat.clearcoat_factor = 1.0;
    s1Mat.clearcoat_roughness_factor = 0.05;
    if (anisotropy) {
      s1Mat.anisotropy_strength = 0.65;
      s1Mat.anisotropy_rotation = Math.PI / 5;
    }
    s1Mat.emissive_factor.set(0.35, 0.15, 0.05, 1);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    if (waterOnly) {
      sceneS1.weather.setInertiaState({ wetness: 1, puddleLevel: 1, snowAccumulation: 0 });
      s1Mat.clearcoat_factor = 0;
      s1Mat.emissive_factor.set(0, 0, 0, 1);
      camera.position.set(0, 2.2, 0.25);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();
      sceneS1.add(Mesh.from(wallGeo, s1Mat, [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]));
    } else if (mixedCoat) {
      const substrate = new StandardMaterial();
      substrate.diffuse_color.set(0.1, 0.2, 0.45, 1);
      substrate.roughness_factor = 0.9;
      sceneS1.add(Mesh.from(wallGeo, substrate, identity));
      const coatingZ = 0.125;
      const pixelSize = 2 * (camera.position.z - coatingZ) * Math.tan(camera.fovDegrees * Math.PI / 360) / HEIGHT;
      const patch = makeQuadGeometry("k04-1pct-coat", 128 * pixelSize, 41 * pixelSize);
      const transform = identity.slice();
      transform[13] = pixelSize / 2;
      transform[14] = coatingZ;
      sceneS1.add(Mesh.from(patch, s1Mat, transform));
    } else {
      sceneS1.add(Mesh.from(wallGeo, s1Mat, identity));
    }
    if (localLightCount > 0) {
      for (let i = 0; i < localLightCount; i++) {
        const light = new PointLight();
        light.position.set(((i % 8) - 3.5) * 0.8, 1.5 + (i % 4) * 0.15, 1.0 + Math.floor(i / 8) * 0.35);
        light.intensity = 8;
        light.distance = 8;
        light.casts_shadow = i < 8;
        sceneS1.add(light);
      }
    }

    const viewS1 = renderer.createView({
      scene: sceneS1,
      camera,
      target: targetTex,
      renderScale: 1.0,
      temporal: false,
      jitter: false,
      fixedExposure: 1.0
    });
    if (checkReflectionInput) {
      renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1, reflectionResolution: "low-rate" });
      if (enableGi) {
        renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
      }
      await renderer.prepare(sceneS1);
      if (enableGi) {
        const giDeadline = performance.now() + 90_000;
        for (;;) {
          const evidence = renderer.globalIlluminationEvidence(sceneS1);
          if (evidence?.worldReady === true && (evidence.surfaceCache?.steps ?? 0) > 0) {
            break;
          }
          assert.ok(performance.now() < giDeadline, `GI producer did not become live: ${JSON.stringify(evidence)}`);
          await pumpFrames(renderer, viewS1, sceneS1, 1);
        }
        // GiRenderer activates only after its 4-frame warmup plus 8-frame crossfade.
        await pumpFrames(renderer, viewS1, sceneS1, 16);
      }
      if (captureFrameOffset > 0) await pumpFrames(renderer, viewS1, sceneS1, captureFrameOffset);
      const observed = new WeakMap();
      const lightingPasses = [];
      const lightingCopies = new Map();
      const halfGiCopies = [];
      let lightingFrameIndex;
      let snapshot;
      const originalPrepare = HybridReflectionsRuntime.prototype.prepare;
      const originalEncode = HybridReflectionsRuntime.prototype.encode;
      const originalSurfaceResolve = NativeSurface.prototype.encodeDeferredResolve;
      NativeSurface.prototype.encodeDeferredResolve = function (encoder, resolve) {
        const beginComputePass = encoder.beginComputePass;
        const owner = this;
        encoder.beginComputePass = function (descriptor) {
          lightingPasses.push(descriptor?.label);
          if (captureOutput && descriptor?.label === "MegaLights/ShadeLitStoch") {
            const source = owner.deferredLighting.lastAuditProducts.megaLightsV2RayReq;
            assert.ok(source);
            const buffer = device.createBuffer({ size: source.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            lightingCopies.set("beforeShade", buffer);
            this.copyBufferToBuffer(source, 0, buffer, 0, buffer.size);
          }
          return beginComputePass.call(this, descriptor);
        };
        try {
          const result = originalSurfaceResolve.call(this, encoder, resolve);
          if (enableGi && halfGiCopies.length === 0 && snapshot?.frameIndex !== undefined) {
            const { halfGiDiff, halfGiSpec, halfGiMeta } = this.deferredLighting.lastAuditProducts;
            for (const [name, texture] of [["diffuse", halfGiDiff], ["specular", halfGiSpec], ["meta", halfGiMeta]]) {
              assert.ok(texture, `active Half-GI missing ${name} output`);
              const bytesPerRow = texture.width * 8;
              const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
              halfGiCopies.push({ name, buffer, pixels: texture.width * texture.height });
              encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
            }
          }
          if (captureOutput && !lightingCopies.has("hdr") && this.preparedState?.width === WIDTH) {
            lightingFrameIndex = resolve?.frameIndex;
            const { hdr, deferredLocalDirect } = this.preparedState;
            for (const [name, texture] of [["hdr", hdr], ["local", deferredLocalDirect]]) {
              if (!texture) continue;
              assert.equal(texture.format, "rgba16float");
              const buffer = device.createBuffer({ size: WIDTH * HEIGHT * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
              lightingCopies.set(name, buffer);
              encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: WIDTH * 8 }, [WIDTH, HEIGHT]);
            }
          }
          return result;
        } finally {
          encoder.beginComputePass = beginComputePass;
        }
      };
      HybridReflectionsRuntime.prototype.prepare = function (input) {
        const accepted = originalPrepare.call(this, input);
        if (accepted) observed.set(this, input);
        return accepted;
      };
      HybridReflectionsRuntime.prototype.encode = function (encoder) {
        const input = observed.get(this);
        if (snapshot || !input?.allowCoat || input.width !== WIDTH || input.height !== HEIGHT) {
          return originalEncode.call(this, encoder);
        }
        const bytes = WIDTH * HEIGHT * SSSR_LOBE_BYTES;
        const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const { rawAndAux, capacity } = this.pending.set;
        const rays = device.createBuffer({
          size: rawAndAux.size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        snapshot = { buffer, rays, frameIndex: input.gbufFrameIndex, tracePixels: capacity.tracePixels, raysCopied: false, traceBoundaryCount: 0 };
        const surfaceTexture = waterOnly ? input.gbufRt2 : input.gbufReflectionLobes;
        assert.ok(surfaceTexture, "SSSR fixture is missing its source texture");
        encoder.copyTextureToBuffer(
          { texture: surfaceTexture },
          { buffer, bytesPerRow: WIDTH * SSSR_LOBE_BYTES },
          [WIDTH, HEIGHT]
        );
        const beginComputePass = encoder.beginComputePass;
        encoder.beginComputePass = function (descriptor) {
          if (descriptor?.label === "Refl/TraceHiz") {
            snapshot.traceBoundaryCount++;
            if (!snapshot.raysCopied) {
              // Only the first boundary belongs to primary Classify. The same-frame
              // secondary continuations also encode Refl/TraceHiz, after rawAndAux
              // has been consumed/aliased as shade + denoise scratch. Their bytes
              // are not primary request records; never overwrite this receipt.
              this.copyBufferToBuffer(rawAndAux, 0, rays, 0, rays.size);
              snapshot.raysCopied = true;
            }
          }
          return beginComputePass.call(this, descriptor);
        };
        try {
          return originalEncode.call(this, encoder);
        } finally {
          encoder.beginComputePass = beginComputePass;
        }
      };
      try {
        await pumpFrames(renderer, viewS1, sceneS1, 1, 1 / 60, !waterOnly);
        assert.ok(snapshot?.raysCopied, "first submitted full-screen coat frame did not reach the production SSSR classify and trace boundary");
        if (enableGi) {
          const halfGi = lightingPasses.indexOf("Opaque deferred/GI half-res resolve");
          assert.ok(halfGi >= 0 && halfGi < lightingPasses.indexOf("Opaque deferred/GI & environment"),
            `Half-GI must execute before environment in the first coat frame: ${lightingPasses.join(", ")}; evidence=${JSON.stringify(renderer.globalIlluminationEvidence(sceneS1))}; stages=${JSON.stringify(renderer.mainFrameGraphEvidence()?.program?.stages ?? [])}`);
        }
        if (enableMegaLights) {
          assert.ok(lightingPasses.some((label) => label.startsWith("MegaLights/")), `MegaLights did not execute: ${lightingPasses.join(", ")}`);
          if (denseClosure || waterOnly) {
            assert.ok(!lightingPasses.includes("NativeSurface/SparseClosureWaveSpill"), `Dense closure unexpectedly spilled: ${lightingPasses.join(", ")}`);
          } else {
            assert.ok(lightingPasses.includes("NativeSurface/SparseClosureWaveSpill"), `MegaLights frame did not execute closure spill: ${lightingPasses.join(", ")}`);
          }
        }
        await snapshot.buffer.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(snapshot.buffer.getMappedRange());
        const packedLobes = captureOutput ? words.slice() : null;
        let authoredCoatPixels = 0;
        let waterCoatPixels = 0;
        let attributesMismatched = 0;
        let anisotropicPixels = 0;
        const expectedParams = 255 | (Math.round(Math.sqrt(0.05) * 255) << 8);
        for (let word = 0; word < words.length; word += 2) {
          if (waterOnly) {
            const flags = words[word + 1];
            if ((flags & (OPAQUE_DEFERRED_FLAG_COAT | OPAQUE_DEFERRED_FLAG_VALID)) === OPAQUE_DEFERRED_FLAG_COAT &&
                (flags >>> OPAQUE_DEFERRED_FRAME_TAG_SHIFT) === (snapshot.frameIndex & OPAQUE_DEFERRED_FRAME_TAG_MASK)) {
              waterCoatPixels++;
            }
            continue;
          }
          const flags = words[word + 1] >>> 24;
          if ((flags & CLOSURE_PIXEL_FLAG_SLAB2) !== 0 && ((words[word + 1] >>> 16) & 0xff) !== 0) {
            anisotropicPixels++;
          }
          if ((flags & CLOSURE_PIXEL_FLAG_COAT) !== 0) {
            authoredCoatPixels++;
            if ((words[word] & 0xffff) !== expectedParams ||
                (flags & CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL) === 0) {
              attributesMismatched++;
            }
          }
        }
        snapshot.buffer.unmap();
        if (anisotropy) assert.equal(anisotropicPixels, WIDTH * HEIGHT);
        await snapshot.rays.mapAsync(GPUMapMode.READ);
        const rayWords = new Uint32Array(snapshot.rays.getMappedRange());
        const packedRays = captureOutput ? new Uint32Array(snapshot.tracePixels * 2) : null;
        let traced = 0;
        let coatRays = 0;
        for (let i = 0; i < snapshot.tracePixels; i++) {
          const aux = rayWords[i * 2 + 1];
          if ((aux & (1 << 8)) !== 0) {
            traced++;
            if ((aux & (1 << 16)) !== 0) coatRays++;
            if (packedRays !== null) packedRays.set(rayWords.subarray(i * 2, i * 2 + 2), i * 2);
          }
        }
        snapshot.rays.unmap();
        assert.equal(errors.length, 0, errors.join("; "));
        if (localLightCount > 0 && !enableMegaLights) {
          assert.ok(lightingPasses.includes("Opaque deferred/local lights & VSM"), lightingPasses.join(", "));
        }
        const summary = {
          localLightCount,
          anisotropy,
          mixedCoat,
          waterOnly,
          frameIndex: snapshot.frameIndex,
          primaryTraceBoundary: 1,
          traceBoundaryCount: snapshot.traceBoundaryCount,
          lightingFrameIndex,
          disableScheme2B,
          authoredCoatPixels,
          waterCoatPixels,
          anisotropicPixels,
          attributesMismatched,
          expectedPixels: waterOnly ? 0 : mixedCoat ? 128 * 41 : WIDTH * HEIGHT,
          traced,
          coatRays,
          expectedCoatRays: mixedCoat ? null : snapshot.tracePixels,
          lightingPasses,
          closurePlan: getViewState(renderer, viewS1)?.surface?.deferredClosurePoolAuditInfo?.plan
        };
        const auditPool = getViewState(renderer, viewS1)?.surface?.deferredClosurePoolAuditInfo?.closurePool;
        if (waterOnly) assert.equal(auditPool, null, "pure water must allocate zero Slab storage");
        const meta = auditPool ? await readU32Buffer(device, auditPool, 0, SPARSE_CLOSURE_POOL_META_BYTES) : null;
        summary.closures = meta ? { slab1: meta[10], slab2: meta[11], waves: meta[12] } : { slab1: 0, slab2: 0, waves: 0 };
        const rayReqBuffer = getViewState(renderer, viewS1)?.surface?.lastProducts?.deferredLightingAudit?.megaLightsV2RayReq;
        if (enableMegaLights) {
          assert.ok(rayReqBuffer, "MegaLights request buffer is missing");
          assert.equal(rayReqBuffer.size, Math.ceil(WIDTH / 2) * Math.ceil(HEIGHT / 2) * 16);
          device.pushErrorScope("validation");
          let rayReqWords;
          try {
            rayReqWords = await readU32Buffer(device, rayReqBuffer, 0, rayReqBuffer.size);
          } finally {
            const validation = await device.popErrorScope();
            assert.ok(!validation, validation?.message);
          }
          let nonzero = 0;
          let stochastic = 0;
          let shaded = 0;
          for (let i = 0; i < rayReqWords.length; i += 4) {
            if (rayReqWords[i] !== 0 || rayReqWords[i + 1] !== 0 || rayReqWords[i + 2] !== 0 || rayReqWords[i + 3] !== 0) nonzero++;
            if ((rayReqWords[i + 1] & MEGALIGHTS_V2_REQ_FLAGS.hasStoch) !== 0) stochastic++;
            if (rayReqWords[i + 2] !== 0 || rayReqWords[i + 3] !== 0) shaded++;
          }
          summary.rayReq = { nonzero, stochastic, shaded, words: rayReqWords.length };
          if (captureOutput) summary.rayReqWords = rayReqWords;
        }
        if (captureOutput) {
          summary.outputRgba = (await readTargetRgba8(device, targetTex)).rgba;
          summary.packedLobes = packedLobes;
          summary.packedRays = packedRays;
          for (const [name, buffer] of lightingCopies) {
            await buffer.mapAsync(GPUMapMode.READ);
            const data = buffer.getMappedRange().slice(0);
            summary[name] = name === "beforeShade" ? new Uint32Array(data) : new Uint16Array(data);
            buffer.unmap();
          }
        }
        if (enableGi) {
          const products = [];
          for (const { name, buffer, pixels } of halfGiCopies) {
            await buffer.mapAsync(GPUMapMode.READ);
            const data = new Uint32Array(buffer.getMappedRange());
            let nonzeroPixels = 0;
            for (let i = 0; i < data.length; i += 2) {
              if (name === "meta" ? (data[i] | data[i + 1]) !== 0 : (data[i] | (data[i + 1] & 0xffff)) !== 0) nonzeroPixels++;
            }
            buffer.unmap();
            assert.ok(nonzeroPixels > 0, `Half-GI ${name} is empty`);
            products.push({ name, pixels, nonzeroPixels });
          }
          assert.equal(products.length, 3);
          summary.halfGiProducts = products;
        }
        const expectedRays = waterOnly ? waterCoatPixels > 0 && coatRays > 0 : mixedCoat
          ? coatRays >= 64 * 20 && coatRays <= 64 * 21
          : coatRays === summary.expectedCoatRays;
        if (authoredCoatPixels !== summary.expectedPixels || attributesMismatched !== 0 || !expectedRays || (!waterOnly && traced !== coatRays)) {
          const error = new Error(
            `SSSR frame ${summary.frameIndex} publishes ${authoredCoatPixels}/${summary.expectedPixels} authored coat pixels (${attributesMismatched} mismatched) ` +
            `and classifies ${coatRays}/${summary.expectedCoatRays} coat rays (${traced} total rays)`
          );
          error.oracleSummary = summary;
          throw error;
        }
        return summary;
      } finally {
        HybridReflectionsRuntime.prototype.prepare = originalPrepare;
        HybridReflectionsRuntime.prototype.encode = originalEncode;
        NativeSurface.prototype.encodeDeferredResolve = originalSurfaceResolve;
        for (const buffer of lightingCopies.values()) buffer.destroy();
        for (const { buffer } of halfGiCopies) buffer.destroy();
        snapshot?.buffer.destroy();
        snapshot?.rays.destroy();
        viewS1.dispose();
      }
    }
    await renderer.prepare(sceneS1);
    await pumpFrames(renderer, viewS1, sceneS1, 1);
    const auditS1 = getViewState(renderer, viewS1)?.surface?.deferredClosurePoolAuditInfo;
    assert.ok(auditS1 && auditS1.enabled && auditS1.closurePool);
    assert.ok(auditS1.slab1Cap < WIDTH * HEIGHT, "Slab 1 cap must be truly sparse, not full-screen");
    assert.equal(auditS1.slab2Cap, 0, "Slab 2 must be 0 B when no Slab 2 material exists");
    const s1Meta = await readU32Buffer(device, auditS1.closurePool, 0, SPARSE_CLOSURE_POOL_META_BYTES);
    assert.equal(
      s1Meta[10],
      WIDTH * HEIGHT,
      `Frame 1 full-screen Slab 1 must cover all ${WIDTH * HEIGHT} px via wave spill, got ${s1Meta[10]}`
    );
    assert.ok(s1Meta[12] >= 2 && s1Meta[12] <= 8, `Expected multi-wave execution on full-screen S1, got ${s1Meta[12]}`);
    viewS1.dispose();

    // 4) Full-screen Slab 1 + Slab 2 + Multi-Material Mixed-Tile Grid on Frame 1 vs Frame 2 (ZERO Frame-2 growth!)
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
    assert.ok(auditF1.slab1Cap < WIDTH * HEIGHT, "Grid pool must stay sparse (not full-screen)");
    const f1Meta = await readU32Buffer(device, auditF1.closurePool, 0, SPARSE_CLOSURE_POOL_META_BYTES);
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

    // Render Frame 2 of identical static scene -> MUST match Frame 1 (proving zero Frame-2 growth!)
    await pumpFrames(renderer, viewGridExt, sceneGridExt, 1);
    const f2Meta = await readU32Buffer(device, auditF1.closurePool, 0, SPARSE_CLOSURE_POOL_META_BYTES);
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

    // Frame 1 MUST cover > 95% of 524,288 pixels AND > 45% Slab 2 across real same-frame spill waves!
    assert.ok(f1Meta[10] > 490_000, `Frame 1 total_s1=${f1Meta[10]} expected > 490000 (>93% of 524288)`);
    assert.ok(f1Meta[11] > 235_000, `Frame 1 total_s2=${f1Meta[11]} expected > 235000 (>45% of 524288)`);
    assert.ok(f1Meta[12] >= 2 && f1Meta[12] <= 8, `Expected multi-wave execution on full-screen grid, got ${f1Meta[12]}`);
    assert.equal(f1Meta[10], f2Meta[10], `Frame 1 vs Frame 2 total_s1 drifted: ${f1Meta[10]} vs ${f2Meta[10]}`);
    assert.equal(f1Meta[11], f2Meta[11], `Frame 1 vs Frame 2 total_s2 drifted: ${f1Meta[11]} vs ${f2Meta[11]}`);
    assert.ok(maxDiffF1F2 <= 2, `Frame 1 vs Frame 2 max RGB diff=${maxDiffF1F2} (expected <= 2 LSB dither, 0 dropped extended tiles)`);
    assert.ok(meanDiffExtVsFast > 15, `Extended Frame 1 vs Fast control mean diff too small: ${meanDiffExtVsFast}`);
    assert.ok(changedPixelsExtVsFast > 200_000, `Expected >200k visibly extended pixels on Frame 1, got ${changedPixelsExtVsFast}`);

    viewGridExt.dispose();
    assert.equal(errors.length, 0, `uncaptured WebGPU errors: ${errors.join("; ")}`);

    return {
      viewport: [WIDTH, HEIGHT],
      closedPoolBytes: auditClosed.poolAllocatedBytes,
      prod1080LowCoverage: {
        poolAllocatedBytes: audit1080Low.poolAllocatedBytes,
        poolMiB: round4(audit1080Low.poolAllocatedBytes / MiB),
        slab1Cap: audit1080Low.slab1Cap,
        slab2Cap: audit1080Low.slab2Cap,
        committedSlab1: meta1080Low[10],
        committedSlab2: meta1080Low[11],
        wavesExecuted: meta1080Low[12]
      },
      slab1OnlySlab2Cap: auditS1.slab2Cap,
      slab1OnlyPoolBytes: auditS1.poolAllocatedBytes,
      slab1OnlyFrame1Committed: s1Meta[10],
      slab1OnlyWaves: s1Meta[12],
      gridPoolBytes: auditF1.poolAllocatedBytes,
      gridPoolMiB: round4(auditF1.poolAllocatedBytes / MiB),
      gridSlab1Cap: auditF1.slab1Cap,
      gridSlab2Cap: auditF1.slab2Cap,
      gridFrame1CommittedSlab1: f1Meta[10],
      gridFrame1CommittedSlab2: f1Meta[11],
      gridFrame1Waves: f1Meta[12],
      gridFrame2CommittedSlab1: f2Meta[10],
      gridFrame2CommittedSlab2: f2Meta[11],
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
    target1080?.destroy();
    targetTex?.destroy();
    renderer.destroy();
  }
}

async function checkWaterCoatIdentity(device) {
  const output = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const plan = planSparseTileClosurePool(8, 8, true, true);
  const pool = device.createBuffer({
    size: plan.totalBytes,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true
  });
  const words = new Uint32Array(pool.getMappedRange());
  words.set(sparseClosurePoolMetaWords(plan));
  words.set([5, 0, 0, CLOSURE_TILE_FLAG_COAT | CLOSURE_TILE_FLAG_SLAB2, 4, 0, 0, 0], SPARSE_CLOSURE_POOL_META_WORDS);
  // +X coat normal, 204/255 weight, sqrt(roughness) = 51/255. Base normal is +Z.
  words.set([0, 204 | (51 << 8), 0x7ffe | (CLOSURE_PIXEL_FLAG_COAT << 24), 0], plan.slab1WordBase);
  words.set([
    0, 204 | (51 << 8), (CLOSURE_PIXEL_FLAG_COAT | CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL | CLOSURE_PIXEL_FLAG_SLAB2) << 24, 0
  ], plan.slab1WordBase + SPARSE_CLOSURE_SLAB_WORDS);
  // +Y tangent and 153/255 strength.
  words.set([153 << 24, 0xfe7f, 0, 0], plan.slab2WordBase);
  pool.unmap();
  const lobes = device.createTexture({
    size: [3, 1], format: SSSR_LOBE_FORMAT,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
  });
  device.queue.writeTexture({ texture: lobes }, new Uint32Array([
    (0x7ffe << 16) | (51 << 8) | 204, CLOSURE_PIXEL_FLAG_COAT << 24,
    0, 0,
    (51 << 8) | 204, ((CLOSURE_PIXEL_FLAG_COAT | CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL | CLOSURE_PIXEL_FLAG_SLAB2) << 24) | (153 << 16) | 0xfe7f
  ]), { bytesPerRow: 3 * SSSR_LOBE_BYTES }, [3, 1]);
  try {
    const module = device.createShaderModule({ code: `
${LIGHTING_BRDF_TYPES_WGSL}
${DEFERRED_PACK_MRT_WGSL.replace(SPARSE_CLOSURE_POOL_CODEC_WGSL, "")}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
@group(0) @binding(0) var<storage, read_write> output: array<vec4u>;
@group(0) @binding(1) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(2) var reflection_lobes: texture_2d<u32>;

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let normal = vec3f(0.0, 0.0, 1.0);
  let coats = array<f32, 9>(0.0, 0.0, 0.8, -0.1, -0.3, -0.6, -0.9, 0.8, 0.8);
  var material: StandardMaterial;
  material.f82Tint = vec3f(1.0);
  material.coatTint = vec3f(1.0);
  material.coatNormal = normal;
  material.coatFactor = coats[id.x];
  let packed = deferred_pack_mrt(vec2u(0u), material, normal, normal, vec3f(0.0), 1.0, 0u, false, 17u, 0u);
  let fast = deferred_pack_mrt_fast_coat(
    vec2u(0u), vec3f(0.0), vec3f(0.0), 0.0, 0.0, normal, normal, 0u, false, 17u, 0u,
    max(-material.coatFactor, 0.0),
  );
  // Zero is the cleared RT2 value. The authored sample deliberately supplies no Slab payload to the consumer.
  let f = select(packed.rt2.y, 0u, id.x == 0u);
  let fast_ok = id.x < 3u || id.x >= 7u || (fast.rt2.y == f && !packed.has_slab1);
  let slab_ok = packed.has_slab1 == (id.x == 2u || id.x >= 7u);
  let pixel = vec2u(select(select(1u, 0u, id.x == 7u), 2u, id.x == 8u), 0u);
  let coat = sssr_read_coat_lobe(pixel, f, normal);
  let normal_ok = dot(coat.normal, select(normal, vec3f(1.0, 0.0, 0.0), id.x == 7u)) > 0.999;
  let aniso = sssr_read_anisotropy(pixel);
  let aniso_ok = select(aniso.strength == 0.0,
    abs(aniso.strength - 0.6) < 1.0e-6 && dot(aniso.tangent, vec3f(0.0, 1.0, 0.0)) > 0.999,
    id.x == 8u);
  let slab1 = closure_pool_load_slab1(pixel);
  let slab2 = closure_pool_load_slab2(slab1);
  let equals_slab = !slab1.valid || (
    coat.weight == closure_slab1_coat_weight(slab1) &&
    coat.roughness == closure_slab1_coat_roughness(slab1) &&
    all(coat.normal == closure_slab1_coat_normal(slab1, normal)) &&
    aniso.strength == closure_slab2_anisotropy_strength(slab2) &&
    all(aniso.tangent == closure_slab2_aniso_tangent(slab2, vec3f(0.0)))
  );
  output[id.x] = vec4u(
    select(4u, u32(deferred_is_valid_pixel(f, 17u)) + 2u * u32(coat.pending),
      fast_ok && slab_ok && normal_ok && aniso_ok && equals_slab),
    u32(deferred_is_valid_pixel(f, 16u)),
    u32(round(coat.weight * 1000.0)),
    u32(round(coat.roughness * 1000.0)),
  );
}
` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: output } },
        { binding: 1, resource: { buffer: pool } },
        { binding: 2, resource: lobes.createView() }
      ]
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(9);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const words = await readU32Buffer(device, output, 0, output.size);
    assert.deepEqual(Array.from(words), [
      0, 0, 0, 1000,
      1, 0, 0, 1000,
      3, 0, 0, 1000,
      1, 0, 280, 140,
      1, 0, 560, 85,
      1, 0, 820, 45,
      1, 0, 1000, 20,
      1, 0, 800, 40,
      1, 0, 800, 40,
    ], "RT2 must distinguish all four water levels from missing authored coat and reject stale frame tags");
    return { checkedCases: 9, staleTagsAccepted: 0 };
  } finally {
    output.destroy();
    pool.destroy();
    lobes.destroy();
  }
}

export async function runSparseClosureK04ReflectionInputGpuOracle() {
  const scheme2b = await runProductionFirstFrameTest({ checkReflectionInput: true });
  const compute = await runProductionFirstFrameTest({ checkReflectionInput: true, disableScheme2B: true });
  return { scheme2b, compute };
}

export async function runSparseClosureK04HalfGiInputGpuOracle() {
  return runProductionFirstFrameTest({ checkReflectionInput: true, enableGi: true });
}

export async function runSparseClosureK04MegaLightsWaveGpuOracle() {
  return runProductionFirstFrameTest({ checkReflectionInput: true, localLightCount: 64 });
}

function comparePackedPixels(sparse, dense, wordsPerRecord) {
  assert.ok(sparse && dense && sparse.length === dense.length);
  let different = 0;
  let sparseZero = 0;
  let denseZero = 0;
  const examples = [];
  for (let i = 0; i < sparse.length; i += wordsPerRecord) {
    const a = sparse.subarray(i, i + wordsPerRecord);
    const b = dense.subarray(i, i + wordsPerRecord);
    if (a.every((word, index) => word === b[index])) continue;
    different++;
    if (a.every((word) => word === 0)) sparseZero++;
    if (b.every((word) => word === 0)) denseZero++;
    if (examples.length < 6) examples.push({ index: i / wordsPerRecord, sparse: Array.from(a), dense: Array.from(b) });
  }
  return { different, sparseZero, denseZero, examples };
}

async function compareProductionClosurePlans(options) {
  const input = { checkReflectionInput: true, captureOutput: true, ...options };
  const sparse = await runProductionFirstFrameTest(input);
  const dense = await runProductionFirstFrameTest({ ...input, denseClosure: true });
  const sparseRgba = sparse.outputRgba;
  const denseRgba = dense.outputRgba;
  assert.ok(sparseRgba instanceof Uint8Array && denseRgba instanceof Uint8Array);
  assert.equal(sparseRgba.length, denseRgba.length);
  let maxDiff = 0;
  let sumDiff = 0;
  let changedPixels = 0;
  for (let i = 0; i < sparseRgba.length; i += 4) {
    const diff = Math.max(
      Math.abs(sparseRgba[i] - denseRgba[i]),
      Math.abs(sparseRgba[i + 1] - denseRgba[i + 1]),
      Math.abs(sparseRgba[i + 2] - denseRgba[i + 2])
    );
    maxDiff = Math.max(maxDiff, diff);
    sumDiff += diff;
    if (diff > 2) changedPixels++;
  }
  const pixels = sparseRgba.length / 4;
  assert.equal(sparse.frameIndex, dense.frameIndex);
  assert.equal(sparse.lightingFrameIndex, dense.lightingFrameIndex);
  const boundaries = {};
  if (options.waterOnly) {
    assert.equal(sparse.closures.waves, 0);
  } else if (options.mixedCoat) {
    assert.equal(sparse.closures.waves, 1, "1% coated coverage must fit in Wave 0");
  } else {
    assert.ok(sparse.closures.waves > 1, "sparse reference must execute a tail wave");
  }
  assert.equal(dense.closures.waves, options.waterOnly ? 0 : 1);
  assert.equal(sparse.closures.slab1, dense.closures.slab1);
  assert.equal(sparse.closures.slab2, dense.closures.slab2);
  const products = ["hdr", ...(options.localLightCount > 0 ? ["local"] : [])];
  if (options.localLightCount === 64) products.push("beforeShade", "rayReqWords");
  for (const name of products) {
    boundaries[name] = comparePackedPixels(sparse[name], dense[name], 4);
    delete sparse[name];
    delete dense[name];
  }
  for (const name of ["packedLobes", "packedRays"]) {
    boundaries[name] = comparePackedPixels(sparse[name], dense[name], 2);
    delete sparse[name];
    delete dense[name];
  }
  delete sparse.outputRgba;
  delete dense.outputRgba;
  const result = {
    sparse,
    dense,
    boundaries,
    parity: { maxDiff, meanDiff: sumDiff / pixels, changedPixels, pixels }
  };
  if (maxDiff > 2 || Object.values(boundaries).some((boundary) => boundary.different !== 0)) {
    const error = new Error(`Sparse spill differs from dense closure: maxDiff=${maxDiff}, meanDiff=${sumDiff / pixels}, changedPixels=${changedPixels}`);
    error.oracleSummary = result;
    throw error;
  }
  return result;
}

export async function runSparseClosureK04MegaLightsDenseParityGpuOracle() {
  return compareProductionClosurePlans({ localLightCount: 64 });
}

export async function runSparseClosureK04MegaLightsAnisoGpuOracle() {
  return compareProductionClosurePlans({ localLightCount: 64, anisotropy: true, captureFrameOffset: 1 });
}

export async function runSparseClosureK04ClosureDenseParityGpuOracle() {
  return compareProductionClosurePlans({ localLightCount: 8, anisotropy: true });
}

export async function runSparseClosureK04MixedCoatGpuOracle() {
  const direct = await compareProductionClosurePlans({ localLightCount: 8, mixedCoat: true });
  const megaLights = await compareProductionClosurePlans({ localLightCount: 64, mixedCoat: true });
  return { direct, megaLights };
}

export async function runSparseClosureK04WaterCoatGpuOracle() {
  const direct = await compareProductionClosurePlans({ localLightCount: 8, waterOnly: true });
  const megaLights = await compareProductionClosurePlans({ localLightCount: 64, waterOnly: true });
  return { direct, megaLights };
}

export async function runSparseClosureK04GpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  assert.ok(adapter, "WebGPU adapter unavailable");
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBuffersPerShaderStage: Math.min(16, adapter.limits.maxStorageBuffersPerShaderStage)
    }
  });
  const errors = [];
  device.addEventListener("uncapturederror", (ev) => errors.push(String(ev.error?.message ?? ev)));
  try {
    const waterCoatIdentity = await checkWaterCoatIdentity(device);
    const wavePipes = await createWavePipelines(device);
    const labDenseParity = await runLabDenseParity(device, wavePipes);
    const cliffSweep = await runK04CliffBoundarySweep(device, wavePipes);
    const sparseAnd4kReceipts = await run1080pAnd4kReceipts(device, wavePipes);
    assert.equal(errors.length, 0, `uncaptured WebGPU errors in lab suites: ${errors.join("; ")}`);
    device.destroy();

    const productionFirstFrame = await runProductionFirstFrameTest();
    return {
      status: "PASS",
      waterCoatIdentity,
      labDenseParity,
      cliffSweep,
      sparseAnd4kReceipts,
      productionFirstFrame
    };
  } catch (err) {
    device.destroy();
    throw err;
  }
}
