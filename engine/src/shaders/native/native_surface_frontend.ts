import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { WIND_FIELD_FLAG_FIRST_ACTIVE } from "../foliage/foliage_wind.js";
import { WINNER_INTERPOLATION_WGSL } from "../winner_interpolation.js";
import { RESIDENT_SURFACE_READER_WGSL } from "../resident_surface_reader.js";

export const NATIVE_SURFACE_SETUP_BYTES = 128;

export function nativeSurfaceSetupWgsl(options?: {
  readonly wind?: boolean;
  readonly viewProjectionExpr?: string;
}): string {
  const wind = options?.wind === true;
  const vpExpr = options?.viewProjectionExpr ?? "settings.view_projection";
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${WINNER_INTERPOLATION_WGSL}
${RESIDENT_SURFACE_READER_WGSL}
struct NativePositionCorners {
  p0: vec4f,
  p1: vec4f,
  p2: vec4f,
}
struct NativeGeometrySetup {
  vertices: vec3u,
  flags: u32,
  coefficients: WinnerCoefficients,
  position: NativePositionCorners,
  world_plane: vec4f,
}
fn native_geometry_setup_slot(decoded: EEngineVisibilityKeyResolveResult,
  work: EEngineResolvedGeometryWork) -> NativeGeometrySetup {
  var result: NativeGeometrySetup;
  let count = surface_source_load(work);
  if (decoded.local_primitive >= count.y) { return result; }
  let vertices = surface_source_triangle(decoded.local_primitive);
  if (any(vertices >= vec3u(count.x))) { return result; }
  result.vertices = vertices;
  let slot = decoded.instance_slot;
  let flags = frame_instances[slot].source.flags;
  result.flags = flags;
  let a0 = frame_instances[slot].source.current_affine_0;
  let a1 = frame_instances[slot].source.current_affine_1;
  let a2 = frame_instances[slot].source.current_affine_2;
  let transform = mat4x4f(
    vec4f(a0.xyz, 0.0),
    vec4f(a1.xyz, 0.0),
    vec4f(a2.xyz, 0.0),
    vec4f(a0.w, a1.w, a2.w, 1.0)
  );
  resident_v5_bank = surface_cluster.bank;
  let v5_m = resident_v5_meshlet(surface_cluster);
  let v5_f = resident_v5_format(surface_cluster);
  let v5_scale = exp2(f32(v5_f.position_step_log2));
  let position0 = frame_vertex_position_v5_scaled(surface_cluster.vertex_byte, v5_m, v5_f, v5_scale, vertices.x);
  let position1 = frame_vertex_position_v5_scaled(surface_cluster.vertex_byte, v5_m, v5_f, v5_scale, vertices.y);
  let position2 = frame_vertex_position_v5_scaled(surface_cluster.vertex_byte, v5_m, v5_f, v5_scale, vertices.z);
  var w0 = (transform * vec4f(position0, 1.0)).xyz;
  var w1 = (transform * vec4f(position1, 1.0)).xyz;
  var w2 = (transform * vec4f(position2, 1.0)).xyz;
  ${
    wind
      ? `if ((flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let has_vc = (v5_f.mask & 32u) != 0u;
    let wind_bits = bitcast<u32>(frame_instances[slot].source.bounds_max.w);
    let pivot = transform[3].xyz;
    let bmin = frame_instances[slot].source.bounds_min.xyz;
    let bmax = frame_instances[slot].source.bounds_max.xyz;
    w0 += foliage_wind_displace(position0, frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.x), w0, pivot, bmin, bmax, has_vc, select(vec4f(1.0), frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.x), has_vc), wind_bits, false);
    w1 += foliage_wind_displace(position1, frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.y), w1, pivot, bmin, bmax, has_vc, select(vec4f(1.0), frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.y), has_vc), wind_bits, false);
    w2 += foliage_wind_displace(position2, frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.z), w2, pivot, bmin, bmax, has_vc, select(vec4f(1.0), frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, vertices.z), has_vc), wind_bits, false);
    result.position.p0 = vec4f(w0, 1.0);
    result.position.p1 = vec4f(w1, 1.0);
    result.position.p2 = vec4f(w2, 1.0);
    result.coefficients = winner_build_coefficients(${vpExpr} * result.position.p0,
      ${vpExpr} * result.position.p1, ${vpExpr} * result.position.p2);
  } else {
    result.position.p0 = vec4f(w0, 1.0);
    result.position.p1 = vec4f(w1, 1.0);
    result.position.p2 = vec4f(w2, 1.0);
    let obj_to_clip = frame_instances[slot].object_to_clip;
    result.coefficients = winner_build_coefficients(obj_to_clip * vec4f(position0, 1.0),
      obj_to_clip * vec4f(position1, 1.0), obj_to_clip * vec4f(position2, 1.0));
  }`
      : `result.position.p0 = vec4f(w0, 1.0);
  result.position.p1 = vec4f(w1, 1.0);
  result.position.p2 = vec4f(w2, 1.0);
  let obj_to_clip = frame_instances[slot].object_to_clip;
  result.coefficients = winner_build_coefficients(obj_to_clip * vec4f(position0, 1.0),
    obj_to_clip * vec4f(position1, 1.0), obj_to_clip * vec4f(position2, 1.0));`
  }
  let raw = cross(result.position.p1.xyz - result.position.p0.xyz, result.position.p2.xyz - result.position.p0.xyz);
  let length2 = dot(raw, raw);
  var normal = vec3f(0.0, 0.0, 1.0);
  if (length2 > 1e-20) { normal = raw * inverseSqrt(length2); }
  result.world_plane = vec4f(normal, -dot(normal, result.position.p0.xyz));
  return result;
}
fn native_geometry_setup(decoded: EEngineVisibilityKeyResolveResult,
  work: EEngineResolvedGeometryWork, instance: EEngineFrameInstanceRecord) -> NativeGeometrySetup {
  var result: NativeGeometrySetup;
  let count = surface_source_load(work);
  if (decoded.local_primitive >= count.y) { return result; }
  let vertices = surface_source_triangle(decoded.local_primitive);
  if (any(vertices >= vec3u(count.x))) { return result; }
  result.vertices = vertices;
  result.flags = instance.source.flags;
  let transform = eengine_instance_current_object_to_world(instance.source);
  let position0 = surface_source_vertex_position(vertices.x);
  let position1 = surface_source_vertex_position(vertices.y);
  let position2 = surface_source_vertex_position(vertices.z);
  var w0 = (transform * vec4f(position0, 1.0)).xyz;
  var w1 = (transform * vec4f(position1, 1.0)).xyz;
  var w2 = (transform * vec4f(position2, 1.0)).xyz;
  ${
    wind
      ? `if ((instance.source.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let has_vc = surface_source_has_vertex_color();
    let wind_bits = eengine_instance_wind_params_bits(instance.source);
    let pivot = transform[3].xyz;
    let bmin = instance.source.bounds_min.xyz;
    let bmax = instance.source.bounds_max.xyz;
    w0 += foliage_wind_displace(position0, surface_source_vertex_normal(vertices.x).xyz, w0, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.x), has_vc), wind_bits, false);
    w1 += foliage_wind_displace(position1, surface_source_vertex_normal(vertices.y).xyz, w1, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.y), has_vc), wind_bits, false);
    w2 += foliage_wind_displace(position2, surface_source_vertex_normal(vertices.z).xyz, w2, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.z), has_vc), wind_bits, false);
    result.position.p0 = vec4f(w0, 1.0);
    result.position.p1 = vec4f(w1, 1.0);
    result.position.p2 = vec4f(w2, 1.0);
    result.coefficients = winner_build_coefficients(${vpExpr} * result.position.p0,
      ${vpExpr} * result.position.p1, ${vpExpr} * result.position.p2);
  } else {
    result.position.p0 = vec4f(w0, 1.0);
    result.position.p1 = vec4f(w1, 1.0);
    result.position.p2 = vec4f(w2, 1.0);
    result.coefficients = winner_build_coefficients(instance.object_to_clip * vec4f(position0, 1.0),
      instance.object_to_clip * vec4f(position1, 1.0), instance.object_to_clip * vec4f(position2, 1.0));
  }`
      : `result.position.p0 = vec4f(w0, 1.0);
  result.position.p1 = vec4f(w1, 1.0);
  result.position.p2 = vec4f(w2, 1.0);
  result.coefficients = winner_build_coefficients(instance.object_to_clip * vec4f(position0, 1.0),
    instance.object_to_clip * vec4f(position1, 1.0), instance.object_to_clip * vec4f(position2, 1.0));`
  }
  let raw = cross(result.position.p1.xyz - result.position.p0.xyz, result.position.p2.xyz - result.position.p0.xyz);
  let length2 = dot(raw, raw);
  var normal = vec3f(0.0, 0.0, 1.0);
  if (length2 > 1e-20) { normal = raw * inverseSqrt(length2); }
  result.world_plane = vec4f(normal, -dot(normal, result.position.p0.xyz));
  return result;
}
${
  wind
    ? `fn native_wind_previous_world(
  setup: NativeGeometrySetup,
  instance: EEngineInstanceRecord,
  weights: vec3f,
  current_world: vec3f
) -> vec3f {
  let prev_from_curr = eengine_instance_previous_from_current(instance);
  let wind_flags = bitcast<u32>(foliage_wind_uniform.domain_params.z);
  if (
    (instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) == 0u ||
    !foliage_wind_is_active() ||
    (wind_flags & ${WIND_FIELD_FLAG_FIRST_ACTIVE}u) != 0u
  ) {
    return (prev_from_curr * vec4f(current_world, 1.0)).xyz;
  }
  let transform = eengine_instance_current_object_to_world(instance);
  let has_vc = surface_source_has_vertex_color();
  let wind_bits = eengine_instance_wind_params_bits(instance);
  let bmin = instance.bounds_min.xyz;
  let bmax = instance.bounds_max.xyz;
  let pivot_prev = (prev_from_curr * vec4f(transform[3].xyz, 1.0)).xyz;
  let pos0 = surface_source_vertex_position(setup.vertices.x);
  let pos1 = surface_source_vertex_position(setup.vertices.y);
  let pos2 = surface_source_vertex_position(setup.vertices.z);
  let rest_prev0 = (prev_from_curr * (transform * vec4f(pos0, 1.0))).xyz;
  let rest_prev1 = (prev_from_curr * (transform * vec4f(pos1, 1.0))).xyz;
  let rest_prev2 = (prev_from_curr * (transform * vec4f(pos2, 1.0))).xyz;
  let prev0 = rest_prev0 + foliage_wind_displace(pos0, surface_source_vertex_normal(setup.vertices.x).xyz, rest_prev0, pivot_prev, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(setup.vertices.x), has_vc), wind_bits, true);
  let prev1 = rest_prev1 + foliage_wind_displace(pos1, surface_source_vertex_normal(setup.vertices.y).xyz, rest_prev1, pivot_prev, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(setup.vertices.y), has_vc), wind_bits, true);
  let prev2 = rest_prev2 + foliage_wind_displace(pos2, surface_source_vertex_normal(setup.vertices.z).xyz, rest_prev2, pivot_prev, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(setup.vertices.z), has_vc), wind_bits, true);
  return prev0 * weights.x + prev1 * weights.y + prev2 * weights.z;
}`
    : ""
}
fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let length2 = dot(value, value);
  if (length2 > 1e-20) { return value * inverseSqrt(length2); }
  return fallback;
}
`;
}

export const NATIVE_SURFACE_SETUP_WGSL = nativeSurfaceSetupWgsl();

export function nativeSurfaceAttributeWgsl(
  centerKinds: ReadonlySet<number>,
  neighborKinds: ReadonlySet<number>
): string {
  const fields = (kinds: ReadonlySet<number>): string =>
    [...kinds].map((kind) => `  input_${kind}: vec4f,`).join("\n");
  const points = [
    { name: "center", kinds: centerKinds, weights: "interpolation.weights" },
    { name: "x", kinds: neighborKinds, weights: "interpolation.weights + interpolation.dx" },
    { name: "y", kinds: neighborKinds, weights: "interpolation.weights + interpolation.dy" }
  ];
  const needs = (kinds: ReadonlySet<number>, candidates: readonly number[]): boolean =>
    candidates.some((kind) => kinds.has(kind));
  const weighted = (point: (typeof points)[number], attribute: string): string =>
    `${attribute}0 * weights_${point.name}.x + ${attribute}1 * weights_${point.name}.y + ${attribute}2 * weights_${point.name}.z`;
  const allKinds = new Set([...centerKinds, ...neighborKinds]);
  const needNormal = needs(allKinds, [5, 6, 8, 11, 12, 14]);
  const needTangent = needs(allKinds, [6, 12]);
  const buildAttributeBody = (instanceRef: string): string => {
    const body: string[] = [];
    body.push(`  resident_v5_bank = surface_cluster.bank;
  let v5_m = resident_v5_meshlet(surface_cluster);
  let v5_f = resident_v5_format(surface_cluster);`);
    for (const point of points) {
      body.push(`  let weights_${point.name} = ${point.weights};`);
      if (needs(point.kinds, [5, 6, 7, 8, 10, 11, 12, 13, 14])) {
        body.push(`  let position_${point.name} = setup.position.p0 * weights_${point.name}.x +
    setup.position.p1 * weights_${point.name}.y + setup.position.p2 * weights_${point.name}.z;`);
      }
    }
    if (needNormal) {
      const normalPoints = points.filter((point) => needs(point.kinds, [5, 6, 8, 11, 12, 14]));
      for (const point of normalPoints) {
        body.push(`  var ${point.name}_normal = vec4f(0.0);`);
      }
      body.push(`  {
    let n_sign = sign(${instanceRef}.normal_x.w);
    let normals = mat3x3f(${instanceRef}.normal_x.xyz, ${instanceRef}.normal_y, ${instanceRef}.normal_z.xyz) * n_sign;
    let obj_n0 = frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x);
    let obj_n1 = frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y);
    let obj_n2 = frame_vertex_normal_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z);`);
      if (normalPoints.length === 1) {
        // The Forge / WickedEngine: interpolate in object space first, then apply the 3x3 normal matrix ONCE (1 mat3 mul vs 3).
        const only = normalPoints[0]!;
        body.push(
          `    let obj_interp = obj_n0 * weights_${only.name}.x + obj_n1 * weights_${only.name}.y + obj_n2 * weights_${only.name}.z;`
        );
        body.push(`    let world_n_raw = normals * obj_interp;`);
        if (only.name === "center") {
          body.push(`    let obj_dn_dx = obj_n0 * interpolation.dx.x + obj_n1 * interpolation.dx.y + obj_n2 * interpolation.dx.z;
    let obj_dn_dy = obj_n0 * interpolation.dy.x + obj_n1 * interpolation.dy.y + obj_n2 * interpolation.dy.z;
    let inv_n_len = inverseSqrt(max(dot(world_n_raw, world_n_raw), 1.0e-12));
    let world_dn_dx = (normals * obj_dn_dx) * inv_n_len;
    let world_dn_dy = (normals * obj_dn_dy) * inv_n_len;
    let spec_aa_var = min(0.18, 0.25 * (dot(world_dn_dx, world_dn_dx) + dot(world_dn_dy, world_dn_dy)));
    center_normal = vec4f(world_n_raw, spec_aa_var);`);
        } else {
          body.push(`    ${only.name}_normal = vec4f(world_n_raw, 0.0);`);
        }
      } else {
        body.push(`    let normal0 = vec4f(normals * obj_n0, 0.0);
    let normal1 = vec4f(normals * obj_n1, 0.0);
    let normal2 = vec4f(normals * obj_n2, 0.0);`);
        for (const point of normalPoints) {
          body.push(`    ${point.name}_normal = ${weighted(point, "normal")};`);
        }
        if (normalPoints.some((point) => point.name === "center")) {
          body.push(`    let inv_n_len = inverseSqrt(max(dot(center_normal.xyz, center_normal.xyz), 1.0e-12));
    let world_dn_dx = (normal0.xyz * interpolation.dx.x + normal1.xyz * interpolation.dx.y + normal2.xyz * interpolation.dx.z) * inv_n_len;
    let world_dn_dy = (normal0.xyz * interpolation.dy.x + normal1.xyz * interpolation.dy.y + normal2.xyz * interpolation.dy.z) * inv_n_len;
    center_normal.w = min(0.18, 0.25 * (dot(world_dn_dx, world_dn_dx) + dot(world_dn_dy, world_dn_dy)));`);
        }
      }
      body.push("  }");
      for (const point of normalPoints) {
        body.push(`  let unflipped_${point.name} = native_safe_normal(${point.name}_normal.xyz, geometric);
  let flip_${point.name} = (setup.flags & 16u) != 0u &&
    dot(unflipped_${point.name}, settings.camera_position_exposure.xyz - position_${point.name}.xyz) < 0.0;
  let normal_${point.name} = select(unflipped_${point.name}, -unflipped_${point.name}, flip_${point.name});`);
      }
    }
    const hasUv0 = allKinds.has(1);
    if (needTangent) {
      // Decode UV0 + tangent right after normal inside a tight scope so setup.position.p0/p1/p2
      // and uv0_set0/1/2 die before UV1/UV2/color and downstream shading (minimizes Pass 1 VGPR pressure).
      const tangentPoints = points.filter((point) => needs(point.kinds, [6, 12]));
      body.push("  {");
      if (hasUv0) {
        body.push(`    let uv0_set0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x, 0u);
    let uv1_set0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y, 0u);
    let uv2_set0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z, 0u);
    {
      let uv_c = uv0_set0 * weights_center.x + uv1_set0 * weights_center.y + uv2_set0 * weights_center.z;`);
        if (centerKinds.has(1)) {
          body.push("      result.center.input_1 = vec4f(uv_c, 0.0, 0.0);");
        }
        if (neighborKinds.has(1)) {
          body.push(
            "      result.x.input_1 = vec4f(uv_c + uv0_set0 * interpolation.dx.x + uv1_set0 * interpolation.dx.y + uv2_set0 * interpolation.dx.z, 0.0, 0.0);"
          );
          body.push(
            "      result.y.input_1 = vec4f(uv_c + uv0_set0 * interpolation.dy.x + uv1_set0 * interpolation.dy.y + uv2_set0 * interpolation.dy.z, 0.0, 0.0);"
          );
        }
        body.push("    }");
      }
      for (const point of tangentPoints) {
        body.push(`    var raw_tangent_${point.name} = vec4f(0.0, 0.0, 0.0, 1.0);`);
      }
      body.push(`    let has_authored_tangent = (v5_f.mask & 4u) != 0u;
    if (has_authored_tangent) {
      let n_sign = sign(${instanceRef}.normal_x.w);
      let a0 = ${instanceRef}.source.current_affine_0;
      let a1 = ${instanceRef}.source.current_affine_1;
      let a2 = ${instanceRef}.source.current_affine_2;
      let transform = mat3x3f(a0.xyz, a1.xyz, a2.xyz);
      let authored0 = frame_vertex_tangent_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x);
      let authored1 = frame_vertex_tangent_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y);
      let authored2 = frame_vertex_tangent_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z);`);
      if (tangentPoints.length > 1) {
        body.push(`      let tangent0 = vec4f(transform * authored0.xyz, authored0.w * n_sign);
      let tangent1 = vec4f(transform * authored1.xyz, authored1.w * n_sign);
      let tangent2 = vec4f(transform * authored2.xyz, authored2.w * n_sign);`);
      }
      for (const point of tangentPoints) {
        if (tangentPoints.length === 1) {
          body.push(`      let raw_obj = authored0 * weights_${point.name}.x + authored1 * weights_${point.name}.y + authored2 * weights_${point.name}.z;
      raw_tangent_${point.name} = vec4f(transform * raw_obj.xyz, raw_obj.w * n_sign);`);
        } else {
          body.push(`      raw_tangent_${point.name} = ${weighted(point, "tangent")};`);
        }
      }
      if (hasUv0) {
        body.push(`    } else {
      var imp_uv0 = uv0_set0;
      var imp_uv1 = uv1_set0;
      var imp_uv2 = uv2_set0;
      if ((v5_f.mask & 8u) == 0u) {
        imp_uv0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x, 1u);
        imp_uv1 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y, 1u);
        imp_uv2 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z, 1u);
      }`);
      } else {
        body.push(`    } else {
      let imp_uv_set = select(1u, 0u, (v5_f.mask & 8u) != 0u);
      let imp_uv0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x, imp_uv_set);
      let imp_uv1 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y, imp_uv_set);
      let imp_uv2 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z, imp_uv_set);`);
      }
      body.push(`      let imp_duv1 = imp_uv1 - imp_uv0;
      let imp_duv2 = imp_uv2 - imp_uv0;
      let imp_det = imp_duv1.x * imp_duv2.y - imp_duv1.y * imp_duv2.x;
      let imp_valid = abs(imp_det) > 1e-12;
      let imp_sign = select(-1.0, 1.0, imp_det >= 0.0);
      let imp_e1 = setup.position.p1.xyz - setup.position.p0.xyz;
      let imp_e2 = setup.position.p2.xyz - setup.position.p0.xyz;
      let imp_t = select(vec3f(0.0), (imp_e1 * imp_duv2.y - imp_e2 * imp_duv1.y) * imp_sign, imp_valid);`);
      for (const point of tangentPoints) {
        // geometric == normalize(cross(imp_e1, imp_e2)), so dot(unflipped, geometric) preserves exact handedness sign.
        body.push(
          `      raw_tangent_${point.name} = vec4f(imp_t, select(1.0, select(-1.0, 1.0, imp_det * dot(unflipped_${point.name}, geometric) >= 0.0), imp_valid));`
        );
      }
      body.push("    }");
      for (const point of tangentPoints) {
        body.push(`    {
      let raw = raw_tangent_${point.name};
      let unflipped = unflipped_${point.name};
      let fallback = native_safe_normal(cross(select(vec3f(0.0, 0.0, 1.0),
        vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
      let proj = raw.xyz - unflipped * dot(unflipped, raw.xyz);
      let proj_len2 = dot(proj, proj);
      let valid_t = proj_len2 > 1e-20;
      let tangent = select(fallback, proj * inverseSqrt(proj_len2), valid_t);
      let t_w = select(1.0, raw.w, valid_t || has_authored_tangent);
      let value = vec4f(select(tangent, -tangent, flip_${point.name}), t_w);`);
        for (const kind of [6, 12]) {
          if (point.kinds.has(kind)) {
            body.push(`      result.${point.name}.input_${kind} = value;`);
          }
        }
        body.push("    }");
      }
      body.push("  }");
    }
    const remainingKinds = needTangent && hasUv0 ? [2, 3, 4] : [1, 2, 3, 4];
    for (const kind of remainingKinds) {
      if (!allKinds.has(kind)) {
        continue;
      }
      if (kind === 4) {
        body.push(`  {
    let attribute0 = frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x);
    let attribute1 = frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y);
    let attribute2 = frame_vertex_color_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z);`);
        for (const point of points) {
          if (point.kinds.has(kind)) {
            body.push(`    result.${point.name}.input_${kind} = ${weighted(point, "attribute")};`);
          }
        }
        body.push("  }");
      } else {
        // Interpolate UV sets as vec2f (halves FMAs and VGPRs vs vec4f), computing x/y analytically from center + dBary.
        const uvSet = kind - 1;
        body.push(`  {
    let uv0 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.x, ${uvSet}u);
    let uv1 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.y, ${uvSet}u);
    let uv2 = frame_vertex_uv_v5(surface_cluster.vertex_byte, v5_m, v5_f, setup.vertices.z, ${uvSet}u);
    let uv_c = uv0 * weights_center.x + uv1 * weights_center.y + uv2 * weights_center.z;`);
        if (centerKinds.has(kind)) {
          body.push(`    result.center.input_${kind} = vec4f(uv_c, 0.0, 0.0);`);
        }
        if (neighborKinds.has(kind)) {
          body.push(
            `    result.x.input_${kind} = vec4f(uv_c + uv0 * interpolation.dx.x + uv1 * interpolation.dx.y + uv2 * interpolation.dx.z, 0.0, 0.0);`
          );
          body.push(
            `    result.y.input_${kind} = vec4f(uv_c + uv0 * interpolation.dy.x + uv1 * interpolation.dy.y + uv2 * interpolation.dy.z, 0.0, 0.0);`
          );
        }
        body.push("  }");
      }
    }
    for (const point of points) {
      const expressions: Record<number, string> = {
        5: `vec4f(normal_${point.name}, ${point.name}_normal.w)`,
        7: `position_${point.name}`,
        8: `vec4f(native_safe_normal(settings.camera_position_exposure.xyz - position_${point.name}.xyz, normal_${point.name}), 0.0)`,
        9: "vec4f(settings.camera_position_exposure.xyz, 1.0)",
        10: `position_${point.name}`,
        11: `vec4f(normal_${point.name}, ${point.name}_normal.w)`,
        13: `settings.view_matrix * position_${point.name}`,
        14: `vec4f((settings.view_matrix * vec4f(normal_${point.name}, 0.0)).xyz, ${point.name}_normal.w)`
      };
      for (const kind of point.kinds) {
        if (expressions[kind]) {
          body.push(`  result.${point.name}.input_${kind} = ${expressions[kind]};`);
        }
      }
    }
    return body.join("\n");
  };
  const centerFields = centerKinds.size ? fields(centerKinds) : "  unused: u32,";
  const neighborFields = neighborKinds.size ? fields(neighborKinds) : "  unused: u32,";
  return /* wgsl */ `
struct NativeSurfaceCenter {
${centerFields}
}
struct NativeSurfaceNeighbor {
${neighborFields}
}
struct NativeSurfaceAttributes {
  center: NativeSurfaceCenter,
  x: NativeSurfaceNeighbor,
  y: NativeSurfaceNeighbor,
}
fn native_surface_attributes_resolved(setup: NativeGeometrySetup, instance: EEngineFrameInstanceRecord,
  interpolation: WinnerInterpolation) -> NativeSurfaceAttributes {
  var result: NativeSurfaceAttributes;
  let geometric = native_safe_normal(setup.world_plane.xyz, vec3f(0.0, 0.0, 1.0));
${buildAttributeBody("instance")}
  return result;
}
fn native_surface_attributes(setup: NativeGeometrySetup, instance_slot: u32,
  interpolation: WinnerInterpolation) -> NativeSurfaceAttributes {
  var result: NativeSurfaceAttributes;
  let geometric = native_safe_normal(setup.world_plane.xyz, vec3f(0.0, 0.0, 1.0));
${buildAttributeBody("frame_instances[instance_slot]")}
  return result;
}
`;
}
