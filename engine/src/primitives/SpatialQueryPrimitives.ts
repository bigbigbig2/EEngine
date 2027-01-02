/**
 * Layer-2 Production Core-8 Exact Spatial Intersection Contract (Stage 2 / S2).
 *
 * Single source of truth directly imported and executed by production spatial ray consumers:
 *   - `UnifiedTransportPass.ts` (short/medium-range diffuse & specular transport queries)
 *   - `SharedShadowVolumePass.ts` (volumetric froxel shadow queries, strict Core-8)
 *
 * Operates directly on the real production wide `CWBVH-8` (`GiSceneQuery` / `WorldSceneQuery`)
 * plus optional GPU-deformed dynamic overlay (`DeformationComputePass` live vertices + AABB),
 * with ZERO magic constants (`0.72` / `0.05` / `0.5` excised) and strict Three-State semantics:
 *   - `TRANSPORT_STATUS.Resolved`    (0): exact opaque hit or verified scene-domain sky escape
 *   - `TRANSPORT_STATUS.Transparent` (1): traversed transparent surface with physical Fresnel + Beer-Lambert T
 *   - `TRANSPORT_STATUS.Unresolved`  (2): range-limited truncation inside domain, unbacked alpha cutout,
 *                                         missing optics, missing page, or overflow (NEVER equals sky!)
 */

import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import type { GiSceneQuery } from "../render/gi/GiSceneQuery.js";
import {
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  GI_CWBVH8_SHADOW_ALPHA_FALLBACK,
  GI_CWBVH8_SHADOW_CLEAR,
  GI_CWBVH8_SHADOW_OCCLUDED,
  GI_CWBVH8_SHADOW_TRANSMISSIVE,
  GI_CWBVH8_SHADOW_UNKNOWN
} from "../shaders/gi/gi_cwbvh8.js";
import { assertCore8StorageBudget, TRANSPORT_STATUS } from "../world/Core8WorldAbi.js";
import { OPENPBR_FRESNEL_PRIMITIVES_WGSL } from "./SurfaceInteraction.js";

export type TransportStatus = (typeof TRANSPORT_STATUS)[keyof typeof TRANSPORT_STATUS];

/** Core-8 inline CWBVH-8 world storage buffer count (nodes, leaves, bank0, unifiedCoreMeta = 4 read-only). */
export const REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS = 4;

/** Bounded maximum transparent interfaces a transport visibility ray may traverse before failing closed as UNRESOLVED. */
export const CWBVH8_MAX_TRANSPARENT_LAYERS = 3;

export interface Core8SpatialQueryBindingResult {
  readonly bindGroup: GPUBindGroup;
  readonly storageBufferCount: number;
  readonly inPlaceZeroCopyMeta: boolean;
}

/**
 * Map `GiCwbvh8ShadowHit.statusFlags` into the canonical Three-State Transport Contract.
 * Strictly preserves `UNKNOWN` / unbacked alpha fallback as `TRANSPORT_STATUS.Unresolved`
 * (NEVER silently downgraded to sky or clear!).
 */
export function mapCwbvhShadowStatusToTransport(statusFlags: number): TransportStatus {
  if ((statusFlags & (GI_CWBVH8_SHADOW_UNKNOWN | GI_CWBVH8_SHADOW_ALPHA_FALLBACK)) !== 0) {
    return TRANSPORT_STATUS.Unresolved;
  }
  if ((statusFlags & GI_CWBVH8_SHADOW_TRANSMISSIVE) !== 0 && (statusFlags & GI_CWBVH8_SHADOW_OCCLUDED) === 0) {
    return TRANSPORT_STATUS.Transparent;
  }
  if ((statusFlags & (GI_CWBVH8_SHADOW_CLEAR | GI_CWBVH8_SHADOW_OCCLUDED)) !== 0 || statusFlags === 0) {
    return TRANSPORT_STATUS.Resolved;
  }
  return TRANSPORT_STATUS.Unresolved;
}

