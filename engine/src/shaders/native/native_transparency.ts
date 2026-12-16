import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import {
  NATIVE_SHARED_SHADOW_PARAMS_BINDING,
  NATIVE_SHARED_SHADOW_VOLUME_BINDING,
  SHARED_SHADOW_VOLUME_CONSUMER_WGSL
} from "../lighting/shared_shadow_volume.js";
import { projectNativeMaterial, type NativeMaterialProgram } from "./native_material.js";
import { nativePacketVisibilityShader } from "./native_packet_visibility.js";
import { nativeSurfaceBindingGroups, nativeSurfaceShadingWgsl } from "./native_surface.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { AppearanceRenderDescriptor } from "../../gpu/AppearanceProgramRegistry.js";
import { NATIVE_AMBIENT_FILL_BINDING, NATIVE_TEMPORAL_SEED_VIEW_WGSL } from "../../gpu/FinalPixelAbi.js";
import { localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import { AMBIENT_FILL_WGSL } from "../ambient_fill.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_FLAG_TWO_SIDED,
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
 * Wave 5.3 Post-TSR Single-Pass Separate Translucency blend state (`rgba16float`, 100% WebGPU Core,
 * zero `float32-blendable` dependency).
 * Identical Porter-Duff Over math works BOTH for:
 *   - `renderScale == 1.0`: direct blend onto `postTranslucencyHdr` loaded with opaque HDR
 *   - `renderScale < 1.0`: offscreen clear `[0, 0, 0, 1]` -> accumulates `(L_premul, T = prod(1 - alpha))`
 */
export const NATIVE_SEPARATE_TRANSLUCENCY_TARGETS: readonly GPUColorTargetState[] = [
  {
    format: "rgba16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "zero", dstFactor: "one-minus-src-alpha", operation: "add" }
    }
  }
];

/**
 * Card I/TSR-b (`R5`, Scope 370): Subpixel jitter-compensated 9-tap deringed Lanczos2 upsample +
 * linear premultiplied `(L, T)` temporal stabilization over immutable Post-TSR `opaque_hdr` into
 * fresh transient `output_hdr` (`rgba16float`, 100% WebGPU Core: 3 read textures <= 16, 2 storage writes <= 4).
 *
 * Fast-path bypass: uncovered opaque pixels (`a >= 0.999 && rgb <= 1e-6` in 5-tap cross and history)
 * immediately copy `opaque_hdr` with zero Lanczos2 work. Static/slow cameras accumulate across the Halton
 * cycle (`alpha = 0.25`, tightly clamped to current 3x3 `[min9, max9]`); moving cameras ramp `alpha -> 1.0`
 * for zero foreground-glass parallax ghosting while keeping sharp deringed Lanczos2 reconstruction.
 */
