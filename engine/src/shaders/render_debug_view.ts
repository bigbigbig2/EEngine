import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";
/**
 * 统一 Render Debug View 的 authored WGSL。
 *
 * 三个 shader 都只在 debug view 启用时执行一个全屏三角形。输入只读，
 * 输出为 rgba16float；输出尺寸可与内部渲染尺寸不同，坐标按整数比例映射。
 */

import { GPU_SHADING_MATERIAL_WGSL } from "../gpu/GpuShadingMaterialAbi.js";
import { GPU_MESHLET_RASTER_WORK_WGSL } from "../gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_SHADING_SURFACE_LITE_WGSL } from "../gpu/GpuComputeMaterialAbi.js";
import { GPU_HDR_FORMAT } from "../gpu/GpuHdrAbi.js";
import { GPU_COMPUTE_MATERIAL_ABI_WGSL } from "../gpu/GpuComputeMaterialAbi.js";
import {
  GPU_VISIBILITY_DEBUG_COLORS,
  GPU_VISIBILITY_DEBUG_STATUS_WGSL
} from "../gpu/GpuVisibilityDebugResolve.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { VIS_MESH_CLEAR_SENTINEL } from "../render/VisibilityBufferContract.js";
import { FULLSCREEN_PASS_VERTEX_WGSL } from "./fullscreen_triangle.js";

export const LINEAR_HDR_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> settings: vec4u;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dimensions = textureDimensions(source);
  let output_size = max(settings.xy, vec2u(1u));
  let uv = position.xy / vec2f(output_size);
  let coordinate = min(vec2i(uv * vec2f(dimensions)), vec2i(dimensions) - vec2i(1));
  return vec4f(textureLoad(source, coordinate, 0).rgb, 1.0);
}
`;

import { GBUFFER_ENCODE_WGSL } from "./gbuffer_encode.js";

export const RENDER_DEBUG_VIEW_FORMAT = GPU_HDR_FORMAT;

/** Reads the effect's real products. One diagnostic triangle; no production work. */
export function xeGtaoIntermediateDebugWgsl(
  mode: "raw" | "edges" | "normal" | "depth",
  mip = 0,
  directional = true
): string {
  const decode =
    mode === "normal"
      ? `let bits = textureLoad(source, at, 0).z;
  let normal = normalize(vec3f(f32(bits & 2047u) / 2047.0,
    f32((bits >> 11u) & 2047u) / 2047.0,
    f32((bits >> 22u) & 1023u) / 1023.0) * 2.0 - 1.0);
  return vec4f(normal * 0.5 + 0.5, 1.0);`
      : mode === "edges"
        ? `let bits = textureLoad(source, at, 0).w & 255u;
  let edges = vec4f(f32((bits >> 6u) & 3u), f32((bits >> 4u) & 3u),
    f32((bits >> 2u) & 3u), f32(bits & 3u)) / 3.0;
  return vec4f(edges.xyz * 0.75 + vec3f(edges.w * 0.25), 1.0);`
        : mode === "depth"
          ? `let z = textureLoad(source, at, ${mip}).x;
  return vec4f(vec3f(z / (1.0 + z)), 1.0);`
          : `return vec4f(vec3f(${directional ? "xe_decode_directional(textureLoad(source, at, 0).x).w" : "textureLoad(source, at, 0).x"}), 1.0);`;
  return /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${XE_GTAO_DIRECTIONAL_WGSL}
@group(0) @binding(0) var source: texture_2d<${mode === "normal" || mode === "edges" || (mode === "raw" && directional) ? "u32" : "f32"}>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> settings: vec4u;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let size = textureDimensions(depth);
  let uv = position.xy / vec2f(max(settings.xy, vec2u(1u)));
  let screen_at = vec2i(min(vec2u(uv * vec2f(size)), size - vec2u(1u)));
  if (textureLoad(depth, screen_at, 0) <= 0.0) {
    return vec4f(0.15, 0.15, 0.15, 1.0);
  }
  // Real source mip extent is floor-halved, not the padded scratch extent.
  let logical_size = ${mode === "depth" ? `max(vec2u(1u), size / ${1 << mip}u)` : "textureDimensions(source)"};
  let at = vec2i(min(vec2u(uv * vec2f(logical_size)), logical_size - vec2u(1u)));
  ${decode}
}
`;
}

