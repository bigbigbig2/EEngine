import { VSM_RECEIVER_GUIDE_WGSL } from "../gpu/GpuVsmReceiverAbi.js";

/** Four spatial records (16 B each), four R8 loads. No world guide reads and
 * no shadow-atlas access in the fast NativeSurface shader. */
export const VSM_RECONSTRUCTION_WGSL = /* wgsl */ `
${VSM_RECEIVER_GUIDE_WGSL}
@group(1) @binding(18) var vsm_receiver_spatial: texture_2d<u32>;
@group(1) @binding(19) var vsm_low_visibility: texture_2d<f32>;
fn vsm_reconstruct_visibility(pixel: vec2u, position: vec3f, normal: vec3f, instance: u32) -> f32 {
  if (vsm_constants.depth_range.w == 0.0) { return 1.0; }
  let extent = textureDimensions(vsm_low_visibility);
  let coordinate = (vec2f(pixel) + vec2f(0.5)) * 0.5 - vec2f(0.5);
  let base = vec2i(floor(coordinate));
  let fraction = fract(coordinate);
  let relative_position = position - settings.camera_position_exposure.xyz;
  let distance_to_camera = length(relative_position);
  let magnitude = max(max(abs(relative_position.x), abs(relative_position.y)), abs(relative_position.z));
  let tolerance = max(0.0002, magnitude * 0.000002) + distance_to_camera / f32(settings.dimensions.y) * 0.03;
  var total = 0.0;
  var result = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2i(i32(tap & 1u), i32(tap >> 1u));
    let cell = base + offset;
    if (any(cell < vec2i(0)) || any(cell >= vec2i(extent))) { continue; }
    let guide = textureLoad(vsm_receiver_spatial, cell, 0);
    if (guide.z != instance) { continue; }
    let guide_normal = vsm_unpack_normal(guide.y);
    let agreement = abs(dot(normal, guide_normal));
    if (agreement < 0.95) { continue; }
    let representative = vec2u(guide.w & 65535u, guide.w >> 16u);
    // The spatial record stores the representative's exact oriented plane.
    // Native already owns world position: avoid four inverse projections,
    // homogeneous divides and world-position guide loads per full-rate pixel.
    let plane_error = abs(dot(guide_normal, relative_position) + bitcast<f32>(guide.x));
    if (plane_error > tolerance) { continue; }
    let bilinear = mix(vec2f(1.0) - fraction, fraction, vec2f(offset));
    let screen_delta = vec2f(representative) - vec2f(pixel);
    let weight = bilinear.x * bilinear.y * agreement *
      max(0.0, 1.0 - plane_error / tolerance) / (1.0 + dot(screen_delta, screen_delta) * 0.125);
    result += textureLoad(vsm_low_visibility, cell, 0).x * weight;
    total += weight;
  }
  // Unsampled incompatible surfaces stay neutrally lit. No hidden full-rate query.
  if (total <= 1e-6) { return 1.0; }
  return clamp(result / total, 0.0, 1.0);
}
`;
