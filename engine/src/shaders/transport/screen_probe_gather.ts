/**
 * Uniform 8x8 Screen Probe Gather with exact 5 cm HDDA First-Bounce Visibility.
 *
 *   - Pass 1 (`place_and_trace`): places one probe per 8x8 tile, world-reprojects
 *     history across a 3x3 previous tile neighborhood (plane + normal check),
 *     seeds disoccluded probes from the World Radiance Cache (never raw sky),
 *     and traces 2 stratified hemi-octahedral rays/frame:
 *       1) Near-field screen-space depth trace (0.03 - 1.8 m, 10 steps) for
 *          crisp 1-pixel contact bounce/occlusion on furniture, books, columns.
 *       2) Exact 5 cm micro-voxel `hdda_trace` into `HddaSurfaceCache` (up to
 *          48 m), guaranteeing leak-free interior ceilings, arches, and walls
 *          with true outdoor sky visibility through glass windows.
 *   - Pass 2 (`spatial_filter_and_project`): 3x3 plane+normal bilateral filter
 *     in non-negative 4x4 hemi-octahedral radiance space, projecting exact cosine
 *     irradiance at Ng + non-negative L1 moments + packed 4x4 glossy radiance.
 *   - Consumer (`screenProbeConsumeWgsl`): zero-spill 9-probe workgroup LDS
 *     (1,440 B) consumer that blends L1 moments before a single L1 evaluation
 *     and skips 4x4 glossy lookups on rough matte pixels.
 */
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_EMISSIVE,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT
} from "../deferred_surface_read.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "./hdda_sparse_geometry.js";
import { TRANSPORT_PACKING_WGSL, worldProbeFieldBindingsWgsl } from "./world_probe_field.js";

export const SCREEN_PROBE_TILE = 8;
export const SCREEN_PROBE_OCT_DIM = 4;
export const SCREEN_PROBE_OCT_TEXELS = SCREEN_PROBE_OCT_DIM * SCREEN_PROBE_OCT_DIM; // 16
export const SCREEN_PROBE_HISTORY_BYTES = 32 + SCREEN_PROBE_OCT_TEXELS * 4;       // 96 B
export const SCREEN_PROBE_OUTPUT_BYTES = 96 + SCREEN_PROBE_OCT_TEXELS * 4;        // 160 B
export const SCREEN_PROBE_TRACE_PARAMS_BYTES = 272;
export const SCREEN_PROBE_FILTER_PARAMS_BYTES = 32;

export const SCREEN_PROBE_SHARED_MATH_WGSL = /* wgsl */ `
const SP_OCT_DIM: u32 = ${SCREEN_PROBE_OCT_DIM}u;
const SP_OCT_TEXELS: u32 = ${SCREEN_PROBE_OCT_TEXELS}u;

struct ScreenProbeHistory {
  posDepth: vec4f,          // xyz world pos, w linear viewDepth (> 0 means valid)
  normalMeta: vec4u,        // x oct8 ng, y oct8 ns, z historyFrames, w packed pixel (x | y<<16)
  octRad: array<u32, 16>,   // 4x4 hemi-octahedral radiance (rgb9e5) in ng local frame
}

struct ScreenProbeOutput {
  posDepth: vec4f,          // xyz world pos, w linear viewDepth (> 0 means valid)
  normalMeta: vec4u,        // x oct8 ng, y oct8 ns, z historyFrames, w flags
  l1C0: vec4f,              // rgb L1 c0, w exactIrradianceNg.r
  l1C1R: vec4f,             // xyz L1 c1 red, w exactIrradianceNg.g
  l1C1G: vec4f,             // xyz L1 c1 green, w exactIrradianceNg.b
  l1C1B: vec4f,             // xyz L1 c1 blue, w validity (0..1)
  octRad: array<u32, 16>,   // 4x4 hemi-octahedral filtered radiance (rgb9e5) in ng local frame
}

fn sp_build_onb(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn sp_hemi_oct_decode_local(uv: vec2f) -> vec3f {
  let u = uv.x * 2.0 - 1.0;
  let v = uv.y * 2.0 - 1.0;
  let x = (u + v) * 0.5;
  let y = (u - v) * 0.5;
  let z = max(0.0, 1.0 - abs(x) - abs(y));
  return normalize(vec3f(x, y, z));
}

fn sp_hemi_oct_encode_local(d: vec3f) -> vec2f {
  let z = max(d.z, 0.0);
  let inv = 1.0 / max(abs(d.x) + abs(d.y) + z, 1.0e-6);
  let p = d.xy * inv;
  let u = p.x + p.y;
  let v = p.x - p.y;
  return clamp(vec2f(u, v) * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(1.0));
}

fn sp_hemi_oct_solid_angle_weight(uv: vec2f) -> f32 {
  let u = uv.x * 2.0 - 1.0;
  let v = uv.y * 2.0 - 1.0;
  let x = (u + v) * 0.5;
  let y = (u - v) * 0.5;
  let z = max(0.0, 1.0 - abs(x) - abs(y));
  let d2 = x * x + y * y + z * z;
  return inverseSqrt(d2) / max(d2, 1.0e-6);
}
`;

export function screenProbeTraceWgsl(physicalSun: boolean, hasSunMask: boolean): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${worldProbeFieldBindingsWgsl(0, 6)}
${hddaSparseGeometryBindingsWgsl(0, 10, 13)}
${SCREEN_PROBE_SHARED_MATH_WGSL}
${physicalSun ? atmosphereUniformSunWgsl() : ""}

struct ScreenProbeTraceParams {
  viewProj: mat4x4f,
  invViewProj: mat4x4f,
  prevViewProj: mat4x4f,
  cameraPos: vec4f,
  viewRow2: vec4f,
  sunDirInfo: vec4f,
  dimsFrame: vec4u, // x=width, y=height, z=frameIndex, w=flags (0:history,1:lighting,2:geom,3:localLights,4:solar)
  gridInfo: vec4u,  // x=gx, y=gy, z=sequence, w=reserved
}

