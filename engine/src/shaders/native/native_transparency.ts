import { FOG_TYPES_AND_SAMPLING_WGSL, FOG_RGB_CAMERA_WGSL } from "../fog.js";
import {
  NATIVE_SHARED_SHADOW_PARAMS_BINDING,
  NATIVE_SHARED_SHADOW_VOLUME_BINDING,
  SHARED_SHADOW_VOLUME_CONSUMER_WGSL
} from "../lighting/shared_shadow_volume.js";
import { projectNativeMaterial, type NativeMaterialProgram } from "./native_material.js";
import { AUTHORED_HEIGHT_OUTPUT, AUTHORED_DELTA_GLASS_OUTPUT, AUTHORED_HEIGHT_OUTPUTS, AUTHORED_HEIGHT_STRENGTH, AUTHORED_HEIGHT_DISTANCE } from "../../material/InternalAuthoredHeightMaterial.js";
import { AUTHORED_HEIGHT_BUMP_WGSL,AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";
import { nativePacketVisibilityShader } from "./native_packet_visibility.js";
import { nativeSurfaceBindingGroups, nativeSurfaceShadingWgsl } from "./native_surface.js";
import { NATIVE_FORWARD_GI_CAPTURE_WGSL, NATIVE_FORWARD_GI_ARENA_BINDING, NATIVE_FORWARD_GI_READY } from "./native_forward_gi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { AppearanceRenderDescriptor } from "../../gpu/AppearanceProgramRegistry.js";
import { NATIVE_TEMPORAL_SEED_VIEW_WGSL } from "../../gpu/FinalPixelAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { HOT_CULL_CLUSTER_WORDS } from "../../gpu/ResidentClusterAbi.js";
import {
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_GEOMETRY_WGSL
} from "../../gpu/ViewGeometryAbi.js";
import { localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_FLAG_TWO_SIDED,
  LIGHT_FLAG_SOURCE_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";

/** McGuire/Bavoil corrected 2014 paper, equations (6)/(9). Mathematical
 * expression, not copied listing code. worldToUnit converts world units to km. */
export const NATIVE_OIT_WEIGHT_WGSL = /* wgsl */ `
fn native_oit_weight(alpha: f32, camera_z: f32, world_to_unit: f32) -> f32 {
  let meters = abs(camera_z) * world_to_unit * 1000.0;
  let distance = meters / 200.0;
  let squared = distance * distance;
  return alpha * clamp(0.03 / (1e-5 + squared * squared), 1e-2, 3e3) / 3e3;
}
`;

/** DiligentSamples 41fdf49f, Tutorial29_OIT (Apache-2.0): adapted additive
 * accumulation + multiplicative reveal blend. Weight is the named paper profile;
 * FP32 attachments preserve low-alpha coverage. See docs/porting/renderer.md. */
export const NATIVE_OIT_TARGETS: readonly GPUColorTargetState[] = [
  {
    format: "rgba32float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" }
    }
  },
  {
    format: "r32float",
    blend: {
      color: { srcFactor: "zero", dstFactor: "one-minus-src", operation: "add" },
      alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" }
    }
  }
];

export const NATIVE_OIT_LAYER_COUNT = 4;

/** The original four-layer tail remains a provisional image only when exact
 * fragment records exhaust the negotiated arena. A complete record owns full
 * depth, native primitive identity, RGB and alpha. No quantized depth is identity. */
export function nativeOitArenaLayout(width: number, height: number, limit: number, requestedFragments=width*height*2) {
  const pixels=width*height;
  if (!Number.isSafeInteger(pixels)||pixels<=0||!Number.isSafeInteger(limit)) throw new RangeError("Invalid OIT arena extent");
  const legacyWords=pixels*NATIVE_OIT_LAYER_COUNT;
  const headerWords=Math.ceil((legacyWords+4+pixels+Math.ceil(pixels/32))/4)*4;
  if (headerWords*4>limit) throw new RangeError("OIT exact receiver directory exceeds device capacity");
  if(!Number.isSafeInteger(requestedFragments)||requestedFragments<0)throw new RangeError("Invalid OIT fragment demand");
  const capacity=Math.min(requestedFragments,Math.floor((limit/4-headerWords)/8));
  return {legacyWords,headerWords,capacity,bytes:(headerWords+capacity*8)*4};
}

export const NATIVE_OIT_ARENA_WGSL = /* wgsl */ `
fn native_oit_header(pixels:u32)->u32 {return pixels*NATIVE_OIT_LAYERS;}
fn native_oit_records(pixels:u32)->u32 {
  return (native_oit_header(pixels)+4u+pixels+(pixels+31u)/32u+3u)&~3u;
}
fn native_oit_failure_word(pixels:u32,pixel:u32)->u32 {
  return native_oit_header(pixels)+4u+pixels+pixel/32u;
}
`;

/** No spinlock: slot reservation is a bounded saturating compare-exchange,
 * and each record is written by exactly one actual shaded invocation. The
 * resolve runs after the raster pass, with full storage visibility. */
const NATIVE_OIT_APPEND_WGSL = /* wgsl */ `
fn native_oit_append(pixels:u32,pixel:u32,depth:f32,identity:vec2u,radiance:vec3f,alpha:f32) {
  let header=native_oit_header(pixels);let base=native_oit_records(pixels);
  let capacity=(arrayLength(&oit_layers)-base)/8u;
  // Count the real request, not just admitted records. This also provides
  // a lossless actual next-frame capacity target after the same fence; an
  // overflow is never promoted to a complete fragment product.
  var index=0xffffffffu;
  // The same-command actual packet/triangle/pixel upper bound proves the
  // ordinary counter cannot wrap. Only that physical domain uses atomicAdd;
  // all other cases retain exact saturating admission, including overflow.
  if atomicLoad(&oit_layers[header+2u])!=0u{index=atomicAdd(&oit_layers[header],1u);}
  else{
    var old=atomicLoad(&oit_layers[header]);
    loop {
      if old==0xffffffffu{break;}
      let claim=atomicCompareExchangeWeak(&oit_layers[header],old,old+1u);
      if claim.exchanged {index=old;break;}
      old=claim.old_value;
    }
  }
  if index>=capacity || !all(radiance>=vec3f(0.0)) || !all(radiance<=vec3f(3.402823466e38)) {
    atomicStore(&oit_layers[header+1u],1u);
    atomicOr(&oit_layers[native_oit_failure_word(pixels,pixel)],1u<<(pixel&31u));
    return;
  }
  let record=base+index*8u;
  let previous=atomicExchange(&oit_layers[header+4u+pixel],index+1u);
  atomicStore(&oit_layers[record],previous);
  atomicStore(&oit_layers[record+1u],bitcast<u32>(depth));
  atomicStore(&oit_layers[record+2u],identity.x);
  atomicStore(&oit_layers[record+3u],identity.y);
  atomicStore(&oit_layers[record+4u],bitcast<u32>(radiance.x));
  atomicStore(&oit_layers[record+5u],bitcast<u32>(radiance.y));
  atomicStore(&oit_layers[record+6u],bitcast<u32>(radiance.z));
  atomicStore(&oit_layers[record+7u],bitcast<u32>(alpha));
}
`;

/** Sort in the producer, after all fragment appends. Each invocation owns
 * one disjoint actual pixel list. Short lists use a private insertion sort;
 * arbitrary longer complete lists use bottom-up merge sort, O(n log n), with
 * actual count guarding every address. No unbounded per-pixel quadratic peel. */
export const NATIVE_OIT_SORT_WGSL = /* wgsl */ `
const NATIVE_OIT_LAYERS:u32=4u;
${NATIVE_OIT_ARENA_WGSL}
@group(0) @binding(0) var<storage,read_write> arena:array<atomic<u32>>;
@group(0) @binding(1) var<uniform> params:vec4u;
fn oit_next(base:u32,index:u32)->u32{return atomicLoad(&arena[base+(index-1u)*8u]);}
fn oit_link(base:u32,index:u32,next:u32){atomicStore(&arena[base+(index-1u)*8u],next);}
fn oit_before(a:u32,b:u32,base:u32)->bool{
  let aa=base+(a-1u)*8u;let bb=base+(b-1u)*8u;
  let ad=atomicLoad(&arena[aa+1u]);let bd=atomicLoad(&arena[bb+1u]);
  if ad!=bd{return ad>bd;}
  let ai=atomicLoad(&arena[aa+2u]);let bi=atomicLoad(&arena[bb+2u]);
  if ai!=bi{return ai<bi;}
  let ap=atomicLoad(&arena[aa+3u]);let bp=atomicLoad(&arena[bb+3u]);
  return ap<bp||(ap==bp&&a<b);
}
fn oit_fail(pixels:u32,pixel:u32){
  atomicStore(&arena[native_oit_header(pixels)+1u],1u);
  atomicOr(&arena[native_oit_failure_word(pixels,pixel)],1u<<(pixel&31u));
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
  let pixels=params.z;let pixel=id.y*65535u*64u+id.x;
  if pixel>=pixels{return;}
  let header=native_oit_header(pixels);let base=native_oit_records(pixels);
  let count=min(atomicLoad(&arena[header]),(arrayLength(&arena)-base)/8u);
  if count==0u{return;}
  if (atomicLoad(&arena[native_oit_failure_word(pixels,pixel)])&(1u<<(pixel&31u)))!=0u{return;}
  let headAt=header+4u+pixel;var head=atomicLoad(&arena[headAt]);if head==0u{return;}
  var cursor=head;var shortList:array<u32,8>;var n=0u;
  loop {
    if cursor==0u{break;}
    if cursor>count||n>=count{oit_fail(pixels,pixel);return;}
    if n<8u{
      var at=n;loop{if at==0u{break;}if !oit_before(cursor,shortList[at-1u],base){break;}shortList[at]=shortList[at-1u];at-=1u;}shortList[at]=cursor;
    }
    n+=1u;cursor=oit_next(base,cursor);
  }
  if n<=1u{return;}
  if n<=8u{
    atomicStore(&arena[headAt],shortList[0]);
    for(var i=0u;i<n;i++){var next=0u;if i+1u<n{next=shortList[i+1u];}oit_link(base,shortList[i],next);}
    return;
  }
  var run=1u;
  loop {
    var item=head;var newHead=0u;var tail=0u;
    while item!=0u{
      var p=item;var q=item;var pLeft=0u;
      for(var i=0u;i<run&&q!=0u;i++){q=oit_next(base,q);pLeft+=1u;}
      var qLeft=run;
      while pLeft>0u||(qLeft>0u&&q!=0u){
        var selected=0u;
        if pLeft==0u{selected=q;q=oit_next(base,q);qLeft-=1u;}
        else if qLeft==0u||q==0u||oit_before(p,q,base){selected=p;p=oit_next(base,p);pLeft-=1u;}
        else{selected=q;q=oit_next(base,q);qLeft-=1u;}
        if tail==0u{newHead=selected;}else{oit_link(base,tail,selected);}tail=selected;
      }
      item=q;
    }
    oit_link(base,tail,0u);head=newHead;
    if run>=n-run{break;}run*=2u;
  }
  atomicStore(&arena[headAt],head);
}
`;

