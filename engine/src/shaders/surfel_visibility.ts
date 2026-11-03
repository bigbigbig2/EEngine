import { surfaceGeometryCompletionWgsl } from "./surface_geometry_completion.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "./native_resolved_position.js";

/** Geometry-only Visibility consumer. No Appearance evaluator, albedo/normal
 * texture materialization, source pixel provenance or previous-field lookup. */
export function surfelVisibilityWgsl(product: boolean): string {
  const needs = (1 << 5) | (1 << 7);
  return /* wgsl */ `
struct SurfelVisibilityFrame {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
  camera_position_exposure: vec4f,
  view_matrix: mat4x4f,
  inverse_view_projection: mat4x4f,
  previous_grid_origin: vec4f,
  previous_parity: u32,
  parity: u32,
  frame: u32,
  instance_count: u32,
}
@group(0) @binding(0) var<uniform> settings: SurfelVisibilityFrame;
@group(0) @binding(1) var<storage, read> meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<storage, read> vertex_payload: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> visibility_identity: array<u32>;
${
  product
    ? `@group(0) @binding(7) var<storage, read> product_heap: array<u32>;
@group(0) @binding(8) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(9) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(10) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(11) var<storage, read> product_bank_3: array<u32>;`
    : ""
}
const geometry_needs: u32 = ${needs}u;
${surfaceGeometryCompletionWgsl(product, false, false, false, false, needs)}
${PRIMARY_SURFACE_POSITION_WGSL}
struct SurfelReceiver {
  position: vec3f,
  normal: vec3f,
  view_depth: f32,
  instance_slot: u32,
  valid: bool,
} fn surfel_receiver(pixel: vec2u) -> SurfelReceiver {
  var receiver: SurfelReceiver;
  if (any(pixel >= settings.dimensions.xy)) {
    return receiver;
  }
  let key = textureLoad(visibility, vec2i(pixel), 0).x;
  let decoded =
      eengine_visibility_key_resolve(key, meshlet_work.header.generation, meshlet_work.header.written_count);
  if (decoded.valid == 0u || meshlet_work.header.generation != settings.dimensions.w ||
      decoded.meshlet_work_slot >= min(meshlet_work.header.capacity, arrayLength(&meshlet_work.elements))) {
    return receiver;
  }
  let work = meshlet_work.elements[decoded.meshlet_work_slot];
  if (work.instance_slot >= arrayLength(&frame_instances)) {
    return receiver;
  }
  let instance = frame_instances[work.instance_slot];
  if (instance.generation != settings.dimensions.w || !eengine_instance_active(instance.source) ||
      work.geometry_slot != instance.source.geometry_record_index ||
      work.material_slot_or_range != instance.source.material_handle) {
    return receiver;
  }
  let completed = geometry_complete_resolved(decoded, work, instance);
  let interpolation =
      winner_interpolate(completed.coefficients, vec2f(pixel) + 0.5, vec2f(settings.dimensions.xy));
  if ((interpolation.flags & WINNER_VALUE_VALID) == 0u) {
    return receiver;
  }
  let position = primary_surface_position(
      completed.world_plane, settings.inverse_view_projection, pixel, settings.dimensions.xy,
      completed.position.p0, completed.position.p1, completed.position.p2, completed.coefficients);
  let weighted = completed.normal.p0.xyz * interpolation.weights.x +
                 completed.normal.p1.xyz * interpolation.weights.y +
                 completed.normal.p2.xyz * interpolation.weights.z;
  var normal = completed.world_plane.xyz;
  if (dot(weighted, weighted) > 1e-20) {
    normal = normalize(weighted);
  }
  if ((instance.source.flags & 16u) != 0u &&
      dot(normal, settings.camera_position_exposure.xyz - position) < 0.0) {
    normal = -normal;
  }
  if (!winner_finite3(position) || !winner_finite3(normal)) {
    return receiver;
  }
  receiver.position = position;
  receiver.normal = normal;
  receiver.view_depth = -(settings.view_matrix * vec4f(position, 1.0)).z;
  receiver.instance_slot = work.instance_slot;
  receiver.valid = true;
  return receiver;
}
`;
}
