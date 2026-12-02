import { nativeSurfaceSetupWgsl } from "../native/native_surface_frontend.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "../native/native_resolved_position.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";

export const GI_VIEW_RECEIVER_BYTES = 48;
export const GI_VIEW_RECEIVER_WORKGROUP = 8;

export const GI_VIEW_RECEIVER_WGSL = /* wgsl */ `
struct GiViewReceiver {
  positionDepth: vec4f,
  normalPlane: vec4f,
  key: vec2u,
  pixel: vec2u,
}

fn gi_view_same_side(first: GiViewReceiver, second: GiViewReceiver) -> bool {
  if !(first.positionDepth.w > 0.0 && second.positionDepth.w > 0.0) || first.key.x != second.key.x {
    return false;
  }
  if all(first.key == second.key) {
    return true;
  }
  return all(first.normalPlane == second.normalPlane);
}

fn gi_view_representative(receivers: array<GiViewReceiver, 4>) -> GiViewReceiver {
  var chosen: GiViewReceiver;
  var best = 0u;
  for (var first = 0u; first < 4u; first++) {
    var support = 0u;
    for (var second = 0u; second < 4u; second++) {
      support += u32(gi_view_same_side(receivers[first], receivers[second]));
    }
    if support > best {
      best = support;
      chosen = receivers[first];
    }
  }
  return chosen;
}
`;

export const GI_VIEW_WINNER_READER_WGSL = /* wgsl */ `
${foliageWindConsumerWgsl(0, 10, 11, 12)}
${nativeSurfaceSetupWgsl({ wind: true, viewProjectionExpr: "gi_view_camera.view_projection_matrix" })}
${PRIMARY_SURFACE_POSITION_WGSL}
${GI_VIEW_RECEIVER_WGSL}

${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> gi_view_camera: CommandEncoder;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(4) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(5) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(6) var<storage, read> product_bank_3: array<u32>;
@group(0) @binding(7) var gi_view_keys: texture_2d<u32>;
@group(0) @binding(8) var gi_view_depth: texture_depth_2d;

fn gi_view_read_winner(pixel: vec2u) -> GiViewReceiver {
  var invalid: GiViewReceiver;
  let extent = textureDimensions(gi_view_keys);
  if any(pixel >= extent) {
    return invalid;
  }
  let key = textureLoad(gi_view_keys, vec2i(pixel), 0).xy;
  let decoded = eengine_visibility_key_decode(key);
  if !geometry_key_in_range(decoded) {
    return invalid;
  }
  let depth = textureLoad(gi_view_depth, vec2i(pixel), 0);
  if !(depth >= 0.0 && depth <= 1.0) {
    return invalid;
  }
  let instance = frame_instances[decoded.instance_slot];
  let work = geometry_resolve_work(decoded, instance);
  let setup = native_geometry_setup(decoded, work, instance);
  if dot(setup.world_plane.xyz, setup.world_plane.xyz) < 0.5 {
    return invalid;
  }
  let position = primary_surface_position(setup.world_plane, gi_view_camera.view_projection_matrix_inverse, pixel, extent,
    setup.position.p0, setup.position.p1, setup.position.p2, setup.coefficients);
  let clip = gi_view_camera.view_projection_matrix * vec4f(position, 1.0);
  let viewDepth = -(gi_view_camera.view_matrix * vec4f(position, 1.0)).z;
  if !winner_finite3(position) || !(clip.w > 0.0 && viewDepth > 0.0) || abs(clip.z / clip.w - depth) > 0.0001 {
    return invalid;
  }
  let plane = select(setup.world_plane, -setup.world_plane,
    dot(setup.world_plane.xyz, gi_view_camera.view_matrix_inverse[3].xyz - position) < 0.0);
  return GiViewReceiver(vec4f(position, viewDepth), plane, key, pixel);
}

fn gi_view_tile(tile: vec2u) -> GiViewReceiver {
  let base = tile * 2u;
  let extent = textureDimensions(gi_view_keys);
  let offsets = array<vec2u, 4>(vec2u(0, 0), vec2u(1, 0), vec2u(0, 1), vec2u(1, 1));
  var keys: array<vec2u, 4>;
  for (var lane = 0u; lane < 4u; lane++) {
    let pixel = base + offsets[lane];
    keys[lane] = EENGINE_VISIBILITY_KEY_EMPTY;
    if all(pixel < extent) {
      keys[lane] = textureLoad(gi_view_keys, vec2i(pixel), 0).xy;
    }
  }
  if all(keys[0] == keys[1]) && all(keys[0] == keys[2]) && all(keys[0] == keys[3]) {
    return gi_view_read_winner(base);
  }
  var receivers: array<GiViewReceiver, 4>;
  for (var lane = 0u; lane < 4u; lane++) {
    receivers[lane] = gi_view_read_winner(base + offsets[lane]);
  }
  return gi_view_representative(receivers);
}
`;

export const GI_VIEW_WINNERS_WGSL = /* wgsl */ `
${GI_VIEW_WINNER_READER_WGSL}
@group(0) @binding(9) var<storage, read_write> gi_view_receivers: array<GiViewReceiver>;

@compute @workgroup_size(${GI_VIEW_RECEIVER_WORKGROUP}, ${GI_VIEW_RECEIVER_WORKGROUP})
fn gi_view_recover(@builtin(global_invocation_id) id: vec3u) {
  let halfExtent = (textureDimensions(gi_view_keys) + vec2u(1u)) >> vec2u(1u);
  if any(id.xy >= halfExtent) {
    return;
  }
  gi_view_receivers[id.y * halfExtent.x + id.x] = gi_view_tile(id.xy);
}
`;
