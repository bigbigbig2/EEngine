/**
 * Unified GPU-Driven Shadow Atlas Rasterization Shaders (Sun CSM + Cached Local Shadow Atlas).
 *
 * Replaces all virtual shadow map page-table, software depth flush, and clip-distance shaders
 * with a clean, portable WebGPU pipeline rendering directly into viewport/scissor-clipped rects
 * of the shared 4096x4096 depth32float shadow atlas:
 *   1. `SHADOW_ATLAS_CLEAR_WGSL`: 1-triangle Reverse-Z clear (z = 0.0) inside active rect.
 *   2. `SHADOW_CULL_AND_BIN_WGSL`: frustum-culls resident Mesh + VG clusters against dirty target
 *      views (up to 64 views/batch) and compacts 3 indirect bins per view: back / none / masked.
 *   3. `shadowOpaqueRasterWgsl`: depth-only vertex-only hardware rasterizer (0 fragment cost!).
 *   4. `shadowMaskedRasterWgsl`: exact native_coverage_alpha cutout/hashed rasterizer.
 */
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { NATIVE_RASTER_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { RESIDENT_CLUSTER_WGSL } from "../../gpu/ResidentClusterAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import { nativeCoverageEvaluationWgsl } from "../native/native_coverage.js";
import { RAY_MATERIAL_INPUT, RAY_MATERIAL_INPUT_NAMES } from "../native/native_ray_material_context.js";
import {
  foliageWindConsumerWgsl,
  WIND_FIELD_FLAG_ACTIVE,
  WIND_FIELD_UNIFORM_WGSL
} from "../foliage/foliage_wind.js";

export const UNIFIED_SHADOW_MAX_VIEWS = 64;
export const UNIFIED_SHADOW_BINS_PER_VIEW = 3; // 0 = back, 1 = none, 2 = masked
export const UNIFIED_SHADOW_VIEW_STRIDE_WORDS = 24; // 96 B: mat4x4f vp (16) + vec4f lightPosRange (4) + vec4f meta (4)
export const UNIFIED_SHADOW_VIEW_STRIDE_BYTES = UNIFIED_SHADOW_VIEW_STRIDE_WORDS * 4;
/** Draw item capacities per dirty view (conservative, 16-byte aligned bins). */
export const UNIFIED_SHADOW_BACK_CAP_PER_VIEW = 16384;
export const UNIFIED_SHADOW_NONE_CAP_PER_VIEW = 8192;
export const UNIFIED_SHADOW_MASKED_CAP_PER_VIEW = 8192;
export const UNIFIED_SHADOW_ITEMS_PER_VIEW =
  UNIFIED_SHADOW_BACK_CAP_PER_VIEW +
  UNIFIED_SHADOW_NONE_CAP_PER_VIEW +
  UNIFIED_SHADOW_MASKED_CAP_PER_VIEW; // 32,768 u32 = 128 KiB per view (max 64 views = 8 MiB)

/** Uniform stride per target view for vertex raster (256-byte minUniformBufferOffsetAlignment safe). */
export const UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE = 256;

export const SHADOW_ATLAS_CLEAR_WGSL = /* wgsl */ `
@vertex
fn clear_vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  var pos = vec2f(-1.0, -1.0);
  if (vid == 1u) {
    pos = vec2f(3.0, -1.0);
  } else if (vid == 2u) {
    pos = vec2f(-1.0, 3.0);
  }
  return vec4f(pos, 0.0, 1.0);
}
`;

export const SHADOW_ATLAS_DEPTH_COPY_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_depth: texture_depth_2d;

@vertex
fn copy_vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  var pos = vec2f(-1.0, -1.0);
  if (vid == 1u) {
    pos = vec2f(3.0, -1.0);
  } else if (vid == 2u) {
    pos = vec2f(-1.0, 3.0);
  }
  return vec4f(pos, 0.0, 1.0);
}

