/**
 * View-scoped W3 Lightweight 2-Pass Volumetric Cloud & 2D Cirrus Owner:
 * - Pass 1 (`Cloud/Raymarch`): Dispatched ONLY on active Bayer sub-pixels (1/4 of grid for 2x2 Bayer)
 *   with min-depth footprint truncation, coarse-to-fine empty-space skipping, HG-Draine + 3-octave MS,
 *   2D analytical cirrus, and 1x post-loop AerialPerspective 3D LUT lookup at t_mean.
 * - Pass 2 (`Cloud/TemporalResolve`): Full cloud-grid reprojection at t_mean with wind advection,
 *   3x3 RGB+T variance AABB clipping, and disocclusion rejection (converges in 4 frames ~66 ms @ 60 FPS).
 * - Strictly 0 prefix pages, 0 indirect queues, and 0 VRAM when clouds are disabled (Anchor A5/A6).
 */
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../shaders/atmosphere/runtime.js";
import { cloudBindingsWgsl } from "../../shaders/clouds.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { deserialize_texture_image } from "../../texture/deserialize_texture_image.js";
import { cloudEntries, type CloudSelection } from "./CloudResources.js";
import { CloudTemporal } from "./CloudTemporal.js";

export interface CloudViewProducts {
  readonly luminance: GPUTexture;
  readonly transmission: GPUTexture;
  readonly parameters: GPUBuffer;
}

const CLOUD_VIEW_COMMON_WGSL = /* wgsl */ `
struct CloudViewParameters {
  // x: cloud_w, y: cloud_h, z: internal_w, w: divisor (2 or 4)
  size: vec4u,
  // x: internal_h, y..w: reserved
  extra: vec4u,
};

struct CloudTemporalSettings {
  // x: valid ? (1 + cycle) : 0, y: bayer_phase, z: bayer_stride, w: frame_step_mod64
  phase: vec4f,
  // xy: delta_wind_advect_xz (m), z: dt_sec, w: pad
  wind_dt: vec4f,
};

fn cloud_pixel_center(pixel: vec2u, depth_dims: vec2u, divisor: u32) -> vec2f {
  let begin = pixel * divisor;
  return vec2f(begin) + 0.5 * vec2f(min(vec2u(divisor), depth_dims - begin));
}
`;

const CLOUD_RAYMARCH_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${cloudBindingsWgsl(0, 0, false)}
${PACKED_CAMERA_TYPE.wgsl_declaration}
${CLOUD_VIEW_COMMON_WGSL}