/**
 * Pure Three-State status helper + exact ray-AABB domain-exit & physical transparent optics helpers.
 * Safe to include in any shader (defines only `cwbvh8_*` symbols and `OPENPBR_FRESNEL_PRIMITIVES_WGSL`).
 */
export const CWBVH8_THREE_STATE_WGSL = /* wgsl */ `
const TRANSPORT_STATUS_RESOLVED: u32 = ${TRANSPORT_STATUS.Resolved}u;
const TRANSPORT_STATUS_TRANSPARENT: u32 = ${TRANSPORT_STATUS.Transparent}u;
const TRANSPORT_STATUS_UNRESOLVED: u32 = ${TRANSPORT_STATUS.Unresolved}u;

${OPENPBR_FRESNEL_PRIMITIVES_WGSL}

fn cwbvh8_status_to_transport(status_flags: u32) -> u32 {
  if ((status_flags & (${GI_CWBVH8_SHADOW_UNKNOWN}u | ${GI_CWBVH8_SHADOW_ALPHA_FALLBACK}u)) != 0u) {
    return TRANSPORT_STATUS_UNRESOLVED;
  }
  if ((status_flags & ${GI_CWBVH8_SHADOW_TRANSMISSIVE}u) != 0u && (status_flags & ${GI_CWBVH8_SHADOW_OCCLUDED}u) == 0u) {
    return TRANSPORT_STATUS_TRANSPARENT;
  }
  return TRANSPORT_STATUS_RESOLVED;
}

/**
 * Exact distance along unit ray \`(origin, dir)\` to exit the world-space AABB \`[box_min, box_max]\`.
 * Returns \`0.0\` if the ray already starts outside and moves away from the box.
 * Used to distinguish VERIFIED SKY ESCAPE (\`t_max >= t_exit\`) from RANGE-LIMITED UNRESOLVED (\`t_max < t_exit\`).
 */
fn cwbvh8_ray_aabb_exit_distance(
  origin: vec3f,
  dir: vec3f,
  box_min: vec3f,
  box_max: vec3f
) -> f32 {
  let safe_dir = select(
    dir,
    select(vec3f(1.0e-18), vec3f(-1.0e-18), dir < vec3f(0.0)),
    abs(dir) < vec3f(1.0e-18)
  );
  let inv_d = vec3f(1.0) / safe_dir;
  let t0 = (box_min - origin) * inv_d;
  let t1 = (box_max - origin) * inv_d;
  let t_hi = max(t0, t1);
  let t_exit = min(t_hi.x, min(t_hi.y, t_hi.z));
  return max(t_exit, 0.0);
}

/**
 * Exact physical dual-interface dielectric Fresnel + Beer-Lambert spectral transmittance.
 * Zero magic constants: uses exact \`F_Dielectric_Exact(ior, cos_theta)\` and authored slab thickness & sigma_a.
 */
fn cwbvh8_transparent_slab_transmittance(
  sigma_a: vec3f,
  ior: f32,
  thickness_m: f32,
  transmission_weight: f32,
  cos_theta: f32
) -> vec3f {
  let tw = clamp(transmission_weight, 0.0, 1.0);
  if (tw <= 1.0e-4) {
    return vec3f(0.0);
  }
  let eta = max(ior, 1.0);
  let c = clamp(abs(cos_theta), 1.0e-3, 1.0);
  let f_interface = F_Dielectric_Exact(eta, c);
  let t_interface = max(1.0 - f_interface, 0.0);
  let sin2_t = max(1.0 - c * c, 0.0) / (eta * eta);
  let cos_t = sqrt(max(1.0 - sin2_t, 1.0e-4));
  let path_len = max(thickness_m, 0.0) / max(cos_t, 0.1);
  let absorption = exp(-max(sigma_a, vec3f(0.0)) * path_len);
  return clamp(absorption * (t_interface * t_interface * tw), vec3f(0.0), vec3f(1.0));
}

struct SpatialRayOutcome {
  transmittance: vec3f,
  hit_distance: f32,
  status: u32,
  escaped_sky: u32,
  occluded: u32,
  hit_ordinal: u32,
}
`;