export const SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL = /* wgsl */ `
struct SeparateCompositeParams {
  output_dims: vec2u,
  internal_dims: vec2u,
  jitter_px: vec2f,
  downscale: vec2f,
  alpha_blend: f32,
  history_valid: u32,
  pad0: u32,
  pad1: u32,
}

@group(0) @binding(0) var opaque_hdr: texture_2d<f32>;
@group(0) @binding(1) var separate_hdr: texture_2d<f32>;
@group(0) @binding(2) var prev_separate_history: texture_2d<f32>;
@group(0) @binding(3) var<uniform> params: SeparateCompositeParams;
@group(0) @binding(4) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(5) var<storage, read> prior_exposure: array<f32>;
@group(0) @binding(6) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var next_separate_history: texture_storage_2d<rgba16float, write>;

fn sep_lanczos2_sq(x2: f32) -> f32 {
  let d = min(x2, 4.0);
  let a = (2.0 / 5.0) * d - 1.0;
  let b = (1.0 / 4.0) * d - 1.0;
  return ((25.0 / 16.0) * a * a - (25.0 / 16.0 - 1.0)) * (b * b);
}

fn sep_is_empty(s: vec4f) -> bool {
  return s.a >= 0.999 && (s.r + s.g + s.b) <= 1.0e-6;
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

  let src_pos = (vec2f(gid.xy) + vec2f(0.5)) * params.downscale + params.jitter_px;
  let center_in = clamp(vec2i(floor(src_pos)), vec2i(0), max_in);

  let c0 = textureLoad(separate_hdr, center_in, 0);
  let cL = textureLoad(separate_hdr, clamp(center_in + vec2i(-1, 0), vec2i(0), max_in), 0);
  let cR = textureLoad(separate_hdr, clamp(center_in + vec2i(1, 0), vec2i(0), max_in), 0);
  let cU = textureLoad(separate_hdr, clamp(center_in + vec2i(0, -1), vec2i(0), max_in), 0);
  let cD = textureLoad(separate_hdr, clamp(center_in + vec2i(0, 1), vec2i(0), max_in), 0);
  let prev_h = select(
    vec4f(0.0, 0.0, 0.0, 1.0),
    textureLoad(prev_separate_history, pixel, 0),
    params.history_valid != 0u
  );
  if (
    sep_is_empty(c0) &&
    sep_is_empty(cL) &&
    sep_is_empty(cR) &&
    sep_is_empty(cU) &&
    sep_is_empty(cD) &&
    sep_is_empty(prev_h)
  ) {
    textureStore(next_separate_history, pixel, vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(output_hdr, pixel, opaque);
    return;
  }

  // Exact jitter-compensated 3x3 Lanczos2 reconstruction with 2x2 center deringing clamp.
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

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let coord = clamp(center_in + vec2i(dx, dy), vec2i(0), max_in);
      let s = clamp(textureLoad(separate_hdr, coord, 0), vec4f(0.0), vec4f(65504.0, 65504.0, 65504.0, 1.0));
      min9 = min(min9, s);
      max9 = max(max9, s);
      if ((dx == 0 || dx == step_x) && (dy == 0 || dy == step_y)) {
        min2 = min(min2, s);
        max2 = max(max2, s);
      }
      let off = vec2f(f32(dx), f32(dy)) - frac;
      let w = sep_lanczos2_sq(dot(off, off));
      acc += s * w;
      wsum += w;
    }
  }
  var sep_curr = clamp(c0, vec4f(0.0), vec4f(65504.0, 65504.0, 65504.0, 1.0));
  if (wsum > 1.0e-5) {
    sep_curr = clamp(acc / wsum, min2, max2);
  }

  var sep_final = sep_curr;
  if (params.history_valid != 0u && params.alpha_blend < 0.999) {
    let cur_e = pre_exposure[0];
    let pri_e = prior_exposure[0];
    let exp_ok = cur_e > 0.0 && pri_e > 0.0 && cur_e < 1.0e6 && pri_e < 1.0e6;
    let delta_exp = select(1.0, clamp(cur_e / pri_e, 1.0e-4, 1.0e4), exp_ok);
    let prev_scaled = vec4f(
      clamp(prev_h.rgb * delta_exp, vec3f(0.0), vec3f(65504.0)),
      clamp(prev_h.a, 0.0, 1.0)
    );
    let prev_clamped = clamp(prev_scaled, min9, max9);
    sep_final = mix(prev_clamped, sep_curr, clamp(params.alpha_blend, 0.05, 1.0));
  }
  sep_final = vec4f(clamp(sep_final.rgb, vec3f(0.0), vec3f(65504.0)), clamp(sep_final.a, 0.0, 1.0));
  textureStore(next_separate_history, pixel, sep_final);

  if (sep_is_empty(sep_final)) {
    textureStore(output_hdr, pixel, opaque);
    return;
  }
  let composed = clamp(sep_final.rgb + sep_final.a * opaque.rgb, vec3f(0.0), vec3f(65504.0));
  textureStore(output_hdr, pixel, vec4f(composed, opaque.a));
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
  reflected: ptr<function, ReflectedLight>
) {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  if (kind == 2u) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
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
    incident = get_point_light_info(source, geometry.position);
  } else {
    let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    incident = get_spot_light_info(source, geometry.position);
  }
  if (!(separate_luma(incident.color) > 0.0)) { return; }
  incident.color *= native_micro_visibility(incident.direction, occlusion);
  re_direct_physical(incident, geometry, material, reflected);
}

fn separate_translucency_ambient_fill(
  material: StandardMaterial,
  geometry: SurfaceGeometry,
  occlusion: NativeSurfaceOcclusion
) -> vec3f {
  if (ambient_fill.header.x == 0u) {
    return vec3f(0.0);
  }
  let no_v = saturate(dot(geometry.shading_normal, geometry.view_direction));
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, material.roughness);
  let spec_weight = environment_dfg_multi_scatter(dfg, material.specularF0);
  let has_coat = material.coatFactor > 0.0;
  let coat_no_v = saturate(dot(material.coatNormal, geometry.view_direction));
  let coat_fresnel = select(
    0.0,
    environment_clearcoat_dfg_fresnel(
      environment_dfg,
      environment_sampler,
      coat_no_v,
      material.coatRoughness,
      material.coatFactor
    ),
    has_coat
  );
  let diff_ao = native_diffuse_multi_bounce(occlusion.effective_visibility, material.diffuse);
  return eval_ambient_fill_lighting(
    geometry.position,
    geometry.shading_normal,
    geometry.view_direction,
    material.diffuse,
    spec_weight,
    material.roughness,
    diff_ao,
    occlusion.effective_visibility,
    has_coat,
    material.coatNormal,
    coat_fresnel,
    material.coatRoughness,
    occlusion.effective_visibility,
    shading_view.lighting_mode
  );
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
  let ambient_fill_rad = separate_translucency_ambient_fill(material, geometry, occlusion);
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
    return reflected.diffuse + reflected.specular + ambient_fill_rad;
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
        separate_accumulate_light(tuple, geometry, material, occlusion, refl_n, refl_dir, want_diff, &step_light);
        let stratum_w = f32(n_s);
        reflected.diffuse += step_light.diffuse * stratum_w;
        reflected.specular += step_light.specular * stratum_w;
      }
    }
  }
  let emissive = select(material.emissive, vec3f(0.0), shading_view.lighting_mode == 4u);
  return reflected.diffuse + reflected.specular + ambient_fill_rad + emissive;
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
    clouds?: boolean;
    fog?: boolean;
    sharedShadowVolume?: boolean;
    indirectFirstInstance?: boolean;
    bankCount?: number;
  }
): AppearanceRenderDescriptor {
  const isSeparate = profile.layers === "separate";
  const isRefractive = profile.layers === "refractive";
  const isShadingPhase = profile.layers === "shade" || isSeparate;
  const isAlphaOnlyPhase = profile.layers === "insert" || profile.layers === "temporal";
  // Project insert and temporal phases to alpha only; refractive front G-Buffer keeps baseColor, roughness, normalTS.
  const projectedProgram = isAlphaOnlyPhase
    ? projectNativeMaterial(program, program.outputs.alpha ? ["alpha"] : [])
    : isRefractive
      ? projectNativeMaterial(
          program,
          ["baseColor", "roughness", "normalTS", "alpha"].filter((k) => program.outputs[k] !== undefined)
        )
      : program;
  const evalStart = projectedProgram.source.indexOf("fn native_material_evaluate(");
  const evalBody = evalStart >= 0 ? projectedProgram.source.slice(evalStart) : projectedProgram.source;
  const phaseUsesSamples =
    isShadingPhase ||
    /native_material_(sample|product)_\d+\(/.test(evalBody);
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
    // Separate Translucency reads the opaque GI probes behind it (P1-4b); OIT shading keeps sky IBL for now.
    forwardGi: isSeparate && !profile.unlit,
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
    isSeparate && !profile.unlit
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
  const ambientFillBindings: GPUBindGroupLayoutEntry[] =
    isShadingPhase && !profile.unlit
      ? [{ binding: NATIVE_AMBIENT_FILL_BINDING, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" as const } }]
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
    isShadingPhase && profile.physical && profile.fog
      ? [
          { binding: 23, visibility: 2, buffer: { type: "uniform" as const } },
          { binding: 24, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
          { binding: 25, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "2d" as const } }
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
    voidOutput: profile.layers === "insert",
    needsWorldPosition: profile.layers !== "insert",
    needsNormal: isRefractive,
    needsTangent: (isShadingPhase && !profile.unlit && hasMappedNormal) || (isRefractive && Boolean(effectiveProgram.outputs.normalTS)),
    lightingLayout: [
      ...layout,
      ...ambientFillBindings,
      ...physicalBindings,
      ...fogBindings,
      ...sharedShadowBindings
    ],
    geometryLayout: [
      { binding: 13, visibility: 2, texture: { sampleType: "depth" } },
      { binding: 14, visibility: 2, buffer: { type: "uniform", minBindingSize: 16 } },
      ...(profile.layers === "temporal"
        ? [
            { binding: 16, visibility: 2, buffer: { type: "uniform" as const } },
            { binding: 17, visibility: 2, buffer: { type: "read-only-storage" as const } }
          ]
        : isSeparate || isRefractive
          ? []
          : [
              {
                binding: 15,
                visibility: 2,
                buffer: {
                  type: profile.layers === "insert" ? ("storage" as const) : ("read-only-storage" as const)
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
  profile.physical && profile.fog && isShadingPhase
    ? `${FOG_TYPES_AND_SAMPLING_WGSL}
