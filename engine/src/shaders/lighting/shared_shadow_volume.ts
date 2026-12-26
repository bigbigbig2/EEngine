import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
/**
 * Card H2 (V2-H2-Ultra Pillar 4): Shared `64x36x32` Froxel / Forward-Transparency Shadow Volume.
 *
 * Unifies direct volumetric & forward-transparent sun visibility into ONE compact double-buffered
 * `rgba16float` 3D grid (`2 x 64 x 36 x 32 x 8 B = 1,179,648 B = 1.125 MiB`), strictly `0 Pass / 0 B`
 * when neither shadowed Froxel Fog nor forward Transparency is active.
 *
 * Each froxel combines:
 *   - Short-range inline `Merged-CWBVH-8` (`sh_trace_shadow_ray`, `[0, 39 m]` smooth handoff to `[45 m]`)
 *     including generic arbitrary-mesh dual-interface Fresnel + Beer-Lambert RGB tint for stained/colored glass
 *     (zero primitive/cylinder caustic hacks!).
 *   - `VSM 2.0` borderless single-pool directional shadow (`vsm_sample_directional`).
 *   - `16 m` Cloud BSM (`cloud_solar_world`) when volumetric clouds are active.
 *
 * Evaluated at `0.5 ray/froxel/frame` via 3D spatiotemporal checkerboard (`((x ^ y ^ z ^ frame) & 1) == 0`)
 * with previous-frame frustum reprojection (`alpha = 0.25` active / reuse history on inactive).
 * Consumed with ONE hardware trilinear lookup by BOTH `FogView/InjectAndScatter` (colored volumetric light
 * beams!) and `NativeTransparency` (ready for Card I/M6).
 */
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { giInlineShadowAlphaAppendWgsl,giInlineShadowAlphaReadWgsl } from "../gi/gi_inline_shadow_alpha.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";

export const SHARED_SHADOW_VOLUME_DIMS = Object.freeze([64, 36, 32] as const);
export const SHARED_SHADOW_VOLUME_FORMAT = "rgba16float" as const;
/** Double-buffered `64 x 36 x 32` `rgba16float` (8 B/froxel x 2) = 1,179,648 B (1.125 MiB). */
export const SHARED_SHADOW_VOLUME_BYTES =
  2 *
  SHARED_SHADOW_VOLUME_DIMS[0] *
  SHARED_SHADOW_VOLUME_DIMS[1] *
  SHARED_SHADOW_VOLUME_DIMS[2] *
  8;
export const SHARED_SHADOW_VOLUME_PARAMS_BYTES = 256;

export const NATIVE_SHARED_SHADOW_VOLUME_BINDING = 13;
export const NATIVE_SHARED_SHADOW_PARAMS_BINDING = 28;

export const SHARED_SHADOW_VOLUME_FLAGS = Object.freeze({
  active: 1 << 0,
  historyValid: 1 << 1,
  vsmActive: 1 << 2,
  cloudsActive: 1 << 3,
  cwbvhActive: 1 << 4,
  transmissive: 1 << 5
} as const);

export interface SharedShadowVolumeParamsInput {
  readonly inverseViewProjection: ArrayLike<number>;
  readonly prevViewProjection: ArrayLike<number>;
  readonly currViewProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly nearDistance: number;
  readonly farDistance: number;
  readonly frameIndex: number;
  readonly active: boolean;
  readonly historyValid: boolean;
  readonly vsmActive: boolean;
  readonly cloudsActive: boolean;
  readonly cwbvhActive: boolean;
  readonly transmissive: boolean;
  readonly cwbvhMaxDist?: number;
  readonly temporalAlpha?: number;
}

/**
 * Exponential froxel slice-to-depth mapping (matches `FogView` `fog_slice_to_depth` exactly so
 * near-field 0.5..45 m gets high Z precision while reaching 300 m for far god rays).
 */