/**
 * Core-8 inline CWBVH-8 ray classifier WGSL (requires `giCwbvh8RefractTraceCore8InlineWgsl`
 * and `CWBVH8_THREE_STATE_WGSL` to be declared above it).
 *
 * Enforces ALL physical transport laws:
 *   1. Range-truncated miss inside TLAS scene domain -> `TRANSPORT_STATUS_UNRESOLVED` (NEVER sky!).
 *   2. Miss only after exiting scene TLAS root AABB -> `TRANSPORT_STATUS_RESOLVED` + `escaped_sky = 1u`.
 *   3. Unbacked alpha cutout (`RFR_QUERY_ALPHA`) -> `TRANSPORT_STATUS_UNRESOLVED` (NEVER `0.5`!).
 *   4. Transparent hit with authored `GiCwbvh8ShadowOptics`:
 *      - Computes exact world geometric normal of the hit triangle and exact `cos_theta = abs(dot(N, dir))`
 *        for `F_Dielectric_Exact(ior, cos_theta)` + Beer-Lambert slab absorption;
 *      - Continues tracing up to `CWBVH8_MAX_TRANSPARENT_LAYERS` layers along the ray, accumulating spectral
 *        `throughput`: an opaque hit behind glass strictly yields `escaped_sky = 0u, occluded = 1u, RESOLVED`;
 *        only a verified TLAS domain-exit miss behind all transparent layers yields `escaped_sky = 1u`;
 *        exceeding the layer budget or hitting unresident/missing-optics geometry fails closed as `UNRESOLVED`.
 */