@group(1) @binding(23) var<uniform> fog_params: FogParameters;
@group(1) @binding(24) var fog_integrated: texture_3d<f32>;
@group(1) @binding(25) var fog_sky_irradiance: texture_2d<f32>;`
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
  isShadingPhase && !profile.unlit
    ? `${AMBIENT_FILL_WGSL}
@group(1) @binding(${NATIVE_AMBIENT_FILL_BINDING}) var<uniform> ambient_fill: AmbientFillUniform;
${separateTranslucencyDirectWgsl(shading.physicalSun)}`
    : ""
}
${isShadingPhase ? OPTICAL_TRANSPORT_WGSL : ""}
${phaseNeedsFeedback ? VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL : ""}
${profile.layers === "shade" ? NATIVE_OIT_WEIGHT_WGSL : ""}
${
  profile.layers === "temporal" || isSeparate || isRefractive
    ? ""
    : NATIVE_LAYERED_OIT_WGSL +
      (profile.layers === "insert"
        ? "@group(0) @binding(15) var<storage, read_write> oit_layers: array<atomic<u32>>;"
        : "@group(0) @binding(15) var<storage, read> oit_layers: array<u32>;")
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
  profile.layers === "temporal"
    ? `${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
@group(0) @binding(16) var<uniform> temporal_view: NativeTemporalSeedView;
@group(0) @binding(17) var<storage, read> source_instances: array<EEngineInstanceRecord>;`
    : ""
}
${isRefractive ? "alias NativeOitOutput = vec4u;" : profile.layers === "temporal" || isSeparate ? "alias NativeOitOutput = vec4f;" : profile.layers === "shade" ? "struct NativeOitOutput { @location(0) accumulation: vec4f, @location(1) reveal: f32, @location(2) near_color: vec4f }" : ""}
`,
    body: /* wgsl */ `
  // All C/X/Y derivatives above precede discard. Reject occluded fragments
  // before evaluating material/VT when writable storage or separate depth disables hardware early-Z.
  let pixel = vec2u(fragment.position.xy);
  ${
    isShadingPhase && !phaseNeedsFeedback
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
  let values = native_material_evaluate(entry.constant_base, inputs);
  let alpha = clamp(${scalar("alpha", "1.0")}, 0.0, 1.0);
  if (alpha == 0.0) { discard; }
${
  isRefractive
    ? `
  let base_col = ${
    effectiveProgram.outputs.baseColor
      ? `vec3f(values[${effectiveProgram.outputs.baseColor[0]}u], values[${effectiveProgram.outputs.baseColor[1]}u], values[${effectiveProgram.outputs.baseColor[2]}u])`
      : "vec3f(1.0)"
  };
  let rough = clamp(${scalar("roughness", "0.05")}, 0.002, 1.0);
  ${
    effectiveProgram.outputs.normalTS
      ? `let basis_r = mat3x3f(tangent, cross(normal, tangent) * tangent_w, normal);
  let n_ts = vec3f(values[${effectiveProgram.outputs.normalTS[0]}u], values[${effectiveProgram.outputs.normalTS[1]}u], values[${effectiveProgram.outputs.normalTS[2]}u]);
  let n_sh_raw = basis_r * n_ts;
  let n_sh = select(normal, normalize(n_sh_raw), dot(n_sh_raw, n_sh_raw) > 1e-10);`
      : "let n_sh = normal;"
  }
  return vec4u(
    pack2x16snorm(refr_oct_encode(n_sh)),
    pack2x16snorm(refr_oct_encode(geometric)),
    pack4x8unorm(vec4f(sqrt(clamp(base_col, vec3f(0.0), vec3f(1.0))), sqrt(rough))),
    (fragment.material & 0xffffu) | ((fragment.identity.x & 0xffffu) << 16u)
  );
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
      if (original == 0xffffffffu || original == layer) { break; }
      layer = max(layer, original);
    }
  }
