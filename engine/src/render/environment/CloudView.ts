import { WEATHER_REDUCTION_WGSL, weatherWord } from "../../devtools/WeatherMetrics.js";
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import { CloudTemporal } from "./CloudTemporal.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { CLOUD_TRANSPORT_WGSL, cloudBindingsWgsl } from "../../shaders/clouds.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { cloudEntries, cloudLayoutEntries, type CloudSelection } from "./CloudResources.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

export interface CloudViewProducts {
  readonly luminance: GPUTexture;
  readonly transmission: GPUTexture;
  readonly table: GPUBuffer;
  readonly prefix: GPUBuffer;
  readonly parameters: GPUBuffer;
  readonly queue: GPUBuffer;
  readonly status: GPUBuffer;
  readonly indirect: GPUBuffer;
}
export const CLOUD_PREFIX_QUERY_WGSL = /* wgsl */ `
struct CloudViewParameters { size:vec4u, origin:vec4f }
@group(1) @binding(28) var<uniform> cloud_view:CloudViewParameters;
@group(1) @binding(29) var<storage,read> cloud_page_table:array<u32>;
@group(1) @binding(30) var<storage,read> cloud_prefix:array<vec4u>;
fn cloud_prefix_value(page:u32,node:u32)->CloudOptics {
  let packed=cloud_prefix[page*32u+node];
  let a=unpack2x16float(packed.x);let b=unpack2x16float(packed.y);
  let c=unpack2x16float(packed.z);
  return CloudOptics(vec3f(a,b.x),vec3f(b.y,c));
}
fn cloud_to_depth(pixel:vec2u,origin:vec3f,endpoint:vec3f,
  trans:texture_2d<f32>,scattering:texture_3d<f32>,higher:texture_3d<f32>,s:sampler)->CloudOptics {
  let scale=cloud_parameters.control.w*1000.0;
  let start=cloud_planet(origin,cloud_parameters);
  let delta=(endpoint-origin)*scale;let maximum=length(delta);
  if maximum<=1e-5 { return cloud_identity(); }
  let direction=delta/maximum;
  if fog_camera_prefix_available(maximum) {
    let uv = fog_project(start + delta).xy;
    let optics = fog_camera_prefix(uv, maximum);
    return CloudOptics(optics[0], optics[1]);
  }
  let ray=min(pixel / cloud_view.size.w,cloud_view.size.xy-1u);
  let page=cloud_page_table[ray.y*cloud_view.size.x+ray.x];
  var stored_direction = direction;
  var stored_maximum = 0.0;
  if page < cloud_view.size.z {
    stored_direction = normalize(vec3f(bitcast<f32>(cloud_prefix[page*32u].w),bitcast<f32>(cloud_prefix[page*32u+1u].w),bitcast<f32>(cloud_prefix[page*32u+2u].w)));
    stored_maximum = bitcast<f32>(cloud_prefix[page*32u+3u].w);
  }
  // One heavy fallback call site: duplicate branches multiply driver inlining.
  if page >= cloud_view.size.z || maximum > stored_maximum {
    let intervals=cloud_transport_intervals(start,direction,min(maximum,200000.0));
    if intervals.count==0u { return cloud_air(start,start+delta,trans,scattering,higher,s); }
    return cloud_segment(start,direction,maximum,trans,scattering,higher,s);
  }
  let full_intervals=cloud_transport_intervals(start,stored_direction,stored_maximum);
  // Monotonic checkpoint distances: locate the same first >= endpoint as the
  // former linear scan, then read only its two optical endpoints. No profile,
  // interpolation or overflow semantics change; valid pages need no second
  // support query along the fragment ray.
  var low=0u;var high=32u;
  loop {
    if low>=high {break;}
    let middle=(low+high)/2u;
    if cloud_checkpoint_distance(full_intervals,middle)<maximum {low=middle+1u;}
    else {high=middle;}
  }
  var previous=cloud_identity();var previous_depth=0.0;
  if low>0u {previous=cloud_prefix_value(page,low-1u);previous_depth=cloud_checkpoint_distance(full_intervals,low-1u);}
  if low<32u {
    let distance=cloud_checkpoint_distance(full_intervals,low);
    let value=cloud_prefix_value(page,low);
    let midpoint=.5*(previous_depth+distance);
    let h=length(start+stored_direction*midpoint)-6360000.0;
    var in_cloud=false;
    for(var layer=0u;layer<3u;layer++){in_cloud=in_cloud||(h>=cloud_parameters.layers[layer].x&&h<=cloud_parameters.layers[layer].y);}
    if !in_cloud && !fog_enabled() {return cloud_compose(previous,cloud_air(start+stored_direction*previous_depth,start+stored_direction*maximum,trans,scattering,higher,s));}
    return cloud_partial(previous,value,clamp((maximum-previous_depth)/max(distance-previous_depth,1e-5),0.0,1.0));
  }
  return cloud_compose(previous,cloud_air(start+stored_direction*previous_depth,start+stored_direction*maximum,trans,scattering,higher,s));
}
`;

export const CLOUD_VARIANCE_CLIP_WGSL = /* wgsl */ `
// Scoped port: Takram three-geospatial b012ad06, MIT, varianceClipping.glsl.
// Preserve moment variance and ray/AABB clipping; L and RGB T are separate
// optical signals. Current samples come from the dense logical phase lattice.
fn cloud_clip_aabb(history: vec3f, low: vec3f, high: vec3f) -> vec3f {
  let center = .5 * (high + low);
  let extent = .5 * (high - low) + vec3f(1e-7);
  let delta = history - center;
  let unit = abs(delta / extent);
  let scale = max(1.0, max(unit.x, max(unit.y, unit.z)));
  return center + delta / scale;
}
`;

/** View-owned sparse optical scratch. Four-phase rays and current demand are computed; bounded complete
 * ray pages are allocated from GPU demand and shared with transparent shading.
 * A miss evaluates the identical transport kernel, never substitutes a sky
 * endpoint or truncates a ray. Resource roles change only on submitted frames. */
