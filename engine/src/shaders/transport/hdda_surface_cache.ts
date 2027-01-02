/**
 * Persistent World Surface Material & Multi-Bounce Radiance Cache.
 *
 * Replaces `HddaSourceField`:
 *   1. Decouples one-time Native VM material capture (albedo, emission, 1.25 cm
 *      sub-cell anchor, oriented geometric normal) from per-frame relighting.
 *      Steady-state material capture cost drops to 0.00 ms once faces are cached.
 *   2. Fast direct + multi-bounce relighting evaluates Sun (via shared CSM PCSS
 *      with HDDA shadow fallback outside cascades), all active directional and
 *      local point/spot/rect lights (with HDDA shadow visibility), and previous-
 *      frame World Radiance Probes — ZERO Core8 rays for ordinary GI.
 */
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_WGSL,
  LIGHT_FLAG_SOURCE_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SHARED_WORLD_SUN_VISIBILITY_WGSL } from "../lighting/world_sun_visibility.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";
import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "./hdda_sparse_geometry.js";
import { TRANSPORT_PACKING_WGSL, worldProbeFieldBindingsWgsl } from "./world_probe_field.js";

export const HDDA_SURFACE_MATERIAL_BYTES = 16; // vec4u per face
export const HDDA_SURFACE_RADIANCE_BYTES = 4;  // u32 rgb9e5 per face
export const HDDA_CAPTURE_BUDGET = 8192;       // max faces material-captured per frame
export const HDDA_DEMAND_CAPACITY = 8192;      // max probe-demanded priority faces per frame
export const HDDA_RELIGHT_BUDGET = 65536;      // max faces relit per frame (top 8k reserved for newly captured)
export const HDDA_RELIGHT_SWEEP_CAP = HDDA_RELIGHT_BUDGET - HDDA_CAPTURE_BUDGET;
export const HDDA_PREPARE_PARAMS_BYTES = 32;
export const HDDA_RELIGHT_PARAMS_BYTES = 64;
export const HDDA_SPAN_DISPATCH_BYTES = 48;

export const HDDA_SURFACE_PREPARE_WGSL = /* wgsl */ `
const HDDA_MISSING_SLOT: u32 = 0xffffffffu;

struct SurfacePrepareParams {
  coarseCapacity: u32,
  frame: u32,
  captureBudget: u32,
  relightSweepCap: u32,
  demandCap: u32,
  relightStride: u32, // 4 in steady state, 2 on light change
  flags: u32,         // bit0=clearAll
  reserved: u32,
}

@group(0) @binding(0) var<uniform> params: SurfacePrepareParams;
@group(0) @binding(1) var<storage, read> coarseCells: array<vec4u>;
@group(0) @binding(2) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(3) var<storage, read> candidateFaces: array<u32>;
@group(0) @binding(4) var<storage, read_write> materialCache: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> radiance: array<u32>;
@group(0) @binding(6) var<storage, read> demandQueue: array<u32>;
@group(0) @binding(7) var<storage, read_write> captureQueue: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> relightQueue: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> captureMarks: array<atomic<u32>>;

fn try_enqueue_capture(addr: u32) {
  if (atomicLoad(&captureQueue[0]) >= params.captureBudget) {
    return;
  }
  let word = addr >> 5u;
  if (word >= arrayLength(&captureMarks)) {
    return;
  }
  let bit = 1u << (addr & 31u);
  let prev = atomicOr(&captureMarks[word], bit);
  if ((prev & bit) != 0u) {
    return;
  }
  let idx = atomicAdd(&captureQueue[0], 1u);
  if (idx < params.captureBudget && 8u + idx < arrayLength(&captureQueue)) {
    atomicStore(&captureQueue[8u + idx], addr);
  }
}

@compute @workgroup_size(64)
fn drain_demand(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let demandCount = min(demandQueue[0], params.demandCap);
  if (i >= demandCount || 8u + i >= arrayLength(&demandQueue)) {
    return;
  }
  let addr = demandQueue[8u + i];
  let slot = addr / 6u;
  if (slot >= params.coarseCapacity || addr >= arrayLength(&candidateFaces) || addr >= arrayLength(&materialCache)) {
    return;
  }
  if (coarseCells[slot].w == HDDA_MISSING_SLOT) {
    return;
  }
  let cand = candidateFaces[addr];
  if (cand == 0u) {
    return;
  }
  if (materialCache[addr].w != cand) {
    try_enqueue_capture(addr);
  }
}

@compute @workgroup_size(64)
fn sweep_faces(@builtin(global_invocation_id) id: vec3u) {
  let sweepStride = max(params.reserved, 1u);
  let slot = id.x * sweepStride + (params.frame % sweepStride);
  if (slot >= params.coarseCapacity || slot >= arrayLength(&coarseCells)) {
    return;
  }
  if (coarseCells[slot].w == HDDA_MISSING_SLOT) {
    return;
  }
  let faceMask = coarseFaces[slot];
  if (faceMask == 0u) {
    return;
  }
  let stride = max(params.relightStride, 1u);
  let relightThisSlot = (slot % stride) == (params.frame % stride);
  for (var f = 0u; f < 6u; f++) {
    if ((faceMask & (1u << f)) == 0u) {
      continue;
    }
    let addr = slot * 6u + f;
    let cand = candidateFaces[addr];
    if (cand == 0u) {
      continue;
    }
    let cached = materialCache[addr];
    if (cached.w != cand) {
      try_enqueue_capture(addr);
    } else if (relightThisSlot && (cached.z & 1u) != 0u) {
      if (atomicLoad(&relightQueue[0]) < params.relightSweepCap) {
        let dst = atomicAdd(&relightQueue[0], 1u);
        if (dst < params.relightSweepCap && 8u + dst < arrayLength(&relightQueue)) {
          atomicStore(&relightQueue[8u + dst], addr);
        }
      }
    }
  }
}

@compute @workgroup_size(64)
fn clear_dirty_slots(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  // Reuses demandQueue binding slot for dirtySlots when invalidating moving regions.
  let count = min(demandQueue[0], select(0u, arrayLength(&demandQueue) - 4u, arrayLength(&demandQueue) > 4u));
  if (i >= count) {
    return;
  }
  let slot = demandQueue[4u + i];
  if (slot >= params.coarseCapacity) {
    return;
  }
  for (var f = 0u; f < 6u; f++) {
    let addr = slot * 6u + f;
    materialCache[addr] = vec4u(0u);
    radiance[addr] = 0u;
  }
}
`;