export function sharedShadowSliceToDepthCpu(sliceNorm: number, near: number, far: number): number {
  const n = Math.max(near, 0.05);
  const f = Math.max(far, n + 1.0);
  const s = Math.max(0, Math.min(1, sliceNorm));
  return n * Math.pow(f / n, s);
}

/** Inverse exponential depth-to-slice mapping `[0, 1]`. */
export function sharedShadowDepthToSliceCpu(linearDepth: number, near: number, far: number): number {
  const n = Math.max(near, 0.05);
  const f = Math.max(far, n + 1.0);
  const d = Math.max(n, Math.min(f, linearDepth));
  return Math.log(d / n) / Math.max(Math.log(f / n), 1e-6);
}

/**
 * Pure CPU exact mirror of generic arbitrary-mesh dual-interface Schlick Fresnel + Beer-Lambert RGB
 * transmittance (`gi_cwbvh8.ts:sh_inline_fresnel_t` + `exp(-sigma_a * slabDist)`). Zero primitive hacks.
 */
export function evaluateBeerLambertDualFresnelCpu(input: {
  readonly sigmaA: readonly [number, number, number];
  readonly ior: number;
  readonly pathLengthM: number;
  readonly cosEnter: number;
  readonly cosExit?: number;
}): readonly [number, number, number] {
  const fresnelT = (cosT: number, ior: number): number => {
    const eta = Math.max(ior, 1.0);
    const r0 = (eta - 1.0) / (eta + 1.0);
    const f0 = r0 * r0;
    const om = Math.max(0, Math.min(1, 1 - Math.max(0, Math.min(1, cosT))));
    const f = f0 + (1 - f0) * om * om * om * om * om;
    return Math.max(0, Math.min(1, 1 - f));
  };
  const d = Math.max(0.001, input.pathLengthM);
  const tF0 = fresnelT(input.cosEnter, input.ior);
  const tF1 = fresnelT(input.cosExit ?? input.cosEnter, input.ior);
  const fProd = tF0 * tF1;
  return [
    Math.exp(-Math.max(0, input.sigmaA[0]) * d) * fProd,
    Math.exp(-Math.max(0, input.sigmaA[1]) * d) * fProd,
    Math.exp(-Math.max(0, input.sigmaA[2]) * d) * fProd
  ];
}

export function packSharedShadowVolumeParams(
  input: SharedShadowVolumeParamsInput,
  target = new ArrayBuffer(SHARED_SHADOW_VOLUME_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  for (let i = 0; i < 16; i++) {
    f32[i] = Number(input.inverseViewProjection[i] ?? 0);
    f32[16 + i] = Number(input.prevViewProjection[i] ?? 0);
    f32[32 + i] = Number(input.currViewProjection[i] ?? 0);
  }
  const near = Math.max(0.1, input.nearDistance);
  const far = Math.max(near + 1.0, input.farDistance);
  const invLogRatio = 1.0 / Math.max(Math.log(far / near), 1e-6);
  // vec4f camera_near (offset 48)
  f32[48] = input.cameraPosition[0];
  f32[49] = input.cameraPosition[1];
  f32[50] = input.cameraPosition[2];
  f32[51] = near;
  // vec4f sun_dir_far (offset 52)
  const slen = Math.hypot(
    input.sunDirectionToLight[0],
    input.sunDirectionToLight[1],
    input.sunDirectionToLight[2]
  ) || 1;
  f32[52] = input.sunDirectionToLight[0] / slen;
  f32[53] = input.sunDirectionToLight[1] / slen;
  f32[54] = input.sunDirectionToLight[2] / slen;
  f32[55] = far;
  // vec4f ranges (offset 56): inv_log_ratio, cwbvh_max_dist, temporal_alpha, 0
  f32[56] = invLogRatio;
  f32[57] = Math.max(4.0, input.cwbvhMaxDist ?? 45.0);
  f32[58] = Math.max(0.05, Math.min(1.0, input.temporalAlpha ?? 0.25));
  f32[59] = 0;

  let flags = 0;
  if (input.active) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.active;
  }
  if (input.historyValid) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.historyValid;
  }
  if (input.vsmActive) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.vsmActive;
  }
  if (input.cloudsActive) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.cloudsActive;
  }
  if (input.cwbvhActive) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.cwbvhActive;
  }
  if (input.transmissive) {
    flags |= SHARED_SHADOW_VOLUME_FLAGS.transmissive;
  }

  // vec4u dims_flags (offset 60): w, h, d, flags_and_frame
  u32[60] = SHARED_SHADOW_VOLUME_DIMS[0];
  u32[61] = SHARED_SHADOW_VOLUME_DIMS[1];
  u32[62] = SHARED_SHADOW_VOLUME_DIMS[2];
  u32[63] = ((flags & 0xff) | ((input.frameIndex & 0x00ffffff) << 8)) >>> 0;
  return target;
}