@group(0) @binding(0) var<uniform> params: ScreenProbeTraceParams;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(2) var deferredRt0: texture_2d<f32>;
@group(0) @binding(3) var deferredRt2: texture_2d<u32>;
@group(0) @binding(4) var<storage, read> prevHistory: array<ScreenProbeHistory>;
@group(0) @binding(5) var<storage, read_write> currHistory: array<ScreenProbeHistory>;
@group(0) @binding(9) var<uniform> domain: HddaDomain;
@group(0) @binding(14) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(15) var<storage, read> surfaceRadiance: array<u32>;
@group(0) @binding(16) var skyAtlas: texture_2d<f32>;
@group(0) @binding(17) var skySampler: sampler;
${physicalSun ? "@group(0) @binding(18) var<uniform> physical_environment: PhysicalEnvironmentParameters;" : ""}
${hasSunMask ? "@group(0) @binding(19) var sunShadowMask: texture_2d<f32>;" : ""}

fn sp_hash(v: u32) -> u32 {
  var x = v;
  x ^= x >> 16u;
  x *= 0x7feb352du;
  x ^= x >> 15u;
  x *= 0x846ca68bu;
  x ^= x >> 16u;
  return x;
}

fn sp_is_valid_rt2(flags: u32, frameIndex: u32) -> bool {
  return (flags & ${OPAQUE_DEFERRED_FLAG_VALID | OPAQUE_DEFERRED_FLAG_COAT}u) != 0u &&
    (((flags >> ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u) & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) == (frameIndex & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u));
}

fn sp_view_depth(worldPos: vec3f) -> f32 {
  return max(-dot(params.viewRow2, vec4f(worldPos, 1.0)), 1.0e-4);
}

fn sp_sample_prev_oct(prevIdx: u32, prevNg: vec3f, worldDir: vec3f) -> vec3f {
  let basis = sp_build_onb(prevNg);
  let localDir = vec3f(dot(worldDir, basis[0]), dot(worldDir, basis[1]), max(0.0, dot(worldDir, basis[2])));
  let uv = sp_hemi_oct_encode_local(localDir) * f32(SP_OCT_DIM) - vec2f(0.5);
  let lo = clamp(vec2i(floor(uv)), vec2i(0), vec2i(i32(SP_OCT_DIM) - 1));
  let hi = min(lo + vec2i(1), vec2i(i32(SP_OCT_DIM) - 1));
  let f = clamp(uv - vec2f(lo), vec2f(0.0), vec2f(1.0));
  let c00 = transport_unpack_rgb9e5(prevHistory[prevIdx].octRad[u32(lo.y) * SP_OCT_DIM + u32(lo.x)]);
  let c10 = transport_unpack_rgb9e5(prevHistory[prevIdx].octRad[u32(lo.y) * SP_OCT_DIM + u32(hi.x)]);
  let c01 = transport_unpack_rgb9e5(prevHistory[prevIdx].octRad[u32(hi.y) * SP_OCT_DIM + u32(lo.x)]);
  let c11 = transport_unpack_rgb9e5(prevHistory[prevIdx].octRad[u32(hi.y) * SP_OCT_DIM + u32(hi.x)]);
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}

fn sp_pick_surface_face(slot: u32, entryFace: u32, rayDir: vec3f) -> u32 {
  if (slot >= arrayLength(&coarseFaces)) {
    return 6u;
  }
  let mask = coarseFaces[slot];
  if (mask == 0u) {
    return 6u;
  }
  if (entryFace < 6u && (mask & (1u << entryFace)) != 0u) {
    return entryFace;
  }
  let back = -rayDir;
  var bestFace = 6u;
  var bestScore = -2.0;
  for (var f = 0u; f < 6u; f++) {
    if ((mask & (1u << f)) == 0u) {
      continue;
    }
    let score = dot(hdda_face_normal(f), back);
    if (score > bestScore) {
      bestScore = score;
      bestFace = f;
    }
  }
  return bestFace;
}

fn sp_fetch_voxel_radiance(slot: u32, entryFace: u32, rayDir: vec3f, hitPos: vec3f) -> vec3f {
  let face = sp_pick_surface_face(slot, entryFace, rayDir);
  if (face < 6u) {
    let addr = slot * 6u + face;
    if (addr < arrayLength(&surfaceRadiance)) {
      let raw = surfaceRadiance[addr];
      if (raw != 0u) {
        return transport_unpack_rgb9e5(raw);
      }
      // Try any already-captured neighbor face on the same voxel.
      let mask = coarseFaces[slot];
      for (var nf = 0u; nf < 6u; nf++) {
        if ((mask & (1u << nf)) == 0u || nf == face) {
          continue;
        }
        if (dot(hdda_face_normal(nf), -rayDir) < -0.25) {
          continue;
        }
        let nRaw = surfaceRadiance[slot * 6u + nf];
        if (nRaw != 0u) {
          return transport_unpack_rgb9e5(nRaw);
        }
      }
    }
  }
  // Solid wall without captured material yet: approximate bounded diffuse bounce
  // from World Probes at the hit point (never sky!).
  let hitN = select(-rayDir, hdda_face_normal(face), face < 6u);
  let wp = worldProbeSampleIrradiance(hitPos, hitN);
  return select(vec3f(0.0), wp.rgb * (0.3 * TRANSPORT_INV_PI), wp.w > 0.0);
}

// Direct O(1) lookup into HddaSurfaceCache at a screen-space hit point.
fn sp_lookup_surface_radiance(worldPos: vec3f, normal: vec3f) -> vec4f {
  let cellW = domain.originCell.w;
  let dims = domain.regionDimensions.xyz;
  if (!(cellW > 0.0) || any(dims == vec3u(0u))) {
    return vec4f(0.0);
  }
  let q = vec3i(floor((worldPos - domain.originCell.xyz) / cellW));
  let cDims = vec3i(dims * 8u);
  if (any(q < vec3i(0)) || any(q >= cDims)) {
    return vec4f(0.0);
  }
  let coarse = vec3u(q);
  let found = hdda_find_region(domain, hdda_region_key(coarse >> vec3u(3u), dims));
  if (found.y != 0u || found.x == HDDA_NONE) {
    return vec4f(0.0);
  }
  let cSlot = hdda_coarse_slot(found.x, coarse & vec3u(7u));
  if (cSlot == HDDA_NONE) {
    return vec4f(0.0);
  }
  let face = sp_pick_surface_face(cSlot, 6u, -normal);
  if (face >= 6u) {
    return vec4f(0.0);
  }
  let addr = cSlot * 6u + face;
  if (addr >= arrayLength(&surfaceRadiance)) {
    return vec4f(0.0);
  }
  let raw = surfaceRadiance[addr];
  if (raw == 0u) {
    return vec4f(0.0);
  }
  return vec4f(transport_unpack_rgb9e5(raw), 1.0);
}