@group(1) @binding(0) var<uniform> camera: CommandEncoder;
@group(1) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(1) @binding(2) var<uniform> view_params: CloudViewParameters;
@group(1) @binding(3) var<uniform> temporal: CloudTemporalSettings;
@group(1) @binding(4) var trans_lut: texture_2d<f32>;
@group(1) @binding(5) var aerial_lut: texture_3d<f32>;
@group(1) @binding(6) var lut_sampler: sampler;
@group(1) @binding(7) var scene_depth: texture_depth_2d;
@group(1) @binding(8) var cloud_stbn: texture_2d_array<f32>;
@group(1) @binding(9) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(1) @binding(10) var out_depth: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) tid: vec3u) {
  let stride = max(u32(temporal.phase.z), 1u);
  let phase = u32(temporal.phase.y);
  let history_valid = temporal.phase.x > 0.0;

  // On history reset / first frame, trace full cloud grid so frame 1 is immediately clean (zero checkerboard!).
  let pixel = select(
    tid.xy,
    tid.xy * stride + vec2u(phase % stride, phase / stride),
    history_valid
  );
  if (any(pixel >= view_params.size.xy)) {
    return;
  }

  let depth_dims = textureDimensions(scene_depth);
  let divisor = view_params.size.w;
  let center_px = cloud_pixel_center(pixel, depth_dims, divisor);
  let uv = center_px / vec2f(depth_dims);

  // Unjittered ray direction so the cloud lattice stays rock-solid across TAA/FSR frames.
  let jitter_ndc = camera.projection_matrix[2].xy;
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - jitter_ndc;
  let near_view = camera.projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
  let view_dir = normalize((camera.view_matrix_inverse * vec4f(normalize(near_view.xyz / near_view.w), 0.0)).xyz);
  let cam_world = camera.transform[3].xyz;
  let origin_planet = cloud_planet(cam_world, cloud_parameters);

  // Footprint min Reverse-Z depth (0 = sky / farthest): guarantees sky pixels next to mountain edges
  // still receive full cloud march while the 4-tap bilateral upsampler clips mountain silhouettes cleanly!
  let base_px = pixel * divisor;
  var min_z = 1.0;
  for (var dy = 0u; dy < divisor; dy++) {
    for (var dx = 0u; dx < divisor; dx++) {
      let p = min(base_px + vec2u(dx, dy), depth_dims - vec2u(1u));
      min_z = min(min_z, textureLoad(scene_depth, vec2i(p), 0));
    }
  }

  var max_dist_m = 200000.0;
  var endpoint_km = 0.0;
  if (min_z > 0.0) {
    let ep = camera.view_projection_matrix_inverse * vec4f(ndc, min_z, 1.0);
    let dist_m = length(ep.xyz / ep.w - cam_world) * (cloud_parameters.control.w * 1000.0);
    max_dist_m = min(max_dist_m, dist_m);
    endpoint_km = dist_m * 0.001;
  }

  // Spatio-temporal blue noise march jitter removes volumetric slice banding ("wood grain").
  var jitter_01 = 0.5;
  if (cloud_parameters.march.z > 0.5) {
    let slice = select(i32(u32(temporal.phase.w) % 64u), 0, cloud_parameters.march.z > 1.5);
    jitter_01 = textureLoad(cloud_stbn, vec2i(pixel % vec2u(128u)), slice, 0).r;
  }

  let pixel_rad = 2.0 / (max(abs(camera.projection_matrix[0][0]), 0.1) * f32(view_params.size.x));
  let result = cloud_march_ray(
    origin_planet,
    view_dir,
    max_dist_m,
    jitter_01,
    pixel_rad,
    trans_lut,
    lut_sampler
  );

  var final_lum = result.luminance;
  var final_t = result.transmittance;

  // Single post-loop AerialPerspective 3D LUT lookup at t_mean (zero atmospheric sampling inside march loop!).
  if (result.cloud_hit && environment.aerial_disabled == 0u) {
    let start_km = atmosphere_world_to_planet_radius(cam_world, environment.world_to_unit, environment.bottom_radius);
    let end_world = cam_world + view_dir * (result.mean_depth_m / max(cloud_parameters.control.w * 1000.0, 1e-6));
    let end_km = atmosphere_world_to_planet_radius(end_world, environment.world_to_unit, environment.bottom_radius);
    let ap = atmosphere_aerial_lookup(uv, start_km, end_km, environment, trans_lut, aerial_lut, lut_sampler);
    // Attenuate cloud radiance by aerial transmittance and add atmospheric in-scattering weighted by cloud opacity.
    // Keep final_lum in unscaled physical Rec.709 luminance; EnvironmentResolvePass applies sky_luminance_scale once.
    let cloud_alpha = 1.0 - final_t;
    final_lum = final_lum * ap.transmittance + ap.inscattering * cloud_alpha;
  }

  let mean_depth_km = min(result.mean_depth_m * 0.001, 200.0);
  textureStore(out_radiance, vec2i(pixel), vec4f(clamp(final_lum, vec3f(0.0), vec3f(65000.0)), final_t));
  textureStore(out_depth, vec2i(pixel), vec4f(mean_depth_km, endpoint_km, select(0.0, 1.0, result.cloud_hit), 1.0));
}
`;

const CLOUD_TEMPORAL_RESOLVE_WGSL = /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${CLOUD_VIEW_COMMON_WGSL}

@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> prev_camera: CommandEncoder;
@group(0) @binding(2) var<uniform> view_params: CloudViewParameters;
@group(0) @binding(3) var<uniform> temporal: CloudTemporalSettings;
@group(0) @binding(4) var cur_radiance: texture_2d<f32>;
@group(0) @binding(5) var cur_depth: texture_2d<f32>;
@group(0) @binding(6) var prev_radiance: texture_2d<f32>;
@group(0) @binding(7) var prev_depth: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var scene_depth: texture_depth_2d;
@group(0) @binding(10) var out_radiance: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var out_depth: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = view_params.size.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let history_valid = temporal.phase.x > 0.0;
  let stride = max(u32(temporal.phase.z), 1u);
  let phase = u32(temporal.phase.y);
  let is_active = !history_valid ||
    ((id.x % stride) == (phase % stride) && (id.y % stride) == (phase / stride));

  if (!history_valid) {
    let r = textureLoad(cur_radiance, pixel, 0);
    let d = textureLoad(cur_depth, pixel, 0);
    textureStore(out_radiance, pixel, r);
    textureStore(out_depth, pixel, d);
    return;
  }

  let depth_dims = textureDimensions(scene_depth);
  let divisor = view_params.size.w;
  let center_px = cloud_pixel_center(id.xy, depth_dims, divisor);
  let uv = center_px / vec2f(depth_dims);
  let jitter_ndc = camera.projection_matrix[2].xy;
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0) - jitter_ndc;
  let near_view = camera.projection_matrix_inverse * vec4f(ndc, 1.0, 1.0);
  let view_dir = normalize((camera.view_matrix_inverse * vec4f(normalize(near_view.xyz / near_view.w), 0.0)).xyz);
  let cam_world = camera.transform[3].xyz;

  // Gather 3x3 neighborhood from newly traced active pixels for robust AABB variance clipping & disocclusion fallback.
  var min_r = vec4f(1e30);
  var max_r = vec4f(-1e30);
  var fallback_r = vec4f(0.0);
  var fallback_d = vec4f(40.0, 0.0, 0.0, 1.0);
  var fallback_w = 0.0;

  let search_r = i32(stride);
  for (var oy = -search_r; oy <= search_r; oy++) {
    for (var ox = -search_r; ox <= search_r; ox++) {
      let np = clamp(pixel + vec2i(ox, oy), vec2i(0), vec2i(dims) - vec2i(1));
      let n_active = (u32(np.x) % stride) == (phase % stride) && (u32(np.y) % stride) == (phase / stride);
      if (n_active) {
        let nr = textureLoad(cur_radiance, np, 0);
        let nd = textureLoad(cur_depth, np, 0);
        min_r = min(min_r, nr);
        max_r = max(max_r, nr);
        let w = 1.0 / (1.0 + f32(ox * ox + oy * oy));
        fallback_r += nr * w;
        fallback_d += nd * w;
        fallback_w += w;
      }
    }
  }
  if (fallback_w > 0.0) {
    fallback_r /= fallback_w;
    fallback_d /= fallback_w;
  }

  let cur_r = textureLoad(cur_radiance, pixel, 0);
  let cur_d = textureLoad(cur_depth, pixel, 0);
  let est_depth_km = select(fallback_d.x, cur_d.x, is_active);
  let rep_dist_m = clamp(est_depth_km * 1000.0, 500.0, 120000.0);

  // Reproject representative cloud world point (with wind advection offset) into prior frame screen UV!
  let cloud_world_rel = view_dir * rep_dist_m - vec3f(temporal.wind_dt.x, 0.0, temporal.wind_dt.y);
  let prev_rel = (cam_world - prev_camera.transform[3].xyz) + cloud_world_rel;
  let prev_view = (prev_camera.view_matrix * vec4f(prev_rel, 0.0)).xyz;
  let prev_clip = prev_camera.projection_matrix * vec4f(prev_view, 1.0);

  var reproj_valid = false;
  var hist_r = fallback_r;
  var hist_d = fallback_d;

  if (prev_clip.w > 1e-4) {
    let prev_jitter = prev_camera.projection_matrix[2].xy;
    let prev_uv = (prev_clip.xy / prev_clip.w + prev_jitter) * vec2f(0.5, -0.5) + vec2f(0.5);
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0))) {
      hist_r = textureSampleLevel(prev_radiance, linear_sampler, prev_uv, 0.0);
      hist_d = textureSampleLevel(prev_depth, linear_sampler, prev_uv, 0.0);
      // Disocclusion rejection when foreground mountain/sky boundary shifts across pixel
      let base_px = id.xy * divisor;
      var min_z = 1.0;
      for (var dy = 0u; dy < divisor; dy++) {
        for (var dx = 0u; dx < divisor; dx++) {
          let p = min(base_px + vec2u(dx, dy), depth_dims - vec2u(1u));
          min_z = min(min_z, textureLoad(scene_depth, vec2i(p), 0));
        }
      }
      var cur_ep_km = 0.0;
      if (min_z > 0.0) {
        let ep = camera.view_projection_matrix_inverse * vec4f(ndc, min_z, 1.0);
        cur_ep_km = length(ep.xyz / ep.w - cam_world) * 0.001;
      }
      let sky_mismatch = (cur_ep_km == 0.0) != (hist_d.y == 0.0);
      let ep_jump = abs(cur_ep_km - hist_d.y) > max(0.35, cur_ep_km * 0.25);
      reproj_valid = !sky_mismatch && !ep_jump;
    }
  }

  if (is_active) {
    if (reproj_valid) {
      // Gentle jitter stabilization on freshly traced pixels with tight neighborhood clamp (zero ghosting!)
      let pad = (max_r - min_r) * 0.15 + vec4f(0.005);
      let clamped_hist = clamp(hist_r, min_r - pad, max_r + pad);
      let blended = mix(clamped_hist, cur_r, 0.42);
      textureStore(out_radiance, pixel, vec4f(max(blended.rgb, vec3f(0.0)), clamp(blended.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, cur_d);
    } else {
      textureStore(out_radiance, pixel, cur_r);
      textureStore(out_depth, pixel, cur_d);
    }
  } else {
    if (reproj_valid) {
      // Clamp reprojected history to active neighbor AABB to eliminate fast-motion ghosting trails!
      let pad = (max_r - min_r) * 0.25 + vec4f(0.01);
      let clamped_hist = clamp(hist_r, min_r - pad, max_r + pad);
      textureStore(out_radiance, pixel, vec4f(max(clamped_hist.rgb, vec3f(0.0)), clamp(clamped_hist.a, 0.0, 1.0)));
      textureStore(out_depth, pixel, hist_d);
    } else {
      textureStore(out_radiance, pixel, fallback_r);
      textureStore(out_depth, pixel, fallback_d);
    }
  }
}
`;

