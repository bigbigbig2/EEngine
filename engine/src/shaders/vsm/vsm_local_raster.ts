import { RAY_MATERIAL_INPUT, RAY_MATERIAL_INPUT_NAMES } from "../native/native_ray_material_context.js";
/**
 * Local Light VSM Clear, Meshlet-to-DirtyPage Culling, Static->Scratch Depth Copy,
 * Scratch->Composite Flush, and Perspective Page Rasterization WGSL (R2.09).
 * Draws directly from ViewClusterQueueRead (Mesh + VG) via GPU drawIndirect(384, binInstanceCount),
 * separating immutable static slots from sparse dynamic composite overlay slots (nearest depth merged
 * BEFORE filtering — zero multiplied visibilities, zero static back redraw on dynamic-only pages).
 */
import { LOCAL_VSM_ABI_WGSL, LOCAL_VSM_MAX_DRAW_ITEMS } from "../../gpu/GpuLocalVsmAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { NATIVE_RASTER_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { RESIDENT_CLUSTER_WGSL } from "../../gpu/ResidentClusterAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import { nativeCoverageEvaluationWgsl } from "../native/native_coverage.js";
import { foliageWindConsumerWgsl, WIND_FIELD_FLAG_ACTIVE, WIND_FIELD_UNIFORM_WGSL } from "../foliage/foliage_wind.js";
import { LOCAL_VSM_OVERLAY_STATE_BASE_WORDS, LOCAL_VSM_STATIC_COST_BASE_WORDS } from "../../render/vsm/LocalVsmResources.js";

// 6 disjoint bins inside LOCAL_VSM_MAX_DRAW_ITEMS (262,144 items, 0 extra VRAM):
//   Static:  back [0..98304), none [98304..163840), masked [163840..196608)
//   Dynamic: back [196608..229376), none [229376..245760), masked [245760..262144)
export const LOCAL_VSM_STATIC_BACK_OFFSET = 0;
export const LOCAL_VSM_STATIC_BACK_CAPACITY = 98304;
export const LOCAL_VSM_STATIC_NONE_OFFSET = 98304;
export const LOCAL_VSM_STATIC_NONE_CAPACITY = 65536;
export const LOCAL_VSM_STATIC_MASKED_OFFSET = 163840;
export const LOCAL_VSM_STATIC_MASKED_CAPACITY = 32768;

export const LOCAL_VSM_DYN_BACK_OFFSET = 196608;
export const LOCAL_VSM_DYN_BACK_CAPACITY = 32768;
export const LOCAL_VSM_DYN_NONE_OFFSET = 229376;
export const LOCAL_VSM_DYN_NONE_CAPACITY = 16384;
export const LOCAL_VSM_DYN_MASKED_OFFSET = 245760;
export const LOCAL_VSM_DYN_MASKED_CAPACITY = LOCAL_VSM_MAX_DRAW_ITEMS - LOCAL_VSM_DYN_MASKED_OFFSET;

// Backward-compatible aliases for contract imports
export const LOCAL_VSM_OPAQUE_BIN_CAPACITY = LOCAL_VSM_STATIC_BACK_CAPACITY;
export const LOCAL_VSM_HALF_DRAW_ITEMS = LOCAL_VSM_STATIC_NONE_OFFSET;
export const LOCAL_VSM_MASKED_OFFSET = LOCAL_VSM_STATIC_MASKED_OFFSET;
export const LOCAL_VSM_MASKED_CAPACITY = LOCAL_VSM_STATIC_MASKED_CAPACITY;

const OVERLAY_BASE = LOCAL_VSM_OVERLAY_STATE_BASE_WORDS;

/** Indirect per-static-dirty-page clear pass on shared VsmResources.atlasDepth (Reverse-Z far = 0.0).
 * Strictly skips DYNAMIC_ONLY pages so cached static depth is never overwritten. */
export const VSM_LOCAL_CLEAR_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u, // atlasWidth | (atlasHeight << 16), staticSceneVersion, dirtyBudget | (compPool << 16), flags
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;