export class CloudView {
  private products: CloudViewProducts | null = null;
  private readonly temporal: CloudTemporal;
  private resolved: readonly [GPUTexture, GPUTexture] | null = null;
  get luminance(): GPUTexture {
    if (!this.resolved) throw new Error("Cloud reconstruction is not encoded");
    return this.resolved[0];
  }
  get transmission(): GPUTexture {
    if (!this.resolved) throw new Error("Cloud reconstruction is not encoded");
    return this.resolved[1];
  }
  private readonly stages = new Map<string, PreparedComputePipeline>();
  private readonly clear: PreparedComputePipeline;
  private diagnosticSource = "";
  private readonly diagnosticStages = new Map<string, PreparedComputePipeline>();
  private stopped = false;
  private lastFence: Promise<unknown> = Promise.resolve();
  get evidence() {
    const p = this.products;
    return p
      ? {
          width: p.luminance.width,
          height: p.luminance.height,
          currentBytes: p.luminance.width * p.luminance.height * 16,
          prefixBytes: p.prefix.size,
          tableBytes: p.table.size,
          historyBytes: p.luminance.width * p.luminance.height * 34,
          schedulingBytes: p.queue.size + p.status.size + p.indirect.size
        }
      : null;
  }
  constructor(private readonly device: GPUDevice) {
    this.temporal = new CloudTemporal(device);
    const source = `${ATMOSPHERE_RUNTIME_WGSL}\n${cloudBindingsWgsl(0, 0).replace("@binding(6) var cloud_irradiance", "@binding(17) var cloud_irradiance")}\n${CLOUD_TRANSPORT_WGSL}\n${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(6) var<uniform> camera:CommandEncoder;
@group(0) @binding(7) var air_t:texture_2d<f32>;
@group(0) @binding(8) var air_s:texture_3d<f32>;
@group(0) @binding(9) var air_h:texture_3d<f32>;
@group(0) @binding(10) var air_sampler:sampler;
@group(0) @binding(11) var depth:texture_depth_2d;
@group(0) @binding(12) var output_l:texture_storage_2d<rgba16float,write>;
@group(0) @binding(13) var output_t:texture_storage_2d<rgba16float,write>;
@group(0) @binding(14) var<storage,read_write> pages:array<atomic<u32>>;
@group(0) @binding(15) var<storage,read_write> prefix:array<vec4u>;
struct View { size:vec4u, origin:vec4f }
@group(0) @binding(18) var<uniform> previous: CommandEncoder;
@group(0) @binding(19) var<uniform> settings: vec4f;
@group(0) @binding(20) var previous_l: texture_2d<f32>;
@group(0) @binding(21) var previous_t: texture_2d<f32>;
struct Queue { count: atomic<u32>, initial_count: u32, reserved: vec2u, items: array<u32> }
@group(0) @binding(22) var<storage, read_write> queue: Queue;
@group(0) @binding(23) var<storage, read_write> status: array<vec2u>;
@group(0) @binding(24) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(25) var resolved_l: texture_storage_2d<rgba16float, write>;
@group(0) @binding(26) var resolved_t: texture_storage_2d<rgba16float, write>;
@group(0) @binding(29) var previous_age: texture_2d<u32>;
@group(0) @binding(32) var output_age: texture_storage_2d<r8uint, write>;
@group(0) @binding(27) var current_l: texture_2d<f32>;
@group(0) @binding(28) var current_t: texture_2d<f32>;
@group(0) @binding(16) var<uniform> view:View;
fn cloud_pixel_center(pixel: vec2u) -> vec2f {
  let begin = pixel * 4u;
  return vec2f(begin) + .5 * vec2f(min(vec2u(4u), textureDimensions(depth) - begin));
}
fn ray(pixel: vec2u) -> vec3f {
  let uv = cloud_pixel_center(pixel) / vec2f(textureDimensions(depth));
  let point = camera.view_projection_matrix_inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 1.0, 1.0);
  return normalize(point.xyz / point.w - camera.transform[3].xyz);
}
fn integrate_pixel(pixel: vec2u) {
  let id = vec3u(pixel, 0u);
  let origin=cloud_planet(camera.transform[3].xyz,cloud_parameters);
  let direction=ray(id.xy);
  let ground=cloud_sphere(origin,direction,6360000.0);
  var maximum=select(200000.0,min(200000.0,ground.x),ground.x>0.0);
  let full_pixel=min(vec2u(cloud_pixel_center(id.xy)),textureDimensions(depth)-1u);
  let z=textureLoad(depth,vec2i(full_pixel),0);
  var endpoint_distance=0.0;
  if z>0.0 {
    let uv=cloud_pixel_center(id.xy) / vec2f(textureDimensions(depth));
    let endpoint=camera.view_projection_matrix_inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0),z,1.0);
    endpoint_distance=length(endpoint.xyz/endpoint.w-camera.transform[3].xyz)*(cloud_parameters.control.w*1000.0);
    maximum=min(maximum,endpoint_distance);
  }
  let intervals=cloud_transport_intervals(origin,direction,maximum);
  let index=id.y*view.size.x+id.x;
  var page=0xffffffffu;
  // Only rays crossing clouds can consume a complete depth page. The demand
  // flag is written by the final transparent receiver pass before this kernel.
  let requested_world=bitcast<f32>(atomicLoad(&pages[index]));
  if requested_world > 0.0 && intervals.count>0u && requested_world*(cloud_parameters.control.w*1000.0)>=intervals.ranges[0].x {
    page=0xfffffffeu;
    let allocation=atomicAdd(&pages[view.size.x*view.size.y],1u);
    if allocation<view.size.z { page=allocation; }
  }
  atomicStore(&pages[index],page);
  var state = cloud_ray_state(direction);
  var result = cloud_identity();
  var previous_distance = 0.0;
  if page == 0xffffffffu && fog_enabled() {
    let h = fog_header();
    let prefix_end = min(maximum, h.domain.y);
    let cloud_support = cloud_intervals(origin, direction, prefix_end, cloud_parameters);
    if cloud_support.count == 0u && fog_camera_prefix_available(prefix_end) {
      let optical = fog_camera_prefix(cloud_pixel_center(id.xy) / vec2f(textureDimensions(depth)), prefix_end);
      result = CloudOptics(optical[0], optical[1]);
      previous_distance = prefix_end;
      state.optics = result;
      let representative = fog_camera_prefix_depth(cloud_pixel_center(id.xy) / vec2f(textureDimensions(depth)), prefix_end);
      state.weighted_depth = representative.x;
      state.depth_weight = representative.y;
    }
  }
  let checkpoint_count = select(1u, 32u, page < view.size.z);
  // Prefix consumers only request the farthest transparent endpoint. Do not
  // force full-detail prefix work through distant clouds to shade a near pane.
  // Continue the same ray/state to the opaque/background endpoint afterwards.
  let prefix_maximum = min(maximum, requested_world * (cloud_parameters.control.w * 1000.0));
  var prefix_intervals = intervals;
  if checkpoint_count == 32u { prefix_intervals = cloud_transport_intervals(origin, direction, prefix_maximum); }
  for (var node = 0u; node < checkpoint_count + select(0u, 1u, checkpoint_count == 32u); node++) {
    let prefix_node = checkpoint_count == 32u && node < 32u;
    let support_end = select(0.0, intervals.ranges[max(1u, intervals.count) - 1u].y, intervals.count > 0u);
    var distance = support_end;
    if prefix_node { distance = cloud_checkpoint_distance(prefix_intervals, node); }
    if distance > previous_distance && any(result.transmittance > vec3f(.001)) {
      var cursor = previous_distance;
      for (var span = 0u; span < intervals.count; span++) {
        let range = intervals.ranges[span];
        let begin = max(cursor, range.x);
        let end = min(distance, range.y);
        if end <= begin { continue; }
        if begin > cursor {
          result = cloud_compose(result, cloud_air(origin + direction * cursor, origin + direction * begin, air_t, air_s, air_h, air_sampler));
        }
        state.optics = result;
        cloud_advance_limit(&state, origin, direction, begin, end, range.y,
          max(50.0, intervals.length / 494.0), select(2.0 / f32(view.size.x), 0.0, prefix_node), air_t, air_s, air_h, air_sampler);
        result = state.optics;
        cursor = end;
        if all(result.transmittance <= vec3f(.001)) { break; }
      }
      if cursor < distance && any(result.transmittance > vec3f(.001)) {
        result = cloud_compose(result, cloud_air(origin + direction * cursor, origin + direction * distance, air_t, air_s, air_h, air_sampler));
      }
    }
    if prefix_node {
      prefix[page * 32u + node] = vec4u(pack2x16float(result.luminance.xy),
        pack2x16float(vec2f(result.luminance.z, result.transmittance.x)),
        pack2x16float(result.transmittance.yz), bitcast<u32>(direction[min(node, 2u)]));
    }
    previous_distance = distance;
  }
  if checkpoint_count == 32u { prefix[page * 32u + 3u].w = bitcast<u32>(prefix_maximum); }
  if any(result.transmittance > vec3f(.001)) {
    // A ray terminated by the physical planet has no sky beyond its endpoint.
    // Sampling a sky tail from the rounded surface point can also select the
    // opposite LUT horizon branch and create a bright tangent ring.
    if z == 0.0 && cloud_parameters.reserved.x > 0.0 && !(ground.x > 0.0 && ground.x <= 200000.0) {
      let tail = atmosphere_sky_transport((origin + direction * previous_distance) * .001, direction, cloud_parameters.sun_scattering.xyz, air_t, air_s, air_h, air_sampler);
      result = cloud_compose(result, CloudOptics(tail.luminance, tail.transmittance));
    } else if previous_distance < maximum {
      result = cloud_compose(result, cloud_air(origin + direction * previous_distance, origin + direction * maximum, air_t, air_s, air_h, air_sampler));
    }
  }
  let representative = select(select(200.0, 199.0, state.cloud_hit), min(199.0, .001 * state.weighted_depth / max(state.depth_weight, 1e-20)), state.depth_weight > 1e-6);
  // Cloud identity is a separate flag: near fog has its own positive depth
  // but must never inherit cloud wind advection.
  status[index].x = (status[index].x & 1u) | select(0u, 128u, state.cloud_hit) | select(0u, 64u, page != 0xffffffffu);
  textureStore(output_l,vec2i(id.xy),vec4f(result.luminance,representative));
  textureStore(output_t,vec2i(id.xy),vec4f(result.transmittance,endpoint_distance*.001));
}
fn enqueue(index: u32) {
  let slot = atomicAdd(&queue.count, 1u);
  queue.items[slot] = index;
}
fn endpoint(pixel: vec2u) -> f32 {
  let full_pixel = min(vec2u(cloud_pixel_center(pixel)), textureDimensions(depth) - 1u);
  let z = textureLoad(depth, vec2i(full_pixel), 0);
  if z == 0.0 { return 0.0; }
  let uv = cloud_pixel_center(pixel) / vec2f(textureDimensions(depth));
  let p = camera.view_projection_matrix_inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  return length(p.xyz / p.w - camera.transform[3].xyz) * cloud_parameters.control.w;
}
@compute @workgroup_size(8,8) fn classify(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= view.size.xy) { return; }
  let index = id.y * view.size.x + id.x;
  let current_endpoint = endpoint(id.xy);
  var history_index = 0xffffffffu;
  if settings.x > 0.0 {
    var estimate = textureLoad(previous_l, vec2i(id.xy), 0).a;
    var estimate_flags = textureLoad(previous_age, vec2i(id.xy), 0).x;
    for (var iteration = 0u; iteration < 2u; iteration++) {
      let candidate = camera.transform[3].xyz + ray(id.xy) * estimate / cloud_parameters.control.w;
      let candidate_wind = vec3f(cloud_parameters.wind.x, 0.0, cloud_parameters.wind.y) * settings.y * select(0.0, 1.0, (estimate_flags & 128u) != 0u) / (cloud_parameters.control.w * 1000.0);
      let projected = previous.view_projection_matrix * vec4f(candidate - candidate_wind, 1.0);
      let projected_uv = projected.xy / projected.w * vec2f(.5, -.5) + .5;
      if !(projected.w > 0.0) || any(projected_uv != projected_uv) || any(projected_uv < vec2f(0.0)) || any(projected_uv >= vec2f(1.0)) { break; }
      let coordinate = vec2i(min(vec2u(projected_uv * vec2f(view.size.xy)), view.size.xy - 1u));
      let depth = textureLoad(previous_l, coordinate, 0).a;
      if !(depth > 0.0) { break; }
      let direction = ray(id.xy);
      let offset = camera.transform[3].xyz - previous.transform[3].xyz - candidate_wind;
      let projection = dot(offset, direction);
      let radius = depth / cloud_parameters.control.w;
      let discriminant = projection * projection - dot(offset, offset) + radius * radius;
      if discriminant <= 0.0 { break; }
      estimate = (-projection + sqrt(discriminant)) * cloud_parameters.control.w;
      estimate_flags = textureLoad(previous_age, coordinate, 0).x;
    }
    let world = camera.transform[3].xyz + ray(id.xy) * estimate / cloud_parameters.control.w;
    let cloud_hit = (estimate_flags & 128u) != 0u;
    let wind = vec3f(cloud_parameters.wind.x, 0.0, cloud_parameters.wind.y) * settings.y * select(0.0, 1.0, cloud_hit) / (cloud_parameters.control.w * 1000.0);
    let old = previous.view_projection_matrix * vec4f(world - wind, 1.0);
    let uv = old.xy / old.w * vec2f(.5, -.5) + .5;
    if old.w > 0.0 && all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0)) {
      let coord = min(vec2u(uv * vec2f(view.size.xy)), view.size.xy - 1u);
      let old_l = textureLoad(previous_l, vec2i(coord), 0);
      let old_t = textureLoad(previous_t, vec2i(coord), 0);
      let distance = length(world - wind - previous.transform[3].xyz) * cloud_parameters.control.w;
      let same_endpoint = (current_endpoint == 0.0 && old_t.a == 0.0) ||
        (current_endpoint > 0.0 && old_t.a > 0.0 && abs(current_endpoint - old_t.a) < max(.01, current_endpoint * .01));
      if (textureLoad(previous_age, vec2i(coord), 0).x & 3u) < 3u && (textureLoad(previous_age, vec2i(coord), 0).x & 64u) == 0u && estimate > 0.0 && old_l.a > 0.0 && same_endpoint && abs(old_l.a - distance) < max(.1, distance * .02) { history_index = coord.y * view.size.x + coord.x; }
    }
  }
  let demand = bitcast<f32>(atomicLoad(&pages[index])) * cloud_parameters.control.w * 1000.0;
  var current_demand = false;
  if demand > 0.0 {
    let origin = cloud_planet(camera.transform[3].xyz, cloud_parameters);
    let spans = cloud_transport_intervals(origin, ray(id.xy), demand);
    current_demand = spans.count > 0u;
  }
  let phase = (id.x & 1u) | ((id.y & 1u) << 1u);
  let low_resolution_motion = view.size.x < 128u &&
    (abs(settings.y) * length(cloud_parameters.wind.xy) > .001 ||
      length(camera.transform[3].xyz - previous.transform[3].xyz) > .00001 ||
      length(camera.transform[2].xyz - previous.transform[2].xyz) > .000001);
  // Near media uses the current shared incident grid. Ordinary camera motion
  // qualifies each history projection rather than refreshing every far ray.
  let fog_camera_motion = false;
  let refresh = fog_camera_motion || phase == u32(settings.z) || history_index == 0xffffffffu || current_demand || low_resolution_motion;
  status[index] = vec2u(select(0u, 1u, refresh), history_index);
  if refresh { enqueue(index); } else { atomicStore(&pages[index], 0xffffffffu); }
}
@compute @workgroup_size(1) fn prepare_queue() {
  let groups = (atomicLoad(&queue.count) + 63u) / 64u;
  if queue.initial_count == 0u { queue.initial_count = atomicLoad(&queue.count); }
  indirect[0] = min(groups, 65535u);
  indirect[1] = (groups + 65534u) / 65535u;
  indirect[2] = 1u;
}
@compute @workgroup_size(64) fn integrate(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot >= atomicLoad(&queue.count) { return; }
  let index = queue.items[slot];
  integrate_pixel(vec2u(index % view.size.x, index / view.size.x));
}
${CLOUD_VARIANCE_CLIP_WGSL}
fn cloud_age(index: u32) -> u32 {
  return status[index].x & 192u;
}
fn cloud_same_endpoint(a: f32, b: f32) -> bool {
  return (a == 0.0 && b == 0.0) || (a > 0.0 && b > 0.0 && abs(a - b) < max(.01, a * .01));
}
@compute @workgroup_size(8,8) fn reconstruct(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= view.size.xy) { return; }
  let index = id.y * view.size.x + id.x;
  let pixel = vec2i(id.xy);
  if (status[index].x & 1u) == 1u {
    let current = textureLoad(current_l, pixel, 0);
    textureStore(output_age, pixel, vec4u(cloud_age(index)));
    textureStore(resolved_l, pixel, current);
    textureStore(resolved_t, pixel, textureLoad(current_t, pixel, 0));
    return;
  }
  let history_index = status[index].y;
  let at = vec2i(i32(history_index % view.size.x), i32(history_index / view.size.x));
  let nearest_l = textureLoad(previous_l, at, 0);
  let nearest_t = textureLoad(previous_t, at, 0);
  let distance = endpoint(id.xy);
  var sum_l = vec3f(0.0); var sum_t = vec3f(0.0);
  var moment_l = vec3f(0.0); var moment_t = vec3f(0.0);
  var low_l = vec3f(1e30); var high_l = vec3f(-1e30);
  var low_t = vec3f(1e30); var high_t = vec3f(-1e30);
  var current_l_sum = vec3f(0.0); var current_t_sum = vec3f(0.0);
  var current_depth = 0.0; var weight_sum = 0.0;
  var support = 0u;
  let phase_offset = vec2i(i32(u32(settings.z) & 1u), i32(u32(settings.z) >> 1u));
  let block = pixel / 2;
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
    let coord = (block + vec2i(x, y)) * 2 + phase_offset;
    if any(coord < vec2i(0)) || any(coord >= vec2i(view.size.xy)) { continue; }
    let neighbor = u32(coord.y) * view.size.x + u32(coord.x);
    if (status[neighbor].x & 1u) != 1u { continue; }
    let l = textureLoad(current_l, coord, 0);
    let t = textureLoad(current_t, coord, 0);
    if l.a < 0.0 || !cloud_same_endpoint(distance, t.a) { continue; }
    let offset = vec2f(coord - pixel);
    let weight = 1.0 / (1.0 + dot(offset, offset));
    sum_l += l.rgb; sum_t += t.rgb;
    moment_l += l.rgb * l.rgb; moment_t += t.rgb * t.rgb;
    current_l_sum += weight * l.rgb; current_t_sum += weight * t.rgb;
    current_depth += weight * l.a; weight_sum += weight;
    low_l = min(low_l, l.rgb); high_l = max(high_l, l.rgb);
    low_t = min(low_t, t.rgb); high_t = max(high_t, t.rgb);
    support++;
  }}
  let rejected = support == 0u;
  // Diagnostic anchor: current lattice support.
  if rejected {
    enqueue(index);
    return;
  }
  let current_l_value = current_l_sum / weight_sum;
  let current_t_value = current_t_sum / weight_sum;
  let mean_l = sum_l / f32(support); let mean_t = sum_t / f32(support);
  let sigma_l = sqrt(max(moment_l / f32(support) - mean_l * mean_l, vec3f(0.0)));
  let sigma_t = sqrt(max(moment_t / f32(support) - mean_t * mean_t, vec3f(0.0)));
  // History bilinear taps are individually qualified; never interpolate opaque
  // endpoint metadata or a prefix-demand marker across a disocclusion.
  let previous_flags = textureLoad(previous_age, at, 0).x;
  let cloud_hit = (previous_flags & 128u) != 0u;
  let wind = vec3f(cloud_parameters.wind.x, 0.0, cloud_parameters.wind.y) * settings.y * select(0.0, 1.0, cloud_hit) / (cloud_parameters.control.w * 1000.0);
  let current_ray = ray(id.xy);
  let camera_offset = camera.transform[3].xyz - previous.transform[3].xyz - wind;
  let camera_projection = dot(camera_offset, current_ray);
  let history_radius = nearest_l.a / cloud_parameters.control.w;
  let history_discriminant = camera_projection * camera_projection - dot(camera_offset, camera_offset) + history_radius * history_radius;
  if history_discriminant <= 0.0 { enqueue(index); return; }
  let estimate = -camera_projection + sqrt(history_discriminant);
  let world = camera.transform[3].xyz + current_ray * estimate;
  let old = previous.view_projection_matrix * vec4f(world - wind, 1.0);
  let uv = old.xy / old.w * vec2f(.5, -.5) + .5;
  let position = uv * vec2f(view.size.xy) - .5;
  let base = vec2i(floor(position)); let fraction = fract(position);
  var history_l = vec3f(0.0); var history_t = vec3f(0.0); var history_weight = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let coord = base + vec2i(i32(tap & 1u), i32(tap >> 1u));
    if any(coord < vec2i(0)) || any(coord >= vec2i(view.size.xy)) { continue; }
    let flags = textureLoad(previous_age, coord, 0).x;
    let l = textureLoad(previous_l, coord, 0); let t = textureLoad(previous_t, coord, 0);
    if (flags & 3u) >= 3u || l.a <= 0.0 || !cloud_same_endpoint(distance, t.a) || (flags & 128u) != (previous_flags & 128u) { continue; }
    let weight = select(1.0 - fraction.x, fraction.x, (tap & 1u) != 0u) * select(1.0 - fraction.y, fraction.y, (tap >> 1u) != 0u);
    history_l += weight * l.rgb; history_t += weight * t.rgb; history_weight += weight;
  }
  if history_weight > 1e-5 {
    history_l /= history_weight; history_t /= history_weight;
  } else {
    history_l = nearest_l.rgb; history_t = nearest_t.rgb;
  }
  let motion = length(uv * vec2f(view.size.xy) - vec2f(id.xy) - .5);
  let contrast = max(max(high_t.x - low_t.x, high_t.y - low_t.y), high_t.z - low_t.z);
  // A representative depth cannot resolve motion parallax through a broad
  // cloud boundary. Current work is required only where both are present.
  let camera_translation = length(camera.transform[3].xyz - previous.transform[3].xyz);
  let camera_rotation = length(camera.transform[2].xyz - previous.transform[2].xyz);
  let medium_motion = cloud_hit && abs(settings.y) * length(cloud_parameters.wind.xy) > .001;
  let physical_motion = camera_translation > .00001 || camera_rotation > .000001 || medium_motion;
  if contrast > .025 && motion > .025 && physical_motion {
    // Diagnostic anchor: parallax uncertainty repair.
    enqueue(index);
    return;
  }
  let clipped_l = cloud_clip_aabb(history_l, max(low_l, mean_l - sigma_l), min(high_l, mean_l + sigma_l));
  let clipped_t = cloud_clip_aabb(history_t, max(low_t, mean_t - sigma_t), min(high_t, mean_t + sigma_t));
  let stable_weight = .05 * (1.0 - smoothstep(.01, .05, contrast));
  let current_weight = clamp(stable_weight + motion * .05, 0.0, 1.0);
  // Diagnostic anchor: history clipping.
  // Limit temporal innovation in a broad current neighborhood. Hard geometric
  // failures were classified current; a valid high-contrast cloud edge must not
  // be pulled to the block mean in one update. Four phases still refresh it.
  let constrained_l = history_l + clamp(clipped_l - history_l, -vec3f(.001), vec3f(.001));
  let constrained_t = history_t + clamp(clipped_t - history_t, -vec3f(.002), vec3f(.002));
  let result_l = max(mix(constrained_l, current_l_value, current_weight), vec3f(0.0));
  let result_t = clamp(mix(constrained_t, current_t_value, current_weight), vec3f(0.0), vec3f(1.0));
  if !all(abs(result_l) < vec3f(3e38)) || !all(abs(result_t) < vec3f(3e38)) {
    // Diagnostic anchor: invalid reconstruction.
    enqueue(index);
    return;
  }
  textureStore(output_age, pixel, vec4u(((previous_flags & 3u) + 1u) | (previous_flags & 128u)));
  textureStore(resolved_l, pixel, vec4f(result_l, mix(nearest_l.a, current_depth / weight_sum, current_weight)));
  textureStore(resolved_t, pixel, vec4f(result_t, distance));
}
@compute @workgroup_size(64) fn repair_finish(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot >= atomicLoad(&queue.count) { return; }
  let index = queue.items[slot]; let pixel = vec2i(i32(index % view.size.x), i32(index / view.size.x));
  textureStore(output_age, pixel, vec4u(cloud_age(index)));
    textureStore(resolved_l, pixel, textureLoad(current_l, pixel, 0));
  textureStore(resolved_t, pixel, textureLoad(current_t, pixel, 0));
}`;
    const module = device.createShaderModule({ label: "Cloud/production", code: source });
    for (const entryPoint of ["classify", "prepare_queue", "integrate", "reconstruct", "repair_finish"]) {
      this.stages.set(
        entryPoint,
        new PreparedComputePipeline(device, {
          layout: "auto",
          label: `Cloud/${entryPoint}`,
          compute: { entryPoint, module }
        })
      );
    }
    // Diagnostic-only replacements have stable semantic anchors. Normal shaders
    // contain no counters; every workgroup, including idle lanes, reduces once.
    let diagnostic =
      source +
      WEATHER_REDUCTION_WGSL +
      `
var<private> ray_work: vec4u;
var<private> ray_extra: array<vec4u, 2>;
var<private> classify_work: array<vec4u, 3>;
var<private> repair_work: array<vec4u, 2>;
var<private> temporal_work: array<vec4u, 2>;
var<private> parallax_work: vec4u;
`;
    const instrument = (anchor: string, replacement: string, all = false) => {
      if (!diagnostic.includes(anchor)) {
        throw new Error(`Cloud diagnostic anchor missing: ${anchor}`);
      }
      diagnostic = all ? diagnostic.replaceAll(anchor, replacement) : diagnostic.replace(anchor, replacement);
    };
    instrument(
      "  let distance = max(high - low, 1e-5);",
      "  ray_work.y++;\n  let distance = max(high - low, 1e-5);"
    );
    instrument("  let b = atmosphere_sample", "  ray_extra[1].z++;\n  let b = atmosphere_sample");
    instrument("    a = atmosphere_sample", "    ray_extra[1].z++;\n    a = atmosphere_sample");
    instrument(
      "      // Diagnostic anchor: one density cell, independent of optical splits.",
      "      ray_work.x++;"
    );
    instrument(
      "      // Diagnostic anchor: strictly zero cells; never discard small nonzero tau.",
      "      ray_extra[0].y++;"
    );
    instrument("      // Diagnostic anchor: clear run flush.", "      ray_extra[0].z++;", true);
    instrument("    // Diagnostic anchor: clear run flush.", "    ray_extra[0].z++;", true);
    instrument(
      "  // Diagnostic anchor: every attempted candidate includes both endpoints.",
      "    ray_extra[0].w++;"
    );
    instrument(
      "  // Diagnostic anchor: accepted macro; unconverged leaves remain explicit.",
      "    ray_extra[1].x++; ray_extra[1].y += select(0u, 1u, needs_refinement);"
    );
    instrument(
      "        // Diagnostic anchor: one cloud source per nonempty density cell.",
      "        ray_work.z++; ray_extra[1].w += 2u + select(0u, 3u, (*state).cell_lod < .5);"
    );
    instrument("    // Diagnostic anchor: joint optical substep.", "    ray_extra[0].x++;");
    instrument(
      "  let intervals=cloud_transport_intervals(origin,direction,maximum);",
      "  let intervals=cloud_transport_intervals(origin,direction,maximum);\n  ray_work.w += select(0u, 1u, intervals.count == 0u);"
    );
    instrument(
      "@compute @workgroup_size(8,8) fn classify(@builtin(global_invocation_id) id: vec3u)",
      "fn classify_pixel(id: vec3u)"
    );
    instrument(
      "  var history_index = 0xffffffffu;",
      "  var history_index = 0xffffffffu;\n  var reason = select(1u, 2u, settings.x > 0.0);"
    );
    instrument("    var estimate = textureLoad", "    reason = 3u;\n    var estimate = textureLoad");
    instrument(
      "      if (textureLoad(previous_age, vec2i(coord), 0).x & 3u) < 3u",
      "      reason = select(select(6u, 5u, !same_endpoint), 4u, (textureLoad(previous_age, vec2i(coord), 0).x & 3u) >= 3u);\n      if (textureLoad(previous_age, vec2i(coord), 0).x & 3u) < 3u"
    );
    instrument(
      "  let demand = bitcast<f32>",
      "  if history_index != 0xffffffffu { reason = 0u; }\n  classify_work[reason / 4u][reason % 4u] = 1u;\n  let demand = bitcast<f32>"
    );
    instrument(
      "  let refresh = fog_camera_motion || phase ==",
      "  classify_work[1].w = select(0u, 1u, phase == u32(settings.z));\n  classify_work[2].x = select(0u, 1u, current_demand);\n  let refresh = fog_camera_motion || phase =="
    );
    instrument(
      "@compute @workgroup_size(8,8) fn reconstruct(@builtin(global_invocation_id) id: vec3u)",
      "fn reconstruct_pixel(id: vec3u)"
    );
    instrument(
      "  // Diagnostic anchor: current lattice support.",
      "  temporal_work[0].x = support; temporal_work[0].y = 1u; temporal_work[0].z = select(0u, 1u, support < 3u);"
    );
    instrument(
      "  // Diagnostic anchor: history clipping.",
      "  temporal_work[1].x = select(0u, 1u, any(abs(clipped_l - history_l) > vec3f(1e-6))); temporal_work[1].y = select(0u, 1u, any(abs(clipped_t - history_t) > vec3f(1e-6))); temporal_work[1].z = select(0u, 1u, cloud_hit); temporal_work[1].w = select(0u, 1u, !cloud_hit);"
    );
    instrument(
      "    // Diagnostic anchor: parallax uncertainty repair.",
      "    repair_work[0].y = 1u; parallax_work.x = 1u;"
    );
    instrument(
      "    // Diagnostic anchor: invalid reconstruction.",
      "    temporal_work[0].w = 1u; repair_work[1].x = 1u;"
    );
    instrument("  if rejected {", "  if rejected {\n    repair_work[0].x = 1u;");
    diagnostic = diagnostic.replace(
      "@compute @workgroup_size(1) fn prepare_queue()",
      "fn prepare_queue_body()"
    );
    diagnostic += `
@compute @workgroup_size(1)
fn initial_arguments_diagnostic() {
  prepare_queue_body();
  atomicAdd(&weather_stats[${weatherWord("initialRays")}], atomicLoad(&queue.count));
}
@compute @workgroup_size(1)
fn repair_arguments_diagnostic() {
  prepare_queue_body();
  atomicAdd(&weather_stats[${weatherWord("repairRays")}], atomicLoad(&queue.count));
  atomicAdd(&weather_stats[${weatherWord("prefixAllocated")}], atomicLoad(&pages[view.size.x * view.size.y]));
}

@compute @workgroup_size(8, 8)
fn classify_diagnostic(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  classify_pixel(id);
  weather_publish(lane, ${weatherWord("historyAccepted")}u, classify_work[0]);
  weather_publish(lane, ${weatherWord("ageRejected")}u, classify_work[1]);
  weather_publish(lane, ${weatherWord("demandRefresh")}u, classify_work[2]);
}
@compute @workgroup_size(8, 8)
fn reconstruct_diagnostic(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  reconstruct_pixel(id);
  weather_publish(lane, ${weatherWord("repairNoSupport")}u, repair_work[0]);
  weather_publish(lane, ${weatherWord("repairTransmissionOutside")}u, repair_work[1]);
  weather_publish(lane, ${weatherWord("currentSupportSamples")}u, temporal_work[0]);
  weather_publish(lane, ${weatherWord("luminanceClipped")}u, temporal_work[1]);
  weather_publish(lane, ${weatherWord("parallaxRepair")}u, parallax_work);
}
@compute @workgroup_size(64)
fn integrate_diagnostic(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot < atomicLoad(&queue.count) {
    let index = queue.items[slot];
    integrate_pixel(vec2u(index % view.size.x, index / view.size.x));
  }
  weather_publish(lane, ${weatherWord("initialSteps")}u, ray_work);
  weather_publish(lane, ${weatherWord("initialOpticalSteps")}u, ray_extra[0]);
  weather_publish(lane, ${weatherWord("initialAirMacros")}u, ray_extra[1]);
}
@compute @workgroup_size(64)
fn integrate_repair_diagnostic(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot < atomicLoad(&queue.count) {
    let index = queue.items[slot];
    integrate_pixel(vec2u(index % view.size.x, index / view.size.x));
  }
  weather_publish(lane, ${weatherWord("repairSteps")}u, ray_work);
  weather_publish(lane, ${weatherWord("repairOpticalSteps")}u, ray_extra[0]);
  weather_publish(lane, ${weatherWord("repairAirMacros")}u, ray_extra[1]);
}
`;
    this.diagnosticSource = diagnostic;
    const clearLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 4, buffer: { type: "storage" } }]
    });
    this.clear = new PreparedComputePipeline(device, {
      layout: device.createPipelineLayout({ bindGroupLayouts: [clearLayout] }),
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage,read_write> pages:array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id:vec3u) {
 let index=id.x+id.y*65535u*256u;
 if index<arrayLength(&pages) { pages[index]=0u; }
}`
        })
      }
    });
  }
  private createDiagnostics(): void {
    if (this.diagnosticStages.size) {
      return;
    }
    const device = this.device;
    const diagnostic = this.diagnosticSource;
    const diagnosticModule = device.createShaderModule({ label: "Cloud/diagnostic", code: diagnostic });
    for (const [name, entryPoint] of [
      ["classify", "classify_diagnostic"],
      ["reconstruct", "reconstruct_diagnostic"],
      ["integrate", "integrate_diagnostic"],
      ["integrate_repair", "integrate_repair_diagnostic"],
      ["prepare_queue", "initial_arguments_diagnostic"],
      ["prepare_repair", "repair_arguments_diagnostic"]
    ]) {
      this.diagnosticStages.set(
        name!,
        new PreparedComputePipeline(device, {
          layout: "auto",
          label: `Cloud/${name} diagnostic`,
          compute: { entryPoint: entryPoint!, module: diagnosticModule }
        })
      );
    }
  }
  async prepare(diagnostics = false): Promise<void> {
    if (diagnostics) {
      this.createDiagnostics();
    }
    const stages = diagnostics
      ? [...this.stages.values(), ...this.diagnosticStages.values()]
      : [...this.stages.values()];
    await Promise.all(stages.map((stage) => stage.prepare()));
    await this.clear.prepare();
  }
  allocate(
    width: number,
    height: number,
    hasTransparency: boolean,
    prefixBudgetBytes = 16 * 1024 * 1024
  ): CloudViewProducts {
    const w = Math.ceil(width / 4),
      h = Math.ceil(height / 4),
      budget = hasTransparency ? Math.min(prefixBudgetBytes, w * h * 512) : 512;
    const existing = this.products;
    if (
      existing &&
      existing.luminance.width === w &&
      existing.luminance.height === h &&
      existing.prefix.size === budget
    )
      return existing;
    if (existing) this.release(this.lastFence);
    if (
      budget > this.device.limits.maxStorageBufferBindingSize ||
      (w * h + 1) * 4 > this.device.limits.maxStorageBufferBindingSize ||
      w * h * 8 > this.device.limits.maxStorageBufferBindingSize ||
      Math.ceil((w * h * 4 + 16) / 8) * 8 > this.device.limits.maxStorageBufferBindingSize
    )
      throw new RangeError("Cloud prefix exceeds negotiated capacity");
    this.temporal.allocate(w, h, PACKED_CAMERA_TYPE.size);
    const texture = () =>
      this.device.createTexture({
        size: [w, h],
        format: "rgba16float",
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST
      });
    const table = this.device.createBuffer({
      size: (w * h + 1) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const prefix = this.device.createBuffer({
      size: budget,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const parameters = this.device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const queue = this.device.createBuffer({
      size: Math.ceil((w * h * 4 + 16) / 8) * 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    const status = this.device.createBuffer({ size: w * h * 8, usage: GPUBufferUsage.STORAGE });
    const indirect = this.device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
    });
    this.products = {
      luminance: texture(),
      transmission: texture(),
      table,
      prefix,
      parameters,
      queue,
      status,
      indirect
    };
    this.device.queue.writeBuffer(parameters, 0, new Uint32Array([w, h, budget / 512, 4, 0, 0, 0, 0]));
    return this.products;
  }
  encode(
    command: GPUCommandContext,
    selection: CloudSelection,
    camera: GPUBuffer,
    depth: GPUTexture,
    luts: readonly GPUTextureView[],
    sampler: GPUSampler,
    demand: (table: GPUBuffer) => void,
    time = 0,
    key = "",
    reset = false
  ): void {
    const p = this.products;
    if (!p || this.stopped) throw new Error("Cloud View requires allocated live products");
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {},
      failed: () => {
        this.stopped = true;
      }
    });
    const clear = this.clear.requirePrepared();
    let pass = beginNativeComputePass(command, 256, { label: "Cloud/reset demand" });
    pass.setPipeline(clear);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: clear.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: p.table } }]
      })
    );
    const groups = Math.ceil(p.table.size / 4 / 256);
    pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
    pass.end();
    demand(p.table);
    const history = this.temporal.begin(command, camera, time, `${key}:${selection.historyKey}`, reset);
    const diagnosticBuffer = command.diagnostics?.weatherCounterBuffer;
    recordNativeFact(command.gpu_encoder, "weather.gridPixels", p.luminance.width * p.luminance.height);
    const entries: GPUBindGroupEntry[] = [
      ...(diagnosticBuffer ? [{ binding: 33, resource: { buffer: diagnosticBuffer } }] : []),
      ...cloudEntries(selection, 0).map((e) => (e.binding === 6 ? { ...e, binding: 17 } : e)),
      { binding: 6, resource: { buffer: camera } },
      ...luts.map((resource, i) => ({ binding: 7 + i, resource })),
      { binding: 10, resource: sampler },
      { binding: 11, resource: depth.createView() },
      { binding: 12, resource: p.luminance.createView() },
      { binding: 13, resource: p.transmission.createView() },
      { binding: 14, resource: { buffer: p.table } },
      { binding: 15, resource: { buffer: p.prefix } },
      { binding: 16, resource: { buffer: p.parameters } },
      { binding: 18, resource: { buffer: history.camera } },
      { binding: 19, resource: { buffer: history.settings } },
      { binding: 20, resource: history.previous[0].createView() },
      { binding: 21, resource: history.previous[1].createView() },
      { binding: 22, resource: { buffer: p.queue } },
      { binding: 23, resource: { buffer: p.status } },
      { binding: 24, resource: { buffer: p.indirect } },
      { binding: 25, resource: history.output[0].createView() },
      { binding: 26, resource: history.output[1].createView() },
      { binding: 27, resource: p.luminance.createView() },
      { binding: 28, resource: p.transmission.createView() },
      { binding: 29, resource: history.previousAge.createView() },
      { binding: 32, resource: history.outputAge.createView() }
    ];
    const run = (name: string, bindings: number[], indirect = false, scope = 257, repair = false) => {
      const diagnosticPipeline = diagnosticBuffer
        ? this.diagnosticStages.get(
            repair ? (name === "integrate" ? "integrate_repair" : "prepare_repair") : name
          )
        : null;
      const pipeline = (diagnosticPipeline ?? this.stages.get(name)!).requirePrepared();
      const stage = beginNativeComputePass(command, scope, {
        label: `Cloud/${name}`
      });
      stage.setPipeline(pipeline);
      stage.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: entries.filter(
            (e) => bindings.includes(e.binding) || (!!diagnosticPipeline && e.binding === 33)
          )
        })
      );
      if (indirect) stage.dispatchWorkgroupsIndirect(p.indirect, 0);
      else if (name === "prepare_queue") stage.dispatchWorkgroups(1);
      else stage.dispatchWorkgroups(Math.ceil(p.luminance.width / 8), Math.ceil(p.luminance.height / 8));
      stage.end();
    };
    const integration = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 22, 23, 31, 34];
    command.gpu_encoder.clearBuffer(p.queue, 0, 16);
    run("classify", [0, 6, 11, 14, 16, 18, 19, 20, 21, 22, 23, 29, 34]);
    run("prepare_queue", [22, 24], false, 258);
    run("integrate", integration, true, 259);
    command.gpu_encoder.clearBuffer(p.queue, 0, 4);
    run("reconstruct", [0, 6, 11, 16, 18, 19, 20, 21, 22, 23, 25, 26, 27, 28, 29, 32], false, 260);
    run("prepare_queue", diagnosticBuffer ? [14, 16, 22, 24] : [22, 24], false, 261, true);
    run("integrate", integration, true, 262, true);
    run("repair_finish", [16, 22, 23, 25, 26, 27, 28, 32], true, 263);
    this.resolved = history.output;
    this.temporal.finish(command, camera);
  }
  get output(): readonly [GPUTexture, GPUTexture] {
    return this.temporal.output;
  }

  release(done: Promise<unknown>): void {
    const p = this.products;
    this.products = null;
    this.resolved = null;
    this.temporal.release(done);
    if (p) {
      const release = () => this.destroyProducts(p);
      void done.then(release, release);
    }
  }
  private destroyProducts(p: CloudViewProducts): void {
    p.luminance.destroy();
    p.transmission.destroy();
    p.table.destroy();
    p.prefix.destroy();
    p.parameters.destroy();
    p.queue.destroy();
    p.status.destroy();
    p.indirect.destroy();
  }
  destroy(): void {
    this.stopped = true;
    this.release(this.lastFence);
  }
}
