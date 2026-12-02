/**
 * WickedEngine lightShaftsCS.hlsl (MIT, rev accaa68f) faithful port:
 * Optional 1/4-resolution screen-space distant sun light shafts (crepuscular rays) coupled with
 * volumetric cloud transmittance (`cloud_luminance.a`) and depth-aware bilateral upsampling.
 * - Strictly 0 Pass / 0 VRAM when disabled; smoothly fades to 0 when facing away from sun.
 * - Produces radial occlusion crepuscular rays ONLY (no artificial 22-deg solar halo or rainbow).
 */

export const LIGHT_SHAFTS_UNIFORM_BYTES = 48;

export const LIGHT_SHAFTS_OCCLUSION_WGSL = /* wgsl */ `
struct LightShaftsParameters {
  // xy: sun screen UV [0..1], z: view-sun alignment fade [0..1], w: intensity
  sun_uv_fade_intensity: vec4f,
  // x: decay, y: density, z: sample_weight, w: frame_index_f32
  radial_params: vec4f,
  // rgb: tinted solar shaft color (Rec.709 linear physical luminance), w: enabled_flag
  solar_color_enabled: vec4f,
};

@group(0) @binding(0) var<uniform> shafts: LightShaftsParameters;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var cloud_luminance: texture_2d<f32>;
@group(0) @binding(3) var linear_sampler: sampler;
@group(0) @binding(4) var output_occlusion: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let out_dims = textureDimensions(output_occlusion);
  if (any(id.xy >= out_dims)) {
    return;
  }
  if (shafts.solar_color_enabled.w <= 0.0 || shafts.sun_uv_fade_intensity.z <= 1e-4) {
    textureStore(output_occlusion, id.xy, vec4f(0.0));
    return;
  }

  let depth_dims = textureDimensions(scene_depth);
  let base_px = vec2i(id.xy * 4u);
  // 2x2 strided sky-fraction tap across the 4x4 full-res footprint (reverse-Z: sky has depth == 0.0).
  var sky_hits = 0.0;
  for (var dy = 0; dy < 4; dy += 2) {
    for (var dx = 0; dx < 4; dx += 2) {
      let p = clamp(base_px + vec2i(dx, dy), vec2i(0), vec2i(depth_dims) - vec2i(1));
      let z = textureLoad(scene_depth, p, 0);
      if (z <= 1e-6) {
        sky_hits += 0.25;
      }
    }
  }

  let uv = (vec2f(id.xy) + 0.5) / vec2f(out_dims);
  // Couple with live volumetric cloud transmittance (cloud_l.a = 1.0 open sky, 0.0 opaque cloud deck)
  // using a crisp gap mask so distinct breaks between clouds and architecture carve crepuscular beams.
  let cloud_trans = clamp(textureSampleLevel(cloud_luminance, linear_sampler, uv, 0.0).a, 0.0, 1.0);
  let open_sky = sky_hits * smoothstep(0.04, 0.65, cloud_trans);

  let aspect = f32(out_dims.x) / max(f32(out_dims.y), 1.0);
  let delta = (uv - shafts.sun_uv_fade_intensity.xy) * vec2f(aspect, 1.0);
  let dist2 = dot(delta, delta);
  // Broad, gentle solar-cone falloff (no tight hot circular blob stamped on the solar disk)
  // so radial marching produces elongated crepuscular rays instead of a fuzzy orb around the sun.
  let radial_falloff = exp(-dist2 * 2.4) * 0.55 + exp(-dist2 * 0.9) * 0.45;
  let energy = shafts.solar_color_enabled.rgb * (open_sky * radial_falloff * shafts.sun_uv_fade_intensity.z);
  textureStore(output_occlusion, id.xy, vec4f(clamp(energy, vec3f(0.0), vec3f(65000.0)), sky_hits));
}
`;

export const LIGHT_SHAFTS_RADIAL_BLUR_WGSL = /* wgsl */ `
struct LightShaftsParameters {
  sun_uv_fade_intensity: vec4f,
  radial_params: vec4f,
  solar_color_enabled: vec4f,
};

@group(0) @binding(0) var<uniform> shafts: LightShaftsParameters;
@group(0) @binding(1) var occlusion_tex: texture_2d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;
@group(0) @binding(3) var output_shafts: texture_storage_2d<rgba16float, write>;

fn shafts_ign(pixel: vec2f, frame: f32) -> f32 {
  let p = pixel + vec2f(frame * 5.588238);
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_shafts);
  if (any(id.xy >= dims)) {
    return;
  }
  if (shafts.solar_color_enabled.w <= 0.0 || shafts.sun_uv_fade_intensity.z <= 1e-4) {
    textureStore(output_shafts, id.xy, vec4f(0.0));
    return;
  }

  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims);
  let sun_uv = shafts.sun_uv_fade_intensity.xy;
  let decay = clamp(shafts.radial_params.x, 0.5, 0.99);
  let density = clamp(shafts.radial_params.y, 0.1, 1.5);
  let sample_weight = shafts.radial_params.z;
  let intensity = shafts.sun_uv_fade_intensity.w;

  // 48-tap IGN-jittered radial decay march (WickedEngine lightShaftsCS.hlsl architecture).
  // Step decay and weight are normalized to the 24-step artist parameterization so configured
  // decay/weight preserve consistent physical luminance while eliminating stepping on thin pillars/clouds.
  const sample_count: u32 = 48u;
  let step_decay = sqrt(decay);
  let step_weight = sample_weight * 0.5;
  let delta_uv = (uv - sun_uv) * (density / f32(sample_count));
  let jitter = shafts_ign(vec2f(id.xy), shafts.radial_params.w);

  var sample_uv = uv - delta_uv * jitter;
  var illumination_decay = 1.0;
  var accum = vec3f(0.0);

  for (var i = 0u; i < sample_count; i++) {
    sample_uv -= delta_uv;
    if (sample_uv.x >= 0.0 && sample_uv.x <= 1.0 && sample_uv.y >= 0.0 && sample_uv.y <= 1.0) {
      let tap = textureSampleLevel(occlusion_tex, linear_sampler, sample_uv, 0.0).rgb;
      accum += tap * (illumination_decay * step_weight);
    }
    illumination_decay *= step_decay;
  }

  // Preserve quarter-res sky fraction in alpha for 4-tap depth/sky-aware bilateral upsampling.
  let sky_mask = clamp(textureLoad(occlusion_tex, vec2i(id.xy), 0).a, 0.0, 1.0);
  let result = clamp(accum * intensity, vec3f(0.0), vec3f(65000.0));
  textureStore(output_shafts, id.xy, vec4f(result, sky_mask));
}
`;