@fragment
fn copy_fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  return textureLoad(src_depth, vec2i(pos.xy), 0);
}
`;

export const SHADOW_CULL_AND_BIN_WGSL = /* wgsl */ `
${WIND_FIELD_UNIFORM_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${RESIDENT_CLUSTER_WGSL}

struct ShadowCullParams {
  dirty_view_count: u32,
  max_items_back: u32,
  max_items_none: u32,
  max_items_masked: u32,
  direction_changing_casters: u32,
}

struct ShadowTargetView {
  view_proj: mat4x4f,
  // Perspective local face: xyz = lightPos, w = range (> 0).
  // Orthographic sun CSM:   xyz = orthoHalfInvScale (|col0|, |col1|, |col2|), w = 0.0.
  pos_and_range: vec4f,
  extra: vec4f,
}

const CASTER_REQUIRED_FLAGS: u32 = ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u;
const CASTER_MASK_FLAGS: u32 = ${
  GPU_INSTANCE_FLAGS.Active |
  GPU_INSTANCE_FLAGS.CastsShadow |
  GPU_INSTANCE_FLAGS.Transparent |
  GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow |
  GPU_INSTANCE_FLAGS.GeometryPending
}u;

const ITEMS_PER_VIEW: u32 = ${UNIFIED_SHADOW_ITEMS_PER_VIEW}u;
const BACK_OFFSET: u32 = 0u;
const NONE_OFFSET: u32 = ${UNIFIED_SHADOW_BACK_CAP_PER_VIEW}u;
const MASKED_OFFSET: u32 = ${UNIFIED_SHADOW_BACK_CAP_PER_VIEW + UNIFIED_SHADOW_NONE_CAP_PER_VIEW}u;

// Group 0: scene geometry & queue
@group(0) @binding(0) var<uniform> cull_params: ShadowCullParams;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

// Group 1: dirty target views & output bins
@group(1) @binding(0) var<storage, read> target_views: array<ShadowTargetView>;
@group(1) @binding(1) var<storage, read> raster_directory: array<NativeRasterDirectoryEntry>;
@group(1) @binding(2) var<storage, read_write> draw_items: array<u32>;
@group(1) @binding(3) var<storage, read_write> indirect_args: array<atomic<u32>>;
@group(1) @binding(4) var<uniform> foliage_wind_uniform: WindFieldUniform;

fn sphere_intersects_ortho(view: ShadowTargetView, center: vec3f, radius: f32) -> bool {
  let clip = view.view_proj * vec4f(center, 1.0);
  let rx = radius * view.pos_and_range.x;
  let ry = radius * view.pos_and_range.y;
  let rz = radius * view.pos_and_range.z;
  if (clip.x + rx < -1.0 || clip.x - rx > 1.0) {
    return false;
  }
  if (clip.y + ry < -1.0 || clip.y - ry > 1.0) {
    return false;
  }
  if (clip.z + rz < 0.0 || clip.z - rz > 1.0) {
    return false;
  }
  return true;
}

fn sphere_intersects_perspective(view: ShadowTargetView, center: vec3f, radius: f32) -> bool {
  let to_center = center - view.pos_and_range.xyz;
  let max_dist = view.pos_and_range.w + radius;
  if (dot(to_center, to_center) > max_dist * max_dist) {
    return false;
  }
  var out_l = true;
  var out_r = true;
  var out_b = true;
  var out_t = true;
  var any_in_front = false;
  for (var corner = 0u; corner < 8u; corner++) {
    let sx = select(-radius, radius, (corner & 1u) != 0u);
    let sy = select(-radius, radius, (corner & 2u) != 0u);
    let sz = select(-radius, radius, (corner & 4u) != 0u);
    let clip = view.view_proj * vec4f(center + vec3f(sx, sy, sz), 1.0);
    if (clip.w > 1e-4) {
      any_in_front = true;
    }
    out_l = out_l && (clip.x < -1.05 * clip.w);
    out_r = out_r && (clip.x > 1.05 * clip.w);
    out_b = out_b && (clip.y < -1.05 * clip.w);
    out_t = out_t && (clip.y > 1.05 * clip.w);
  }
  return any_in_front && !out_l && !out_r && !out_b && !out_t;
}

@compute @workgroup_size(1)
fn prepare_cull_dispatch() {
  let meshlets = queue.control.count;
  let views = cull_params.dirty_view_count;
  let groups = select(0u, (meshlets + 63u) / 64u, meshlets > 0u && views > 0u);
  // Words [0..2]: compute cull dispatch args
  atomicStore(&indirect_args[0u], groups);
  atomicStore(&indirect_args[1u], 1u);
  atomicStore(&indirect_args[2u], 1u);
}

@compute @workgroup_size(64)
fn reset_view_bins(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let total_bins = cull_params.dirty_view_count * ${UNIFIED_SHADOW_BINS_PER_VIEW}u;
  if (idx >= total_bins) {
    return;
  }
  // Draw indirect args start at word 4: 4 words per bin (vertexCount=384, instanceCount=0, firstVertex=0, firstInstance=0)
  let base = 4u + idx * 4u;
  atomicStore(&indirect_args[base + 0u], 384u);
  atomicStore(&indirect_args[base + 1u], 0u);
  atomicStore(&indirect_args[base + 2u], 0u);
  atomicStore(&indirect_args[base + 3u], 0u);
}

@compute @workgroup_size(64)
fn cull_and_bin(@builtin(global_invocation_id) gid: vec3u) {
  let views = min(cull_params.dirty_view_count, ${UNIFIED_SHADOW_MAX_VIEWS}u);
  if (views == 0u) {
    return;
  }
  let meshlet_idx = gid.x;
  if (meshlet_idx >= queue.control.count) {
    return;
  }
  let rec = queue.refs[meshlet_idx];
  if (rec.instance_slot >= arrayLength(&frame_instances)) {
    return;
  }
  let hot_inst = frame_instances[rec.instance_slot];
  // Scene-level current Native proof admits only dielectric casters with no
  // discrete straight-through transmission. Their redirected energy is a
  // separate transport product; this depth atlas is only the straight term.
  let transparent=(hot_inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
  let directionChanging=transparent&&cull_params.direction_changing_casters!=0u;
  let casterMask=select(CASTER_MASK_FLAGS,CASTER_MASK_FLAGS&~${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow}u,directionChanging);
  if ((hot_inst.flags & casterMask) != CASTER_REQUIRED_FLAGS) {
    return;
  }

  let c_raster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  if (hot_raster_triangle_count(c_raster) == 0u || hot_raster_vertex_count(c_raster) == 0u) {
    return;
  }
  let c_cull = hot_cull_cluster_read(&source_heap, rec.descriptor_slot);
  let local_center = 0.5 * (c_cull.bounds_min + c_cull.bounds_max);
  let local_radius = length(0.5 * (c_cull.bounds_max - c_cull.bounds_min));
  let center_w = hot_instance_world_position(hot_inst, local_center);
  let wind_active = (bitcast<u32>(foliage_wind_uniform.domain_params.z) & ${WIND_FIELD_FLAG_ACTIVE}u) != 0u;
  let wind_pad = select(
    0.0,
    max(0.0, foliage_wind_uniform.domain_params.y),
    wind_active && (hot_inst.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u
  );
  let radius_w = max(local_radius * hot_inst.conservative_scale, 0.01) + wind_pad;

  let double_sided = (hot_inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  var bin_kind = select(0u, 1u, double_sided||directionChanging);
  if ((hot_inst.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) {
    let mat_slot = hot_instance_material(hot_inst);
    if (mat_slot < arrayLength(&raster_directory)) {
      let mat_entry = raster_directory[mat_slot];
      if (mat_entry.valid != 0u && mat_entry.raster_class != 0u) {
        bin_kind = 2u;
      }
    }
  }

  let bin_local_offset = select(select(BACK_OFFSET, NONE_OFFSET, bin_kind == 1u), MASKED_OFFSET, bin_kind == 2u);
  let bin_cap = select(
    select(cull_params.max_items_back, cull_params.max_items_none, bin_kind == 1u),
    cull_params.max_items_masked,
    bin_kind == 2u
  );

  for (var vi = 0u; vi < views; vi++) {
    let view = target_views[vi];
    let hit = select(
      sphere_intersects_ortho(view, center_w, radius_w),
      sphere_intersects_perspective(view, center_w, radius_w),
      view.pos_and_range.w > 0.0
    );
    if (!hit) {
      continue;
    }
    let count_word = 4u + (vi * ${UNIFIED_SHADOW_BINS_PER_VIEW}u + bin_kind) * 4u + 1u;
    let dst = atomicAdd(&indirect_args[count_word], 1u);
    if (dst < bin_cap) {
      draw_items[vi * ITEMS_PER_VIEW + bin_local_offset + dst] = meshlet_idx;
    } else {
      atomicMin(&indirect_args[count_word], bin_cap);
    }
  }
}
`;

function shadowWindBindingsWgsl(enabled: boolean): string {
  if (!enabled) {
    return "";
  }
  return /* wgsl */ `
@group(1) @binding(6) var<storage, read> source_instances: array<EEngineInstanceRecord>;
${foliageWindConsumerWgsl(1, 7, 8, 9)}
`;
}

function shadowWorldVertexWgsl(enabled: boolean): string {
  if (!enabled) {
    return "let world_pos = hot_instance_world_position(frame_inst, local_pos);";
  }
  return /* wgsl */ `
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
  }`;
}

/** Depth-only hardware opaque shadow rasterizer (zero fragment shader!). */
export function shadowOpaqueRasterWgsl(bankCount = 4, windEnabled = false): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${residentGeometryBanks(0, 4, bankCount)}
${RESIDENT_GEOMETRY_WGSL}
${shadowWindBindingsWgsl(windEnabled)}

struct ShadowViewUniform {
  view_proj: mat4x4f,
  camera_pos_and_offset: vec4f, // xyz = cameraPos, w = bitcast<f32>(binItemOffset)
}

@group(0) @binding(0) var<uniform> view_u: ShadowViewUniform;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

@group(1) @binding(0) var<storage, read> draw_items: array<u32>;

@vertex
fn vs(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> @builtin(position) vec4f {
  let item_idx = bitcast<u32>(view_u.camera_pos_and_offset.w) + iid;
  if (item_idx >= arrayLength(&draw_items)) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let meshlet_idx = draw_items[item_idx];
  let rec = queue.refs[meshlet_idx];
  let cluster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  let tri_count = hot_raster_triangle_count(cluster);
  let tri_idx = vid / 3u;
  if (tri_idx >= tri_count) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let frame_inst = frame_instances[rec.instance_slot];
  var tri = resident_triangle(cluster, tri_idx);
  if (hot_instance_mirrored(frame_inst.flags)) {
    tri = tri.xzy;
  }
  let corner = vid - tri_idx * 3u;
  let vert_id = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);
  let local_pos = resident_position(cluster, vert_id);
  ${shadowWorldVertexWgsl(windEnabled)}
  return view_u.view_proj * vec4f(world_pos, 1.0);
}
`;
}

/** Alpha-tested / hashed masked shadow rasterizer (`raster_class > 0`). */
export function shadowMaskedRasterWgsl(
  program: NativeMaterialProgram,
  targetRasterClass: number,
  hashed = false,
  bankCount = 4,
  windEnabled = false
): string {
  const rayFront = program.inputs.some((input) => input.name === RAY_MATERIAL_INPUT.front);
  const expressions: Record<string, string> = {
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(front_facing != (in.ray_mirrored != 0u)), 0.0, 0.0, 0.0)",
    [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
    uv0: "vec4f(in.uv01.xy, 0.0, 0.0)",
    uv1: "vec4f(in.uv01.zw, 0.0, 0.0)",
    uv2: "vec4f(in.uv2, 0.0, 0.0)",
    vertexColor: "in.vcolor",
    worldPosition: "vec4f(in.world_pos, 1.0)",
    position: "vec4f(in.obj_pos, 1.0)",
    worldNormal: "vec4f(normalize(in.world_normal), 0.0)",
    normal: "vec4f(normalize(in.world_normal), 0.0)",
    cameraPosition: "vec4f(view_u.camera_pos_and_offset.xyz, 1.0)",
    viewDirection: "vec4f(normalize(view_u.camera_pos_and_offset.xyz - in.world_pos), 0.0)"
  };
  const inputs = program.inputs
    .map((input, slot) => {
      const uniform = input.domain === "dynamic" || input.domain === "nonlocal";
      const value = uniform
        ? program.instanceInputs
          ? `vec4f(${Array.from(
              { length: 4 },
              (_, lane) =>
                `native_material_constant(entry.constant_base, ${program.constants.length + 2 + slot * 4 + lane}u)`
            ).join(", ")})`
          : `frame_inputs[${slot}u]`
        : expressions[input.name];
      if (!value) {
        if (RAY_MATERIAL_INPUT_NAMES.includes(input.name)) {
          throw new RangeError(`Unsupported shadow ray coverage input ${input.name}`);
        }
        return "";
      }
      return `let input_${slot} = ${value};
  inputs.center[${slot}u] = input_${slot};
  inputs.x[${slot}u] = input_${slot}${uniform ? "" : ` + dpdx(input_${slot})`};
  inputs.y[${slot}u] = input_${slot}${uniform ? "" : ` + dpdy(input_${slot})`};`;
    })
    .filter(Boolean)
    .join("\n  ");

  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 4, bankCount)}
${RESIDENT_GEOMETRY_WGSL}
${shadowWindBindingsWgsl(windEnabled)}

struct ShadowViewUniform {
  view_proj: mat4x4f,
  camera_pos_and_offset: vec4f,
}

@group(0) @binding(0) var<uniform> view_u: ShadowViewUniform;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> queue: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;

@group(1) @binding(0) var<storage, read> draw_items: array<u32>;
@group(1) @binding(1) var<storage, read> material_constants: array<f32>;
@group(1) @binding(2) var<storage, read> raster_directory: array<NativeRasterDirectoryEntry>;
@group(1) @binding(3) var<uniform> frame_inputs: array<vec4f, ${Math.max(1, program.inputCount)}>;

fn native_material_constant(base: u32, slot: u32) -> f32 {
  return material_constants[base + slot];
}
${program.source.replaceAll("@group(3)", "@group(2)")}
${nativeCoverageEvaluationWgsl(program, hashed)}

struct MaskedOut {
  @builtin(position) position: vec4f,
  @location(0) uv01: vec4f,
  @location(1) uv2: vec2f,
  @location(2) vcolor: vec4f,
  @location(3) world_pos: vec3f,
  @location(4) obj_pos: vec3f,
  @location(5) world_normal: vec3f,
  @location(6) @interpolate(flat) mat_slot: u32,
${hashed ? "  @location(7) @interpolate(flat) hash_seed: u32,\n" : ""}${rayFront ? "  @location(8) @interpolate(flat) ray_mirrored: u32,\n" : ""}}

@vertex
fn vs(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> MaskedOut {
  var out: MaskedOut;
  out.position = vec4f(2.0, 2.0, 2.0, 1.0);
  let item_idx = bitcast<u32>(view_u.camera_pos_and_offset.w) + iid;
  if (item_idx >= arrayLength(&draw_items)) {
    return out;
  }
  let meshlet_idx = draw_items[item_idx];
  let rec = queue.refs[meshlet_idx];
  if (rec.instance_slot >= arrayLength(&frame_instances)) {
    return out;
  }
  let frame_inst = frame_instances[rec.instance_slot];
  let mat_slot = hot_instance_material(frame_inst);
  if (mat_slot >= arrayLength(&raster_directory)) {
    return out;
  }
  let mat_entry = raster_directory[mat_slot];
  if (mat_entry.valid == 0u || mat_entry.raster_class != ${targetRasterClass}u) {
    return out;
  }
  let cluster = hot_raster_cluster_read(&source_heap, rec.descriptor_slot);
  let tri_count = hot_raster_triangle_count(cluster);
  let tri_idx = vid / 3u;
  if (tri_idx >= tri_count) {
    return out;
  }
  var tri = resident_triangle(cluster, tri_idx);
  if (hot_instance_mirrored(frame_inst.flags)) {
    tri = tri.xzy;
  }
  let corner = vid - tri_idx * 3u;
  let vert_id = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);
  let local_pos = resident_position(cluster, vert_id);
  ${shadowWorldVertexWgsl(windEnabled)}

  out.position = view_u.view_proj * vec4f(world_pos, 1.0);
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
${hashed ? "  out.hash_seed = alpha_hash_instance_seed(rec.instance_slot, frame_inst.generation);\n" : ""}${rayFront ? "  out.ray_mirrored = u32(hot_instance_mirrored(frame_inst.flags));\n" : ""}  return out;
}

@fragment
fn fs(in: MaskedOut${rayFront ? ", @builtin(front_facing) front_facing: bool" : ""}) {
  if (in.mat_slot >= arrayLength(&raster_directory)) {
    discard;
  }
  let entry = raster_directory[in.mat_slot];
  if (entry.valid == 0u) {
    discard;
  }
  var inputs: NativeMaterialInputs;
  ${inputs}
  let alpha = native_coverage_alpha(entry.constant_base, inputs);
  ${
    hashed
      ? `let threshold = native_coverage_hash_threshold(
    entry.constant_base,
    in.obj_pos,
    dpdx(in.obj_pos),
    dpdy(in.obj_pos),
    in.hash_seed
  );
  if (alpha < threshold) {
    discard;
  }`
      : `if (alpha < native_coverage_cutoff(entry.constant_base)) {
    discard;
  }`
  }
}
`;
}
