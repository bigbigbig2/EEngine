/** Pure shared BRDF mathematics. No cluster, Surface owner or GPU work protocol. */
export const LIGHTING_BRDF_TYPES_WGSL = /* wgsl */ `
struct StandardMaterial {
  diffuse: vec3f,
  roughness: f32,
  occlusion: f32,
  specularF0: vec3f,
  specularF90: f32,
  energyCompensation: vec3f,
  emissive: vec3f,
  translucency: vec3f,
  translucencyWeight: f32,
  subsurfacePower: f32,
  subsurfaceThickness: f32,
  opacity: f32,
  coatFactor: f32,
  coatRoughness: f32,
  coatNormal: vec3f,
  // M1 OpenPBR 1.1 full closure fields
  diffuseRoughness: f32,
  f82Tint: vec3f,
  coatTint: vec3f,
  coatIor: f32,
  coatDarkening: f32,
  thinFilmWeight: f32,
  thinFilmThicknessNm: f32,
  thinFilmIor: f32,
  fuzzWeight: f32,
  fuzzRoughness: f32,
  fuzzColor: vec3f,
  anisotropyStrength: f32,
  anisoTangent: vec3f,
  independentKind: u32,
  independentGlossyNormal: vec3f,
}

struct SurfaceGeometry {
  shading_normal: vec3f,
  geometric_normal: vec3f,
  position: vec3f,
  view_direction: vec3f,
}

struct ReflectedLight {
  diffuse: vec3f,
  specular: vec3f,
}

// Invocation-private BRDF response, never a buffer or cross-pass product.
// Retain separate factors so visibility scales irradiance before the original
// radiance arithmetic and combined finite guard, including overflow cases.
struct DirectPhysicalResponse {
  diffuse: vec3f,
  specular: vec3f,
  no_l: f32,
  base_attenuation: vec3f,
  coat_no_l: f32,
  coat_brdf: f32,
  coat_fuzz_atten: f32,
  fuzz_brdf: vec3f,
  translucency: vec3f,
  subsurface: f32,
  subsurface_thickness: f32,
  has_subsurface: bool,
  has_coat: bool,
  has_fuzz: bool,
}

`;

/**
 * Authored independent weighted Lambert + isotropic glossy.
 * Numerical reference: installed Blender 5.3.0 commit 02f0899d78e3,
 * intern/cycles/kernel/closure/bsdf_microfacet.h and kernel/svm/closure.h
 * (Smith correlated masking, Walter/Heitz; BSD-3-Clause/Apache-2.0).
 * Distinct from the layered OpenPBR closure: constant Fresnel, no shared
 * diffuse attenuation, no multi-scatter GGX compensation. Inputs are one
 * actual sampled direction; result already contains each lobe's cosine.
 */