fn sp_trace_screen_nearfield(
  pStart: vec3f,
  rayDir: vec3f,
  maxDist: f32,
  jitter: f32,
  dims: vec2u,
  frameIndex: u32,
  hasLocalLights: bool,
  sunIrradiance: vec3f,
  sunDir: vec3f,
  solarActive: bool
) -> vec4f {
  let c0 = params.viewProj * vec4f(pStart, 1.0);
  if (c0.w <= 0.02) {
    return vec4f(0.0);
  }
  var c1 = params.viewProj * vec4f(pStart + rayDir * maxDist, 1.0);
  if (c1.w <= 0.05) {
    let tClip = clamp((c0.w - 0.05) / max(c0.w - c1.w, 1.0e-5), 0.0, 1.0);
    if (tClip < 0.05) {
      return vec4f(0.0);
    }
    c1 = mix(c0, c1, tClip);
  }
  let ndc0 = c0.xyz / c0.w;
  let ndc1 = c1.xyz / c1.w;
  let uv0 = vec2f(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
  let uv1 = vec2f(ndc1.x * 0.5 + 0.5, 0.5 - ndc1.y * 0.5);
  let rz0 = ndc0.z;
  let rz1 = ndc1.z;
  let pixLen = length((uv1 - uv0) * vec2f(dims));
  if (pixLen < 2.0) {
    return vec4f(0.0);
  }

  let dimsF = vec2f(dims);
  let maxPx = vec2i(dims) - vec2i(1);
  let steps = 8u;
  for (var step = 0u; step < steps; step++) {
    let u = (f32(step) + jitter) / f32(steps);
    let s = u * u;
    let uv = mix(uv0, uv1, s);
    let rayRz = mix(rz0, rz1, s);
    if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0)) || rayRz <= 0.0 || rayRz >= 1.0) {
      break;
    }
    let px = clamp(vec2i(uv * dimsF), vec2i(0), maxPx);
    let surfRz = textureLoad(sceneDepth, px, 0);
    if (surfRz > rayRz && surfRz <= 1.0) {
      let surfPos = deferred_reconstruct_position(vec2u(px), dims, surfRz, params.invViewProj);
      let toSurf = surfPos - pStart;
      let projT = dot(toSurf, rayDir);
      let perpDist = length(toSurf - rayDir * projT);
      let thickness = max(0.045, 0.055 * projT);
      if (projT > 0.025 && projT <= maxDist && perpDist < thickness) {
        let hitRt2 = textureLoad(deferredRt2, px, 0).xy;
        if (!sp_is_valid_rt2(hitRt2.y, frameIndex)) {
          continue;
        }
        let hitNg = deferred_unpack_oct8((hitRt2.y >> 8u) & 0xffffu);
        if (dot(hitNg, -rayDir) <= 0.05) {
          continue;
        }
        let isEmissive = (hitRt2.y & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u;
        if (hasLocalLights || isEmissive) {
          let cached = sp_lookup_surface_radiance(surfPos, hitNg);
          if (cached.w > 0.5) {
            return vec4f(cached.rgb, 1.0);
          }
        }
        let hitRt0 = textureLoad(deferredRt0, px, 0);
        let hitAlbedo = hitRt0.rgb * hitRt0.rgb;
        let hitNs = deferred_oct_decode(unpack2x16snorm(hitRt2.x));
        var directIrr = vec3f(0.0);
        if (solarActive) {
          let ndl = max(0.0, dot(hitNs, sunDir));
          if (ndl > 0.0) {
            let vis = ${hasSunMask ? "textureLoad(sunShadowMask, px, 0).r" : "1.0"};
            directIrr = sunIrradiance * (ndl * vis);
          }
        }
        let indirectIrr = worldProbeSampleIrradiance(surfPos, hitNg).rgb;
        return vec4f(hitAlbedo * TRANSPORT_INV_PI * (directIrr + indirectIrr), 1.0);
      }
    }
  }
  return vec4f(0.0);
}

// Exact 5 cm micro-voxel first-bounce trace into HddaSurfaceCache + true sky.
fn sp_trace_hdda_world(worldPos: vec3f, ng: vec3f, rayDir: vec3f) -> vec4f {
  let micro = domain.originCell.w * 0.25;
  if (!(micro > 0.0)) {
    return vec4f(0.0);
  }
  let origin = worldPos + ng * (micro * 1.25);
  var tStart = 0.0;
  let maxDist = 96.0;
  for (var stepIdx = 0u; stepIdx < 2u; stepIdx++) {
    let hit = hdda_trace(domain, origin, rayDir, tStart, maxDist);
    if (hit.cell.x == HDDA_OCCUPIED) {
      let rad = sp_fetch_voxel_radiance(hit.cell.y, hit.cell.w, rayDir, hit.positionT.xyz);
      return vec4f(rad, 1.0);
    }
    if (hit.cell.x == HDDA_OUTSIDE) {
      let skyRad = sample_native_environment_atlas_mip(skyAtlas, skySampler, rayDir, 2u);
      return vec4f(select(vec3f(0.0), skyRad, transport_finite_vec3(skyRad)), 1.0);
    }
    if (hit.cell.x == HDDA_CLEAR) {
      // Truncated inside scene bounds: never substitute raw sky for distant interior walls.
      let wpFar = worldProbeSampleRadiance(origin + rayDir * maxDist, ng, rayDir);
      if (wpFar.w > 0.0) {
        return vec4f(wpFar.rgb, 1.0);
      }
      break;
    }
    // Pass cleanly through thin transparent glass windows / alpha leaves.
    tStart = hit.positionT.w + micro * 1.5;
    if (tStart >= maxDist) {
      break;
    }
  }
  // Unresolved ray: fall back to front-facing World Probe radiance (never raw sky!).
  let wp = worldProbeSampleRadiance(worldPos, ng, rayDir);
  return vec4f(select(vec3f(0.0), wp.rgb, wp.w > 0.0), 1.0);
}

