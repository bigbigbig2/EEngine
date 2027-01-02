import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  bindProductionPipelineObject,
  noteProductionPipelineExecuted,
  recordProductionPipelineAudit
} from "../../gpu/RuntimePipelineAudit.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  acquireCore8SpatialQueryGroup,
  CWBVH8_INLINE_CLASSIFY_WGSL,
  CWBVH8_THREE_STATE_WGSL
} from "../../primitives/SpatialQueryPrimitives.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL
} from "../../shaders/deferred_surface_read.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../../shaders/gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../../shaders/native/native_environment_sample.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";

/**
 * Live GPU-deformed world-space triangle overlay consumed optionally by `UnifiedTransportPass`
 * (`3` read-only storage buffers in `@group(0) @binding(10..12)` when `count > 0`, keeping total
 * storage buffers `<= 8` Core-8; `0` buffers bound when `count === 0`).
 *
 * `boundsMetaBuffer` stride: 12 x `u32` (48 bytes) per active deformed instance:
 *   [0..2] = ordered-u32 world AABB min.xyz (written atomically by `DeformationComputePass`)
 *   [3]    = vertexOffset (in `currentVerticesBuffer`, stride 3 x `vec4f` = 48 B/vtx)
 *   [4..6] = ordered-u32 world AABB max.xyz (written atomically by `DeformationComputePass`)
 *   [7]    = indexOffset (in `indicesBuffer`, `u32`)
 *   [8]    = indexCount (`3 * triangleCount`)
 *   [9]    = instanceId
 *   [10]   = flags
 *   [11]   = reserved
 */
export const DEFORMED_OVERLAY_META_STRIDE_U32 = 12;
export const DEFORMED_OVERLAY_META_STRIDE_BYTES = DEFORMED_OVERLAY_META_STRIDE_U32 * 4;

export interface DeformedTransportOverlay {
  readonly count: number;
  readonly boundsMetaBuffer: GPUBuffer;
  readonly currentVerticesBuffer: GPUBuffer;
  readonly indicesBuffer: GPUBuffer;
}

/**
 * Permanent Stage-3-ready output contract produced by `UnifiedTransportPass` for a single view/frame.
 * Bound strictly as `texture_2d<f32>` in Pass 2B (`0` extra storage buffers).
 *
 * Stage 3 indirect GI & specular solvers replace the internal kernel while preserving this exact
 * downstream contract so Pass 2B and transparent/media consumers need zero structural rewrites:
 *   - `diffuseIncidentTexture`  (`rgba16float`): `.rgb` = diffuse indirect irradiance, `.a` = verified sky visibility `V_diff` (`[0, 1]`)
 *   - `specularIncidentTexture` (`rgba16float`): `.rgb` = specular directional radiance, `.a` = finite hit distance in meters (`>= 0` on real hit, `-1` when no finite hit)
 *   - `statusTexture`           (`rgba8unorm`):  `.r` = resolvedFrac, `.g` = transparentFrac, `.b` = unresolvedFrac, `.a` = directional specular visibility `V_spec` (`[0, 1]`)
 */
export interface UnifiedTransportProduct {
  readonly diffuseIncidentTexture: GPUTexture;
  readonly diffuseIncidentView: GPUTextureView;
  readonly specularIncidentTexture: GPUTexture;
  readonly specularIncidentView: GPUTextureView;
  readonly statusTexture: GPUTexture;
  readonly statusView: GPUTextureView;
  readonly traceWidth: number;
  readonly traceHeight: number;
  readonly traceScale: number;
  readonly fullWidth: number;
  readonly fullHeight: number;
}

export interface UnifiedTransportEncodeInput {
  readonly command: GPUCommandContext;
  readonly snapshot: WorldSceneQuerySnapshot;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly cameraPosition: readonly [number, number, number];
  readonly inverseViewProjection: ArrayLike<number>;
  readonly depthView: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  readonly environmentDiffuseView: GPUTextureView;
  readonly environmentSpecularView: GPUTextureView;
  readonly environmentSampler: GPUSampler;
  /** Optional GPU-deformed live triangle overlay for dynamic skinning/morph spatial queries. */
  readonly deformedOverlay?: DeformedTransportOverlay | null;
  /** Maximum ray extent in world units (defaults to 128 m; range truncation inside TLAS AABB is strictly UNRESOLVED). */
  readonly maxDistance?: number;
  /** Stratified cosine-weighted hemisphere ray count per trace texel (defaults to 2). */
  readonly diffuseSamples?: number;
  /** Trace an additional reflection ray along `reflect(-V, N)` for glossy pixels (`roughness < 0.65`). */
  readonly traceSpecularVisibility?: boolean;
  /** Integer screen-to-trace downscale factor (defaults to 4 -> quarter-res trace grid). */
  readonly traceScale?: number;
}