/** Exact source-over, once, in the producer's immutable full source order.
 * Legacy weighted tail is a presentation-only provisional fallback on actual
 * pending pixels. Startup qualification consumes the real pending bit. */
export const NATIVE_OIT_EXACT_RESOLVE_WGSL = /* wgsl */ `
struct NativeOitExact { color:vec3f, transmission:f32, valid:bool }
fn native_oit_exact(pixels:u32,pixel:u32)->NativeOitExact {
  var result=NativeOitExact(vec3f(0.0),1.0,false);
  let header=native_oit_header(pixels);let base=native_oit_records(pixels);
  if arrayLength(&oit_layers)<base {return result;}
  // An actually empty packet resets its global current receipt but correctly
  // skips clearing the full directory. Old per-pixel failure bits then have
  // no live source and must not resurrect a provisional prior-frame tail.
  if oit_layers[header]==0u&&oit_layers[header+1u]==0u{result.valid=true;return result;}
  if (oit_layers[native_oit_failure_word(pixels,pixel)]&(1u<<(pixel&31u)))!=0u {return result;}
  let count=min(oit_layers[header],(arrayLength(&oit_layers)-base)/8u);
  if count==0u{result.valid=true;return result;}
  var cursor=oit_layers[header+4u+pixel];
  for(var step=0u;step<count&&cursor!=0u;step++){
    if cursor>count{return NativeOitExact(vec3f(0.0),1.0,false);}
    let at=base+(cursor-1u)*8u;
    let alpha=bitcast<f32>(oit_layers[at+7u]);
    let rgb=vec3f(bitcast<f32>(oit_layers[at+4u]),bitcast<f32>(oit_layers[at+5u]),bitcast<f32>(oit_layers[at+6u]));
    result.color+=result.transmission*alpha*rgb;result.transmission*=1.0-alpha;
    cursor=oit_layers[at];
  }
  result.valid=cursor==0u;return result;
}
`;

/** Adapted Diligent Tutorial29 layered OIT: bounded atomicMin insertion and
 * ordered near-layer transmission. The overflow tail uses the
 * existing weighted estimator, with unquantized FP32 total revealage. */
export const NATIVE_LAYERED_OIT_WGSL = /* wgsl */ `
const NATIVE_OIT_LAYERS: u32 = ${NATIVE_OIT_LAYER_COUNT}u;
fn native_oit_pack(depth: f32, alpha: f32) -> u32 {
  // Positive Reverse-Z IEEE order, retain exponent and high mantissa. Avoid
  // catastrophic far-plane quantization from computing 1 - reverse_depth.
  let d = (~bitcast<u32>(clamp(depth, 0.0, 1.0))) >> 8u;
  return (d << 8u) | u32(round(clamp(1.0 - alpha, 0.0, 1.0) * 255.0));
}
fn native_oit_transmission(layer: u32) -> f32 {
  return f32(layer & 255u) / 255.0;
}
`;

export const NATIVE_LAYERED_OIT_TARGETS: readonly GPUColorTargetState[] = [
  ...NATIVE_OIT_TARGETS,
  {
    format: "rgba16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" }
    }
  }
];

/**
 * Wave 5.3 + M6 §2.6 Post-TSR Single-Pass Separate Translucency MRT (`rgba16float + rgba16float + rg16float` = 20 B/px <= 32 B Core):
 *   - Location 0 (`rgba16float`): Porter-Duff Over `(L_premul, T = prod(1 - alpha))`
 *   - Location 1 (`rgba16float`, additive): `(v_px.x * w, v_px.y * w, w, |v_px|^2 * w)` -> exact alpha-weighted
 *     mean 3D velocity & multi-layer velocity variance (`sigma_v == 0` for single layer / co-moving hollow shells,
 *     `sigma_v > 0` for overlapping counter-moving layers -> automatic multi-layer conflict guard!).
 *   - Location 2 (`rg16float`, max): `(fragment.position.z, alpha)` -> exact frontmost Reverse-Z transparent depth.
 */
export const NATIVE_SEPARATE_TRANSLUCENCY_TARGETS: readonly GPUColorTargetState[] = [
  {
    format: "rgba16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "zero", dstFactor: "one-minus-src-alpha", operation: "add" }
    }
  },
  {
    format: "rgba16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" }
    }
  },
  {
    format: "rg16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "max" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "max" }
    }
  }
];

/**
 * M6 §2.6 (`R5`, Scope 370): 1.0x output-domain Separate Translucency true 3D MV Catmull-Rom reprojection,
 * frontmost depth occlusion check, 3x3 variance clamp, and multi-layer velocity-variance conflict guard
 * (100% WebGPU Core: 6 read textures <= 16, 3 write storage textures <= 4, 2 storage buffers <= 8).
 */
