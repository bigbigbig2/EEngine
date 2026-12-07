/** Shared view ABI and complementary SSE decision for hierarchy and meshlet handoff. */
export const HIERARCHY_LOD_WGSL = /* wgsl */ `
struct EEngineHierarchyView {
  camera_position: vec4f,
  frustum_planes: array<vec4f, 6>,
  // threshold, viewport height, perspective projection scale Y, near plane
  sse: vec4f,
  // orthographic vertical world size, orthographic flag, viewport width, reserved
  orthographic: vec4f,
  // instance begin, instance count, encoded hierarchy rounds, required instance flags
  scene: vec4u,
  // maxComputeWorkgroupsPerDimension; remaining lanes are reserved
  limits: vec4u,
  world_to_clip: mat4x4f,
  // previous HZB width, height, mip count, feature flags
  hzb: vec4u,
};
struct EEngineWorldSphere {
  center: vec3f,
  radius: f32,
};
fn hierarchy_conservative_scale(transform: mat4x4f) -> f32 {
  let x_axis = transform[0].xyz;
  let y_axis = transform[1].xyz;
  let z_axis = transform[2].xyz;
  // Gershgorin bound for A^T A, with a small f32 arithmetic margin. Without
  // the margin a rounded dot/sqrt can underestimate even orthogonal scales.
  let xy = abs(dot(x_axis, y_axis));
  let xz = abs(dot(x_axis, z_axis));
  let yz = abs(dot(y_axis, z_axis));
  return sqrt(max(dot(x_axis, x_axis) + xy + xz,
    max(dot(y_axis, y_axis) + xy + yz, dot(z_axis, z_axis) + xz + yz))) * 1.0000009536743164;

}

fn hierarchy_transform_sphere(
  local: vec4f,
  transform: mat4x4f
) -> EEngineWorldSphere {
  let center = (transform * vec4f(local.xyz, 1.0)).xyz;
  // Sum of absolute terms bounds cancellation in the stored f32 center.
  // Padding uses both local and translation magnitudes, not only the result.
  let magnitude = abs(transform[0].xyz * local.x) + abs(transform[1].xyz * local.y) +
    abs(transform[2].xyz * local.z) + abs(transform[3].xyz);
  let center_error = length(magnitude * 0.00000095367431640625);
  return EEngineWorldSphere(center, local.w * hierarchy_conservative_scale(transform) + center_error);
}

fn hierarchy_sphere_in_frustum(
  sphere: EEngineWorldSphere,
  view: ptr<uniform, EEngineHierarchyView>
) -> bool {
  for (var plane_index = 0u; plane_index < 6u; plane_index++) {
    let plane = (*view).frustum_planes[plane_index];
    let normal_length = length(plane.xyz);
    // A zero-normal plane with non-negative W is an explicit disabled plane,
    // used by infinite-far Perspective views.
    let rounding = (dot(abs(plane.xyz), abs(sphere.center)) + abs(plane.w)) * 0.00000095367431640625;
    if normal_length > 0.0 &&
      dot(sphere.center, plane.xyz) + plane.w < -sphere.radius * normal_length - rounding {
      return false;
    }
  }
  return true;
}

struct EEngineHierarchyProjParams {
  focal: f32,
  w_length: f32,
  parallel_x: f32,
  parallel_y: f32,
};

fn hierarchy_compute_proj_params(view: ptr<uniform, EEngineHierarchyView>) -> EEngineHierarchyProjParams {
  if ((*view).orthographic.y > 0.5) {
    return EEngineHierarchyProjParams(0.0, 0.0, 0.0, 0.0);
  }
  let matrix = (*view).world_to_clip;
  let x = vec3f(matrix[0].x, matrix[1].x, matrix[2].x) * ((*view).orthographic.z * 0.5);
  let y = vec3f(matrix[0].y, matrix[1].y, matrix[2].y) * ((*view).sse.y * 0.5);
  let w = vec3f(matrix[0].w, matrix[1].w, matrix[2].w);
  let w_length = length(w);
  if (w_length <= 1e-20) {
    return EEngineHierarchyProjParams(0.0, 0.0, 0.0, 0.0);
  }
  let direction = w / w_length;
  let parallel = vec2f(dot(x, direction), dot(y, direction));
  let bx = x - direction * parallel.x;
  let by = y - direction * parallel.y;
  let xx = dot(bx, bx);
  let yy = dot(by, by);
  let xy = dot(bx, by);
  let focal = sqrt(0.5 * (xx + yy + sqrt((xx - yy) * (xx - yy) + 4.0 * xy * xy)));
  return EEngineHierarchyProjParams(focal, w_length, parallel.x, parallel.y);
}

fn hierarchy_transform_sphere_scaled(
  local: vec4f,
  transform: mat4x4f,
  conservative_scale: f32
) -> EEngineWorldSphere {
  let center = (transform * vec4f(local.xyz, 1.0)).xyz;
  let magnitude = abs(transform[0].xyz * local.x) + abs(transform[1].xyz * local.y) +
    abs(transform[2].xyz * local.z) + abs(transform[3].xyz);
  let center_error = length(magnitude * 0.00000095367431640625);
  return EEngineWorldSphere(center, local.w * conservative_scale + center_error);
}

fn hierarchy_projected_error_fast(
  object_error: f32,
  sphere: EEngineWorldSphere,
  conservative_scale: f32,
  proj: EEngineHierarchyProjParams,
  view: ptr<uniform, EEngineHierarchyView>
) -> f32 {
  if (object_error >= 3.402823466e38) { return 3.402823466e38; }
  var world_error = 0.0;
  if (conservative_scale > 1.0 && object_error > 3.402823466e38 / conservative_scale) {
    world_error = 3.402823466e38;
  } else {
    world_error = object_error * conservative_scale;
  }
  if (*view).orthographic.y > 0.5 {
    return world_error / (*view).orthographic.x * (*view).sse.y;
  }
  if world_error == 0.0 { return 0.0; }
  if proj.w_length <= 1e-20 { return 3.402823466e38; }
  let clip = (*view).world_to_clip * vec4f(sphere.center, 1.0);
  let support = sphere.radius + world_error;
  let minimum_w = clip.w - support * proj.w_length;
  if minimum_w <= (*view).sse.w * proj.w_length { return 3.402823466e38; }
  let pixel = clip.xy * vec2f((*view).orthographic.z, (*view).sse.y) * 0.5;
  let offset = vec2f(proj.parallel_x, proj.parallel_y) * (clip.w / proj.w_length);
  let numerator = length(pixel - offset) + support * proj.focal +
    (length(pixel) + length(offset)) * 0.0000152587890625;
  let first = proj.focal / minimum_w;
  let second = numerator * proj.w_length / (minimum_w * minimum_w);
  let gradient = length(vec2f(first, second));
  if !(gradient >= 0.0 && gradient < 3.402823466e38) { return 3.402823466e38; }
  var err = world_error * gradient * 1.0000152587890625;
  // V2-W4A Conservative Radial Periphery SSE Boost (view.camera_position.w == 0.0 -> disabled / bit-exact).
  // Uses minimum NDC radius across bounding sphere so parent BVH nodes remain strictly monotone over children.
  let boost = (*view).camera_position.w;
  if (boost > 0.0 && clip.w > 1e-4) {
    let ndc_center_r = length(clip.xy / clip.w);
    let min_viewport = max(min((*view).orthographic.z, (*view).sse.y), 1.0);
    let sphere_ndc_r = support * gradient * (2.0 / min_viewport);
    let min_ndc_r = max(0.0, ndc_center_r - sphere_ndc_r);
    let edge_t = smoothstep(0.55, 1.15, min_ndc_r);
    err /= (1.0 + boost * edge_t);
  }
  return err;
}

fn hierarchy_projected_error_pixels(
  object_error: f32,
  sphere: EEngineWorldSphere,
  conservative_scale: f32,
  view: ptr<uniform, EEngineHierarchyView>
) -> f32 {
  return hierarchy_projected_error_at_position(object_error, sphere, conservative_scale,
    (*view).camera_position.xyz, view);
}

fn hierarchy_projected_error_at_position(
  object_error: f32,
  sphere: EEngineWorldSphere,
  conservative_scale: f32,
  camera_position: vec3f,
  view: ptr<uniform, EEngineHierarchyView>
) -> f32 {
  // Terminal errors are the donor's FLT_MAX sentinel. Preserve its meaning
  // without overflowing FLT_MAX * instance scale before the SSE comparison.
  if (object_error >= 3.402823466e38) { return 3.402823466e38; }
  var world_error = 0.0;
  if (conservative_scale > 1.0 && object_error > 3.402823466e38 / conservative_scale) {
    world_error = 3.402823466e38;
  } else {
    world_error = object_error * conservative_scale;
  }
  if (*view).orthographic.y > 0.5 {
    return world_error / (*view).orthographic.x * (*view).sse.y;
  }
  if world_error == 0.0 { return 0.0; }
  let matrix = (*view).world_to_clip;
  let clip = matrix * vec4f(sphere.center, 1.0);
  let x = vec3f(matrix[0].x, matrix[1].x, matrix[2].x) * ((*view).orthographic.z * 0.5);
  let y = vec3f(matrix[0].y, matrix[1].y, matrix[2].y) * ((*view).sse.y * 0.5);
  let w = vec3f(matrix[0].w, matrix[1].w, matrix[2].w);
  // Largest singular value of the two pixel-space numerator rows. Unlike
  // radial distance/focal error, this includes off-axis perspective and the
  // actual affine camera. The scalar is monotone over containing spheres.
  let w_length = length(w);
  if w_length <= 1e-20 { return 3.402823466e38; }
  let direction = w / w_length;
  let parallel = vec2f(dot(x, direction), dot(y, direction));
  let bx = x - direction * parallel.x;
  let by = y - direction * parallel.y;
  let xx = dot(bx, bx);
  let yy = dot(by, by);
  let xy = dot(bx, by);
  let focal = sqrt(0.5 * (xx + yy + sqrt((xx - yy) * (xx - yy) + 4.0 * xy * xy)));
  let support = sphere.radius + world_error;
  let minimum_w = clip.w - support * w_length;
  if minimum_w <= (*view).sse.w * w_length { return 3.402823466e38; }
  let pixel = clip.xy * vec2f((*view).orthographic.z, (*view).sse.y) * 0.5;
  let offset = parallel * (clip.w / w_length);
  let numerator = length(pixel - offset) + support * focal +
    (length(pixel) + length(offset)) * 0.0000152587890625;
  // Remove A's component parallel to grad(w): that quotient is constant.
  // The remaining B rows are orthogonal to grad(w), so J*J^T has no cross
  // terms. Its maximum eigenvalue is bounded by the sum of the two PSD terms,
  // yielding hypot instead of the looser triangle-inequality sum.
  let first = focal / minimum_w;
  let second = numerator * w_length / (minimum_w * minimum_w);
  let gradient = length(vec2f(first, second));
  if !(gradient >= 0.0 && gradient < 3.402823466e38) { return 3.402823466e38; }
  return world_error * gradient * 1.0000152587890625;
}


`;

const ORTHOGRAPHIC_ERROR = "return world_error / (*view).orthographic.x * (*view).sse.y;";

/** Directional shadow error is measured against the finest intersected dirty
 * page's actual texel (SHADOW_TILE_QUERY_WGSL owns the clip/page table).
 * The branch is keyed by the shadow-domain flag in orthographic.w, so one
 * module serves main, capture and light views; only light views change.
 * Traversal and group handoff share this kernel. */
export function hierarchyShadowLodWgsl(): string {
  if (!HIERARCHY_LOD_WGSL.includes(ORTHOGRAPHIC_ERROR)) {
    throw new Error("Hierarchy LOD orthographic error kernel changed; update the shadow error splice");
  }
  return HIERARCHY_LOD_WGSL.replaceAll(
    ORTHOGRAPHIC_ERROR,
    `if (*view).orthographic.w != 0.0 { return hierarchy_shadow_error(world_error, sphere); }
    ${ORTHOGRAPHIC_ERROR}`
  );
}
