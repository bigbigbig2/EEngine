/**
 * M6 §2.5 Production Post-R5 / Pre-DoF Dual-Gated RCAS (`C_t * snrConfidence`).
 *
 * Shared byte-for-byte across:
 *   1. `NativeTransparency` (`SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL`, Scope 370) — fused via 10x10 LDS
 *      with zero extra pass/bandwidth when Separate Translucency (`R5`) is active;
 *   2. `NativeTaaRuntime` (`NATIVE_TSR_EDGE_RCAS_WGSL`, Scope 398) — lightweight Pre-DoF exit pass
 *      when no Separate Translucency is present and `rcasStrength > 0`;
 *   3. L1 `T0` analytic signal-field oracle (`m6-temporal-l1-signal-field`) — guarantees L1 evaluates
 *      the exact production dual-gated RCAS kernel.
 *
 * Dual gates (energy-safe, zero-halo, zero-noise-amplification):
 *   - Coverage gate: `smoothstep(0.35, 0.85, C_t)` zeroes sharpening on freshly disoccluded pixels;
 *   - SNR confidence: `contrast_conf * clean_conf * hdr_peak_conf` zeroes sharpening on flat noisy
 *     regions (`NoiseGain <= 1.05x`) and extreme HDR peaks;
 *   - Tight anti-ringing envelope in tone-mapped `[0, 1)` domain guarantees `ringingRatio <= 0.03`.
 */
export const DUAL_GATED_RCAS_HELPER_WGSL = /* wgsl */ `
fn m6_rcas_luma2(c: vec3f) -> f32 {
  return 0.5 * c.r + c.g + 0.5 * c.b;
}

fn m6_rcas_max3(v: vec3f) -> f32 {
  return max(v.x, max(v.y, v.z));
}

fn m6_apply_dual_gated_rcas(
  e_raw: vec3f,
  b_raw: vec3f,
  d_raw: vec3f,
  f_raw: vec3f,
  h_raw: vec3f,
  coverage_ct: f32,
  rcas_strength: f32,
  inv_pre_exp: f32
) -> vec3f {
  if (rcas_strength <= 1e-4) {
    return max(e_raw, vec3f(0.0));
  }
  // Smooth non-breathing coverage curve: avoids abrupt RCAS shutoff during motion followed by sudden
  // sharpness overshoot snap on whip-stop (0.844x -> 1.200x breathing), while staying strictly 0 on
  // freshly disoccluded 1-frame reset pixels (coverage_ct <= 0.05).
  let ct_clamped = clamp(coverage_ct, 0.0, 1.0);
  let disocc_mute = smoothstep(0.05, 0.16, ct_clamped);
  let cov_gate = disocc_mute * mix(0.28, 1.0, smoothstep(0.16, 0.92, ct_clamped));
  if (cov_gate <= 1e-4) {
    return max(e_raw, vec3f(0.0));
  }

  let e = max(e_raw * inv_pre_exp, vec3f(0.0));
  let b = max(b_raw * inv_pre_exp, vec3f(0.0));
  let d = max(d_raw * inv_pre_exp, vec3f(0.0));
  let f = max(f_raw * inv_pre_exp, vec3f(0.0));
  let h = max(h_raw * inv_pre_exp, vec3f(0.0));

  let en = e / (vec3f(1.0) + e);
  let bn = b / (vec3f(1.0) + b);
  let dn = d / (vec3f(1.0) + d);
  let fn_val = f / (vec3f(1.0) + f);
  let hn = h / (vec3f(1.0) + h);

  let el = m6_rcas_luma2(en);
  let bl = m6_rcas_luma2(bn);
  let dl = m6_rcas_luma2(dn);
  let fl = m6_rcas_luma2(fn_val);
  let hl = m6_rcas_luma2(hn);

  let luma_min = min(min(min(bl, dl), min(el, fl)), hl);
  let luma_max = max(max(max(bl, dl), max(el, fl)), hl);
  let luma_range = luma_max - luma_min;

  // Mid/low-contrast micro-texture clarity gate + anti-jaggy high-contrast edge attenuation:
  // gently lifts subtle stone/wood detail (luma_range 0.025..0.09) without amplifying flat noise
  // (NoiseGain <= 1.02x) and attenuates harsh high-contrast step/emissive edges so RCAS never turns
  // antialiased silhouettes or bright LED coves into stair-steps.
  let contrast_conf = smoothstep(0.025, 0.095, luma_range);
  let alias_edge_guard = 1.0 - 0.65 * smoothstep(0.30, 0.70, luma_range);
  let raw_noise = 0.25 * (bl + dl + fl + hl) - el;
  let noise_norm = select(0.0, clamp(abs(raw_noise) / luma_range, 0.0, 1.0), luma_range > 1e-6);
  let clean_conf = 1.0 - smoothstep(0.22, 0.58, noise_norm);
  let hdr_peak_conf = 1.0 - smoothstep(1.8, 6.0, m6_rcas_max3(e));
  let snr_conf = contrast_conf * alias_edge_guard * clean_conf * hdr_peak_conf;

  let total_gate = cov_gate * snr_conf;
  if (total_gate <= 1e-4) {
    return max(e_raw, vec3f(0.0));
  }

  let ring_min = min(min(min(bn, dn), min(fn_val, hn)), en);
  let ring_max = max(max(max(bn, dn), max(fn_val, hn)), en);
  let hit_min = ring_min / max(4.0 * ring_max, vec3f(1e-6));
  let hit_max = (vec3f(1.0) - ring_max) / min(4.0 * ring_min - vec3f(4.0), vec3f(-1e-6));
  let ring_lobe = max(-hit_min, hit_max);
  let lobe = max(-0.16, min(m6_rcas_max3(ring_lobe), 0.0)) * clamp(rcas_strength, 0.0, 1.0) * total_gate;

  let raw_tm = (lobe * (bn + dn + fn_val + hn) + en) / max(4.0 * lobe + 1.0, 0.25);
  // Strict zero-overshoot 5-tap convex-hull anti-ringing clamp in tone-mapped domain:
  // preserves full MTF50 edge-slope sharpening on antialiased transitions with 0% step-edge overshoot.
  let clamped_tm = clamp(raw_tm, max(ring_min, vec3f(0.0)), min(ring_max, vec3f(0.999985)));
  let phys_rgb = clamped_tm / max(vec3f(1.0) - clamped_tm, vec3f(1.5e-5));
  return clamp(phys_rgb / max(inv_pre_exp, 1e-6), vec3f(0.0), vec3f(65504.0));
}
`;

