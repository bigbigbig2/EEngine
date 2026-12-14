import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { prepareRendererProfile, readDevToolsFrames } from "../../.test-dist/devtools.js";
import { PACKED_CAMERA_TYPE } from "../../.test-dist/shaders/packed_camera.js";
import { GI_WORLD_TRACE_WGSL } from "../../.test-dist/shaders/gi/gi_world_trace.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";

/*
 * G2 Pre-Work Validation Experiment A (GTX 1650 Ti, 1080p Sponza):
 *   1. Tracing Pass Topology: Single-Dispatch Inline vs Two-Stage Subgroup Compact + Indirect
 *      across 3 scales (100 steady frames each with GPU timestamp-query):
 *      - Tier 1 (orig performance):      60x34 x 8 spp = 16,320 rays
 *      - Tier 2 (dense candidate perf): 120x68 x 4 spp = 32,640 rays
 *      - Tier 3 (quality):              120x68 x 8 spp = 65,280 rays
 *   2. 1080p Full-rate NativeSurface GI Consumer Delta:
 *      Binding populated SH-L1 probe textures (60x34 & 120x68, non-zero valid probes passing
 *      depth/normal pruning) vs globalIllumination: false (1x1 neutral early-out) across
 *      100 steady frames via NativeSurface scopes 191+192+193.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const ARCADE_POS = [-9, 1.5, 3.5];
const ARCADE_LOOK = [8, 1.8, 3.5];
const NATIVE_SCOPES = [191, 192, 193];
const BENCH_FRAMES = 100;
const WARMUP_FRAMES = 16;

const TIERS = [
  { name: "60x34x8", gridW: 60, gridH: 34, tileSize: 32, spp: 8 },
  { name: "120x68x4", gridW: 120, gridH: 68, tileSize: 16, spp: 4 },
  { name: "120x68x8", gridW: 120, gridH: 68, tileSize: 16, spp: 8 },
];

const SEED_WGSL = /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}

struct SeedPoint {
  position: vec3f,
  pad0: f32,
  normal: vec3f,
  pad1: f32,
}
@group(0) @binding(0) var<storage, read> seed_points: array<SeedPoint>;

@compute @workgroup_size(64)
fn seed_cells(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= arrayLength(&seed_points) { return; }
  let pt = seed_points[i];
  _ = gi_world_radiance(pt.position, pt.normal);
}
`;

const COMMON_SCREEN_TRACE_WGSL = /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}

struct BenchParams {
  dims: vec4u, // x=width, y=height, z=gridW, w=gridH
  cfg: vec4u,  // x=tileSize, y=spp, z=frameSeed, w=maxMip
}

struct MissRay {
  origin: vec3f,
  tStart: f32,
  direction: vec3f,
  probeIdx: u32,
}

struct ScreenHitResult {
  hit: bool,
  hitPixel: vec2i,
  hitZ: f32,
  safeWorldOrigin: vec3f,
}

fn bench_mix32(v: u32) -> u32 {
  var x = v;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn bench_unproject(uv: vec2f, z: f32, invVP: mat4x4f) -> vec3f {
  let clip = invVP * vec4f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, z, 1.0);
  return clip.xyz / clip.w;
}

fn bench_linear_depth(z: f32, invProj: mat4x4f) -> f32 {
  let clip = invProj * vec4f(0.0, 0.0, z, 1.0);
  return abs(clip.z / clip.w);
}

fn bench_project(worldPos: vec3f, vp: mat4x4f) -> vec4f {
  let clip = vp * vec4f(worldPos, 1.0);
  let ndc = clip.xyz / clip.w;
  return vec4f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z, clip.w);
}

fn bench_cosine_dir(n: vec3f, rayIdx: u32, spp: u32, frameSeed: u32) -> vec3f {
  let h = bench_mix32(rayIdx * 747796405u + frameSeed * 2891336453u);
  let u0 = f32(h & 0xffffu) * (1.0 / 65536.0);
  let u1 = f32(h >> 16u) * (1.0 / 65536.0);
  let cols = select(2u, 4u, spp > 4u);
  let rows = spp / cols;
  let u = (f32(rayIdx / cols) + u0) / f32(rows);
  let v = (f32(rayIdx % cols) + u1) / f32(cols);
  let r = sqrt(u);
  let phi = 6.283185307 * v;
  let z = sqrt(max(0.0, 1.0 - u));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.999);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return normalize(r * cos(phi) * t + r * sin(phi) * b + z * n);
}

fn bench_pick_probe_pixel(tileCoord: vec2u, tileSize: u32, ext: vec2u, frameSeed: u32, fullDepth: texture_depth_2d) -> vec2i {
  let jitterX = (frameSeed * 5u + tileCoord.y * 3u) % tileSize;
  let jitterY = (frameSeed * 7u + tileCoord.x * 5u) % tileSize;
  let first = vec2u(
    min(tileCoord.x * tileSize + jitterX, ext.x - 1u),
    min(tileCoord.y * tileSize + jitterY, ext.y - 1u)
  );
  if textureLoad(fullDepth, vec2i(first), 0) > 0.0 {
    return vec2i(first);
  }
  let stepPx = max(1u, tileSize / 4u);
  for (var sy = 0u; sy < 4u; sy++) {
    for (var sx = 0u; sx < 4u; sx++) {
      let cand = vec2u(
        min(tileCoord.x * tileSize + sx * stepPx + stepPx / 2u, ext.x - 1u),
        min(tileCoord.y * tileSize + sy * stepPx + stepPx / 2u, ext.y - 1u)
      );
      if textureLoad(fullDepth, vec2i(cand), 0) > 0.0 {
        return vec2i(cand);
      }
    }
  }
  return vec2i(-1);
}

fn bench_surface_normal(px: vec2i, zCenter: f32, worldPos: vec3f, ext: vec2i, cam: CommandEncoder, fullDepth: texture_depth_2d) -> vec3f {
  let pxR = min(px + vec2i(1, 0), ext - vec2i(1));
  let pxL = max(px - vec2i(1, 0), vec2i(0));
  let pxD = min(px + vec2i(0, 1), ext - vec2i(1));
  let pxU = max(px - vec2i(0, 1), vec2i(0));
  let zR = textureLoad(fullDepth, pxR, 0);
  let zL = textureLoad(fullDepth, pxL, 0);
  let zD = textureLoad(fullDepth, pxD, 0);
  let zU = textureLoad(fullDepth, pxU, 0);
  let useR = zR > 0.0 && (zL <= 0.0 || abs(zR - zCenter) <= abs(zCenter - zL));
  let useD = zD > 0.0 && (zU <= 0.0 || abs(zD - zCenter) <= abs(zCenter - zU));
  let hPx = select(pxL, pxR, useR);
  let vPx = select(pxU, pxD, useD);
  let hZ = select(zL, zR, useR);
  let vZ = select(zU, zD, useD);
  if hZ <= 0.0 || vZ <= 0.0 {
    return vec3f(0.0, 1.0, 0.0);
  }
  let pH = bench_unproject((vec2f(hPx) + 0.5) / vec2f(ext), hZ, cam.view_projection_matrix_inverse);
  let pV = bench_unproject((vec2f(vPx) + 0.5) / vec2f(ext), vZ, cam.view_projection_matrix_inverse);
  var ddx = pH - worldPos;
  if !useR { ddx = -ddx; }
  var ddy = pV - worldPos;
  if !useD { ddy = -ddy; }
  var n = cross(ddy, ddx);
  if dot(n, n) < 1e-12 {
    return vec3f(0.0, 1.0, 0.0);
  }
  n = normalize(n);
  let toCam = cam.view_matrix_inverse[3].xyz - worldPos;
  if dot(n, toCam) < 0.0 { n = -n; }
  return n;
}

fn bench_depth_at_mip(cell: vec2i, mip: i32, fullDepth: texture_depth_2d, nearestDepth: texture_2d<f32>) -> f32 {
  if mip == 0 {
    return textureLoad(fullDepth, cell, 0);
  }
  return textureLoad(nearestDepth, cell, mip - 1).x;
}

fn bench_screen_trace(
  worldOrigin: vec3f,
  worldDir: vec3f,
  ext: vec2u,
  maxMip: i32,
  cam: CommandEncoder,
  fullDepth: texture_depth_2d,
  nearestDepth: texture_2d<f32>
) -> ScreenHitResult {
  var res: ScreenHitResult;
  res.hit = false;
  res.safeWorldOrigin = worldOrigin;
  let viewOrigin = (cam.view_matrix * vec4f(worldOrigin, 1.0)).xyz;
  let viewDir = (cam.view_matrix * vec4f(worldDir, 0.0)).xyz;
  var endDist = 16.0;
  if viewDir.z > 1e-5 {
    // Near plane clip before dividing by clip.w
    let nearZ = -0.08;
    if viewOrigin.z >= nearZ {
      return res;
    }
    endDist = min(endDist, (nearZ - viewOrigin.z) / viewDir.z * 0.95);
    if endDist <= 0.05 {
      return res;
    }
  }
  let p0 = bench_project(worldOrigin, cam.view_projection_matrix);
  let p1 = bench_project(worldOrigin + worldDir * endDist, cam.view_projection_matrix);
  if p0.w <= 0.0 || p1.w <= 0.0 {
    return res;
  }
  let origin = p0.xyz;
  let direction = p1.xyz - p0.xyz;
  if any(abs(direction.xy) < vec2f(0.0)) || all(abs(direction.xy) < vec2f(1e-7)) {
    return res;
  }
  let dims0 = vec2f(ext);
  let floorOffset = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
  let uvOffset = (0.005 / dims0) * select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
  let initPlane = (floor(origin.xy * dims0) + floorOffset) / dims0 + uvOffset;
  var tInit = vec2f(1e30);
  if abs(direction.x) > 1e-9 { tInit.x = (initPlane.x - origin.x) / direction.x; }
  if abs(direction.y) > 1e-9 { tInit.y = (initPlane.y - origin.y) / direction.y; }
  var dist = max(min(tInit.x, tInit.y), 0.0);
  var pos = origin + direction * dist;
  var mip = 0;
  var tLastClear = 0.0;
  let towardCamera = direction.z > 0.0;

  for (var iter = 0u; iter < 48u; iter++) {
    if !all(pos.xy > vec2f(0.0)) || !all(pos.xy < vec2f(1.0)) || pos.z <= 0.0 || pos.z >= 1.0 || dist >= 1.0 {
      res.safeWorldOrigin = worldOrigin + worldDir * (tLastClear * endDist);
      return res;
    }
    let mipDims = select(vec2u(textureDimensions(nearestDepth, mip - 1)), ext, mip == 0);
    let cellF = pos.xy * vec2f(mipDims);
    let cell = clamp(vec2i(cellF), vec2i(0), vec2i(mipDims) - vec2i(1));
    let surfZ = bench_depth_at_mip(cell, mip, fullDepth, nearestDepth);
    let xyPlane = (floor(cellF) + floorOffset) / vec2f(mipDims) + uvOffset;
    var inter = vec3f(1e30);
    if abs(direction.x) > 1e-9 { inter.x = (xyPlane.x - origin.x) / direction.x; }
    if abs(direction.y) > 1e-9 { inter.y = (xyPlane.y - origin.y) / direction.y; }
    if direction.z < -1e-9 && surfZ > 0.0 {
      inter.z = (surfZ - origin.z) / direction.z;
    }
    let nearest = min(min(inter.x, inter.y), inter.z);
    let above = surfZ < pos.z;
    let skipped = (bitcast<u32>(nearest) != bitcast<u32>(inter.z)) && above;
    if above {
      tLastClear = dist;
      dist = nearest;
      pos = origin + direction * dist;
    }
    if skipped {
      mip = min(mip + 1, maxMip);
    } else {
      if mip == 0 {
        let deltaPx = abs(pos.xy - origin.xy) * dims0;
        if surfZ <= 0.0 || all(deltaPx < vec2f(2.0)) || towardCamera {
          // Foreground back-face or self-hit / sky: advance past or exit safely from tLastClear
          if towardCamera {
            res.safeWorldOrigin = worldOrigin + worldDir * (tLastClear * endDist);
            return res;
          }
        } else {
          let linRay = bench_linear_depth(pos.z, cam.projection_matrix_inverse);
          let linSurf = bench_linear_depth(surfZ, cam.projection_matrix_inverse);
          if abs(linRay - linSurf) <= max(0.15, 0.04 * linSurf) {
            res.hit = true;
            res.hitPixel = cell;
            res.hitZ = surfZ;
            return res;
          }
          res.safeWorldOrigin = worldOrigin + worldDir * (tLastClear * endDist);
          return res;
        }
        // Step one pixel past self-hit or sky
        dist = max(dist, min(inter.x, inter.y));
        pos = origin + direction * dist;
      } else {
        mip--;
      }
    }
  }
  res.safeWorldOrigin = worldOrigin + worldDir * (tLastClear * endDist);
  return res;
}
`;

const INLINE_WGSL = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${COMMON_SCREEN_TRACE_WGSL}

@group(2) @binding(0) var bench_full_depth: texture_depth_2d;
@group(2) @binding(1) var bench_nearest_depth: texture_2d<f32>;
@group(2) @binding(2) var<uniform> bench_cam: CommandEncoder;
@group(2) @binding(3) var<uniform> bench_params: BenchParams;
@group(2) @binding(4) var<storage, read_write> bench_out: array<vec4f>;

@compute @workgroup_size(64)
fn inline_main(@builtin(global_invocation_id) id: vec3u) {
  let probeCount = bench_params.dims.z * bench_params.dims.w;
  let spp = bench_params.cfg.y;
  let totalRays = probeCount * spp;
  let gid = id.x;
  if gid >= totalRays { return; }
  let probeIdx = gid / spp;
  let raySub = gid % spp;
  let tileCoord = vec2u(probeIdx % bench_params.dims.z, probeIdx / bench_params.dims.z);
  let ext = bench_params.dims.xy;
  let px = bench_pick_probe_pixel(tileCoord, bench_params.cfg.x, ext, bench_params.cfg.z, bench_full_depth);
  if px.x < 0 {
    return;
  }
  let z = textureLoad(bench_full_depth, px, 0);
  let worldPos = bench_unproject((vec2f(px) + 0.5) / vec2f(ext), z, bench_cam.view_projection_matrix_inverse);
  let normal = bench_surface_normal(px, z, worldPos, vec2i(ext), bench_cam, bench_full_depth);
  let worldOrigin = worldPos + normal * 0.10;
  let worldDir = bench_cosine_dir(normal, raySub, spp, bench_params.cfg.z ^ probeIdx);
  let screenHit = bench_screen_trace(worldOrigin, worldDir, ext, i32(bench_params.cfg.w), bench_cam, bench_full_depth, bench_nearest_depth);
  var rad = vec3f(0.0);
  if screenHit.hit {
    let hitPos = bench_unproject((vec2f(screenHit.hitPixel) + 0.5) / vec2f(ext), screenHit.hitZ, bench_cam.view_projection_matrix_inverse);
    let hitN = bench_surface_normal(screenHit.hitPixel, screenHit.hitZ, hitPos, vec2i(ext), bench_cam, bench_full_depth);
    let c = gi_world_radiance(hitPos, hitN);
    if c.ready { rad = c.Lo; }
  } else {
    let sdfHit = gi_world_trace(screenHit.safeWorldOrigin, worldDir, 32.0);
    if sdfHit.kind == 0u {
      let c = gi_world_radiance(sdfHit.position, sdfHit.normal);
      if c.ready { rad = c.Lo; }
    } else if sdfHit.kind == 1u {
      rad = vec3f(0.15, 0.2, 0.3);
    }
  }
  bench_out[gid] = vec4f(rad, 1.0);
}
`;

const COMPACT_PASS_A_WGSL = /* wgsl */ `
enable subgroups;
${COMMON_SCREEN_TRACE_WGSL}

@group(0) @binding(0) var bench_full_depth: texture_depth_2d;
@group(0) @binding(1) var bench_nearest_depth: texture_2d<f32>;
@group(0) @binding(2) var<uniform> bench_cam: CommandEncoder;
@group(0) @binding(3) var<uniform> bench_params: BenchParams;
@group(0) @binding(4) var<storage, read_write> bench_out: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> bench_miss_rays: array<MissRay>;
@group(0) @binding(6) var<storage, read_write> bench_counters: array<atomic<u32>>; // 0: missCount, 1: validCount, 2: indirectX, 3: indirectY, 4: indirectZ

@compute @workgroup_size(64)
fn pass_a_main(@builtin(global_invocation_id) id: vec3u) {
  let probeCount = bench_params.dims.z * bench_params.dims.w;
  let spp = bench_params.cfg.y;
  let totalRays = probeCount * spp;
  let gid = id.x;
  var needWorld = false;
  var isValid = false;
  var safeOrigin = vec3f(0.0);
  var rayDir = vec3f(0.0, 1.0, 0.0);

  if gid < totalRays {
    let probeIdx = gid / spp;
    let raySub = gid % spp;
    let tileCoord = vec2u(probeIdx % bench_params.dims.z, probeIdx / bench_params.dims.z);
    let ext = bench_params.dims.xy;
    let px = bench_pick_probe_pixel(tileCoord, bench_params.cfg.x, ext, bench_params.cfg.z, bench_full_depth);
    if px.x >= 0 {
      isValid = true;
      let z = textureLoad(bench_full_depth, px, 0);
      let worldPos = bench_unproject((vec2f(px) + 0.5) / vec2f(ext), z, bench_cam.view_projection_matrix_inverse);
      let normal = bench_surface_normal(px, z, worldPos, vec2i(ext), bench_cam, bench_full_depth);
      let worldOrigin = worldPos + normal * 0.10;
      rayDir = bench_cosine_dir(normal, raySub, spp, bench_params.cfg.z ^ probeIdx);
      let screenHit = bench_screen_trace(worldOrigin, rayDir, ext, i32(bench_params.cfg.w), bench_cam, bench_full_depth, bench_nearest_depth);
      if screenHit.hit {
        let hitPos = bench_unproject((vec2f(screenHit.hitPixel) + 0.5) / vec2f(ext), screenHit.hitZ, bench_cam.view_projection_matrix_inverse);
        let hitN = bench_surface_normal(screenHit.hitPixel, screenHit.hitZ, hitPos, vec2i(ext), bench_cam, bench_full_depth);
        bench_out[gid] = vec4f(hitPos, f32(screenHit.hitPixel.x));
        _ = hitN;
      } else {
        needWorld = true;
        safeOrigin = screenHit.safeWorldOrigin;
      }
    }
  }

  let validAdd = subgroupAdd(select(0u, 1u, isValid));
  if subgroupElect() && validAdd > 0u {
    _ = atomicAdd(&bench_counters[1], validAdd);
  }
  let missCount = subgroupAdd(select(0u, 1u, needWorld));
  let missOffset = subgroupExclusiveAdd(select(0u, 1u, needWorld));
  var base = 0u;
  if subgroupElect() && missCount > 0u {
    base = atomicAdd(&bench_counters[0], missCount);
  }
  base = subgroupBroadcastFirst(base);
  if needWorld {
    bench_miss_rays[base + missOffset] = MissRay(safeOrigin, 0.0, rayDir, gid);
  }
}

@compute @workgroup_size(1)
fn prepare_indirect() {
  let missCount = atomicLoad(&bench_counters[0]);
  atomicStore(&bench_counters[2], (missCount + 63u) / 64u);
  atomicStore(&bench_counters[3], 1u);
  atomicStore(&bench_counters[4], 1u);
}
`;