export const SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL = /* wgsl */ `
struct SeparateCompositeParams {
  output_dims: vec2u,
  internal_dims: vec2u,
  jitter_px: vec2f,
  downscale: vec2f,
  alpha_blend: f32,
  history_valid: u32,
  flags: u32, // bit 0: t2_passthrough, bit 1: revert_r5_motion_reproj
  pad1: u32,
  jitter_delta_uv: vec2f,
  pad2: vec2f,
}

@group(0) @binding(0) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(1) var separate_hdr: texture_2d<f32>;
@group(0) @binding(2) var prev_separate_history: texture_2d<f32>;
@group(0) @binding(3) var<uniform> params: SeparateCompositeParams;
@group(0) @binding(4) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(5) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(6) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var next_separate_history: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var separate_vel_accum: texture_2d<f32>;
@group(0) @binding(9) var separate_depth_max: texture_2d<f32>;
@group(0) @binding(10) var prev_separate_depth: texture_2d<f32>;
@group(0) @binding(11) var next_separate_depth: texture_storage_2d<r16float, write>;
@group(0) @binding(12) var linear_clamp: sampler;

fn sep_lanczos2_sq(x2: f32) -> f32 {
  let d = min(x2, 4.0);
  let a = (2.0 / 5.0) * d - 1.0;
  let b = (1.0 / 4.0) * d - 1.0;
  return ((25.0 / 16.0) * a * a - (25.0 / 16.0 - 1.0)) * (b * b);
}

fn sep_is_empty(s: vec4f) -> bool {
  return s.a >= 0.999 && (s.r + s.g + s.b) <= 1.0e-6;
}

fn sep_sample_history_cr5(uv: vec2f, out_dims: vec2u) -> vec4f {
  let tex_size = vec2f(out_dims);
  let inv_size = vec2f(1.0) / max(tex_size, vec2f(1.0));
  let sample_pos = uv * tex_size;
  let nearest = round(sample_pos - vec2f(0.5));
  if (all(abs((sample_pos - vec2f(0.5)) - nearest) < vec2f(2.0e-3))) {
    let exact = clamp(vec2i(nearest), vec2i(0), vec2i(out_dims) - vec2i(1));
    return textureLoad(prev_separate_history, exact, 0);
  }
  let tc1 = floor(sample_pos - vec2f(0.5)) + vec2f(0.5);
  let f = sample_pos - tc1;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2f(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2f(1.0) - w0 - w1 - w3;
  let w12 = w1 + w2;
  let tc0 = (tc1 - vec2f(1.0)) * inv_size;
  let tc3 = (tc1 + vec2f(2.0)) * inv_size;
  let tc12 = (tc1 + w2 / max(w12, vec2f(1.0e-5))) * inv_size;

  let s0 = textureSampleLevel(prev_separate_history, linear_clamp, vec2f(tc12.x, tc0.y), 0.0);
  let s1 = textureSampleLevel(prev_separate_history, linear_clamp, vec2f(tc0.x, tc12.y), 0.0);
  let s2 = textureSampleLevel(prev_separate_history, linear_clamp, vec2f(tc12.x, tc12.y), 0.0);
  let s3 = textureSampleLevel(prev_separate_history, linear_clamp, vec2f(tc3.x, tc12.y), 0.0);
  let s4 = textureSampleLevel(prev_separate_history, linear_clamp, vec2f(tc12.x, tc3.y), 0.0);
  let cw0 = w12.x * w0.y;
  let cw1 = w0.x * w12.y;
  let cw2 = w12.x * w12.y;
  let cw3 = w3.x * w12.y;
  let cw4 = w12.x * w3.y;
  let res = (s0 * cw0 + s1 * cw1 + s2 * cw2 + s3 * cw3 + s4 * cw4) / max(cw0 + cw1 + cw2 + cw3 + cw4, 1.0e-5);
  let cmin = min(min(min(s0, s1), min(s2, s3)), s4);
  let cmax = max(max(max(s0, s1), max(s2, s3)), s4);
  return clamp(res, cmin, cmax);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid.xy >= params.output_dims)) {
    return;
  }
  let pixel = vec2i(gid.xy);
  let opaque = textureLoad(opaque_hdr, pixel, 0);
  let in_dims = vec2i(params.internal_dims);
  let max_in = max(in_dims - vec2i(1), vec2i(0));

  // T2 zero-history jittered reference mode: composite raw jitter-aligned sample without temporal history or shift.
  if ((params.flags & 1u) != 0u) {
    let raw_coord = clamp(pixel, vec2i(0), max_in);
    let raw_sep = clamp(textureLoad(separate_hdr, raw_coord, 0), vec4f(0.0), vec4f(65504.0, 65504.0, 65504.0, 1.0));
    let raw_z = textureLoad(separate_depth_max, raw_coord, 0).x;
    textureStore(next_separate_history, pixel, raw_sep);
    textureStore(next_separate_depth, pixel, vec4f(raw_z, 0.0, 0.0, 0.0));
    if (sep_is_empty(raw_sep)) {
      textureStore(output_hdr, pixel, opaque);
    } else {
      let composed = clamp(raw_sep.rgb + raw_sep.a * opaque.rgb, vec3f(0.0), vec3f(65504.0));
      textureStore(output_hdr, pixel, vec4f(composed, opaque.a));
    }
    return;
  }

  let src_pos = (vec2f(gid.xy) + vec2f(0.5)) * params.downscale + params.jitter_px;
  let center_in = clamp(vec2i(floor(src_pos)), vec2i(0), max_in);

  let c0 = textureLoad(separate_hdr, center_in, 0);
  let cL = textureLoad(separate_hdr, clamp(center_in + vec2i(-1, 0), vec2i(0), max_in), 0);
  let cR = textureLoad(separate_hdr, clamp(center_in + vec2i(1, 0), vec2i(0), max_in), 0);
  let cU = textureLoad(separate_hdr, clamp(center_in + vec2i(0, -1), vec2i(0), max_in), 0);
  let cD = textureLoad(separate_hdr, clamp(center_in + vec2i(0, 1), vec2i(0), max_in), 0);
  if (
    sep_is_empty(c0) &&
    sep_is_empty(cL) &&
    sep_is_empty(cR) &&
    sep_is_empty(cU) &&
    sep_is_empty(cD)
  ) {
    textureStore(next_separate_history, pixel, vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(next_separate_depth, pixel, vec4f(0.0));
    textureStore(output_hdr, pixel, opaque);
    return;
  }

  // Exact jitter-compensated 3x3 Lanczos2 reconstruction + 3x3 variance statistics + frontmost depth dilation.
  let base_pos = vec2f(center_in) + vec2f(0.5);
  let frac = src_pos - base_pos;
  let step_x = select(-1, 1, frac.x >= 0.0);
  let step_y = select(-1, 1, frac.y >= 0.0);

  var acc = vec4f(0.0);
  var wsum = 0.0;
  var min2 = vec4f(65504.0);
  var max2 = vec4f(0.0);
  var min9 = vec4f(65504.0);
  var max9 = vec4f(0.0);
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var front_z = 0.0;
  var best_vel_coord = center_in;

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let coord = clamp(center_in + vec2i(dx, dy), vec2i(0), max_in);
      let s = clamp(textureLoad(separate_hdr, coord, 0), vec4f(0.0), vec4f(65504.0, 65504.0, 65504.0, 1.0));
      min9 = min(min9, s);
      max9 = max(max9, s);
      m1 += s;
      m2 += s * s;
      if ((dx == 0 || dx == step_x) && (dy == 0 || dy == step_y)) {
        min2 = min(min2, s);
        max2 = max(max2, s);
      }
      let off = vec2f(f32(dx), f32(dy)) - frac;
      let w = sep_lanczos2_sq(dot(off, off));
      acc += s * w;
      wsum += w;

      let dm = textureLoad(separate_depth_max, coord, 0);
      if (dm.x > front_z) {
        front_z = dm.x;
        best_vel_coord = coord;
      }
    }
  }
  var sep_curr = clamp(c0, vec4f(0.0), vec4f(65504.0, 65504.0, 65504.0, 1.0));
  if (wsum > 1.0e-5) {
    sep_curr = clamp(acc / wsum, min2, max2);
  }
  let mean9 = m1 * (1.0 / 9.0);
  let sigma9 = sqrt(max(m2 * (1.0 / 9.0) - mean9 * mean9, vec4f(0.0)));

  let revert_r5 = (params.flags & 2u) != 0u;
  var sep_final = sep_curr;

  if (params.history_valid != 0u) {
    let cur_e = pre_exposure[0];
    let pri_e = prior_exposure[0];
    let exp_ok = cur_e > 0.0 && pri_e > 0.0 && cur_e < 1.0e6 && pri_e < 1.0e6;
    let delta_exp = select(1.0, clamp(cur_e / pri_e, 1.0e-4, 1.0e4), exp_ok);

    if (revert_r5) {
      if (params.alpha_blend < 0.999) {
        let prev_h = textureLoad(prev_separate_history, pixel, 0);
        let prev_scaled = vec4f(
          clamp(prev_h.rgb * delta_exp, vec3f(0.0), vec3f(65504.0)),
          clamp(prev_h.a, 0.0, 1.0)
        );
        let prev_clamped = clamp(prev_scaled, min9, max9);
        sep_final = mix(prev_clamped, sep_curr, clamp(params.alpha_blend, 0.05, 1.0));
      }
    } else {
      // M6 §2.6: true 3D MV Catmull-Rom reprojection + frontmost depth occlusion check + multi-layer conflict guard.
      let vel_acc = textureLoad(separate_vel_accum, best_vel_coord, 0);
      let has_mv = vel_acc.z > 1.0e-4 && front_z > 1.0e-6;
      var v_unjit_uv = vec2f(0.0);
      var conflict = 0.0;
      if (has_mv) {
        let inv_w = 1.0 / vel_acc.z;
        let mean_v_px = vel_acc.xy * inv_w;
        let mean_v2 = vel_acc.w * inv_w;
        let var_v = max(0.0, mean_v2 - dot(mean_v_px, mean_v_px));
        let sigma_v_px = sqrt(var_v);
        conflict = smoothstep(0.35, 3.0, sigma_v_px);
        v_unjit_uv = mean_v_px / max(vec2f(params.internal_dims), vec2f(1.0)) - params.jitter_delta_uv;
      }
      let out_uv = (vec2f(gid.xy) + vec2f(0.5)) / max(vec2f(params.output_dims), vec2f(1.0));
      let hist_uv = out_uv - v_unjit_uv;
      let in_bounds = all(hist_uv >= vec2f(0.0)) && all(hist_uv < vec2f(1.0));
      if (has_mv && in_bounds) {
        let prev_z = textureSampleLevel(
          prev_separate_depth,
          linear_clamp,
          clamp(hist_uv, vec2f(0.5) / vec2f(params.output_dims), vec2f(1.0) - vec2f(0.5) / vec2f(params.output_dims)),
          0.0
        ).x;
        let depth_match = prev_z > 1.0e-6 && abs(front_z - prev_z) <= max(0.10 * max(front_z, prev_z), 2.0e-4);
        if (depth_match) {
          let prev_h = sep_sample_history_cr5(hist_uv, params.output_dims);
          let prev_scaled = vec4f(
            clamp(prev_h.rgb * delta_exp, vec3f(0.0), vec3f(65504.0)),
            clamp(prev_h.a, 0.0, 1.0)
          );
          let gamma = mix(1.6, 0.65, conflict);
          let vmin = max(min9, mean9 - sigma9 * gamma);
          let vmax = min(max9, mean9 + sigma9 * gamma);
          let prev_clamped = clamp(prev_scaled, vmin, vmax);
          let eff_alpha = mix(clamp(params.alpha_blend, 0.10, 0.35), 0.88, conflict);
          sep_final = mix(prev_clamped, sep_curr, eff_alpha);
        }
      }
    }
  }

  sep_final = vec4f(clamp(sep_final.rgb, vec3f(0.0), vec3f(65504.0)), clamp(sep_final.a, 0.0, 1.0));
  textureStore(next_separate_history, pixel, sep_final);
  textureStore(next_separate_depth, pixel, vec4f(front_z, 0.0, 0.0, 0.0));

  if (sep_is_empty(sep_final)) {
    textureStore(output_hdr, pixel, opaque);
    return;
  }
  let composed = clamp(sep_final.rgb + sep_final.a * opaque.rgb, vec3f(0.0), vec3f(65504.0));
  textureStore(output_hdr, pixel, vec4f(composed, opaque.a));
}
`;

/**
 * M6 §2.6 (`R5` Deterministic Back-to-Front Painter's Sort):
 * Sorts each active Separate Translucency `packetBin` slice in `hw_clusters` strictly back-to-front by
 * camera view-space depth (with deterministic `(instance_slot, descriptor_slot)` tie-breaking) in LDS.
 * Eliminates non-deterministic GPU `atomicAdd` cull scatter order across overlapping translucent panels
 * at ~0.005 ms / 0 B VRAM (0 Pass / 0 B when no separate translucency routes exist; 4 storage buffers <= 8).
 */
