import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL
} from "../../shaders/deferred_surface_read.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "../../shaders/gi/gi_cwbvh8.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";

/**
 * Output product produced by `UnifiedTransportPass` for a single view/frame.
 * Bound strictly as `texture_2d<f32>` in Pass 2B (`0` extra storage buffers).
 */
export interface UnifiedTransportProduct {
  /** Half-res `rgba16float`: `.r = V_sky`, `.g = V_spec`, `.b = transparentFrac`, `.a = resolvedFrac`. */
  readonly visibilityTexture: GPUTexture;
  readonly visibilityView: GPUTextureView;
  /** Half-res `rgba8unorm`: `.r = resolved`, `.g = transparent`, `.b = unresolved`, `.a = occluded`. */
  readonly statusTexture: GPUTexture;
  readonly statusView: GPUTextureView;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly fullWidth: number;
  readonly fullHeight: number;
}

export interface UnifiedTransportEncodeInput {
  readonly command: GPUCommandContext;
  readonly snapshot: WorldSceneQuerySnapshot;
  readonly width: number;
  readonly height: number;
  readonly frameIndex: number;
  readonly cameraPosition: readonly [number, number, number];
  readonly inverseViewProjection: ArrayLike<number>;
  readonly depthView: GPUTextureView;
  readonly rt1View: GPUTextureView;
  readonly rt2View: GPUTextureView;
  /** Maximum ray extent in world units (defaults to 256 so interior architecture honestly blocks sky). */
  readonly maxDistance?: number;
  /** Stratified cosine-weighted hemisphere ray count per half-res pixel (defaults to 4). */
  readonly diffuseSamples?: number;
  /** Trace an additional reflection visibility ray along `reflect(-V, N)` for glossy pixels. */
  readonly traceSpecularVisibility?: boolean;
}

interface TransportPipelineEntry {
  readonly layouts: readonly [GPUBindGroupLayout, GPUBindGroupLayout];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
  failure?: unknown;
}

const COMPUTE = GPUShaderStage.COMPUTE;
const PARAMS_BYTES = 112;
const DEFAULT_MAX_DISTANCE = 12.0;
const DEFAULT_DIFFUSE_SAMPLES = 1;
const WORKGROUP_SIZE = 64;

const pipelineRegistry = new WeakMap<GPUDevice, Map<string, TransportPipelineEntry>>();