interface TransportPipelineEntry {
  readonly layouts: readonly [GPUBindGroupLayout, GPUBindGroupLayout];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  failure?: unknown;
}

const COMPUTE = GPUShaderStage.COMPUTE;
const PARAMS_BYTES = 128;
const DEFAULT_MAX_DISTANCE = 128.0;
const DEFAULT_DIFFUSE_SAMPLES = 2;
const DEFAULT_TRACE_SCALE = 4;
const WORKGROUP_SIZE = 64;

const pipelineRegistry = new WeakMap<GPUDevice, Map<string, TransportPipelineEntry>>();

const DEFORMED_OVERLAY_TRACE_WGSL = /* wgsl */ `
@group(0) @binding(10) var<storage, read> deformed_bounds_meta: array<u32>;
@group(0) @binding(11) var<storage, read> deformed_vertices: array<vec4f>;
@group(0) @binding(12) var<storage, read> deformed_indices: array<u32>;

fn deformed_ordered_u32_to_f32(ordered: u32) -> f32 {
  let mask = select(0xffffffffu, 0x80000000u, (ordered & 0x80000000u) != 0u);
  return bitcast<f32>(ordered ^ mask);
}

fn deformed_ray_aabb_intersects(
  origin: vec3f,
  inv_dir: vec3f,
  box_min: vec3f,
  box_max: vec3f,
  t_min: f32,
  t_max: f32
) -> bool {
  let t0 = (box_min - origin) * inv_dir;
  let t1 = (box_max - origin) * inv_dir;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let t_enter = max(t_min, max(lo.x, max(lo.y, lo.z)));
  let t_exit = min(t_max, min(hi.x, min(hi.y, hi.z)));
  return t_exit >= t_enter;
}

fn deformed_trace_closest_hit(
  origin: vec3f,
  dir: vec3f,
  t_min: f32,
  t_max: f32,
  deformed_count: u32
) -> f32 {
  if (deformed_count == 0u) {
    return -1.0;
  }
  let safe_dir = select(
    dir,
    select(vec3f(1.0e-18), vec3f(-1.0e-18), dir < vec3f(0.0)),
    abs(dir) < vec3f(1.0e-18)
  );
  let inv_dir = vec3f(1.0) / safe_dir;
  var best_t = t_max;
  var hit_any = false;

  for (var inst = 0u; inst < deformed_count; inst = inst + 1u) {
    let base = inst * ${DEFORMED_OVERLAY_META_STRIDE_U32}u;
    let bmin = vec3f(
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 0u]),
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 1u]),
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 2u])
    );
    let bmax = vec3f(
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 4u]),
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 5u]),
      deformed_ordered_u32_to_f32(deformed_bounds_meta[base + 6u])
    );
    if (any(bmin > bmax) || !deformed_ray_aabb_intersects(origin, inv_dir, bmin, bmax, t_min, best_t)) {
      continue;
    }
    let v_offset = deformed_bounds_meta[base + 3u];
    let i_offset = deformed_bounds_meta[base + 7u];
    let i_count = deformed_bounds_meta[base + 8u];
    let tri_count = i_count / 3u;
    for (var tri = 0u; tri < tri_count; tri = tri + 1u) {
      let i0 = deformed_indices[i_offset + tri * 3u + 0u] + v_offset;
      let i1 = deformed_indices[i_offset + tri * 3u + 1u] + v_offset;
      let i2 = deformed_indices[i_offset + tri * 3u + 2u] + v_offset;
      let p0 = deformed_vertices[i0 * 3u].xyz;
      let p1 = deformed_vertices[i1 * 3u].xyz;
      let p2 = deformed_vertices[i2 * 3u].xyz;
      let e1 = p1 - p0;
      let e2 = p2 - p0;
      let pvec = cross(dir, e2);
      let det = dot(e1, pvec);
      if (abs(det) < 1.0e-8) {
        continue;
      }
      let inv_det = 1.0 / det;
      let tvec = origin - p0;
      let u = dot(tvec, pvec) * inv_det;
      if (u < 0.0 || u > 1.0) {
        continue;
      }
      let qvec = cross(tvec, e1);
      let v = dot(dir, qvec) * inv_det;
      if (v < 0.0 || (u + v) > 1.0) {
        continue;
      }
      let t = dot(e2, qvec) * inv_det;
      if (t >= t_min && t < best_t) {
        best_t = t;
        hit_any = true;
      }
    }
  }
  return select(-1.0, best_t, hit_any);
}
`;