@vertex
fn clear_vs(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> @builtin(position) vec4f {
  if (iid >= dirty_pages.dirty_count) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let work = dirty_pages.works[iid];
  // R2.09: NEVER clear cached static depth on dynamic-only overlay pages!
  if ((work.flags & LOCAL_VSM_FLAG_DYNAMIC_ONLY) != 0u) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let slot_x = f32(work.slot_xy & 0xffffu);
  let slot_y = f32(work.slot_xy >> 16u);
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let packed_dim = constants.partition_and_flags.x;
  let atlas_w = f32(packed_dim & 0xffffu);
  let atlas_h_raw = packed_dim >> 16u;
  let atlas_h = select(atlas_w, f32(atlas_h_raw), atlas_h_raw != 0u);
  let inv_dim_x = 1.0 / max(atlas_w, 1.0);
  let inv_dim_y = 1.0 / max(atlas_h, 1.0);

  let x0 = (slot_x * stride) * inv_dim_x * 2.0 - 1.0;
  let x1 = ((slot_x + 1.0) * stride) * inv_dim_x * 2.0 - 1.0;
  let y0 = 1.0 - (slot_y * stride) * inv_dim_y * 2.0;
  let y1 = 1.0 - ((slot_y + 1.0) * stride) * inv_dim_y * 2.0;

  var pos = vec2f(x0, y0);
  switch vid {
    case 0u: { pos = vec2f(x0, y0); }
    case 1u: { pos = vec2f(x0, y1); }
    case 2u: { pos = vec2f(x1, y0); }
    case 3u: { pos = vec2f(x1, y0); }
    case 4u: { pos = vec2f(x0, y1); }
    default: { pos = vec2f(x1, y1); }
  }
  return vec4f(pos, 0.0, 1.0);
}

@fragment
fn clear_fs() {}
`;

/** Compute pass: copies cached static slot depth from atlasDepth into scratchDepth for ONLY
 * dynamic-active pages (1 WG of 64 lanes per page; 0 WGs on static/pure-static frames).
 * Merges with prior batch's composite slot depth on multi-batch scenes via max(static_d, comp_d). */
export const VSM_LOCAL_COPY_STATIC_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u,
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

const OVERLAY_BATCH_ACTIVE_COUNT: u32 = ${OVERLAY_BASE}u;
const OVERLAY_SEEDED_MASK_BASE: u32 = ${OVERLAY_BASE + 68}u;
const OVERLAY_ACTIVE_LIST_BASE: u32 = ${OVERLAY_BASE + 100}u;

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;
@group(0) @binding(2) var<storage, read_write> dirty_face_mask: array<atomic<u32>>;
@group(0) @binding(3) var atlas_depth: texture_depth_2d;
@group(0) @binding(4) var<storage, read_write> scratch_depth: array<u32>;

@compute @workgroup_size(16, 16, 1)
fn copy_static_to_scratch(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let active_idx = wg.x;
  let active_count = atomicLoad(&dirty_face_mask[OVERLAY_BATCH_ACTIVE_COUNT]);
  if (active_idx >= active_count) {
    return;
  }
  let dirty_idx = atomicLoad(&dirty_face_mask[OVERLAY_ACTIVE_LIST_BASE + active_idx]);
  if (dirty_idx >= dirty_pages.dirty_count) {
    return;
  }
  let work = dirty_pages.works[dirty_idx];
  let stride = LOCAL_VSM_SLOT_STRIDE;
  let y = wg.y * 16u + lid.y;
  if (y >= stride) {
    return;
  }
  let static_ox = (work.slot_xy & 0xffffu) * stride;
  let static_oy = (work.slot_xy >> 16u) * stride;

  let was_seeded =
    dirty_idx < 1024u &&
    (atomicLoad(&dirty_face_mask[OVERLAY_SEEDED_MASK_BASE + (dirty_idx >> 5u)]) & (1u << (dirty_idx & 31u))) != 0u;
  let comp_p1 = work.local_slot >> 16u;
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  var comp_ox = 0u;
  var comp_oy = 0u;
  if (was_seeded && comp_p1 != 0u) {
    let global_c = constants.atlas_and_frame.y + (comp_p1 - 1u);
    comp_ox = (global_c % atlas_axis) * stride;
    comp_oy = (global_c / atlas_axis) * stride;
  }

  let dims = vec2i(textureDimensions(atlas_depth));
  let row_out = active_idx * (stride * stride) + y * stride;
  let max_out = arrayLength(&scratch_depth);
  let merge_comp = was_seeded && comp_p1 != 0u;
  for (var x = lid.x; x < stride; x += 16u) {
    let sc = clamp(vec2i(i32(static_ox + x), i32(static_oy + y)), vec2i(0), dims - vec2i(1));
    var d = textureLoad(atlas_depth, sc, 0);
    if (merge_comp) {
      let cc = clamp(vec2i(i32(comp_ox + x), i32(comp_oy + y)), vec2i(0), dims - vec2i(1));
      d = max(d, textureLoad(atlas_depth, cc, 0));
    }
    let out_i = row_out + x;
    if (out_i < max_out) {
      scratch_depth[out_i] = bitcast<u32>(d);
    }
  }
}
`;

/** Full-slot depth flush from scratchDepth into paired composite_slot (depthCompare: "always"). */
export const VSM_LOCAL_FLUSH_SCRATCH_WGSL = /* wgsl */ `
${LOCAL_VSM_ABI_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u,
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

const OVERLAY_BATCH_ACTIVE_COUNT: u32 = ${OVERLAY_BASE}u;
const OVERLAY_ACTIVE_LIST_BASE: u32 = ${OVERLAY_BASE + 100}u;

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;
@group(0) @binding(2) var<storage, read> dirty_face_mask: array<u32>;
@group(0) @binding(3) var<storage, read> scratch_depth: array<u32>;

struct FlushOut {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) active_idx: u32,
  @location(1) local_texel: vec2f,
}

const corners = array<vec2f, 6>(
  vec2f(0.0, 0.0), vec2f(0.0, 1.0), vec2f(1.0, 0.0),
  vec2f(1.0, 0.0), vec2f(0.0, 1.0), vec2f(1.0, 1.0)
);

@vertex
fn flush_vs(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> FlushOut {
  var out: FlushOut;
  out.position = vec4f(2.0);
  out.active_idx = 0xffffffffu;
  out.local_texel = vec2f(0.0);
  let active_count = dirty_face_mask[OVERLAY_BATCH_ACTIVE_COUNT];
  if (iid >= active_count) {
    return out;
  }
  let dirty_idx = dirty_face_mask[OVERLAY_ACTIVE_LIST_BASE + iid];
  if (dirty_idx >= dirty_pages.dirty_count) {
    return out;
  }
  let work = dirty_pages.works[dirty_idx];
  let comp_p1 = work.local_slot >> 16u;
  if (comp_p1 == 0u) {
    return out;
  }
  let global_c = constants.atlas_and_frame.y + (comp_p1 - 1u);
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  let slot_x = f32(global_c % atlas_axis);
  let slot_y = f32(global_c / atlas_axis);
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let packed_dim = constants.partition_and_flags.x;
  let atlas_w = f32(packed_dim & 0xffffu);
  let atlas_h_raw = packed_dim >> 16u;
  let atlas_h = select(atlas_w, f32(atlas_h_raw), atlas_h_raw != 0u);
  let local_texel = corners[vid] * stride;
  let texel = vec2f(slot_x * stride, slot_y * stride) + local_texel;
  out.position = vec4f(
    texel.x / max(atlas_w, 1.0) * 2.0 - 1.0,
    1.0 - texel.y / max(atlas_h, 1.0) * 2.0,
    0.0,
    1.0
  );
  out.active_idx = iid;
  out.local_texel = local_texel;
  return out;
}

@fragment
fn flush_fs(in: FlushOut) -> @builtin(frag_depth) f32 {
  let stride = LOCAL_VSM_SLOT_STRIDE;
  let lx = min(u32(max(in.local_texel.x, 0.0)), stride - 1u);
  let ly = min(u32(max(in.local_texel.y, 0.0)), stride - 1u);
  let idx = in.active_idx * (stride * stride) + ly * stride + lx;
  if (idx >= arrayLength(&scratch_depth)) {
    return 0.0;
  }
  return bitcast<f32>(scratch_depth[idx]);
}
`;

/** Compute pass: culls resident Mesh + VG clusters against active dirty local faces & pages,
 * routing static casters to static bins (strictly skipping DYNAMIC_ONLY pages!) and dynamic casters
 * to sparse dynamic composite bins (marking batch_dyn_mask & frame_dyn_mask). */
export const VSM_LOCAL_CULL_WGSL = /* wgsl */ `
${WIND_FIELD_UNIFORM_WGSL}
${LOCAL_VSM_ABI_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${RESIDENT_CLUSTER_WGSL}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u,
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

const DIRTY_FACE_HEAD_BASE: u32 = 128u;
const DIRTY_FACE_NEXT_BASE: u32 = 256u + LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_BITSET_WORDS;
const OVERLAY_BATCH_MASK_BASE: u32 = ${OVERLAY_BASE + 4}u;
const OVERLAY_FRAME_MASK_BASE: u32 = ${OVERLAY_BASE + 36}u;
const STATIC_COST_BASE: u32 = ${LOCAL_VSM_STATIC_COST_BASE_WORDS}u;

const BIN_STATIC_BACK_OFFSET: u32 = ${LOCAL_VSM_STATIC_BACK_OFFSET}u;
const BIN_STATIC_BACK_CAP: u32 = ${LOCAL_VSM_STATIC_BACK_CAPACITY}u;
const BIN_STATIC_NONE_OFFSET: u32 = ${LOCAL_VSM_STATIC_NONE_OFFSET}u;
const BIN_STATIC_NONE_CAP: u32 = ${LOCAL_VSM_STATIC_NONE_CAPACITY}u;
const BIN_STATIC_MASKED_OFFSET: u32 = ${LOCAL_VSM_STATIC_MASKED_OFFSET}u;
const BIN_STATIC_MASKED_CAP: u32 = ${LOCAL_VSM_STATIC_MASKED_CAPACITY}u;

const BIN_DYN_BACK_OFFSET: u32 = ${LOCAL_VSM_DYN_BACK_OFFSET}u;
const BIN_DYN_BACK_CAP: u32 = ${LOCAL_VSM_DYN_BACK_CAPACITY}u;
const BIN_DYN_NONE_OFFSET: u32 = ${LOCAL_VSM_DYN_NONE_OFFSET}u;
const BIN_DYN_NONE_CAP: u32 = ${LOCAL_VSM_DYN_NONE_CAPACITY}u;
const BIN_DYN_MASKED_OFFSET: u32 = ${LOCAL_VSM_DYN_MASKED_OFFSET}u;
const BIN_DYN_MASKED_CAP: u32 = ${LOCAL_VSM_DYN_MASKED_CAPACITY}u;

const CASTER_REQUIRED_FLAGS: u32 = ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u;
const CASTER_MASK_FLAGS: u32 = ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow | GPU_INSTANCE_FLAGS.GeometryPending}u;
const CASTER_DYNAMIC_FLAGS: u32 = ${GPU_INSTANCE_FLAGS.DynamicShadowCaster | GPU_INSTANCE_FLAGS.WindAnimated}u;

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

@group(1) @binding(0) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(1) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;
@group(1) @binding(2) var<storage, read_write> dirty_face_mask: array<atomic<u32>>;
@group(1) @binding(3) var<storage, read> raster_directory: array<NativeRasterDirectoryEntry>;
@group(1) @binding(4) var<storage, read_write> draw_items: array<LocalVsmDrawItem>;
@group(1) @binding(5) var<storage, read_write> indirect_args: array<atomic<u32>>;
@group(1) @binding(6) var<storage, read_write> diagnostics: array<atomic<u32>>;
@group(1) @binding(7) var<uniform> foliage_wind_uniform: WindFieldUniform;

fn project_sphere_uv_bounds(
  vp: mat4x4f,
  center: vec3f,
  radius: f32
) -> vec4f {
  var out_l = true;
  var out_r = true;
  var out_b = true;
  var out_t = true;
  var u_min = 2.0;
  var v_min = 2.0;
  var u_max = -1.0;
  var v_max = -1.0;
  var any_in_front = false;
  var straddles_near = false;

  for (var corner = 0u; corner < 8u; corner++) {
    let sx = select(-radius, radius, (corner & 1u) != 0u);
    let sy = select(-radius, radius, (corner & 2u) != 0u);
    let sz = select(-radius, radius, (corner & 4u) != 0u);
    let p = center + vec3f(sx, sy, sz);
    let clip = vp * vec4f(p, 1.0);
    out_l = out_l && (clip.x < -1.10 * clip.w);
    out_r = out_r && (clip.x > 1.10 * clip.w);
    out_b = out_b && (clip.y < -1.10 * clip.w);
    out_t = out_t && (clip.y > 1.10 * clip.w);
    if (clip.w <= 1e-4) {
      straddles_near = true;
    } else {
      any_in_front = true;
      let inv_w = 1.0 / clip.w;
      let u = clip.x * inv_w * 0.5 + 0.5;
      let v = 0.5 - clip.y * inv_w * 0.5;
      u_min = min(u_min, u);
      v_min = min(v_min, v);
      u_max = max(u_max, u);
      v_max = max(v_max, v);
    }
  }

  if (!any_in_front || out_l || out_r || out_b || out_t) {
    return vec4f(-1.0, -1.0, -2.0, -2.0);
  }
  if (straddles_near) {
    return vec4f(0.0, 0.0, 1.0, 1.0);
  }
  if (u_max < -0.05 || v_max < -0.05 || u_min > 1.05 || v_min > 1.05) {
    return vec4f(-1.0, -1.0, -2.0, -2.0);
  }
  return vec4f(clamp(u_min, 0.0, 1.0), clamp(v_min, 0.0, 1.0), clamp(u_max, 0.0, 1.0), clamp(v_max, 0.0, 1.0));
}

@compute @workgroup_size(1)
fn prepare_cull_dispatch() {
  let dirty = dirty_pages.dirty_count;
  let active_face_count = atomicLoad(&dirty_face_mask[0]);
  let meshlets = queue.control.count;
  let groups = select(0u, (meshlets + 63u) / 64u, dirty > 0u && active_face_count > 0u && meshlets > 0u);
  atomicStore(&indirect_args[0], groups);
  atomicStore(&indirect_args[1], 1u);
  atomicStore(&indirect_args[2], 1u);
}

@compute @workgroup_size(64)
fn cull_and_bin(@builtin(global_invocation_id) gid: vec3u) {
  let active_faces = min(atomicLoad(&dirty_face_mask[0]), LOCAL_VSM_MAX_FACES);
  if (active_faces == 0u || dirty_pages.dirty_count == 0u) {
    return;
  }
  let meshlet_idx = gid.x;
  let total_meshlets = queue.control.count;
  if (meshlet_idx >= total_meshlets) {
    return;
  }

  let rec = queue.refs[meshlet_idx];
  let inst_slot = rec.instance_slot;
  if (inst_slot >= arrayLength(&frame_instances)) {
    return;
  }
  let hot_inst = frame_instances[inst_slot];
  if ((hot_inst.flags & CASTER_MASK_FLAGS) != CASTER_REQUIRED_FLAGS) {
    return;
  }
  let overlay_enabled = (constants.partition_and_flags.z >> 16u) > 0u;
  let authored_dynamic = (hot_inst.flags & CASTER_DYNAMIC_FLAGS) != 0u;
  let is_dynamic_caster = overlay_enabled && authored_dynamic;
  // Fast exit: when every dirty page this frame is DYNAMIC_ONLY, static casters have 0 target pages!
  if (!is_dynamic_caster && dirty_pages.static_dirty_count == 0u) {
    return;
  }

  let c_raster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  let vert_count = hot_raster_vertex_count(c_raster);
  let tri_count = hot_raster_triangle_count(c_raster);
  if (tri_count == 0u || vert_count == 0u) {
    return;
  }
  let c_cull = hot_cull_cluster_read(&source_heap, rec.descriptor_slot);
  let local_center = 0.5 * (c_cull.bounds_min + c_cull.bounds_max);
  let local_radius = length(0.5 * (c_cull.bounds_max - c_cull.bounds_min));
  let center_w = hot_instance_world_position(hot_inst, local_center);
  // The same current-frame displacement bound as Native visibility. The
  // previous extent is invalidated separately by the dirty-page publisher.
  let wind_active = (bitcast<u32>(foliage_wind_uniform.domain_params.z) & ${WIND_FIELD_FLAG_ACTIVE}u) != 0u;
  let wind_pad = select(0.0, max(0.0, foliage_wind_uniform.domain_params.y),
    wind_active && (hot_inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u);
  let radius_w = max(local_radius * hot_inst.conservative_scale, 0.01) + wind_pad;

  let double_sided = (hot_inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  var is_masked = false;
  if ((hot_inst.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) {
    // The actual frame instance publishes the material association; the
    // shared resident meshlet's baked material index is not that identity.
    let mat_slot = hot_instance_material(hot_inst);
    if (mat_slot < arrayLength(&raster_directory)) {
      let mat_entry = raster_directory[mat_slot];
      is_masked = mat_entry.valid != 0u && mat_entry.raster_class != 0u;
    }
  }

  for (var fi = 0u; fi < active_faces; fi++) {
    let face = atomicLoad(&dirty_face_mask[1u + fi]);
    if (face >= constants.viewport_and_lights.w) {
      continue;
    }
    let proj = face_projections[face];
    let to_center = center_w - proj.light_pos_and_range.xyz;
    let max_dist = proj.light_pos_and_range.w + radius_w;
    if (dot(to_center, to_center) > max_dist * max_dist) {
      continue;
    }
    let uv_bounds = project_sphere_uv_bounds(proj.light_view_proj, center_w, radius_w);
    if (uv_bounds.z < uv_bounds.x) {
      continue;
    }

    var dirty_idx = atomicLoad(&dirty_face_mask[DIRTY_FACE_HEAD_BASE + face]);
    var guard = 0u;
    while (dirty_idx != 0xffffffffu && dirty_idx < dirty_pages.dirty_count && guard < 1024u) {
      guard += 1u;
      let work = dirty_pages.works[dirty_idx];
      let is_dyn_only_page = (work.flags & LOCAL_VSM_FLAG_DYNAMIC_ONLY) != 0u;
      if (!is_dynamic_caster && is_dyn_only_page) {
        dirty_idx = atomicLoad(&dirty_face_mask[DIRTY_FACE_NEXT_BASE + dirty_idx]);
        continue;
      }
      let axis = f32(local_vsm_mip_axis(work.mip));
      let inv_axis = 1.0 / axis;
      let px = f32(work.page_xy & 0xffffu);
      let py = f32(work.page_xy >> 16u);
      let border_uv = (f32(LOCAL_VSM_BORDER) / f32(LOCAL_VSM_PAGE_SIZE)) * inv_axis;
      let page_u0 = px * inv_axis - border_uv;
      let page_v0 = py * inv_axis - border_uv;
      let page_u1 = (px + 1.0) * inv_axis + border_uv;
      let page_v1 = (py + 1.0) * inv_axis + border_uv;

      if (uv_bounds.z >= page_u0 && uv_bounds.x <= page_u1 && uv_bounds.w >= page_v0 && uv_bounds.y <= page_v1) {
        if (is_dynamic_caster && (work.flags & LOCAL_VSM_WORK_COST_UNIFIED) == 0u) {
          if (dirty_idx < 1024u) {
            let w_off = dirty_idx >> 5u;
            let bit = 1u << (dirty_idx & 31u);
            atomicOr(&dirty_face_mask[OVERLAY_BATCH_MASK_BASE + w_off], bit);
            atomicOr(&dirty_face_mask[OVERLAY_FRAME_MASK_BASE + w_off], bit);
          }
          if (is_masked) {
            let dst = atomicAdd(&indirect_args[29], 1u);
            if (dst < BIN_DYN_MASKED_CAP) {
              draw_items[BIN_DYN_MASKED_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[10], 1u);
            } else {
              atomicMin(&indirect_args[29], BIN_DYN_MASKED_CAP);
              atomicAdd(&diagnostics[14], 1u);
            }
          } else if (double_sided) {
            let dst = atomicAdd(&indirect_args[25], 1u);
            if (dst < BIN_DYN_NONE_CAP) {
              draw_items[BIN_DYN_NONE_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[9], 1u);
            } else {
              atomicMin(&indirect_args[25], BIN_DYN_NONE_CAP);
              atomicAdd(&diagnostics[14], 1u);
            }
          } else {
            let dst = atomicAdd(&indirect_args[21], 1u);
            if (dst < BIN_DYN_BACK_CAP) {
              draw_items[BIN_DYN_BACK_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[8], 1u);
            } else {
              atomicMin(&indirect_args[21], BIN_DYN_BACK_CAP);
              atomicAdd(&diagnostics[14], 1u);
            }
          }
        } else {
          if (is_masked) {
            let dst = atomicAdd(&indirect_args[13], 1u);
            if (dst < BIN_STATIC_MASKED_CAP) {
              draw_items[BIN_STATIC_MASKED_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicAdd(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 1u); }
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[10], 1u);
            } else {
              atomicMin(&indirect_args[13], BIN_STATIC_MASKED_CAP);
              atomicAdd(&diagnostics[14], 1u);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicMax(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 258u); }
            }
          } else if (double_sided) {
            let dst = atomicAdd(&indirect_args[9], 1u);
            if (dst < BIN_STATIC_NONE_CAP) {
              draw_items[BIN_STATIC_NONE_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicAdd(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 1u); }
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[9], 1u);
            } else {
              atomicMin(&indirect_args[9], BIN_STATIC_NONE_CAP);
              atomicAdd(&diagnostics[14], 1u);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicMax(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 258u); }
            }
          } else {
            let dst = atomicAdd(&indirect_args[5], 1u);
            if (dst < BIN_STATIC_BACK_CAP) {
              draw_items[BIN_STATIC_BACK_OFFSET + dst] = LocalVsmDrawItem(meshlet_idx, dirty_idx);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicAdd(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 1u); }
              atomicAdd(&diagnostics[7], 1u);
              atomicAdd(&diagnostics[8], 1u);
            } else {
              atomicMin(&indirect_args[5], BIN_STATIC_BACK_CAP);
              atomicAdd(&diagnostics[14], 1u);
              if ((constants.partition_and_flags.z >> 16u) > 1u && !authored_dynamic) { atomicMax(&dirty_face_mask[max(STATIC_COST_BASE, DIRTY_FACE_NEXT_BASE + constants.atlas_and_frame.z) + (work.local_slot & 0xffffu)], 258u); }
            }
          }
        }
      }
      dirty_idx = atomicLoad(&dirty_face_mask[DIRTY_FACE_NEXT_BASE + dirty_idx]);
    }
  }
}
`;

/** Perspective hardware-clipped page rasterization shader (Mesh + VG, Reverse-Z depth32float).
 * When `useComposite` is true, targets the paired composite_slot `(work.local_slot >> 16) - 1`. */
/**
 * Local page raster consumes the same resident vertex data and frozen wind
 * publication as camera and directional visibility. Both opaque and native
 * MASK variants use this identical position; no center/radius substitution.
 */
function localVsmWindBindingsWgsl(enabled: boolean): string {
  if (!enabled) return "";
  return /* wgsl */ `
@group(1) @binding(6) var<storage, read> source_instances: array<EEngineInstanceRecord>;
${foliageWindConsumerWgsl(1, 7, 8, 9)}
`;
}

function localVsmWorldVertexWgsl(enabled: boolean): string {
  return enabled ? /* wgsl */ `
  var world_pos = hot_instance_world_position(frame_inst, local_pos);
  if ((frame_inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[rec.instance_slot];
    let has_vc = resident_has_vertex_color(cluster);
    world_pos += foliage_wind_displace(
      local_pos,
      resident_normal(cluster, vert_id),
      world_pos,
      vec3f(frame_inst.affine_0.w, frame_inst.affine_1.w, frame_inst.affine_2.w),
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(cluster, vert_id), has_vc),
      eengine_instance_wind_params_bits(cold_inst),
      false
    );
  }` : "let world_pos = hot_instance_world_position(frame_inst, local_pos);";
}

export function vsmLocalRasterWgsl(
  clipDistances: boolean,
  binOffset: number,
  bankCount = 4,
  useComposite = false,
  windEnabled = false
): string {
  const enableClip = clipDistances ? "enable clip_distances;\n" : "";
  const vsOut = clipDistances
    ? /* wgsl */ `
struct RasterOut {
  @builtin(position) position: vec4f,
  @builtin(clip_distances) clip_dist: array<f32, 4>,
}
`
    : /* wgsl */ `
struct RasterOut {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) slot_bounds_px: vec4f,
}
`;
  const fsBlock = clipDistances
    ? ""
    : /* wgsl */ `
@fragment
fn fs(in: RasterOut) {
  if (
    in.position.x < in.slot_bounds_px.x ||
    in.position.x >= in.slot_bounds_px.z ||
    in.position.y < in.slot_bounds_px.y ||
    in.position.y >= in.slot_bounds_px.w
  ) {
    discard;
  }
}
`;
  const resolveSlotXy = useComposite
    ? /* wgsl */ `  let comp_p1 = work.local_slot >> 16u;
  let unified = (work.flags & LOCAL_VSM_WORK_UNIFIED) != 0u;
  if (comp_p1 == 0u && !unified) {
    out.position = vec4f(0.0, 0.0, 0.0, 0.0);
    return out;
  }
  let global_c = constants.atlas_and_frame.y + (max(comp_p1, 1u) - 1u);
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  let slot_x = select(f32(global_c % atlas_axis), f32(work.slot_xy & 0xffffu), unified);
  let slot_y = select(f32(global_c / atlas_axis), f32(work.slot_xy >> 16u), unified);`
    : /* wgsl */ `  let slot_x = f32(work.slot_xy & 0xffffu);
  let slot_y = f32(work.slot_xy >> 16u);`;

  const fillOut = clipDistances
    ? /* wgsl */ `
  let x_min = (slot_x * stride) * inv_dim_x * 2.0 - 1.0;
  let x_max = ((slot_x + 1.0) * stride) * inv_dim_x * 2.0 - 1.0;
  let y_max = 1.0 - (slot_y * stride) * inv_dim_y * 2.0;
  let y_min = 1.0 - ((slot_y + 1.0) * stride) * inv_dim_y * 2.0;
  out.position = clip_out;
  out.clip_dist = array<f32, 4>(
    clip_out.x - x_min * clip_out.w,
    x_max * clip_out.w - clip_out.x,
    clip_out.y - y_min * clip_out.w,
    y_max * clip_out.w - clip_out.y
  );
  return out;
`
    : /* wgsl */ `
  out.position = clip_out;
  out.slot_bounds_px = vec4f(
    slot_x * stride,
    slot_y * stride,
    (slot_x + 1.0) * stride,
    (slot_y + 1.0) * stride
  );
  return out;
`;

  return /* wgsl */ `${enableClip}
${LOCAL_VSM_ABI_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${residentGeometryBanks(0, 4, bankCount)}
${RESIDENT_GEOMETRY_WGSL}
${localVsmWindBindingsWgsl(windEnabled)}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u,
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

@group(1) @binding(0) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(1) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;
@group(1) @binding(2) var<storage, read> draw_items: array<LocalVsmDrawItem>;

${vsOut}

@vertex
fn vs(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> RasterOut {
  var out: RasterOut;
  let item_idx = ${binOffset}u + iid;
  if (item_idx >= arrayLength(&draw_items)) {
    out.position = vec4f(0.0, 0.0, 0.0, 0.0);
    return out;
  }
  let item = draw_items[item_idx];
  let rec = queue.refs[item.meshlet_index];
  let cluster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  let tri_count = hot_raster_triangle_count(cluster);
  let tri_idx = vid / 3u;
  if (tri_idx >= tri_count) {
    out.position = vec4f(0.0, 0.0, 0.0, 0.0);
    return out;
  }

  let frame_inst = frame_instances[rec.instance_slot];
  var tri = resident_triangle(cluster, tri_idx);
  if (hot_instance_mirrored(frame_inst.flags)) {
    tri = tri.xzy;
  }
  let corner = vid - tri_idx * 3u;
  let vert_id = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);
  let local_pos = resident_position(cluster, vert_id);
  ${localVsmWorldVertexWgsl(windEnabled)}

  let work = dirty_pages.works[item.dirty_page_index];
  let proj = face_projections[work.face];
  let clip = proj.light_view_proj * vec4f(world_pos, 1.0);

  let axis = f32(local_vsm_mip_axis(work.mip));
  let px = f32(work.page_xy & 0xffffu);
  let py = f32(work.page_xy >> 16u);
${resolveSlotXy}
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);
  let border = f32(LOCAL_VSM_BORDER);
  let packed_dim = constants.partition_and_flags.x;
  let atlas_w = f32(packed_dim & 0xffffu);
  let atlas_h_raw = packed_dim >> 16u;
  let atlas_h = select(atlas_w, f32(atlas_h_raw), atlas_h_raw != 0u);
  let inv_dim_x = 1.0 / max(atlas_w, 1.0);
  let inv_dim_y = 1.0 / max(atlas_h, 1.0);

  let origin_x = slot_x * stride + border;
  let origin_y = slot_y * stride + border;
  let sx = axis * page_size * inv_dim_x;
  let sy = axis * page_size * inv_dim_y;
  let ox = 2.0 * (origin_x + (0.5 * axis - px) * page_size) * inv_dim_x - 1.0;
  let oy = 1.0 - 2.0 * (origin_y + (0.5 * axis - py) * page_size) * inv_dim_y;
  let clip_out = vec4f(sx * clip.x + ox * clip.w, sy * clip.y + oy * clip.w, clip.z, clip.w);

${fillOut}
}
${fsBlock}
`;
}

/**
 * V2-W3 Local VSM AlphaTested perspective page rasterization shader (`raster_class > 0`).
 * Supports both static slot and dynamic composite slot (`useComposite`).
 */
export function vsmLocalMaskedRasterWgsl(
  program: NativeMaterialProgram,
  clipDistances: boolean,
  binOffset: number,
  targetRasterClass: number,
  hashed = false,
  bankCount = 4,
  useComposite = false,
  windEnabled = false
): string {
  const enableClip = clipDistances ? "enable clip_distances;\n" : "";
  const rayFront = program.inputs.some(input => input.name === RAY_MATERIAL_INPUT.front);
  const expressions: Record<string, string> = {
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(front_facing != (in.ray_mirrored!=0u)),0.0,0.0,0.0)",
    [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
    uv0: "vec4f(in.uv01.xy, 0.0, 0.0)",
    uv1: "vec4f(in.uv01.zw, 0.0, 0.0)",
    uv2: "vec4f(in.uv2, 0.0, 0.0)",
    vertexColor: "in.vcolor",
    worldPosition: "vec4f(in.world_pos, 1.0)",
    position: "vec4f(in.obj_pos, 1.0)",
    worldNormal: "vec4f(normalize(in.world_normal), 0.0)",
    normal: "vec4f(normalize(in.world_normal), 0.0)",
    cameraPosition: "vec4f(constants.camera_pos_fov.xyz, 1.0)",
    viewDirection: "vec4f(normalize(constants.camera_pos_fov.xyz - in.world_pos), 0.0)"
  };
  const inputs = program.inputs
    .map((input, slot) => {
      const uniform = input.domain === "dynamic" || input.domain === "nonlocal";
      const value = uniform
        ? program.instanceInputs
          ? `vec4f(${Array.from({ length: 4 }, (_, lane) => `native_material_constant(entry.constant_base, ${program.constants.length + 2 + slot * 4 + lane}u)`).join(", ")})`
          : `frame_inputs[${slot}u]`
        : expressions[input.name];
      if (!value) {
        if (RAY_MATERIAL_INPUT_NAMES.includes(input.name)) throw new RangeError(`Unsupported local VSM ray coverage input ${input.name}`);
        return "";
      }
      return `let input_${slot} = ${value};
  inputs.center[${slot}u] = input_${slot};
  inputs.x[${slot}u] = input_${slot}${uniform ? "" : ` + dpdx(input_${slot})`};
  inputs.y[${slot}u] = input_${slot}${uniform ? "" : ` + dpdy(input_${slot})`};`;
    })
    .filter(Boolean)
    .join("\n  ");

  const clipField = clipDistances ? "  @builtin(clip_distances) clip_dist: array<f32, 4>,\n" : "";
  const boundsField = clipDistances ? "" : "  @location(6) @interpolate(flat) slot_bounds_px: vec4f,\n";
  const boundsDiscard = clipDistances
    ? ""
    : `if (in.position.x < in.slot_bounds_px.x || in.position.x >= in.slot_bounds_px.z || in.position.y < in.slot_bounds_px.y || in.position.y >= in.slot_bounds_px.w) { discard; }\n  `;
  const resolveSlotXy = useComposite
    ? `let comp_p1 = work.local_slot >> 16u;
  let unified = (work.flags & LOCAL_VSM_WORK_UNIFIED) != 0u;
  if (comp_p1 == 0u && !unified) { return out; }
  let global_c = constants.atlas_and_frame.y + (max(comp_p1, 1u) - 1u);
  let atlas_axis = max(constants.atlas_and_frame.x, 1u);
  let slot_x = select(f32(global_c % atlas_axis), f32(work.slot_xy & 0xffffu), unified);
  let slot_y = select(f32(global_c / atlas_axis), f32(work.slot_xy >> 16u), unified);`
    : `let slot_x = f32(work.slot_xy & 0xffffu);
  let slot_y = f32(work.slot_xy >> 16u);`;

  const fillClip = clipDistances
    ? `let x_min = (slot_x * stride) * inv_dim_x * 2.0 - 1.0;
  let x_max = ((slot_x + 1.0) * stride) * inv_dim_x * 2.0 - 1.0;
  let y_max = 1.0 - (slot_y * stride) * inv_dim_y * 2.0;
  let y_min = 1.0 - ((slot_y + 1.0) * stride) * inv_dim_y * 2.0;
  out.clip_dist = array<f32, 4>(
    clip_out.x - x_min * clip_out.w,
    x_max * clip_out.w - clip_out.x,
    clip_out.y - y_min * clip_out.w,
    y_max * clip_out.w - clip_out.y
  );`
    : `out.slot_bounds_px = vec4f(slot_x * stride, slot_y * stride, (slot_x + 1.0) * stride, (slot_y + 1.0) * stride);`;

  return /* wgsl */ `${enableClip}
${LOCAL_VSM_ABI_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 4, bankCount)}
${RESIDENT_GEOMETRY_WGSL}
${localVsmWindBindingsWgsl(windEnabled)}

struct LocalVsmConstants {
  inverse_view_proj: mat4x4f,
  camera_pos_fov: vec4f,
  viewport_and_lights: vec4u,
  atlas_and_frame: vec4u,
  partition_and_flags: vec4u,
}

struct DirtyPagesRead {
  dirty_count: u32,
  static_dirty_count: u32,
  dynamic_only_count: u32,
  overflow_count: u32,
  works: array<LocalVsmDirtyWork>,
}

@group(0) @binding(0) var<uniform> constants: LocalVsmConstants;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

@group(1) @binding(0) var<storage, read> face_projections: array<LocalVsmFaceProjection>;
@group(1) @binding(1) var<storage, read> dirty_pages: DirtyPagesRead;
@group(1) @binding(2) var<storage, read> draw_items: array<LocalVsmDrawItem>;
@group(1) @binding(3) var<storage, read> material_constants: array<f32>;
@group(1) @binding(4) var<storage, read> raster_directory: array<NativeRasterDirectoryEntry>;
@group(1) @binding(5) var<uniform> frame_inputs: array<vec4f, ${Math.max(1, program.inputCount)}>;

fn native_material_constant(base: u32, slot: u32) -> f32 { return material_constants[base + slot]; }
${program.source.replaceAll("@group(3)", "@group(2)")}
${nativeCoverageEvaluationWgsl(program, hashed)}

struct MaskedOut {
  @builtin(position) position: vec4f,
${clipField}  @location(0) uv01: vec4f,
  @location(1) uv2: vec2f,
  @location(2) vcolor: vec4f,
  @location(3) world_pos: vec3f,
  @location(4) obj_pos: vec3f,
  @location(5) world_normal: vec3f,
${boundsField}  @location(7) @interpolate(flat) mat_slot: u32,
${hashed ? "  @location(8) @interpolate(flat) hash_seed: u32,\n" : ""}${rayFront?"  @location(9) @interpolate(flat) ray_mirrored: u32,\n":""}}

struct MaskedFragIn {
  @builtin(position) position: vec4f,
  @location(0) uv01: vec4f,
  @location(1) uv2: vec2f,
  @location(2) vcolor: vec4f,
  @location(3) world_pos: vec3f,
  @location(4) obj_pos: vec3f,
  @location(5) world_normal: vec3f,
${boundsField}  @location(7) @interpolate(flat) mat_slot: u32,
${hashed ? "  @location(8) @interpolate(flat) hash_seed: u32,\n" : ""}${rayFront?"  @location(9) @interpolate(flat) ray_mirrored: u32,\n":""}}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> MaskedOut {
  var out: MaskedOut;
  out.position = vec4f(2.0, 2.0, 2.0, 1.0);
  let item_idx = ${binOffset}u + iid;
  if (item_idx >= arrayLength(&draw_items)) { return out; }
  let item = draw_items[item_idx];
  let rec = queue.refs[item.meshlet_index];
  if (rec.instance_slot >= arrayLength(&frame_instances)) { return out; }
  let frame_inst = frame_instances[rec.instance_slot];
  let mat_slot = hot_instance_material(frame_inst);
  if (mat_slot >= arrayLength(&raster_directory)) { return out; }
  let mat_entry = raster_directory[mat_slot];
  if (mat_entry.valid == 0u || mat_entry.raster_class != ${targetRasterClass}u) { return out; }

  let cluster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  let tri_count = hot_raster_triangle_count(cluster);
  let tri_idx = vid / 3u;
  if (tri_idx >= tri_count) { return out; }

  var tri = resident_triangle(cluster, tri_idx);
  if (hot_instance_mirrored(frame_inst.flags)) {
    tri = tri.xzy;
  }
  let corner = vid - tri_idx * 3u;
  let vert_id = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);
  let local_pos = resident_position(cluster, vert_id);
  ${localVsmWorldVertexWgsl(windEnabled)}

  let work = dirty_pages.works[item.dirty_page_index];
  let proj = face_projections[work.face];
  let clip = proj.light_view_proj * vec4f(world_pos, 1.0);

  let axis = f32(local_vsm_mip_axis(work.mip));
  let px = f32(work.page_xy & 0xffffu);
  let py = f32(work.page_xy >> 16u);
  ${resolveSlotXy}
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);
  let border = f32(LOCAL_VSM_BORDER);
  let packed_dim = constants.partition_and_flags.x;
  let atlas_w = f32(packed_dim & 0xffffu);
  let atlas_h_raw = packed_dim >> 16u;
  let atlas_h = select(atlas_w, f32(atlas_h_raw), atlas_h_raw != 0u);
  let inv_dim_x = 1.0 / max(atlas_w, 1.0);
  let inv_dim_y = 1.0 / max(atlas_h, 1.0);

  let origin_x = slot_x * stride + border;
  let origin_y = slot_y * stride + border;
  let sx = axis * page_size * inv_dim_x;
  let sy = axis * page_size * inv_dim_y;
  let ox = 2.0 * (origin_x + (0.5 * axis - px) * page_size) * inv_dim_x - 1.0;
  let oy = 1.0 - 2.0 * (origin_y + (0.5 * axis - py) * page_size) * inv_dim_y;
  let clip_out = vec4f(sx * clip.x + ox * clip.w, sy * clip.y + oy * clip.w, clip.z, clip.w);

  out.position = clip_out;
  ${fillClip}
  out.uv01 = vec4f(resident_uv(cluster, vert_id, 0u), resident_uv(cluster, vert_id, 1u));
  out.uv2 = resident_uv(cluster, vert_id, 2u);
  out.vcolor = select(vec4f(1.0), resident_color(cluster, vert_id), resident_has_vertex_color(cluster));
  out.world_pos = world_pos;
  out.obj_pos = local_pos;
  out.world_normal = hot_instance_transform_normal(
    frame_inst,
    resident_normal(cluster, vert_id),
    vec3f(0.0, 1.0, 0.0)
  );
  out.mat_slot = mat_slot;
  ${rayFront?"out.ray_mirrored=u32(hot_instance_mirrored(frame_inst.flags));":""}
${hashed ? "  out.hash_seed = alpha_hash_instance_seed(rec.instance_slot, frame_inst.generation);\n" : ""}  return out;
}

@fragment
fn fs(in: MaskedFragIn${rayFront?", @builtin(front_facing) front_facing: bool":""}) {
  ${boundsDiscard}if (in.mat_slot >= arrayLength(&raster_directory)) { discard; }
  let entry = raster_directory[in.mat_slot];
  if (entry.valid == 0u) { discard; }
  var inputs: NativeMaterialInputs;
  ${inputs}
  let alpha = native_coverage_alpha(entry.constant_base, inputs);
  ${
    hashed
      ? `let threshold = native_coverage_hash_threshold(entry.constant_base, in.obj_pos,
    dpdx(in.obj_pos), dpdy(in.obj_pos), in.hash_seed);
  if (alpha < threshold) { discard; }`
      : "if (alpha < native_coverage_cutoff(entry.constant_base)) { discard; }"
  }
}
`;
}