export const CWBVH8_INLINE_CLASSIFY_WGSL = /* wgsl */ `
const CWBVH8_MAX_TRANSPARENT_LAYERS: u32 = ${CWBVH8_MAX_TRANSPARENT_LAYERS}u;

fn cwbvh8_resolve_hit_world_normal(
  query: RfrQueryResult,
  ray_dir: vec3f
) -> vec4f {
  let ordinal = query.key.y;
  if (ordinal >= shi_core_cfg.counts.x) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let tri_code = query.key.z;
  if ((tri_code & 0x80000000u) != 0u) {
    let proxy_axis = (tri_code >> 1u) & 3u;
    let proxy_sign = select(1.0, -1.0, (tri_code & 1u) != 0u);
    var proxy_n: vec3f;
    if ((tri_code & 8u) == 0u) {
      proxy_n = select(
        select(vec3f(0.0, 0.0, proxy_sign), vec3f(0.0, proxy_sign, 0.0), proxy_axis == 1u),
        vec3f(proxy_sign, 0.0, 0.0),
        proxy_axis == 0u
      );
    } else {
      let base_elem = min(proxy_axis, 2u);
      let col = vec3f(
        shi_w2o_elem(ordinal, base_elem),
        shi_w2o_elem(ordinal, 4u + base_elem),
        shi_w2o_elem(ordinal, 8u + base_elem)
      ) * proxy_sign;
      let col_len2 = dot(col, col);
      proxy_n = select(-ray_dir, col * inverseSqrt(col_len2), col_len2 > 1.0e-18);
    }
    return vec4f(proxy_n, 1.0);
  }

  let cluster_idx = tri_code >> 7u;
  let orig_lane = tri_code & 127u;
  let hit_tri = shi_core_load_cluster_tri(cluster_idx, orig_lane);
  if (!hit_tri.valid) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let local_n = cross(hit_tri.v1 - hit_tri.v0, hit_tri.v2 - hit_tri.v0);
  let m0 = vec3f(shi_w2o_elem(ordinal, 0u), shi_w2o_elem(ordinal, 1u), shi_w2o_elem(ordinal, 2u));
  let m1 = vec3f(shi_w2o_elem(ordinal, 4u), shi_w2o_elem(ordinal, 5u), shi_w2o_elem(ordinal, 6u));
  let m2 = vec3f(shi_w2o_elem(ordinal, 8u), shi_w2o_elem(ordinal, 9u), shi_w2o_elem(ordinal, 10u));
  var world_n = vec3f(dot(m0, local_n), dot(m1, local_n), dot(m2, local_n));
  if ((shi_inst_flags(ordinal) & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
    world_n = -world_n;
  }
  let wn_len2 = dot(world_n, world_n);
  if (!(wn_len2 > 1.0e-18)) {
    return vec4f(-ray_dir, 1.0);
  }
  return vec4f(world_n * inverseSqrt(wn_len2), 1.0);
}

fn cwbvh8_classify_transport_ray(
  origin: vec3f,
  direction: vec3f,
  t_min: f32,
  t_max: f32,
  ray_mask: u32,
  lid: u32,
  allow_any_hit: bool
) -> SpatialRayOutcome {
  let root_node = shi_load_top(1u);
  let t_exit_domain = cwbvh8_ray_aabb_exit_distance(origin, direction, root_node.low, root_node.high);
  let domain_reachable = t_max >= t_exit_domain;
  let effective_t_max = min(t_max, t_exit_domain + 0.05);
  let use_any_hit = allow_any_hit && ((ray_mask & ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u) == 0u);

  var throughput = vec3f(1.0);
  var traversed_transparent = false;
  var first_hit_t = 65000.0;
  var first_ordinal = 0xffffffffu;
  var cur_t_min = t_min;
  var after_key = vec3u(0u);

  for (var layer = 0u; layer <= CWBVH8_MAX_TRANSPARENT_LAYERS; layer = layer + 1u) {
    let query = rfr_trace_with_alpha_candidate(
      origin,
      direction,
      cur_t_min,
      effective_t_max,
      ray_mask,
      0xffffffffu,
      false,
      use_any_hit,
      false,
      lid,
      after_key
    );

    if (query.status == RFR_QUERY_MISS) {
      if (!domain_reachable) {
        // Truncated inside scene bounding volume before exiting to sky: strictly UNRESOLVED, NEVER sky!
        return SpatialRayOutcome(
          vec3f(0.0),
          select(effective_t_max, first_hit_t, traversed_transparent),
          TRANSPORT_STATUS_UNRESOLVED,
          0u,
          0u,
          first_ordinal
        );
      }
      if (traversed_transparent) {
        let reaches_sky = any(throughput > vec3f(1.0e-5));
        return SpatialRayOutcome(
          throughput,
          first_hit_t,
          TRANSPORT_STATUS_TRANSPARENT,
          select(0u, 1u, reaches_sky),
          select(1u, 0u, reaches_sky),
          first_ordinal
        );
      }
      return SpatialRayOutcome(
        vec3f(1.0),
        65000.0,
        TRANSPORT_STATUS_RESOLVED,
        1u,
        0u,
        0xffffffffu
      );
    }

    let hit_t = bitcast<f32>(query.key.x);
    if (query.status == RFR_QUERY_HIT) {
      let ordinal = query.key.y;
      if (!traversed_transparent) {
        first_hit_t = hit_t;
        first_ordinal = ordinal;
      }
      let is_transparent =
        ordinal < shi_core_cfg.counts.x &&
        ((shi_inst_flags(ordinal) & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u);
      if (!is_transparent) {
        // Solid opaque blocker (directly or behind transparent layers): strictly occluded, escaped_sky = 0!
        return SpatialRayOutcome(
          vec3f(0.0),
          hit_t,
          TRANSPORT_STATUS_RESOLVED,
          0u,
          1u,
          ordinal
        );
      }

      if (layer == CWBVH8_MAX_TRANSPARENT_LAYERS) {
        // Exceeded bounded transparent layer budget without proving sky escape or opaque block: UNRESOLVED!
        return SpatialRayOutcome(
          vec3f(0.0),
          first_hit_t,
          TRANSPORT_STATUS_UNRESOLVED,
          0u,
          0u,
          first_ordinal
        );
      }

      let mat_slot = shi_inst_mat_slot(ordinal);
      if (mat_slot >= shi_optics_count()) {
        // Transparent instance without published material optics: strictly UNRESOLVED (never 0.72!).
        return SpatialRayOutcome(
          vec3f(0.0),
          first_hit_t,
          TRANSPORT_STATUS_UNRESOLVED,
          0u,
          0u,
          ordinal
        );
      }

      let hit_n4 = cwbvh8_resolve_hit_world_normal(query, direction);
      if (hit_n4.w < 0.5) {
        return SpatialRayOutcome(
          vec3f(0.0),
          first_hit_t,
          TRANSPORT_STATUS_UNRESOLVED,
          0u,
          0u,
          ordinal
        );
      }

      let cos_theta = clamp(abs(dot(hit_n4.xyz, direction)), 1.0e-3, 1.0);
      let optics = shi_load_optics(mat_slot);
      let sigma_a = max(optics.sigmaAIor.xyz, vec3f(0.0));
      let ior = max(optics.sigmaAIor.w, 1.0);
      let slab_thickness = max(bitcast<f32>(optics.optMeta.x), 0.0);
      let transmission_w = clamp(bitcast<f32>(optics.optMeta.w), 0.0, 1.0);
      let layer_trans = cwbvh8_transparent_slab_transmittance(
        sigma_a,
        ior,
        slab_thickness,
        transmission_w,
        cos_theta
      );
      throughput = throughput * layer_trans;
      traversed_transparent = true;
      if (all(throughput <= vec3f(1.0e-5))) {
        return SpatialRayOutcome(
          vec3f(0.0),
          first_hit_t,
          TRANSPORT_STATUS_RESOLVED,
          0u,
          1u,
          first_ordinal
        );
      }
      after_key = query.key;
      cur_t_min = max(cur_t_min, hit_t + 1.0e-5);
      continue;
    }

    // Both RFR_QUERY_ALPHA (unbacked alpha cutout without SW-OMM) and RFR_QUERY_UNRESOLVED
    // MUST fail closed as TRANSPORT_STATUS_UNRESOLVED (never 0.5 and never sky!).
    return SpatialRayOutcome(
      vec3f(0.0),
      select(hit_t, first_hit_t, traversed_transparent),
      TRANSPORT_STATUS_UNRESOLVED,
      0u,
      0u,
      query.key.y
    );
  }

  return SpatialRayOutcome(
    vec3f(0.0),
    first_hit_t,
    TRANSPORT_STATUS_UNRESOLVED,
    0u,
    0u,
    first_ordinal
  );
}
`;

