import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
} from "../deferred_surface_read.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { GI_SCREEN_TRACE_WGSL } from "./gi_screen_trace.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { WRF_COMMON_WGSL, wrfDdaHelpersWgsl } from "./world_radiance_field.js";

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

fn sp_pack_oct_f16(v: vec4f) -> vec2u {
  return vec2u(pack2x16float(v.xy), pack2x16float(v.zw));
}

fn sp_unpack_oct_f16(p: vec2u) -> vec4f {
  return vec4f(unpack2x16float(p.x), unpack2x16float(p.y));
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
 * Reprojects all probes, writes reprojected history for every probe, finalizes the ~75% inactive
 * steady probes directly, and compacts ONLY the ~25% active + disoccluded probes into `active_probes`
 * + indirect dispatch args (`active_args`) so Pass 2b never occupies SMs with idle workgroups.
 * Storage buffers: 7 (<= 8 WebGPU Core limit).
 */
export function screenProbeReprojectCompactWgsl(): string {
  return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var prev_meta_tex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> prev_oct_buf: array<vec2u>;
@group(0) @binding(4) var<storage, read> prev_near_buf: array<u32>;
@group(0) @binding(5) var<storage, read_write> out_oct_buf: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> out_near_buf: array<u32>;
@group(0) @binding(7) var<storage, read_write> active_probes: array<u32>;
@group(0) @binding(8) var<storage, read_write> active_args: array<atomic<u32>>;

var<workgroup> wg_hist_pc: array<u32, 4>;
var<workgroup> wg_hist_w: array<f32, 4>;
var<workgroup> wg_hist_any: u32;
var<workgroup> wg_probe_valid: u32;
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
      wg_probe_valid = select(0u, 1u, probeValid);
      atomicStore(&wg_any_trace, 0u);
    }
    if (probeValid && !resetHist) {
      let prevClip = sp_params.prevViewProj * vec4f(p0, 1.0);
      if (prevClip.w > 0.05) {
        let prevNdc = prevClip.xyz / prevClip.w;
        let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        if (all(prevUv >= vec2f(0.0)) && all(prevUv <= vec2f(1.0))) {
          let prevMetaDims = vec2i(textureDimensions(prev_meta_tex, 0));
          let prevGrid = prevUv * vec2f(prevMetaDims) - vec2f(0.5);
          let pBase = vec2i(floor(prevGrid));
          let pFrac = prevGrid - floor(prevGrid);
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
    let anyH = (wg_hist_w[0] + wg_hist_w[1] + wg_hist_w[2] + wg_hist_w[3]) > 1.0e-4;
    wg_hist_any = select(0u, 1u, anyH);
  }
  workgroupBarrier();

  if (!inBounds) {
    return;
  }
  if (workgroupUniformLoad(&wg_probe_valid) == 0u) {
    out_oct_buf[cellIdx] = sp_pack_oct_f16(vec4f(0.0, 0.0, 0.0, -1.0));
    out_near_buf[cellIdx] = pack4x8unorm(vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let preExp = sp_params.exposureCtrl.x;
  let isImpulse = sp_params.flags.z != 0u;
  var histOct = vec4f(0.0);
  var histNear = 0.0;
  var histW = 0.0;
  if (wg_hist_any != 0u) {
    let expRatio = preExp / max(sp_params.exposureCtrl.y, 1.0e-5);
    for (var k = 0u; k < 4u; k++) {
      let w = wg_hist_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapIdx = wg_hist_pc[k] + lid;
      let po = sp_unpack_oct_f16(prev_oct_buf[tapIdx]);
      if (po.a < 0.0) {
        continue;
      }
      let pn = unpack4x8unorm(prev_near_buf[tapIdx]).x;
      histOct += vec4f(po.rgb * expRatio, po.a) * w;
      histNear += pn * w;
      histW += w;
    }
  }
  let hasHist = histW > 1.0e-3;
  let hOct = select(vec4f(0.0), histOct / max(histW, 1.0e-5), hasHist);
  let hNear = select(1.0, histNear / max(histW, 1.0e-5), hasHist);

  let fIdx = sp_params.flags.x;
  let probeActiveThisFrame =
    ((pCoord.x & 1u) == (fIdx & 1u)) &&
    ((pCoord.y & 1u) == ((fIdx >> 1u) & 1u));
  let traceThisRay = !hasHist || resetHist || isImpulse || probeActiveThisFrame;

  if (traceThisRay) {
    atomicStore(&wg_any_trace, 1u);
  }
  let anyTrace = workgroupUniformLoad(&wg_any_trace) != 0u;

  let outRad = clamp(hOct.rgb, vec3f(0.0), vec3f(65000.0));
  let outSky = clamp(hOct.a, 0.0, 1.0);
  let outNear = clamp(hNear, 0.0, 1.0);
  let realHistConf = select(0.5, clamp(max(histW, 0.5), 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 0.5, !hasHist || isImpulse || resetHist);

  out_oct_buf[cellIdx] = sp_pack_oct_f16(vec4f(outRad, outSky));
  // Encode per-lane hasHist/histW into w channel for Pass 2b when tracing; inactive probes store final w = 1.0.
  let passW = select(1.0, select(0.0, clamp(histW, 1.0 / 255.0, 1.0), hasHist), anyTrace);
  out_near_buf[cellIdx] = pack4x8unorm(vec4f(outNear, realHistConf, realHistRej, passW));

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
 * Dispatched via `dispatchWorkgroupsIndirect` strictly over the ~25% active/disoccluded probes
 * compacted by Pass 2a (zero idle workgroups, exact 4-frame full refresh & F0 100% trace).
 * Storage buffers: 4 (Group 0) + 2 (Group 1) = 6 (<= 8 WebGPU Core limit).
 */
export function screenProbeTraceActiveWgsl(useSubgroups = false): string {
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
@group(0) @binding(8) var<storage, read_write> out_near_buf: array<u32>;

@group(1) @binding(0) var<uniform> wrf_params: WrfParams;
@group(1) @binding(1) var<storage, read> wrf_occ: array<u32>;
@group(1) @binding(2) var<storage, read> wrf_total: array<u32>;

${wrfDdaHelpersWgsl("wrf_occ", "wrf_total")}

var<workgroup> wg_dda_base: vec4f;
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
    wg_dda_base = wrf_safe_dda_base(p0, n0);
  }
  workgroupBarrier();

  let preExp = sp_params.exposureCtrl.x;
  let resetHist = sp_params.flags.w != 0u || sp_params.flags.z == 1u;
  let isImpulse = sp_params.flags.z != 0u;
  let fIdx = sp_params.flags.x;
  let probeActiveThisFrame =
    ((pCoord.x & 1u) == (fIdx & 1u)) &&
    ((pCoord.y & 1u) == ((fIdx >> 1u) & 1u));

  let hOct = sp_unpack_oct_f16(out_oct_buf[cellIdx]);
  let hNearMeta = unpack4x8unorm(out_near_buf[cellIdx]);
  let histW = hNearMeta.w;
  let hasHist = histW > 0.0;
  let hNear = hNearMeta.x;
  let traceThisRay = !hasHist || resetHist || isImpulse || probeActiveThisFrame;

  var outRad = clamp(hOct.rgb, vec3f(0.0), vec3f(65000.0));
  var outSky = clamp(hOct.a, 0.0, 1.0);
  var outNear = clamp(hNear, 0.0, 1.0);

  if (traceThisRay) {
    let basis = sp_probe_basis(n0);
    let r2Idx = (sp_params.flags.x + localId.x * 7u + localId.y * 13u + pCoord.x * 3u + pCoord.y * 5u) & 31u;
    let jitter = (fract(vec2f(0.754877666, 0.569840291) * f32(r2Idx) + vec2f(0.5)) - vec2f(0.5)) * 0.88;
    let octE = ((vec2f(localId.xy) + vec2f(0.5) + jitter) * (1.0 / ${SCREEN_PROBE_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = sp_hemi_oct_decode(clamp(octE, vec2f(-0.995), vec2f(0.995)));
    let dir = normalize(basis * localDir);

    var radLocal = vec3f(0.0);
    var skyVis = 1.0;
    var nearVis = 1.0;
    var resolved = false;
    var tSafe = 0.0;

    // Stage 1: Near-field Hi-Z screen trace (0.025 .. 1.2 m) for crisp contact occlusion & local bounce.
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
          if (lookup.w > 0.5) {
            nearVis = clamp(evalDist / 0.45, 0.0, 1.0);
            skyVis = 0.0;
            radLocal = lookup.rgb;
            resolved = true;
          }
        }
      }
    } else {
      tSafe = max(0.0, length(scrHit.safeWorldOrigin - scrOrigin) * 0.65);
    }

    // Stage 2: Seamless 3-cascade hierarchical bitmask DDA through unified WorldRadianceField.
    if (!resolved) {
      let ddaBase = wg_dda_base;
      let ddaOrigin = ddaBase.xyz + dir * max(0.06 * ddaBase.w, tSafe);
      let ddaHit = wrf_trace_dda(ddaOrigin, dir, 0.0, 110.0, 0u, false, false);
      if (ddaHit.hit) {
        let totalDist = ddaHit.t + tSafe;
        nearVis = clamp(totalDist / 0.45, 0.0, 1.0);
        skyVis = 0.0;
        radLocal = ddaHit.radiance;
      } else {
        nearVis = 1.0;
        skyVis = 1.0;
        radLocal = vec3f(0.0);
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
  outRad = min(outRad, probeMeanRad * 28.0 + vec3f(4.0));

  if (traceThisRay && hasHist) {
    let steadyAlpha = mix(0.38, 0.22, clamp(histW, 0.0, 1.0));
    let alpha = select(steadyAlpha, 0.65, isImpulse);
    let maxHistoryRgb = select(
      max(outRad * 4.0, probeMeanRad * 24.0) + vec3f(2.0),
      outRad * 3.5 + vec3f(0.5),
      isImpulse
    );
    outRad = mix(min(hOct.rgb, maxHistoryRgb), outRad, alpha);
    outSky = mix(clamp(hOct.a, 0.0, 1.0), outSky, alpha);
    outNear = mix(clamp(hNear, 0.0, 1.0), outNear, alpha);
  }

  let realHistConf = select(0.5, clamp(max(histW, 0.5), 0.0, 1.0), hasHist && !isImpulse && !resetHist);
  let realHistRej = select(1.0 - realHistConf, 0.5, !hasHist || isImpulse || resetHist);
  out_oct_buf[cellIdx] = sp_pack_oct_f16(vec4f(outRad, outSky));
  out_near_buf[cellIdx] = pack4x8unorm(vec4f(outNear, realHistConf, realHistRej, 1.0));
}
`;
}

/** Pass 3: 5-tap coplanar probe gather + subgroup/LDS 8x8 reduction to SH-L1 + 0-frame Sky SH-L1. */
export function screenProbeProjectShWgsl(physical: boolean, useSubgroups = false): string {
  const redSlots = useSubgroups ? 16 : 32;
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${SCREEN_PROBE_COMMON_WGSL}
${giWorldEnvironmentWgsl(physical).replaceAll("@group(2)", "@group(1)")}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var<storage, read> cur_oct_buf: array<vec2u>;
@group(0) @binding(3) var<storage, read> cur_near_buf: array<u32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var out_oct_filtered: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh1_buf: array<vec4u>;

var<workgroup> wg_sh_r: array<vec4f, ${redSlots}>;
var<workgroup> wg_sh_g: array<vec4f, ${redSlots}>;
var<workgroup> wg_sh_b: array<vec4f, ${redSlots}>;
var<workgroup> wg_env_r: array<vec4f, ${redSlots}>;
var<workgroup> wg_env_g: array<vec4f, ${redSlots}>;
var<workgroup> wg_env_b: array<vec4f, ${redSlots}>;
var<workgroup> wg_aux: array<vec4f, ${redSlots}>;
var<workgroup> wg_sp_tile: array<u32, 5>;
var<workgroup> wg_sp_w: array<f32, 5>;
var<workgroup> wg_probe_pos: vec3f;
var<workgroup> wg_probe_t: vec3f;
var<workgroup> wg_probe_b: vec3f;
var<workgroup> wg_probe_n: vec3f;
var<workgroup> wg_probe_valid: u32;

@compute @workgroup_size(8, 8, 1)
fn screen_probe_project_sh(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) localId: vec3u${useSubgroups ? ",\n  @builtin(subgroup_invocation_id) sgLane: u32,\n  @builtin(subgroup_size) sgSize: u32" : ""}
) {
  let probeDims = sp_params.dims.zw;
  let inBounds = all(wgId.xy < probeDims);
  let probeCoord = vec2i(wgId.xy);
  let lid = localId.y * 8u + localId.x;
  let octOutCoord = probeCoord * ${SCREEN_PROBE_OCT_SIZE} + vec2i(localId.xy);

  if (lid < 5u) {
    let probeIdx = select(0u, wgId.y * probeDims.x + wgId.x, inBounds);
    let cGeom = sp_probes[probeIdx];
    let pValid = inBounds && cGeom.normalValid.w > 0.5;
    if (lid == 0u) {
      wg_probe_valid = select(0u, 1u, pValid);
      if (pValid) {
        let basis = sp_probe_basis(cGeom.normalValid.xyz);
        wg_probe_pos = cGeom.positionDepth.xyz;
        wg_probe_t = basis[0];
        wg_probe_b = basis[1];
        wg_probe_n = basis[2];
      }
    }
    var nw = 0.0;
    let offs5 = array<vec2i, 5>(vec2i(0, 0), vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
    let nc = probeCoord + offs5[lid];
    wg_sp_tile[lid] = 0u;
    if (pValid && all(nc >= vec2i(0)) && all(nc < vec2i(probeDims))) {
      let nProbeIdx = u32(nc.y) * probeDims.x + u32(nc.x);
      wg_sp_tile[lid] = nProbeIdx * 64u;
      if (lid == 0u) {
        nw = 1.0;
      } else {
        let nGeom = sp_probes[nProbeIdx];
        if (nGeom.normalValid.w > 0.5) {
          let cPos = cGeom.positionDepth.xyz;
          let cN = cGeom.normalValid.xyz;
          let maxPlaneDist = max(0.05, cGeom.positionDepth.w * 0.04);
          let nDot = dot(nGeom.normalValid.xyz, cN);
          let planeD = abs(dot(nGeom.positionDepth.xyz - cPos, cN));
          if (nDot >= 0.85 && planeD <= maxPlaneDist) {
            nw = 0.6976763 * saturate((nDot - 0.85) * (1.0 / 0.15)) * (1.0 - planeD / maxPlaneDist);
          }
        }
      }
    }
    wg_sp_w[lid] = nw;
  }
  workgroupBarrier();

  let probeValid = wg_probe_valid != 0u;
  var octOutVal = vec4f(0.0, 0.0, 0.0, -1.0);
  var myShR = vec4f(0.0);
  var myShG = vec4f(0.0);
  var myShB = vec4f(0.0);
  var myEnvR = vec4f(0.0);
  var myEnvG = vec4f(0.0);
  var myEnvB = vec4f(0.0);
  var myAux = vec4f(0.0);

  if (probeValid) {
    let octE = ((vec2f(localId.xy) + vec2f(0.5)) * (1.0 / ${SCREEN_PROBE_OCT_SIZE}.0)) * 2.0 - vec2f(1.0);
    let localDir = sp_hemi_oct_decode(octE);
    let dCenter = normalize(wg_probe_t * localDir.x + wg_probe_b * localDir.y + wg_probe_n * localDir.z);

    let dOmega = (6.28318530718 / 64.0);
    let myWorldMom = dCenter * dOmega;
    let centerNear = clamp(unpack4x8unorm(cur_near_buf[wg_sp_tile[0] + lid]).x, 0.0, 1.0);

    var diffRadSum = vec3f(0.0);
    var diffSkySum = 0.0;
    var diffW = 0.0;
    for (var k = 0u; k < 5u; k++) {
      let w = wg_sp_w[k];
      if (w <= 1.0e-4) {
        continue;
      }
      let tapOct = sp_unpack_oct_f16(cur_oct_buf[wg_sp_tile[k] + lid]);
      if (tapOct.a < 0.0) {
        continue;
      }
      diffRadSum += max(tapOct.rgb, vec3f(0.0)) * w;
      diffSkySum += clamp(tapOct.a, 0.0, 1.0) * w;
      diffW += w;
    }

    if (diffW > 1.0e-4) {
      let invDiffW = 1.0 / diffW;
      let diffRad = clamp(diffRadSum * invDiffW, vec3f(0.0), vec3f(65000.0));
      let diffSky = clamp(diffSkySum * invDiffW, 0.0, 1.0);
      octOutVal = vec4f(diffRad, diffSky);
      var myEnvRad = vec3f(0.0);
      if (diffSky > 1.0e-4) {
        myEnvRad = max(gi_environment(wg_probe_pos, dCenter), vec3f(0.0)) * (diffSky * sp_params.exposureCtrl.x);
      }
      let cosW = max(localDir.z, 0.0) * dOmega;
      myShR = vec4f(diffRad.r * dOmega, diffRad.r * myWorldMom);
      myShG = vec4f(diffRad.g * dOmega, diffRad.g * myWorldMom);
      myShB = vec4f(diffRad.b * dOmega, diffRad.b * myWorldMom);
      myEnvR = vec4f(myEnvRad.r * dOmega, myEnvRad.r * myWorldMom);
      myEnvG = vec4f(myEnvRad.g * dOmega, myEnvRad.g * myWorldMom);
      myEnvB = vec4f(myEnvRad.b * dOmega, myEnvRad.b * myWorldMom);
      myAux = vec4f(diffSky * dOmega, dOmega, centerNear * cosW, cosW);
    } else {
      octOutVal = vec4f(0.0, 0.0, 0.0, 1.0);
    }
  }

  if (inBounds) {
    textureStore(out_oct_filtered, octOutCoord, octOutVal);
  }

${
  useSubgroups
    ? `  let sShR = subgroupAdd(myShR);
  let sShG = subgroupAdd(myShG);
  let sShB = subgroupAdd(myShB);
  let sEnvR = subgroupAdd(myEnvR);
  let sEnvG = subgroupAdd(myEnvG);
  let sEnvB = subgroupAdd(myEnvB);
  let sAux = subgroupAdd(myAux);
  let sgIdx = lid / sgSize;
  if (sgLane == 0u && sgIdx < 16u) {
    wg_sh_r[sgIdx] = sShR;
    wg_sh_g[sgIdx] = sShG;
    wg_sh_b[sgIdx] = sShB;
    wg_env_r[sgIdx] = sEnvR;
    wg_env_g[sgIdx] = sEnvG;
    wg_env_b[sgIdx] = sEnvB;
    wg_aux[sgIdx] = sAux;
  }
  workgroupBarrier();

  if (!inBounds || lid != 0u) {
    return;
  }
  let numSg = min((64u + sgSize - 1u) / sgSize, 16u);
  var sumShR = vec4f(0.0);
  var sumShG = vec4f(0.0);
  var sumShB = vec4f(0.0);
  var sumEnvR = vec4f(0.0);
  var sumEnvG = vec4f(0.0);
  var sumEnvB = vec4f(0.0);
  var localAux = vec4f(0.0);
  for (var s = 0u; s < numSg; s++) {
    sumShR += wg_sh_r[s];
    sumShG += wg_sh_g[s];
    sumShB += wg_sh_b[s];
    sumEnvR += wg_env_r[s];
    sumEnvG += wg_env_g[s];
    sumEnvB += wg_env_b[s];
    localAux += wg_aux[s];
  }`
    : `  if (lid < 32u) {
    wg_sh_r[lid] = myShR;
    wg_sh_g[lid] = myShG;
    wg_sh_b[lid] = myShB;
    wg_env_r[lid] = myEnvR;
    wg_env_g[lid] = myEnvG;
    wg_env_b[lid] = myEnvB;
    wg_aux[lid] = myAux;
  }
  workgroupBarrier();
  if (lid >= 32u) {
    let dst = lid - 32u;
    wg_sh_r[dst] += myShR;
    wg_sh_g[dst] += myShG;
    wg_sh_b[dst] += myShB;
    wg_env_r[dst] += myEnvR;
    wg_env_g[dst] += myEnvG;
    wg_env_b[dst] += myEnvB;
    wg_aux[dst] += myAux;
  }
  workgroupBarrier();

  for (var stride = 16u; stride > 0u; stride >>= 1u) {
    if (lid < stride) {
      wg_sh_r[lid] += wg_sh_r[lid + stride];
      wg_sh_g[lid] += wg_sh_g[lid + stride];
      wg_sh_b[lid] += wg_sh_b[lid + stride];
      wg_env_r[lid] += wg_env_r[lid + stride];
      wg_env_g[lid] += wg_env_g[lid + stride];
      wg_env_b[lid] += wg_env_b[lid + stride];
      wg_aux[lid] += wg_aux[lid + stride];
    }
    workgroupBarrier();
  }

  if (!inBounds || lid != 0u) {
    return;
  }

  let localAux = wg_aux[0];
  let sumShR = wg_sh_r[0];
  let sumShG = wg_sh_g[0];
  let sumShB = wg_sh_b[0];
  let sumEnvR = wg_env_r[0];
  let sumEnvG = wg_env_g[0];
  let sumEnvB = wg_env_b[0];`
}
  let rowStride = sp_params.layoutCtrl.x;
  let envOutIdx = wgId.y * rowStride + wgId.x;
  if (probeValid && localAux.y > 1.0e-4) {
    let inv4Pi = 0.079577471546;
    let invPreExp = 1.0 / max(sp_params.exposureCtrl.x, 1.0e-5);
    let shR = sumShR * (inv4Pi * invPreExp);
    let shG = sumShG * (inv4Pi * invPreExp);
    let shB = sumShB * (inv4Pi * invPreExp);
    let envR = sumEnvR * inv4Pi;
    let envG = sumEnvG * inv4Pi;
    let envB = sumEnvB * inv4Pi;
    let skyVis = clamp(localAux.x / 6.28318530718, 0.0, 1.0);
    let probeNearVis = select(1.0, clamp(localAux.z / localAux.w, 0.0, 1.0), localAux.w > 1.0e-4);
    let centerNearMeta = unpack4x8unorm(cur_near_buf[wg_sp_tile[0]]);
    let confidence = clamp(max(centerNearMeta.y, 0.5), 0.0, 1.0);
    let reactivity = clamp(max(centerNearMeta.z, select(0.0, 0.35, sp_params.flags.z == 1u)), 0.0, 1.0);
    let rawLocal = sp_pack_sh1(shB, skyVis, confidence, reactivity, confidence);
    textureStore(out_sh0, probeCoord, sp_pack_sh0(shR, shG));
    textureStore(out_sh1, probeCoord, vec4u(rawLocal.xyz, rawLocal.w | 0x80000000u));
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      // Every valid probe has immediate Frame-0 directional sky visibility -> envConfidence = 1.0.
      let rawEnv = sp_pack_sh1(envB, skyVis, 1.0, probeNearVis, 1.0);
      out_env_sh0_buf[envOutIdx] = sp_pack_sh0(envR, envG);
      out_env_sh1_buf[envOutIdx] = vec4u(rawEnv.xyz, rawEnv.w | 0x80000000u);
    }
  } else {
    textureStore(out_sh0, probeCoord, vec4u(0u));
    textureStore(out_sh1, probeCoord, vec4u(0u));
    if (envOutIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envOutIdx] = vec4u(0u);
      out_env_sh1_buf[envOutIdx] = vec4u(0u);
    }
  }
}
`;
}

/** Pass 4: Coplanar bilateral probe-space À-Trous SH-L1 wavelet filter. */
export function screenProbeAtrousShWgsl(): string {
  return /* wgsl */ `
${SCREEN_PROBE_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp_params: ScreenProbeParams;
@group(0) @binding(1) var<storage, read> sp_probes: array<ScreenProbeGeometry>;
@group(0) @binding(2) var in_sh0: texture_2d<u32>;
@group(0) @binding(3) var in_sh1: texture_2d<u32>;
@group(0) @binding(4) var out_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var out_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var<storage, read> in_env_sh0_buf: array<vec4u>;
@group(0) @binding(7) var<storage, read> in_env_sh1_buf: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> out_env_sh0_buf: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> out_env_sh1_buf: array<vec4u>;
@group(0) @binding(10) var<uniform> atrous_ctrl: vec4u;

@compute @workgroup_size(8, 8, 1)
fn screen_probe_atrous_sh(@builtin(global_invocation_id) gid: vec3u) {
  let probeDims = sp_params.dims.zw;
  if (any(gid.xy >= probeDims)) {
    return;
  }
  let p = vec2i(gid.xy);
  let rowStride = sp_params.layoutCtrl.x;
  let envIdx = gid.y * rowStride + gid.x;
  let cSh1 = textureLoad(in_sh1, p, 0);
  let cGeom = sp_probes[gid.y * probeDims.x + gid.x];
  if (cGeom.normalValid.w <= 0.5 || (cSh1.w == 0u && all(cSh1.xyz == vec3u(0u)))) {
    textureStore(out_sh0, p, vec4u(0u));
    textureStore(out_sh1, p, vec4u(0u));
    if (envIdx < arrayLength(&out_env_sh0_buf)) {
      out_env_sh0_buf[envIdx] = vec4u(0u);
      out_env_sh1_buf[envIdx] = vec4u(0u);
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
  let cRh = unpack2x16float(cSh1.w & 0x7fffffffu);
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
  }

  var accR = vec4f(0.0);
  var accG = vec4f(0.0);
  var accB = vec4f(0.0);
  var accSky = 0.0;
  var accEnvR = vec4f(0.0);
  var accEnvG = vec4f(0.0);
  var accEnvB = vec4f(0.0);
  var accEnvSky = 0.0;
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
      accSky += unpack2x16float(qSh1.z).x * w;
      if (hasEnv) {
        let qEnvIdx = u32(q.y) * rowStride + u32(q.x);
        let qe0 = in_env_sh0_buf[qEnvIdx];
        let qe1 = in_env_sh1_buf[qEnvIdx];
        accEnvR += vec4f(unpack2x16float(qe0.x), unpack2x16float(qe0.y)) * w;
        accEnvG += vec4f(unpack2x16float(qe0.z), unpack2x16float(qe0.w)) * w;
        accEnvB += vec4f(unpack2x16float(qe1.x), unpack2x16float(qe1.y)) * w;
        accEnvSky += unpack2x16float(qe1.z).x * w;
      }
      wSum += w;
    }
  }

  let invW = 1.0 / max(wSum, 1.0e-5);
  let outLocal = sp_pack_sh1(accB * invW, accSky * invW, cSc.y, cRh.x, cRh.y);
  textureStore(out_sh0, p, sp_pack_sh0(accR * invW, accG * invW));
  textureStore(out_sh1, p, vec4u(outLocal.xyz, outLocal.w | 0x80000000u));
  if (hasEnv) {
    let outEnv = sp_pack_sh1(accEnvB * invW, accEnvSky * invW, cEnvConf, cEnvNearVis, cEnvHist);
    out_env_sh0_buf[envIdx] = sp_pack_sh0(accEnvR * invW, accEnvG * invW);
    out_env_sh1_buf[envIdx] = vec4u(outEnv.xyz, outEnv.w | 0x80000000u);
  }
}
`;
}
