import { AUTHORED_SPHERE_SAMPLE_WGSL } from "./authored_sphere_sample.js";
import { AUTHORED_SKY_WORDS, authoredDirectionalSkyWgsl } from "../material/InternalAuthoredDirectionalSky.js";
/**
 * Local-light distance and cone attenuation, shared by direct lighting (LightDatabase incident chunk, ReSTIR DI)
 * and the GI surface cache's local-light gather (M1 R6, 2026-12-10). One copy, so the cache's E_loc can no longer
 * drift from what the screen shades for the same light.
 */
export const LIGHT_ATTENUATION_WGSL = authoredDirectionalSkyWgsl("unused", true) + AUTHORED_SPHERE_SAMPLE_WGSL + /* wgsl */ `
// Smooth is the authored Cycles Quadratic node law in square metres. Apply
// it to the actual emitter sample distance, never an arbitrary center bound.
fn light_quadratic_smooth_factor(sample_distance_squared: f32, smooth_m2: f32) -> f32 {
    if (smooth_m2 <= 0.0) { return 1.0; }
    return sample_distance_squared / (sample_distance_squared + smooth_m2);
}

// The existing GI light-grid type tag carries a one-based sparse profile
// ordinal, limited by CPU packing to an exact integer. Zero tag bits mean
// no profile load. Nonzero ordinals are written at the same gridData suffix.
// Signed exact integer tag additionally records unshadowed participation.
fn light_grid_decode_tag(type_tag:f32)->u32 {
    return u32(select(type_tag, -1.0-type_tag, type_tag<0.0));
}
fn light_grid_casts_shadow(type_tag:f32)->bool { return type_tag>=0.0; }
fn light_grid_global_tail_count(tag:i32)->u32 {return bitcast<u32>(tag)&0x7fffffffu;}
// Outside the toroidal index the flat record array is still complete.
// N records use P = nextPow2(N) slots. Each of M power-of-two strata
// selects one slot uniformly and weights it by P/M. Padding contributes
// zero. Thus E[sum] = sum over all N sources, with no extra global tier.
// The 64-byte record binding bounds N far below 2^31.
fn light_grid_full_slots(count: u32) -> u32 {
  return 1u << (32u - countLeadingZeros(max(count, 1u) - 1u));
}
fn light_grid_full_pick(draw: u32, slots: u32, draws: u32, random_word: u32) -> u32 {
  let width = slots / draws;
  return draw * width + (random_word & (width - 1u));
}
fn light_grid_authored_coverage_record(grid:ptr<storage,array<u32>,read>,tag:i32,slot:u32,tri:u32)->u32{
 if((bitcast<u32>(tag)&0x80000000u)==0u){return 0xffffffffu;}
 let size=arrayLength(grid);let count=(*grid)[size-1u];
 for(var i=0u;i<count;i++){
  let at=size-1u-count*3u+i*3u;
  if((*grid)[at]==slot&&(*grid)[at+1u]==tri){return (*grid)[at+2u];}
 }
 return 0xffffffffu;
}
fn light_grid_quadratic_smooth(grid: ptr<storage, array<u32>, read>, type_tag: f32) -> f32 {
    let tag=light_grid_decode_tag(type_tag);
    let profile_id=(tag & 0x7fffffu) >> 2u;
    if (profile_id == 0u) { return 0.0; }
    if ((tag & 0x800000u) != 0u) { return bitcast<f32>((*grid)[arrayLength(grid)-profile_id+${AUTHORED_SKY_WORDS}u]); }
    return bitcast<f32>((*grid)[arrayLength(grid) - profile_id]);
}

fn light_grid_has_authored_sky(type_tag:f32)->bool{return (light_grid_decode_tag(type_tag)&0x800000u)!=0u;}
fn light_grid_authored_sky_le(grid:ptr<storage,array<u32>,read>, type_tag:f32, wo:vec3f, emitter_direction:vec3f)->vec3f {
    let offset=(light_grid_decode_tag(type_tag)&0x7fffffu)>>2u;
    let base=arrayLength(grid)-offset;
    return ee_authored_sky_le(grid,base,wo,-emitter_direction,select(1.0,0.0,dot(wo,emitter_direction)>0.0));
}
fn light_finite_sphere_surface_window(
    center_distance: f32,
    radius: f32,
    cutoff: f32
) -> f32 {
    if (cutoff <= 0.0 || cutoff >= 1.0e18) {
        return 1.0;
    }
    let surface_distance = max(0.0, center_distance - max(radius, 0.0));
    let ratio = surface_distance / cutoff;
    let ratio2 = ratio * ratio;
    let w = max(0.0, 1.0 - ratio2 * ratio2);
    return w * w;
}

fn light_sample_distance_window(
    sample_distance_sq: f32,
    cutoff: f32
) -> f32 {
    if (cutoff <= 0.0 || cutoff >= 1.0e18) {
        return 1.0;
    }
    let ratio2 = sample_distance_sq / (cutoff * cutoff);
    let w = max(0.0, 1.0 - ratio2 * ratio2);
    return w * w;
}

fn authored_sphere_sample_incident(s: EeAuthoredSphereSample, intensity:vec3f, radius:f32, cutoff:f32, smooth_factor:f32)->vec3f {
    if (!s.valid) { return vec3f(0.0); }
    let window = light_sample_distance_window(s.distance_sq, cutoff);
    let factor=light_quadratic_smooth_factor(s.distance_sq,smooth_factor)*window;
    if(s.delta){return intensity*(factor/s.distance_sq);}
    // Point intensity is radiant flux/(4*pi). A normalized Lambertian
    // sphere has authored surface Le=I/(pi*r^2). Uniform solid-angle
    // proposal returns that Le divided by its actual continuous PDF.
    return intensity*(factor/(3.141592653589793*radius*radius*s.pdf_omega));
}

// Unified continuous solid-angle incident estimator for finite-radius spherical lights:
// - smooth_m2 > 0: Cycles Quadratic-Smooth law evaluated at actual sample distance t (exterior & interior).
// - smooth_m2 <= 0: Outward one-sided Lambertian sphere (known-zero for center_distance <= r) with
//   surface-distance cutoff window W_surf(center_distance, r, cutoff), matching light_sphere_distance_attenuation
//   and light_finite_sphere_delta_le identically.
fn light_finite_sphere_sample_incident(
    sample: EeAuthoredSphereSample,
    center_distance: f32,
    intensity: vec3f,
    radius: f32,
    cutoff: f32,
    smooth_m2: f32
) -> vec3f {
    if (!sample.valid) {
        return vec3f(0.0);
    }
    let r = max(radius, 0.0);
    if (smooth_m2 > 0.0) {
        return authored_sphere_sample_incident(sample, intensity, r, cutoff, smooth_m2);
    }
    if (r > 0.0 && center_distance <= r) {
        return vec3f(0.0);
    }
    let window = light_finite_sphere_surface_window(center_distance, r, cutoff);
    if (!(window > 0.0)) {
        return vec3f(0.0);
    }
    if (sample.delta) {
        let dist_eff = max(sqrt(sample.distance_sq), 1.0e-2);
        return intensity * (window / (dist_eff * dist_eff));
    }
    return intensity * (window / (3.141592653589793 * r * r * sample.pdf_omega));
}

// Unified Dirac delta ray-sphere intersection distance (returns -1.0 on miss or zero-measure source).
// Outward one-sided spheres (smooth_m2 <= 0) emit outward only (no interior hit when center_dist_sq <= r^2);
// Cycles Quadratic-Smooth authored spheres (smooth_m2 > 0) select the positive exit hit when enclosed.
fn light_finite_sphere_ray_hit_t(
    origin: vec3f,
    direction: vec3f,
    center: vec3f,
    radius: f32,
    smooth_m2: f32
) -> f32 {
    if (!(radius > 0.0)) {
        return -1.0;
    }
    let offset = center - origin;
    let center_dist_sq = dot(offset, offset);
    let r2 = radius * radius;
    if (smooth_m2 <= 0.0 && center_dist_sq <= r2) {
        return -1.0;
    }
    let t_proj = dot(offset, direction);
    let perp = offset - direction * t_proj;
    let perp_sq = dot(perp, perp);
    if (perp_sq > r2) {
        return -1.0;
    }
    let half_chord = sqrt(max(0.0, r2 - perp_sq));
    var t_hit = -1.0;
    if (center_dist_sq > r2) {
        if (t_proj > 0.0) {
            t_hit = (center_dist_sq - r2) / (t_proj + half_chord);
        }
    } else if (center_dist_sq < r2 && t_proj < 0.0) {
        t_hit = (r2 - center_dist_sq) / (half_chord - t_proj);
    } else {
        t_hit = t_proj + half_chord;
    }
    return select(-1.0, t_hit, t_hit > 0.0);
}

// Unified Dirac delta ray-sphere surface radiance Le = I * attenuation / (pi * r^2),
// sharing the exact same regime and window law as light_finite_sphere_sample_incident.
fn light_finite_sphere_delta_le(
    center_distance: f32,
    t_hit: f32,
    intensity: vec3f,
    radius: f32,
    cutoff: f32,
    smooth_m2: f32
) -> vec3f {
    if (!(radius > 0.0) || !(t_hit > 0.0)) {
        return vec3f(0.0);
    }
    let t2 = t_hit * t_hit;
    var factor = 1.0;
    if (smooth_m2 > 0.0) {
        factor = light_quadratic_smooth_factor(t2, smooth_m2) * light_sample_distance_window(t2, cutoff);
    } else {
        if (center_distance <= radius) {
            return vec3f(0.0);
        }
        factor = light_finite_sphere_surface_window(center_distance, radius, cutoff);
    }
    if (!(factor > 0.0)) {
        return vec3f(0.0);
    }
    return intensity * (factor / (3.141592653589793 * radius * radius));
}
fn light_pow2(value: f32) -> f32 {
    return value * value;
}

fn light_pow4(value: f32) -> f32 {
    let squared = value * value;
    return squared * squared;
}

fn light_sphere_distance_attenuation(
    distance_to_center: f32,
    radius: f32,
    cutoff_distance: f32
) -> f32 {
    const MIN_RADIUS = 1.0e-2;
    let radius_effective = max(radius, MIN_RADIUS);
    let distance_effective = max(distance_to_center, radius_effective);
    var attenuation = 1.0 / (distance_effective * distance_effective);
    attenuation *= light_finite_sphere_surface_window(distance_to_center, radius, cutoff_distance);
    return attenuation;
}

fn light_get_spot_attenuation(cone_cos: f32, penumbra_cos: f32, angle_cos: f32) -> f32 {
    if (cone_cos == penumbra_cos) {
        return select(0.0, 1.0, angle_cos >= cone_cos);
    }
    return smoothstep(cone_cos, penumbra_cos, angle_cos);
}

// Exact 3-point Gauss-Chebyshev-2nd-kind quadrature of spotlight cone attenuation over a
// finite-radius sphere/disk emitter (marginal PDF (2/pi)*sqrt(1 - u^2), nodes u = {-1/sqrt(2), 0, +1/sqrt(2)},
// weights {0.25, 0.50, 0.25}): degree-5 exact, zero midpoint bias, and zero acos/asin/cos transcendentals.
fn light_get_sphere_spot_attenuation(
    cone_cos: f32,
    penumbra_cos: f32,
    angle_cos: f32,
    sin_r: f32
) -> f32 {
    if (sin_r <= 0.005) {
        return light_get_spot_attenuation(cone_cos, penumbra_cos, angle_cos);
    }
    let sin_d = clamp(sin_r * 0.70710678, 0.0, 0.5);
    let cos_d = sqrt(max(1.0 - sin_d * sin_d, 0.0));
    let sin_a = sqrt(max(1.0 - angle_cos * angle_cos, 0.0));
    let c_lo = clamp(angle_cos * cos_d + sin_a * sin_d, -1.0, 1.0);
    let c_hi = clamp(angle_cos * cos_d - sin_a * sin_d, -1.0, 1.0);
    return 0.25 * light_get_spot_attenuation(cone_cos, penumbra_cos, c_lo)
        + 0.50 * light_get_spot_attenuation(cone_cos, penumbra_cos, angle_cos)
        + 0.25 * light_get_spot_attenuation(cone_cos, penumbra_cos, c_hi);
}
`;