/** Shared WGSL consumer helper used by BOTH `FogView/InjectAndScatter` and `NativeTransparency`. */
export const SHARED_SHADOW_VOLUME_CONSUMER_WGSL = /* wgsl */ `
struct SharedShadowVolumeParams {
  inv_view_proj: mat4x4f,
  prev_view_proj: mat4x4f,
  curr_view_proj: mat4x4f,
  camera_near: vec4f,
  sun_dir_far: vec4f,
  ranges: vec4f,
  dims_flags: vec4u,
}

fn shared_shadow_volume_is_active(p: SharedShadowVolumeParams) -> bool {
  return (p.dims_flags.w & ${SHARED_SHADOW_VOLUME_FLAGS.active}u) != 0u;
}

fn shared_shadow_volume_depth_to_slice(linear_depth: f32, p: SharedShadowVolumeParams) -> f32 {
  let near_d = max(p.camera_near.w, 0.05);
  let far_d = max(p.sun_dir_far.w, near_d + 1.0);
  let d = clamp(linear_depth, near_d, far_d);
  return clamp(log(d / near_d) * p.ranges.x, 0.0, 1.0);
}

// Hardware trilinear is exact on a proved valid volume. If any texel is still
// pending, test every actually weighted tap; a missing tap never becomes sky.
fn shared_shadow_volume_sample_checked(uvw:vec3f,vol:texture_3d<f32>,samp:sampler,pending:bool)->vec4f {
  if !pending {return textureSampleLevel(vol,samp,uvw,0.0);}
  let dims=vec3i(textureDimensions(vol,0));
  let c=clamp(uvw*vec3f(dims)-vec3f(0.5),vec3f(0.0),vec3f(dims-vec3i(1)));
  let base=vec3i(floor(c));let f=fract(c);
  var total=vec4f(0.0);
  for(var z=0u;z<2u;z++){
    for(var y=0u;y<2u;y++){
      for(var x=0u;x<2u;x++){
        let w=select(1.0-f.x,f.x,x==1u)*select(1.0-f.y,f.y,y==1u)*select(1.0-f.z,f.z,z==1u);
        if w>0.0 {
          let tap=textureLoad(vol,min(base+vec3i(i32(x),i32(y),i32(z)),dims-vec3i(1)),0);
          if any(tap<vec4f(0.0)){return vec4f(-1.0);}
          total+=tap*w;
        }
      }
    }
  }
  return total;
}

fn shared_shadow_volume_sample_uvw(
  screen_uv: vec2f,
  linear_depth: f32,
  p: SharedShadowVolumeParams,
  vol: texture_3d<f32>,
  lin_sampler: sampler
) -> vec4f {
  let w_coord = shared_shadow_volume_depth_to_slice(linear_depth, p);
  let uvw = vec3f(clamp(screen_uv, vec2f(0.0), vec2f(1.0)), w_coord);
  return shared_shadow_volume_sample_checked(uvw,vol,lin_sampler,(bitcast<u32>(p.ranges.w)&0x3fffffffu)!=0u);
}

fn shared_shadow_volume_sample_world(
  world_pos: vec3f,
  linear_depth: f32,
  p: SharedShadowVolumeParams,
  vol: texture_3d<f32>,
  lin_sampler: sampler
) -> vec4f {
  let clip = p.curr_view_proj * vec4f(world_pos, 1.0);
  if (clip.w <= 1.0e-5) {
    let c_back = shared_shadow_volume_sample_checked(vec3f(0.5,0.5,0.30),vol,lin_sampler,(bitcast<u32>(p.ranges.w)&0x3fffffffu)!=0u);
    return vec4f(vec3f(c_back.a), c_back.a);
  }
  let ndc = clip.xy / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let view_z = select(linear_depth, clip.w, clip.w > 0.02);
  let s_in = shared_shadow_volume_sample_uvw(uv, view_z, p, vol, lin_sampler);
  let out_dist = max(max(-uv.x, uv.x - 1.0), max(-uv.y, uv.y - 1.0));
  if (out_dist > 0.0) {
    let c_ref = shared_shadow_volume_sample_checked(vec3f(0.5,0.5,0.30),vol,lin_sampler,(bitcast<u32>(p.ranges.w)&0x3fffffffu)!=0u);
    if any(s_in<vec4f(0.0)) || any(c_ref<vec4f(0.0)) {return vec4f(-1.0);}
    let w_out = clamp(out_dist * 6.0, 0.0, 1.0);
    return mix(s_in, vec4f(vec3f(c_ref.a), c_ref.a), w_out);
  }
  return s_in;
}
`;