/** Reads the visibility channel of the final directional product, with no lighting, exposure or material AO. */
export function ambientOcclusionDebugWgsl(active: boolean, directional = true): string {
  return /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${active ? `@group(0) @binding(0) var visibility: texture_2d<${directional ? "u32" : "f32"}>;` : ""}
@group(0) @binding(${active ? 1 : 0}) var depth: texture_depth_2d;
@group(0) @binding(${active ? 2 : 1}) var<uniform> settings: vec4u;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let size = textureDimensions(depth);
  let coordinate = vec2i(min(
    vec2u(position.xy) * size / max(settings.xy, vec2u(1u)), size - vec2u(1u)));
  var value = 1.0;
  ${
    active
      ? `if (textureLoad(depth, coordinate, 0) > 0.0) {
    value = ${directional ? "f32(textureLoad(visibility, coordinate, 0).r >> 24u) / 255.0" : "textureLoad(visibility, coordinate, 0).r"};
  }`
      : ""
  }
  return vec4f(vec3f(value), 1.0);
}
`;
}

const DEBUG_VIEW_SETTINGS_WGSL = /* wgsl */ `
struct DebugViewSettings {
  output_size: vec2u,
  contract: vec2u,
};
`;

const DEBUG_HASH_WGSL = /* wgsl */ `
fn avalanche_hash(value_in: u32) -> u32 {
  var value = value_in;
  value ^= value >> 16u;
  value *= 0x7feb352du;
  value ^= value >> 15u;
  value *= 0x846ca68bu;
  value ^= value >> 16u;
  return value;
}
`;

const DEBUG_VIEW_COORDINATE_WGSL = /* wgsl */ `
fn source_coordinate(position: vec2f, source_size: vec2u) -> vec2i {
  let output_size = max(settings.output_size, vec2u(1u));
  let output_coordinate = vec2u(position);
  let source_coordinate_value = min(
    output_coordinate * source_size / output_size,
    source_size - vec2u(1u)
  );
  return vec2i(source_coordinate_value);
}
`;

export const VISIBILITY_KEY_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}

${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var mesh_ids: texture_2d<u32>;
@group(0) @binding(1) var triangle_ids: texture_2d<u32>;
@group(0) @binding(2) var<uniform> settings: DebugViewSettings;

${DEBUG_VIEW_COORDINATE_WGSL}

${DEBUG_HASH_WGSL}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(mesh_ids));
  let mesh_id = textureLoad(mesh_ids, coordinate, 0).r;
  if (mesh_id == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let triangle_id = textureLoad(triangle_ids, coordinate, 0).r;
  let hash = avalanche_hash(mesh_id ^ avalanche_hash(triangle_id + 0x9e3779b9u));
  let color = vec3f(
    f32(hash & 255u),
    f32((hash >> 8u) & 255u),
    f32((hash >> 16u) & 255u)
  ) / 255.0;
  return vec4f(0.15 + color * 0.65, 1.0);
}
`;

/** Fullscreen read-only VisibilityKey/MeshletWork view; no atomics or extra GPU capability. */
export const MESHLET_ID_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEBUG_VIEW_SETTINGS_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${GPU_MESHLET_RASTER_WORK_WGSL}
${DEBUG_VIEW_COORDINATE_WGSL}
${DEBUG_HASH_WGSL}

