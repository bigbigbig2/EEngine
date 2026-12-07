import { nativeSurfaceSetupWgsl } from "../native/native_surface_frontend.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "../native/native_resolved_position.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL
} from "../deferred_surface_read.js";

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
@group(0) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;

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

export const GI_VIEW_GBUF_READER_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${GI_VIEW_RECEIVER_WGSL}

${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> gi_view_camera: CommandEncoder;
@group(0) @binding(1) var gi_view_gbuf_rt2: texture_2d<u32>;
@group(0) @binding(2) var gi_view_depth: texture_depth_2d;
@group(0) @binding(3) var gi_view_instance_id: texture_2d<u32>;
@group(0) @binding(4) var<uniform> gi_view_gbuf_ctrl: vec4u; // x=gbufFrameIndex, y=hasGbufRt2, z=0, w=0

fn gi_view_finite3(v: vec3f) -> bool {
  return all(v == v) && all(abs(v) < vec3f(1e20));
}

fn gi_view_fast_key(pixel: vec2u) -> vec2u {
  let id = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      return vec2u(id, (rt2.y >> 8u) & 0xffffu);
    }
  }
  return vec2u(id, 0xffffffffu);
}

fn gi_view_depth_normal_fallback(pixel: vec2u, extent: vec2u, centerPos: vec3f, centerDepth: f32) -> vec3f {
  let maxP = vec2i(extent) - vec2i(1);
  let ip = vec2i(pixel);
  let pL = vec2u(clamp(ip + vec2i(-1, 0), vec2i(0), maxP));
  let pR = vec2u(clamp(ip + vec2i(1, 0), vec2i(0), maxP));
  let pU = vec2u(clamp(ip + vec2i(0, -1), vec2i(0), maxP));
  let pD = vec2u(clamp(ip + vec2i(0, 1), vec2i(0), maxP));
  let dL = textureLoad(gi_view_depth, vec2i(pL), 0);
  let dR = textureLoad(gi_view_depth, vec2i(pR), 0);
  let dU = textureLoad(gi_view_depth, vec2i(pU), 0);
  let dD = textureLoad(gi_view_depth, vec2i(pD), 0);
  let useR = (dR > 0.0) && (!(dL > 0.0) || abs(dR - centerDepth) < abs(dL - centerDepth));
  let useD = (dD > 0.0) && (!(dU > 0.0) || abs(dD - centerDepth) < abs(dU - centerDepth));
  let invVp = gi_view_camera.view_projection_matrix_inverse;
  var dx = vec3f(0.0);
  if (useR && dR > 0.0) {
    dx = deferred_reconstruct_position(pR, extent, dR, invVp) - centerPos;
  } else if (dL > 0.0) {
    dx = centerPos - deferred_reconstruct_position(pL, extent, dL, invVp);
  }
  var dy = vec3f(0.0);
  if (useD && dD > 0.0) {
    dy = deferred_reconstruct_position(pD, extent, dD, invVp) - centerPos;
  } else if (dU > 0.0) {
    dy = centerPos - deferred_reconstruct_position(pU, extent, dU, invVp);
  }
  let nRaw = cross(dy, dx);
  let len2 = dot(nRaw, nRaw);
  if (len2 > 1.0e-12) {
    return nRaw * inverseSqrt(len2);
  }
  let toCam = gi_view_camera.view_matrix_inverse[3].xyz - centerPos;
  let camLen2 = dot(toCam, toCam);
  return select(vec3f(0.0, 1.0, 0.0), toCam * inverseSqrt(camLen2), camLen2 > 1.0e-12);
}

fn gi_view_read_winner(pixel: vec2u) -> GiViewReceiver {
  var invalid: GiViewReceiver;
  let extent = textureDimensions(gi_view_depth);
  if any(pixel >= extent) {
    return invalid;
  }
  let depth = textureLoad(gi_view_depth, vec2i(pixel), 0);
  if !(depth > 0.0 && depth <= 1.0) {
    return invalid;
  }
  let instId = textureLoad(gi_view_instance_id, vec2i(pixel), 0).x;
  let position = deferred_reconstruct_position(pixel, extent, depth, gi_view_camera.view_projection_matrix_inverse);
  let viewDepth = -(gi_view_camera.view_matrix * vec4f(position, 1.0)).z;
  if !gi_view_finite3(position) || !(viewDepth > 0.0 && viewDepth < 1.0e12) {
    return invalid;
  }
  var geomN = vec3f(0.0);
  var keyNorm = 0xffffffffu;
  if (gi_view_gbuf_ctrl.y != 0u) {
    let rt2 = textureLoad(gi_view_gbuf_rt2, vec2i(pixel), 0).xy;
    if (deferred_is_valid_pixel(rt2.y, gi_view_gbuf_ctrl.x)) {
      keyNorm = (rt2.y >> 8u) & 0xffffu;
      geomN = deferred_unpack_oct8(keyNorm);
    }
  }
  if (dot(geomN, geomN) < 0.5) {
    geomN = gi_view_depth_normal_fallback(pixel, extent, position, depth);
  }
  let camPos = gi_view_camera.view_matrix_inverse[3].xyz;
  let n = select(geomN, -geomN, dot(geomN, camPos - position) < 0.0);
  let plane = vec4f(n, -dot(n, position));
  return GiViewReceiver(vec4f(position, viewDepth), plane, vec2u(instId, keyNorm), pixel);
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