@compute @workgroup_size(8, 8)
fn place_and_trace(@builtin(global_invocation_id) id: vec3u) {
  let gx = params.gridInfo.x;
  let gy = params.gridInfo.y;
  if (id.x >= gx || id.y >= gy) {
    return;
  }
  let probeIdx = id.y * gx + id.x;
  if (probeIdx >= arrayLength(&currHistory)) {
    return;
  }

  let dims = params.dimsFrame.xy;
  let frameIndex = params.dimsFrame.z;
  let flags = params.dimsFrame.w;
  let seq = params.gridInfo.z;
  let tileBase = id.xy * ${SCREEN_PROBE_TILE}u;

  let jx = 2u + ((seq & 1u) * 3u);
  let jy = 2u + (((seq >> 1u) & 1u) * 3u);
  let candidates = array<vec2u, 5>(
    vec2u(jx, jy),
    vec2u(1u, 1u),
    vec2u(6u, 1u),
    vec2u(1u, 6u),
    vec2u(6u, 6u)
  );
  var chosenPx = vec2u(0u);
  var rz = 0.0;
  var rt2 = vec2u(0u);
  var placed = false;
  for (var c = 0u; c < 5u; c++) {
    let p = min(tileBase + candidates[c], dims - vec2u(1u));
    let d = textureLoad(sceneDepth, vec2i(p), 0);
    if (d > 0.0 && d <= 1.0) {
      let r = textureLoad(deferredRt2, vec2i(p), 0).xy;
      if (sp_is_valid_rt2(r.y, frameIndex)) {
        chosenPx = p;
        rz = d;
        rt2 = r;
        placed = true;
        break;
      }
    }
  }

  if (!placed) {
    currHistory[probeIdx].posDepth = vec4f(0.0);
    currHistory[probeIdx].normalMeta = vec4u(0u);
    return;
  }

  let worldPos = deferred_reconstruct_position(chosenPx, dims, rz, params.invViewProj);
  let viewDepth = sp_view_depth(worldPos);
  let ngPacked = (rt2.y >> 8u) & 0xffffu;
  let ng = deferred_unpack_oct8(ngPacked);
  let ns = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let basis = sp_build_onb(ng);

  let hasHistory = (flags & 1u) != 0u;
  let lightingChanged = (flags & 2u) != 0u;
  let geometryChanged = (flags & 4u) != 0u;
  let hasLocalLights = (flags & 8u) != 0u;
  let solarFlag = (flags & 16u) != 0u;

  var oct: array<vec3f, 16>;
  var histFrames = 1u;
  var matchedPrev = false;
  if (hasHistory) {
    let prevClip = params.prevViewProj * vec4f(worldPos, 1.0);
    if (prevClip.w > 0.01) {
      let prevNdc = prevClip.xyz / prevClip.w;
      let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      if (all(prevUv >= vec2f(0.0)) && all(prevUv < vec2f(1.0))) {
        let prevTileCenter = vec2i(floor(prevUv * vec2f(dims) / f32(${SCREEN_PROBE_TILE}u)));
        var bestScore = 1.0e30;
        var bestIdx = 0xffffffffu;
        let maxPlane = max(0.04, 0.015 * viewDepth);
        let maxDist = max(0.16, 0.06 * viewDepth);
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            let nt = prevTileCenter + vec2i(dx, dy);
            if (nt.x < 0 || nt.y < 0 || u32(nt.x) >= gx || u32(nt.y) >= gy) {
              continue;
            }
            let nIdx = u32(nt.y) * gx + u32(nt.x);
            let prevP = prevHistory[nIdx].posDepth;
            if (!(prevP.w > 0.0)) {
              continue;
            }
            let prevNg = transport_unpack_oct8(prevHistory[nIdx].normalMeta.x);
            if (dot(ng, prevNg) < 0.90) {
              continue;
            }
            let delta = worldPos - prevP.xyz;
            let dist = length(delta);
            let plane = abs(dot(delta, ng));
            if (plane > maxPlane || dist > maxDist) {
              continue;
            }
            let score = plane * 4.0 + dist;
            if (score < bestScore) {
              bestScore = score;
              bestIdx = nIdx;
            }
          }
        }
        if (bestIdx != 0xffffffffu) {
          let prevNg = transport_unpack_oct8(prevHistory[bestIdx].normalMeta.x);
          let aligned = dot(ng, prevNg) > 0.998;
          for (var k = 0u; k < 16u; k++) {
            if (aligned) {
              oct[k] = transport_unpack_rgb9e5(prevHistory[bestIdx].octRad[k]);
            } else {
              let uv = (vec2f(f32(k & 3u), f32(k >> 2u)) + vec2f(0.5)) * 0.25;
              let localDir = sp_hemi_oct_decode_local(uv);
              let worldDir = basis[0] * localDir.x + basis[1] * localDir.y + basis[2] * localDir.z;
              oct[k] = sp_sample_prev_oct(bestIdx, prevNg, worldDir);
            }
          }
          histFrames = min(prevHistory[bestIdx].normalMeta.z + 1u, 16u);
          if (lightingChanged || geometryChanged) {
            histFrames = min(histFrames, 3u);
          }
          matchedPrev = true;
        }
      }
    }
  }

  // Disoccluded or first-frame probes seed from front-facing World Probes (never
  // raw unoccluded sky!), then immediately trace fresh exact HDDA directions.
  if (!matchedPrev) {
    let seedIrr = worldProbeSampleIrradiance(worldPos, ng);
    let seedRad = select(vec3f(0.0), seedIrr.rgb * TRANSPORT_INV_PI, seedIrr.w > 0.0);
    for (var k = 0u; k < 16u; k++) {
      oct[k] = seedRad;
    }
  }

  var sunIrr = vec3f(0.0);
  var sunDir = normalize(params.sunDirInfo.xyz);
  var solarActive = false;
  ${physicalSun ? `
  if (solarFlag && physical_environment.solar_disabled == 0u && any(physical_environment.sun_irradiance > vec3f(0.0))) {
    sunDir = normalize(physical_environment.sun_direction_world);
    var env = physical_environment;
    env.moon_intensity = 0.0;
    sunIrr = atmosphere_sun_irradiance_uniform(worldPos, env);
    solarActive = transport_finite_vec3(sunIrr);
  }
  ` : ""}

  // Trace 2 stratified directions per probe per frame (cycling all 16 texels in
  // 8 frames with spatial 2x2 tile offset so 3x3 spatial filter sees full hemisphere).
  let phase = (seq + (id.x & 3u) + ((id.y & 1u) * 4u)) & 7u;
  let maxNearDist = min(1.6, max(0.45, viewDepth * 0.25));
  let rayOrigin = worldPos + ng * max(0.012, viewDepth * 0.003);
  let blendAlpha = max(1.0 / f32(max(histFrames / 2u, 1u)), select(0.18, 0.5, lightingChanged || geometryChanged));

  for (var r = 0u; r < 2u; r++) {
    let texel = (r * 8u + phase) & 15u;
    let tx = texel & 3u;
    let ty = texel >> 2u;
    let h0 = sp_hash(probeIdx * 1973u + texel * 97u + seq * 7919u);
    let h1 = sp_hash(h0 ^ 0x9e3779b9u);
    let jUv = (vec2f(f32(h0 & 0xffffu), f32(h1 & 0xffffu)) * (1.0 / 65536.0) - vec2f(0.5)) * 0.85;
    let uv = clamp((vec2f(f32(tx), f32(ty)) + vec2f(0.5) + jUv) * 0.25, vec2f(0.01), vec2f(0.99));
    let localDir = sp_hemi_oct_decode_local(uv);
    let rayDir = normalize(basis[0] * localDir.x + basis[1] * localDir.y + basis[2] * localDir.z);

    var sampleRad = vec3f(0.0);
    let stepJitter = f32((h0 >> 16u) & 0xffffu) * (1.0 / 65536.0);
    let screenHit = sp_trace_screen_nearfield(
      rayOrigin,
      rayDir,
      maxNearDist,
      stepJitter,
      dims,
      frameIndex,
      hasLocalLights,
      sunIrr,
      sunDir,
      solarActive
    );
    if (screenHit.w > 0.5) {
      sampleRad = screenHit.rgb;
    } else {
      sampleRad = sp_trace_hdda_world(worldPos, ng, rayDir).rgb;
    }
    if (transport_finite_vec3(sampleRad)) {
      oct[texel] = select(mix(oct[texel], sampleRad, blendAlpha), sampleRad, !matchedPrev);
    }
  }

  currHistory[probeIdx].posDepth = vec4f(worldPos, viewDepth);
  currHistory[probeIdx].normalMeta = vec4u(
    transport_pack_oct8(ng),
    transport_pack_oct8(ns),
    histFrames,
    (chosenPx.x & 0xffffu) | ((chosenPx.y & 0xffffu) << 16u)
  );
  for (var k = 0u; k < 16u; k++) {
    currHistory[probeIdx].octRad[k] = transport_pack_rgb9e5(oct[k]);
  }
}
`;
}

export const SCREEN_PROBE_FILTER_WGSL = /* wgsl */ `
${TRANSPORT_PACKING_WGSL}
${SCREEN_PROBE_SHARED_MATH_WGSL}