/**
 * Generates indirect dispatch arguments for:
 *   - Chunked material capture (`captureArgs`, 48 B per span matching IncidentTransportPass ABI)
 *   - Relight queue (`relightArgs`, 16 B)
 */
export const HDDA_SURFACE_DISPATCH_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> config: vec4u; // x=maxCapture, y=span, z=relightBudget, w=reserved
@group(0) @binding(1) var<storage, read> queue: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: array<u32>;

@compute @workgroup_size(64)
fn capture_spans(@builtin(global_invocation_id) id: vec3u) {
  let spanIdx = id.x;
  let span = max(config.y, 1u);
  let numSpans = (config.x + span - 1u) / span;
  if (spanIdx >= numSpans || spanIdx * 12u + 11u >= arrayLength(&args)) {
    return;
  }
  let total = min(queue[0], config.x);
  let first = spanIdx * span;
  let n = select(0u, min(span, total - first), total > first);
  let base = spanIdx * 12u;
  // Match exact materials.encode & hddaSourceHit indirect ABI:
  // Words 0..3: 32-lane material bin indirect
  args[base + 0u] = select(0u, (n + 31u) / 32u, n > 0u);
  args[base + 1u] = 1u;
  args[base + 2u] = 1u;
  args[base + 3u] = n;
  // Words 4..7: 64-lane indirect (hddaSourceHit, encodeHitAttributes, storeMaterials)
  args[base + 4u] = select(0u, (n + 63u) / 64u, n > 0u);
  args[base + 5u] = 1u;
  args[base + 6u] = 1u;
  args[base + 7u] = n;
  // Words 8..11: 1-workgroup dispatch gate for materials.encode finalize/routing
  args[base + 8u] = select(0u, 1u, n > 0u);
  args[base + 9u] = 1u;
  args[base + 10u] = 1u;
  args[base + 11u] = n;
}