/** Reuse the reserved ranges.w word in the existing 256B owner. During
 * production high bit is previous invalidity, low bits current pending count. */
export const SHARED_SHADOW_VOLUME_STATUS_RESET_WGSL=/* wgsl */`
@group(0) @binding(0) var<storage,read_write> params:array<atomic<u32>>;
@compute @workgroup_size(1)
fn main(){let old=atomicLoad(&params[59u])&0x3fffffffu; atomicStore(&params[59u],select(0u,0x80000000u,old!=0u));}
`;

export function sharedShadowVolumeWgsl(options: {
  readonly vsm: boolean;
  readonly clouds: boolean;
  readonly cwbvh: boolean;
  readonly transmissive: boolean;
  readonly alphaMode?: "base"|"append"|"resolve";
  readonly qualifiedStatus?: boolean;
  readonly withWpo?: boolean;
  readonly partial?: boolean;
}): string {
  const { vsm, clouds, cwbvh, transmissive } = options;
  const mode=options.alphaMode??"base";
  const status=options.qualifiedStatus===true;
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u`;

  const vsmBlock = vsm
    ? /* wgsl */ `
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${vsmSamplingWgsl(false, "point")}
@group(0) @binding(4) var<uniform> vsm_constants: VsmSamplingConstants;
@group(0) @binding(5) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(0) @binding(6) var vsm_atlas_depth: texture_depth_2d;
@group(0) @binding(7) var vsm_atlas_sampler: sampler;
`
    : "";

  const cloudBlock = clouds ? cloudBindingsWgsl(0, 8, true) : "";

  const cwbvhBlock = cwbvh && mode!=="resolve" ? giMissingLeafFeedbackWgsl(giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false, true, false, undefined, false, false, options.withWpo), options.partial === true) : "";

  return /* wgsl */ `
${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}
${vsmBlock}
${cloudBlock}
${cwbvhBlock}
${mode==="append" ? giInlineShadowAlphaAppendWgsl(0,10,11)+"@group(0) @binding(12) var<uniform> alpha_chunk:vec4u;" : ""}
${mode==="resolve" ? giInlineShadowAlphaReadWgsl(1,0,1,2) : ""}
${status ? `
struct ShvStorageParams {
  inv_view_proj:mat4x4f,prev_view_proj:mat4x4f,curr_view_proj:mat4x4f,
  camera_near:vec4f,sun_dir_far:vec4f,ranges_xyz:vec3f,status:atomic<u32>,dims_flags:vec4u
}
@group(0) @binding(0) var<storage,read_write> shv_storage:ShvStorageParams;
var<private> shv_params:SharedShadowVolumeParams;
fn shv_load_params(){
  shv_params=SharedShadowVolumeParams(shv_storage.inv_view_proj,shv_storage.prev_view_proj,shv_storage.curr_view_proj,
    shv_storage.camera_near,shv_storage.sun_dir_far,vec4f(shv_storage.ranges_xyz,bitcast<f32>(atomicLoad(&shv_storage.status))),shv_storage.dims_flags);
}` : "@group(0) @binding(0) var<uniform> shv_params:SharedShadowVolumeParams;"}

@group(0) @binding(1) var prev_shadow_volume: texture_3d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;
@group(0) @binding(3) var curr_shadow_volume: texture_storage_3d<rgba16float, write>;

fn shv_slice_to_depth(slice_norm: f32) -> f32 {
  let near_d = max(shv_params.camera_near.w, 0.05);
  let far_d = max(shv_params.sun_dir_far.w, near_d + 1.0);
  return near_d * pow(far_d / near_d, clamp(slice_norm, 0.0, 1.0));
}

fn shv_world_from_uv_depth(uv: vec2f, linear_depth: f32) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  // Reverse-Z near plane (z = 1.0) stays strictly finite for infinite-far projections.
  let near_p = shv_params.inv_view_proj * vec4f(ndc, 1.0, 1.0);
  let near_pw = near_p.xyz / max(abs(near_p.w), 1.0e-6) * select(1.0, -1.0, near_p.w < 0.0);
  let cam = shv_params.camera_near.xyz;
  let ray = normalize(near_pw - cam);
  // Align linear Z depth along camera forward axis (unit ray scaled by linear_depth / cos_angle).
  let ctr_h = shv_params.inv_view_proj * vec4f(0.0, 0.0, 1.0, 1.0);
  let ctr_w = ctr_h.xyz / max(abs(ctr_h.w), 1.0e-6) * select(1.0, -1.0, ctr_h.w < 0.0);
  let cam_fwd = normalize(ctr_w - cam);
  let cos_a = max(dot(ray, cam_fwd), 0.15);
  return cam + ray * (linear_depth / cos_a);
}