const CLOUD_NOISE_SIZE = 128;
const CLOUD_NOISE_SLICES = 64;
let cloudStbnPromise: Promise<Uint8Array<ArrayBuffer>> | undefined;

function loadCloudStbn(): Promise<Uint8Array<ArrayBuffer>> {
  if (!cloudStbnPromise) {
    cloudStbnPromise = (async () => {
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
        throw new Error("Cloud STBN asset has unsupported layout");
      }
      return new Uint8Array(image.source);
    })().catch((err: unknown) => {
      cloudStbnPromise = undefined;
      throw err;
    });
  }
  return cloudStbnPromise;
}

function cloudPlaceholderNoise(): Uint8Array<ArrayBuffer> {
  const n = CLOUD_NOISE_SIZE;
  const data = new Uint8Array(n * n * CLOUD_NOISE_SLICES);
  for (let s = 0; s < CLOUD_NOISE_SLICES; s++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const ign = (52.9829189 * ((0.06711056 * x + 0.00583715 * y) % 1)) % 1;
        data[(s * n + y) * n + x] = Math.floor((((ign + s * 0.6180339887) % 1) * 255) + 0.5);
      }
    }
  }
  return data;
}

export class CloudView {
  private products: CloudViewProducts | null = null;
  private divisor: 2 | 4 = 4;
  private internalWidth = 0;
  private internalHeight = 0;
  private readonly temporal: CloudTemporal;
  private resolved: readonly [GPUTexture, GPUTexture] | null = null;
  private raymarchPipe: PreparedComputePipeline | null = null;
  private resolvePipe: PreparedComputePipeline | null = null;
  private linearSampler: GPUSampler | null = null;
  private noise: GPUTexture | null = null;
  private noiseView: GPUTextureView | null = null;
  private stopped = false;
  private lastFence: Promise<unknown> = Promise.resolve();