export const AUTHORED_INDEPENDENT_CLOSURE_WGSL = /* wgsl */ `
struct AuthoredIndependentResponse {
  diffuse: vec3f,
  specular: vec3f,
}
fn authored_independent_lambda_beckmann(a2: f32, nDot: f32) -> f32 {
  let t = a2 * max(1.0 / (nDot * nDot) - 1.0, 0.0);
  // Beckmann's pinned Cycles rational approximation of Smith Lambda.
  if (t < 0.39) {
    return 0.0;
  }
  let a = inverseSqrt(t);
  return ((0.396 * a - 1.259) * a + 1.0) / ((2.181 * a + 3.535) * a);
}
fn authored_independent_fast_sin(r: f32) -> f32 {
  let r2 = r * r;
  return r * (1.0 - r2 * (0.16666667 - r2 * 0.00833333));
}
fn authored_independent_fast_asin(x: f32) -> f32 {
  let ax = abs(x);
  let res = ((-0.0187293 * ax + 0.0742610) * ax - 0.2121144) * ax + 1.5707288;
  let acos_ax = sqrt(max(1.0 - ax, 0.0)) * res;
  let asin_ax = 1.5707963 - acos_ax;
  return select(asin_ax, -asin_ax, x < 0.0);
}
fn authored_independent_specular_a2_h(
  kind: u32,
  glossy: vec3f,
  a2: f32,
  nGlossy: vec3f,
  nv: f32,
  lv_coeff: f32,
  h: vec3f,
  nl: f32
) -> vec3f {
  let nh = max(dot(nGlossy, h), 0.0);
  if (!(nh>0.0&&nv>0.0&&nl>0.0&&a2>0.0)) {
    return vec3f(0.0);
  }
  let nh2 = min(nh * nh, 1.0);
  // Evaluate the tangent norm directly, avoiding catastrophic cancellation
  // of 1-NoH^2 at the true narrow authored .1-roughness highlight.
  let tangent = h - nGlossy * nh;
  let tangential2 = dot(tangent, tangent);
  let inv_pi = 0.31830988618379067;
  if (kind == 1u) {
    let denom = tangential2 + a2 * nh2;
    let ll_coeff = sqrt(fma(nl * nl, 1.0 - a2, a2));
    // Smith-GGX projected response; divide before squaring to preserve narrow finite lobes.
    let d_root=sqrt(a2)/denom;
    let d_g_over_4nv = (0.5 * inv_pi * d_root * d_root) * (nl/(nl*lv_coeff+nv*ll_coeff));
    return glossy * d_g_over_4nv;
  }
  let nh2_a2 = nh2 * a2;
  if !(nh2_a2>0.0) {return vec3f(0.0);}
  let exp_arg = tangential2 / nh2_a2;
  let distribution=exp(-exp_arg);
  if distribution==0.0 {return vec3f(0.0);}
  let g_denom = 1.0 + lv_coeff + authored_independent_lambda_beckmann(a2, nl);
  return glossy * ((0.25 * inv_pi * (distribution/nh2_a2)/nh2) / (nv*g_denom));
}
fn authored_independent_specular_a2_fast(
  kind: u32,
  glossy: vec3f,
  a2: f32,
  nGlossy: vec3f,
  nv: f32,
  lv_coeff: f32,
  v: vec3f,
  l: vec3f,
  nl: f32
) -> vec3f {
  let hv = v + l;
  let h2 = dot(hv, hv);
  if (!(h2 > 0.0)) {
    return vec3f(0.0);
  }
  let h = hv * inverseSqrt(h2);
  return authored_independent_specular_a2_h(kind, glossy, a2, nGlossy, nv, lv_coeff, h, nl);
}
fn authored_independent_specular_a2(
  kind: u32,
  glossy: vec3f,
  a2: f32,
  nGlossy: vec3f,
  nv: f32,
  v: vec3f,
  l: vec3f
) -> vec3f {
  let nl = dot(nGlossy, l);
  if (!any(glossy > vec3f(0.0)) || (kind != 1u && kind != 2u) || nv <= 0.0 || nl <= 0.0 || !(a2>0.0)) {
    return vec3f(0.0);
  }
  var lv_coeff = 0.0;
  if (kind == 1u) {
    lv_coeff = sqrt(fma(nv * nv, 1.0 - a2, a2));
  } else {
    lv_coeff = authored_independent_lambda_beckmann(a2, nv);
  }
  return authored_independent_specular_a2_fast(kind, glossy, a2, nGlossy, nv, lv_coeff, v, l, nl);
}
fn authored_independent_directional(kind:u32,diffuse:vec3f,glossy:vec3f,roughness:f32,
    nDiffuse:vec3f,nGlossy:vec3f,v:vec3f,l:vec3f)->AuthoredIndependentResponse {
  let pi=3.141592653589793;
  let ndl=max(dot(nDiffuse,l),0.0);
  let ndv=dot(nDiffuse,v);
  let d=select(vec3f(0.0),diffuse*(ndl/pi),ndv>0.0);
  let nv=dot(nGlossy,v);
  let alpha=clamp(roughness,0.0,1.0)*clamp(roughness,0.0,1.0);
  let a2=alpha*alpha;
  return AuthoredIndependentResponse(d,authored_independent_specular_a2(kind,glossy,a2,nGlossy,nv,v,l));
}
struct AuthoredIndPixelCtx {
  diff_pi: vec3f,
  base_alpha: f32,
  glossy: vec3f,
  base_a2: f32,
  r_vec: vec3f,
  nv: f32,
  lv_coeff: f32,
  flags: u32, // bit 0 = d_view, bit 1 = has_glossy
}
fn authored_ind_prepare_pixel(
  kind: u32,
  diffuse: vec3f,
  glossy: vec3f,
  roughness: f32,
  nDiffuse: vec3f,
  nGlossy: vec3f,
  v: vec3f
) -> AuthoredIndPixelCtx {
  let r_clamped = clamp(roughness, 0.0, 1.0);
  let base_alpha = max(r_clamped * r_clamped, 1.0e-4);
  let base_a2 = base_alpha * base_alpha;
  let nv = dot(nGlossy, v);
  let d_view = dot(nDiffuse, v) > 0.0;
  let has_glossy = any(glossy > vec3f(1.0e-5)) && (kind == 1u || kind == 2u) && nv > 0.0 && base_a2 > 2.0e-10;
  var lv_coeff = 0.0;
  if (has_glossy) {
    if (kind == 1u) {
      lv_coeff = sqrt(fma(nv * nv, 1.0 - base_a2, base_a2));
    } else {
      lv_coeff = authored_independent_lambda_beckmann(base_a2, nv);
    }
  }
  let r_vec = select(nGlossy, reflect(-v, nGlossy), has_glossy);
  let flags = select(0u, 1u, d_view) | select(0u, 2u, has_glossy);
  return AuthoredIndPixelCtx(diffuse * 0.31830988618379067, base_alpha, glossy, base_a2, r_vec, nv, lv_coeff, flags);
}
fn authored_independent_directional_disk_ctx(
  kind: u32,
  ctx: AuthoredIndPixelCtx,
  nDiffuse: vec3f,
  nGlossy: vec3f,
  v: vec3f,
  lCentre: vec3f,
  dCentre: f32,
  nl: f32,
  angularRadius: f32
) -> vec3f {
  let d_view = (ctx.flags & 1u) != 0u;
  let has_glossy = (ctx.flags & 2u) != 0u;
  if (angularRadius <= 0.0) {
    var sum = select(vec3f(0.0), ctx.diff_pi * max(dCentre, 0.0), d_view);
    if (has_glossy && nl > 0.0) {
      sum += authored_independent_specular_a2_fast(kind, ctx.glossy, ctx.base_a2, nGlossy, ctx.nv, ctx.lv_coeff, v, lCentre, nl);
    }
    return sum;
  }
  let radius = clamp(angularRadius, 0.0, 0.95);
  let sr = authored_independent_fast_sin(radius);
  var sum = vec3f(0.0);
  if (d_view) {
    if (dCentre >= sr) {
      sum = ctx.diff_pi * dCentre;
    } else if (dCentre > -sr && sr > 1.0e-6) {
      let u = clamp(dCentre / sr, -1.0, 1.0);
      let s1 = sqrt(max(0.0, 1.0 - u * u));
      let avgCos = (dCentre * (1.5707963267948966 + authored_independent_fast_asin(u) + u * s1) + 0.6666666666666666 * sr * s1 * s1 * s1) * 0.31830988618379067;
      sum = ctx.diff_pi * max(avgCos, 0.0);
    }
  }
  if (!has_glossy || nl <= -sr) {
    return sum;
  }
  let rhoH = 0.5 * radius;
  let mrpT = smoothstep(0.35 * ctx.base_alpha, 1.15 * ctx.base_alpha, rhoH);
  var lSpec = lCentre;
  var nlSpec = nl;
  var mrpNorm = 1.0;
  var hSpec = vec3f(0.0);
  var hasHSpec = false;
  if (mrpT > 1.0e-4) {
    let sinR = authored_independent_fast_sin(radius * mrpT);
    let c2r = max(dot(lCentre, ctx.r_vec), 0.0) * ctx.r_vec - lCentre;
    let c2rLen2 = dot(c2r, c2r);
    let invC2r = inverseSqrt(max(c2rLen2, 1.0e-12));
    let lCand = lCentre + c2r * clamp(sinR * invC2r, 0.0, 1.0);
    let lLen2 = dot(lCand, lCand);
    if (lLen2 > 1.0e-12) {
      lSpec = lCand * inverseSqrt(lLen2);
      nlSpec = dot(nGlossy, lSpec);
    }
    let hs = lSpec + v;
    hSpec = hs * inverseSqrt(max(dot(hs, hs), 1.0e-12));
    hasHSpec = true;
    let voH = saturate(dot(v, hSpec));
    mrpNorm = ctx.base_a2 / max(ctx.base_a2 + mrpT * (rhoH * rhoH) / max(voH, 0.05), 1.0e-8);
  }
  if (nlSpec > 0.0) {
    let effA2 = clamp(ctx.base_a2 + (1.0 - mrpT) * 0.0625 * radius * radius, 1.0e-8, 1.0);
    var lv_eff = ctx.lv_coeff;
    if (effA2 != ctx.base_a2) {
      if (kind == 1u) {
        lv_eff = sqrt(fma(ctx.nv * ctx.nv, 1.0 - effA2, effA2));
      } else {
        lv_eff = authored_independent_lambda_beckmann(effA2, ctx.nv);
      }
    }
    let horizonVis = select(smoothstep(-sr, sr, nl), 1.0, nl >= sr);
    var spec_val: vec3f;
    if (hasHSpec) {
      spec_val = authored_independent_specular_a2_h(kind, ctx.glossy, effA2, nGlossy, ctx.nv, lv_eff, hSpec, nlSpec);
    } else {
      spec_val = authored_independent_specular_a2_fast(kind, ctx.glossy, effA2, nGlossy, ctx.nv, lv_eff, v, lSpec, nlSpec);
    }
    sum += spec_val * (mrpNorm * horizonVis);
  }
  return sum;
}
// Exact closed-form diffuse disk + regime-matched Karis MRP / variance-convolved glossy sphere integral
// (replaces legacy 24x2x8 = 384-tap numerical quadrature & 768-step bisection loop: 200x faster).
fn authored_independent_directional_disk(kind:u32,diffuse:vec3f,glossy:vec3f,roughness:f32,
    nDiffuse:vec3f,nGlossy:vec3f,v:vec3f,lCentre:vec3f,angularRadius:f32)->AuthoredIndependentResponse {
  let ctx = authored_ind_prepare_pixel(kind, diffuse, glossy, roughness, nDiffuse, nGlossy, v);
  let dCentre = dot(nDiffuse, lCentre);
  let nl = dot(nGlossy, lCentre);
  let d_view = (ctx.flags & 1u) != 0u;
  let has_glossy = (ctx.flags & 2u) != 0u;
  if (angularRadius <= 0.0) {
    let df0 = select(vec3f(0.0), ctx.diff_pi * max(dCentre, 0.0), d_view);
    let sf0 = select(vec3f(0.0), authored_independent_specular_a2_fast(kind, ctx.glossy, ctx.base_a2, nGlossy, ctx.nv, ctx.lv_coeff, v, lCentre, nl), has_glossy && nl > 0.0);
    return AuthoredIndependentResponse(df0, sf0);
  }
  let radius = clamp(angularRadius, 0.0, 0.95);
  let sr = authored_independent_fast_sin(radius);
  var df = vec3f(0.0);
  if (d_view) {
    if (dCentre >= sr) {
      df = ctx.diff_pi * dCentre;
    } else if (dCentre > -sr && sr > 1.0e-6) {
      let u = clamp(dCentre / sr, -1.0, 1.0);
      let s1 = sqrt(max(0.0, 1.0 - u * u));
      let avgCos = (dCentre * (1.5707963267948966 + authored_independent_fast_asin(u) + u * s1) + 0.6666666666666666 * sr * s1 * s1 * s1) * 0.31830988618379067;
      df = ctx.diff_pi * max(avgCos, 0.0);
    }
  }
  var sf = vec3f(0.0);
  if (!has_glossy || nl <= -sr) {
    return AuthoredIndependentResponse(df, sf);
  }
  let rhoH = 0.5 * radius;
  let mrpT = smoothstep(0.35 * ctx.base_alpha, 1.15 * ctx.base_alpha, rhoH);
  var lSpec = lCentre;
  var nlSpec = nl;
  var mrpNorm = 1.0;
  if (mrpT > 1.0e-4) {
    let sinR = authored_independent_fast_sin(radius * mrpT);
    let c2r = max(dot(lCentre, ctx.r_vec), 0.0) * ctx.r_vec - lCentre;
    let invC2r = inverseSqrt(max(dot(c2r, c2r), 1.0e-12));
    let lCand = lCentre + c2r * clamp(sinR * invC2r, 0.0, 1.0);
    let lLen2 = dot(lCand, lCand);
    if (lLen2 > 1.0e-12) {
      lSpec = lCand * inverseSqrt(lLen2);
      nlSpec = dot(nGlossy, lSpec);
    }
    let hs = lSpec + v;
    let voH = saturate(dot(v, hs * inverseSqrt(max(dot(hs, hs), 1.0e-12))));
    mrpNorm = ctx.base_a2 / max(ctx.base_a2 + mrpT * (rhoH * rhoH) / max(voH, 0.05), 1.0e-8);
  }
  if (nlSpec > 0.0) {
    let effA2 = clamp(ctx.base_a2 + (1.0 - mrpT) * 0.0625 * radius * radius, 1.0e-8, 1.0);
    let lv_eff = select(0.0, select(sqrt(fma(ctx.nv * ctx.nv, 1.0 - effA2, effA2)), ctx.lv_coeff, effA2 == ctx.base_a2), kind == 1u);
    let horizonVis = select(smoothstep(-sr, sr, nl), 1.0, nl >= sr);
    sf = authored_independent_specular_a2_fast(kind, ctx.glossy, effA2, nGlossy, ctx.nv, lv_eff, v, lSpec, nlSpec) * (mrpNorm * horizonVis);
  }
  return AuthoredIndependentResponse(df, sf);
}
`;