const COMPACT_PASS_B_WGSL = /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}

struct MissRay {
  origin: vec3f,
  tStart: f32,
  direction: vec3f,
  probeIdx: u32,
}

@group(2) @binding(0) var<storage, read> bench_miss_rays: array<MissRay>;
@group(2) @binding(1) var<storage, read> bench_counters: array<u32>;
@group(2) @binding(2) var<storage, read_write> bench_out: array<vec4f>;

@compute @workgroup_size(64)
fn pass_b_main(@builtin(global_invocation_id) id: vec3u) {
  let idx = id.x;
  if idx >= bench_counters[0] { return; }
  let r = bench_miss_rays[idx];
  let hit = gi_world_trace(r.origin, r.direction, 32.0);
  var rad = vec3f(0.0);
  if hit.kind == 0u {
    let c = gi_world_radiance(hit.position, hit.normal);
    if c.ready { rad = c.Lo; }
  } else if hit.kind == 1u {
    rad = vec3f(0.15, 0.2, 0.3);
  }
  bench_out[r.probeIdx] = vec4f(rad, 1.0);
}
`;

const POPULATE_PROBE_GRID_WGSL = /* wgsl */ `
${COMMON_SCREEN_TRACE_WGSL}

@group(0) @binding(0) var pop_full_depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> pop_cam: CommandEncoder;
@group(0) @binding(2) var<uniform> pop_params: BenchParams;
@group(0) @binding(3) var pop_sh0: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(4) var pop_sh1: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(5) var pop_meta: texture_storage_2d<rgba16float, write>;

