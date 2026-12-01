import { ATMOSPHERE_RUNTIME_WGSL } from "./atmosphere/runtime.js";
import { CLOUD_TRANSPORT_WGSL, cloudBindingsWgsl } from "./clouds.js";
import { PACKED_CAMERA_TYPE } from "./packed_camera.js";
import { CLOUD_PREFIX_QUERY_WGSL } from "../render/environment/CloudView.js";
import { WEATHER_ENDPOINT_ABI_WGSL, WEATHER_ENDPOINT_FORMAT } from "./weather_endpoint_abi.js";

export const WEATHER_ENDPOINTS_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(0, 8)}
${CLOUD_TRANSPORT_WGSL}
${CLOUD_PREFIX_QUERY_WGSL.replaceAll("@group(1)", "@group(0)")}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${WEATHER_ENDPOINT_ABI_WGSL}
@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var low_l: texture_2d<f32>;
@group(0) @binding(3) var low_t: texture_2d<f32>;
@group(0) @binding(4) var output_endpoint: texture_storage_2d<${WEATHER_ENDPOINT_FORMAT}, write>;
struct EndpointQueue { count: atomic<u32>, reserved: array<u32, 3>, pixels: array<u32>, }
@group(0) @binding(6) var<storage, read_write> queue: EndpointQueue;
@group(0) @binding(7) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(15) var air_t: texture_2d<f32>;
@group(0) @binding(16) var air_s: texture_2d<f32>;
@group(0) @binding(17) var air_h: texture_2d<f32>;
@group(0) @binding(18) var air_sampler: sampler;
fn endpoint_world(pixel: vec2u, size: vec2u, z: f32) -> vec3f {
  let ndc = (vec2f(pixel) + .5) / vec2f(size) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let point = camera.view_projection_matrix_inverse * vec4f(ndc, z, 1.0);
  return point.xyz / point.w;
}
@compute @workgroup_size(8, 8)
fn classify(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  if any(id.xy >= size) { return; }
  let pixel = vec2i(id.xy);
  let z = textureLoad(depth, pixel, 0);
  var transport = cloud_identity();
  if z > 0.0 {
    let point = endpoint_world(id.xy, size, z);
    let maximum = length(point - camera.transform[3].xyz) * cloud_parameters.control.w * 1000.0;
    if fog_camera_prefix_available(maximum) {
      let optics = fog_camera_prefix((vec2f(id.xy) + .5) / vec2f(size), maximum);
      transport = CloudOptics(optics[0], optics[1]);
    } else {
      let distance = maximum * .001;
      // The cloud grid is unjittered; sample it where this jittered pixel looks.
      let jitter_px = camera.projection_matrix[2].xy * vec2f(.5, -.5) * vec2f(size);
      let position = (vec2f(id.xy) + .5 + jitter_px) / f32(cloud_view.size.w) - .5;
      let base = vec2i(floor(position));
      let fraction = fract(position);
      var sum_l = vec3f(0.0);
      var sum_t = vec3f(0.0);
      var weights = 0.0;
      for (var tap = 0u; tap < 4u; tap++) {
        let offset = vec2i(i32(tap & 1u), i32(tap >> 1u));
        let coord = clamp(base + offset, vec2i(0), vec2i(textureDimensions(low_l)) - 1);
        let luminance = textureLoad(low_l, coord, 0);
        let transmission = textureLoad(low_t, coord, 0);
        if transmission.a <= 0.0 { continue; }
        let relative = abs(distance - transmission.a) / max(distance, .01);
        if relative >= .15 { continue; }
        let spatial = select(1.0 - fraction, fraction, offset != vec2i(0));
        let weight = max(.001, spatial.x * spatial.y) / (1.0 + 128.0 * relative * relative);
        let adjusted = cloud_partial(cloud_identity(), CloudOptics(luminance.rgb, transmission.rgb), distance / transmission.a);
        sum_l += adjusted.luminance * weight;
        sum_t += adjusted.transmittance * weight;
        weights += weight;
      }
      if weights > 0.0 {
        transport = CloudOptics(sum_l / weights, sum_t / weights);
      } else {
        let slot = atomicAdd(&queue.count, 1u);
        queue.pixels[slot] = id.y * size.x + id.x;
        return;
      }
    }
  }
  textureStore(output_endpoint, pixel, weather_endpoint_pack(transport.luminance, transport.transmittance));
}
@compute @workgroup_size(1)
fn prepare() {
  let groups = (atomicLoad(&queue.count) + 63u) / 64u;
  indirect[0] = min(groups, 65535u);
  indirect[1] = (groups + 65534u) / 65535u;
  indirect[2] = 1u;
}
@compute @workgroup_size(64)
fn integrate(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot >= atomicLoad(&queue.count) { return; }
  let size = textureDimensions(depth);
  let index = queue.pixels[slot];
  let pixel = vec2u(index % size.x, index / size.x);
  let z = textureLoad(depth, vec2i(pixel), 0);
  let world = endpoint_world(pixel, size, z);
  let optics = cloud_to_depth(pixel, camera.transform[3].xyz, world, air_t, air_s, air_h, air_sampler);
  textureStore(output_endpoint, vec2i(pixel), weather_endpoint_pack(optics.luminance, optics.transmittance));
}
`;