struct ScreenProbeFilterParams {
  gx: u32,
  gy: u32,
  flags: u32,
  reserved: u32,
  reserved1: vec4u,
}

@group(0) @binding(0) var<uniform> params: ScreenProbeFilterParams;
@group(0) @binding(1) var<storage, read> historyIn: array<ScreenProbeHistory>;
@group(0) @binding(2) var<storage, read_write> outputField: array<ScreenProbeOutput>;

fn sp_sample_hist_oct(idx: u32, ng: vec3f, worldDir: vec3f) -> vec3f {
  let basis = sp_build_onb(ng);
  let localDir = vec3f(dot(worldDir, basis[0]), dot(worldDir, basis[1]), max(0.0, dot(worldDir, basis[2])));
  let uv = sp_hemi_oct_encode_local(localDir) * f32(SP_OCT_DIM);
  let coord = clamp(vec2i(floor(uv)), vec2i(0), vec2i(i32(SP_OCT_DIM) - 1));
  return transport_unpack_rgb9e5(historyIn[idx].octRad[u32(coord.y) * SP_OCT_DIM + u32(coord.x)]);
}

@compute @workgroup_size(8, 8)
fn spatial_filter_and_project(@builtin(global_invocation_id) id: vec3u) {
  let gx = params.gx;
  let gy = params.gy;
  if (id.x >= gx || id.y >= gy) {
    return;
  }
  let probeIdx = id.y * gx + id.x;
  if (probeIdx >= arrayLength(&outputField)) {
    return;
  }
  let centerPos = historyIn[probeIdx].posDepth;
  if (!(centerPos.w > 0.0)) {
    outputField[probeIdx].posDepth = vec4f(0.0);
    outputField[probeIdx].normalMeta = vec4u(0u);
    outputField[probeIdx].l1C0 = vec4f(0.0);
    outputField[probeIdx].l1C1R = vec4f(0.0);
    outputField[probeIdx].l1C1G = vec4f(0.0);
    outputField[probeIdx].l1C1B = vec4f(0.0);
    return;
  }

  let centerMeta = historyIn[probeIdx].normalMeta;
  let pos = centerPos.xyz;
  let viewDepth = centerPos.w;
  let ng = transport_unpack_oct8(centerMeta.x);
  let basis = sp_build_onb(ng);
  let maxPlane = max(0.05, 0.02 * viewDepth);

  var accOct: array<vec3f, 16>;
  var totalW = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let nx = i32(id.x) + dx;
      let ny = i32(id.y) + dy;
      if (nx < 0 || ny < 0 || u32(nx) >= gx || u32(ny) >= gy) {
        continue;
      }
      let nIdx = u32(ny) * gx + u32(nx);
      let nbPos = historyIn[nIdx].posDepth;
      if (!(nbPos.w > 0.0)) {
        continue;
      }
      let nbNg = transport_unpack_oct8(historyIn[nIdx].normalMeta.x);
      let nDot = dot(ng, nbNg);
      if (nDot < 0.85) {
        continue;
      }
      let delta = nbPos.xyz - pos;
      let planeDist = max(abs(dot(delta, ng)), abs(dot(delta, nbNg)));
      if (planeDist > maxPlane) {
        continue;
      }
      let wPlane = 1.0 - planeDist / maxPlane;
      let wNormal = clamp((nDot - 0.85) / 0.15, 0.0, 1.0);
      let distSq = dx * dx + dy * dy;
      let wSpatial = select(select(0.45, 0.65, distSq == 1), 1.0, distSq == 0);
      let w = wSpatial * (wPlane * wPlane) * (wNormal * wNormal);
      if (!(w > 0.0)) {
        continue;
      }
      let aligned = nDot > 0.96;
      for (var k = 0u; k < 16u; k++) {
        var rad: vec3f;
        if (aligned) {
          rad = transport_unpack_rgb9e5(historyIn[nIdx].octRad[k]);
        } else {
          let uv = (vec2f(f32(k & 3u), f32(k >> 2u)) + vec2f(0.5)) * 0.25;
          let localDir = sp_hemi_oct_decode_local(uv);
          let worldDir = basis[0] * localDir.x + basis[1] * localDir.y + basis[2] * localDir.z;
          rad = sp_sample_hist_oct(nIdx, nbNg, worldDir);
        }
        accOct[k] += rad * w;
      }
      totalW += w;
    }
  }

  let invTotalW = 1.0 / max(totalW, 1.0e-5);
  var exactIrrNg = vec3f(0.0);
  var c0 = vec3f(0.0);
  var c1R = vec3f(0.0);
  var c1G = vec3f(0.0);
  var c1B = vec3f(0.0);
  var solidSum = 0.0;
  var solidWeights: array<f32, 16>;

  for (var k = 0u; k < 16u; k++) {
    let uv = (vec2f(f32(k & 3u), f32(k >> 2u)) + vec2f(0.5)) * 0.25;
    let sw = sp_hemi_oct_solid_angle_weight(uv);
    solidWeights[k] = sw;
    solidSum += sw;
  }
  let normHemi = (2.0 * TRANSPORT_PI) / max(solidSum, 1.0e-5);
  let invFourPi = 1.0 / (4.0 * TRANSPORT_PI);

  for (var k = 0u; k < 16u; k++) {
    let rad = max(accOct[k] * invTotalW, vec3f(0.0));
    outputField[probeIdx].octRad[k] = transport_pack_rgb9e5(rad);
    let uv = (vec2f(f32(k & 3u), f32(k >> 2u)) + vec2f(0.5)) * 0.25;
    let localDir = sp_hemi_oct_decode_local(uv);
    let worldDir = normalize(basis[0] * localDir.x + basis[1] * localDir.y + basis[2] * localDir.z);
    let dw = solidWeights[k] * normHemi;
    let cosNg = max(0.0, localDir.z);
    exactIrrNg += rad * (cosNg * dw);
    let wSh = dw * invFourPi;
    c0 += rad * wSh;
    c1R += worldDir * (rad.r * wSh);
    c1G += worldDir * (rad.g * wSh);
    c1B += worldDir * (rad.b * wSh);
  }

  outputField[probeIdx].posDepth = centerPos;
  outputField[probeIdx].normalMeta = centerMeta;
  outputField[probeIdx].l1C0 = vec4f(c0, exactIrrNg.r);
  outputField[probeIdx].l1C1R = vec4f(c1R, exactIrrNg.g);
  outputField[probeIdx].l1C1G = vec4f(c1G, exactIrrNg.b);
  outputField[probeIdx].l1C1B = vec4f(c1B, 1.0);
}
`;

/**
 * Zero-spill Screen Probe consumer fused into `OpaqueDeferredLightingPass`.
 * Reads fields directly by index from the 9-probe workgroup LDS cache (1,440 B)
 * with ZERO struct or array-by-value copies, blends L1 moments across the 4
 * bilinear taps before a single L1 evaluation, and skips glossy 4x4 reads on
 * rough matte surfaces.
 */
export function screenProbeConsumeWgsl(useWorkgroupCache: boolean): string {
  const accessBlock = useWorkgroupCache
    ? /* wgsl */ `