  constructor(private readonly device: GPUDevice) {
    this.temporal = new CloudTemporal(device);
  }

  get luminance(): GPUTexture {
    if (!this.resolved) throw new Error("CloudView has not encoded output");
    return this.resolved[0];
  }

  get transmission(): GPUTexture {
    if (!this.resolved) throw new Error("CloudView has not encoded output");
    return this.resolved[1];
  }

  get output(): readonly [GPUTexture, GPUTexture] {
    return this.temporal.output;
  }

  /** Exact allocated View cloud VRAM bytes (strictly 0 when clouds are disabled, Anchor A5). */
  get allocatedBytes(): number {
    if (!this.products) return 0;
    const curBytes = this.products.luminance.width * this.products.luminance.height * 8 * 2 + 32;
    const noiseBytes = this.noise ? CLOUD_NOISE_SIZE * CLOUD_NOISE_SIZE * CLOUD_NOISE_SLICES : 0;
    return curBytes + this.temporal.allocatedBytes + noiseBytes;
  }

  get evidence() {
    const p = this.products;
    return p
      ? {
          width: p.luminance.width,
          height: p.luminance.height,
          divisor: this.divisor,
          currentBytes: p.luminance.width * p.luminance.height * 16,
          historyBytes: this.temporal.allocatedBytes,
          bytes: this.allocatedBytes,
        }
      : null;
  }