`
      : `
  let position = fragment.world_position.xyz;
  ${
    profile.unlit
      ? ""
      : `
  ${hasMappedNormal ? "let basis = mat3x3f(tangent, cross(normal, tangent) * tangent_w, normal);" : ""}
  let resolved_position = position;
    let resolved = NativeForwardReceiver(fragment.flags, vec4f(geometric, 0.0));
  var sun_visibility = 1.0;
  ${
    profile.physical
      ? `if (native_physical_sun.solar_disabled == 0u && (fragment.flags & 4u) != 0u) {
    ${
      profile.sharedShadowVolume
        ? `if (shared_shadow_volume_is_active(shared_shadow_params)) {
      let shv_lin_depth = max(-(view.view_matrix * vec4f(position, 1.0)).z, 0.0);
      let shv_sample = shared_shadow_volume_sample_world(position, shv_lin_depth, shared_shadow_params, shared_shadow_volume, air_sampler);
      sun_visibility = clamp(dot(shv_sample.rgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    } else if (vsm_constants.depth_range.w != 0.0) {
      var incident: GpuPrimitiveTypeTable;
      incident.direction = normalize(native_physical_sun.sun_direction_world);
      incident.color = vec3f(1.0);
      sun_visibility = vsm_sample_directional(position, geometric, incident, pixel);
    }`
        : `if (vsm_constants.depth_range.w != 0.0) {
      var incident: GpuPrimitiveTypeTable;
      incident.direction = normalize(native_physical_sun.sun_direction_world);
      incident.color = vec3f(1.0);
      sun_visibility = vsm_sample_directional(position, geometric, incident, pixel);
    }`
    }
  }`
      : ""
  }
  `
  }