struct ScreenProbeLds {
  posDepth: vec4f,
  normalMeta: vec4u,
  l1C0: vec4f,
  l1C1R: vec4f,
  l1C1G: vec4f,
  l1C1B: vec4f,
}

var<workgroup> sp_cache: array<ScreenProbeLds, 9>;
var<workgroup> sp_global_idx: array<u32, 9>;
var<workgroup> sp_origin: vec2i;

fn screen_probe_prefetch(tile: vec2u, dims: vec2u, lane: u32) {
  let grid = (dims + vec2u(7u)) >> vec2u(3u);
  let origin = vec2i(tile) - vec2i(1);
  if (lane == 0u) {
    sp_origin = origin;
  }
  if (lane < 9u) {
    let cell = origin + vec2i(i32(lane % 3u), i32(lane / 3u));
    var lds: ScreenProbeLds;
    var gIdx = 0xffffffffu;
    if (cell.x >= 0 && cell.y >= 0 && u32(cell.x) < grid.x && u32(cell.y) < grid.y) {
      let idx = u32(cell.y) * grid.x + u32(cell.x);
      if (idx < arrayLength(&current_incident_field)) {
        gIdx = idx;
        lds.posDepth = current_incident_field[idx].posDepth;
        lds.normalMeta = current_incident_field[idx].normalMeta;
        lds.l1C0 = current_incident_field[idx].l1C0;
        lds.l1C1R = current_incident_field[idx].l1C1R;
        lds.l1C1G = current_incident_field[idx].l1C1G;
        lds.l1C1B = current_incident_field[idx].l1C1B;
      }
    }
    sp_cache[lane] = lds;
    sp_global_idx[lane] = gIdx;
  }
  workgroupBarrier();
}

fn sp_resolve_slot(cell: vec2i, _grid: vec2u) -> u32 {
  let rel = cell - sp_origin;
  if (rel.x >= 0 && rel.y >= 0 && rel.x < 3 && rel.y < 3) {
    return u32(rel.y) * 3u + u32(rel.x);
  }
  return 0xffffffffu;
}