fn shv_hash3(c: vec3u, frame: u32) -> f32 {
  var x = (c.x * 73856093u) ^ (c.y * 19349663u) ^ (c.z * 83492791u) ^ (frame * 2654435761u);
  x = (x ^ (x >> 16u)) * 0x45d9f3bu;
  x = (x ^ (x >> 16u)) * 0x45d9f3bu;
  return f32((x ^ (x >> 16u)) & 0x00ffffffu) * (1.0 / 16777216.0);
}

${mode==="base" ? `@compute @workgroup_size(4,4,4)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32) {` :
mode==="append" ? `@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(num_workgroups) ext:vec3u,@builtin(local_invocation_index) lid:u32) {` :
`@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lid:u32) {`}
  ${status ? "shv_load_params();" : ""}
  let dims=shv_params.dims_flags.xyz;
  ${mode==="append" ? `let local_i=(wg.x+ext.x*(wg.y+ext.y*wg.z))*64u+lid;
  let cap=(arrayLength(&shi_alpha_requests)/8u/64u)*64u;
  if local_i>=cap {return;}
  let linear=alpha_chunk.w+local_i;
  let id=vec3u(linear%dims.x,(linear/dims.x)%dims.y,linear/(dims.x*dims.y));` :
  mode==="resolve" ? `if gid.x>=shi_alpha_count.w || (gid.x&1u)!=0u {return;}
  let linear=shi_alpha_resolve_id(gid.x);
  let id=vec3u(linear%dims.x,(linear/dims.x)%dims.y,linear/(dims.x*dims.y));` : ""}

  if (any(id >= dims)) {
    return;
  }
  let packed = shv_params.dims_flags.w;
  let flags = packed & 0xffu;
  let frame = packed >> 8u;
  let sun_dir = shv_params.sun_dir_far.xyz;

  // 0.5 ray/froxel 3D spatiotemporal Z-pair interleaving (100% uniform per 32-lane SIMT warp in 4x4x4 workgroup).
  let active_ray = ((((id.z >> 1u) ^ frame) & 1u) == 0u);
  let jitter = select(0.5, 0.25 + 0.5 * shv_hash3(id, frame), active_ray);
  let uv = (vec2f(id.xy) + vec2f(0.5)) / max(vec2f(dims.xy), vec2f(1.0));
  let slice_norm = (f32(id.z) + jitter) / max(f32(dims.z), 1.0);
  let linear_depth = shv_slice_to_depth(slice_norm);
  let world_pos = shv_world_from_uv_depth(uv, linear_depth);

  // Reproject into previous frame's 64x36x32 shadow volume.
  var prev_val = vec4f(1.0);
  var prev_valid = false;
  if ((flags & ${SHARED_SHADOW_VOLUME_FLAGS.historyValid}u) != 0u) {
    let prev_clip = shv_params.prev_view_proj * vec4f(world_pos, 1.0);
    if (prev_clip.w > 1.0e-4) {
      let prev_ndc = prev_clip.xy / prev_clip.w;
      let prev_uv = vec2f(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
      let prev_slice = shared_shadow_volume_depth_to_slice(prev_clip.w, shv_params);
      if (all(prev_uv >= vec2f(0.0)) && all(prev_uv <= vec2f(1.0)) && prev_slice >= 0.0 && prev_slice <= 1.0) {
        prev_val = shared_shadow_volume_sample_checked(vec3f(prev_uv,prev_slice),prev_shadow_volume,linear_sampler,${status ? "(bitcast<u32>(shv_params.ranges.w)&0x80000000u)!=0u" : "true"});
        prev_valid = all(prev_val>=vec4f(0.0));
      }
    }
  }

  // Inactive checkerboard froxel with valid temporal history -> 0 rays traced!
  if (!active_ray && prev_valid) {
    textureStore(curr_shadow_volume, vec3i(id), prev_val);
    return;
  }

  var vis_rgb = vec3f(1.0);
  var v_sky_a = 1.0;
  var vsm_pending=false;
  var sunResult=vec4f(1.0,1.0,1.0,65000.0);
  var skyResult=vec4f(1.0,1.0,1.0,65000.0);
  var skyDir=vec3f(0.0,1.0,0.0);
  var sky_ray_sampled = false;
  let cwbvh_max_d = shv_params.ranges.y;
  let cwbvh_handoff_start = max(cwbvh_max_d - 6.0, 0.0);
  let use_cwbvh = ${cwbvh ? `(flags & ${SHARED_SHADOW_VOLUME_FLAGS.cwbvhActive}u) != 0u && linear_depth <= cwbvh_max_d` : "false"};
  ${
    vsm
      ? `if ((!use_cwbvh || linear_depth > cwbvh_handoff_start) && (flags & ${SHARED_SHADOW_VOLUME_FLAGS.vsmActive}u) != 0u) {
    var inc: GpuPrimitiveTypeTable;
    inc.direction = sun_dir;
    inc.color = vec3f(1.0);
    let vsm_vis = vsm_sample_qualified_directional(world_pos, sun_dir, inc, vec2f(id.xy));
    vsm_pending=!vsm_vis.qualified;
    if vsm_vis.qualified {vis_rgb=vec3f(vsm_vis.visibility);}
  }`
      : ""
  }
  ${
    cwbvh
      ? `if (use_cwbvh) {
    let cwbvh_res = ${mode==="resolve" ? "shi_alpha_resolve_value(gid.x)" : `sh_trace_shadow_ray(world_pos,sun_dir,0.02,48.0,${rayMask},lid)`};
    sunResult=cwbvh_res;
    let handoff = smoothstep(cwbvh_handoff_start, max(cwbvh_max_d, cwbvh_handoff_start + 0.5), linear_depth);
    // Inside [0, 39 m] short-range CWBVH-8 delivers exact opaque + Beer-Lambert RGB tinted glass shadows
    // (colored volumetric light shafts!), then smoothly blends into VSM 2.0 over [39 m, 45 m].
    vis_rgb = mix(cwbvh_res.xyz, vis_rgb, handoff);
    let wg_sky_hash = (id.x >> 2u) * 3u + (id.y >> 2u) * 5u;
    let need_sky_ray = handoff < 0.999 && (!prev_valid || ((((id.z >> 1u) + wg_sky_hash + (frame >> 1u)) & 3u) == 0u));
    if (need_sky_ray) {
      sky_ray_sampled = true;
      let sky_phi = shv_hash3(id ^ vec3u(17u, 53u, 97u), frame) * 6.2831853;
      let sky_dir = normalize(vec3f(cos(sky_phi) * 0.52, 0.85, sin(sky_phi) * 0.52));
      skyDir=sky_dir;
      let sky_res=${mode==="resolve" ? "shi_alpha_resolve_value(gid.x+1u)" : `sh_trace_shadow_ray(world_pos,sky_dir,0.08,22.0,${GI_CWBVH8_MASK_OPAQUE|GI_CWBVH8_MASK_ALPHA_OMM}u,lid)`};
      skyResult=sky_res;
      v_sky_a = mix(clamp(dot(sky_res.xyz, vec3f(0.33333334)), 0.0, 1.0), 1.0, handoff);
    } else {
      v_sky_a = prev_val.a;
      skyResult=vec4f(vec3f(v_sky_a),65000.0);
    }
  }`
      : ""
  }
  ${
    clouds
      ? `if ((flags & ${SHARED_SHADOW_VOLUME_FLAGS.cloudsActive}u) != 0u) {
    vis_rgb *= cloud_solar_world(world_pos);
  }`
      : ""
  }

  // A missing VSM endpoint cannot be replaced by an unproven blend of the near ray.
  if vsm_pending {sunResult.w=-1.0;}
  if sunResult.w<0.0 || skyResult.w<0.0 {
    ${mode==="append" ? `if sunResult.w!=-1.0 && skyResult.w!=-1.0 {
      _=shi_append_alpha_pair(sunResult,skyResult,world_pos,sun_dir,skyDir,${rayMask},${GI_CWBVH8_MASK_OPAQUE|GI_CWBVH8_MASK_ALPHA_OMM}u,
        (id.z*dims.y+id.y)*dims.x+id.x);
    }` : ""}
    textureStore(curr_shadow_volume,vec3i(id),vec4f(-1.0));
    ${status && mode!=="resolve" ? "atomicOr(&shv_storage.status,0x40000000u); atomicAdd(&shv_storage.status,1u);" : ""}
    return;
  }
  let curr_val = vec4f(clamp(vis_rgb, vec3f(0.0), vec3f(1.0)), clamp(v_sky_a, 0.0, 1.0));
  let alpha = select(1.0, shv_params.ranges.z, prev_valid);
  let alpha_sky = select(alpha, max(alpha, 0.5), prev_valid && sky_ray_sampled && abs(curr_val.a - prev_val.a) > 0.35);
  let blended = vec4f(mix(prev_val.rgb, curr_val.rgb, alpha), mix(prev_val.a, curr_val.a, alpha_sky));
  textureStore(curr_shadow_volume, vec3i(id), blended);
  ${mode==="resolve" && status ? "atomicSub(&shv_storage.status,1u);" : ""}
}
`;
}
