import { deserialize_texture_image } from "../../texture/deserialize_texture_image.js";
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
  /** Grid divisor of the current products (internal pixels per cloud pixel). */
  private divisor = 4;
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
  /** STBN march-jitter sequence; IGN placeholder until the asset arrives. */
  private readonly noise: GPUTexture;
  private readonly noiseView: GPUTextureView;
  constructor(private readonly device: GPUDevice) {
    this.temporal = new CloudTemporal(device);
    this.noise = device.createTexture({
      label: "Cloud/STBN march jitter",
      size: [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.noiseView = this.noise.createView({ dimension: "2d-array" });
    this.uploadNoise(cloudPlaceholderNoise());
    void loadCloudStbn().then(
      (data) => {
        if (!this.stopped) this.uploadNoise(data);
      },
      (error: unknown) => console.warn("[clouds] STBN unavailable, keeping IGN jitter:", error)
    );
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
@group(0) @binding(32) var output_age: texture_storage_2d<r32uint, write>;
// Spatio-temporal blue noise (Takram/NVIDIA STBN, 128x128 x 64 slices).
@group(0) @binding(37) var cloud_stbn: texture_2d_array<f32>;
@group(0) @binding(27) var current_l: texture_2d<f32>;
@group(0) @binding(28) var current_t: texture_2d<f32>;
@group(0) @binding(16) var<uniform> view:View;
// FSR3 sub-pixel jitter is the only offset in projection[2].xy (perspective
// frusta are symmetric): projected NDC = unjittered NDC - offset. Cloud rays
// and history use the unjittered lattice so the quarter-resolution grid is
// fixed between frames and converges; composites apply the frame's jitter.
fn cloud_jitter_ndc() -> vec2f { return camera.projection_matrix[2].xy; }
fn cloud_previous_jitter_ndc() -> vec2f { return previous.projection_matrix[2].xy; }
// Temporal interleave: settings.w is the phase stride (2 = 2x2, 4 = 4x4);
// a pixel's history may age until its own phase refreshes it.
fn cloud_phase_stride() -> u32 { return select(2u, u32(settings.w), settings.w > 0.0); }
fn cloud_max_age() -> u32 { let s = cloud_phase_stride(); return s * s - 1u; }
fn cloud_pixel_center(pixel: vec2u) -> vec2f {
  // view.size.w is the grid divisor (internal pixels per cloud pixel).
  let factor = view.size.w;
  let begin = pixel * factor;
  return vec2f(begin) + .5 * vec2f(min(vec2u(factor), textureDimensions(depth) - begin));
}
// Camera-relative ray: no world translation enters the direction, so the
// reprojection below round-trips to the same pixel in f32 (a world-space
// view-projection inverse loses sub-pixel accuracy tens of km out).
fn ray(pixel: vec2u) -> vec3f {
  let uv = cloud_pixel_center(pixel) / vec2f(textureDimensions(depth));
  let near = camera.projection_matrix_inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - cloud_jitter_ndc(), 1.0, 1.0);
  return normalize((camera.view_matrix_inverse * vec4f(normalize(near.xyz / near.w), 0.0)).xyz);
}
// Previous-frame clip position of a point given relative to the previous camera.
fn cloud_previous_clip(relative: vec3f) -> vec4f {
  return previous.projection_matrix * vec4f((previous.view_matrix * vec4f(relative, 0.0)).xyz, 1.0);
}
fn cloud_previous_uv(clip: vec4f) -> vec2f {
  return (clip.xy / clip.w + cloud_previous_jitter_ndc()) * vec2f(.5, -.5) + .5;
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
    let endpoint=camera.view_projection_matrix_inverse*vec4f(uv*vec2f(2.0,-2.0)+vec2f(-1.0,1.0)-cloud_jitter_ndc(),z,1.0);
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
  // View-ray march controls (cloud_parameters.padding): density step scale and
  // in-cloud lighting step scale. A finer density step with a coarser lighting
  // step removes slice banding while reusing the expensive light evaluation.
  let march = cloud_parameters.padding;
  cloud_march_step_scale = select(1.0, march.x, march.x > 0.0);
  cloud_light_step_scale = select(cloud_march_step_scale, march.z, march.z > 0.0);
  // March jitter: shorten the first cell after every shell boundary by a
  // per-pixel, per-refresh fraction so density slices land differently on
  // each refresh; the reconstruction accumulates them (removes wood grain).
  if cloud_parameters.temporal.x > 0.0 {
    // temporal.x: 1 = new offset each refresh (accumulated), 2 = per-pixel
    // offset fixed in time (deterministic dither; never flickers).
    let cycle = f32(u32(max(settings.x - 1.0, 0.0)));
    // Spatio-temporal blue noise: each pixel walks its own STBN sequence, one
    // slice per refresh, so a running average converges at ~1/N and the
    // residual is spatially blue (no low-frequency grain). Mode 2 = fixed slice.
    let slice = select(i32(u32(cycle) % 64u), 0, cloud_parameters.temporal.x > 1.5);
    let blue = textureLoad(cloud_stbn, vec2i(id.xy % vec2u(128u)), slice, 0).r;
    cloud_march_offset = mix(.04, 1.0, blue);
  }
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
        cloud_footprint_scale = 1.0 / max(abs(camera.projection_matrix[0][0]), 1e-4);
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
  let p = camera.view_projection_matrix_inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - cloud_jitter_ndc(), z, 1.0);
  return length(p.xyz / p.w - camera.transform[3].xyz) * cloud_parameters.control.w;
}
@compute @workgroup_size(8,8) fn classify(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= view.size.xy) { return; }
  let index = id.y * view.size.x + id.x;
  let current_endpoint = endpoint(id.xy);
  var history_index = 0xffffffffu;
  if settings.x > 0.0 {
    // Still camera: the history of a pixel is itself unless wind moves it.
    var fast = false;
    if length(camera.transform[3].xyz - previous.transform[3].xyz) <= 1e-7 &&
        length(camera.transform[2].xyz - previous.transform[2].xyz) <= 1e-7 &&
        length(camera.transform[0].xyz - previous.transform[0].xyz) <= 1e-7 {
      let own_flags = textureLoad(previous_age, vec2i(id.xy), 0).x;
      let own_l = textureLoad(previous_l, vec2i(id.xy), 0);
      let own_t = textureLoad(previous_t, vec2i(id.xy), 0);
      let windy = (own_flags & 128u) != 0u && abs(settings.y) * length(cloud_parameters.wind.xy) > 0.0;
      let own_endpoint = (current_endpoint == 0.0 && own_t.a == 0.0) ||
        (current_endpoint > 0.0 && own_t.a > 0.0 && abs(current_endpoint - own_t.a) < max(.01, current_endpoint * .01));
      if !windy && (own_flags & 63u) <= cloud_max_age() && (own_flags & 64u) == 0u && own_l.a > 0.0 && own_endpoint {
        history_index = index; fast = true;
      }
    }
    if !fast {
    var estimate = textureLoad(previous_l, vec2i(id.xy), 0).a;
    var estimate_flags = textureLoad(previous_age, vec2i(id.xy), 0).x;
    for (var iteration = 0u; iteration < 2u; iteration++) {
      let candidate = camera.transform[3].xyz + ray(id.xy) * estimate / cloud_parameters.control.w;
      let candidate_wind = vec3f(cloud_parameters.wind.x, 0.0, cloud_parameters.wind.y) * settings.y * select(0.0, 1.0, (estimate_flags & 128u) != 0u) / (cloud_parameters.control.w * 1000.0);
      let projected = cloud_previous_clip(camera.transform[3].xyz - previous.transform[3].xyz - candidate_wind + ray(id.xy) * estimate / cloud_parameters.control.w);
      let projected_uv = (projected.xy / projected.w + cloud_previous_jitter_ndc()) * vec2f(.5, -.5) + .5;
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
    let relative_world = camera.transform[3].xyz - previous.transform[3].xyz - wind + ray(id.xy) * estimate / cloud_parameters.control.w;
    let old = cloud_previous_clip(relative_world);
    let uv = cloud_previous_uv(old);
    if old.w > 0.0 && all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0)) {
      let coord = min(vec2u(uv * vec2f(view.size.xy)), view.size.xy - 1u);
      let old_l = textureLoad(previous_l, vec2i(coord), 0);
      let old_t = textureLoad(previous_t, vec2i(coord), 0);
      let distance = length(relative_world) * cloud_parameters.control.w;
      let same_endpoint = (current_endpoint == 0.0 && old_t.a == 0.0) ||
        (current_endpoint > 0.0 && old_t.a > 0.0 && abs(current_endpoint - old_t.a) < max(.01, current_endpoint * .01));
      if (textureLoad(previous_age, vec2i(coord), 0).x & 63u) <= cloud_max_age() && (textureLoad(previous_age, vec2i(coord), 0).x & 64u) == 0u && estimate > 0.0 && old_l.a > 0.0 && same_endpoint && abs(old_l.a - distance) < max(.1, distance * .02) { history_index = coord.y * view.size.x + coord.x; }
    }
    }
  }
  let demand = bitcast<f32>(atomicLoad(&pages[index])) * cloud_parameters.control.w * 1000.0;
  var current_demand = false;
  if demand > 0.0 {
    let origin = cloud_planet(camera.transform[3].xyz, cloud_parameters);
    let spans = cloud_transport_intervals(origin, ray(id.xy), demand);
    current_demand = spans.count > 0u;
  }
  let stride = cloud_phase_stride();
  let phase = (id.x % stride) + (id.y % stride) * stride;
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
// Accumulated refresh count lives in age bits 8..11 (0 = one sample); the cap
// (cloud_parameters.temporal.y, default 3) bounds the blend at 1 / (cap + 2).
fn cloud_count(flags: u32) -> u32 { return (flags >> 8u) & 63u; }
fn cloud_count_cap() -> u32 { return select(3u, min(u32(cloud_parameters.temporal.y), 63u), cloud_parameters.temporal.y > 0.0); }
fn cloud_store_current(index: u32, pixel: vec2i) {
  textureStore(output_age, pixel, vec4u(cloud_age(index)));
  textureStore(resolved_l, pixel, textureLoad(current_l, pixel, 0));
  textureStore(resolved_t, pixel, textureLoad(current_t, pixel, 0));
}
fn cloud_catmull(t: f32) -> vec4f {
  let t2 = t * t; let t3 = t2 * t;
  return vec4f(-.5 * t3 + t2 - .5 * t, 1.5 * t3 - 2.5 * t2 + 1.0, -1.5 * t3 + 2.0 * t2 + .5 * t, .5 * t3 - .5 * t2);
}
// Temporal model: a refreshed pixel blends its new integration into the
// reprojected history (1/2, 1/3, 1/4, 1/5), so a converged image does not
// change when its phase comes round. A non-refreshed pixel keeps its
// reprojected history unchanged (clipped to the current neighbourhood only
// under motion); it is never pulled towards the sparse lattice mean.
@compute @workgroup_size(8,8) fn reconstruct(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= view.size.xy) { return; }
  let index = id.y * view.size.x + id.x;
  let pixel = vec2i(id.xy);
  let refreshed = (status[index].x & 1u) == 1u;
  let history_index = status[index].y;
  // Still camera and medium: a non-refreshed pixel whose classified history is
  // itself keeps its value exactly (no neighbourhood, endpoint or tap work).
  let still_frame = length(camera.transform[3].xyz - previous.transform[3].xyz) <= 1e-7 &&
    length(camera.transform[2].xyz - previous.transform[2].xyz) <= 1e-7 &&
    length(camera.transform[0].xyz - previous.transform[0].xyz) <= 1e-7;
  if !refreshed && still_frame && history_index == index {
    let flags = textureLoad(previous_age, pixel, 0).x;
    if !((flags & 128u) != 0u && abs(settings.y) * length(cloud_parameters.wind.xy) > 0.0) {
      textureStore(output_age, pixel, vec4u(min((flags & 63u) + 1u, 63u) | (flags & (128u | (63u << 8u)))));
      textureStore(resolved_l, pixel, textureLoad(previous_l, pixel, 0));
      textureStore(resolved_t, pixel, textureLoad(previous_t, pixel, 0));
      return;
    }
  }
  if refreshed && history_index == 0xffffffffu {
    cloud_store_current(index, pixel);
    return;
  }
  let at = vec2i(i32(history_index % view.size.x), i32(history_index / view.size.x));
  let nearest_l = textureLoad(previous_l, at, 0);
  let nearest_t = textureLoad(previous_t, at, 0);
  let distance = endpoint(id.xy);
  var sum_l = vec3f(0.0); var sum_t = vec3f(0.0);
  var moment_l = vec3f(0.0); var moment_t = vec3f(0.0);
  var low_l = vec3f(1e30); var high_l = vec3f(-1e30);
  var low_t = vec3f(1e30); var high_t = vec3f(-1e30);
  var support = 0u;
  let stride = cloud_phase_stride();
  let phase_offset = vec2i(i32(u32(settings.z) % stride), i32(u32(settings.z) / stride));
  let block = pixel / i32(stride);
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) {
    let coord = (block + vec2i(x, y)) * i32(stride) + phase_offset;
    if any(coord < vec2i(0)) || any(coord >= vec2i(view.size.xy)) { continue; }
    let neighbor = u32(coord.y) * view.size.x + u32(coord.x);
    if (status[neighbor].x & 1u) != 1u { continue; }
    let l = textureLoad(current_l, coord, 0);
    let t = textureLoad(current_t, coord, 0);
    if l.a < 0.0 || !cloud_same_endpoint(distance, t.a) { continue; }
    sum_l += l.rgb; sum_t += t.rgb;
    moment_l += l.rgb * l.rgb; moment_t += t.rgb * t.rgb;
    low_l = min(low_l, l.rgb); high_l = max(high_l, l.rgb);
    low_t = min(low_t, t.rgb); high_t = max(high_t, t.rgb);
    support++;
  }}
  let rejected = support == 0u;
  // Diagnostic anchor: current lattice support.
  if rejected {
    if refreshed { cloud_store_current(index, pixel); return; }
    enqueue(index);
    return;
  }
  let mean_l = sum_l / f32(support); let mean_t = sum_t / f32(support);
  let sigma_l = sqrt(max(moment_l / f32(support) - mean_l * mean_l, vec3f(0.0)));
  let sigma_t = sqrt(max(moment_t / f32(support) - mean_t * mean_t, vec3f(0.0)));
  // History taps are individually qualified; never interpolate opaque
  // endpoint metadata or a prefix-demand marker across a disocclusion.
  let previous_flags = textureLoad(previous_age, at, 0).x;
  let cloud_hit = (previous_flags & 128u) != 0u;
  let wind = vec3f(cloud_parameters.wind.x, 0.0, cloud_parameters.wind.y) * settings.y * select(0.0, 1.0, cloud_hit) / (cloud_parameters.control.w * 1000.0);
  let current_ray = ray(id.xy);
  let camera_offset = camera.transform[3].xyz - previous.transform[3].xyz - wind;
  let camera_projection = dot(camera_offset, current_ray);
  let history_radius = nearest_l.a / cloud_parameters.control.w;
  let history_discriminant = camera_projection * camera_projection - dot(camera_offset, camera_offset) + history_radius * history_radius;
  if history_discriminant <= 0.0 {
    if refreshed { cloud_store_current(index, pixel); return; }
    enqueue(index); return;
  }
  let estimate = -camera_projection + sqrt(history_discriminant);
  let old = cloud_previous_clip(camera_offset + current_ray * estimate);
  let uv = cloud_previous_uv(old);
  let position = uv * vec2f(view.size.xy) - .5;
  let base = vec2i(floor(position)); let fraction = fract(position);
  let camera_translation = length(camera.transform[3].xyz - previous.transform[3].xyz);
  let camera_rotation = max(length(camera.transform[2].xyz - previous.transform[2].xyz),
    length(camera.transform[0].xyz - previous.transform[0].xyz));
  let camera_motion = camera_translation > 1e-7 || camera_rotation > 1e-7;
  let medium_motion = cloud_hit && abs(settings.y) * length(cloud_parameters.wind.xy) > 0.0;
  let physical_motion = camera_motion || medium_motion;
  var history_l = vec3f(0.0); var history_t = vec3f(0.0); var history_weight = 0.0;
  // A still camera with still medium maps every pixel onto itself: read the
  // history in place instead of resampling it (no drift, no 16 taps).
  var in_place = false;
  if !physical_motion {
    let own_prev_l = textureLoad(previous_l, pixel, 0);
    let own_prev_t = textureLoad(previous_t, pixel, 0);
    let own_flags = textureLoad(previous_age, pixel, 0).x;
    if own_prev_l.a > 0.0 && cloud_same_endpoint(distance, own_prev_t.a) && (own_flags & 63u) <= cloud_max_age() {
      in_place = true;
      history_l = own_prev_l.rgb; history_t = own_prev_t.rgb;
    }
  }
  if !in_place {
  // Catmull-Rom history (sharp under sub-pixel wind / camera drift); falls back
  // to the qualified bilinear taps whenever any of the 16 taps is invalid.
  let wx = cloud_catmull(fraction.x); let wy = cloud_catmull(fraction.y);
  var cr_l = vec3f(0.0); var cr_t = vec3f(0.0); var cr_valid = true;
  var tap_low_l = vec3f(1e30); var tap_high_l = vec3f(-1e30);
  var tap_low_t = vec3f(1e30); var tap_high_t = vec3f(-1e30);
  for (var ty = 0; ty < 4; ty++) { for (var tx = 0; tx < 4; tx++) {
    let coord = base + vec2i(tx - 1, ty - 1);
    let inner = tx >= 1 && tx <= 2 && ty >= 1 && ty <= 2;
    if any(coord < vec2i(0)) || any(coord >= vec2i(view.size.xy)) { cr_valid = false; continue; }
    let flags = textureLoad(previous_age, coord, 0).x;
    let l = textureLoad(previous_l, coord, 0); let t = textureLoad(previous_t, coord, 0);
    if (flags & 63u) > cloud_max_age() || l.a <= 0.0 || !cloud_same_endpoint(distance, t.a) || (flags & 128u) != (previous_flags & 128u) { cr_valid = false; continue; }
    let w = wx[tx] * wy[ty];
    cr_l += w * l.rgb; cr_t += w * t.rgb;
    if inner {
      let bw = select(1.0 - fraction.x, fraction.x, tx == 2) * select(1.0 - fraction.y, fraction.y, ty == 2);
      history_l += bw * l.rgb; history_t += bw * t.rgb; history_weight += bw;
      tap_low_l = min(tap_low_l, l.rgb); tap_high_l = max(tap_high_l, l.rgb);
      tap_low_t = min(tap_low_t, t.rgb); tap_high_t = max(tap_high_t, t.rgb);
    }
  }}
  if history_weight > 1e-5 {
    history_l /= history_weight; history_t /= history_weight;
    if cr_valid {
      history_l = clamp(cr_l, tap_low_l, tap_high_l);
      history_t = clamp(cr_t, tap_low_t, tap_high_t);
    }
  } else {
    history_l = nearest_l.rgb; history_t = nearest_t.rgb;
  }
  }
  let contrast = max(max(high_t.x - low_t.x, high_t.y - low_t.y), high_t.z - low_t.z);
  // A representative depth cannot resolve camera parallax through a broad
  // cloud boundary. Rotation and rigid wind reproject exactly; only camera
  // translation whose parallax (same ray at half depth) exceeds a quarter
  // pixel needs fresh integration.
  var parallax = 0.0;
  if camera_translation > 1e-7 {
    let half_uv = cloud_previous_uv(cloud_previous_clip(camera_offset + current_ray * (.5 * estimate)));
    parallax = length((half_uv - uv) * vec2f(view.size.xy));
  }
  if contrast > .025 && parallax > .25 {
    if refreshed { cloud_store_current(index, pixel); return; }
    // Diagnostic anchor: parallax uncertainty repair.
    enqueue(index);
    return;
  }
  let own_l = textureLoad(current_l, pixel, 0);
  let own_t = textureLoad(current_t, pixel, 0);
  var box_low_l = low_l; var box_high_l = high_l;
  var box_low_t = low_t; var box_high_t = high_t;
  if refreshed {
    box_low_l = min(max(low_l, mean_l - 1.5 * sigma_l), own_l.rgb); box_high_l = max(min(high_l, mean_l + 1.5 * sigma_l), own_l.rgb);
    box_low_t = min(max(low_t, mean_t - 1.5 * sigma_t), own_t.rgb); box_high_t = max(min(high_t, mean_t + 1.5 * sigma_t), own_t.rgb);
  }
  let clip = refreshed || physical_motion;
  let clipped_l = select(history_l, cloud_clip_aabb(history_l, box_low_l, box_high_l), clip);
  let clipped_t = select(history_t, cloud_clip_aabb(history_t, box_low_t, box_high_t), clip);
  // Diagnostic anchor: history clipping.
  var result_l = clipped_l; var result_t = clipped_t;
  var count = cloud_count(previous_flags);
  var depth = nearest_l.a;
  if refreshed {
    let alpha = 1.0 / f32(count + 2u);
    result_l = mix(clipped_l, own_l.rgb, alpha);
    result_t = mix(clipped_t, own_t.rgb, alpha);
    count = min(count + 1u, cloud_count_cap());
    depth = own_l.a;
  }
  result_l = max(result_l, vec3f(0.0));
  result_t = clamp(result_t, vec3f(0.0), vec3f(1.0));
  if !all(abs(result_l) < vec3f(3e38)) || !all(abs(result_t) < vec3f(3e38)) {
    if refreshed { cloud_store_current(index, pixel); return; }
    // Diagnostic anchor: invalid reconstruction.
    enqueue(index);
    return;
  }
  var age_flags = min((previous_flags & 63u) + 1u, 63u) | (previous_flags & 128u) | (count << 8u);
  if refreshed { age_flags = cloud_age(index) | (count << 8u); }
  textureStore(output_age, pixel, vec4u(age_flags));
  textureStore(resolved_l, pixel, vec4f(result_l, depth));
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
      "      if (textureLoad(previous_age, vec2i(coord), 0).x & 63u) <= cloud_max_age()",
      "      reason = select(select(6u, 5u, !same_endpoint), 4u, (textureLoad(previous_age, vec2i(coord), 0).x & 63u) > cloud_max_age());\n      if (textureLoad(previous_age, vec2i(coord), 0).x & 63u) <= cloud_max_age()"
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
    prefixBudgetBytes = 16 * 1024 * 1024,
    divisor = 4
  ): CloudViewProducts {
    if (divisor !== 1 && divisor !== 2 && divisor !== 3 && divisor !== 4) throw new RangeError("Cloud grid divisor must be 1, 2, 3 or 4");
    const w = Math.ceil(width / divisor),
      h = Math.ceil(height / divisor),
      budget = hasTransparency ? Math.min(prefixBudgetBytes, w * h * 512) : 512;
    const existing = this.products;
    if (
      existing &&
      existing.luminance.width === w &&
      existing.luminance.height === h &&
      this.divisor === divisor &&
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
    this.divisor = divisor;
    this.device.queue.writeBuffer(parameters, 0, new Uint32Array([w, h, budget / 512, divisor, 0, 0, 0, 0]));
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
    const history = this.temporal.begin(
      command,
      camera,
      time,
      `${key}:${selection.historyKey}:interleave-${selection.viewPhaseStride}`,
      reset,
      selection.viewPhaseStride
    );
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
      { binding: 32, resource: history.outputAge.createView() },
      { binding: 37, resource: this.noiseView }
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
    const integration = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 22, 23, 31, 34, 37];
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
  private uploadNoise(data: Uint8Array<ArrayBuffer>): void {
    this.device.queue.writeTexture(
      { texture: this.noise },
      data,
      { bytesPerRow: CLOUD_NOISE_SIZE, rowsPerImage: CLOUD_NOISE_SIZE },
      [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES]
    );
  }
  destroy(): void {
    this.stopped = true;
    this.release(this.lastFence);
    const noise = this.noise;
    void this.lastFence.then(
      () => noise.destroy(),
      () => noise.destroy()
    );
  }
}