@group(0) @binding(0) var visibility_keys: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(2) var<uniform> settings: DebugViewSettings;

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(visibility_keys));
  let key = textureLoad(visibility_keys, coordinate, 0).r;
  if !eengine_visibility_key_is_valid(key) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let decoded = eengine_visibility_key_decode(key);
  let slot = decoded.meshlet_work_slot;
  if meshlet_work.header.generation == 0u ||
    slot >= min(meshlet_work.header.written_count, meshlet_work.header.capacity) ||
    slot >= arrayLength(&meshlet_work.elements) {
    return vec4f(1.0, 0.0, 1.0, 1.0);
  }
  let work = meshlet_work.elements[slot];
  if (work.packed_profile_lod >> 24u) != EENGINE_VISIBILITY_KEY_PARTITION {
    return vec4f(1.0, 0.0, 1.0, 1.0);
  }
  let hash = avalanche_hash(work.meshlet_slot ^ avalanche_hash(work.geometry_slot + 0x9e3779b9u));
  let hue = f32(hash & 65535u) / 65535.0;
  let saturation = 0.72 + 0.23 * f32((hash >> 16u) & 255u) / 255.0;
  let value = 0.55 + 0.27 * f32((hash >> 24u) & 255u) / 255.0;
  let phase = fract(hue + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0));
  let rgb = clamp(abs(phase * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
  return vec4f(value * mix(vec3f(1.0), rgb, saturation), 1.0);
}
`;

const SURFACE_DEBUG_COMMON_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEBUG_VIEW_SETTINGS_WGSL}
${DEBUG_VIEW_COORDINATE_WGSL}
${GPU_SHADING_SURFACE_LITE_WGSL}
${GPU_COMPUTE_MATERIAL_ABI_WGSL}
`;

export const SURFACE_COLOR_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var surface_metadata: texture_2d<u32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let metadata = textureLoad(surface_metadata, coordinate, 0).r;
  if (settings.contract.x == 1u && metadata == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (settings.contract.x == 0u && !eengine_surface_has_flag(metadata, EENGINE_SURFACE_FLAG_VALID)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  return vec4f(textureLoad(source, coordinate, 0).rgb, 1.0);
}
`;

export const SURFACE_NORMAL_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
${GBUFFER_ENCODE_WGSL}
@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var surface_metadata: texture_2d<u32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let metadata = textureLoad(surface_metadata, coordinate, 0).r;
  if (settings.contract.x == 1u && metadata == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (settings.contract.x == 0u && !eengine_surface_has_flag(metadata, EENGINE_SURFACE_FLAG_VALID)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let encoded = textureLoad(source, coordinate, 0).xy;
  let normal = decode_g_buffer_normal(encoded);
  return vec4f(normal * 0.5 + 0.5, 1.0);
}
`;

export const SURFACE_PBR_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
struct SurfaceDebugMode { value: vec4u, }
@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var surface_metadata: texture_2d<u32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@group(0) @binding(4) var<uniform> mode: SurfaceDebugMode;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let metadata = textureLoad(surface_metadata, coordinate, 0).r;
  if (settings.contract.x == 1u && metadata == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (settings.contract.x == 0u && !eengine_surface_has_flag(metadata, EENGINE_SURFACE_FLAG_VALID)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let pbr = textureLoad(source, coordinate, 0);
  let value = select(
    eengine_surface_lite_metallic(pbr),
    eengine_surface_lite_roughness(pbr),
    mode.value.x == 1u
  );
  return vec4f(vec3f(value), 1.0);
}
`;

export const SURFACE_AO_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var surface_metadata: texture_2d<u32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let metadata = textureLoad(surface_metadata, coordinate, 0).r;
  if (settings.contract.x == 1u && metadata == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (settings.contract.x == 0u && !eengine_surface_has_flag(metadata, EENGINE_SURFACE_FLAG_VALID)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  return vec4f(vec3f(textureLoad(source, coordinate, 0).a), 1.0);
}
`;

export const SURFACE_EMISSIVE_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
${GBUFFER_ENCODE_WGSL}
@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var surface_metadata: texture_2d<u32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let metadata = textureLoad(surface_metadata, coordinate, 0).r;
  if (settings.contract.x == 1u && metadata == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if (settings.contract.x == 0u && !eengine_surface_has_flag(metadata, EENGINE_SURFACE_FLAG_VALID)) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  return vec4f(rgbe9995_decode(textureLoad(source, coordinate, 0).g), 1.0);
}
`;

export const SURFACE_FLAGS_DEBUG_WGSL = /* wgsl */ `
${SURFACE_DEBUG_COMMON_WGSL}
struct SurfaceDebugMode { value: vec4u, }
@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var surface_depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> settings: DebugViewSettings;
@group(0) @binding(3) var<uniform> mode: SurfaceDebugMode;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(source));
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let packed = textureLoad(source, coordinate, 0).r;
  if (settings.contract.x == 1u && packed == ${VIS_MESH_CLEAR_SENTINEL}u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let flags = select(eengine_surface_flags(packed), 0u, settings.contract.x == 1u);
  if (settings.contract.x == 0u && (flags & EENGINE_SURFACE_FLAG_VALID) == 0u) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if mode.value.x == 1u {
    return select(vec4f(1.0, 0.1, 0.05, 1.0), vec4f(0.1, 1.0, 0.2, 1.0), settings.contract.x == 0u && (flags & EENGINE_SURFACE_FLAG_MOTION_VALID) != 0u);
  }
  return select(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(1.0, 0.1, 0.05, 1.0), settings.contract.x == 0u && (flags & EENGINE_SURFACE_FLAG_REACTIVE) != 0u);
}
`;

export const PACKED_VISIBILITY_DEBUG_RESOLVE_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}

${GPU_VISIBILITY_KEY_WGSL}
${GPU_MESHLET_RASTER_WORK_WGSL}
${GPU_SHADING_MATERIAL_WGSL}
${GPU_VISIBILITY_DEBUG_STATUS_WGSL}

struct R4DebugResolveSettings {
  output_size: vec2u,
  meshlet_record_count: u32,
  instance_record_count: u32,
  geometry_record_count: u32,
  material_capacity: u32,
  debug_mode: u32,
  _pad1: u32,
}

@group(0) @binding(0) var visibility_keys: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> debug_meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(2) var<storage, read> debug_materials: array<EEngineShadingMaterialRecord>;
@group(0) @binding(3) var<uniform> settings: R4DebugResolveSettings;

${DEBUG_VIEW_COORDINATE_WGSL}
${DEBUG_HASH_WGSL}

fn debug_failure_color(status: u32) -> vec3f {
  if status == EENGINE_VIS_DEBUG_EMPTY {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.Empty.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_INVALID_KEY {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.InvalidKey.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_RASTER_WORK_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.MeshletWorkOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_MESHLET_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.MeshletOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_TRIANGLE_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.TriangleOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_INSTANCE_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.InstanceOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_GEOMETRY_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.GeometryOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_MATERIAL_OOB {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.MaterialOutOfRange.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_MATERIAL_INVALID {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.MaterialRecordInvalid.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_INACTIVE_INSTANCE {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.InactiveInstance.join(", ")});
  }
  if status == EENGINE_VIS_DEBUG_IDENTITY_MISMATCH {
    return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.IdentityMismatch.join(", ")});
  }
  return vec3f(${GPU_VISIBILITY_DEBUG_COLORS.BlendMaterial.join(", ")});
}

fn fail(status: u32) -> vec4f {
  return vec4f(debug_failure_color(status), 1.0);
}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(visibility_keys));
  let key = textureLoad(visibility_keys, coordinate, 0).r;
  if eengine_visibility_key_is_empty(key) {
    return fail(EENGINE_VIS_DEBUG_EMPTY);
  }
  if !eengine_visibility_key_is_valid(key) {
    return fail(EENGINE_VIS_DEBUG_INVALID_KEY);
  }

  let decoded = eengine_visibility_key_decode(key);
  let meshlet_work_slot = decoded.meshlet_work_slot;
  if debug_meshlet_work.header.generation == 0u ||
    meshlet_work_slot >= min(debug_meshlet_work.header.written_count,
      debug_meshlet_work.header.capacity) ||
    meshlet_work_slot >= arrayLength(&debug_meshlet_work.elements) {
    return fail(EENGINE_VIS_DEBUG_RASTER_WORK_OOB);
  }
  let work = debug_meshlet_work.elements[meshlet_work_slot];
  if (work.packed_profile_lod >> 24u) != EENGINE_VISIBILITY_KEY_PARTITION {
    return fail(EENGINE_VIS_DEBUG_INVALID_KEY);
  }
  // Product MeshletWork stores a group/local slot, not an index into the
  // legacy meshlet-record buffer. The VisibilityKey already contains the
  // visible local primitive; keep this diagnostic in the producer's domain.
  var identity_hash = avalanche_hash(
    meshlet_work_slot ^
    avalanche_hash(work.instance_slot + 0x9e3779b9u) ^
    avalanche_hash(work.geometry_slot + work.meshlet_slot * 0x85ebca6bu) ^
    avalanche_hash(decoded.local_primitive + 0xc2b2ae35u)
  );
  if settings.debug_mode == 1u {
    if work.material_slot_or_range >= min(
      settings.material_capacity,
      arrayLength(&debug_materials)
    ) {
      return fail(EENGINE_VIS_DEBUG_MATERIAL_OOB);
    }
    let material = debug_materials[work.material_slot_or_range].payload;
    if (material.flags & EENGINE_MATERIAL_VISIBILITY_VALID) == 0u {
      return fail(EENGINE_VIS_DEBUG_MATERIAL_INVALID);
    }
    if material.alpha_mode == EENGINE_MATERIAL_ALPHA_BLEND {
      return fail(EENGINE_VIS_DEBUG_BLEND_MATERIAL);
    }
    identity_hash = avalanche_hash(work.material_slot_or_range);
  }
  var color = 0.15 + vec3f(
    f32(identity_hash & 255u),
    f32((identity_hash >> 8u) & 255u),
    f32((identity_hash >> 16u) & 255u)
  ) / 255.0 * 0.65;
  return vec4f(color, 1.0);
}
`;

export const DEPTH_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}

${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var reverse_z_depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> settings: DebugViewSettings;

${DEBUG_VIEW_COORDINATE_WGSL}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(reverse_z_depth));
  let depth = textureLoad(reverse_z_depth, coordinate, 0);
  let enhanced = select(0.0, pow(clamp(depth, 0.0, 1.0), 0.25), depth > 0.0);
  return vec4f(vec3f(enhanced), 1.0);
}
`;

export const VELOCITY_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}

const PI: f32 = 3.141592653589793;

${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var temporal_mask: texture_2d<f32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;

${DEBUG_VIEW_COORDINATE_WGSL}

fn hue_to_rgb(hue: f32) -> vec3f {
  let phase = fract(hue + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0));
  return clamp(abs(phase * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dimensions = textureDimensions(source);
  let coordinate = source_coordinate(position.xy, dimensions);
  if textureLoad(surface_depth, coordinate, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if textureLoad(temporal_mask, coordinate, 0).g < 0.5 {
    return vec4f(1.0, 0.1, 0.05, 1.0);
  }
  // Production Native Seed is already current-minus-previous UV.
  let velocity = textureLoad(source, coordinate, 0).rg;
  let magnitude = clamp(length(velocity) * 100.0, 0.0, 1.0);
  let hue = (atan2(velocity.y, velocity.x) + PI) / (2.0 * PI);
  let direction_color = hue_to_rgb(hue);
  let background = vec3f(0.08);
  return vec4f(mix(background, direction_color, magnitude), 1.0);
}
`;

export const NATIVE_TEMPORAL_MASK_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEBUG_VIEW_SETTINGS_WGSL}
${DEBUG_VIEW_COORDINATE_WGSL}
struct NativeTemporalDebugMode {
  value: vec4u,
};
@group(0) @binding(0) var temporal_mask: texture_2d<f32>;
@group(0) @binding(1) var surface_depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> settings: DebugViewSettings;
@group(0) @binding(3) var<uniform> mode: NativeTemporalDebugMode;
@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = source_coordinate(position.xy, textureDimensions(temporal_mask));
  if textureLoad(surface_depth, pixel, 0) <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let facts = textureLoad(temporal_mask, pixel, 0);
  if mode.value.x == 1u {
    return vec4f(1.0 - facts.g, facts.g * (1.0 - facts.b), facts.b, 1.0);
  }
  return vec4f(vec3f(facts.r), 1.0);
}
`;