function unifiedTransportWgsl(
  bankCount: number,
  withWpo: boolean,
  withDeformed: boolean,
  partial: boolean
): string {
  const traceWgsl = giMissingLeafFeedbackWgsl(
    giCwbvh8RefractTraceCore8InlineWgsl(
      WORKGROUP_SIZE,
      1,
      12,
      false,
      withWpo,
      false,
      false,
      bankCount
    ),
    partial
  );

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const TWO_PI: f32 = 6.283185307179586476925286766559;

struct UnifiedTransportParams {
  inv_view_proj: mat4x4f,
  camera_pos_max_dist: vec4f,
  dims_trace_dims: vec4u,
  frame_flags: vec4u,
  trace_meta: vec4u,
}

${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${traceWgsl}
${CWBVH8_THREE_STATE_WGSL}
${CWBVH8_INLINE_CLASSIFY_WGSL}

// Group 0: View receiver inputs, sky environment atlas, permanent Stage-3 transport outputs,
// plus optional read-only deformed overlay (0 storage buffers when static; 3 when deformed).
@group(0) @binding(0) var<uniform> params: UnifiedTransportParams;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var transport_diffuse_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var transport_specular_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var transport_status_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var environment_diffuse: texture_2d<f32>;
@group(0) @binding(8) var environment_specular: texture_2d<f32>;
@group(0) @binding(9) var environment_sampler: sampler;
${withDeformed ? DEFORMED_OVERLAY_TRACE_WGSL : ""}

fn safe_normalize(v: vec3f, fallback: vec3f) -> vec3f {
  let len2 = dot(v, v);
  if (len2 > 1.0e-18) {
    return v * inverseSqrt(len2);
  }
  return fallback;
}

fn build_orthonormal_basis(n: vec3f) -> mat2x3<f32> {
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bi = vec3f(b, sign_z + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bi);
}

fn interleaved_gradient_noise(coord: vec2u) -> f32 {
  return fract(52.9829189 * fract(dot(vec2f(coord), vec2f(0.06711056, 0.00583715))));
}

fn trace_unified_world_ray(
  origin: vec3f,
  direction: vec3f,
  t_min: f32,
  t_max: f32,
  ray_mask: u32,
  lid: u32
) -> SpatialRayOutcome {
  var outcome = cwbvh8_classify_transport_ray(
    origin,
    direction,
    t_min,
    t_max,
    ray_mask,
    lid,
    false
  );
  ${
    withDeformed
      ? `let def_limit = select(min(outcome.hit_distance, t_max), t_max, outcome.escaped_sky != 0u);
  let def_t = deformed_trace_closest_hit(origin, direction, t_min, def_limit, params.trace_meta.y);
  if (def_t > 0.0) {
    outcome = SpatialRayOutcome(
      vec3f(0.0),
      def_t,
      TRANSPORT_STATUS_RESOLVED,
      0u,
      1u,
      0xfffffffeu
    );
  }`
      : ""
  }
  return outcome;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let trace_dims = params.dims_trace_dims.zw;
  let full_dims = params.dims_trace_dims.xy;
  let tp = id.xy;
  if (any(tp >= trace_dims)) {
    return;
  }

  let trace_scale = max(params.trace_meta.x, 1u);
  let px = min(tp * trace_scale + vec2u(trace_scale >> 1u), full_dims - vec2u(1u));
  let reverse_z = textureLoad(scene_depth, vec2i(px), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(transport_diffuse_out, vec2i(tp), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(transport_specular_out, vec2i(tp), vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(transport_status_out, vec2i(tp), vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }

  let frame_index = params.frame_flags.x;
  let rt2 = textureLoad(deferred_rt2, vec2i(px), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame_index)) {
    textureStore(transport_diffuse_out, vec2i(tp), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(transport_specular_out, vec2i(tp), vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(transport_status_out, vec2i(tp), vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }

  let pos = deferred_reconstruct_position(px, full_dims, reverse_z, params.inv_view_proj);
  let cam_pos = params.camera_pos_max_dist.xyz;
  let max_dist = max(params.camera_pos_max_dist.w, 1.0);
  let view_vec = cam_pos - pos;
  let cam_dist = max(length(view_vec), 1.0e-4);
  let view_dir = view_vec / cam_dist;

  let shading_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  var geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  if (dot(geom_n, geom_n) < 0.25) {
    geom_n = shading_n;
  } else {
    geom_n = normalize(geom_n);
  }
  if (dot(geom_n, view_dir) < 0.0) {
    geom_n = -geom_n;
  }
  let hemi_n = select(shading_n, -shading_n, dot(shading_n, geom_n) < 0.0);
  let ray_bias = max(2.0e-3, cam_dist * 2.0e-3);
  let ray_origin = pos + geom_n * ray_bias;

  let basis = build_orthonormal_basis(hemi_n);
  let ign = interleaved_gradient_noise(tp);
  let temporal_phase = f32(frame_index & 31u);
  let sample_count = clamp(params.frame_flags.z, 1u, 8u);
  let ray_mask = params.frame_flags.y;

  var vis_rgb_sum = vec3f(0.0);
  var resolved_sum = 0.0;
  var transparent_sum = 0.0;
  var unresolved_sum = 0.0;
  var min_diff_hit_t = -1.0;

  for (var s = 0u; s < sample_count; s = s + 1u) {
    let seq = temporal_phase * f32(sample_count) + f32(s);
    let u1 = clamp((f32(s) + fract(ign + 0.61803399 * seq)) / f32(sample_count), 0.002, 0.998);
    let u2 = fract(ign * 2.3173 + 0.75487767 * seq);
    let r = sqrt(u1);
    let phi = TWO_PI * u2;
    let d_local = vec3f(r * cos(phi), r * sin(phi), sqrt(max(1.0 - u1, 0.0)));
    var ray_dir = safe_normalize(basis[0] * d_local.x + basis[1] * d_local.y + hemi_n * d_local.z, geom_n);
    if (dot(ray_dir, geom_n) < 0.02) {
      ray_dir = safe_normalize(ray_dir + geom_n * (0.04 - dot(ray_dir, geom_n)), geom_n);
    }
    let outcome = trace_unified_world_ray(ray_origin, ray_dir, ray_bias, max_dist, ray_mask, lid);
    if (outcome.escaped_sky != 0u) {
      vis_rgb_sum += outcome.transmittance;
    }
    if (outcome.status == TRANSPORT_STATUS_RESOLVED) {
      resolved_sum += 1.0;
    } else if (outcome.status == TRANSPORT_STATUS_TRANSPARENT) {
      transparent_sum += 1.0;
    } else {
      unresolved_sum += 1.0;
    }
    let has_finite_diff_hit =
      (outcome.occluded != 0u) || (outcome.status == TRANSPORT_STATUS_TRANSPARENT);
    if (has_finite_diff_hit) {
      min_diff_hit_t = select(
        min(min_diff_hit_t, outcome.hit_distance),
        outcome.hit_distance,
        min_diff_hit_t < 0.0
      );
    }
  }

  let inv_samples = 1.0 / f32(sample_count);
  let vis_rgb_avg = clamp(vis_rgb_sum * inv_samples, vec3f(0.0), vec3f(1.0));
  let v_diff = clamp(dot(vis_rgb_avg, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  let sky_irradiance = max(
    sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, hemi_n, 0u),
    vec3f(0.0)
  );
  let diffuse_irradiance = sky_irradiance * vis_rgb_avg;
  var total_rays = f32(sample_count);

  let rt1_sample = textureLoad(deferred_rt1, vec2i(px), 0);
  let specular_f0 = deferred_decode_specular_f0(rt1_sample.rgb);
  let base_f90 = deferred_base_f90(rt1_sample.a);
  let roughness = deferred_decode_base_roughness(rt1_sample.a);
  let has_specular_lobe = base_f90 > 0.0 && any(specular_f0 > vec3f(0.0));
  let refl_dir = safe_normalize(reflect(-view_dir, hemi_n), geom_n);
  let sky_spec = max(
    sample_native_environment_atlas(environment_specular, environment_sampler, refl_dir, roughness),
    vec3f(0.0)
  );

  var spec_radiance = select(vec3f(0.0), sky_spec * vis_rgb_avg, has_specular_lobe);
  var spec_vis = select(0.0, v_diff, has_specular_lobe);
  var spec_hit_dist = min_diff_hit_t;

  if (params.frame_flags.w != 0u && has_specular_lobe && roughness < 0.65 && dot(refl_dir, geom_n) > 0.02) {
    let spec_outcome = trace_unified_world_ray(ray_origin, refl_dir, ray_bias, max_dist, ray_mask, lid);
    if (spec_outcome.escaped_sky != 0u) {
      spec_radiance = sky_spec * spec_outcome.transmittance;
      spec_vis = clamp(dot(spec_outcome.transmittance, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    } else {
      spec_radiance = vec3f(0.0);
      spec_vis = 0.0;
    }
    let has_finite_spec_hit =
      (spec_outcome.occluded != 0u) || (spec_outcome.status == TRANSPORT_STATUS_TRANSPARENT);
    spec_hit_dist = select(-1.0, clamp(spec_outcome.hit_distance, 0.0, 65000.0), has_finite_spec_hit);
    if (spec_outcome.status == TRANSPORT_STATUS_RESOLVED) {
      resolved_sum += 1.0;
    } else if (spec_outcome.status == TRANSPORT_STATUS_TRANSPARENT) {
      transparent_sum += 1.0;
    } else {
      unresolved_sum += 1.0;
    }
    total_rays += 1.0;
  }

  let inv_total = 1.0 / max(total_rays, 1.0);
  let resolved_frac = clamp(resolved_sum * inv_total, 0.0, 1.0);
  let transparent_frac = clamp(transparent_sum * inv_total, 0.0, 1.0);
  let unresolved_frac = clamp(unresolved_sum * inv_total, 0.0, 1.0);

  textureStore(transport_diffuse_out, vec2i(tp), vec4f(min(diffuse_irradiance, vec3f(65000.0)), v_diff));
  textureStore(
    transport_specular_out,
    vec2i(tp),
    vec4f(min(spec_radiance, vec3f(65000.0)), spec_hit_dist)
  );
  textureStore(
    transport_status_out,
    vec2i(tp),
    vec4f(resolved_frac, transparent_frac, unresolved_frac, clamp(spec_vis, 0.0, 1.0))
  );
}
`;
}

function getOrCompilePipeline(
  device: GPUDevice,
  bankCount: number,
  withWpo: boolean,
  withDeformed: boolean,
  partial: boolean
): TransportPipelineEntry {
  let byDevice = pipelineRegistry.get(device);
  if (byDevice === undefined) {
    byDevice = new Map();
    pipelineRegistry.set(device, byDevice);
  }
  const key = `${bankCount}:${withWpo ? 1 : 0}:${withDeformed ? 1 : 0}:${partial ? 1 : 0}`;
  const existing = byDevice.get(key);
  if (existing !== undefined) {
    return existing;
  }

  const label = `Transport/UnifiedCwbvh8 (${key})`;
  const group0Entries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: COMPUTE, buffer: { type: "uniform", minBindingSize: PARAMS_BYTES } },
    { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
    { binding: 2, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
    { binding: 3, visibility: COMPUTE, texture: { sampleType: "uint" } },
    { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
    { binding: 5, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
    { binding: 6, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } },
    { binding: 7, visibility: COMPUTE, texture: { sampleType: "float" } },
    { binding: 8, visibility: COMPUTE, texture: { sampleType: "float" } },
    { binding: 9, visibility: COMPUTE, sampler: { type: "filtering" } }
  ];
  if (withDeformed) {
    group0Entries.push(
      { binding: 10, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 11, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 12, visibility: COMPUTE, buffer: { type: "read-only-storage" } }
    );
  }
  const group0Layout = device.createBindGroupLayout({
    label: `${label} g0`,
    entries: group0Entries
  });

  const group1Entries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 1, visibility: COMPUTE, buffer: { type: partial ? "storage" : "read-only-storage" } },
    { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } }
  ];
  if (withWpo) {
    group1Entries.push(
      { binding: 11, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 12, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 13, visibility: COMPUTE, sampler: { type: "filtering" } }
    );
  }
  for (let i = 1; i < bankCount; i++) {
    group1Entries.push({
      binding: 14 + (i - 1),
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
  }
  const group1Layout = device.createBindGroupLayout({
    label: `${label} g1`,
    entries: group1Entries
  });

  const auditRecord = recordProductionPipelineAudit(device, {
    label,
    kind: "compute",
    layoutDescriptors: [{ entries: group0Entries }, { entries: group1Entries }],
    isPrimaryVisibility: false
  });

  const layouts: readonly [GPUBindGroupLayout, GPUBindGroupLayout] = [group0Layout, group1Layout];
  const entry: TransportPipelineEntry = {
    layouts,
    ready: Promise.resolve()
  };

  const code = unifiedTransportWgsl(bankCount, withWpo, withDeformed, partial);
  const ready = PipelineCompilationQueue.forDevice(device)
    .run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: device.createPipelineLayout({ bindGroupLayouts: [...layouts] }),
          compute: {
            module: device.createShaderModule({ label, code }),
            entryPoint: "main"
          }
        }),
      label,
      PipelineCompilationPriority.Material
    )
    .then(
      (pipeline) => {
        bindProductionPipelineObject(device, auditRecord, pipeline);
        entry.pipeline = pipeline;
      },
      (error) => {
        entry.failure = error;
      }
    );

  Object.assign(entry, { ready });
  byDevice.set(key, entry);
  return entry;
}

/**
 * Permanent Stage-3-ready Unified Transport Pass (`UnifiedTransportPass`).
 *
 * Strictly WebGPU Core-8:
 *   - Static scenes: `0` storage buffers in `@group(0)` + `3 + bankCount` in `@group(1)` (`4 <= 8`).
 *   - Deformed scenes: `3` read-only overlay storage buffers in `@group(0)` + `3 + bankCount` in `@group(1)` (`7..8 <= 8`).
 *
 * Consumes `SpatialQueryPrimitives` (`CWBVH8_THREE_STATE_WGSL` + `CWBVH8_INLINE_CLASSIFY_WGSL` +
 * `acquireCore8SpatialQueryGroup`) directly on the single in-place `CWBVH-8` (`GiSceneQuery`) with
 * ZERO magic constants (`0.72` / `0.05` / `0.5` excised) and strict TLAS domain-exit sky verification.
 */
export class UnifiedTransportPass {
  private diffuseIncidentTexture: GPUTexture | null = null;
  private diffuseIncidentView: GPUTextureView | null = null;
  private specularIncidentTexture: GPUTexture | null = null;
  private specularIncidentView: GPUTextureView | null = null;
  private statusTexture: GPUTexture | null = null;
  private statusView: GPUTextureView | null = null;
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly paramsU32 = new Uint32Array(this.paramsData);
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private traceWidth = 0;
  private traceHeight = 0;
  private traceScale = DEFAULT_TRACE_SCALE;
  private fullWidth = 0;
  private fullHeight = 0;
  private lastProduct: UnifiedTransportProduct | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get currentProduct(): UnifiedTransportProduct | null {
    return this.lastProduct;
  }

  private ensureTargets(width: number, height: number, scale: number): void {
    const safeScale = Math.max(1, Math.floor(scale));
    const tw = Math.max(1, Math.ceil(width / safeScale));
    const th = Math.max(1, Math.ceil(height / safeScale));
    if (this.paramsBuffer === null) {
      const buffer = this.device.createBuffer({
        label: "Transport/UnifiedCwbvh8 params",
        size: PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.paramsBuffer = buffer;
      if (this.accounting !== undefined) {
        this.handles.set(
          buffer,
          this.accounting.created({
            kind: "buffer",
            owner: "UnifiedTransport",
            category: "work-cache",
            bytes: PARAMS_BYTES,
            label: "Transport/UnifiedCwbvh8 params"
          })
        );
      }
    }
    if (
      this.diffuseIncidentTexture !== null &&
      this.specularIncidentTexture !== null &&
      this.statusTexture !== null &&
      this.traceWidth === tw &&
      this.traceHeight === th &&
      this.traceScale === safeScale
    ) {
      this.fullWidth = width;
      this.fullHeight = height;
      return;
    }

    this.releaseTextures(false);
    const diffTex = this.device.createTexture({
      label: "Transport/UnifiedCwbvh8 diffuse incident irradiance",
      size: [tw, th],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const specTex = this.device.createTexture({
      label: "Transport/UnifiedCwbvh8 specular incident radiance",
      size: [tw, th],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const statusTex = this.device.createTexture({
      label: "Transport/UnifiedCwbvh8 three-state status",
      size: [tw, th],
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    if (this.accounting !== undefined) {
      this.handles.set(
        diffTex,
        this.accounting.created({
          kind: "texture",
          owner: "UnifiedTransport",
          category: "work-cache",
          bytes: estimateTextureBytes({ format: "rgba16float", width: tw, height: th }),
          label: "Transport/UnifiedCwbvh8 diffuse incident irradiance"
        })
      );
      this.handles.set(
        specTex,
        this.accounting.created({
          kind: "texture",
          owner: "UnifiedTransport",
          category: "work-cache",
          bytes: estimateTextureBytes({ format: "rgba16float", width: tw, height: th }),
          label: "Transport/UnifiedCwbvh8 specular incident radiance"
        })
      );
      this.handles.set(
        statusTex,
        this.accounting.created({
          kind: "texture",
          owner: "UnifiedTransport",
          category: "work-cache",
          bytes: estimateTextureBytes({ format: "rgba8unorm", width: tw, height: th }),
          label: "Transport/UnifiedCwbvh8 three-state status"
        })
      );
    }
    this.diffuseIncidentTexture = diffTex;
    this.diffuseIncidentView = createNativeTextureView(diffTex);
    this.specularIncidentTexture = specTex;
    this.specularIncidentView = createNativeTextureView(specTex);
    this.statusTexture = statusTex;
    this.statusView = createNativeTextureView(statusTex);
    this.traceWidth = tw;
    this.traceHeight = th;
    this.traceScale = safeScale;
    this.fullWidth = width;
    this.fullHeight = height;
    this.bindGroups.clear();
  }

  prepare(snapshot: WorldSceneQuerySnapshot, hasDeformedOverlay = false): boolean {
    if (this.destroyed) {
      return false;
    }
    const query = snapshot.transportVisibilityQuery;
    if (query === null || !snapshot.epochsConsistent) {
      return false;
    }
    const bankCount = Math.max(1, query.residentBankCount);
    const extraStorage = hasDeformedOverlay ? 3 : 0;
    if (3 + bankCount + extraStorage > this.device.limits.maxStorageBuffersPerShaderStage) {
      return false;
    }
    const withWpo =
      query.hasWindGeometry &&
      query.wpoAuxiliaryReady &&
      query.windBindings(snapshot.command) !== undefined;
    const partial = query.hasMissingSubtrees;
    const entry = getOrCompilePipeline(this.device, bankCount, withWpo, hasDeformedOverlay, partial);
    if (entry.failure !== undefined) {
      throw entry.failure;
    }
    return entry.pipeline !== undefined;
  }

  encode(input: UnifiedTransportEncodeInput): UnifiedTransportProduct | null {
    if (this.destroyed || input.command.closed) {
      this.lastProduct = null;
      return null;
    }
    const query = input.snapshot.transportVisibilityQuery;
    if (query === null || !input.snapshot.epochsConsistent) {
      this.lastProduct = null;
      return null;
    }
    const bankCount = Math.max(1, query.residentBankCount);
    const overlay = input.deformedOverlay ?? null;
    const withDeformed =
      overlay !== null &&
      overlay.count > 0 &&
      3 + bankCount + 3 <= this.device.limits.maxStorageBuffersPerShaderStage;
    const extraStorage = withDeformed ? 3 : 0;
    if (3 + bankCount + extraStorage > this.device.limits.maxStorageBuffersPerShaderStage) {
      this.lastProduct = null;
      return null;
    }
    const withWpo =
      query.hasWindGeometry &&
      query.wpoAuxiliaryReady &&
      query.windBindings(input.command) !== undefined;
    const partial = query.hasMissingSubtrees;
    const entry = getOrCompilePipeline(this.device, bankCount, withWpo, withDeformed, partial);
    if (entry.failure !== undefined) {
      throw entry.failure;
    }
    if (entry.pipeline === undefined) {
      this.lastProduct = null;
      return null;
    }

    const queryBinding = acquireCore8SpatialQueryGroup(
      query,
      input.command,
      entry.layouts[1],
      extraStorage,
      {
        smoothNormals: false,
        bankCount,
        optics: input.snapshot.shadowOpticsBuffer ?? undefined
      }
    );
    if (queryBinding === null) {
      this.lastProduct = null;
      return null;
    }

    const scale = Math.max(1, Math.floor(input.traceScale ?? DEFAULT_TRACE_SCALE));
    this.ensureTargets(input.width, input.height, scale);
    for (let i = 0; i < 16; i++) {
      this.paramsF32[i] = Number(input.inverseViewProjection[i] ?? 0);
    }
    this.paramsF32[16] = input.cameraPosition[0];
    this.paramsF32[17] = input.cameraPosition[1];
    this.paramsF32[18] = input.cameraPosition[2];
    this.paramsF32[19] = input.maxDistance ?? DEFAULT_MAX_DISTANCE;
    this.paramsU32[20] = input.width >>> 0;
    this.paramsU32[21] = input.height >>> 0;
    this.paramsU32[22] = this.traceWidth >>> 0;
    this.paramsU32[23] = this.traceHeight >>> 0;
    this.paramsU32[24] = input.frameIndex >>> 0;
    this.paramsU32[25] = 7; // OPAQUE | ALPHA_OMM | TRANSPARENT
    this.paramsU32[26] = Math.max(1, Math.min(8, Math.floor(input.diffuseSamples ?? DEFAULT_DIFFUSE_SAMPLES)));
    this.paramsU32[27] = input.traceSpecularVisibility === false ? 0 : 1;
    this.paramsU32[28] = this.traceScale >>> 0;
    this.paramsU32[29] = withDeformed ? overlay!.count >>> 0 : 0;
    this.paramsU32[30] = 0;
    this.paramsU32[31] = 0;
    input.command.writeBuffer(this.paramsBuffer!, 0, this.paramsData, 0, PARAMS_BYTES);

    const g0Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.paramsBuffer! } },
      { binding: 1, resource: input.depthView },
      { binding: 2, resource: input.rt1View },
      { binding: 3, resource: input.rt2View },
      { binding: 4, resource: this.diffuseIncidentView! },
      { binding: 5, resource: this.specularIncidentView! },
      { binding: 6, resource: this.statusView! },
      { binding: 7, resource: input.environmentDiffuseView },
      { binding: 8, resource: input.environmentSpecularView },
      { binding: 9, resource: input.environmentSampler }
    ];
    if (withDeformed) {
      g0Entries.push(
        { binding: 10, resource: { buffer: overlay!.boundsMetaBuffer } },
        { binding: 11, resource: { buffer: overlay!.currentVerticesBuffer } },
        { binding: 12, resource: { buffer: overlay!.indicesBuffer } }
      );
    }

    const group0 = this.bindGroups.create(this.device, {
      label: "Transport/UnifiedCwbvh8 g0",
      layout: entry.layouts[0],
      entries: g0Entries
    });

    const pass = beginNativeComputePass(input.command, 412, {
      label: "Transport/UnifiedCwbvh8 incident"
    });
    noteProductionPipelineExecuted(this.device, entry.pipeline);
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, queryBinding.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(this.traceWidth / 8), Math.ceil(this.traceHeight / 8));
    pass.end();

    this.lastProduct = {
      diffuseIncidentTexture: this.diffuseIncidentTexture!,
      diffuseIncidentView: this.diffuseIncidentView!,
      specularIncidentTexture: this.specularIncidentTexture!,
      specularIncidentView: this.specularIncidentView!,
      statusTexture: this.statusTexture!,
      statusView: this.statusView!,
      traceWidth: this.traceWidth,
      traceHeight: this.traceHeight,
      traceScale: this.traceScale,
      fullWidth: this.fullWidth,
      fullHeight: this.fullHeight
    };
    return this.lastProduct;
  }

  private releaseResource(resource: GPUBuffer | GPUTexture | null, immediate: boolean): void {
    if (resource === null) {
      return;
    }
    const handle = this.handles.get(resource);
    this.handles.delete(resource);
    if (immediate) {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  private releaseTextures(immediate: boolean): void {
    this.releaseResource(this.diffuseIncidentTexture, immediate);
    this.releaseResource(this.specularIncidentTexture, immediate);
    this.releaseResource(this.statusTexture, immediate);
    this.diffuseIncidentTexture = null;
    this.diffuseIncidentView = null;
    this.specularIncidentTexture = null;
    this.specularIncidentView = null;
    this.statusTexture = null;
    this.statusView = null;
    this.traceWidth = 0;
    this.traceHeight = 0;
    this.fullWidth = 0;
    this.fullHeight = 0;
    this.lastProduct = null;
  }

  retire(): void {
    this.destroyed = true;
    this.bindGroups.clear();
    this.releaseTextures(false);
    this.releaseResource(this.paramsBuffer, false);
    this.paramsBuffer = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.bindGroups.clear();
    this.releaseTextures(true);
    this.releaseResource(this.paramsBuffer, true);
    this.paramsBuffer = null;
  }
}