const CLOUD_NOISE_SIZE = 128;
const CLOUD_NOISE_SLICES = 64;
let cloudStbn: Promise<Uint8Array<ArrayBuffer>> | undefined;
/** Shared STBN scalar sequence (same asset as the VSM filter). */
function loadCloudStbn(): Promise<Uint8Array<ArrayBuffer>> {
  if (!cloudStbn) {
    cloudStbn = (async () => {
      const response = await fetch(new URL("../assets/textures/stbn_vec1.bin", import.meta.url));
      if (!response.ok) throw new Error(`Cloud STBN load failed: HTTP ${response.status}`);
      const image = deserialize_texture_image(await response.arrayBuffer());
      if (
        image.width !== CLOUD_NOISE_SIZE ||
        image.height !== CLOUD_NOISE_SIZE ||
        image.depth !== CLOUD_NOISE_SLICES ||
        image.channel_count !== 1 ||
        image.data_type !== "uint8" ||
        !(image.source instanceof ArrayBuffer)
      ) {
        throw new Error("Cloud STBN asset has an unsupported scalar sequence layout");
      }
      return new Uint8Array(image.source);
    })().catch((error: unknown) => {
      cloudStbn = undefined;
      throw error;
    });
  }
  return cloudStbn;
}
/** Deterministic interleaved-gradient placeholder with a golden-ratio walk. */
function cloudPlaceholderNoise(): Uint8Array<ArrayBuffer> {
  const n = CLOUD_NOISE_SIZE;
  const data = new Uint8Array(n * n * CLOUD_NOISE_SLICES);
  for (let s = 0; s < CLOUD_NOISE_SLICES; s++)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const ign = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
        data[(s * n + y) * n + x] = Math.floor((((ign + s * 0.6180339887) % 1) * 255) + 0.5);
      }
  return data;
}