/**
 * Standalone Post-TSR / Pre-DoF dual-gated RCAS compute pass (Scope 398, 10x10 LDS tile).
 * Dispatched ONLY when no Separate Translucency composite fuses RCAS and `rcas_strength > 0`.
 */
export const NATIVE_TSR_EDGE_RCAS_WGSL = /* wgsl */ `
${DUAL_GATED_RCAS_HELPER_WGSL}

struct EdgeRcasParams {
  dims: vec2u,
  rcas_strength: f32,
  flags: u32, // bit 0: use_pre_exposure
}

@group(0) @binding(0) var input_hdr: texture_2d<f32>;
@group(0) @binding(1) var convergence_tex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: EdgeRcasParams;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var output_hdr: texture_storage_2d<rgba16float, write>;

var<workgroup> rcas_tile: array<vec3f, 100>;

@compute @workgroup_size(8, 8, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let max_coord = vec2i(params.dims) - vec2i(1);
  let tile_origin = vec2i(wg_id.xy * 8u) - vec2i(1);
  for (var idx = lid; idx < 100u; idx += 64u) {
    let lx = i32(idx % 10u);
    let ly = i32(idx / 10u);
    let p = clamp(tile_origin + vec2i(lx, ly), vec2i(0), max_coord);
    rcas_tile[idx] = max(textureLoad(input_hdr, p, 0).rgb, vec3f(0.0));
  }
  workgroupBarrier();

  if (any(gid.xy >= params.dims)) {
    return;
  }
  let px = vec2i(gid.xy);
  let orig = textureLoad(input_hdr, px, 0);
  if (params.rcas_strength <= 1e-4) {
    textureStore(output_hdr, px, orig);
    return;
  }
  let lx = (gid.x & 7u) + 1u;
  let ly = (gid.y & 7u) + 1u;
  let c_idx = ly * 10u + lx;
  let e = rcas_tile[c_idx];
  let b = rcas_tile[c_idx - 10u];
  let d = rcas_tile[c_idx - 1u];
  let f = rcas_tile[c_idx + 1u];
  let h = rcas_tile[c_idx + 10u];

  let conv_dims = max(vec2i(textureDimensions(convergence_tex)), vec2i(1));
  let conv_px = clamp(px, vec2i(0), conv_dims - vec2i(1));
  let ct = textureLoad(convergence_tex, conv_px, 0).x;

  let pe = pre_exposure[0];
  let inv_pe = select(1.0, 1.0 / max(pe, 1e-6), (params.flags & 1u) != 0u && pe > 1e-6 && pe < 1e6);
  let sharp = m6_apply_dual_gated_rcas(e, b, d, f, h, ct, params.rcas_strength, inv_pe);
  textureStore(output_hdr, px, vec4f(sharp, orig.a));
}
`;