${shared.material}
  ${
    !isSeparate && !profile.unlit
      ? `let shaded_color = color + separate_translucency_ambient_fill(material, geometry, occlusion);`
      : `let shaded_color = color;`
  }
  var radiance = clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(shaded_color) * forward_parameters.x,
    vec3f(0.0),
    vec3f(65504.0)
  );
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
      let fog_opt = fog_evaluate_unified(
        screen_uv,
        cam_pos,
        ray_dir,
        linear_depth,
        ray_dist,
        false,
        fog_params,
        native_physical_sun,
        fog_integrated,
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
    radiance = eengine_apply_optical_transport(radiance, seg_inscatter * forward_parameters.x, seg_trans);
  }`
      : ""
  }
  ${
    isSeparate
      ? `let safe_sep = select(vec3f(0.0), clamp(radiance, vec3f(0.0), vec3f(65000.0)), all(abs(radiance) <= vec3f(3.402823e38)));
  return vec4f(safe_sep * alpha, alpha);`
      : `let weight = native_oit_weight(alpha, (view.view_matrix * vec4f(position, 1.0)).z, forward_parameters.y);
  let offset = (pixel.y * textureDimensions(opaque_depth).x + pixel.x) * NATIVE_OIT_LAYERS;
  let packed = native_oit_pack(fragment.position.z, alpha);
  var transmission = 1.0;
  var near_layer = false;
  for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
    let layer = oit_layers[offset + i];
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
`
}
`
  });
  return {
    source:
      (profile.layers === "temporal" || isSeparate || isRefractive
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
        ? { cullModes: ["back", "back"] as const }
        : {}),
    targets:
      isRefractive
        ? [{ format: "rgba32uint" }]
        : profile.layers === "temporal"
          ? [{ format: "rgba32float" }]
          : profile.layers === "insert"
            ? []
            : isSeparate
              ? NATIVE_SEPARATE_TRANSLUCENCY_TARGETS
              : NATIVE_LAYERED_OIT_TARGETS
  };
}
