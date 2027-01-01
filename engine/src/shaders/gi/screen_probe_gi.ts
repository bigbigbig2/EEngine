import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { giWorldEnvironmentAtlasWgsl, giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { WRF_EXACT_RESIDUAL_WGSL, WRF_FIELD_TOTAL_OFFSET, WRF_COMMON_WGSL, wrfDdaHelpersWgsl } from "./world_radiance_field.js";

/**
 * Unified Screen-Space Radiance Probe GI (`ScreenProbeGi`).
 *
 * Replaces the 15-pass, 3,400-line multi-cascade CWBVH-8 SRC-GI stack with 4 clean compute passes
 * (ZERO software BVH triangle tracing per frame, ZERO static-camera freeze cheats):
 *   1. `screen_probe_place`      : Surface-anchored 16x16 probe placement (depth-median anti-Lego selection)
 *   2. `screen_probe_trace`      : Fused history reproject + Hi-Z near-field screen trace + seamless 3-cascade
 *                                  WRF occupancy-mip DDA (64 dirs on F0/disocclusion, 32 coherent full-warp
 *                                  dirs/probe steady/motion -> full 64-dir refresh every 2 frames!)
 *   3. `screen_probe_project_sh` : 5-tap coplanar directional gather + half-LDS 8x8 reduction to SH-L1
 *                                  (local bounce SH0/SH1 + 0-frame sky env SH0/SH1 + octFiltered)
 *   4. `screen_probe_atrous_sh`  : 2-pass coplanar bilateral SH-L1 wavelet filter (step 1, 2)
 *
 * Produces the exact consumer ABI consumed by `OpaqueDeferredLightingPass` and rough reflections.
 */

export const SCREEN_PROBE_TILE_SIZE = 16;
export const SCREEN_PROBE_OCT_SIZE = 8;
export const SCREEN_PROBE_GEOMETRY_BYTES = 32;
export const SCREEN_PROBE_PARAMS_BYTES = 160;

export interface ScreenProbeGridDims {
  readonly probeW: number;
  readonly probeH: number;
  readonly probeCount: number;
}

export function computeScreenProbeGridDims(width: number, height: number): ScreenProbeGridDims {
  const probeW = Math.max(1, Math.ceil(width / SCREEN_PROBE_TILE_SIZE));
  const probeH = Math.max(1, Math.ceil(height / SCREEN_PROBE_TILE_SIZE));
  return {
    probeW,
    probeH,
    probeCount: probeW * probeH,
  };
}

const SCREEN_PROBE_COMMON_WGSL = /* wgsl */ `
struct ScreenProbeParams {
  prevViewProj: mat4x4f,
  dims: vec4u,         // x=width, y=height, z=probeW, w=probeH
  flags: vec4u,        // x=frameIndex, y=maxHzbMip, z=lightingResponse, w=resetHistory
  exposureCtrl: vec4f, // x=preExposure, y=prevPreExposure, z=f32(gbufFrameIndex), w=f32(hasGbufRt2)
  cameraWorld: vec4f,  // xyz=cameraPos, w=unused
  layoutCtrl: vec4u,   // x=paddedRowVec4s (256B aligned), y=unused, z=unused, w=unused
}

struct ScreenProbeGeometry {
  positionDepth: vec4f, // xyz=worldPos, w=linearViewDepth
  normalValid: vec4f,   // xyz=worldNormal, w=valid (>0.5 valid surface)
}

fn sp_oct_encode(nIn: vec3f) -> vec2f {
  let n = normalize(nIn);
  let invL1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1.0e-8);
  var p = n.xy * invL1;
  if (n.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn sp_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if (v.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn sp_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= -0.05);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn sp_hemi_oct_decode(e: vec2f) -> vec3f {
  let p = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  let v = vec3f(p.x, p.y, max(1.0 - abs(p.x) - abs(p.y), 0.0));
  return normalize(v);
}

const SP_OCT_INVALID: u32 = 0xffffffffu;

fn sp_pack_rgb9e5(rgbIn: vec3f) -> u32 {
  let rgb = clamp(max(rgbIn, vec3f(0.0)), vec3f(0.0), vec3f(65408.0));
  let maxC = max(rgb.r, max(rgb.g, rgb.b));
  if (!(maxC > 1.0e-7)) {
    return 0u;
  }
  let expShared = u32(clamp(i32((bitcast<u32>(maxC) >> 23u) & 0xffu) - 111, 0, 31));
  let invDenom = bitcast<f32>((151u - expShared) << 23u);
  var r = u32(fma(rgb.r, invDenom, 0.5));
  var g = u32(fma(rgb.g, invDenom, 0.5));
  var b = u32(fma(rgb.b, invDenom, 0.5));
  var e = expShared;
  if (r > 511u || g > 511u || b > 511u) {
    if (e < 31u) {
      e += 1u;
      r = min(r >> 1u, 511u);
      g = min(g >> 1u, 511u);
      b = min(b >> 1u, 511u);
    } else {
      r = min(r, 511u);
      g = min(g, 511u);
      b = min(b, 511u);
    }
  }
  return r | (g << 9u) | (b << 18u) | (e << 27u);
}

fn sp_unpack_rgb9e5(p: u32) -> vec3f {
  if (p == 0u || p == SP_OCT_INVALID) {
    return vec3f(0.0);
  }
  let e = (p >> 27u) & 31u;
  let scale = bitcast<f32>((e + 103u) << 23u);
  return vec3f(f32(p & 511u), f32((p >> 9u) & 511u), f32((p >> 18u) & 511u)) * scale;
}

fn sp_pack_oct_cell(rad: vec3f, sky: f32, nearV: f32, conf: f32, extraW: f32) -> vec2u {
  return vec2u(
    sp_pack_rgb9e5(rad),
    pack4x8unorm(vec4f(clamp(sky, 0.0, 1.0), clamp(nearV, 0.0, 1.0), clamp(conf, 0.0, 1.0), clamp(extraW, 0.0, 1.0)))
  );
}

fn sp_pack_sh0(shR: vec4f, shG: vec4f) -> vec4u {
  let r = clamp(shR, vec4f(-65000.0), vec4f(65000.0));
  let g = clamp(shG, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(r.xy),
    pack2x16float(r.zw),
    pack2x16float(g.xy),
    pack2x16float(g.zw)
  );
}

fn sp_pack_sh1(shB: vec4f, skyVis: f32, confidence: f32, reactivity: f32, historyNorm: f32) -> vec4u {
  let b = clamp(shB, vec4f(-65000.0), vec4f(65000.0));
  return vec4u(
    pack2x16float(b.xy),
    pack2x16float(b.zw),
    pack2x16float(vec2f(clamp(skyVis, 0.0, 1.0), clamp(confidence, 0.0, 1.0))),
    pack2x16float(vec2f(clamp(reactivity, 0.0, 1.0), clamp(historyNorm, 0.0, 1.0)))
  );
}
`;

/** Pass 1: Surface-anchored placement for the 16x16 screen probe grid. */
export function screenProbePlaceWgsl(): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera: CommandEncoder;
@group(0) @binding(2) var sp_depth: texture_depth_2d;
@group(0) @binding(3) var sp_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> out_probes: array<ScreenProbeGeometry>;
@group(0) @binding(5) var out_meta: texture_storage_2d<rgba16float, write>;

fn sp_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(sp_depth, vec2i(pL), 0);
  let dR = textureLoad(sp_depth, vec2i(pR), 0);
  let dU = textureLoad(sp_depth, vec2i(pU), 0);
  let dD = textureLoad(sp_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = sp_camera.view_projection_matrix_inverse;
  var dx = vec3f(0.0);
  if (useR && dR > 0.0) {
    dx = deferred_reconstruct_position(pR, extent, dR, invVp) - centerPos;
  } else if (dL > 0.0) {
    dx = centerPos - deferred_reconstruct_position(pL, extent, dL, invVp);
  }
  var dy = vec3f(0.0);
  if (useD && dD > 0.0) {
    dy = deferred_reconstruct_position(pD, extent, dD, invVp) - centerPos;
  } else if (dU > 0.0) {
    dy = centerPos - deferred_reconstruct_position(pU, extent, dU, invVp);
  }
  let nRaw = cross(dy, dx);
  let len2 = dot(nRaw, nRaw);
  if (len2 > 1.0e-12) {
    return nRaw * inverseSqrt(len2);
  }
  return vec3f(0.0, 1.0, 0.0);
}

fn sp_read_surface_pixel(pixel: vec2u, extent: vec2u) -> ScreenProbeGeometry {
  var invalid: ScreenProbeGeometry;
  if (any(pixel >= extent)) {
    return invalid;
  }
  let z = textureLoad(sp_depth, vec2i(pixel), 0);
  if (!(z > 0.0 && z <= 1.0)) {
    return invalid;
  }
  let pos = deferred_reconstruct_position(pixel, extent, z, sp_camera.view_projection_matrix_inverse);
  let viewDepth = -(sp_camera.view_matrix * vec4f(pos, 1.0)).z;
  if (!all(pos == pos) || !(viewDepth > 0.0 && viewDepth < 1.0e9)) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  let hasRt2 = sp_params.exposureCtrl.w > 0.5;
  let gbufFrame = u32(sp_params.exposureCtrl.z);
  if (hasRt2) {
    let rt2 = textureLoad(sp_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gbufFrame)) {
      geomN = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = sp_depth_normal_fallback(pixel, extent, pos, z);
  }
  let toCam = sp_camera.view_matrix_inverse[3].xyz - pos;
  let toCamLen2 = dot(toCam, toCam);
  let n = normalize(select(geomN, -geomN, toCamLen2 > 1.0e-8 && dot(geomN, toCam) < -0.04 * sqrt(toCamLen2)));
  return ScreenProbeGeometry(vec4f(pos, viewDepth), vec4f(n, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn screen_probe_place(@builtin(global_invocation_id) gid: vec3u) {
  let probeDims = sp_params.dims.zw;
  if (any(gid.xy >= probeDims)) {
    return;
  }
  let dims = sp_params.dims.xy;
  let basePx = gid.xy * ${SCREEN_PROBE_TILE_SIZE}u;
  let offs = array<vec2u, 5>(
    vec2u(8u, 8u),
    vec2u(4u, 4u),
    vec2u(12u, 4u),
    vec2u(4u, 12u),
    vec2u(12u, 12u)
  );
  // Scalar depth median selection: inspect ONLY the 5 scalar reverse-Z depths first (0 spills,
  // 5x fewer mat4 unprojects & G-Buffer loads), then reconstruct surface geometry once for the winner.
  var candZ: array<f32, 5>;
  var zSum = 0.0;
  var validCnt = 0u;
  var singleIdx = 0u;
  for (var k = 0u; k < 5u; k++) {
    let candPx = min(basePx + offs[k], dims - vec2u(1u));
    let z = textureLoad(sp_depth, vec2i(candPx), 0);
    if (z > 0.0 && z <= 1.0) {
      candZ[k] = z;
      zSum += z;
      validCnt += 1u;
      singleIdx = k;
    } else {
      candZ[k] = -1.0;
    }
  }
  var chosen: ScreenProbeGeometry;
  if (validCnt == 1u) {
    let winPx = min(basePx + offs[singleIdx], dims - vec2u(1u));
    chosen = sp_read_surface_pixel(winPx, dims);
  } else if (validCnt > 1u) {
    let zMean = zSum / f32(validCnt);
    var bestIdx = singleIdx;
    var bestErr = 1.0e30;
    for (var k = 0u; k < 5u; k++) {
      let z = candZ[k];
      if (z > 0.0) {
        let err = abs(z - zMean);
        if (err < bestErr) {
          bestErr = err;
          bestIdx = k;
        }
      }
    }
    let winPx = min(basePx + offs[bestIdx], dims - vec2u(1u));
    chosen = sp_read_surface_pixel(winPx, dims);
  }
  let pIdx = gid.y * probeDims.x + gid.x;
  out_probes[pIdx] = chosen;
  if (chosen.normalValid.w > 0.5) {
    let octN = sp_oct_encode(chosen.normalValid.xyz);
    textureStore(out_meta, vec2i(gid.xy), vec4f(octN, chosen.positionDepth.w, 1.0));
  } else {
    textureStore(out_meta, vec2i(gid.xy), vec4f(0.0));
  }
}
`;
}

/**
 * Pass 2a: Ultra-lean (~22 VGPR, 100% occupancy) History Reprojection + Active-Probe Compaction.
 * Uses merged 8 B/cell `oct_buf` (rgb9e5 + sky/near/conf/passW — deletes separate `nearBuf`, -4.18 MB VRAM!).
 * Storage buffers: 5 (<= 8 WebGPU Core limit).
 */
export function screenProbeReprojectCompactWgsl(): string {
  return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var prev_meta_tex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> prev_oct_buf: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> out_oct_buf: array<vec2u>;
@group(0) @binding(5) var<storage, read_write> active_probes: array<u32>;
@group(0) @binding(6) var<storage, read_write> active_args: array<atomic<u32>>;

var<workgroup> wg_hist_pc: array<u32, 4>;
var<workgroup> wg_hist_w: array<f32, 4>;
var<workgroup> wg_hist_snap: u32;
var<workgroup> wg_hist_any: u32;
var<workgroup> wg_any_trace: atomic<u32>;

@compute @workgroup_size(8, 8, 1)
fn screen_probe_reproject_compact(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u
) {
  let probeDims = sp_params.dims.zw;
  let inBounds = all(wgId.xy < probeDims);
  let pCoord = wgId.xy;
  let lid = localId.y * 8u + localId.x;
  let probeIdx = select(0u, pCoord.y * probeDims.x + pCoord.x, inBounds);
  let cellIdx = probeIdx * 64u + lid;

  let probe = sp_probes[probeIdx];
  let probeValid = inBounds && probe.normalValid.w > 0.5;
  let p0 = probe.positionDepth.xyz;
  let n0 = probe.normalValid.xyz;
  let resetHist = sp_params.flags.w != 0u || sp_params.flags.z == 1u;

  if (lid < 4u) {
    wg_hist_w[lid] = 0.0;
    wg_hist_pc[lid] = 0u;
    if (lid == 0u) {
      wg_hist_any = 0u;
      wg_hist_snap = 4u;
      atomicStore(&wg_any_trace, 0u);
    }
    if (probeValid && !resetHist) {
      let prevClip = sp_params.prevViewProj * vec4f(p0, 1.0);
      if (prevClip.w > 0.05) {
        let prevNdc = prevClip.xyz / prevClip.w;
        let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
          let prevMetaDims = vec2i(textureDimensions(prev_meta_tex, 0));
          // Exact pixel-to-probe grid scale (fixes 68 vs 1080/16=67.5 vertical 8-px drift at 1080p!).
          let prevGrid = prevUv * vec2f(sp_params.dims.xy) * (1.0 / 16.0) - vec2f(0.5);
          let pBase = vec2i(floor(prevGrid));
          let pFrac = prevGrid - floor(prevGrid);
          if (lid == 0u) {
            let rFrac = round(pFrac);
            if (all(abs(pFrac - rFrac) < vec2f(0.08))) {
              wg_hist_snap = (u32(rFrac.y) << 1u) | u32(rFrac.x);
            }
          }
          let dx = i32(lid & 1u);
          let dy = i32(lid >> 1u);
          let pc = clamp(pBase + vec2i(dx, dy), vec2i(0), prevMetaDims - vec2i(1));
          let hbw = select(1.0 - pFrac.x, pFrac.x, dx == 1) * select(1.0 - pFrac.y, pFrac.y, dy == 1);
          wg_hist_pc[lid] = (u32(pc.y) * u32(prevMetaDims.x) + u32(pc.x)) * 64u;
          if (hbw > 1.0e-4) {
            let pm = textureLoad(prev_meta_tex, pc, 0);
            if (pm.a > 0.5 && pm.b > 0.0) {
              let relD = abs(pm.b - prevClip.w) / max(prevClip.w, 0.1);
              let prevN = sp_oct_decode(pm.xy);
              let nDot = dot(prevN, n0);
              if (relD <= 0.10 && nDot >= 0.82) {
                wg_hist_w[lid] = hbw * exp(-relD * 12.0) * saturate((nDot - 0.82) * (1.0 / 0.18));
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let snapIdx = wg_hist_snap;
    if (snapIdx < 4u && wg_hist_w[snapIdx] > 0.5) {
      // Exact aligned static/rigid match: collapse to 1-tap lookup (-75% prev_oct_buf DRAM + zero static blur!).
      for (var k = 0u; k < 4u; k++) {
        if (k != snapIdx) {
          wg_hist_w[k] = 0.0;
        }
      }
      wg_hist_any = 1u;
    } else {
      let anyH = (wg_hist_w[0] + wg_hist_w[1] + wg_hist_w[2] + wg_hist_w[3]) > 1.0e-4;
      wg_hist_any = select(0u, 1u, anyH);
    }
  }
  workgroupBarrier();

  if (!inBounds) {
    return;
  }
  if (!probeValid) {
    out_oct_buf[cellIdx] = vec2u(SP_OCT_INVALID, 0u);
    return;
  }

  let preExp = sp_params.exposureCtrl.x;
  let isImpulse = sp_params.flags.z != 0u;
  var histRad = vec3f(0.0);
  var histSky = 0.0;
  var histNear = 0.0;
  var histW = 0.0;
  if (wg_hist_any != 0u) {
    let expRatio = preExp / max(sp_params.exposureCtrl.y, 1.0e-5);
    for (var k = 0u; k < 4u; k++) {
      let w = wg_hist_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let packed = prev_oct_buf[wg_hist_pc[k] + lid];
      if (packed.x == SP_OCT_INVALID) {
        continue;
      }
      let poRad = sp_unpack_rgb9e5(packed.x);
      let poMeta = unpack4x8unorm(packed.y);
      if poMeta.z<=0.0{continue;} // unqualified transport cannot become valid history
      histRad += (poRad * expRatio) * w;
      histSky += poMeta.x * w;
      histNear += poMeta.y * w;
      histW += w;
    }
  }
  let hasHist = histW > 1.0e-3;
  let invHistW = 1.0 / max(histW, 1.0e-5);
  let hRad = select(vec3f(0.0), histRad * invHistW, hasHist);
  let hSky = select(0.0, histSky * invHistW, hasHist);
  let hNear = select(1.0, histNear * invHistW, hasHist);

  let fIdx = sp_params.flags.x;
  let probeActiveThisFrame =
    ((pCoord.x & 1u) == (fIdx & 1u)) &&
    ((pCoord.y & 1u) == ((fIdx >> 1u) & 1u));
  let traceThisRay = !hasHist || resetHist || isImpulse || probeActiveThisFrame;

  if (traceThisRay) {
    atomicStore(&wg_any_trace, 1u);
  }
  let anyTrace = workgroupUniformLoad(&wg_any_trace) != 0u;

  let realHistConf = select(0.0,clamp(max(histW,0.5),0.0,1.0),hasHist&&!isImpulse&&!resetHist);
  let realHistRej = select(1.0 - realHistConf, 0.5, !hasHist || isImpulse || resetHist);
  // Active probes carry per-lane histW in .w for Pass 2b; inactive probes carry final reactivity in .w.
  let outW = select(realHistRej, select(0.0, clamp(histW, 1.0 / 255.0, 1.0), hasHist), anyTrace);
  out_oct_buf[cellIdx] = sp_pack_oct_cell(hRad, hSky, hNear, realHistConf, outW);

  if (anyTrace && lid == 0u) {
    let slot = atomicAdd(&active_args[0], 1u);
    if (slot < arrayLength(&active_probes)) {
      active_probes[slot] = (pCoord.x & 0xffffu) | ((pCoord.y & 0xffffu) << 16u);
    }
  }
}
`;
}

/**
 * Pass 2b: Indirect Active-Probe Near-Field Hi-Z Screen Trace + Seamless 3-Cascade WRF DDA.
 * Skips guaranteed-miss toward-camera & far-field screen traces, hoists probe cascade & view row2
 * into LDS, and uses merged 8 B/cell `oct_buf`.
 * Storage buffers: 3 (Group 0) + 2 (Group 1) = 5 (<= 8 WebGPU Core limit).
 */
export function screenProbeTraceActiveWgsl(useSubgroups=false,withWpo=false):string {
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${DEFERRED_OCT_CODEC_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${GI_SCREEN_TRACE_WGSL}
${SCREEN_PROBE_COMMON_WGSL}
${WRF_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<uniform> sp_camera: CommandEncoder;
@group(0) @binding(2) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(3) var<storage, read> active_probes: array<u32>;
@group(0) @binding(4) var sp_depth: texture_depth_2d;
@group(0) @binding(5) var sp_nearest: texture_2d<f32>;
@group(0) @binding(6) var sp_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var<storage, read_write> out_oct_buf: array<vec2u>;

@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ","wrf_occ",false,"wrf_occ",WRF_FIELD_TOTAL_OFFSET)}
${giCwbvh8RefractTraceCore8InlineWgsl(64,2,8,false,withWpo)}
${WRF_EXACT_RESIDUAL_WGSL}

var<workgroup> wg_view_row2: vec3f;
var<workgroup> wg_probe_t: vec3f;
var<workgroup> wg_probe_b: vec3f;
var<workgroup> wg_rad_sum: array<vec3f, ${useSubgroups ? 16 : 64}>;

@compute @workgroup_size(8, 8, 1)
fn screen_probe_trace_active(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u${useSubgroups ? ",\n  @builtin(subgroup_invocation_id) sgLane: u32,\n  @builtin(subgroup_size) sgSize: u32" : ""}
) {
  let activeIdx = wgId.x;
  if (activeIdx >= arrayLength(&active_probes)) {
    return;
  }
  let packedCoord = active_probes[activeIdx];
  let pCoord = vec2u(packedCoord & 0xffffu, (packedCoord >> 16u) & 0xffffu);
  let probeDims = sp_params.dims.zw;
  if (any(pCoord >= probeDims)) {
    return;
  }
  let lid = localId.y * 8u + localId.x;
  let probeIdx = pCoord.y * probeDims.x + pCoord.x;
  let cellIdx = probeIdx * 64u + lid;

  let probe = sp_probes[probeIdx];
  let p0 = probe.positionDepth.xyz;
  let viewDepth = probe.positionDepth.w;
  let n0 = probe.normalValid.xyz;

  if (lid == 0u) {
    wg_view_row2 = vec3f(sp_camera.view_matrix[0].z, sp_camera.view_matrix[1].z, sp_camera.view_matrix[2].z);
    let basis0 = sp_probe_basis(n0);
    wg_probe_t = basis0[0];
    wg_probe_b = basis0[1];
  }
  workgroupBarrier();

  let preExp = sp_params.exposureCtrl.x;
  let resetHist = sp_params.flags.w != 0u || sp_params.flags.z == 1u;
  let isImpulse = sp_params.flags.z != 0u;
  let fIdx = sp_params.flags.x;
  let probeActiveThisFrame =
    ((pCoord.x & 1u) == (fIdx & 1u)) &&
    ((pCoord.y & 1u) == ((fIdx >> 1u) & 1u));

  let prevPacked = out_oct_buf[cellIdx];
  let hRad = sp_unpack_rgb9e5(prevPacked.x);
  let hMeta = unpack4x8unorm(prevPacked.y);
  let histW = hMeta.w;
  let hasHist = histW > 0.0;
  let hSky = hMeta.x;
  let hNear = hMeta.y;
  let traceThisRay = !hasHist || resetHist || isImpulse || probeActiveThisFrame;

  var outRad = clamp(hRad, vec3f(0.0), vec3f(65000.0));
  var outSky = hSky;
  var outNear = hNear;
  var qualified=hMeta.z>0.0;

  if (traceThisRay) {
    qualified=true;
    let r2Idx = (sp_params.flags.x + localId.x * 7u + localId.y * 13u + pCoord.x * 3u + pCoord.y * 5u) & 31u;
    let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.88;
    let octE = ((vec2f(localId.xy) + vec2f(0.5) + jitter) * (1.0 / ${SCREEN_PROBE_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = sp_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
    let dir = wg_probe_t * localDir.x + wg_probe_b * localDir.y + n0 * localDir.z;

    var radLocal = vec3f(0.0);
    var skyVis = 0.0;
    var nearVis = 1.0;
    var resolved = false;

    // Stage 1: Near-field Hi-Z screen trace (0.025 .. 1.2 m) ONLY for away-from-camera rays at <= 14 m
    // (toward-camera rays strictly reject hits in gi_screen_trace; beyond 14 m WRF C0/C1 covers directly).
    if (viewDepth <= 14.0 && dot(wg_view_row2, dir) <= 0.05) {
      let scrOrigin = p0 + n0 * max(0.025, viewDepth * 0.008) + dir * max(0.02, viewDepth * 0.004);
      let scrHit = gi_screen_trace(
        scrOrigin,
        dir,
        1.2,
        sp_params.dims.xy,
        i32(sp_params.flags.y),
        sp_camera.view_matrix,
        sp_camera.view_projection_matrix,
        sp_camera.view_projection_matrix_inverse,
        sp_camera.projection_matrix_inverse,
        sp_depth,
        sp_nearest,
        false
      );
      if (scrHit.hit) {
        let hitUv = (vec2f(scrHit.hitPixel) + vec2f(0.5)) / vec2f(sp_params.dims.xy);
        let pHit = gi_screen_unproject(hitUv, scrHit.hitZ, sp_camera.view_projection_matrix_inverse);
        let evalDist = length(pHit - p0);
        if (evalDist > max(0.04, viewDepth * 0.015)) {
          var nHit = vec3f(0.0);
          if (sp_params.exposureCtrl.w > 0.5) {
            let rt2 = textureLoad(sp_gbuf_rt2, scrHit.hitPixel, 0).xy;
            if (deferred_is_valid_pixel(rt2.y, u32(sp_params.exposureCtrl.z))) {
              nHit = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
            }
          }
          if (dot(nHit, nHit) < 0.5) {
            nHit = normalize(sp_params.cameraWorld.xyz - pHit);
          }
          if (dot(nHit, dir) < -0.05) {
            let lookup = wrf_lookup_surface_radiance(pHit, nHit);
            if (lookup.w > 0.0) {
              qualified=lookup.w>0.5;
              nearVis = clamp(evalDist / 0.45, 0.0, 1.0);
              skyVis = 0.0;
              radLocal = lookup.rgb;
              resolved = true;
            }
          }
        }
      }
    }

    // Stage 2: Seamless 3-cascade hierarchical bitmask DDA starting at C0 so boundary probes whose
    // normal-offset origin steps into C0 never skip fine 0.25 m geometry (e.g. window blinds/mullions).
    if (!resolved) {
      // Real ray origin is independent of coarse cell-centre bias.
      let origin=p0+n0*0.001;
      let ddaHit=wrf_trace_dda(origin,dir,0.0,110.0,0u,false,true);
      if (ddaHit.hit) {
        qualified=wrf_surface_complete(ddaHit.face);
        let totalDist = ddaHit.t;
        nearVis = clamp(totalDist / 0.45, 0.0, 1.0);
        skyVis = 0.0;
        radLocal = ddaHit.radiance;
      } else {
        let exact=wrf_exact_world_residual(origin,dir,lid);
        skyVis=select(0.0,1.0,exact.w==2.0);
        radLocal=exact.rgb;
        nearVis=select(0.0,1.0,exact.w>0.0);
        qualified=exact.w==1.0||exact.w==2.0;
      }
    }

    outRad = clamp(radLocal * preExp, vec3f(0.0), vec3f(65000.0));
    outSky = skyVis;
    outNear = nearVis;
  }

  // Workgroup mean firefly suppression (preserves sunlit patches while rejecting isolated spikes).
${
  useSubgroups
    ? `  let sgRad = subgroupAdd(outRad);
  let sgIdx = lid / sgSize;
  if (sgLane == 0u && sgIdx < 16u) {
    wg_rad_sum[sgIdx] = sgRad;
  }
  workgroupBarrier();
  let numSg = min((64u + sgSize - 1u) / sgSize, 16u);
  var totalRad = vec3f(0.0);
  for (var s = 0u; s < numSg; s++) {
    totalRad += wg_rad_sum[s];
  }
  let probeMeanRad = totalRad * (1.0 / 64.0);`
    : `  wg_rad_sum[lid] = outRad;
  workgroupBarrier();
  for (var rStride = 32u; rStride > 0u; rStride >>= 1u) {
    if (lid < rStride) {
      wg_rad_sum[lid] += wg_rad_sum[lid + rStride];
    }
    workgroupBarrier();
  }
  let probeMeanRad = wg_rad_sum[0] * (1.0 / 64.0);`
}
  // A real bright authored source is not a firefly; do not clip its energy.

  if (traceThisRay && hasHist && qualified) {
    let steadyAlpha = mix(0.38, 0.22, clamp(histW, 0.0, 1.0));
    let alpha = select(steadyAlpha, 0.65, isImpulse);
    let maxHistoryRgb = select(
      max(outRad * 4.0, probeMeanRad * 24.0) + vec3f(2.0),
      outRad * 3.5 + vec3f(0.5),
      isImpulse
    );
    outRad = mix(min(hRad, maxHistoryRgb), outRad, alpha);
    outSky = mix(hSky, outSky, alpha);
    outNear = mix(hNear, outNear, alpha);
  }

  let realHistConf = select(0.0,select(0.5,clamp(max(histW,0.5),0.0,1.0),hasHist&&!isImpulse&&!resetHist),qualified);
  let realHistRej = select(1.0 - realHistConf, 0.5, !hasHist || isImpulse || resetHist);
  out_oct_buf[cellIdx] = sp_pack_oct_cell(outRad, outSky, outNear, realHistConf, realHistRej);
}
`;
}

/**
 * Pass 3: Single-probe coalesced octahedral projection to SH-L1 + 1-tap hardware-bilinear baked sky
 * atlas SH-L1 projection (skips env reduction & extra barriers completely when probe sees zero sky).
 * By linearity of SH-L1, spatial coplanar smoothing is performed once at 8,160-probe granularity in
 * Pass 4 (`screen_probe_atrous_sh`), slashing DRAM bandwidth 5x (`20.9 MB -> 4.18 MB/frame`).
 */
export function screenProbeProjectShWgsl(
  mode: "atlas" | "phys-fallback" | boolean,
  useSubgroups = false,
  fused = true
): string {
  const redSlots = useSubgroups ? 8 : 32;
  const envWgsl =
    mode === "atlas"
      ? giWorldEnvironmentAtlasWgsl(1)
      : giWorldEnvironmentWgsl(mode === true || mode === "phys-fallback").replaceAll("@group(2)", "@group(1)");
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${SCREEN_PROBE_COMMON_WGSL}
${envWgsl}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> cur_oct_buf: array<vec2u>;
@group(0) @binding(3) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(4) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_oct_filtered: texture_storage_2d<rgba16float, write>;${
    fused
      ? ""
      : `
@group(0) @binding(6) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> out_env_sh1_buf: array<vec4u>;`
  }

// Reused across SH reduction (fused production runs ONE reduction & 2 barriers total!).
var<workgroup> wg_red0: array<vec4f, ${redSlots}>;
var<workgroup> wg_red1: array<vec4f, ${redSlots}>;
var<workgroup> wg_red2: array<vec4f, ${redSlots}>;
var<workgroup> wg_red3: array<vec4f, ${redSlots}>;
var<workgroup> wg_probe_pos: vec3f;
var<workgroup> wg_probe_t: vec3f;
var<workgroup> wg_probe_b: vec3f;
var<workgroup> wg_probe_n: vec3f;
var<workgroup> wg_probe_valid: u32;${fused ? "" : "\nvar<workgroup> wg_any_sky: atomic<u32>;"}

@compute @workgroup_size(8, 8, 1)
fn screen_probe_project_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u${useSubgroups ? ",\n  @builtin(subgroup_invocation_id) sgLane: u32,\n  @builtin(subgroup_size) sgSize: u32" : ""}
) {
  let probeDims = sp_params.dims.zw;
  let inBounds = all(wgId.xy < probeDims);
  let probeCoord = vec2i(wgId.xy);
  let lid = localId.y * 8u + localId.x;
  let probeIdx = select(0u, wgId.y * probeDims.x + wgId.x, inBounds);
  let octOutCoord = probeCoord * ${SCREEN_PROBE_OCT_SIZE} + vec2i(localId.xy);

  if (lid == 0u) {
    let cGeom = sp_probes[probeIdx];
    let pValid = inBounds && cGeom.normalValid.w > 0.5;
    wg_probe_valid = select(0u, 1u, pValid);${fused ? "" : "\n    atomicStore(&wg_any_sky, 0u);"}
    if (pValid) {
      let basis = sp_probe_basis(cGeom.normalValid.xyz);
      wg_probe_pos = cGeom.positionDepth.xyz;
      wg_probe_t = basis[0];
      wg_probe_b = basis[1];
      wg_probe_n = basis[2];
    }
  }
  workgroupBarrier();

  let probeValid = wg_probe_valid != 0u;
  var octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
  var dCenter = vec3f(0.0, 1.0, 0.0);
  var diffSky = 0.0;
  var myShR = vec4f(0.0);
  var myShG = vec4f(0.0);
  var myShB = vec4f(0.0);
  var myAux = vec4f(0.0);
  var centerMeta = vec4f(0.0, 1.0, 0.5, 0.5);
  let dOmega = (6.28318530718 / 64.0);

  if (probeValid) {
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SCREEN_PROBE_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = sp_hemi_oct_decode(octE);
    dCenter = normalize(wg_probe_t * localDir.x + wg_probe_b * localDir.y + wg_probe_n * localDir.z);

    // Single coalesced 8-byte read per lane (512-byte contiguous burst per probe workgroup).
    let tapPacked = cur_oct_buf[probeIdx * 64u + lid];
    if (tapPacked.x != SP_OCT_INVALID) {
      centerMeta = unpack4x8unorm(tapPacked.y);
      let diffRad = clamp(sp_unpack_rgb9e5(tapPacked.x), vec3f(0.0), vec3f(65000.0));
      diffSky = clamp(centerMeta.x, 0.0, 1.0);${
        fused
          ? `
      var totRad = diffRad;
      if (diffSky > 1.0e-4) {
        let myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
        totRad = min(diffRad + myEnvRad, vec3f(65000.0));
      }
      octOutVal = vec4f(totRad, diffSky);
      let myWorldMom = dCenter * dOmega;
      let cosW = max(localDir.z, 0.0) * dOmega;
      myShR = vec4f(totRad.r * dOmega, totRad.r * myWorldMom);
      myShG = vec4f(totRad.g * dOmega, totRad.g * myWorldMom);
      myShB = vec4f(totRad.b * dOmega, totRad.b * myWorldMom);
      myAux = vec4f(diffSky * dOmega, dOmega, centerMeta.y * cosW, cosW);`
          : `
      if (diffSky > 1.0e-4) {
        atomicStore(&wg_any_sky, 1u);
      }
      octOutVal = vec4f(diffRad, diffSky);
      let myWorldMom = dCenter * dOmega;
      let cosW = max(localDir.z, 0.0) * dOmega;
      myShR = vec4f(diffRad.r * dOmega, diffRad.r * myWorldMom);
      myShG = vec4f(diffRad.g * dOmega, diffRad.g * myWorldMom);
      myShB = vec4f(diffRad.b * dOmega, diffRad.b * myWorldMom);
      myAux = vec4f(diffSky * dOmega, dOmega, centerMeta.y * cosW, cosW);`
      }
    } else {
      octOutVal = vec4f(0.0, 0.0, 0.0, 1.0);
    }
  }

  if (inBounds) {
    textureStore(out_oct_filtered, octOutCoord, octOutVal);
  }

  // Phase 1: Reduce SH-L1 + aux (in fused production mode, this is the ONLY reduction & 2nd/final barrier!).
  var sumShR = vec4f(0.0);
  var sumShG = vec4f(0.0);
  var sumShB = vec4f(0.0);
  var localAux = vec4f(0.0);
${
  useSubgroups
    ? `  let sgIdx = lid / sgSize;
  let numSg = min((64u + sgSize - 1u) / sgSize, ${redSlots}u);
  let sShR = subgroupAdd(myShR);
  let sShG = subgroupAdd(myShG);
  let sShB = subgroupAdd(myShB);
  let sAux = subgroupAdd(myAux);
  if (sgLane == 0u && sgIdx < ${redSlots}u) {
    wg_red0[sgIdx] = sShR;
    wg_red1[sgIdx] = sShG;
    wg_red2[sgIdx] = sShB;
    wg_red3[sgIdx] = sAux;
  }
  workgroupBarrier();
  if (lid == 0u) {
    for (var s = 0u; s < numSg; s++) {
      sumShR += wg_red0[s];
      sumShG += wg_red1[s];
      sumShB += wg_red2[s];
      localAux += wg_red3[s];
    }
  }${
    fused
      ? ""
      : `

  // Phase 2: Sky SH-L1 — workgroup-uniform skip when probe sees zero sky (capture-only split mode).
  var sumEnvR = vec4f(0.0);
  var sumEnvG = vec4f(0.0);
  var sumEnvB = vec4f(0.0);
  if (workgroupUniformLoad(&wg_any_sky) != 0u) {
    workgroupBarrier();
    var myEnvRad = vec3f(0.0);
    if (probeValid && diffSky > 1.0e-4) {
      myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
    }
    let mom4 = vec4f(dOmega, dCenter * dOmega);
    let sEnvR = subgroupAdd(myEnvRad.r * mom4);
    let sEnvG = subgroupAdd(myEnvRad.g * mom4);
    let sEnvB = subgroupAdd(myEnvRad.b * mom4);
    if (sgLane == 0u && sgIdx < ${redSlots}u) {
      wg_red0[sgIdx] = sEnvR;
      wg_red1[sgIdx] = sEnvG;
      wg_red2[sgIdx] = sEnvB;
    }
    workgroupBarrier();
    if (lid == 0u) {
      for (var s = 0u; s < numSg; s++) {
        sumEnvR += wg_red0[s];
        sumEnvG += wg_red1[s];
        sumEnvB += wg_red2[s];
      }
    }
  }`
  }

  if (!inBounds || lid != 0u) {
    return;
  }`
    : `  if (lid < 32u) {
    wg_red0[lid] = myShR;
    wg_red1[lid] = myShG;
    wg_red2[lid] = myShB;
    wg_red3[lid] = myAux;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_red0[dst] += myShR;
    wg_red1[dst] += myShG;
    wg_red2[dst] += myShB;
    wg_red3[dst] += myAux;
  }
  workgroupBarrier();
  for (var stride = 16u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      wg_red0[lid] += wg_red0[lid + stride];
      wg_red1[lid] += wg_red1[lid + stride];
      wg_red2[lid] += wg_red2[lid + stride];
      wg_red3[lid] += wg_red3[lid + stride];
    }
    workgroupBarrier();
  }
  if (lid == 0u) {
    sumShR = wg_red0[0];
    sumShG = wg_red1[0];
    sumShB = wg_red2[0];
    localAux = wg_red3[0];
  }${
    fused
      ? `
  if (!inBounds || lid != 0u) {
    return;
  }`
      : `
  workgroupBarrier();

  // Phase 2: Sky SH-L1 reusing wg_red0..2 (capture-only split mode)
  var myEnvRad = vec3f(0.0);
  if (probeValid && diffSky > 1.0e-4) {
    myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
  }
  let mom4 = vec4f(dOmega, dCenter * dOmega);
  let myEnvR = myEnvRad.r * mom4;
  let myEnvG = myEnvRad.g * mom4;
  let myEnvB = myEnvRad.b * mom4;
  if (lid < 32u) {
    wg_red0[lid] = myEnvR;
    wg_red1[lid] = myEnvG;
    wg_red2[lid] = myEnvB;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_red0[dst] += myEnvR;
    wg_red1[dst] += myEnvG;
    wg_red2[dst] += myEnvB;
  }
  workgroupBarrier();
  for (var stride2 = 16u; stride2 > 0u; stride2 >>= 1u) {
    if (lid < stride2) {
      wg_red0[lid] += wg_red0[lid + stride2];
      wg_red1[lid] += wg_red1[lid + stride2];
      wg_red2[lid] += wg_red2[lid + stride2];
    }
    workgroupBarrier();
  }

  if (!inBounds || lid != 0u) {
    return;
  }
  let sumEnvR = wg_red0[0];
  let sumEnvG = wg_red1[0];
  let sumEnvB = wg_red2[0];`
  }`
}
  ${fused ? "" : "let rowStride = sp_params.layoutCtrl.x;\n  let envOutIdx = wgId.y * rowStride + wgId.x;"}
  if (probeValid && localAux.y > 1.0e-4) {
    let inv4Pi = 0.079577471546;
    let invPreExp = 1.0 / max(sp_params.exposureCtrl.x, 1.0e-5);
    let shR = sumShR * (inv4Pi * invPreExp);
    let shG = sumShG * (inv4Pi * invPreExp);
    let shB = sumShB * (inv4Pi * invPreExp);
    let skyVis = clamp(localAux.x / 6.28318530718, 0.0, 1.0);
    let confidence = clamp(max(centerMeta.z, 0.5), 0.0, 1.0);
    let reactivity = clamp(max(centerMeta.w, select(0.0, 0.35, sp_params.flags.z == 1u)), 0.0, 1.0);
    let rawLocal = sp_pack_sh1(shB, skyVis, confidence, reactivity, confidence);
    textureStore(out_sh0, probeCoord, sp_pack_sh0(shR, shG));
    // Bit 31 of sh1.w marks fused total (local + sky env) SH so forward/transparent shaders never double-count sky.
    textureStore(out_sh1, probeCoord, vec4u(rawLocal.xyz, ${fused ? "rawLocal.w | 0x80000000u" : "rawLocal.w & 0x7fffffffu"}));${
      fused
        ? ""
        : `
    let envR = sumEnvR * inv4Pi;
    let envG = sumEnvG * inv4Pi;
    let envB = sumEnvB * inv4Pi;
    let probeNearVis = select(1.0, clamp(localAux.z / localAux.w, 0.0, 1.0), localAux.w > 1.0e-4);
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      // Every valid probe has immediate Frame-0 directional sky visibility -> envConfidence = 1.0.
      let rawEnv = sp_pack_sh1(envB, skyVis, 1.0, probeNearVis, 1.0);
      out_env_sh0_buf[envOutIdx] = sp_pack_sh0(envR, envG);
      out_env_sh1_buf[envOutIdx] = vec4u(rawEnv.xyz, rawEnv.w | 0x80000000u);
    }`
    }
  } else {
    textureStore(out_sh0, probeCoord, vec4u(0u));
    textureStore(out_sh1, probeCoord, vec4u(0u));${
      fused
        ? ""
        : `
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envOutIdx] = vec4u(0u);
      out_env_sh1_buf[envOutIdx] = vec4u(0u);
    }`
    }
  }
}
`;
}

/** Pass 4: Coplanar bilateral probe-space À-Trous SH-L1 wavelet filter. */
export function screenProbeAtrousShWgsl(fused = true): string {
  return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var in_sh0: texture_2d<u32>;
@group(0) @binding(3) var in_sh1: texture_2d<u32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;${
    fused
      ? `
@group(0) @binding(6) var<uniform> atrous_ctrl: vec4u;`
      : `
@group(0) @binding(6) var<storage, read> in_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read> in_env_sh1_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> out_env_sh1_buf: array<vec4u>;
@group(0) @binding(10) var<uniform> atrous_ctrl: vec4u;`
  }

@compute @workgroup_size(8, 8, 1)
fn screen_probe_atrous_sh(@builtin(global_invocation_id) gid: vec3u) {
  let probeDims = sp_params.dims.zw;
  if (any(gid.xy >= probeDims)) {
    return;
  }
  let p = vec2i(gid.xy);${fused ? "" : "\n  let rowStride = sp_params.layoutCtrl.x;\n  let envIdx = gid.y * rowStride + gid.x;"}
  let cSh1 = textureLoad(in_sh1, p, 0);
  let cGeom = sp_probes[gid.y * probeDims.x + gid.x];
  if (cGeom.normalValid.w <= 0.5 || (cSh1.w == 0u && all(cSh1.xyz == vec3u(0u)))) {
    textureStore(out_sh0, p, vec4u(0u));
    textureStore(out_sh1, p, vec4u(0u));${
      fused
        ? ""
        : `
    if (envIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envIdx] = vec4u(0u);
      out_env_sh1_buf[envIdx] = vec4u(0u);
    }`
    }
    return;
  }

  let cPos = cGeom.positionDepth.xyz;
  let cDepth = max(cGeom.positionDepth.w, 0.1);
  let cN = cGeom.normalValid.xyz;
  let stepI = i32(max(atrous_ctrl.x, 1u));
  let stepF = f32(stepI);
  let maxPlane = max(0.032, cDepth * 0.024);
  let maxWorldDist = max(0.35, cDepth * 0.065 * stepF);
  let maxWorldDist2 = maxWorldDist * maxWorldDist;

  let cSc = unpack2x16float(cSh1.z);
  let cRh = unpack2x16float(cSh1.w & 0x7fffffffu);${
    fused
      ? ""
      : `
  let hasEnv = envIdx < arrayLength(&in_env_sh0_buf) && envIdx < arrayLength(&out_env_sh0_buf);
  var cEnvNearVis = 1.0;
  var cEnvConf = 1.0;
  var cEnvHist = 1.0;
  if (hasEnv) {
    let ce1 = in_env_sh1_buf[envIdx];
    cEnvConf = unpack2x16float(ce1.z).y;
    let cerh = unpack2x16float(ce1.w & 0x7fffffffu);
    cEnvNearVis = cerh.x;
    cEnvHist = cerh.y;
  }`
  }

  var accR = vec4f(0.0);
  var accG = vec4f(0.0);
  var accB = vec4f(0.0);
  var accSky = 0.0;${
    fused
      ? ""
      : `
  var accEnvR = vec4f(0.0);
  var accEnvG = vec4f(0.0);
  var accEnvB = vec4f(0.0);
  var accEnvSky = 0.0;`
  }
  var wSum = 0.0;

  let probeDimsI = vec2i(probeDims);
  for (var dy = -1; dy <= 1; dy++) {
    let ky = select(0.25, 0.50, dy == 0);
    for (var dx = -1; dx <= 1; dx++) {
      let q = p + vec2i(dx, dy) * stepI;
      if (any(q < vec2i(0)) || any(q >= probeDimsI)) {
        continue;
      }
      let qSh1 = textureLoad(in_sh1, q, 0);
      if (qSh1.w == 0u && all(qSh1.xyz == vec3u(0u))) {
        continue;
      }
      let qGeom = sp_probes[u32(q.y) * probeDims.x + u32(q.x)];
      if (qGeom.normalValid.w <= 0.5) {
        continue;
      }
      let kx = select(0.25, 0.50, dx == 0);
      var w = kx * ky;
      if (dx != 0 || dy != 0) {
        let qN = qGeom.normalValid.xyz;
        let nDot = dot(qN, cN);
        if (nDot < 0.78) {
          continue;
        }
        let dp = qGeom.positionDepth.xyz - cPos;
        let dist2 = dot(dp, dp);
        if (dist2 > maxWorldDist2) {
          continue;
        }
        let planeDist = max(abs(dot(dp, cN)), abs(dot(dp, qN)));
        if (planeDist > maxPlane) {
          continue;
        }
        let nTerm = saturate((nDot - 0.78) * (1.0 / 0.22));
        w *= (nTerm * nTerm) * exp(-3.0 * (planeDist / maxPlane));
      }
      if (w <= 1.0e-5) {
        continue;
      }
      let qSh0 = textureLoad(in_sh0, q, 0);
      accR += vec4f(unpack2x16float(qSh0.x), unpack2x16float(qSh0.y)) * w;
      accG += vec4f(unpack2x16float(qSh0.z), unpack2x16float(qSh0.w)) * w;
      accB += vec4f(unpack2x16float(qSh1.x), unpack2x16float(qSh1.y)) * w;
      accSky += unpack2x16float(qSh1.z).x * w;${
        fused
          ? ""
          : `
      if (hasEnv) {
        let qEnvIdx = u32(q.y) * rowStride + u32(q.x);
        let qe0 = in_env_sh0_buf[qEnvIdx];
        let qe1 = in_env_sh1_buf[qEnvIdx];
        accEnvR += vec4f(unpack2x16float(qe0.x), unpack2x16float(qe0.y)) * w;
        accEnvG += vec4f(unpack2x16float(qe0.z), unpack2x16float(qe0.w)) * w;
        accEnvB += vec4f(unpack2x16float(qe1.x), unpack2x16float(qe1.y)) * w;
        accEnvSky += unpack2x16float(qe1.z).x * w;
      }`
      }
      wSum += w;
    }
  }

  let invW = 1.0 / max(wSum, 1.0e-5);
  let outLocal = sp_pack_sh1(accB * invW, accSky * invW, cSc.y, cRh.x, cRh.y);
  textureStore(out_sh0, p, sp_pack_sh0(accR * invW, accG * invW));
  textureStore(out_sh1, p, vec4u(outLocal.xyz, ${fused ? "outLocal.w | 0x80000000u" : "outLocal.w & 0x7fffffffu"}));${
    fused
      ? ""
      : `
  if (hasEnv) {
    let outEnv = sp_pack_sh1(accEnvB * invW, accEnvSky * invW, cEnvConf, cEnvNearVis, cEnvHist);
    out_env_sh0_buf[envIdx] = sp_pack_sh0(accEnvR * invW, accEnvG * invW);
    out_env_sh1_buf[envIdx] = vec4u(outEnv.xyz, outEnv.w | 0x80000000u);
  }`
  }
}
`;
}