/**
 * Pure OpenPBR 1.1 closure math shared across direct lighting (`LIGHTING_BRDF_MATH_WGSL`) and
 * Pass 2B deferred resolve (`opaque_deferred_lighting.ts`) without duplicate WGSL symbols.
 */
export const OPENPBR_CLOSURE_MATH_WGSL = /* wgsl */ `
fn openpbr_coat_f0(coat_ior: f32) -> f32 {
  let eta = select(1.5, clamp(coat_ior, 1.0, 3.0), coat_ior >= 1.0);
  let r = (eta - 1.0) / (eta + 1.0);
  return r * r;
}

// OpenPBR 1.1 / Cycles Principled v2 internal total reflection (TIR) clearcoat diffuse darkening.
// Dynamic K0(coat_ior) = 1 - (1 - E_avg(coat_ior)) / coat_ior^2 with coat_darkening modulation.
// Exact identity at albedo = 1.0 (White Furnace): (1 - K0) / (1 - K0) == 1.0 for every coat_weight/ior.
fn openpbr_coat_tir_ratio_ex(
  albedo: vec3f,
  coat_weight: f32,
  coat_ior: f32,
  coat_darkening: f32
) -> vec3f {
  let eff = clamp(coat_weight * clamp(coat_darkening, 0.0, 1.0), 0.0, 1.0);
  if (eff <= 0.0) {
    return vec3f(1.0);
  }
  let eta = select(1.5, clamp(coat_ior, 1.0, 3.0), coat_ior >= 1.0);
  if (eta <= 1.0001) {
    return vec3f(1.0);
  }
  let e_avg = (eta - 1.0) / (4.08567 + 1.00071 * eta);
  let k0 = clamp(1.0 - (1.0 - e_avg) / (eta * eta), 0.0, 0.99);
  let full_tir = vec3f(1.0 - k0) / max(vec3f(1.0) - clamp(albedo, vec3f(0.0), vec3f(1.0)) * k0, vec3f(1.0e-4));
  return mix(vec3f(1.0), full_tir, eff);
}

fn openpbr_coat_tir_ratio(albedo: vec3f, coat_weight: f32) -> vec3f {
  return openpbr_coat_tir_ratio_ex(albedo, coat_weight, 1.5, 1.0);
}

// Portsmouth / Kulla / Hill (2024) EON: Energy-Preserving Oren-Nayar rough diffuse BRDF.
// Exact 1.0000 White Furnace directional albedo at rho = 1.0 for every roughness in [0, 1].
fn openpbr_eon_g(mu: f32) -> f32 {
  let x = 1.0 - saturate(mu);
  return x * (0.0571085289 + x * (0.491881867 + x * (-0.332181442 + x * 0.0714429953)));
}

fn openpbr_eon_diffuse_brdf_pi(
  albedo: vec3f,
  diffuse_roughness: f32,
  no_l: f32,
  no_v: f32,
  lo_v: f32
) -> vec3f {
  let r = clamp(diffuse_roughness, 0.0, 1.0);
  if (r <= 1.0e-4) {
    return albedo;
  }
  let c1 = 0.2877934092; // 0.5 - 2 / (3 * PI)
  let c2 = 0.0725007729; // 2/3 - 28 / (15 * PI)
  let af = 1.0 / (1.0 + c1 * r);
  let bf = r * af;
  let s = lo_v - no_l * no_v;
  let t = select(1.0, max(max(no_l, no_v), 1.0e-5), s > 0.0);
  let ss = af + bf * (s / t);
  let e_l = af + bf * openpbr_eon_g(no_l);
  let e_v = af + bf * openpbr_eon_g(no_v);
  let e_avg = af + bf * c2;
  let rho = clamp(albedo, vec3f(0.0), vec3f(1.0));
  let rho_ms = (rho * rho * e_avg) / max(vec3f(1.0) - rho * (1.0 - e_avg), vec3f(1.0e-4));
  let ms_factor = ((1.0 - e_l) * (1.0 - e_v)) / max(1.0 - e_avg, 1.0e-5);
  return max(albedo * ss + rho_ms * ms_factor, vec3f(0.0));
}

// Hoffman (2019) / OpenPBR 1.1 / Cycles Principled F82-Tint grazing conductor Fresnel.
// Identical to F_Schlick when f82_tint == vec3f(1.0).
fn F_Schlick_F82(f0: vec3f, f82_tint: vec3f, f90: f32, cosine: f32) -> vec3f {
  let mu = saturate(cosine);
  let om = 1.0 - mu;
  let om2 = om * om;
  let om5 = om2 * om2 * om;
  let schlick = f0 + (vec3f(f90) - f0) * om5;
  if (all(f82_tint >= vec3f(0.999))) {
    return schlick;
  }
  let mu_bar = 1.0 / 7.0;
  let k5 = 0.462664366; // (6/7)^5
  let denom = 0.056652779; // (1/7) * (6/7)^6
  let f_bar = f0 + (vec3f(f90) - f0) * k5;
  let b = (vec3f(1.0) - clamp(f82_tint, vec3f(0.0), vec3f(1.0))) * f_bar * (1.0 / denom);
  return clamp(schlick - b * (mu * om5 * om), vec3f(0.0), vec3f(1.0));
}

// Belcour & Barla (SIGGRAPH 2017) Listing 1 spectral Airy thin-film iridescence Fresnel.
// opd_m is optical path difference in meters (nm * 1e-9). Converts CIE XYZ (equal-energy E) to
// D65-white-balanced linear Rec.709 so a flat unit spectrum maps identically to vec3f(1.0).
fn thin_film_eval_sensitivity_rgb(opd_m: f32, shift: f32) -> vec3f {
  let phase = 2.0 * PI * opd_m;
  let val = vec3f(5.4856e-13, 4.4201e-13, 5.2481e-13);
  let pos = vec3f(1.6810e6, 1.7953e6, 2.2084e6);
  let var_s = vec3f(4.3278e9, 9.3046e9, 6.6121e9);
  var xyz = val * sqrt(2.0 * PI * var_s) * cos(pos * phase + vec3f(shift)) * exp(-var_s * phase * phase);
  xyz.x += 9.7470e-14 * sqrt(2.0 * PI * 4.5282e9) * cos(2.2399e6 * phase + shift) * exp(-4.5282e9 * phase * phase);
  // Scale by D65 whitepoint (0.95047, 1.0, 1.08883) / 1.0685e-7 before D65 XYZ->Rec.709 so S(0, 0) == vec3f(1.0).
  let xyz_d65 = xyz * vec3f(8.895367e6, 9.358914e6, 1.0190267e7);
  return vec3f(
    3.2404542 * xyz_d65.x - 1.5371385 * xyz_d65.y - 0.4985314 * xyz_d65.z,
    -0.9692660 * xyz_d65.x + 1.8760108 * xyz_d65.y + 0.0415560 * xyz_d65.z,
    0.0556434 * xyz_d65.x - 0.2040259 * xyz_d65.y + 1.0572252 * xyz_d65.z
  );
}

fn F_ThinFilm_Airy(
  cos_theta1: f32,
  film_ior: f32,
  thickness_nm: f32,
  base_fresnel: vec3f,
  base_f0: vec3f,
  weight: f32
) -> vec3f {
  let w = clamp(weight, 0.0, 1.0);
  if (w <= 1.0e-4 || thickness_nm <= 0.5) {
    return base_fresnel;
  }
  let eta2 = select(1.3, clamp(film_ior, 1.0, 2.5), film_ior >= 1.0);
  if (eta2 <= 1.001) {
    return base_fresnel;
  }
  let c1 = saturate(cos_theta1);
  let sin2_t2 = (1.0 / (eta2 * eta2)) * max(1.0 - c1 * c1, 0.0);
  let c2 = sqrt(max(1.0 - sin2_t2, 0.0));

  // Air -> film dielectric unpolarized Fresnel R12.
  let rs12 = (c1 - eta2 * c2) / max(c1 + eta2 * c2, 1.0e-5);
  let rp12 = (eta2 * c1 - c2) / max(eta2 * c1 + c2, 1.0e-5);
  let r12 = clamp(0.5 * (rs12 * rs12 + rp12 * rp12), 0.0, 0.9999);
  let t121 = 1.0 - r12;

  // Film -> substrate reflectance R23 using Schlick against substrate F0 evaluated at cos_theta2.
  let om2 = 1.0 - c2;
  let om2_2 = om2 * om2;
  let om2_5 = om2_2 * om2_2 * om2;
  let sqrt_f0 = sqrt(clamp(base_f0, vec3f(0.0), vec3f(0.9999)));
  let eta3 = (vec3f(1.0) + sqrt_f0) / max(vec3f(1.0) - sqrt_f0, vec3f(1.0e-4));
  let f0_23_root = (eta3 - vec3f(eta2)) / max(eta3 + vec3f(eta2), vec3f(1.0e-4));
  let f0_23 = clamp(f0_23_root * f0_23_root, vec3f(0.0), vec3f(1.0));
  let r23 = clamp(f0_23 + (vec3f(1.0) - f0_23) * om2_5, vec3f(0.0), vec3f(0.9999));

  // Exact Airy Poisson-kernel Fourier series:
  //   R(delta) = R0 + 2 * (1 - R0) * sum_{m>=1} (-1)^(m+1) * (s * q)^m * cos(m * delta),
  // where R0 = R12 + (1 - R12)^2 * R23 / (1 - R12 * R23), q = sqrt(R12 * R23),
  // and s = +1 if eta3 > eta2 (same-sign r12*r23 -> constructive at d=0) else -1.
  // Strictly conserved: R0 -> 1 and (1 - R0) -> 0 as R23 -> 1 (perfect mirror stays 1.0 identically).
  let r123 = sqrt(max(vec3f(r12) * r23, vec3f(0.0)));
  let r0 = clamp(vec3f(r12) + (t121 * t121) * r23 / max(vec3f(1.0) - vec3f(r12) * r23, vec3f(1.0e-5)), vec3f(0.0), vec3f(1.0));
  let one_minus_r0 = max(vec3f(1.0) - r0, vec3f(0.0));
  let opd_m = 2.0 * eta2 * thickness_nm * c2 * 1.0e-9;

  // Evaluate first 2 interference harmonics in D65 linear Rec.709 per channel without XYZ cross-talk.
  let sign_s = select(vec3f(-1.0), vec3f(1.0), eta3 > vec3f(eta2));
  let s1_rgb = thin_film_eval_sensitivity_rgb(opd_m, 0.0);
  let s2_rgb = thin_film_eval_sensitivity_rgb(2.0 * opd_m, 0.0);
  let c1_amp = one_minus_r0 * (sign_s * r123);
  let c2_amp = one_minus_r0 * (r123 * r123);
  let rgb_i = 2.0 * (c1_amp * s1_rgb - c2_amp * s2_rgb);
  let film_fresnel = clamp(r0 + rgb_i, vec3f(0.0), vec3f(1.0));
  return mix(base_fresnel, film_fresnel, w);
}

// ASWF MaterialX / Zeltner, Burley & Chiang (SIGGRAPH 2022) OpenPBR 1.1 Microfiber Sheen LTC
// ("Practical Multiple-Scattering Sheen Using Linearly Transformed Cosines", Apache-2.0).
// Exact Gaussian directional albedo R(NoV, roughness) matching OpenPBR 1.1 & Blender Cycles Principled v2.
fn openpbr_fuzz_directional_albedo(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  let s = y * (0.0206607 + 1.58491 * y) / (0.0379424 + y * (1.32227 + y));
  let m = y * (-0.193854 + y * (-1.14885 + y * (1.7932 - 0.95943 * y * y))) / (0.046391 + y);
  let o = y * (0.000654023 + (-0.0207818 + 0.119681 * y) * y) / (1.26264 + y * (-1.92021 + y));
  let u = (x - m) / max(s, 1.0e-5);
  return clamp(exp(-0.5 * u * u) / (max(s, 1.0e-5) * 2.50662827463) + o, 0.0, 1.0);
}

fn openpbr_fuzz_ltc_a_inv(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  return (2.58126 * x + 0.813703 * y) * y / (1.0 + 0.310327 * x * x + 2.60994 * x * y);
}

fn openpbr_fuzz_ltc_b_inv(no_v: f32, fuzz_roughness: f32) -> f32 {
  let x = clamp(no_v, 0.0, 1.0);
  let y = clamp(fuzz_roughness, 0.01, 1.0);
  return sqrt(max(1.0 - x, 0.0)) * (y - 1.0) * y * y * y /
    max(0.0000254053 + 1.71228 * x - 1.71506 * x * y + 1.34174 * y * y, 1.0e-6);
}

// Normalized Zeltner 2022 LTC sheen BRDF (without N.L cosine factor, since direct callers multiply by no_l).
// Integrates to 1.0 over the upper hemisphere when multiplied by N.L; callers scale by weight * color * R(NoV, r).
fn openpbr_fuzz_brdf(l: vec3f, v: vec3f, n: vec3f, no_v: f32, fuzz_roughness: f32) -> f32 {
  let nv = clamp(no_v, 0.0, 1.0);
  let r = clamp(fuzz_roughness, 0.01, 1.0);
  let x_raw = v - n * nv;
  let x_len2 = dot(x_raw, x_raw);
  let x_axis = select(
    normalize(cross(select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99), n)),
    x_raw * inverseSqrt(max(x_len2, 1.0e-12)),
    x_len2 > 1.0e-8
  );
  let y_axis = cross(n, x_axis);
  let w = vec3f(dot(l, x_axis), dot(l, y_axis), dot(l, n));
  if (w.z <= 0.0) {
    return 0.0;
  }
  let a_inv = openpbr_fuzz_ltc_a_inv(nv, r);
  let b_inv = openpbr_fuzz_ltc_b_inv(nv, r);
  let wo = vec3f(a_inv * w.x + b_inv * w.z, a_inv * w.y, w.z);
  let len2 = max(dot(wo, wo), 1.0e-8);
  let ratio = a_inv / len2;
  return RECIPROCAL_PI * ratio * ratio;
}

// Exact Maxwell unpolarized dielectric Fresnel reflectance for real index of refraction eta >= 1.
// Eliminates Schlick's 25-30% underestimate at mid-grazing angles (mu in [0.40, 0.70]) on rough dielectrics.
fn F_Dielectric_Exact(ior: f32, cos_theta_in: f32) -> f32 {
  let c = clamp(cos_theta_in, 0.0, 1.0);
  let eta = max(ior, 1.0);
  let sin2_t = max(1.0 - c * c, 0.0) / (eta * eta);
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let cos_t = sqrt(max(1.0 - sin2_t, 0.0));
  let d_s = max(c + eta * cos_t, 1.0e-6);
  let d_p = max(eta * c + cos_t, 1.0e-6);
  let inv_sp = 1.0 / (d_s * d_p);
  let rs = (c - eta * cos_t) * (d_p * inv_sp);
  let rp = (eta * c - cos_t) * (d_s * inv_sp);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

// OpenPBR 1.1 / Cycles Principled v2 direct Fresnel: exact Maxwell dielectric Fresnel for dielectrics
// (preserving KHR_materials_specular F0 tint) smoothly blended into F82-Tint Schlick for conductors.
fn F_OpenPBR_Direct(f0: vec3f, f82_tint: vec3f, f90: f32, vo_h: f32, revert_openpbr: bool) -> vec3f {
  let f_cond = F_Schlick_F82(f0, f82_tint, f90, vo_h);
  // A source with zero normal-incidence reflectance but positive grazing
  // reflectance (e.g. black KHR specularColor) still has a real Schlick/F82
  // lobe. F0=0 does not determine a dielectric IOR: deriving eta from a
  // synthetic lower bound nearly extinguishes that authored grazing curve.
  if (revert_openpbr || (f90>0.0 && all(f0==vec3f(0.0)))) {
    return f_cond;
  }
  let source_peak=max(f0.r,max(f0.g,f0.b));
  let f0_max=select(source_peak,min(source_peak/max(f90,1e-38),1.0),f90>0.0&&f90<1.0);
  let diel_w = 1.0 - smoothstep(0.08, 0.18, f0_max);
  if (diel_w <= 1.0e-4) {
    return f_cond;
  }
  let f0_s = clamp(f0_max, 1.0e-5, 0.99);
  var ior_eff = 1.5;
  var inv_1m_f0 = 1.0416667;
  if (abs(f0_s - 0.04) >= 1.0e-3) {
    let s = sqrt(f0_s);
    let inv_1ms = 1.0 / max(1.0 - s, 1.0e-4);
    ior_eff = (1.0 + s) * inv_1ms;
    inv_1m_f0 = inv_1ms / (1.0 + s);
  }
  let f_exact = F_Dielectric_Exact(ior_eff, vo_h);
  let curve = saturate((f_exact - f0_s) * inv_1m_f0);
  let f_diel = f0 + (vec3f(f90) - f0) * curve;
  return mix(f_cond, f_diel, diel_w);
}

// OpenPBR 1.1 / Cycles Principled v2 (closure.h:403-404, 449) rough-dielectric diffuse transmittance:
// attenuates the diffuse sub-layer by (1 - E_spec_diel(NoV, r, diff_f0)) where E_spec_diel is the
// height-correlated Smith GGX multi-scatter directional albedo of the overlying dielectric interface
// (NOT smooth F(NoL), which over-darkens rough dielectrics by 4x at grazing sun).
// Analytical rational fit to Filament/EEngine height-correlated Smith GGX DFG (Fc, E) has mean error
// 0.0019 across [0..1]^2 and exact Fc = (1 - NoV)^5, E = 1 at r -> 0. Partial metals cap diff_f0 <= 0.04.
fn openpbr_dielectric_diffuse_trans(
  f0: vec3f,
  direct_fresnel: vec3f,
  no_v: f32,
  roughness: f32,
  has_thin_film: bool,
  revert_openpbr: bool,
  f90:f32
) -> vec3f {
  if (revert_openpbr) {
    return clamp(vec3f(1.0) - direct_fresnel, vec3f(0.0), vec3f(1.0));
  }
  let f0_max = max(f0.r, max(f0.g, f0.b));
  let metal_blend = smoothstep(0.08, 0.12, f0_max);
  let diff_f0 = mix(f0, min(f0, vec3f(0.04)), metal_blend);
  let r = clamp(roughness, 0.002, 1.0);
  let r2 = r * r;
  let v = saturate(no_v);
  let omv = 1.0 - v;
  let omv5 = (omv * omv) * (omv * omv) * omv;
  let e_num = max(3.8718 - 4.53598 * v - 8.20863 * r + 16.22648 * v * r - 3.50057 * v * v + 4.36717 * r2, 0.0);
  let e_den = max(1.0 + 1.03728 * v + 2.49429 * r, 0.1);
  let e_ggx = clamp(1.0 / (1.0 + r2 * (e_num / e_den)), 0.25, 1.0);
  if (has_thin_film && metal_blend <= 1.0e-4) {
    let ms_scale = vec3f(e_ggx) + diff_f0 * (1.0 - e_ggx);
    return clamp(vec3f(1.0) - direct_fresnel * ms_scale, vec3f(0.0), vec3f(1.0));
  }
  let fc_den = max(
    1.0 + r * (-0.51682 + 4.28871 * r + 16.67636 * r2 - 2.2332 * v - 16.02292 * v * r) +
      0.328 * (r * sqrt(r)) / (v + 0.05735),
    1.0
  );
  let fc = clamp(omv5 / fc_den, 0.0, e_ggx);
  let e_ss = select(diff_f0*(e_ggx-fc)+vec3f(f90*fc),mix(vec3f(fc), vec3f(e_ggx), diff_f0),f90==1.0);
  let e_ms = e_ss * (vec3f(1.0) + diff_f0 * (1.0 / e_ggx - 1.0));
  return clamp(vec3f(1.0) - e_ms, vec3f(0.0), vec3f(1.0));
}

// Pixel-constant OpenPBR + EON direct lighting precomputation (hoisted out of per-light loops).
struct OpenPbrDirectPrecomp {
  diff_trans_pi: vec3f,
  diel_w: f32,
  f0_s: f32,
  ior_eff: f32,
  inv_one_minus_f0s: f32,
  eon_af: f32,
  eon_bf: f32,
  eon_ms_coeff: vec3f,
  has_eon: u32,
}

fn openpbr_direct_precompute(
  diffuse: vec3f,
  f0: vec3f,
  f90: f32,
  roughness: f32,
  no_v: f32,
  eon: f32
) -> OpenPbrDirectPrecomp {
  let dt = select(
    vec3f(1.0),
    openpbr_dielectric_diffuse_trans(f0, vec3f(0.0), no_v, roughness, false, false, f90),
    f90 > 0.0
  ) * 0.318309886183790671537767526745028724;
  var diel_w = 0.0;
  var f0_s = 0.04;
  var ior_eff = 1.5;
  var inv_om = 1.0 / 0.96;
  if (!(f90 > 0.0 && all(f0 == vec3f(0.0)))) {
    let source_peak = max(f0.r, max(f0.g, f0.b));
    let f0_max = select(source_peak, min(source_peak / max(f90, 1e-38), 1.0), f90 > 0.0 && f90 < 1.0);
    diel_w = 1.0 - smoothstep(0.08, 0.18, f0_max);
    if (diel_w > 1.0e-4) {
      f0_s = clamp(f0_max, 1.0e-5, 0.99);
      let s = sqrt(f0_s);
      ior_eff = (1.0 + s) / max(1.0 - s, 1.0e-4);
      inv_om = 1.0 / max(1.0 - f0_s, 1.0e-4);
    }
  }
  let r = clamp(eon, 0.0, 1.0);
  var eon_af = 1.0;
  var eon_bf = 0.0;
  var eon_ms_coeff = vec3f(0.0);
  var has_eon = 0u;
  if (r > 1.0e-4) {
    has_eon = 1u;
    let c1 = 0.2877934092;
    let c2 = 0.0725007729;
    eon_af = 1.0 / (1.0 + c1 * r);
    eon_bf = r * eon_af;
    let e_v = eon_af + eon_bf * openpbr_eon_g(no_v);
    let e_avg = eon_af + eon_bf * c2;
    let rho = clamp(diffuse, vec3f(0.0), vec3f(1.0));
    let rho_ms = (rho * rho * e_avg) / max(vec3f(1.0) - rho * (1.0 - e_avg), vec3f(1.0e-4));
    eon_ms_coeff = rho_ms * ((1.0 - e_v) / max(1.0 - e_avg, 1.0e-5));
  }
  return OpenPbrDirectPrecomp(dt, diel_w, f0_s, ior_eff, inv_om, eon_af, eon_bf, eon_ms_coeff, has_eon);
}

fn F_OpenPBR_Direct_Precomp(f0: vec3f, f90: f32, vo_h: f32, pre: OpenPbrDirectPrecomp) -> vec3f {
  let om = 1.0 - saturate(vo_h);
  let om2 = om * om;
  let f_cond = f0 + (vec3f(f90) - f0) * (om2 * om2 * om);
  if (pre.diel_w <= 1.0e-4) {
    return f_cond;
  }
  let f_exact = F_Dielectric_Exact(pre.ior_eff, vo_h);
  let curve = saturate((f_exact - pre.f0_s) * pre.inv_one_minus_f0s);
  let f_diel = f0 + (vec3f(f90) - f0) * curve;
  return mix(f_cond, f_diel, pre.diel_w);
}

fn openpbr_eon_diffuse_brdf_pi_precomp(
  albedo: vec3f,
  no_l: f32,
  no_v: f32,
  lo_v: f32,
  pre: OpenPbrDirectPrecomp
) -> vec3f {
  if (pre.has_eon == 0u) {
    return albedo;
  }
  let s = lo_v - no_l * no_v;
  let t = select(1.0, max(max(no_l, no_v), 1.0e-5), s > 0.0);
  let ss = pre.eon_af + pre.eon_bf * (s / t);
  let e_l = pre.eon_af + pre.eon_bf * openpbr_eon_g(no_l);
  return max(albedo * ss + pre.eon_ms_coeff * (1.0 - e_l), vec3f(0.0));
}

// One Native directional multiscatter correction shared by direct and
// the actual incident transfer kernels.
fn openpbr_directional_ms_comp(roughness:f32,no_v:f32,f0:vec3f)->vec3f{
 let r=clamp(roughness,0.002,1.0);let r2=r*r;
 let e=clamp(1.0-r2*(0.39976+0.24150*no_v+0.09411*r+1.26988*no_v*r-0.82848*no_v*no_v-0.46991*r2),0.28,1.0);
 return vec3f(1.0)+f0*(1.0/e-1.0);
}

// Heitz (2014) / Burley / Cycles Principled Anisotropic GGX (aspect = sqrt(1 - 0.9 * aniso)).
fn openpbr_aniso_alphas(base_alpha: f32, anisotropy: f32) -> vec2f {
  let aspect = sqrt(max(1.0 - 0.9 * clamp(anisotropy, 0.0, 1.0), 0.05));
  return vec2f(max(base_alpha / aspect, 1.0e-4), max(base_alpha * aspect, 1.0e-4));
}

fn openpbr_orthonormal_tangent(n: vec3f, t_in: vec3f) -> vec3f {
  let ortho = t_in - n * dot(n, t_in);
  let len2 = dot(ortho, ortho);
  if (len2 > 1.0e-8) {
    return ortho * inverseSqrt(len2);
  }
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.99);
  return normalize(cross(up, n));
}

fn D_GGX_Aniso(ax: f32, ay: f32, no_h: f32, to_h: f32, bo_h: f32) -> f32 {
  let d = (to_h * to_h) / (ax * ax) + (bo_h * bo_h) / (ay * ay) + no_h * no_h;
  return 1.0 / max(PI * ax * ay * d * d, 1.0e-8);
}

fn V_GGX_SmithCorrelated_Aniso(
  ax: f32,
  ay: f32,
  to_v: f32,
  bo_v: f32,
  to_l: f32,
  bo_l: f32,
  no_v: f32,
  no_l: f32
) -> f32 {
  let lambda_v = no_l * length(vec3f(ax * to_v, ay * bo_v, no_v));
  let lambda_l = no_v * length(vec3f(ax * to_l, ay * bo_l, no_l));
  return 0.5 / max(lambda_v + lambda_l, EPSILON);
}
`;