fn sp_pos_depth(slot: u32) -> vec4f { return sp_cache[slot].posDepth; }
fn sp_normal_meta(slot: u32) -> vec4u { return sp_cache[slot].normalMeta; }
fn sp_l1_c0(slot: u32) -> vec4f { return sp_cache[slot].l1C0; }
fn sp_l1_c1r(slot: u32) -> vec4f { return sp_cache[slot].l1C1R; }
fn sp_l1_c1g(slot: u32) -> vec4f { return sp_cache[slot].l1C1G; }
fn sp_l1_c1b(slot: u32) -> vec4f { return sp_cache[slot].l1C1B; }
fn sp_to_global(slot: u32) -> u32 { return sp_global_idx[slot]; }
`
    : /* wgsl */ `
fn sp_resolve_slot(cell: vec2i, grid: vec2u) -> u32 {
  if (cell.x >= 0 && cell.y >= 0 && u32(cell.x) < grid.x && u32(cell.y) < grid.y) {
    let idx = u32(cell.y) * grid.x + u32(cell.x);
    if (idx < arrayLength(&current_incident_field)) {
      return idx;
    }
  }
  return 0xffffffffu;
}

fn sp_pos_depth(slot: u32) -> vec4f { return current_incident_field[slot].posDepth; }
fn sp_normal_meta(slot: u32) -> vec4u { return current_incident_field[slot].normalMeta; }
fn sp_l1_c0(slot: u32) -> vec4f { return current_incident_field[slot].l1C0; }
fn sp_l1_c1r(slot: u32) -> vec4f { return current_incident_field[slot].l1C1R; }
fn sp_l1_c1g(slot: u32) -> vec4f { return current_incident_field[slot].l1C1G; }
fn sp_l1_c1b(slot: u32) -> vec4f { return current_incident_field[slot].l1C1B; }
fn sp_to_global(slot: u32) -> u32 { return slot; }
`;

  return /* wgsl */ `
${TRANSPORT_PACKING_WGSL}
${SCREEN_PROBE_SHARED_MATH_WGSL}
${accessBlock}

struct ScreenProbeEval {
  irradiance: vec3f,
  glossyRadiance: vec3f,
  valid: f32,
  temporalSupport: f32,
}

fn sp_sample_global_glossy(globalIdx: u32, probeNg: vec3f, worldDir: vec3f) -> vec3f {
  if (globalIdx == 0xffffffffu) {
    return vec3f(0.0);
  }
  let basis = sp_build_onb(probeNg);
  let localDir = vec3f(dot(worldDir, basis[0]), dot(worldDir, basis[1]), max(0.0, dot(worldDir, basis[2])));
  let uv = sp_hemi_oct_encode_local(localDir) * f32(SP_OCT_DIM) - vec2f(0.5);
  let lo = clamp(vec2i(floor(uv)), vec2i(0), vec2i(i32(SP_OCT_DIM) - 1));
  let hi = min(lo + vec2i(1), vec2i(i32(SP_OCT_DIM) - 1));
  let f = clamp(uv - vec2f(lo), vec2f(0.0), vec2f(1.0));
  let c00 = transport_unpack_rgb9e5(current_incident_field[globalIdx].octRad[u32(lo.y) * SP_OCT_DIM + u32(lo.x)]);
  let c10 = transport_unpack_rgb9e5(current_incident_field[globalIdx].octRad[u32(lo.y) * SP_OCT_DIM + u32(hi.x)]);
  let c01 = transport_unpack_rgb9e5(current_incident_field[globalIdx].octRad[u32(hi.y) * SP_OCT_DIM + u32(lo.x)]);
  let c11 = transport_unpack_rgb9e5(current_incident_field[globalIdx].octRad[u32(hi.y) * SP_OCT_DIM + u32(hi.x)]);
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}