  private ensurePipelines(): void {
    if (this.raymarchPipe !== null) return;
    this.raymarchPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/Raymarch",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_RAYMARCH_WGSL }),
        entryPoint: "main",
      },
    });
    this.resolvePipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/TemporalResolve",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_TEMPORAL_RESOLVE_WGSL }),
        entryPoint: "main",
      },
    });
    this.linearSampler = this.device.createSampler({
      label: "Cloud/TemporalLinearClamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  private ensureNoise(): void {
    if (this.noise !== null) return;
    this.noise = this.device.createTexture({
      label: "Cloud/STBN jitter",
      size: [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.noiseView = this.noise.createView({ dimension: "2d-array" });
    this.uploadNoise(cloudPlaceholderNoise());
    void loadCloudStbn().then(
      (data) => {
        if (!this.stopped && this.noise) this.uploadNoise(data);
      },
      () => {}
    );
  }

  private uploadNoise(data: Uint8Array<ArrayBuffer>): void {
    if (!this.noise) return;
    this.device.queue.writeTexture(
      { texture: this.noise },
      data,
      { bytesPerRow: CLOUD_NOISE_SIZE, rowsPerImage: CLOUD_NOISE_SIZE },
      [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SLICES]
    );
  }

  async prepare(_diagnostics = false): Promise<void> {
    if (this.stopped) return;
    this.ensurePipelines();
    this.ensureNoise();
    await Promise.all([this.raymarchPipe!.prepare(), this.resolvePipe!.prepare()]);
  }

  allocate(
    width: number,
    height: number,
    _hasTransparency = false,
    _prefixBudgetBytes = 0,
    divisor: 1 | 2 | 3 | 4 = 4
  ): CloudViewProducts {
    const resolvedDiv: 2 | 4 = divisor <= 2 ? 2 : 4;
    const w = Math.max(1, Math.ceil(width / resolvedDiv));
    const h = Math.max(1, Math.ceil(height / resolvedDiv));
    const existing = this.products;
    if (
      existing &&
      existing.luminance.width === w &&
      existing.luminance.height === h &&
      this.divisor === resolvedDiv &&
      this.internalWidth === width &&
      this.internalHeight === height
    ) {
      return existing;
    }
    if (existing) this.release(this.lastFence);

    this.ensureNoise();
    this.temporal.allocate(w, h, PACKED_CAMERA_TYPE.size);
    const makeTex = (label: string) =>
      this.device.createTexture({
        label,
        size: [w, h],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });

    const parameters = this.device.createBuffer({
      label: "Cloud/ViewParameters",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(
      parameters,
      0,
      new Uint32Array([w, h, width, resolvedDiv, height, 0, 0, 0])
    );

    this.products = {
      luminance: makeTex("Cloud/CurrentRadiance"),
      transmission: makeTex("Cloud/CurrentDepth"),
      parameters,
    };
    this.divisor = resolvedDiv;
    this.internalWidth = width;
    this.internalHeight = height;
    return this.products;
  }

  encode(
    command: GPUCommandContext,
    selection: CloudSelection,
    camera: GPUBuffer,
    environmentParameters: GPUBuffer,
    depth: GPUTexture,
    transmittanceView: GPUTextureView,
    aerialView: GPUTextureView,
    lutSampler: GPUSampler,
    time = 0,
    key = "",
    reset = false
  ): void {
    const p = this.products;
    if (!p || this.stopped || !this.raymarchPipe || !this.resolvePipe || !this.noiseView) {
      throw new Error("CloudView requires prepared live products");
    }
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
      },
      aborted: () => {},
      failed: () => {
        this.stopped = true;
      },
    });

    const w = p.luminance.width;
    const h = p.luminance.height;
    const stride = selection.viewPhaseStride;
    const history = this.temporal.begin(
      command,
      camera,
      time,
      `${key}:${selection.historyKey}:d${this.divisor}:s${stride}`,
      reset,
      stride,
      selection.windAdvectXZ
    );

    recordNativeFact(command.gpu_encoder, "weather.gridPixels", w * h);

    const rayPipe = this.raymarchPipe.requirePrepared();
    const resPipe = this.resolvePipe.requirePrepared();
    const depthView = depth.createView();
    const curRadView = p.luminance.createView();
    const curDepView = p.transmission.createView();

    // Pass 1: Cloud/Raymarch (active Bayer tile only when history is valid; full grid on reset)
    const rayGroup0 = this.device.createBindGroup({
      layout: rayPipe.getBindGroupLayout(0),
      entries: cloudEntries(selection, 0, false),
    });
    const rayGroup1 = this.device.createBindGroup({
      layout: rayPipe.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: environmentParameters } },
        { binding: 2, resource: { buffer: p.parameters } },
        { binding: 3, resource: { buffer: history.settings } },
        { binding: 4, resource: transmittanceView },
        { binding: 5, resource: aerialView },
        { binding: 6, resource: lutSampler },
        { binding: 7, resource: depthView },
        { binding: 8, resource: this.noiseView },
        { binding: 9, resource: curRadView },
        { binding: 10, resource: curDepView },
      ],
    });
    const rayW = history.valid ? Math.ceil(w / stride) : w;
    const rayH = history.valid ? Math.ceil(h / stride) : h;
    const rayPass = beginNativeComputePass(command, 259, { label: "Cloud/Raymarch" });
    rayPass.setPipeline(rayPipe);
    rayPass.setBindGroup(0, rayGroup0);
    rayPass.setBindGroup(1, rayGroup1);
    rayPass.dispatchWorkgroups(Math.ceil(rayW / 8), Math.ceil(rayH / 8), 1);
    rayPass.end();

    // Pass 2: Cloud/TemporalResolve (full cloud grid reprojection + 3x3 variance clamp)
    const resGroup0 = this.device.createBindGroup({
      layout: resPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: history.previousCamera } },
        { binding: 2, resource: { buffer: p.parameters } },
        { binding: 3, resource: { buffer: history.settings } },
        { binding: 4, resource: curRadView },
        { binding: 5, resource: curDepView },
        { binding: 6, resource: history.previousRadiance.createView() },
        { binding: 7, resource: history.previousDepth.createView() },
        { binding: 8, resource: this.linearSampler! },
        { binding: 9, resource: depthView },
        { binding: 10, resource: history.outputRadiance.createView() },
        { binding: 11, resource: history.outputDepth.createView() },
      ],
    });
    const resPass = beginNativeComputePass(command, 260, { label: "Cloud/TemporalResolve" });
    resPass.setPipeline(resPipe);
    resPass.setBindGroup(0, resGroup0);
    resPass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
    resPass.end();

    this.resolved = [history.outputRadiance, history.outputDepth];
    this.temporal.finish(command, camera);
  }

  release(done: Promise<unknown>): void {
    const p = this.products;
    this.products = null;
    this.resolved = null;
    this.internalWidth = 0;
    this.internalHeight = 0;
    this.temporal.release(done);
    const n = this.noise;
    this.noise = null;
    this.noiseView = null;
    const dispose = () => {
      if (p) {
        p.luminance.destroy();
        p.transmission.destroy();
        p.parameters.destroy();
      }
      n?.destroy();
    };
    void done.then(dispose, dispose);
  }

  destroy(): void {
    this.stopped = true;
    this.release(this.lastFence);
  }
}