export const SEPARATE_TRANSLUCENCY_SORT_WGSL = /* wgsl */ `
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}

struct SeparateSortView {
  view_projection: mat4x4f,
  view_matrix: mat4x4f,
  camera_position: vec4f,
  pad: vec4f,
}

@group(0) @binding(0) var<storage, read_write> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(1) var<storage, read> bin_control: array<u32>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: SeparateSortView;
@group(0) @binding(5) var<uniform> sort_bins: array<vec4u, 16>;

var<workgroup> wg_depth: array<f32, 256>;
var<workgroup> wg_ref: array<ViewClusterRef, 256>;

fn sep_sort_u32(idx: u32) -> u32 {
  let v = sort_bins[idx >> 2u];
  let c = idx & 3u;
  if (c == 0u) { return v.x; }
  if (c == 1u) { return v.y; }
  if (c == 2u) { return v.z; }
  return v.w;
}

fn sep_sort_before(da: f32, ra: ViewClusterRef, db: f32, rb: ViewClusterRef) -> bool {
  if (abs(da - db) > 1.0e-4) {
    return da > db; // Farthest linear depth first (back-to-front Porter-Duff Over)
  }
  if (ra.instance_slot != rb.instance_slot) {
    return ra.instance_slot < rb.instance_slot;
  }
  return ra.descriptor_slot < rb.descriptor_slot;
}

@compute @workgroup_size(256, 1, 1)
fn cs_sort(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let num_bins = sep_sort_u32(0u);
  if (group.x >= num_bins || bin_control[0u] != 0u) {
    return;
  }
  let packet_bin = sep_sort_u32(group.x + 1u);
  let at = ${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + packet_bin * ${VIEW_GEOMETRY_BIN_WORDS}u;
  if (at + 1u >= arrayLength(&bin_control)) {
    return;
  }
  let raw_count = bin_control[at];
  let first = bin_control[at + 1u];
  if (raw_count <= 1u || first >= arrayLength(&hw_clusters)) {
    return;
  }
  let count = min(min(raw_count, 256u), arrayLength(&hw_clusters) - first);
  let desc_cap = resident_heap[0u];
  let inst_cap = arrayLength(&instances);

  if (lane < count) {
    let r = hw_clusters[first + lane];
    var lin_z = 0.0;
    if (r.descriptor_slot < desc_cap && r.instance_slot < inst_cap) {
      let c_at = resident_heap[1u] + r.descriptor_slot * ${HOT_CULL_CLUSTER_WORDS}u;
      let bmin = bitcast<vec3f>(vec3u(resident_heap[c_at], resident_heap[c_at + 1u], resident_heap[c_at + 2u]));
      let bmax = bitcast<vec3f>(vec3u(resident_heap[c_at + 4u], resident_heap[c_at + 5u], resident_heap[c_at + 6u]));
      let local_center = (bmin + bmax) * 0.5;
      let world_center = hot_instance_world_position(instances[r.instance_slot], local_center);
      lin_z = -(view.view_matrix * vec4f(world_center, 1.0)).z;
    }
    wg_depth[lane] = lin_z;
    wg_ref[lane] = r;
  } else {
    wg_depth[lane] = -1.0e30;
    wg_ref[lane] = ViewClusterRef(0xffffffffu, 0xffffffffu);
  }
  workgroupBarrier();

  for (var k = 2u; k <= 256u; k = k << 1u) {
    for (var j = k >> 1u; j > 0u; j = j >> 1u) {
      let ixj = lane ^ j;
      if (ixj > lane) {
        let asc = (lane & k) == 0u;
        let da = wg_depth[lane];
        let db = wg_depth[ixj];
        let ra = wg_ref[lane];
        let rb = wg_ref[ixj];
        let a_before_b = sep_sort_before(da, ra, db, rb);
        let do_swap = select(a_before_b, !a_before_b, asc);
        if (do_swap) {
          wg_depth[lane] = db;
          wg_depth[ixj] = da;
          wg_ref[lane] = rb;
          wg_ref[ixj] = ra;
        }
      }
      workgroupBarrier();
    }
  }

  if (lane < count) {
    hw_clusters[first + lane] = wg_ref[lane];
  }
}
`;

function separateTranslucencyDirectWgsl(finalPixelLookup: boolean): string {
  const clusterLookupExpr = finalPixelLookup
    ? "final_pixel_receiver_lookup(local_light_cluster(vec2u(pixel), view_depth, local_parameters))"
    : "local_lookup[local_light_cluster(vec2u(pixel), view_depth, local_parameters)]";
  return /* wgsl */ `
fn separate_luma(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}

${localLightConsumerHelpersWgsl("local_data", "separate_local_light")}
fn separate_pixel_light_count(range_count: u32) -> u32 {
  return separate_local_light_receiver_count(range_count);
}

fn separate_pixel_light_tuple(index: u32, range_offset: u32, range_count: u32) -> u32 {
  return separate_local_light_receiver_tuple(index, range_offset, range_count);
}

fn separate_pcg(v_in: u32) -> u32 {
  let state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn separate_stratified_index(lo: u32, n_s: u32, rng: ptr<function, u32>) -> u32 {
  if (n_s <= 1u) {
    return lo;
  }
  let threshold = (0u - n_s) % n_s;
  for (var attempt = 0u; attempt < 4u; attempt++) {
    *rng = separate_pcg(*rng);
    if (*rng >= threshold) {
      return lo + (*rng % n_s);
    }
  }
  return lo + (*rng % n_s);
}

fn separate_ggx_spec(n: vec3f, v: vec3f, l: vec3f, alpha: f32, f0: vec3f) -> vec3f {
  let no_l = saturate(dot(n, l));
  if (no_l <= 0.0) { return vec3f(0.0); }
  let no_v = max(dot(n, v), 1.0e-4);
  let h_raw = v + l;
  let h_len2 = dot(h_raw, h_raw);
  if (h_len2 <= 1.0e-10) { return vec3f(0.0); }
  let h = h_raw * inverseSqrt(h_len2);
  let no_h = saturate(dot(n, h));
  let vo_h = saturate(dot(v, h));
  let a2 = alpha * alpha;
  let d_den = (no_h * no_h) * (a2 - 1.0) + 1.0;
  let d = a2 / max(PI * d_den * d_den, 1.0e-8);
  let gv = no_l * sqrt(no_v * no_v * (1.0 - a2) + a2);
  let gl = no_v * sqrt(no_l * no_l * (1.0 - a2) + a2);
  let vis = 0.5 / max(gv + gl, 1.0e-6);
  let om = 1.0 - vo_h;
  let om2 = om * om;
  let f = f0 + (vec3f(1.0) - f0) * (om2 * om2 * om);
  return f * (d * vis * no_l);
}

// V2-W2 (W2-D): Single-pass low-VGPR Karis MRP specular + fast multipole diffuse for Separate Translucency.
// Avoids linking Heitz 4-edge LTC polygon clipping & local VSM into translucent fragment shaders.
fn separate_accumulate_light(
  tuple: u32,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  occlusion: NativeSurfaceOcclusion,
  refl_n: vec3f,
  refl_dir: vec3f,
  want_diff: bool,
  sample_pixel: vec2u,
  reflected: ptr<function, ReflectedLight>
) {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  if (kind == 2u) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (authored_rect_needs_sample(source) && (source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)==0u) {
      // Source explicitly unshadowed; use the real solid-angle PDF/Le of the
      // selected emitter point, not the representative rectangle/center law.
      let incident=authored_rect_sample_incident(&node,slot,source,geometry.position,authored_light_sample_xi(sample_pixel,shading_view.frame_index,tuple));
      re_direct_physical(incident,geometry,material,reflected);
      return;
    }
    if (!(separate_luma(source.color) > 0.0)) { return; }
    let two_sided = (source.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = geometry.position - source.position;
    let emitter_cos_raw = dot(to_point, source.direction);
    if (!two_sided && emitter_cos_raw <= 0.0) { return; }
    let max_z = dot(-to_point, refl_n) + abs(dot(source.right_half, refl_n)) + abs(dot(source.up_half, refl_n));
    if (max_z <= 0.0) { return; }
    let rx = max(dot(source.right_half, source.right_half), 1.0e-8);
    let ry = max(dot(source.up_half, source.up_half), 1.0e-8);
    let inv_rx = 1.0 / rx;
    let inv_ry = 1.0 / ry;
    let uc = clamp(dot(to_point, source.right_half) * inv_rx, -1.0, 1.0);
    let vc = clamp(dot(to_point, source.up_half) * inv_ry, -1.0, 1.0);
    let closest = source.position + source.right_half * uc + source.up_half * vc;
    let to_c = closest - geometry.position;
    let dist2 = dot(to_c, to_c);
    var range_window = 1.0;
    let has_cutoff = source.distance > 0.0 && source.distance < 1.0e18;
    if (has_cutoff && dist2 >= source.distance * source.distance) { return; }
    let inv_d = inverseSqrt(max(dist2, 1.0e-8));
    if (has_cutoff) {
      let ratio = (dist2 * inv_d) / source.distance;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let area = 4.0 * sqrt(rx * ry);
    let denom = dot(refl_dir, source.direction);
    let t_plane = select(-1.0, dot(-to_point, source.direction) / denom, abs(denom) > 1.0e-4);
    var mrp = closest;
    if (t_plane > 0.0) {
      let hit = geometry.position + refl_dir * t_plane - source.position;
      mrp = source.position +
        source.right_half * clamp(dot(hit, source.right_half) * inv_rx, -1.0, 1.0) +
        source.up_half * clamp(dot(hit, source.up_half) * inv_ry, -1.0, 1.0);
    }
    let to_mrp = mrp - geometry.position;
    let d_mrp2 = max(dot(to_mrp, to_mrp), 1.0e-6);
    let dir_mrp = to_mrp * inverseSqrt(d_mrp2);
    let d_c2 = max(dot(to_point, to_point), 1.0e-6);
    let inv_dc = inverseSqrt(d_c2);
    let cos_l = select(saturate(emitter_cos_raw * inv_dc), abs(emitter_cos_raw) * inv_dc, two_sided);
    let omega_eff = (area * max(cos_l, 0.1)) / (area + d_mrp2);
    let sin_theta = sqrt(clamp(omega_eff * RECIPROCAL_PI, 0.0, 1.0));
    let alpha_s = clamp(material.roughness * material.roughness, 0.004, 1.0);
    let alpha_p = clamp(alpha_s + 0.5 * sin_theta, 0.004, 1.0);
    let spec_norm = (alpha_s / alpha_p) * (alpha_s / alpha_p);
    let vis_mrp = native_micro_visibility(dir_mrp, occlusion);
    var spec_out = separate_ggx_spec(
      geometry.shading_normal,
      geometry.view_direction,
      dir_mrp,
      alpha_s,
      material.specularF0
    ) * (source.color * (range_window * omega_eff * spec_norm * vis_mrp));
    if (material.coatFactor > 0.0) {
      let coat_a = clamp(material.coatRoughness * material.coatRoughness, 0.004, 1.0);
      let coat_ap = clamp(coat_a + 0.5 * sin_theta, 0.004, 1.0);
      let coat_norm = (coat_a / coat_ap) * (coat_a / coat_ap);
      spec_out += separate_ggx_spec(
        material.coatNormal,
        geometry.view_direction,
        dir_mrp,
        coat_a,
        vec3f(0.04)
      ) * (source.color * (range_window * omega_eff * coat_norm * material.coatFactor * vis_mrp));
    }
    (*reflected).specular += spec_out;
    if (want_diff) {
      let dir = select(-source.direction, to_c * inv_d, dist2 > 1.0e-8);
      let no_l = saturate(dot(geometry.shading_normal, dir));
      if (no_l > 0.0) {
        let form_factor = (area * cos_l * no_l) / (area + PI * max(dist2, 0.35 * d_c2));
        (*reflected).diffuse += source.color * material.diffuse * (form_factor * range_window * native_micro_visibility(dir, occlusion));
      }
    }
    return;
  }
  var incident: GpuPrimitiveTypeTable;
  if (kind == 0u) {
    let source = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (source.quadratic_smooth>0.0 && (source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)==0u) {
      incident=authored_point_sample_incident(source,geometry.position,authored_light_sample_xi(sample_pixel,shading_view.frame_index,tuple));
      re_direct_physical(incident,geometry,material,reflected);
      return;
    }
    incident = get_point_light_info(source, geometry.position);
  } else {
    let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (source.quadratic_smooth>0.0 && (source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)==0u) {
      incident=authored_spot_sample_incident(source,geometry.position,authored_light_sample_xi(sample_pixel,shading_view.frame_index,tuple));
      re_direct_physical(incident,geometry,material,reflected);
      return;
    }
    incident = get_spot_light_info(source, geometry.position);
  }
  if (!(separate_luma(incident.color) > 0.0)) { return; }
  incident.color *= native_micro_visibility(incident.direction, occlusion);
  re_direct_physical(incident, geometry, material, reflected);
}

fn separate_translucency_direct(
  material: StandardMaterial,
  geometry: SurfaceGeometry,
  pixel: vec2f,
  view_depth: f32,
  occlusion: NativeSurfaceOcclusion
) -> vec3f {
  var reflected: ReflectedLight;
  var directional_mask = directional_lights_iteration_mask(&node);
  while (directional_mask != 0u) {
    let slot = countTrailingZeros(directional_mask);
    directional_mask &= ~(1u << slot);
    let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    var incident = get_directional_light_info(source);
    incident.color *= native_light_visibility(1.0, native_micro_visibility(incident.direction, occlusion));
    re_direct_physical(incident, geometry, material, &reflected);
  }
  let abi_ok =
    local_data.abi == 1u &&
    local_data.epoch == local_parameters.context.x &&
    local_data.frame == local_parameters.context.y &&
    local_data.frame == shading_view.frame_index &&
    local_parameters.grid.x == shading_view.width &&
    local_parameters.grid.y == shading_view.height &&
    local_data.publication == local_parameters.context.z &&
    local_data.admitted == local_parameters.context.w &&
    (local_data.flags & 12u) == 0u;
  if (!abi_ok) {
    return reflected.diffuse + reflected.specular;
  }
  var range = LocalLightLookup(0u, 0u);
  if (local_data.mode == 2u) {
    range = ${clusterLookupExpr};
  }
  let k_pix = separate_pixel_light_count(range.count);
  if (k_pix > 0u) {
    let refl_n = select(geometry.shading_normal, material.coatNormal, material.coatFactor > 0.0 && material.coatRoughness < material.roughness);
    let refl_dir = reflect(-geometry.view_direction, refl_n);
    let want_diff = any(material.diffuse > vec3f(1.0e-4));
    let strata = min(k_pix, 16u);
    let px_u = vec2u(max(pixel, vec2f(0.0)));
    var rng = separate_pcg(px_u.x + separate_pcg(px_u.y + separate_pcg(shading_view.frame_index * 17u + 4099u)));
    for (var s = 0u; s < strata; s++) {
      let lo = (s * k_pix) / strata;
      let hi = ((s + 1u) * k_pix) / strata;
      let n_s = hi - lo;
      let idx = separate_stratified_index(lo, n_s, &rng);
      let tuple = separate_pixel_light_tuple(idx, range.offset, range.count);
      var dup = false;
      if (k_pix <= 16u) {
        for (var k = 0u; k < idx; k++) {
          if (separate_pixel_light_tuple(k, range.offset, range.count) == tuple) {
            dup = true;
            break;
          }
        }
      }
      if (!dup) {
        var step_light: ReflectedLight;
        separate_accumulate_light(tuple, geometry, material, occlusion, refl_n, refl_dir, want_diff, px_u, &step_light);
        let stratum_w = f32(n_s);
        reflected.diffuse += step_light.diffuse * stratum_w;
        reflected.specular += step_light.specular * stratum_w;
      }
    }
  }
  let emissive = select(material.emissive, vec3f(0.0), shading_view.lighting_mode == 4u);
  return reflected.diffuse + reflected.specular + emissive;
}
`;
}