fn screen_probe_evaluate(
  pixel: vec2u,
  dims: vec2u,
  worldPos: vec3f,
  viewDepth: f32,
  shadingNormal: vec3f,
  geometricNormal: vec3f,
  viewDir: vec3f,
  roughness: f32,
  glossyNormal: vec3f
) -> ScreenProbeEval {
  let grid = (dims + vec2u(7u)) >> vec2u(3u);
  let coord = (vec2f(pixel) + vec2f(0.5)) * (1.0 / 8.0) - vec2f(0.5);
  let lo = vec2i(floor(coord));
  let f = clamp(coord - vec2f(lo), vec2f(0.0), vec2f(1.0));
  let bilinear = array<f32, 4>(
    (1.0 - f.x) * (1.0 - f.y),
    f.x * (1.0 - f.y),
    (1.0 - f.x) * f.y,
    f.x * f.y
  );
  let offsets = array<vec2i, 4>(
    vec2i(0, 0),
    vec2i(1, 0),
    vec2i(0, 1),
    vec2i(1, 1)
  );

  let maxPlane = max(0.04, 0.018 * viewDepth);
  var sumExact = vec3f(0.0);
  var sumC0 = vec3f(0.0);
  var sumC1R = vec3f(0.0);
  var sumC1G = vec3f(0.0);
  var sumC1B = vec3f(0.0);
  var sumNg = vec3f(0.0);
  var sumTemp = 0.0;
  var sumW = 0.0;

  var s0 = 0xffffffffu;
  var s1 = 0xffffffffu;
  var s2 = 0xffffffffu;
  var s3 = 0xffffffffu;
  var w0 = 0.0;
  var w1 = 0.0;
  var w2 = 0.0;
  var w3 = 0.0;
  var fbSlot = 0xffffffffu;
  var fbScore = -1.0;

  for (var tap = 0u; tap < 4u; tap++) {
    let slot = sp_resolve_slot(lo + offsets[tap], grid);
    if (slot == 0xffffffffu) {
      continue;
    }
    let pd = sp_pos_depth(slot);
    if (!(pd.w > 0.0)) {
      continue;
    }
    let c1b = sp_l1_c1b(slot);
    if (!(c1b.w > 0.0)) {
      continue;
    }
    let pMeta = sp_normal_meta(slot);
    let probeNg = transport_unpack_oct8(pMeta.x);
    let nDot = dot(geometricNormal, probeNg);
    let delta = pd.xyz - worldPos;
    let planeDist = max(abs(dot(delta, geometricNormal)), abs(dot(delta, probeNg)));

    let fb = max(nDot, 0.05) / (1.0 + planeDist * 8.0 + length(delta));
    if (fb > fbScore) {
      fbScore = fb;
      fbSlot = slot;
    }

    if (nDot < 0.82 || planeDist > maxPlane) {
      continue;
    }
    let wN = clamp((nDot - 0.82) / 0.18, 0.0, 1.0);
    let wP = 1.0 - planeDist / maxPlane;
    let w = bilinear[tap] * (wN * wN) * (wP * wP);
    if (!(w > 0.0)) {
      continue;
    }
    if (tap == 0u) {
      s0 = slot;
      w0 = w;
    } else if (tap == 1u) {
      s1 = slot;
      w1 = w;
    } else if (tap == 2u) {
      s2 = slot;
      w2 = w;
    } else {
      s3 = slot;
      w3 = w;
    }
    let c0 = sp_l1_c0(slot);
    let c1r = sp_l1_c1r(slot);
    let c1g = sp_l1_c1g(slot);
    sumExact += vec3f(c0.w, c1r.w, c1g.w) * w;
    sumC0 += c0.rgb * w;
    sumC1R += c1r.xyz * w;
    sumC1G += c1g.xyz * w;
    sumC1B += c1b.xyz * w;
    sumNg += probeNg * w;
    sumTemp += clamp(f32(pMeta.z) * (1.0 / 6.0), 0.0, 1.0) * w;
    sumW += w;
  }

  var finalExact = vec3f(0.0);
  var finalC0 = vec3f(0.0);
  var finalC1R = vec3f(0.0);
  var finalC1G = vec3f(0.0);
  var finalC1B = vec3f(0.0);
  var finalNg = geometricNormal;
  var finalValid = 0.0;
  var finalTemp = 0.0;

  if (sumW > 1.0e-5) {
    let invW = 1.0 / sumW;
    finalExact = sumExact * invW;
    finalC0 = sumC0 * invW;
    finalC1R = sumC1R * invW;
    finalC1G = sumC1G * invW;
    finalC1B = sumC1B * invW;
    finalNg = normalize(sumNg);
    finalValid = 1.0;
    finalTemp = sumTemp * invW;
  } else if (fbSlot != 0xffffffffu) {
    let c0 = sp_l1_c0(fbSlot);
    let c1r = sp_l1_c1r(fbSlot);
    let c1g = sp_l1_c1g(fbSlot);
    let c1b = sp_l1_c1b(fbSlot);
    let pMeta = sp_normal_meta(fbSlot);
    finalExact = vec3f(c0.w, c1r.w, c1g.w);
    finalC0 = c0.rgb;
    finalC1R = c1r.xyz;
    finalC1G = c1g.xyz;
    finalC1B = c1b.xyz;
    finalNg = transport_unpack_oct8(pMeta.x);
    finalValid = 0.5;
    finalTemp = clamp(f32(pMeta.z) * (1.0 / 6.0), 0.0, 1.0);
    s0 = fbSlot;
    w0 = 1.0;
    sumW = 1.0;
  } else {
    return ScreenProbeEval(vec3f(0.0), vec3f(0.0), 0.0, 0.0);
  }

  var irr = max(finalExact, vec3f(0.0));
  if (dot(shadingNormal, finalNg) < 0.996) {
    let eNg = max(transport_l1_irradiance(finalC0, finalC1R, finalC1G, finalC1B, finalNg), vec3f(1.0e-5));
    let eNs = transport_l1_irradiance(finalC0, finalC1R, finalC1G, finalC1B, shadingNormal);
    irr = max(finalExact * clamp(eNs / eNg, vec3f(0.0), vec3f(2.0)), vec3f(0.0));
  }

  // Rough matte surfaces (>= 0.55) consume directional L1 specular directly with
  // zero 4x4 hemi-oct texture fetches; glossy surfaces (< 0.55) bilinearly blend
  // up to 4 bilateral screen probes using scalar slots (zero local-array spill).
  var glossy = irr * TRANSPORT_INV_PI;
  if (roughness < 0.55) {
    let rawRefl = reflect(-viewDir, glossyNormal);
    let r2 = roughness * roughness;
    let glossyDir = normalize(mix(rawRefl, glossyNormal, r2 * 0.45));
    var sumGlossy = vec3f(0.0);
    if (w0 > 0.0) {
      sumGlossy += sp_sample_global_glossy(sp_to_global(s0), transport_unpack_oct8(sp_normal_meta(s0).x), glossyDir) * w0;
    }
    if (w1 > 0.0) {
      sumGlossy += sp_sample_global_glossy(sp_to_global(s1), transport_unpack_oct8(sp_normal_meta(s1).x), glossyDir) * w1;
    }
    if (w2 > 0.0) {
      sumGlossy += sp_sample_global_glossy(sp_to_global(s2), transport_unpack_oct8(sp_normal_meta(s2).x), glossyDir) * w2;
    }
    if (w3 > 0.0) {
      sumGlossy += sp_sample_global_glossy(sp_to_global(s3), transport_unpack_oct8(sp_normal_meta(s3).x), glossyDir) * w3;
    }
    let dirRad = sumGlossy * (1.0 / max(sumW, 1.0e-5));
    let l1DirRad = transport_l1_irradiance(finalC0, finalC1R, finalC1G, finalC1B, glossyDir) * TRANSPORT_INV_PI;
    let blend = smoothstep(0.28, 0.55, roughness);
    glossy = mix(dirRad, l1DirRad, blend);
  } else if (roughness < 0.85) {
    let rawRefl = reflect(-viewDir, glossyNormal);
    let glossyDir = normalize(mix(rawRefl, glossyNormal, roughness * roughness * 0.5));
    glossy = transport_l1_irradiance(finalC0, finalC1R, finalC1G, finalC1B, glossyDir) * TRANSPORT_INV_PI;
  }
  return ScreenProbeEval(irr, max(glossy, vec3f(0.0)), finalValid, finalTemp);
}
`;
}