@compute @workgroup_size(1)
fn relight_args() {
  let total = min(queue[0], config.z);
  args[0] = select(0u, (total + 63u) / 64u, total > 0u);
  args[1] = 1u;
  args[2] = 1u;
  args[3] = total;
}
`;

export const HDDA_SURFACE_STORE_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${TRANSPORT_PACKING_WGSL}

@group(0) @binding(0) var<uniform> span: vec4u; // x=first, y=spanLength, z=countWordIndex, w=relightBudget
@group(0) @binding(1) var<uniform> domain: HddaDomain;
@group(0) @binding(2) var<storage, read> args: array<u32>;
@group(0) @binding(3) var<storage, read> rays: array<GiSceneRay>;
@group(0) @binding(4) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(5) var<storage, read> materials: array<GiSecondaryMaterial>;
@group(0) @binding(6) var<storage, read> coarseCells: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> materialCache: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> relightQueue: array<atomic<u32>>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let lane = id.x;
  if (lane >= span.y || span.z >= arrayLength(&args) || lane >= args[span.z]) {
    return;
  }
  let ray = rays[lane];
  let hit = hits[lane];
  let address = ray.rules.x;
  let candidate = ray.rules.w;
  if (candidate == 0u || address >= arrayLength(&materialCache)) {
    return;
  }
  let slot = address / 6u;
  let face = address % 6u;
  if (slot >= arrayLength(&coarseCells)) {
    return;
  }
  if (hit.identity.x != 1u) {
    // Mark permanently uncapturable faces (e.g. single-sided back-face / alpha)
    // as checked with flags=0 so sweep_faces never re-enqueues them every frame.
    materialCache[address] = vec4u(0u, 0u, 0u, candidate);
    return;
  }
  let m = materials[lane];
  if (m.energy.w != 1.0 && m.energy.w != 2.0) {
    return;
  }
  let emissiveOnly = m.energy.w == 2.0;
  let rawDiffuse = select(clamp(m.diffuse.xyz, vec3f(0.0), vec3f(1.0)), vec3f(0.0), emissiveOnly);
  let rawSpec = select(clamp(m.specular.xyz, vec3f(0.0), vec3f(1.0)), vec3f(0.0), emissiveOnly);
  // Preserve multi-bounce contribution from rough conductors/glossy metals without
  // over-energizing dielectrics (for diffuse=0.8, F0=0.04 => +0.004).
  let effAlbedo = clamp(rawDiffuse + rawSpec * (vec3f(1.0) - rawDiffuse) * 0.5, vec3f(0.0), vec3f(0.96));
  let emission = select(vec3f(0.0), max(m.emission.xyz, vec3f(0.0)), transport_finite_vec3(m.emission.xyz));

  let cell = coarseCells[slot].xyz;
  let lo = domain.originCell.xyz + vec3f(cell) * domain.originCell.w;
  let sub = clamp((ray.originNear.xyz - lo) / max(domain.originCell.w, 1.0e-5), vec3f(0.0), vec3f(1.0));
  let q = vec3u(round(sub * 15.0));

  let wo = hdda_face_normal(face);
  var ng = hit.attributes.geometric.xyz;
  if (dot(ng, ng) < 0.5) {
    ng = wo;
  } else {
    ng = normalize(ng);
    if (dot(ng, wo) < 0.0) {
      ng = -ng;
    }
  }
  let octN = transport_pack_oct8(ng);
  let receivesShadow = (hit.identity.w & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u;
  let doubleSided = (hit.identity.w & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let flags = 1u |
    select(0u, 2u, receivesShadow) |
    select(0u, 4u, doubleSided) |
    select(0u, 8u, emissiveOnly);
  let packedPosNormal = (q.x & 15u) | ((q.y & 15u) << 4u) | ((q.z & 15u) << 8u) | (octN << 12u) | (flags << 28u);

  materialCache[address] = vec4u(
    transport_pack_rgb9e5(effAlbedo),
    transport_pack_rgb9e5(emission),
    packedPosNormal,
    candidate
  );

  // Immediately schedule this newly captured face for relighting on this same frame.
  let dst = atomicAdd(&relightQueue[0], 1u);
  if (dst < span.w && 8u + dst < arrayLength(&relightQueue)) {
    atomicStore(&relightQueue[8u + dst], address);
  }
}
`;