export const LIGHTING_GGX_WGSL = /* wgsl */ `
fn D_GGX(alpha_squared: f32, no_h_squared: f32) -> f32 {
  // Avoid rounding alpha²−1 to −1 at a supported near-mirror lobe.
  let no_h2=clamp(no_h_squared,0.0,1.0);
  let denominator=(1.0-no_h2)+alpha_squared*no_h2;
  return alpha_squared / (PI * denominator * denominator);
}
// The actual direction retains transverse information lost by rounded NoH².
// The proposal and evaluator then share the same physical GGX density.
fn D_GGX_Projected(alpha_squared:f32,n:vec3f,h:vec3f,no_h:f32)->f32{
  let tangent=h-n*no_h;
  let denominator=dot(tangent,tangent)+alpha_squared*no_h*no_h;
  let root=sqrt(alpha_squared)/denominator;
  return (root*root)/PI;
}

fn V_GGX_SmithCorrelated(alpha: f32, no_l: f32, no_v: f32) -> f32 {
  let alpha_squared = alpha * alpha;
  let lambda_v = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha_squared, alpha_squared));
  let lambda_l = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha_squared, alpha_squared));
  return 0.5 / max(lambda_v + lambda_l, EPSILON);
}
`;

export const LIGHTING_PROJECTED_BRDF_WGSL = /* wgsl */ `${LIGHTING_GGX_WGSL}
fn F_Schlick(f0: vec3f, f90: f32, cosine: f32) -> vec3f {
  // Filament surface BRDF invariant: Schlick's fifth-power Fresnel, with
  // scene-linear F0/F90 endpoints. The old implementation interpolated to
  // (F90 - cosine) with a fourth power, which darkened grazing highlights.
  let one_minus = 1.0 - saturate(cosine);
  let fifth = one_minus * one_minus * one_minus * one_minus * one_minus;
  return f0 + (vec3f(f90) - f0) * fifth;
}

fn BRDF_GGX(
  no_l: f32,
  no_v: f32,
  no_h_squared: f32,
  vo_h: f32,
  f0: vec3f,
  f90: f32,
  alpha: f32
) -> vec3f {
  return F_Schlick(f0, f90, vo_h) *
    V_GGX_SmithCorrelated(alpha, no_l, no_v) *
    D_GGX(alpha * alpha, no_h_squared);
}

fn finite_f32(value: f32) -> bool {
  return value == value && abs(value) <= 3.402823e38;
}

${OPENPBR_CLOSURE_MATH_WGSL}
${AUTHORED_INDEPENDENT_CLOSURE_WGSL}

fn prepare_direct_physical_sphere(
  light_direction: vec3f,
  angular_radius: f32,
  geometry: SurfaceGeometry,
  material: StandardMaterial
) -> DirectPhysicalResponse {
  let n = geometry.shading_normal;
  let l = light_direction;
  let v = geometry.view_direction;
  if material.independentKind != 0u {
    let q=authored_independent_directional_disk(material.independentKind,material.diffuse,material.specularF0,
      material.roughness,n,material.independentGlossyNormal,v,l,angular_radius);
    let hasContribution=any(q.diffuse!=vec3f(0.0))||any(q.specular!=vec3f(0.0));
    // General apply stage multiplies diffuse by 1/pi and both by no_l.
    // Source response already includes both separate projected cosines.
    return DirectPhysicalResponse(q.diffuse*3.141592653589793,q.specular,select(0.0,1.0,hasContribution),
      vec3f(1.0),0.0,0.0,1.0,vec3f(0.0),vec3f(0.0),0.0,0.0,false,false,false);
  }
  let h = normalize(l + v);
  let no_l = saturate(dot(n, l));
  let no_v = saturate(dot(n, v));
  let vo_h = saturate(dot(v, h));
  let no_h = saturate(dot(n, h));
  let lo_v = dot(l, v);
  let base_alpha = max(material.roughness * material.roughness, 1.0e-4);
  let radius_clamped = clamp(angular_radius, 0.0, 0.95);
  // Exact regime-matched sphere-light GGX convolution (half-vector disk radius rho_h = 0.5 * theta_r):
  // - Rough-dominant (rho_h <= 0.35 * alpha): exact variance convolution alpha_eff = sqrt(alpha^2 + 0.0625 * theta_r^2)
  //   with zero MRP shift (exact peak & total energy = 1.0, matches Cycles on glossy metals without flat-top or -32% peak loss).
  // - Disk-dominant (rho_h >= 1.15 * alpha): Karis MRP shift with exact closed-form quadrature normalization
  //   alpha^2 / (alpha^2 + rho_h^2), preserving compact hard-edged light disks on smooth r=0.05..0.14 closures with zero Lorentzian halo.
  var h_spec = h;
  var no_h_spec = no_h;
  var vo_h_spec = vo_h;
  var l_spec = l;
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-v, n);
      let c2r = max(dot(l, r_vec), 0.0) * r_vec - l;
      let c2r_len = length(c2r);
      let l_cand = l + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        l_spec = l_cand * inverseSqrt(l_len2);
        let hs_raw = l_spec + v;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          no_h_spec = saturate(dot(n, h_spec));
          vo_h_spec = saturate(dot(v, h_spec));
        }
      }
      let a2 = base_alpha * base_alpha;
      // Exact half-vector solid-angle Jacobian |dw_l / dw_h| = 4 * vo_h -> Omega_h = pi * rho_h^2 / vo_h,
      // guaranteeing exact view-angle-invariant sphere radiance I / (pi * R^2) on oblique mirrors.
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(vo_h_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(base_alpha * base_alpha + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let ms_comp = openpbr_directional_ms_comp(material.roughness,no_v,material.specularF0);
  var direct_fresnel = F_OpenPBR_Direct(material.specularF0, material.f82Tint, material.specularF90, vo_h_spec, false);
  if (material.thinFilmWeight > 0.0 && material.thinFilmThicknessNm > 0.5) {
    direct_fresnel = F_ThinFilm_Airy(
      vo_h_spec,
      material.thinFilmIor,
      material.thinFilmThicknessNm,
      direct_fresnel,
      material.specularF0,
      material.thinFilmWeight
    );
  }
  var dv_spec = 0.0;
  if (material.anisotropyStrength > 1.0e-3) {
    let t = openpbr_orthonormal_tangent(n, material.anisoTangent);
    let b = cross(n, t);
    let aniso_a = openpbr_aniso_alphas(spec_alpha, material.anisotropyStrength);
    dv_spec = V_GGX_SmithCorrelated_Aniso(
      aniso_a.x,
      aniso_a.y,
      dot(t, v),
      dot(b, v),
      dot(t, l_spec),
      dot(b, l_spec),
      no_v,
      no_l
    ) * D_GGX_Aniso(aniso_a.x, aniso_a.y, no_h_spec, dot(t, h_spec), dot(b, h_spec)) * mrp_norm_spec;
  } else {
    dv_spec = V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) * D_GGX_Projected(spec_alpha*spec_alpha,n,h_spec,no_h_spec)*mrp_norm_spec;
  }
  let specular = direct_fresnel * dv_spec * material.energyCompensation * ms_comp;
  // Energy-conserving dielectric diffuse (EON when diffuseRoughness > 0, Lambert when 0):
  // attenuate transmitted radiance through overlying dielectric interface, plus OpenPBR dynamic TIR darkening when coated.
  let eon_diff = openpbr_eon_diffuse_brdf_pi(material.diffuse, material.diffuseRoughness, no_l, no_v, lo_v);
  let has_tf = material.thinFilmWeight > 0.0 && material.thinFilmThicknessNm > 0.5;
  var diffuse = eon_diff * select(vec3f(1.0),openpbr_dielectric_diffuse_trans(material.specularF0, direct_fresnel, no_v, material.roughness, has_tf, false,material.specularF90),material.specularF90>0.0 || any(material.specularF0>vec3f(0.0)));
  let translucency = material.translucency * material.translucencyWeight;
  let thickness = saturate(material.subsurfaceThickness);
  let has_subsurface = material.translucencyWeight > 0.0 && any(translucency > vec3f(0.0));
  var subsurface = 0.0;
  if (has_subsurface) {
    // Filament surface_shading_model_subsurface.fs (commit 41f996de8f, Apache-2.0):
    // spherical-gaussian forward scattering + thickness-modulated back scattering.
    let power = max(material.subsurfacePower, 0.5);
    let scatter_vo_h = saturate(dot(v, -l));
    let forward_scatter = exp2(scatter_vo_h * power - power);
    let back_scatter = saturate(dot(n, l) * thickness + (1.0 - thickness)) * 0.5;
    subsurface = mix(back_scatter, 1.0, forward_scatter) * (1.0 - thickness);
  }
  var base_attenuation = vec3f(1.0);
  var coat_no_l = 0.0;
  var coat_brdf = 0.0;
  if (material.coatFactor > 0.0) {
    // OpenPBR 1.1 clearcoat: GGX D + Karis sphere-light MRP, Kelemen V, dynamic coat_ior F0, coat_tint & TIR darkening.
    let coat_no_h = saturate(dot(material.coatNormal, h));
    coat_no_l = saturate(dot(material.coatNormal, l));
    let base_coat_alpha = max(material.coatRoughness * material.coatRoughness, 1.0e-4);
    var c_noh_eval = coat_no_h;
    var c_h_eval=h;
    var c_voh_eval = vo_h;
    var coat_alpha = base_coat_alpha;
    var mrp_norm_coat = 1.0;
    if (radius_clamped > 1.0e-4) {
      let rho_hc = 0.5 * radius_clamped;
      let mrp_tc = smoothstep(0.35 * base_coat_alpha, 1.15 * base_coat_alpha, rho_hc);
      if (mrp_tc > 1.0e-4) {
        let sin_rc = sin(radius_clamped * mrp_tc);
        let r_coat = reflect(-v, material.coatNormal);
        let c2r_c = max(dot(l, r_coat), 0.0) * r_coat - l;
        let c2r_c_len = length(c2r_c);
        let lc_cand = l + c2r_c * clamp(sin_rc / max(c2r_c_len, 1.0e-6), 0.0, 1.0);
        let lc_len2 = dot(lc_cand, lc_cand);
        if (lc_len2 > 1.0e-12) {
          let hc_raw = lc_cand * inverseSqrt(lc_len2) + v;
          let hc_len2 = dot(hc_raw, hc_raw);
          if (hc_len2 > 1.0e-12) {
            let hc = hc_raw * inverseSqrt(hc_len2);
            c_h_eval=hc;
            c_noh_eval = saturate(dot(material.coatNormal, hc));
            c_voh_eval = saturate(dot(v, hc));
          }
        }
        let ca2 = base_coat_alpha * base_coat_alpha;
        mrp_norm_coat = ca2 / max(ca2 + mrp_tc * (rho_hc * rho_hc) / max(c_voh_eval, 0.05), 1.0e-8);
      }
      coat_alpha = clamp(sqrt(base_coat_alpha * base_coat_alpha + (1.0 - mrp_tc) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
    }
    let coat_fresnel = F_Dielectric_Exact(material.coatIor, c_voh_eval) * material.coatFactor;
    coat_brdf = D_GGX_Projected(coat_alpha*coat_alpha,material.coatNormal,c_h_eval,c_noh_eval) * mrp_norm_coat *
      (0.25 / max(c_voh_eval * c_voh_eval, 0.0000039)) * coat_fresnel;
    let coat_trans = mix(vec3f(1.0), clamp(material.coatTint, vec3f(0.0), vec3f(1.0)), clamp(material.coatFactor, 0.0, 1.0));
    let coat_no_v = saturate(dot(material.coatNormal, v));
    let coat_base_f = F_Dielectric_Exact(material.coatIor, mix(max(coat_no_v, 0.001), 0.5, base_coat_alpha)) * material.coatFactor;
    base_attenuation = vec3f(1.0 - coat_base_f) * coat_trans;
    let coat_tir_alb = clamp(material.diffuse + max(material.specularF0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
    diffuse *= openpbr_coat_tir_ratio_ex(coat_tir_alb, material.coatFactor, material.coatIor, material.coatDarkening);
  }
  var coat_fuzz_atten = 1.0;
  var fuzz_brdf = vec3f(0.0);
  let has_fuzz = material.fuzzWeight > 1.0e-4;
  if (has_fuzz) {
    let fw = clamp(material.fuzzWeight, 0.0, 1.0);
    let fr = clamp(material.fuzzRoughness, 0.01, 1.0);
    let fc = clamp(material.fuzzColor, vec3f(0.0), vec3f(1.0));
    let e_fuzz = openpbr_fuzz_directional_albedo(no_v, fr);
    let fuzz_max_c = max(fc.r, max(fc.g, fc.b));
    coat_fuzz_atten = clamp(1.0 - fw * fuzz_max_c * e_fuzz, 0.0, 1.0);
    base_attenuation *= coat_fuzz_atten;
    fuzz_brdf = fc * (fw * e_fuzz * openpbr_fuzz_brdf(l, v, n, no_v, fr));
  }
  return DirectPhysicalResponse(
    diffuse,
    specular,
    no_l,
    base_attenuation,
    coat_no_l,
    coat_brdf,
    coat_fuzz_atten,
    fuzz_brdf,
    translucency,
    subsurface,
    thickness,
    has_subsurface,
    material.coatFactor > 0.0,
    has_fuzz
  );
}

fn prepare_direct_physical(
  light_direction: vec3f,
  geometry: SurfaceGeometry,
  material: StandardMaterial
) -> DirectPhysicalResponse {
  return prepare_direct_physical_sphere(light_direction, 0.0, geometry, material);
}

fn direct_physical_can_contribute(response: DirectPhysicalResponse) -> bool {
  // Use the prepared shading/coat response, never geometric-normal NdotL.
  // NaN compares unequal to zero, so uncertain arithmetic is not culled.
  return response.no_l != 0.0 || (response.has_subsurface && response.subsurface != 0.0) ||
    (response.has_coat && response.coat_no_l != 0.0 && response.coat_brdf != 0.0);
}

fn apply_direct_physical_visible(
  incident_irradiance: vec3f,
  visibility: f32,
  response: DirectPhysicalResponse,
  reflected: ptr<function, ReflectedLight>
) {
  // A missing visibility receipt cannot contribute irradiance.
  if !(visibility>=0.0) {return;}
  let vis = saturate(visibility);
  let base_attenuation = response.base_attenuation;
  let direct_diffuse_brdf = response.diffuse * RECIPROCAL_PI;
  var diffuse_term = direct_diffuse_brdf * (response.no_l * vis);
  var transmitted = vec3f(0.0);
  if (response.has_subsurface && vis > 0.0) {
    let scattered = response.translucency * (response.subsurface * RECIPROCAL_PI);
    // Filament colored penumbra: shift shadow transition diffuse toward subsurface color.
    let vis2 = vis * vis;
    let vis4 = vis2 * vis2;
    let penumbra_fd = mix(scattered, direct_diffuse_brdf, vis4);
    diffuse_term = penumbra_fd * (response.no_l * vis);
    // Soften penumbra slightly for thin transmission while keeping vis == 0 strictly zero.
    let trans_vis = mix(vis, 1.0, 0.15 * (1.0 - response.subsurface_thickness));
    transmitted = incident_irradiance * scattered * trans_vis * base_attenuation;
  }
  var coat_radiance = vec3f(0.0);
  if (response.has_coat) {
    coat_radiance = incident_irradiance * (response.coat_no_l * vis * response.coat_fuzz_atten) * response.coat_brdf;
  }
  let fuzz_radiance = select(vec3f(0.0), incident_irradiance * (response.no_l * vis) * response.fuzz_brdf, response.has_fuzz);
  let spec_radiance = incident_irradiance * (response.no_l * vis) * response.specular * base_attenuation;
  let diff_radiance = incident_irradiance * diffuse_term * base_attenuation + transmitted + fuzz_radiance;
  let contribution = diff_radiance + spec_radiance + coat_radiance;
  if (!all(vec3<bool>(
    finite_f32(contribution.x), finite_f32(contribution.y), finite_f32(contribution.z)
  ))) {
    return;
  }
  (*reflected).specular += spec_radiance + coat_radiance;
  (*reflected).diffuse += diff_radiance;
}

fn apply_direct_physical(
  incident_color: vec3f,
  response: DirectPhysicalResponse,
  reflected: ptr<function, ReflectedLight>
) {
  apply_direct_physical_visible(incident_color, 1.0, response, reflected);
}

`;
// Only actual direct-light consumers need the primitive light record.
export const LIGHTING_BRDF_MATH_WGSL = /* wgsl */ `${LIGHTING_PROJECTED_BRDF_WGSL}
fn re_direct_physical(
  incident: GpuPrimitiveTypeTable,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  reflected: ptr<function, ReflectedLight>
) {
  let response = prepare_direct_physical_sphere(incident.direction, incident.radius, geometry, material);
  apply_direct_physical(incident.color, response, reflected);
}

`;