export function nativeTransparencyDescriptor(
  program: NativeMaterialProgram,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  profile: {
    unlit: boolean;
    physical: boolean;
    vsmFilter: VsmFilterMode;
    layers: "insert" | "shade" | "temporal" | "separate" | "refractive";
    /** Actual GI receiver capture/compose specialization, only lit nonrefractive routes. */
    receiverMode?: "capture" | "compose";
    /** Private depth-winning optical color/roughness publication. */
    refractiveClosure?:boolean;
    clouds?: boolean;
    fog?: boolean;
    fogRgbExtinction?: boolean;
    sharedShadowVolume?: boolean;
    indirectFirstInstance?: boolean;
    bankCount?: number;
  }
): AppearanceRenderDescriptor {
  const isSeparate = profile.layers === "separate";
  const isRefractive = profile.layers === "refractive";
  const refractiveClosure=isRefractive&&profile.refractiveClosure===true;
  const receiverCapture=profile.receiverMode==="capture";
  const receiverCompose=profile.receiverMode==="compose";
  if(profile.receiverMode&&(profile.unlit||isRefractive||(profile.layers!=="shade"&&!isSeparate)))
    throw new RangeError("Forward GI receiver route must be actual lit transparency");
  const hasAuthoredDeltaGlass = isRefractive && program.outputs[AUTHORED_DELTA_GLASS_OUTPUT] !== undefined;
  const hasAuthoredHeight = isRefractive && program.outputs[AUTHORED_HEIGHT_OUTPUT] !== undefined;
  const isShadingPhase = profile.layers === "shade" || isSeparate;
  const isAlphaOnlyPhase = profile.layers === "insert" || profile.layers === "temporal";
  // Project insert/temporal to alpha; actual refractive front preserves true raster normals and the full geometry identity. Material closure is evaluated by the shared current world source.
  const projectedProgram = isAlphaOnlyPhase
    ? projectNativeMaterial(program, program.outputs.alpha ? ["alpha"] : [])
    : isRefractive
      ? projectNativeMaterial(
          program,
          ["baseColor", "roughness", "alpha", ...(hasAuthoredDeltaGlass?[AUTHORED_DELTA_GLASS_OUTPUT]:[]), ...(hasAuthoredHeight ? AUTHORED_HEIGHT_OUTPUTS : ["normalTS"]), ...(refractiveClosure?["metallic","ior","specularWeight","specularColor","coatWeight","thinFilmWeight","fuzzWeight","translucencyWeight","transmission","anisotropyStrength","f82Tint","diffuseRoughness","emissive","occlusion"]:[])].filter((k) => program.outputs[k] !== undefined)
        )
      : program;
  const evalStart = projectedProgram.source.indexOf("fn native_material_evaluate(");
  const evalBody = evalStart >= 0 ? projectedProgram.source.slice(evalStart) : projectedProgram.source;
  const phaseUsesSamples = (
    isShadingPhase ||
    /native_material_(sample|product)_\d+\(/.test(evalBody));
  const rotateStart = projectedProgram.source.indexOf("fn native_material_rotate(");
  const effectiveProgram =
    isAlphaOnlyPhase && !phaseUsesSamples && rotateStart > 0
      ? Object.freeze({
          ...projectedProgram,
          virtualTextures: false,
          source: projectedProgram.source.slice(rotateStart),
          key: `${projectedProgram.key}/scalar-alpha`
        })
      : projectedProgram;
  const phaseNeedsFeedback = !!program.virtualTextures && phaseUsesSamples;
  const phaseMaterialLayout = phaseUsesSamples ? materialLayout : [];
  const shading = {
    compact: false,
    unlit: profile.unlit,
    reactive: false,
    finalPixel: false,
    vsmFilter: isSeparate ? ("point" as const) : profile.vsmFilter,
    physicalSun: profile.physical && !profile.unlit,
    forward: true,
    // Active GI is an exact receiver publication; disabled explicitly permits IBL.
    forwardGi: isShadingPhase && !profile.unlit && !receiverCapture,
    forwardReceiverCapture: receiverCapture||receiverCompose,
    clouds: profile.clouds,
    ambientOcclusion: "off" as const,
    reflections: "off" as const,
    costSlice: "G" as const
  };
  const hasMappedNormal = Boolean(
    effectiveProgram.outputs.normalTS ||
      effectiveProgram.outputs.coatNormalTS ||
      effectiveProgram.outputs.anisotropyStrength
  );
  // Explicit forward specialization reuses eager Sun and complete material math,
  // without compute diagnostic, screen AO/GI, SSSR or temporal side effects.
  const rawShared = isShadingPhase
    ? nativeSurfaceShadingWgsl(effectiveProgram, { ...shading, forward: true })
    : { lighting: "", material: "" };
  const shared =
    isSeparate && !profile.unlit && !profile.receiverMode
      ? {
          lighting: rawShared.lighting,
          material: rawShared.material.replace(
            "shade_standard_material_direct(",
            "separate_translucency_direct("
          )
        }
      : rawShared;
  const layout = isShadingPhase
    ? nativeSurfaceBindingGroups([], shading)[1]!
        .filter((entry) => entry.binding !== 14 && entry.binding !== 20)
        .map((entry) => ({
          ...entry,
          visibility: GPUShaderStage.FRAGMENT,
          ...(entry.buffer?.type === "storage"
            ? { buffer: { ...entry.buffer, type: "read-only-storage" as const } }
            : {})
        }))
    : [];
  const physicalBindings: GPUBindGroupLayoutEntry[] =
    isShadingPhase && profile.physical
      ? [
          {
            binding: 14,
            visibility: 2,
            texture: {
              sampleType: "float" as const,
              viewDimension: "2d" as const
            }
          },
          {
            binding: 19,
            visibility: 2,
            texture: {
              sampleType: "float" as const,
              viewDimension: "3d" as const
            }
          },
          { binding: 20, visibility: 2, sampler: { type: "filtering" } },
          ...(profile.unlit ? [{ binding: 12, visibility: 2, buffer: { type: "uniform" as const } }] : [])
        ]
      : [];
  const fogBindings: GPUBindGroupLayoutEntry[] =
    isShadingPhase && profile.physical && profile.fog && !receiverCapture
      ? [
          { binding: 23, visibility: 2, buffer: { type: "uniform" as const } },
          { binding: 24, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
          { binding: 25, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "2d" as const } },
          ...(profile.fogRgbExtinction ? [{binding:26,visibility:2,texture:{sampleType:"float" as const,viewDimension:"3d" as const}}] : [])
        ]
      : [];
  const sharedShadowBindings: GPUBindGroupLayoutEntry[] =
    isShadingPhase && profile.physical && !profile.unlit && profile.sharedShadowVolume
      ? [
          {
            binding: NATIVE_SHARED_SHADOW_VOLUME_BINDING,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: "float" as const, viewDimension: "3d" as const }
          },
          {
            binding: NATIVE_SHARED_SHADOW_PARAMS_BINDING,
            visibility: GPUShaderStage.FRAGMENT,
            buffer: { type: "uniform" as const }
          }
        ]
      : [];
  const scalar = (name: string, fallback: string): string =>
    effectiveProgram.outputs[name] ? `values[${effectiveProgram.outputs[name]![0]}u]` : fallback;
  const vector=(name:string,fallback:string):string=>{
    const refs=effectiveProgram.outputs[name];
    return refs?.length===3?`vec3f(${refs.map(ref=>`values[${ref}u]`).join(",")})`:fallback;
  };
  const bankCount = profile.bankCount ?? 4;
  const shader = nativePacketVisibilityShader(
    effectiveProgram,
    phaseMaterialLayout,
    bankCount,
    {
      primitiveIndex: false,
      indirectFirstInstance: profile.indirectFirstInstance ?? true
    },
    {
    lit: isShadingPhase && !profile.unlit,
    feedback: phaseNeedsFeedback,
    voidOutput: profile.layers === "insert" || receiverCapture,
    needsWorldPosition: profile.layers !== "insert",
    needsPrimitive: isRefractive || profile.layers === "shade" || (isSeparate && !profile.unlit),
    needsNormal: isRefractive,
    sourceBoundary:isRefractive,
    needsTangent: (isShadingPhase && !profile.unlit && hasMappedNormal) || (isRefractive && Boolean(effectiveProgram.outputs.normalTS)),
    lightingLayout: [
      ...layout,
      ...physicalBindings,
      ...fogBindings,
      ...sharedShadowBindings
    ],
    geometryLayout: [
      { binding: 13, visibility: 2, texture: { sampleType: "depth" } },
      { binding: 14, visibility: 2, buffer: { type: "uniform", minBindingSize: 16 } },
      ...(receiverCapture
        ? [{binding:NATIVE_FORWARD_GI_ARENA_BINDING,visibility:2,buffer:{type:"storage" as const}}]
        : profile.layers === "temporal" || isSeparate
        ? [
            { binding: 16, visibility: 2, buffer: { type: "uniform" as const } },
            { binding: 17, visibility: 2, buffer: { type: "read-only-storage" as const } }
          ]
        : isRefractive
          ? []
          : [
              {
                binding: 15,
                visibility: 2,
                buffer: {
                  type: "storage" as const
                }
              }
            ])
    ],
    declarations: /* wgsl */ `
struct NativeForwardSettings { camera_position_exposure: vec4f, view_matrix: mat4x4f }
var<private> settings: NativeForwardSettings;
@group(0) @binding(13) var opaque_depth: texture_depth_2d;
@group(0) @binding(14) var<uniform> forward_parameters: vec4f; // P, km/world, frame, diagnostic
${
  profile.physical && isShadingPhase
    ? `
${profile.unlit ? ATMOSPHERE_RUNTIME_WGSL + "@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;" : ""}
${profile.unlit ? "@group(1) @binding(14) var air_transmittance: texture_2d<f32>;" : ""}
@group(1) @binding(19) var air_aerial_perspective: texture_3d<f32>;
${profile.unlit ? "@group(1) @binding(20) var air_sampler: sampler;" : ""}
`
    : ""
}
${isShadingPhase ? shared.lighting : ""}
${
  profile.physical && profile.fog && isShadingPhase && !receiverCapture
    ? `${FOG_TYPES_AND_SAMPLING_WGSL}
${profile.fogRgbExtinction?FOG_RGB_CAMERA_WGSL:""}
@group(1) @binding(23) var<uniform> fog_params: FogParameters;
@group(1) @binding(24) var fog_integrated: texture_3d<f32>;
@group(1) @binding(25) var fog_sky_irradiance: texture_2d<f32>;
${profile.fogRgbExtinction?"@group(1) @binding(26) var fog_integrated_trans:texture_3d<f32>;":""}`
    : ""
}
${
  profile.physical && !profile.unlit && profile.sharedShadowVolume && isShadingPhase
    ? `${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}
@group(1) @binding(${NATIVE_SHARED_SHADOW_VOLUME_BINDING}) var shared_shadow_volume: texture_3d<f32>;
@group(1) @binding(${NATIVE_SHARED_SHADOW_PARAMS_BINDING}) var<uniform> shared_shadow_params: SharedShadowVolumeParams;`
    : ""
}
${isShadingPhase ? NATIVE_DIFFUSE_AO_WGSL : ""}
${
  isShadingPhase && isSeparate && !profile.unlit && !profile.receiverMode
    ? separateTranslucencyDirectWgsl(shading.physicalSun)
    : ""
}
${isShadingPhase ? OPTICAL_TRANSPORT_WGSL : ""}
${hasAuthoredHeight ? AUTHORED_HEIGHT_BUMP_WGSL : ""}
${hasAuthoredDeltaGlass ? AUTHORED_SPECULAR_NORMAL_WGSL : ""}
${phaseNeedsFeedback ? VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL : ""}
${profile.layers === "shade"&&!receiverCapture ? NATIVE_OIT_WEIGHT_WGSL : ""}
${receiverCapture ? NATIVE_FORWARD_GI_CAPTURE_WGSL : ""}
${
  receiverCapture || profile.layers === "temporal" || isSeparate || isRefractive
    ? ""
    : NATIVE_LAYERED_OIT_WGSL + NATIVE_OIT_ARENA_WGSL +
      "@group(0) @binding(15) var<storage, read_write> oit_layers: array<atomic<u32>>;" +
      (profile.layers === "shade" ? NATIVE_OIT_APPEND_WGSL : "")
}
${
  isRefractive
    ? `fn refr_oct_encode(n_in: vec3f) -> vec2f {
  let l1 = abs(n_in.x) + abs(n_in.y) + abs(n_in.z);
  var p = n_in.xy / max(l1, 1.0e-20);
  if (n_in.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}`
    : ""
}
${
  isShadingPhase
    ? `fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if (squared > 1e-20) { return value * inverseSqrt(squared); }
  return fallback;
}`
    : ""
}
${
  !receiverCapture&&(profile.layers === "temporal" || isSeparate)
    ? `${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
@group(0) @binding(16) var<uniform> temporal_view: NativeTemporalSeedView;
@group(0) @binding(17) var<storage, read> source_instances: array<EEngineInstanceRecord>;`
    : ""
}
${receiverCapture ? "" : isRefractive ? (refractiveClosure?"struct NativeOitOutput { @location(0) key:vec4u, @location(1) closure:vec4u }":"alias NativeOitOutput = vec4u;") : profile.layers === "temporal" ? "alias NativeOitOutput = vec4f;" : isSeparate ? "struct NativeOitOutput { @location(0) color: vec4f, @location(1) vel_accum: vec4f, @location(2) depth_max: vec2f }" : profile.layers === "shade" ? "struct NativeOitOutput { @location(0) accumulation: vec4f, @location(1) reveal: f32, @location(2) near_color: vec4f }" : ""}
`,
    body: /* wgsl */ `
  // All C/X/Y derivatives above precede discard. Reject occluded fragments
  // before evaluating material/VT when writable storage or separate depth disables hardware early-Z.
  let pixel = vec2u(fragment.position.xy);
  ${
    isShadingPhase && !receiverCapture && !receiverCompose && !phaseNeedsFeedback && profile.layers !== "shade"
      ? ""
      : "if (fragment.position.z <= textureLoad(opaque_depth, vec2i(pixel), 0)) { discard; }"
  }
  ${
    phaseNeedsFeedback
      ? `let vt_frame = u32(forward_parameters.z);
  native_vt_feedback_active = ((pixel.x ^ vt_frame) & 1u) == 0u && ((pixel.y ^ (vt_frame >> 1u)) & 1u) == 0u;
  ${program.virtualTextureScreenPriority ? "native_vt_important = all(abs(vec2f(pixel) + vec2f(0.5) - vec2f(textureDimensions(opaque_depth)) * 0.5) < vec2f(textureDimensions(opaque_depth)) * 0.25);" : ""}`
      : ""
  }
  ${
    isShadingPhase
      ? `settings.camera_position_exposure = vec4f(view.camera_position.xyz, forward_parameters.x);
  settings.view_matrix = view.view_matrix;`
      : ""
  }
  ${receiverCompose ? `
  native_forward_receiver_identity=view_geometry_key_encode(fragment.identity.x,fragment.identity.y,fragment.primitive);
  native_forward_receiver_depth=bitcast<u32>(fragment.position.z);
  native_forward_receiver_valid=true;
  let forwardRecord=native_forward_gi_lookup(pixel,vec2u(shading_view.width,shading_view.height),shading_view.frame_index);
  // The exact found path does no duplicate source material/direct work.
  // Missing/overflow records must retain real source alpha and direct
  // radiance in a bounded actual fragment fallback, never disappear.
  var alpha=forwardRecord.alpha;
  var indirect=select(vec3f(0.0),forwardRecord.outgoing,forwardRecord.state==${NATIVE_FORWARD_GI_READY}u);
  switch shading_view.lighting_mode {
    case 1u,4u,5u,8u:{indirect=vec3f(0.0);}
    case 2u:{indirect=forwardRecord.diffuse;}
    case 3u:{indirect=forwardRecord.glossy+forwardRecord.coat;}
    case 6u:{indirect=forwardRecord.glossy;}
    case 7u:{indirect=forwardRecord.coat;}
    default:{}
  }
  var receiverColor=forwardRecord.direct+indirect;
  ` : `
  let values = native_material_evaluate(entry.constant_base, inputs);
  let alpha = clamp(${scalar("alpha", "1.0")}, 0.0, 1.0);
  if (alpha == 0.0) { discard; }`}
${
  isRefractive
    ? `
  ${
    hasAuthoredHeight
      ? `let authored_h = vec3f(${effectiveProgram.outputs[AUTHORED_HEIGHT_OUTPUT]!.map(ref=>`values[${ref}u]`).join(", ")});
  let n_sh_source = ee_authored_height_normal(normal, pos_dx, pos_dy, authored_h, ${scalar(AUTHORED_HEIGHT_STRENGTH, "0.0")}, ${scalar(AUTHORED_HEIGHT_DISTANCE, "0.0")}, 1.0);`
      : effectiveProgram.outputs.normalTS
      ? `let basis_r = mat3x3f(tangent, cross(normal, tangent) * tangent_w, normal);
  let n_ts = vec3f(values[${effectiveProgram.outputs.normalTS[0]}u], values[${effectiveProgram.outputs.normalTS[1]}u], values[${effectiveProgram.outputs.normalTS[2]}u]);
  let n_sh_raw = basis_r * n_ts;
  let n_sh_source = select(normal, normalize(n_sh_raw), dot(n_sh_raw, n_sh_raw) > 1e-10);`
      : "let n_sh_source = normal;"
  }
  ${hasAuthoredDeltaGlass?`let source_wo=native_primary_ray_outgoing(view.camera_position.xyz,fragment.world_position.xyz,view.clip_from_world,view.view_matrix);
  let n_sh=ee_authored_valid_specular_normal(geometric,source_wo,n_sh_source);
  let source_geom=select(-geometric,geometric,authored_front);`:`let n_sh=n_sh_source;let source_geom=select(-geometric,geometric,authored_front);`}
  let color=max(${vector("baseColor","vec3f(1.0)")},vec3f(0.0));
  let rough=clamp(${scalar("roughness","0.05")},${hasAuthoredDeltaGlass?"0.0":"0.002"},1.0);
  ${refractiveClosure?`
  let source_key=view_geometry_key_encode(fragment.identity.x,fragment.identity.y,fragment.primitive);
  let frontKey=vec4u(pack2x16snorm(refr_oct_encode(n_sh)),pack2x16snorm(refr_oct_encode(source_geom)),source_key);
  // Same actual front fragment, full projected optical graph (including actual vertexColor dependencies).
  // Unsupported surface terms stay invalid; frozen per-source bulk table independently qualifies IOR/T/medium.
  let qualified=!${hasAuthoredHeight?"true":"false"} && alpha==1.0 &&
    clamp(${scalar("metallic","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("coatWeight","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("thinFilmWeight","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("fuzzWeight","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("translucencyWeight","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("transmission","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("anisotropyStrength","0.0")},0.0,1.0)==0.0 &&
    clamp(${scalar("diffuseRoughness","0.0")},0.0,1.0)==0.0 &&
    all(clamp(${vector("f82Tint","vec3f(1.0)")},vec3f(0.0),vec3f(1.0))==vec3f(1.0)) &&
    ${scalar("specularWeight","1.0")}==1.0 &&
    all(${vector("specularColor","vec3f(1.0)")}==vec3f(1.0)) &&
    all(max(${vector("emissive","vec3f(0.0)")},vec3f(0.0))==vec3f(0.0)) &&
    clamp(${scalar("occlusion","1.0")},0.0,1.0)==1.0 &&
    all(color>=vec3f(0.0))&&all(color<=vec3f(3.402823466e38))&&rough>=0.0&&rough<=1.0&&
    ${hasAuthoredDeltaGlass?`${scalar(AUTHORED_DELTA_GLASS_OUTPUT,"0.0")}==1.0&&rough==0.0`:"true"};
  let closure=select(vec4u(0u),vec4u(bitcast<vec3u>(color),bitcast<u32>(rough)|0x80000000u),qualified);
  return NativeOitOutput(frontKey,closure);
  `:`let is_delta_glass = ${hasAuthoredDeltaGlass ? `${scalar(AUTHORED_DELTA_GLASS_OUTPUT, "0.0")} == 1.0 && rough == 0.0` : "false"};
  return vec4u(
    pack2x16snorm(refr_oct_encode(n_sh)),
    pack2x16snorm(refr_oct_encode(source_geom)),
    pack4x8unorm(vec4f(sqrt(clamp(color, vec3f(0.0), vec3f(1.0))), select(sqrt(rough), 0.0, is_delta_glass))),
    select(0xffffffffu,fragment.identity.x,alpha==1.0)
  );`}
`
    : profile.layers === "temporal"
    ? `
  let hot_inst = frame_instances[fragment.identity.x];
  var previous_world = fragment.world_position;
  if (!hot_instance_motion_identity(hot_inst)) {
    previous_world = eengine_instance_previous_from_current(source_instances[fragment.identity.x]) * fragment.world_position;
  }
  let previous_clip = temporal_view.previous_projection * temporal_view.previous_view * previous_world;
  let previous_uv = previous_clip.xy / previous_clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  let current_uv = fragment.position.xy / vec2f(temporal_view.control.xy);
  let valid = temporal_view.control.z != 0u && hot_instance_motion_valid(hot_inst) &&
    previous_clip.w > 1e-6 && previous_clip.z >= 0.0 && previous_clip.z <= previous_clip.w &&
    all(previous_uv >= vec2f(0.0)) && all(previous_uv < vec2f(1.0)) &&
    all(abs(previous_clip) < vec4f(3.402823466e38));
  return vec4f(select(vec2f(0.0), current_uv - previous_uv, valid), fragment.position.z,
    select(-alpha, alpha, valid));
`
    : profile.layers === "insert"
      ? `
  {
    let offset = (pixel.y * textureDimensions(opaque_depth).x + pixel.x) * NATIVE_OIT_LAYERS;
    var layer = native_oit_pack(fragment.position.z, alpha);
    for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
      let original = atomicMin(&oit_layers[offset + i], layer);
      if (original == 0xffffffffu) { break; }
      layer = max(layer, original);
    }
  }
`
      : `
  let position = fragment.world_position.xyz;
  ${receiverCompose?`if !forwardRecord.found {
    let values=native_material_evaluate(entry.constant_base,inputs);
    alpha=clamp(${scalar("alpha","1.0")},0.0,1.0);
    if alpha==0.0 {discard;}`:""}
  ${
    profile.unlit
      ? ""
      : `
  ${hasMappedNormal ? "let basis = mat3x3f(tangent, cross(normal, tangent) * tangent_w, normal);" : ""}
  let resolved_position = position;
    let resolved = NativeForwardReceiver(fragment.flags, vec4f(geometric, 0.0));
  var sun_visibility = 1.0;
  ${profile.receiverMode?`native_forward_receives_shadow=(fragment.flags & 4u)!=0u && ${receiverCapture?"native_forward_capture_visibility_enabled(vec2u(shading_view.width,shading_view.height),shading_view.frame_index)":"forwardRecord.visibilityEnabled"};
  native_forward_unqualified_local=false;native_forward_local_input_pending=false;native_forward_unqualified_sun=false;`:""}
  ${
    profile.physical
      ? `if (native_physical_sun.solar_disabled == 0u && ${profile.receiverMode?"native_forward_receives_shadow":"(fragment.flags & 4u) != 0u"}) {
    ${
      profile.sharedShadowVolume
        ? `var need_vsm=true;
    if (shared_shadow_volume_is_active(shared_shadow_params)) {
      let shv_lin_depth = max(-(view.view_matrix * vec4f(position, 1.0)).z, 0.0);
      let shv_sample = shared_shadow_volume_sample_world(position, shv_lin_depth, shared_shadow_params, shared_shadow_volume, air_sampler);
      if all(shv_sample>=vec4f(0.0)) {
        sun_visibility=clamp(dot(shv_sample.rgb,vec3f(0.2126,0.7152,0.0722)),0.0,1.0);need_vsm=false;
      }
    }
    if need_vsm {
      var incident: GpuPrimitiveTypeTable;
      incident.direction = normalize(native_physical_sun.sun_direction_world);
      incident.color = vec3f(1.0);
      let sun_sample=vsm_sample_qualified_directional(position,geometric,incident,pixel);
      sun_visibility=${profile.receiverMode?"select(0.0,sun_sample.visibility,sun_sample.qualified)":"sun_sample.visibility"};
      ${profile.receiverMode?"native_forward_unqualified_sun=!sun_sample.qualified;":""}
    }`
        : `{
      var incident: GpuPrimitiveTypeTable;
      incident.direction = normalize(native_physical_sun.sun_direction_world);
      incident.color = vec3f(1.0);
      let sun_sample=vsm_sample_qualified_directional(position,geometric,incident,pixel);
      sun_visibility=${profile.receiverMode?"select(0.0,sun_sample.visibility,sun_sample.qualified)":"sun_sample.visibility"};
      ${profile.receiverMode?"native_forward_unqualified_sun=!sun_sample.qualified;":""}
    }`
    }
  }`
      : ""
  }
  `
  }
${!profile.unlit&&!receiverCapture&&!receiverCompose?`
  native_forward_receiver_identity=view_geometry_key_encode(fragment.identity.x,fragment.identity.y,fragment.primitive);
  native_forward_receiver_depth=bitcast<u32>(fragment.position.z);
  native_forward_receiver_valid=true;
`:""}
${shared.material}
${receiverCompose?`
    receiverColor=color;
    if(!forwardRecord.indirectEnabled){
      native_forward_analytic_environment=true;
      receiverColor+=native_environment(material,mapped_normal,normal,direction,pixel,view_depth,occlusion);
    }
  }
  let color=receiverColor;
`:""}
${receiverCapture?`
  // GI-disabled direct-shadow receivers still own the ordinary full analytic
  // environment response. Evaluate it once here; backend publishes known
  // zero GI bounce, and found compose only reads the captured sum.
  var capturedColor=color;
  if(!native_forward_capture_indirect_enabled(vec2u(shading_view.width,shading_view.height),shading_view.frame_index)){
    capturedColor+=native_environment(material,mapped_normal,normal,direction,pixel,view_depth,occlusion);
  }
  native_forward_receiver_append(pixel,vec2u(shading_view.width,shading_view.height),shading_view.frame_index,view_geometry_key_encode(fragment.identity.x,fragment.identity.y,fragment.primitive),
    bitcast<u32>(fragment.position.z),position,alpha,geometry.geometric_normal,
    max(length(pos_dx),length(pos_dy)),mapped_normal,direction,material,capturedColor,native_forward_receives_shadow,native_forward_unqualified_local,native_forward_local_input_pending||native_forward_unqualified_sun);
  return;
`:`
  let shaded_color = color;
  // OIT publishes an exact f32 source record, not an FP16 presentation
  // surface. Never lift source primaries or clip their exposure here. The
  // compositing output owns finite FP16 range; Separate retains its existing
  // physical target contract.
  var radiance = ${isSeparate?`clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(shaded_color) * forward_parameters.x,
    vec3f(0.0),
    vec3f(65504.0)
  )`:`eengine_linear_rec709_to_rec2020(max(shaded_color,vec3f(0.0))) * forward_parameters.x`};
  ${
    profile.physical
      ? `{
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    let cam_pos = view.camera_position.xyz;
    let delta_world = position - cam_pos;
    let ray_dist = length(delta_world);
    let screen_uv = fragment.position.xy / max(vec2f(textureDimensions(opaque_depth)), vec2f(1.0));
    let linear_depth = max(-(view.view_matrix * vec4f(position, 1.0)).z, 0.0);
    ${
      profile.fog
        ? `if (fog_is_enabled(fog_params)) {
      let ray_dir = delta_world / max(ray_dist, 1e-5);
      let fog_opt = ${profile.fogRgbExtinction?"fog_evaluate_unified_lit_rgb":"fog_evaluate_unified"}(
        screen_uv,
        cam_pos,
        ray_dir,
        linear_depth,
        ray_dist,
        false,
        ${profile.fogRgbExtinction?"1.0,":""}
        fog_params,
        native_physical_sun,
        fog_integrated,
        ${profile.fogRgbExtinction?"fog_integrated_trans,":""}
        air_transmittance,
        fog_sky_irradiance,
        air_sampler
      );
      seg_inscatter = fog_opt.inscattering;
      seg_trans = fog_opt.transmittance;
    }`
        : ""
    }
    if (native_physical_sun.aerial_disabled == 0u &&
      (native_physical_sun.diagnostic_mode == 0u || native_physical_sun.diagnostic_mode == 5u)) {
      let cos_view_ap = max(linear_depth / max(ray_dist, 1e-4), 0.1);
      let aerial_start_km = native_physical_sun.aerial_start_distance_km / cos_view_ap;
      let transport = atmosphere_aerial_lookup_offset(
        screen_uv,
        atmosphere_world_to_planet_radius(cam_pos, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
        atmosphere_world_to_planet_radius(position, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
        aerial_start_km,
        native_physical_sun,
        air_transmittance,
        air_aerial_perspective,
        air_sampler
      );
      seg_inscatter += seg_trans * transport.inscattering * native_physical_sun.sky_luminance_scale;
      seg_trans *= transport.transmittance;
    }
    radiance = ${isSeparate?
      "eengine_apply_optical_transport(radiance, seg_inscatter * forward_parameters.x, seg_trans)":
      "eengine_linear_rec709_to_rec2020(max(seg_inscatter + seg_trans * max(shaded_color,vec3f(0.0)),vec3f(0.0))) * forward_parameters.x"};
  }`
      : ""
  }
  ${
    isSeparate
      ? `let safe_sep = select(vec3f(0.0), clamp(radiance, vec3f(0.0), vec3f(65000.0)), all(abs(radiance) <= vec3f(3.402823e38)));
  let hot_inst_s = frame_instances[fragment.identity.x];
  var prev_world_s = fragment.world_position;
  if (!hot_instance_motion_identity(hot_inst_s)) {
    prev_world_s = eengine_instance_previous_from_current(source_instances[fragment.identity.x]) * fragment.world_position;
  }
  let prev_clip_s = temporal_view.previous_projection * temporal_view.previous_view * prev_world_s;
  let dims_s = max(vec2f(temporal_view.control.xy), vec2f(1.0));
  let prev_uv_s = prev_clip_s.xy / max(abs(prev_clip_s.w), 1.0e-6) * vec2f(0.5, -0.5) + vec2f(0.5);
  let curr_uv_s = fragment.position.xy / dims_s;
  let mv_valid_s = temporal_view.control.z != 0u && hot_instance_motion_valid(hot_inst_s) &&
    prev_clip_s.w > 1.0e-6 && all(abs(prev_clip_s) < vec4f(3.402823466e38));
  let v_px_s = clamp((curr_uv_s - prev_uv_s) * dims_s, vec2f(-220.0), vec2f(220.0));
  let w_mv_s = select(0.0, max(alpha, 0.02), mv_valid_s);
  let vel_accum_out = vec4f(v_px_s * w_mv_s, w_mv_s, dot(v_px_s, v_px_s) * w_mv_s);
  return NativeOitOutput(vec4f(safe_sep * alpha, alpha), vel_accum_out, vec2f(fragment.position.z, alpha));`
      : `let weight = native_oit_weight(alpha, (view.view_matrix * vec4f(position, 1.0)).z, forward_parameters.y);
  let dims_oit=textureDimensions(opaque_depth);let pixel_oit=pixel.y*dims_oit.x+pixel.x;
  if arrayLength(&oit_layers)>=native_oit_records(dims_oit.x*dims_oit.y) {
    native_oit_append(dims_oit.x*dims_oit.y,pixel_oit,fragment.position.z,view_geometry_key_encode(fragment.identity.x,fragment.identity.y,fragment.primitive),radiance,alpha);
  }
  let offset = pixel_oit * NATIVE_OIT_LAYERS;
  let packed = native_oit_pack(fragment.position.z, alpha);
  var transmission = 1.0;
  var near_layer = false;
  for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
    let layer = atomicLoad(&oit_layers[offset + i]);
    if (packed >> 8u) <= (layer >> 8u) + 1u {
      near_layer = layer != 0xffffffffu;
      break;
    }
    if layer != 0xffffffffu { transmission *= native_oit_transmission(layer); }
  }
  let safe_rad = select(
    vec3f(0.0),
    clamp(radiance, vec3f(0.0), vec3f(32000.0)),
    all(abs(radiance) <= vec3f(3.402823e38))
  );
  if near_layer {
    return NativeOitOutput(vec4f(0.0), alpha, vec4f(safe_rad * alpha * transmission, alpha * transmission));
  }
  return NativeOitOutput(vec4f(safe_rad * alpha, alpha) * weight, alpha, vec4f(0.0));`
  }
`}
`
}
`
  });
  return {
    source:
      (profile.layers === "temporal" || (isRefractive&&!refractiveClosure)
        ? shader.source.replace("-> NativeOitOutput {", "-> @location(0) NativeOitOutput {")
        : shader.source) +
      `
struct NativeForwardReceiver { flags: u32, world_plane: vec4f, }
`,
    groups: shader.groups,
    vertexEntryPoint: shader.vertexEntryPoint,
    fragmentEntryPoint: shader.fragmentEntryPoint,
    depthWrite: profile.layers === "temporal" || isRefractive,
    ...(isSeparate
      ? { cullModes: ["back", "front"] as const }
      : isRefractive
        ? { cullModes: ["none", "none"] as const }
        : {}),
    targets:
      receiverCapture ? [] : isRefractive
        ? (refractiveClosure?[{format:"rgba32uint"},{format:"rgba32uint"}]:[{ format: "rgba32uint" }])
        : profile.layers === "temporal"
          ? [{ format: "rgba32float" }]
          : profile.layers === "insert"
            ? []
            : isSeparate
              ? NATIVE_SEPARATE_TRANSLUCENCY_TARGETS
              : NATIVE_LAYERED_OIT_TARGETS
  };
}