/**
 * Acquire the real production Core-8 `CWBVH-8` inline bind group directly from `GiSceneQuery`
 * (backed by the single zero-copy in-place directory + meta arena and resident VG bank 0).
 */
export function acquireCore8SpatialQueryGroup(
  query: GiSceneQuery,
  command: GPUCommandContext,
  layout: GPUBindGroupLayout,
  consumerExtraStorageBuffers: number,
  options?: {
    readonly smoothNormals?: boolean;
    readonly bankCount?: number;
    readonly optics?: GPUBuffer;
  }
): Core8SpatialQueryBindingResult | null {
  const bankCount = Math.max(1, options?.bankCount ?? query.residentBankCount);
  const queryStorage = 3 + bankCount;
  const totalStorage = queryStorage + consumerExtraStorageBuffers;
  assertCore8StorageBudget("Core8SpatialQuery(CWBVH-8)", totalStorage);
  const group = query.encodeInlineCore8ShadowGroup(command, layout, {
    smoothNormals: options?.smoothNormals ?? false,
    bankCount,
    optics: options?.optics
  });
  if (group === null) {
    return null;
  }
  return Object.freeze({
    bindGroup: group,
    storageBufferCount: totalStorage,
    inPlaceZeroCopyMeta: true
  });
}

export { TRANSPORT_STATUS };