fn pop_oct_encode(n: vec3f) -> vec2f {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1e-20);
  if n.z < 0.0 {
    let signs = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * signs;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

@compute @workgroup_size(8, 8)
fn populate_probes(@builtin(global_invocation_id) id: vec3u) {
  let grid = pop_params.dims.zw;
  if any(id.xy >= grid) { return; }
  let ext = pop_params.dims.xy;
  let px = bench_pick_probe_pixel(id.xy, pop_params.cfg.x, ext, pop_params.cfg.z, pop_full_depth);
  if px.x < 0 {
    textureStore(pop_sh0, vec2i(id.xy), vec4u(0u));
    textureStore(pop_sh1, vec2i(id.xy), vec4u(0u));
    textureStore(pop_meta, vec2i(id.xy), vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }
  let z = textureLoad(pop_full_depth, px, 0);
  let worldPos = bench_unproject((vec2f(px) + 0.5) / vec2f(ext), z, pop_cam.view_projection_matrix_inverse);
  let normal = bench_surface_normal(px, z, worldPos, vec2i(ext), pop_cam, pop_full_depth);
  let viewDepth = max(-(pop_cam.view_matrix * vec4f(worldPos, 1.0)).z, 1e-4);
  // Populate realistic non-zero SH-L1 probe values so NativeSurface executes full SH-L1 path.
  let l0 = vec3f(0.24, 0.21, 0.18);
  let l1 = normal * 0.08;
  let sh0 = vec4u(
    pack2x16float(vec2f(l0.r, l1.x * 1.0)),
    pack2x16float(vec2f(l1.y * 1.0, l1.z * 1.0)),
    pack2x16float(vec2f(l0.g, l1.x * 0.9)),
    pack2x16float(vec2f(l1.y * 0.9, l1.z * 0.9))
  );
  let sh1 = vec4u(
    pack2x16float(vec2f(l0.b, l1.x * 0.8)),
    pack2x16float(vec2f(l1.y * 0.8, l1.z * 0.8)),
    pack2x16float(vec2f(0.65, 0.92)), // skyVis, confidence
    pack2x16float(vec2f(0.05, 0.0))   // reactivity, flags
  );
  textureStore(pop_sh0, vec2i(id.xy), sh0);
  textureStore(pop_sh1, vec2i(id.xy), sh1);
  textureStore(pop_meta, vec2i(id.xy), vec4f(pop_oct_encode(normal), viewDepth, 1.0));
}
`;

function statsMs(nsSamples) {
  const ms = nsSamples.map((v) => v / 1e6).sort((a, b) => a - b);
  const pick = (q) => ms.length ? Number(ms[Math.min(ms.length - 1, Math.floor(ms.length * q))].toFixed(4)) : null;
  const mean = ms.length ? Number((ms.reduce((s, v) => s + v, 0) / ms.length).toFixed(4)) : null;
  return { samples: ms.length, medianMs: pick(0.5), p95Ms: pick(0.95), meanMs: mean, minMs: ms[0] ?? null, maxMs: ms[ms.length - 1] ?? null };
}

function statsScopeTotals(rows, scopeIds) {
  const totals = [];
  const byScope = Object.fromEntries(scopeIds.map((id) => [id, []]));
  for (const row of rows) {
    if (row.outcome !== "submitted") continue;
    let sum = 0;
    let count = 0;
    for (const id of scopeIds) {
      const hit = row.timings?.find((t) => t.scopeId === id && t.status === "available");
      if (hit && Number.isFinite(hit.durationMs)) {
        sum += hit.durationMs;
        count++;
        byScope[id].push(hit.durationMs);
      }
    }
    if (count > 0) totals.push(sum);
  }
  totals.sort((a, b) => a - b);
  const pick = (arr, q) => arr.length ? Number(arr[Math.min(arr.length - 1, Math.floor(arr.length * q))].toFixed(4)) : null;
  const mean = (arr) => arr.length ? Number((arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(4)) : null;
  const perScope = {};
  for (const id of scopeIds) {
    const a = [...byScope[id]].sort((x, y) => x - y);
    perScope[id] = { samples: a.length, medianMs: pick(a, 0.5), p95Ms: pick(a, 0.95), meanMs: mean(a) };
  }
  return { samples: totals.length, medianMs: pick(totals, 0.5), p95Ms: pick(totals, 0.95), meanMs: mean(totals), perScope };
}

function buildSeedPoints() {
  const points = [];
  for (let x = -11; x <= 6; x += 0.5) {
    for (let z = -3.5; z <= 4.5; z += 0.5) {
      points.push({ position: [x, 0.0, z], normal: [0, 1, 0] });
      points.push({ position: [x, 4.0, z], normal: [0, -1, 0] });
    }
    for (let y = 0.5; y <= 3.5; y += 0.5) {
      points.push({ position: [x, y, 4.5], normal: [0, 0, -1] });
      points.push({ position: [x, y, -4.5], normal: [0, 0, 1] });
    }
  }
  return points;
}

export async function runGiG2PrepBenchGpu() {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const errors = [];
  let attachment;

  try {
    attachment = await release.attach(scene);
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

    if (!device.features.has("timestamp-query")) {
      throw new Error("GPU timestamp-query is required for G2 prep benchmark (no CPU fallback allowed)");
    }
    const subgroupsAvailable = device.features.has("subgroups");
    if (!subgroupsAvailable) {
      throw new Error("GPU subgroups feature is required for Compact subgroupExclusiveAdd path");
    }

    renderer.devtoolsPort.control.mode("live");
    const profile = prepareRendererProfile(renderer.devtools, {
      mode: "live", timestampEveryAttempts: 1, commandSpan: true, producerGroups: [],
    });
    renderer.devtools.registerProfile({
      ...renderer.devtools.profile(profile),
      id: "gi-g2-prep-bench",
      timestampScopes: [...NATIVE_SCOPES, 317, 318, 319, 321, 325, 326, 327],
    }, []);
    renderer.devtools.selectProfile("gi-g2-prep-bench");

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 65;
    camera.near = 0.05;
    camera.far = 200;
    camera.position.set(...ARCADE_POS);
    camera.lookAt({ x: ARCADE_LOOK[0], y: ARCADE_LOOK[1], z: ARCADE_LOOK[2] });
    camera.update();

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame never submitted");
      await device.queue.onSubmittedWorkDone();
    };

    // Wait for World SDF & SurfaceCache ready
    let state = null;
    for (let i = 0; i < 1500; i++) {
      await frame();
      state = renderer.globalIlluminationOracleWorldState(scene);
      if (state !== null && state.surfaceCache !== null) {
        const d = state.worldSdf.diagnostics;
        if (d.backlog === 0 && d.tilesComposed > 0 && d.directoryRows > 0 && state.surfaceCache.diagnostics.steps > 0) break;
      }
    }
    if (state === null || state.surfaceCache === null) throw new Error("GI World never became ready");

    // Seed cells along arcade corridor
    const seedPoints = buildSeedPoints();
    const seedWords = new Float32Array(seedPoints.length * 8);
    for (const [i, pt] of seedPoints.entries()) {
      seedWords.set([...pt.position, 0, ...pt.normal, 0], i * 8);
    }
    const seedBuf = device.createBuffer({ size: seedWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(seedBuf, 0, seedWords);
    const seedPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: SEED_WGSL }), entryPoint: "seed_cells" },
    });
    const cacheRes = state.surfaceCache.lookupResources;
    const enc = device.createCommandEncoder();
    const sp = enc.beginComputePass();
    sp.setPipeline(seedPipe);
    sp.setBindGroup(0, device.createBindGroup({ layout: seedPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: seedBuf } }] }));
    sp.setBindGroup(1, device.createBindGroup({
      layout: seedPipe.getBindGroupLayout(1),
      entries: [cacheRes.keys, cacheRes.life, cacheRes.geometry, cacheRes.material, cacheRes.indirect, cacheRes.sun, cacheRes.worldUniform, cacheRes.local]
        .map((buffer, binding) => ({ binding, resource: { buffer } })),
    }));
    sp.dispatchWorkgroups(Math.ceil(seedPoints.length / 64));
    sp.end();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    seedBuf.destroy();

    for (let i = 0; i < 40; i++) await frame();

    // Compile benchmark pipelines
    const inlinePipe = await device.createComputePipelineAsync({
      label: "gi-g2-bench inline",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: INLINE_WGSL }), entryPoint: "inline_main" },
    });
    const compactMod = device.createShaderModule({ code: COMPACT_PASS_A_WGSL });
    const passAPipe = await device.createComputePipelineAsync({
      label: "gi-g2-bench compact passA",
      layout: "auto",
      compute: { module: compactMod, entryPoint: "pass_a_main" },
    });
    const preparePipe = await device.createComputePipelineAsync({
      label: "gi-g2-bench compact prepare",
      layout: "auto",
      compute: { module: compactMod, entryPoint: "prepare_indirect" },
    });
    const passBPipe = await device.createComputePipelineAsync({
      label: "gi-g2-bench compact passB",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: COMPACT_PASS_B_WGSL }), entryPoint: "pass_b_main" },
    });
    const popPipe = await device.createComputePipelineAsync({
      label: "gi-g2-bench populate probes",
      layout: "auto",
      compute: { module: device.createShaderModule({ code: POPULATE_PROBE_GRID_WGSL }), entryPoint: "populate_probes" },
    });

    // Shared scratch buffers sized for max rays (8160 * 8 = 65280)
    const maxRays = 120 * 68 * 8;
    const outBuf = device.createBuffer({ size: maxRays * 16, usage: GPUBufferUsage.STORAGE });
    const missRayBuf = device.createBuffer({ size: maxRays * 32, usage: GPUBufferUsage.STORAGE });
    const counterBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const counterRead = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const paramBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const querySet = device.createQuerySet({ type: "timestamp", count: 8 });
    const resolveBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const timeRead = device.createBuffer({ size: 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const sdfGroup = (pipe) => {
      const sdf = state.worldSdf.tracingResources;
      return device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: sdf.fineTable } },
          { binding: 1, resource: { buffer: sdf.coarseTable } },
          { binding: 2, resource: sdf.fineAtlas.createView() },
          { binding: 3, resource: sdf.coarseAtlas.createView() },
          { binding: 4, resource: { buffer: sdf.window } },
          { binding: 7, resource: sdf.linearSampler },
          { binding: 8, resource: { buffer: sdf.sdfBlob } },
        ],
      });
    };
    const cacheGroup = (pipe) => {
      const c = state.surfaceCache.lookupResources;
      return device.createBindGroup({
        layout: pipe.getBindGroupLayout(1),
        entries: [c.keys, c.life, c.geometry, c.material, c.indirect, c.sun, c.worldUniform, c.local]
          .map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
    };

    // --- Experiment A.1: Inline vs Compact across 3 probe scales ---
    const topologyResults = [];
    for (const tier of TIERS) {
      const totalRays = tier.gridW * tier.gridH * tier.spp;
      const groups = Math.ceil(totalRays / 64);

      for (const mode of ["inline", "compact"]) {
        const inlineNs = [];
        const passANs = [];
        const prepNs = [];
        const passBNs = [];
        const totalNs = [];
        const missCounts = [];
        const validCounts = [];

        for (let iter = 0; iter < WARMUP_FRAMES + BENCH_FRAMES; iter++) {
          const recording = iter >= WARMUP_FRAMES;
          let activeHookRan = false;
          renderer.setGlobalIlluminationOracleHooks(scene, {
            encodeHook: (command, res) => {
              if (!res.nearest) return;
              activeHookRan = true;
              const maxMip = Math.min(5, res.nearest.mipLevelCount);
              device.queue.writeBuffer(paramBuf, 0, new Uint32Array([
                res.width, res.height, tier.gridW, tier.gridH,
                tier.tileSize, tier.spp, (res.frameIndex >>> 0) & 0xffff, maxMip,
              ]));
              const encCmd = command.gpu_encoder;
              if (mode === "inline") {
                const p = encCmd.beginComputePass({
                  label: `bench inline ${tier.name}`,
                  timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
                });
                p.setPipeline(inlinePipe);
                p.setBindGroup(0, sdfGroup(inlinePipe));
                p.setBindGroup(1, cacheGroup(inlinePipe));
                p.setBindGroup(2, device.createBindGroup({
                  layout: inlinePipe.getBindGroupLayout(2),
                  entries: [
                    { binding: 0, resource: res.depth.createView() },
                    { binding: 1, resource: res.nearest.createView() },
                    { binding: 2, resource: { buffer: res.camera } },
                    { binding: 3, resource: { buffer: paramBuf } },
                    { binding: 4, resource: { buffer: outBuf } },
                  ],
                }));
                p.dispatchWorkgroups(groups);
                p.end();
                if (recording) {
                  encCmd.resolveQuerySet(querySet, 0, 2, resolveBuf, 0);
                  encCmd.copyBufferToBuffer(resolveBuf, 0, timeRead, 0, 16);
                }
              } else {
                command.clearBuffer(counterBuf, 0, 32);
                const gA = device.createBindGroup({
                  layout: passAPipe.getBindGroupLayout(0),
                  entries: [
                    { binding: 0, resource: res.depth.createView() },
                    { binding: 1, resource: res.nearest.createView() },
                    { binding: 2, resource: { buffer: res.camera } },
                    { binding: 3, resource: { buffer: paramBuf } },
                    { binding: 4, resource: { buffer: outBuf } },
                    { binding: 5, resource: { buffer: missRayBuf } },
                    { binding: 6, resource: { buffer: counterBuf } },
                  ],
                });
                const pA = encCmd.beginComputePass({
                  label: `bench compact passA ${tier.name}`,
                  timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
                });
                pA.setPipeline(passAPipe);
                pA.setBindGroup(0, gA);
                pA.dispatchWorkgroups(groups);
                pA.end();

                const pPrep = encCmd.beginComputePass({
                  label: `bench compact prepare ${tier.name}`,
                  timestampWrites: { querySet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 },
                });
                pPrep.setPipeline(preparePipe);
                pPrep.setBindGroup(0, device.createBindGroup({
                  layout: preparePipe.getBindGroupLayout(0),
                  entries: [{ binding: 6, resource: { buffer: counterBuf } }],
                }));
                pPrep.dispatchWorkgroups(1);
                pPrep.end();

                const pB = encCmd.beginComputePass({
                  label: `bench compact passB ${tier.name}`,
                  timestampWrites: { querySet, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 },
                });
                pB.setPipeline(passBPipe);
                pB.setBindGroup(0, sdfGroup(passBPipe));
                pB.setBindGroup(1, cacheGroup(passBPipe));
                pB.setBindGroup(2, device.createBindGroup({
                  layout: passBPipe.getBindGroupLayout(2),
                  entries: [
                    { binding: 0, resource: { buffer: missRayBuf } },
                    { binding: 1, resource: { buffer: counterBuf } },
                    { binding: 2, resource: { buffer: outBuf } },
                  ],
                }));
                pB.dispatchWorkgroupsIndirect(counterBuf, 8);
                pB.end();

                if (recording) {
                  encCmd.resolveQuerySet(querySet, 2, 6, resolveBuf, 0);
                  encCmd.copyBufferToBuffer(resolveBuf, 0, timeRead, 16, 48);
                  encCmd.copyBufferToBuffer(counterBuf, 0, counterRead, 0, 16);
                }
              }
            },
          });
          await frame();
          if (recording && activeHookRan) {
            await timeRead.mapAsync(GPUMapMode.READ);
            const ts = new BigUint64Array(timeRead.getMappedRange().slice(0));
            timeRead.unmap();
            if (mode === "inline") {
              inlineNs.push(Number(ts[1] - ts[0]));
            } else {
              const nsA = Number(ts[3] - ts[2]);
              const nsP = Number(ts[5] - ts[4]);
              const nsB = Number(ts[7] - ts[6]);
              passANs.push(nsA);
              prepNs.push(nsP);
              passBNs.push(nsB);
              totalNs.push(nsA + nsP + nsB);
              await counterRead.mapAsync(GPUMapMode.READ);
              const c = new Uint32Array(counterRead.getMappedRange().slice(0));
              counterRead.unmap();
              missCounts.push(c[0]);
              validCounts.push(c[1]);
            }
          }
        }
        renderer.setGlobalIlluminationOracleHooks(scene, { encodeHook: null });

        if (mode === "inline") {
          topologyResults.push({ tier: tier.name, totalRays, inline: statsMs(inlineNs) });
        } else {
          const entry = topologyResults[topologyResults.length - 1];
          const avgValid = validCounts.length ? validCounts.reduce((s, v) => s + v, 0) / validCounts.length : 0;
          const avgMiss = missCounts.length ? missCounts.reduce((s, v) => s + v, 0) / missCounts.length : 0;
          entry.compact = {
            passA: statsMs(passANs),
            prepare: statsMs(prepNs),
            passB: statsMs(passBNs),
            total: statsMs(totalNs),
          };
          entry.validRayCount = Math.round(avgValid);
          entry.missRayCount = Math.round(avgMiss);
          entry.screenHitRate = avgValid > 0 ? Number(((avgValid - avgMiss) / avgValid).toFixed(4)) : 0;
        }
      }
    }

    outBuf.destroy(); missRayBuf.destroy(); counterBuf.destroy(); counterRead.destroy();
    querySet.destroy(); resolveBuf.destroy(); timeRead.destroy();

    // --- Experiment A.2: NativeSurface 1080p Full-Rate Consumption Delta ---
    const createProbeGrid = (w, h, tileSize) => {
      const sh0 = device.createTexture({ label: `bench probe ${w}x${h} sh0`, size: [w, h], format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
      const sh1 = device.createTexture({ label: `bench probe ${w}x${h} sh1`, size: [w, h], format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
      const metaTex = device.createTexture({ label: `bench probe ${w}x${h} meta`, size: [w, h], format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
      return { w, h, tileSize, diffuse: sh0, visibility: sh1, identity: metaTex };
    };
    const grid60 = createProbeGrid(60, 34, 32);
    const grid120 = createProbeGrid(120, 68, 16);

    const populateOnce = async (grid) => {
      let done = false;
      renderer.setGlobalIlluminationOracleHooks(scene, {
        probeOverride: null,
        encodeHook: (command, res) => {
          if (done) return;
          done = true;
          device.queue.writeBuffer(paramBuf, 0, new Uint32Array([res.width, res.height, grid.w, grid.h, grid.tileSize, 1, 7, 0]));
          const p = command.gpu_encoder.beginComputePass({ label: `populate ${grid.w}x${grid.h}` });
          p.setPipeline(popPipe);
          p.setBindGroup(0, device.createBindGroup({
            layout: popPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: res.depth.createView() },
              { binding: 1, resource: { buffer: res.camera } },
              { binding: 2, resource: { buffer: paramBuf } },
              { binding: 3, resource: grid.diffuse.createView() },
              { binding: 4, resource: grid.visibility.createView() },
              { binding: 5, resource: grid.identity.createView() },
            ],
          }));
          p.dispatchWorkgroups(Math.ceil(grid.w / 8), Math.ceil(grid.h / 8));
          p.end();
        },
      });
      await frame();
      renderer.setGlobalIlluminationOracleHooks(scene, { encodeHook: null });
    };
    await populateOnce(grid60);
    await populateOnce(grid120);

    const measureNative = async (label, setupFn) => {
      await setupFn();
      for (let i = 0; i < WARMUP_FRAMES; i++) await frame();
      const firstFrame = renderer.frame_count + 1;
      for (let i = 0; i < BENCH_FRAMES; i++) await frame();
      const lastFrame = renderer.frame_count;
      let rows = [];
      for (let w = 0; w < 30; w++) {
        rows = readDevToolsFrames(renderer.devtools, BENCH_FRAMES + 40)
          .filter((r) => r.context.rendererFrameIndex >= firstFrame && r.context.rendererFrameIndex <= lastFrame);
        if (rows.length >= BENCH_FRAMES && !rows.some((r) => r.timings?.some((t) => t.status === "pending"))) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return { label, ...statsScopeTotals(rows, NATIVE_SCOPES) };
    };

    const nativeNeutral1x1 = await measureNative("gi_true_neutral_1x1", async () => {
      renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
      renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: null });
    });
    const native60 = await measureNative("gi_true_probe_60x34", async () => {
      renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
      renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: grid60 });
    });
    const native120 = await measureNative("gi_true_probe_120x68", async () => {
      renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
      renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: grid120 });
    });
    const nativeGiOff = await measureNative("gi_false_off", async () => {
      renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: null, encodeHook: null });
      renderer.setGlobalIlluminationSettings({ enabled: false });
    });

    paramBuf.destroy();
    for (const g of [grid60, grid120]) {
      g.diffuse.destroy(); g.visibility.destroy(); g.identity.destroy();
    }

    const delta60VsOff = Number((native60.medianMs - nativeGiOff.medianMs).toFixed(4));
    const delta120VsOff = Number((native120.medianMs - nativeGiOff.medianMs).toFixed(4));
    const delta60VsNeutral = Number((native60.medianMs - nativeNeutral1x1.medianMs).toFixed(4));
    const delta120VsNeutral = Number((native120.medianMs - nativeNeutral1x1.medianMs).toFixed(4));

    return {
      scope: "G2 pre-work experiment A (1080p Sponza hardware timestamp-query)",
      hardware: "GTX 1650 Ti / WebGPU timestamp-query",
      resolution: { width: WIDTH, height: HEIGHT },
      framesPerCase: BENCH_FRAMES,
      topologyResults,
      nativeSurfaceResults: {
        giOff: nativeGiOff,
        giNeutral1x1: nativeNeutral1x1,
        probe60x34: native60,
        probe120x68: native120,
        delta60x34VsGiOffMs: delta60VsOff,
        delta120x68VsGiOffMs: delta120VsOff,
        delta60x34VsNeutralMs: delta60VsNeutral,
        delta120x68VsNeutralMs: delta120VsNeutral,
        p95Delta60x34VsGiOffMs: Number((native60.p95Ms - nativeGiOff.p95Ms).toFixed(4)),
        p95Delta120x68VsGiOffMs: Number((native120.p95Ms - nativeGiOff.p95Ms).toFixed(4)),
      },
      errors,
      passed: errors.length === 0,
    };
  } finally {
    try { renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: null, encodeHook: null }); } catch {}
    try { await renderer.releaseScene(scene); } catch {}
    await attachment?.detach();
    await release.close();
    renderer.destroy();
  }
}
