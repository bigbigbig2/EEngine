import { NATIVE_SURFACE_DEBUG_MODE as DEBUG_MODE, NATIVE_SURFACE_DEBUG_SIGNAL as DEBUG_SIGNAL, isNativeSurfaceRgbDebugMode } from "../debug/NativeSurfaceDebug.js";
/**
 * 统一 Render Debug View 的 authored WGSL。
 *
 * 三个 shader 都只在 debug view 启用时执行一个全屏三角形。输入只读，
 * 输出为 rgba16float；输出尺寸可与内部渲染尺寸不同，坐标按整数比例映射。
 */

import { NATIVE_RASTER_DIRECTORY_WGSL } from "../gpu/GpuNativeMaterialPublication.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { GPU_SHADING_SURFACE_LITE_WGSL } from "../gpu/GpuComputeMaterialAbi.js";
import { GPU_HDR_FORMAT } from "../gpu/GpuHdrAbi.js";
import { GPU_COMPUTE_MATERIAL_ABI_WGSL } from "../gpu/GpuComputeMaterialAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { VIS_MESH_CLEAR_SENTINEL } from "../render/VisibilityBufferContract.js";
import {
  NATIVE_TEMPORAL_GROUND_COVER_SENTINEL,
  NATIVE_TEMPORAL_IMPOSTOR_SENTINEL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  NATIVE_TEMPORAL_SKY_SENTINEL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../gpu/FinalPixelAbi.js";
import { FULLSCREEN_PASS_VERTEX_WGSL } from "./fullscreen_triangle.js";
import { DEFERRED_CODEC_WGSL } from "./deferred_surface_read.js";
import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "./transport/hdda_sparse_geometry.js";
import { TRANSPORT_PACKING_WGSL, worldProbeFieldBindingsWgsl } from "./transport/world_probe_field.js";

export function nativeSurfaceDebugWgsl(mode: number): string {
  return /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> settings: vec4u;
fn mip_color(level: f32) -> vec3f {
  return clamp(abs(fract(vec3f(0.0, 0.666667, 0.333333) + clamp(level, 0.0, 16.0) / 24.0) * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
}
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let extent = textureDimensions(source);
  let pixel = min(vec2u(position.xy) * extent / max(settings.xy, vec2u(1u)), extent - vec2u(1u));
  if textureLoad(depth, vec2i(pixel), 0) <= 0.0 { return vec4f(0.0); }
  let sample = textureLoad(source, vec2i(pixel), 0);
  ${isNativeSurfaceRgbDebugMode(mode) ? "return vec4f(sample.rgb, 1.0);" : `
  if sample.a < ${DEBUG_SIGNAL.bias - 0.5} { return vec4f(vec3f(0.08), ${mode === DEBUG_MODE.fallbackOverlay || mode === DEBUG_MODE.pageOverlay ? "0.0" : "1.0"}); }
  let edge = sample.a >= ${DEBUG_SIGNAL.border}.0;
  let value = sample.a - select(0.0, ${DEBUG_SIGNAL.border}.0, edge) - ${DEBUG_SIGNAL.bias}.0;
  if value >= ${DEBUG_SIGNAL.invalid - 1}.0 { return vec4f(1.0, 0.0, 1.0, 1.0); }
  ${mode === DEBUG_MODE.wantedMip || mode === DEBUG_MODE.actualMip ? "return vec4f(select(mip_color(value), vec3f(1.0), edge), 1.0);" : mode === DEBUG_MODE.pages ? "return vec4f(select(vec3f(0.08, 0.18, 0.24), vec3f(0.8, 1.0, 1.0), edge), 1.0);" : mode === DEBUG_MODE.pageOverlay ? "return vec4f(vec3f(1.0), select(0.0, 0.85, edge));" : `
  let color = select(select(vec3f(0.1, 0.75, 0.35), vec3f(1.0, 0.75, 0.0), value > 0.0), vec3f(1.0, 0.12, 0.05), value > 1.0);
  return vec4f(select(color, vec3f(1.0), edge), ${mode === DEBUG_MODE.fallbackOverlay ? "select(select(0.0, 0.6, value > 0.0), 0.85, edge)" : "1.0"});`}
  `}
}
`;
}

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
    let vis_size = textureDimensions(visibility);
    let vis_coord = vec2i(min(
      vec2u(position.xy) * vis_size / max(settings.xy, vec2u(1u)), vis_size - vec2u(1u)));
    value = ${directional ? "f32(textureLoad(visibility, vis_coord, 0).r >> 24u) / 255.0" : "textureLoad(visibility, vis_coord, 0).r"};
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

/** Descriptor identity survives packet scratch reuse. */
export const MESHLET_ID_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEBUG_VIEW_SETTINGS_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${RESIDENT_CLUSTER_WGSL}
${DEBUG_VIEW_COORDINATE_WGSL}
${DEBUG_HASH_WGSL}
@group(0) @binding(0) var visibility_keys: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> descriptors: array<u32>;
@group(0) @binding(2) var<uniform> settings: DebugViewSettings;
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(visibility_keys));
  let decoded = eengine_visibility_key_decode(textureLoad(visibility_keys, coordinate, 0).xy);
  if decoded.empty != 0u { return vec4f(0.0, 0.0, 0.0, 1.0); }
  if decoded.valid == 0u || decoded.descriptor_slot >= descriptors[0] { return vec4f(1.0, 0.0, 1.0, 1.0); }
  let c_meta = cold_cluster_meta_read(&descriptors, decoded.descriptor_slot);
  let hash = avalanche_hash(c_meta.cluster_id ^ avalanche_hash(cold_cluster_product(c_meta) + 0x9e3779b9u));
  return vec4f(0.15 + vec3f(f32(hash & 255u), f32((hash >> 8u) & 255u), f32((hash >> 16u) & 255u)) / 255.0 * 0.65, 1.0);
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
${RESIDENT_CLUSTER_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
struct R5DebugSettings {
  output_size: vec2u, meshlet_record_count: u32, instance_record_count: u32,
  geometry_record_count: u32, material_capacity: u32, debug_mode: u32, instance_generation: u32,
}
@group(0) @binding(0) var visibility_keys: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> descriptors: array<u32>;
@group(0) @binding(2) var<storage, read> materials: array<NativeRasterDirectoryEntry>;
@group(0) @binding(3) var<uniform> settings: R5DebugSettings;
@group(0) @binding(4) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var<storage, read> frame: ViewClusterQueueRead;
${DEBUG_VIEW_COORDINATE_WGSL}
${DEBUG_HASH_WGSL}
@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let coordinate = source_coordinate(position.xy, textureDimensions(visibility_keys));
  let key = textureLoad(visibility_keys, coordinate, 0).xy;
  let decoded = eengine_visibility_key_decode(key);
  if decoded.empty != 0u { return vec4f(0.0, 0.0, 0.0, 1.0); }
  if decoded.valid == 0u || decoded.descriptor_slot >= descriptors[0] ||
      decoded.instance_slot >= arrayLength(&instances) || frame.control.status != 0u ||
      frame.control.generation == 0u ||
      instances[decoded.instance_slot].generation != select(frame.control.generation, settings.instance_generation, settings.instance_generation != 0u) {
    return vec4f(1.0, 0.0, 1.0, 1.0);
  }
  let raster = hot_raster_cluster_read(&descriptors, decoded.descriptor_slot);
  if decoded.local_primitive >= hot_raster_triangle_count(raster) { return vec4f(0.5, 1.0, 0.0, 1.0); }
  let c_meta = cold_cluster_meta_read(&descriptors, decoded.descriptor_slot);
  let material = hot_instance_material(instances[decoded.instance_slot]);
  var hash = avalanche_hash(key.x ^ avalanche_hash(cold_cluster_product(c_meta)) ^ avalanche_hash(c_meta.cluster_id) ^ avalanche_hash(decoded.local_primitive));
  if settings.debug_mode == 1u {
    if material >= min(settings.material_capacity, arrayLength(&materials)) { return vec4f(0.5, 0.0, 1.0, 1.0); }
    if (materials[material].valid & 1u) == 0u { return vec4f(1.0); }
    hash = avalanche_hash(material);
  }
  return vec4f(0.15 + vec3f(f32(hash & 255u), f32((hash >> 8u) & 255u), f32((hash >> 16u) & 255u)) / 255.0 * 0.65, 1.0);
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
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

const PI: f32 = 3.141592653589793;

${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var temporal_mask: texture_2d<f32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@group(0) @binding(4) var surface_identity: texture_2d<u32>;
@group(0) @binding(5) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(6) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(7) var<storage, read> source_instances: array<EEngineInstanceRecord>;
${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "source",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

${DEBUG_VIEW_COORDINATE_WGSL}

fn hue_to_rgb(hue: f32) -> vec3f {
  let phase = fract(hue + vec3f(0.0, 2.0 / 3.0, 1.0 / 3.0));
  return clamp(abs(phase * 6.0 - 3.0) - 1.0, vec3f(0.0), vec3f(1.0));
}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dimensions = textureDimensions(surface_depth);
  let coordinate = source_coordinate(position.xy, dimensions);
  let depth_z = textureLoad(surface_depth, coordinate, 0);
  if depth_z <= 0.0 {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  if textureLoad(temporal_mask, coordinate, 0).g < 0.5 {
    return vec4f(1.0, 0.1, 0.05, 1.0);
  }
  var velocity = vec2f(0.0);
  if seed_view.control.x != 0u {
    let id = textureLoad(surface_identity, coordinate, 0).x;
    velocity = temporal_reproject_pixel(vec2u(coordinate), depth_z, id).motion;
  } else {
    let src_coord = min(coordinate, vec2i(textureDimensions(source)) - vec2i(1));
    velocity = unpack_temporal_seed(textureLoad(source, src_coord, 0).xy).motion;
  }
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

export const HZB_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var hzb_tex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> settings: DebugViewSettings;

${DEBUG_VIEW_COORDINATE_WGSL}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = textureDimensions(hzb_tex, 0);
  let coord = source_coordinate(position.xy, dims);
  let d = textureLoad(hzb_tex, coord, 0).r;
  let enhanced = select(0.0, pow(clamp(d, 0.0, 1.0), 0.25), d > 0.0);
  return vec4f(vec3f(enhanced * 0.85, enhanced, enhanced * 1.05), 1.0);
}
`;

export const TEMPORAL_DISOCCLUSION_DEBUG_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

${DEBUG_VIEW_SETTINGS_WGSL}

@group(0) @binding(0) var source: texture_2d<u32>;
@group(0) @binding(1) var temporal_mask: texture_2d<f32>;
@group(0) @binding(2) var surface_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> settings: DebugViewSettings;
@group(0) @binding(4) var surface_identity: texture_2d<u32>;
@group(0) @binding(5) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(6) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(7) var<storage, read> source_instances: array<EEngineInstanceRecord>;

${DEBUG_VIEW_COORDINATE_WGSL}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = textureDimensions(surface_depth);
  let coord = source_coordinate(position.xy, dims);
  let depth_z = textureLoad(surface_depth, coord, 0);
  let id = textureLoad(surface_identity, coord, 0).r;
  let mask = textureLoad(temporal_mask, coord, 0);
  if (depth_z <= 0.0 || id == ${NATIVE_TEMPORAL_SKY_SENTINEL}u) {
    return vec4f(0.10, 0.14, 0.22, 1.0);
  }
  if (seed_view.control.z == 0u || id == 0u) {
    return vec4f(0.96, 0.12, 0.12, 1.0);
  }
  if (mask.g < 0.5) {
    return vec4f(1.0, 0.35, 0.05, 1.0);
  }
  if (id == ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u || id == ${NATIVE_TEMPORAL_IMPOSTOR_SENTINEL}u) {
    return vec4f(0.92, 0.72, 0.10, 1.0);
  }
  let slot = id - 1u;
  var rev_flags = 1u;
  if (slot < seed_view.rev_control.z && seed_view.rev_control.x + slot < arrayLength(&instance_revs)) {
    rev_flags = instance_revs[seed_view.rev_control.x + slot].w;
  }
  if ((rev_flags & 1u) == 0u) {
    return vec4f(0.96, 0.12, 0.12, 1.0);
  }
  if ((rev_flags & 4u) != 0u && seed_view.control.w != 0u && textureLoad(source, coord, 0).y != 0u) {
    return vec4f(0.18, 0.48, 0.98, 1.0);
  }
  if ((rev_flags & 2u) != 0u) {
    return vec4f(0.10, 0.85, 0.92, 1.0);
  }
  return vec4f(0.12, 0.58, 0.28, 1.0);
}
`;

const WORLD_DEBUG_SHARED_WGSL = /* wgsl */ `
${FULLSCREEN_PASS_VERTEX_WGSL}
${DEFERRED_CODEC_WGSL}

struct WorldDebugParams {
  invViewProj: mat4x4f,
  dimsMode: vec4u,   // x=outW, y=outH, z=mode(0=worldGeo,1=surfAlbedo,2=surfRad,3=worldProbes), w=active
  exposurePad: vec4f, // x=exposure
}

fn wdbg_tonemap(rad: vec3f, exp: f32) -> vec3f {
  let x = max(rad * exp, vec3f(0.0));
  let y = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  let lo = y * 12.92;
  let hi = 1.055 * pow(max(y, vec3f(1.0e-5)), vec3f(1.0 / 2.4)) - vec3f(0.055);
  return select(lo, hi, y > vec3f(0.0031308));
}
`;

// 7 read-only storage buffers (<= WebGPU default 8 per fragment stage): HDDA sparse geometry + Surface Cache.
export const WORLD_SURFACE_DEBUG_WGSL = /* wgsl */ `
${WORLD_DEBUG_SHARED_WGSL}
${TRANSPORT_PACKING_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0, 4, 7)}

@group(0) @binding(0) var surface_depth: texture_depth_2d;
@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(2) var<uniform> params: WorldDebugParams;
@group(0) @binding(3) var<uniform> domain: HddaDomain;
@group(0) @binding(8) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(9) var<storage, read> surfaceMaterials: array<vec4u>;
@group(0) @binding(10) var<storage, read> surfaceRadiance: array<u32>;

fn wdbg_pick_face(slot: u32, ng: vec3f) -> u32 {
  if (slot >= arrayLength(&coarseFaces)) {
    return 6u;
  }
  let mask = coarseFaces[slot];
  if (mask == 0u) {
    return 6u;
  }
  var best = 6u;
  var bestScore = -2.0;
  for (var f = 0u; f < 6u; f++) {
    if ((mask & (1u << f)) == 0u) {
      continue;
    }
    let s = dot(hdda_face_normal(f), ng);
    if (s > bestScore) {
      bestScore = s;
      best = f;
    }
  }
  return best;
}

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = textureDimensions(surface_depth);
  let outSize = max(params.dimsMode.xy, vec2u(1u));
  let coord = min(vec2u(position.xy) * dims / outSize, dims - vec2u(1u));
  let depth = textureLoad(surface_depth, vec2i(coord), 0);
  if (!(depth > 0.0 && depth <= 1.0)) {
    return vec4f(0.03, 0.04, 0.06, 1.0);
  }
  if (params.dimsMode.w == 0u) {
    return vec4f(0.10, 0.06, 0.22, 1.0);
  }
  let uv = (vec2f(coord) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let wp4 = params.invViewProj * ndc;
  if (abs(wp4.w) <= 1.0e-12) {
    return vec4f(1.0, 0.0, 1.0, 1.0);
  }
  let worldPos = wp4.xyz / wp4.w;
  let rt2 = textureLoad(deferred_rt2, vec2i(coord), 0).xy;
  let ng = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let mode = params.dimsMode.z;
  let exp = max(params.exposurePad.x, 1.0e-5);

  let cellW = domain.originCell.w;
  let rDims = domain.regionDimensions.xyz;
  if (!(cellW > 0.0) || any(rDims == vec3u(0u))) {
    return vec4f(0.95, 0.05, 0.85, 1.0);
  }
  let rel = (worldPos - domain.originCell.xyz) / cellW;
  let q = vec3i(floor(rel));
  let cDims = vec3i(rDims * 8u);
  if (any(q < vec3i(0)) || any(q >= cDims)) {
    return vec4f(0.95, 0.05, 0.85, 1.0);
  }
  let coarse = vec3u(q);
  let found = hdda_find_region(domain, hdda_region_key(coarse >> vec3u(3u), rDims));
  var slot = HDDA_NONE;
  if (found.y == 0u && found.x != HDDA_NONE) {
    slot = hdda_coarse_slot(found.x, coarse & vec3u(7u));
  }
  if (slot == HDDA_NONE) {
    let q2 = vec3i(floor((worldPos + ng * (cellW * 0.25) - domain.originCell.xyz) / cellW));
    if (all(q2 >= vec3i(0)) && all(q2 < cDims)) {
      let c2 = vec3u(q2);
      let f2 = hdda_find_region(domain, hdda_region_key(c2 >> vec3u(3u), rDims));
      if (f2.y == 0u && f2.x != HDDA_NONE) {
        slot = hdda_coarse_slot(f2.x, c2 & vec3u(7u));
      }
    }
  }
  if (slot == HDDA_NONE) {
    return vec4f(0.95, 0.05, 0.85, 1.0);
  }
  let face = wdbg_pick_face(slot, ng);
  let addr = slot * 6u + face;
  let fFrac = fract(rel);
  let edgeDist = min(min(min(fFrac.x, 1.0 - fFrac.x), min(fFrac.y, 1.0 - fFrac.y)), min(fFrac.z, 1.0 - fFrac.z));
  let gridLine = select(1.0, 0.65, edgeDist < 0.06);

  if (mode == 0u) {
    let hasFace = face < 6u && addr < arrayLength(&surfaceMaterials);
    let captured = hasFace && ((surfaceMaterials[addr].z & 1u) != 0u);
    let baseC = select(select(vec3f(0.95, 0.20, 0.15), vec3f(0.95, 0.78, 0.12), hasFace), vec3f(0.14, 0.82, 0.36), captured);
    return vec4f(baseC * gridLine, 1.0);
  }
  if (face >= 6u || addr >= arrayLength(&surfaceMaterials) || addr >= arrayLength(&surfaceRadiance)) {
    return vec4f(0.55, 0.05, 0.10, 1.0);
  }
  let mat = surfaceMaterials[addr];
  if ((mat.z & 1u) == 0u) {
    return vec4f(0.55, 0.05, 0.10, 1.0);
  }
  if (mode == 1u) {
    let alb = transport_unpack_rgb9e5(mat.x);
    let em = transport_unpack_rgb9e5(mat.y);
    return vec4f(clamp(alb + wdbg_tonemap(em, exp), vec3f(0.0), vec3f(1.0)), 1.0);
  }
  let rawRad = surfaceRadiance[addr];
  if (rawRad == 0u) {
    return vec4f(0.45, 0.15, 0.05, 1.0);
  }
  return vec4f(wdbg_tonemap(transport_unpack_rgb9e5(rawRad), exp), 1.0);
}
`;

// 3 read-only storage buffers (<= WebGPU default 8 per fragment stage): World Probe Field SH irradiance.
export const WORLD_PROBE_DEBUG_WGSL = /* wgsl */ `
${WORLD_DEBUG_SHARED_WGSL}
${worldProbeFieldBindingsWgsl(0, 3)}

@group(0) @binding(0) var surface_depth: texture_depth_2d;
@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(2) var<uniform> params: WorldDebugParams;

@fragment
fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = textureDimensions(surface_depth);
  let outSize = max(params.dimsMode.xy, vec2u(1u));
  let coord = min(vec2u(position.xy) * dims / outSize, dims - vec2u(1u));
  let depth = textureLoad(surface_depth, vec2i(coord), 0);
  if (!(depth > 0.0 && depth <= 1.0)) {
    return vec4f(0.03, 0.04, 0.06, 1.0);
  }
  if (params.dimsMode.w == 0u) {
    return vec4f(0.10, 0.06, 0.22, 1.0);
  }
  let uv = (vec2f(coord) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let wp4 = params.invViewProj * ndc;
  if (abs(wp4.w) <= 1.0e-12) {
    return vec4f(1.0, 0.0, 1.0, 1.0);
  }
  let worldPos = wp4.xyz / wp4.w;
  let rt2 = textureLoad(deferred_rt2, vec2i(coord), 0).xy;
  let ng = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let exp = max(params.exposurePad.x, 1.0e-5);
  let wp = worldProbeSampleIrradiance(worldPos, ng);
  if (!(wp.w > 0.0)) {
    return vec4f(0.85, 0.05, 0.65, 1.0);
  }
  return vec4f(wdbg_tonemap(wp.rgb * TRANSPORT_INV_PI, exp), 1.0);
}
`;
