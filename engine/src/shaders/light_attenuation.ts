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
`;
