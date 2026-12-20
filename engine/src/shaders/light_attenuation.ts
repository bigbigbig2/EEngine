/**
 * Local-light distance and cone attenuation, shared by direct lighting (LightDatabase incident chunk, ReSTIR DI)
 * and the GI surface cache's local-light gather (M1 R6, 2026-12-10). One copy, so the cache's E_loc can no longer
 * drift from what the screen shades for the same light.
 */
export const LIGHT_ATTENUATION_WGSL = /* wgsl */ `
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
    if (cutoff_distance > 0.0) {
        let surface_distance = max(0.0, distance_to_center - radius);
        attenuation *= light_pow2(saturate(1.0 - light_pow4(surface_distance / cutoff_distance)));
    }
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