export function hddaSurfaceRelightWgsl(physicalSun: boolean, hasCsm: boolean): string {
  return /* wgsl */ `
${INCIDENT_BRDF_CONSTANTS_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${PRIMARY_VISIBILITY_INCIDENT_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0, 6, 9)}
${worldProbeFieldBindingsWgsl(0, 12)}
${physicalSun ? atmosphereUniformSunWgsl() : ""}
${physicalSun && hasCsm ? VSM_SAMPLING_TYPES_WGSL + SHARED_WORLD_SUN_VISIBILITY_WGSL : ""}

struct RelightParams {
  frame: u32,
  localCount: u32,
  flags: u32, // bit0=solarEnabled, bit1=reset, bit2=lightingChanged, bit3=multiBounceEnabled
  relightBudget: u32,
  sunDirTan: vec4f, // xyz=sunDir, w=sunTanAngularRadius
  reserved0: vec4f,
  reserved1: vec4f,
}

@group(0) @binding(0) var<uniform> params: RelightParams;
@group(0) @binding(1) var<uniform> domain: HddaDomain;
@group(0) @binding(2) var<storage, read> relightQueue: array<u32>;
@group(0) @binding(3) var<storage, read> coarseCells: array<vec4u>;
@group(0) @binding(4) var<storage, read> materialCache: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> radiance: array<u32>;
@group(0) @binding(10) var<storage, read> node: array<u32>;
@group(0) @binding(11) var<storage, read> active_local: array<u32>;
${physicalSun ? "@group(0) @binding(15) var<uniform> physical_environment: PhysicalEnvironmentParameters;" : ""}
${physicalSun && hasCsm ? `
@group(0) @binding(16) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(17) var shadow_atlas: texture_depth_2d;
@group(0) @binding(18) var shadow_compare_sampler: sampler_comparison;
` : ""}

fn relight_hdda_visible(startPos: vec3f, dir: vec3f, maxDist: f32, micro: f32) -> f32 {
  if (!(maxDist > micro * 0.25)) {
    return 1.0;
  }
  var t = 0.0;
  for (var step = 0u; step < 3u; step++) {
    let hit = hdda_trace(domain, startPos, dir, t, maxDist);
    if (hit.cell.x == HDDA_OCCUPIED) {
      return 0.0;
    }
    if (hit.cell.x == HDDA_CLEAR || hit.cell.x == HDDA_OUTSIDE) {
      return 1.0;
    }
    // Pass through thin transparent/alpha micro-voxels (glass windows, lamp shades).
    t = hit.positionT.w + micro * 1.5;
    if (t >= maxDist) {
      return 1.0;
    }
  }
  return 1.0;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let item = id.x;
  let total = min(relightQueue[0], params.relightBudget);
  if (item >= total || 8u + item >= arrayLength(&relightQueue)) {
    return;
  }
  let addr = relightQueue[8u + item];
  let slot = addr / 6u;
  if (slot >= arrayLength(&coarseCells) || addr >= arrayLength(&materialCache) || addr >= arrayLength(&radiance)) {
    return;
  }
  let mat = materialCache[addr];
  let flags = (mat.z >> 28u) & 15u;
  if ((flags & 1u) == 0u) {
    return;
  }
  let emission = transport_unpack_rgb9e5(mat.y);
  let albedo = transport_unpack_rgb9e5(mat.x);
  if ((flags & 8u) != 0u || all(albedo <= vec3f(1.0e-6))) {
    radiance[addr] = transport_pack_valid_rgb9e5(emission);
    return;
  }

  let cell = coarseCells[slot].xyz;
  let sub = vec3f(
    f32(mat.z & 15u),
    f32((mat.z >> 4u) & 15u),
    f32((mat.z >> 8u) & 15u)
  ) * (1.0 / 15.0);
  let pos = domain.originCell.xyz + (vec3f(cell) + sub) * domain.originCell.w;
  let ng = transport_unpack_oct8((mat.z >> 12u) & 0xffffu);
  let receivesShadow = (flags & 2u) != 0u;
  let micro = domain.originCell.w * 0.25;
  let shadowOrigin = pos + ng * (micro * 1.5);

  var directIrradiance = vec3f(0.0);

  ${physicalSun ? `
  if ((params.flags & 1u) != 0u && physical_environment.solar_disabled == 0u && any(physical_environment.sun_irradiance > vec3f(0.0))) {
    let sunDir = normalize(physical_environment.sun_direction_world);
    let ndl = dot(ng, sunDir);
    if (ndl > 0.0) {
      var sunVis = 1.0;
      if (receivesShadow) {
        ${hasCsm ? `
        let csm = world_sun_visibility(
          pos,
          ng,
          sunDir,
          params.sunDirTan.w,
          vec2f(f32(addr & 4095u), f32((addr >> 12u) & 4095u)),
          f32(params.frame)
        );
        if (csm.y == 1.0) {
          sunVis = csm.x;
        } else {
          sunVis = relight_hdda_visible(shadowOrigin, sunDir, 256.0, micro);
        }
        ` : `
        sunVis = relight_hdda_visible(shadowOrigin, sunDir, 256.0, micro);
        `}
      }
      if (sunVis > 0.0) {
        var env = physical_environment;
        env.moon_intensity = 0.0;
        let sunIrr = atmosphere_sun_irradiance_uniform(pos, env);
        if (transport_finite_vec3(sunIrr)) {
          directIrradiance += sunIrr * (ndl * sunVis);
        }
      }
    }
  }
  ` : ""}

  // Authored Directional Lights
  var dirMask = directional_lights_iteration_mask(&node);
  while (dirMask != 0u) {
    let dSlot = countTrailingZeros(dirMask);
    dirMask &= dirMask - 1u;
    let src = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dSlot);
    let info = get_directional_light_info(src);
    let ndl = dot(ng, info.direction);
    if (ndl > 0.0 && transport_finite_vec3(info.color)) {
      var vis = 1.0;
      if (receivesShadow && (src.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u) {
        vis = relight_hdda_visible(shadowOrigin, info.direction, 256.0, micro);
      }
      directIrradiance += info.color * (ndl * vis);
    }
  }

  // Active Local Lights (Point / Spot / RectArea): deterministic full sweep for <= 12
  // lights (e.g. Classroom's 9 lights) and stratified subset for larger counts.
  let nLocal = min(params.localCount, arrayLength(&active_local));
  if (nLocal > 0u) {
    let evalCount = min(nLocal, 12u);
    let scale = f32(nLocal) / f32(evalCount);
    let startOffset = select(0u, (addr + params.frame * 7u) % nLocal, nLocal > 12u);
    for (var k = 0u; k < evalCount; k++) {
      let li = (startOffset + k) % nLocal;
      let tuple = active_local[li];
      let xi = authored_light_sample_xi(vec2u(addr & 65535u, addr >> 16u), params.frame, tuple);
      let inc = transport_sample_light(&node, tuple, pos, xi);
      if (!transport_finite_vec3(inc.color) || all(inc.color <= vec3f(0.0))) {
        continue;
      }
      let ndl = dot(ng, inc.direction);
      if (!(ndl > 0.0)) {
        continue;
      }
      let kindL = tuple >> 24u;
      let slotL = tuple & 0xffffffu;
      var castsShadow = false;
      if (kindL == 0u) {
        castsShadow = (${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slotL).flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u;
      } else if (kindL == 1u) {
        castsShadow = (${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slotL).flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u;
      } else if (kindL == 2u) {
        castsShadow = (${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slotL).flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u;
      }
      var vis = 1.0;
      if (receivesShadow && castsShadow) {
        vis = relight_hdda_visible(shadowOrigin, inc.direction, inc.distance - micro * 1.5, micro);
      }
      directIrradiance += inc.color * (ndl * vis * scale);
    }
  }

  // Multi-bounce indirect irradiance from previous-frame World Radiance Probes.
  var indirectIrradiance = vec3f(0.0);
  if ((params.flags & 8u) != 0u) {
    let sampled = worldProbeSampleIrradiance(pos, ng);
    if (sampled.w > 0.0) {
      indirectIrradiance = sampled.rgb;
    }
  }

  let newRad = emission + albedo * RECIPROCAL_PI * (directIrradiance + indirectIrradiance);
  let reset = (params.flags & 2u) != 0u;
  let lightingChanged = (params.flags & 4u) != 0u;
  let prevRaw = radiance[addr];
  var outRad = newRad;
  if (!reset && !lightingChanged && prevRaw != 0u) {
    let prevRad = transport_unpack_rgb9e5(prevRaw);
    outRad = mix(prevRad, newRad, 0.35);
  }
  radiance[addr] = transport_pack_valid_rgb9e5(outRad);
}
`;
}