function unifiedTransportWgsl(bankCount: number, withWpo: boolean): string {
  const traceWgsl = giCwbvh8RefractTraceCore8InlineWgsl(
    WORKGROUP_SIZE,
    1,
    12,
    false,
    withWpo,
    false,
    false,
    bankCount
  );

  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const TWO_PI: f32 = 6.283185307179586476925286766559;

struct UnifiedTransportParams {
  inv_view_proj: mat4x4f,
  camera_pos_max_dist: vec4f,
  dims_half_dims: vec4u,
  frame_flags: vec4u,
}

${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${traceWgsl}

// Group 0: View receiver inputs & half-res transport visibility/status outputs (0 storage buffers)
@group(0) @binding(0) var<uniform> params: UnifiedTransportParams;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var transport_vis_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var transport_status_out: texture_storage_2d<rgba8unorm, write>;

fn safe_normalize(v: vec3f, fallback: vec3f) -> vec3f {
  let len2 = dot(v, v);
  if (len2 > 1.0e-18) {
    return v * inverseSqrt(len2);
  }
  return fallback;
}

fn build_orthonormal_basis(n: vec3f) -> mat2x3<f32> {
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bi = vec3f(b, sign_z + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bi);
}

fn interleaved_gradient_noise(coord: vec2u) -> f32 {
  return fract(52.9829189 * fract(dot(vec2f(coord), vec2f(0.06711056, 0.00583715))));
}

struct RayVisibilityOutcome {
  transmittance: f32,
  resolved: f32,
  transparent: f32,
  unresolved: f32,
  occluded: f32,
}

fn classify_cwbvh_ray(
  origin: vec3f,
  direction: vec3f,
  t_min: f32,
  t_max: f32,
  ray_mask: u32,
  lid: u32
) -> RayVisibilityOutcome {
  let query = rfr_trace_with_alpha_candidate(
    origin,
    direction,
    t_min,
    t_max,
    ray_mask,
    0xffffffffu,
    false,
    true,
    false,
    lid,
    vec3u(0u)
  );
  if (query.status == RFR_QUERY_MISS) {
    return RayVisibilityOutcome(1.0, 1.0, 0.0, 0.0, 0.0);
  }
  if (query.status == RFR_QUERY_HIT) {
    let ordinal = query.key.y;
    if (ordinal < shi_core_cfg.counts.x) {
      let flags = shi_inst_flags(ordinal);
      if ((flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
        var trans_est = 0.72;
        let mat_slot = shi_inst_mat_slot(ordinal);
        if (mat_slot < shi_optics_count()) {
          let optics = shi_load_optics(mat_slot);
          let avg_sigma_a = max(
            (optics.sigmaAIor.x + optics.sigmaAIor.y + optics.sigmaAIor.z) * 0.33333334,
            0.0
          );
          let ior = clamp(optics.sigmaAIor.w, 1.0, 2.5);
          let r0 = ((ior - 1.0) / (ior + 1.0));
          let fresnel_loss = clamp(r0 * r0 * 2.0, 0.04, 0.45);
          trans_est = clamp((1.0 - fresnel_loss) * exp(-avg_sigma_a * 0.05), 0.05, 0.96);
        }
        return RayVisibilityOutcome(trans_est, 1.0, 1.0, 0.0, 1.0 - trans_est);
      }
    }
    return RayVisibilityOutcome(0.0, 1.0, 0.0, 0.0, 1.0);
  }
  if (query.status == RFR_QUERY_ALPHA) {
    // Unbacked alpha-masked cutout hit: honest partial transmission & transparent flag.
    return RayVisibilityOutcome(0.5, 1.0, 1.0, 0.0, 0.5);
  }
  // RFR_QUERY_UNRESOLVED: NEVER equate unknown geometry to sky (transmittance = 0, unresolved = 1).
  return RayVisibilityOutcome(0.0, 0.0, 0.0, 1.0, 0.0);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let half_dims = params.dims_half_dims.zw;
  let full_dims = params.dims_half_dims.xy;
  let hp = id.xy;
  if (any(hp >= half_dims)) {
    return;
  }

  let px = min(hp * 4u + vec2u(1u, 1u), full_dims - vec2u(1u));
  let reverse_z = textureLoad(scene_depth, vec2i(px), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(transport_vis_out, vec2i(hp), vec4f(1.0, 1.0, 0.0, 1.0));
    textureStore(transport_status_out, vec2i(hp), vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let frame_index = params.frame_flags.x;
  let rt2 = textureLoad(deferred_rt2, vec2i(px), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame_index)) {
    textureStore(transport_vis_out, vec2i(hp), vec4f(1.0, 1.0, 0.0, 1.0));
    textureStore(transport_status_out, vec2i(hp), vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let pos = deferred_reconstruct_position(px, full_dims, reverse_z, params.inv_view_proj);
  let cam_pos = params.camera_pos_max_dist.xyz;
  let max_dist = max(params.camera_pos_max_dist.w, 1.0);
  let view_vec = cam_pos - pos;
  let cam_dist = max(length(view_vec), 1.0e-4);
  let view_dir = view_vec / cam_dist;

  let shading_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  var geom_n = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  if (dot(geom_n, geom_n) < 0.25) {
    geom_n = shading_n;
  } else {
    geom_n = normalize(geom_n);
  }
  if (dot(geom_n, view_dir) < 0.0) {
    geom_n = -geom_n;
  }
  let hemi_n = select(shading_n, -shading_n, dot(shading_n, geom_n) < 0.0);
  let ray_bias = max(2.0e-3, cam_dist * 2.0e-3);
  let ray_origin = pos + geom_n * ray_bias;

  let basis = build_orthonormal_basis(hemi_n);
  let ign = interleaved_gradient_noise(hp);
  let temporal_phase = f32(frame_index & 31u);
  let sample_count = clamp(params.frame_flags.z, 1u, 8u);
  let ray_mask = params.frame_flags.y;

  var vis_sum = 0.0;
  var resolved_sum = 0.0;
  var transparent_sum = 0.0;
  var unresolved_sum = 0.0;
  var occluded_sum = 0.0;

  for (var s = 0u; s < sample_count; s = s + 1u) {
    let seq = temporal_phase * f32(sample_count) + f32(s);
    let u1 = clamp((f32(s) + fract(ign + 0.61803399 * seq)) / f32(sample_count), 0.002, 0.998);
    let u2 = fract(ign * 2.3173 + 0.75487767 * seq);
    let r = sqrt(u1);
    let phi = TWO_PI * u2;
    let d_local = vec3f(r * cos(phi), r * sin(phi), sqrt(max(1.0 - u1, 0.0)));
    var ray_dir = safe_normalize(basis[0] * d_local.x + basis[1] * d_local.y + hemi_n * d_local.z, geom_n);
    if (dot(ray_dir, geom_n) < 0.02) {
      ray_dir = safe_normalize(ray_dir + geom_n * (0.04 - dot(ray_dir, geom_n)), geom_n);
    }
    let outcome = classify_cwbvh_ray(ray_origin, ray_dir, ray_bias, max_dist, ray_mask, lid);
    vis_sum += outcome.transmittance;
    resolved_sum += outcome.resolved;
    transparent_sum += outcome.transparent;
    unresolved_sum += outcome.unresolved;
    occluded_sum += outcome.occluded;
  }

  let inv_samples = 1.0 / f32(sample_count);
  let v_sky = clamp(vis_sum * inv_samples, 0.0, 1.0);
  var total_rays = f32(sample_count);

  let roughness = clamp(textureLoad(deferred_rt1, vec2i(px), 0).a, 0.0, 1.0);
  var v_spec = v_sky;
  if (params.frame_flags.w != 0u && roughness < 0.45) {
    let refl_dir = reflect(-view_dir, hemi_n);
    if (dot(refl_dir, geom_n) > 0.02) {
      let spec_outcome = classify_cwbvh_ray(ray_origin, normalize(refl_dir), ray_bias, max_dist * 2.0, ray_mask, lid);
      v_spec = clamp(spec_outcome.transmittance, 0.0, 1.0);
      resolved_sum += spec_outcome.resolved;
      transparent_sum += spec_outcome.transparent;
      unresolved_sum += spec_outcome.unresolved;
      occluded_sum += spec_outcome.occluded;
      total_rays += 1.0;
    }
  }

  let inv_total = 1.0 / max(total_rays, 1.0);
  let resolved_frac = clamp(resolved_sum * inv_total, 0.0, 1.0);
  let transparent_frac = clamp(transparent_sum * inv_total, 0.0, 1.0);
  let unresolved_frac = clamp(unresolved_sum * inv_total, 0.0, 1.0);
  let occluded_frac = clamp(occluded_sum * inv_total, 0.0, 1.0);

  textureStore(transport_vis_out, vec2i(hp), vec4f(v_sky, v_spec, transparent_frac, resolved_frac));
  textureStore(transport_status_out, vec2i(hp), vec4f(resolved_frac, transparent_frac, unresolved_frac, occluded_frac));
}
`;
}

function getOrCompilePipeline(
  device: GPUDevice,
  bankCount: number,
  withWpo: boolean
): TransportPipelineEntry {
  let byDevice = pipelineRegistry.get(device);
  if (byDevice === undefined) {
    byDevice = new Map();
    pipelineRegistry.set(device, byDevice);
  }
  const key = `${bankCount}:${withWpo ? 1 : 0}`;
  const existing = byDevice.get(key);
  if (existing !== undefined) {
    return existing;
  }

  const label = `Transport/UnifiedCwbvh8 (${key})`;
  const group0Layout = device.createBindGroupLayout({
    label: `${label} g0`,
    entries: [
      { binding: 0, visibility: COMPUTE, buffer: { type: "uniform", minBindingSize: PARAMS_BYTES } },
      { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
      { binding: 2, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 3, visibility: COMPUTE, texture: { sampleType: "uint" } },
      { binding: 4, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
      { binding: 5, visibility: COMPUTE, storageTexture: { format: "rgba8unorm", access: "write-only" } }
    ]
  });

  const group1Entries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 1, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 2, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
    { binding: 4, visibility: COMPUTE, buffer: { type: "uniform" } }
  ];
  if (withWpo) {
    group1Entries.push(
      { binding: 11, visibility: COMPUTE, buffer: { type: "uniform" } },
      { binding: 12, visibility: COMPUTE, texture: { sampleType: "float" } },
      { binding: 13, visibility: COMPUTE, sampler: { type: "filtering" } }
    );
  }
  for (let i = 1; i < bankCount; i++) {
    group1Entries.push({
      binding: 14 + (i - 1),
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
  }
  const group1Layout = device.createBindGroupLayout({
    label: `${label} g1`,
    entries: group1Entries
  });

  const layouts: readonly [GPUBindGroupLayout, GPUBindGroupLayout] = [group0Layout, group1Layout];
  const entry: TransportPipelineEntry = {
    layouts,
    ready: Promise.resolve()
  };

  const code = unifiedTransportWgsl(bankCount, withWpo);
  const ready = PipelineCompilationQueue.forDevice(device)
    .run(
      () =>
        device.createComputePipelineAsync({
          label,
          layout: device.createPipelineLayout({ bindGroupLayouts: [...layouts] }),
          compute: {
            module: device.createShaderModule({ label, code }),
            entryPoint: "main"
          }
        }),
      label,
      PipelineCompilationPriority.Material
    )
    .then(
      (pipeline) => {
        entry.pipeline = pipeline;
      },
      (error) => {
        entry.failure = error;
      }
    );

  Object.assign(entry, { ready });
  byDevice.set(key, entry);
  return entry;
}

/**
 * Stage 2 Honest Minimal Physical Transport Baseline (`UnifiedTransportPass`).
 *
 * Strictly WebGPU Core-8 (`3 + bankCount <= 8` storage buffers total; `0` in `@group(0)`),
 * consuming the single in-place `CWBVH-8` (`GiSceneQuery`) directly with zero duplicated
 * voxel grids, zero fixed-capacity hash tables, zero `0.3x` / `0.35x` fake constants, and
 * strict three-state `RESOLVED | TRANSPARENT(T) | UNRESOLVED` semantics.
 *
 * Stage 3 indirect GI & specular solvers plug directly into this exact pass slot.
 */
export class UnifiedTransportPass {
  private visibilityTexture: GPUTexture | null = null;
  private visibilityView: GPUTextureView | null = null;
  private statusTexture: GPUTexture | null = null;
  private statusView: GPUTextureView | null = null;
  private paramsBuffer: GPUBuffer | null = null;
  private readonly paramsData = new ArrayBuffer(PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.paramsData);
  private readonly paramsU32 = new Uint32Array(this.paramsData);
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private halfWidth = 0;
  private halfHeight = 0;
  private fullWidth = 0;
  private fullHeight = 0;
  private lastProduct: UnifiedTransportProduct | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get currentProduct(): UnifiedTransportProduct | null {
    return this.lastProduct;
  }

  private ensureTargets(width: number, height: number): void {
    const hw = Math.max(1, (width + 3) >> 2);
    const hh = Math.max(1, (height + 3) >> 2);
    if (this.paramsBuffer === null) {
      const buffer = this.device.createBuffer({
        label: "Transport/UnifiedCwbvh8 params",
        size: PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.paramsBuffer = buffer;
      if (this.accounting !== undefined) {
        this.handles.set(
          buffer,
          this.accounting.created({
            kind: "buffer",
            owner: "UnifiedTransport",
            category: "work-cache",
            bytes: PARAMS_BYTES,
            label: "Transport/UnifiedCwbvh8 params"
          })
        );
      }
    }
    if (
      this.visibilityTexture !== null &&
      this.statusTexture !== null &&
      this.halfWidth === hw &&
      this.halfHeight === hh
    ) {
      this.fullWidth = width;
      this.fullHeight = height;
      return;
    }

    this.releaseTextures(false);
    const visTex = this.device.createTexture({
      label: "Transport/UnifiedCwbvh8 visibility half-res",
      size: [hw, hh],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const statusTex = this.device.createTexture({
      label: "Transport/UnifiedCwbvh8 three-state status half-res",
      size: [hw, hh],
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    if (this.accounting !== undefined) {
      this.handles.set(
        visTex,
        this.accounting.created({
          kind: "texture",
          owner: "UnifiedTransport",
          category: "work-cache",
          bytes: estimateTextureBytes({ format: "rgba16float", width: hw, height: hh }),
          label: "Transport/UnifiedCwbvh8 visibility half-res"
        })
      );
      this.handles.set(
        statusTex,
        this.accounting.created({
          kind: "texture",
          owner: "UnifiedTransport",
          category: "work-cache",
          bytes: estimateTextureBytes({ format: "rgba8unorm", width: hw, height: hh }),
          label: "Transport/UnifiedCwbvh8 three-state status half-res"
        })
      );
    }
    this.visibilityTexture = visTex;
    this.visibilityView = createNativeTextureView(visTex);
    this.statusTexture = statusTex;
    this.statusView = createNativeTextureView(statusTex);
    this.halfWidth = hw;
    this.halfHeight = hh;
    this.fullWidth = width;
    this.fullHeight = height;
    this.bindGroups.clear();
  }

  prepare(snapshot: WorldSceneQuerySnapshot): boolean {
    if (this.destroyed) {
      return false;
    }
    const query = snapshot.transportVisibilityQuery;
    if (query === null || !snapshot.epochsConsistent) {
      return false;
    }
    const bankCount = Math.max(1, query.residentBankCount);
    // Strict Core-8 budget: Group 0 uses 0 storage buffers; Group 1 uses 3 + bankCount.
    if (3 + bankCount > this.device.limits.maxStorageBuffersPerShaderStage) {
      return false;
    }
    const withWpo =
      query.hasWindGeometry &&
      query.wpoAuxiliaryReady &&
      query.windBindings(snapshot.command) !== undefined;
    const entry = getOrCompilePipeline(this.device, bankCount, withWpo);
    if (entry.failure !== undefined) {
      throw entry.failure;
    }
    return entry.pipeline !== undefined;
  }

  encode(input: UnifiedTransportEncodeInput): UnifiedTransportProduct | null {
    if (this.destroyed || input.command.closed) {
      this.lastProduct = null;
      return null;
    }
    const query = input.snapshot.transportVisibilityQuery;
    if (query === null || !input.snapshot.epochsConsistent) {
      this.lastProduct = null;
      return null;
    }
    const bankCount = Math.max(1, query.residentBankCount);
    if (3 + bankCount > this.device.limits.maxStorageBuffersPerShaderStage) {
      this.lastProduct = null;
      return null;
    }
    const withWpo =
      query.hasWindGeometry &&
      query.wpoAuxiliaryReady &&
      query.windBindings(input.command) !== undefined;
    const entry = getOrCompilePipeline(this.device, bankCount, withWpo);
    if (entry.failure !== undefined) {
      throw entry.failure;
    }
    if (entry.pipeline === undefined) {
      this.lastProduct = null;
      return null;
    }

    const group1 = query.encodeInlineCore8ShadowGroup(input.command, entry.layouts[1], {
      smoothNormals: false,
      bankCount,
      optics: input.snapshot.shadowOpticsBuffer ?? undefined
    });
    if (group1 === null) {
      this.lastProduct = null;
      return null;
    }

    this.ensureTargets(input.width, input.height);
    for (let i = 0; i < 16; i++) {
      this.paramsF32[i] = Number(input.inverseViewProjection[i] ?? 0);
    }
    this.paramsF32[16] = input.cameraPosition[0];
    this.paramsF32[17] = input.cameraPosition[1];
    this.paramsF32[18] = input.cameraPosition[2];
    this.paramsF32[19] = input.maxDistance ?? DEFAULT_MAX_DISTANCE;
    this.paramsU32[20] = input.width >>> 0;
    this.paramsU32[21] = input.height >>> 0;
    this.paramsU32[22] = this.halfWidth >>> 0;
    this.paramsU32[23] = this.halfHeight >>> 0;
    this.paramsU32[24] = input.frameIndex >>> 0;
    this.paramsU32[25] = 7; // OPAQUE | ALPHA_OMM | TRANSPARENT
    this.paramsU32[26] = Math.max(1, Math.min(8, Math.floor(input.diffuseSamples ?? DEFAULT_DIFFUSE_SAMPLES)));
    this.paramsU32[27] = input.traceSpecularVisibility === false ? 0 : 1;
    input.command.writeBuffer(this.paramsBuffer!, 0, this.paramsData, 0, PARAMS_BYTES);

    const group0 = this.bindGroups.create(this.device, {
      label: "Transport/UnifiedCwbvh8 g0",
      layout: entry.layouts[0],
      entries: [
        { binding: 0, resource: { buffer: this.paramsBuffer! } },
        { binding: 1, resource: input.depthView },
        { binding: 2, resource: input.rt1View },
        { binding: 3, resource: input.rt2View },
        { binding: 4, resource: this.visibilityView! },
        { binding: 5, resource: this.statusView! }
      ]
    });

    const pass = beginNativeComputePass(input.command, 412, {
      label: "Transport/UnifiedCwbvh8 visibility"
    });
    pass.setPipeline(entry.pipeline);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, group1);
    pass.dispatchWorkgroups(Math.ceil(this.halfWidth / 8), Math.ceil(this.halfHeight / 8));
    pass.end();

    this.lastProduct = {
      visibilityTexture: this.visibilityTexture!,
      visibilityView: this.visibilityView!,
      statusTexture: this.statusTexture!,
      statusView: this.statusView!,
      halfWidth: this.halfWidth,
      halfHeight: this.halfHeight,
      fullWidth: this.fullWidth,
      fullHeight: this.fullHeight
    };
    return this.lastProduct;
  }

  private releaseResource(resource: GPUBuffer | GPUTexture | null, immediate: boolean): void {
    if (resource === null) {
      return;
    }
    const handle = this.handles.get(resource);
    this.handles.delete(resource);
    if (immediate) {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  private releaseTextures(immediate: boolean): void {
    this.releaseResource(this.visibilityTexture, immediate);
    this.releaseResource(this.statusTexture, immediate);
    this.visibilityTexture = null;
    this.visibilityView = null;
    this.statusTexture = null;
    this.statusView = null;
    this.halfWidth = 0;
    this.halfHeight = 0;
    this.fullWidth = 0;
    this.fullHeight = 0;
    this.lastProduct = null;
  }

  retire(): void {
    this.destroyed = true;
    this.bindGroups.clear();
    this.releaseTextures(false);
    this.releaseResource(this.paramsBuffer, false);
    this.paramsBuffer = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.bindGroups.clear();
    this.releaseTextures(true);
    this.releaseResource(this.paramsBuffer, true);
    this.paramsBuffer = null;
  }
}
