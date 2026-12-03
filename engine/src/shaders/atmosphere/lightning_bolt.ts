/**
 * W6 Post-FSR3 / Post-TAA 1.0x Full-Resolution Forked Lightning Bolt Shader.
 *
 * - Draws procedural midpoint-displacement main trunk + 3-level capillary branches directly onto
 *   `reconstructedRadiance` (`rgba16float`, additive HDR blending) before `radiometry` and `bloom`
 *   so the white-hot HDR plasma core naturally triggers BloomPass & Takram lens glare.
 * - Uses 2x2 conservative Reverse-Z scene depth occlusion (`result.frame.depth`) so bolts cleanly
 *   strike behind foreground architecture and terrain without depth-buffer writes or extra copies.
 */
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";

export const LIGHTNING_BOLT_UNIFORM_BYTES = 128;

export const LIGHTNING_BOLT_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}

struct LightningBoltUniform {
  // Unjittered world-meters -> clip projection (matches Post-FSR3 reconstructedRadiance)
  view_proj_m: mat4x4f,
  // xyz: camera world pos (m), w: flash intensity (envelope * peakIntensity)
  camera_pos_intensity: vec4f,
  // x: outputWidth, y: outputHeight, z: depthToView.x, w: depthToView.y
  viewport_depth: vec4f,
  // rgb: white-hot core tint (linear Rec.709), w: metersPerWorld (worldToUnit)
  core_color_scale: vec4f,
  // rgb: blue-violet ionized corona tint (linear Rec.709), w: cameraNearWorld
  corona_color_near: vec4f,
};

struct LightningSegment {
  // xyz: start world pos (m), w: physical core half-width (m)
  p0_width: vec4f,
  // xyz: end world pos (m), w: branch relative energy (1.0 main trunk, 0.2..0.65 forks)
  p1_energy: vec4f,
};

struct BoltVertexOut {
  @builtin(position) position: vec4f,
  // x: signed perpendicular px from centerline, y: along-segment px [0..seg_len_px]
  @location(0) local_px: vec2f,
  // x: seg_len_px, y: core_px, z: quad_half_w_px, w: bolt view-Z (world units)
  @location(1) metrics: vec4f,
  // x: segment relative energy, y: cap_px
  @location(2) params: vec2f,
};

@group(0) @binding(0) var<uniform> bolt_u: LightningBoltUniform;
@group(0) @binding(1) var<storage, read> segments: array<LightningSegment>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;

fn bolt_scene_occlusion(frag_xy: vec2f, bolt_view_z_world: f32) -> f32 {
  let depth_dims = vec2i(textureDimensions(scene_depth));
  if (depth_dims.x <= 0 || depth_dims.y <= 0) {
    return 1.0;
  }
  let out_size = max(bolt_u.viewport_depth.xy, vec2f(1.0));
  let uv = frag_xy / out_size;
  let max_coord = depth_dims - vec2i(1);
  let p0 = vec2i(floor(uv * vec2f(depth_dims) - vec2f(0.5)));

  // Reverse-Z: larger depth value = closer foreground occluder (2x2 conservative filter)
  let z00 = textureLoad(scene_depth, clamp(p0, vec2i(0), max_coord), 0);
  let z10 = textureLoad(scene_depth, clamp(p0 + vec2i(1, 0), vec2i(0), max_coord), 0);
  let z01 = textureLoad(scene_depth, clamp(p0 + vec2i(0, 1), vec2i(0), max_coord), 0);
  let z11 = textureLoad(scene_depth, clamp(p0 + vec2i(1, 1), vec2i(0), max_coord), 0);
  let nearest_z = max(max(z00, z10), max(z01, z11));

  if (nearest_z <= 1.0e-6) {
    return 1.0;
  }
  let d2v = bolt_u.viewport_depth.zw;
  let denom = max(nearest_z - d2v.x, 1.0e-6);
  let scene_view_z_world = d2v.y / denom;
  let diff_m = (scene_view_z_world - bolt_view_z_world) * bolt_u.core_color_scale.w;
  return smoothstep(-0.8, 2.8, diff_m);
}

@vertex
fn vs_bolt(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32
) -> BoltVertexOut {
  var out: BoltVertexOut;
  let seg = segments[instance_index];
  let w_near = max(bolt_u.corona_color_near.w, 0.15);

  var c0 = bolt_u.view_proj_m * vec4f(seg.p0_width.xyz, 1.0);
  var c1 = bolt_u.view_proj_m * vec4f(seg.p1_energy.xyz, 1.0);
  if (c0.w <= w_near && c1.w <= w_near) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    return out;
  }
  if (c0.w <= w_near) {
    let t = (w_near - c0.w) / max(c1.w - c0.w, 1.0e-5);
    c0 = mix(c0, c1, clamp(t, 0.0, 1.0));
  } else if (c1.w <= w_near) {
    let t = (w_near - c1.w) / max(c0.w - c1.w, 1.0e-5);
    c1 = mix(c1, c0, clamp(t, 0.0, 1.0));
  }

  let viewport = max(bolt_u.viewport_depth.xy, vec2f(1.0));
  let half_vp = viewport * 0.5;
  let ndc_per_px = 2.0 / viewport;

  let ndc0 = c0.xy / c0.w;
  let ndc1 = c1.xy / c1.w;
  let s0 = ndc0 * half_vp;
  let s1 = ndc1 * half_vp;

  let delta_px = s1 - s0;
  let seg_len_px = length(delta_px);
  var axis_px = vec2f(0.0, -1.0);
  if (seg_len_px > 1.0e-3) {
    axis_px = delta_px / seg_len_px;
  }
  let perp_px = vec2f(-axis_px.y, axis_px.x);

  // Rotation-invariant projected scale (|P[1][1]| * worldPerMeter)
  let proj_y_scale = length(vec3f(
    bolt_u.view_proj_m[0].y,
    bolt_u.view_proj_m[1].y,
    bolt_u.view_proj_m[2].y
  ));
  let energy = clamp(seg.p1_energy.w, 0.12, 1.35);

  // 2 triangles (6 vertices): corner.x in [-1, 1] across width, corner.y in [0, 1] along segment
  let corners = array<vec2f, 6>(
    vec2f(-1.0, 0.0),
    vec2f(1.0, 0.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 0.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 1.0)
  );
  let corner = corners[vertex_index];

  let end_w = mix(c0.w, c1.w, corner.y);
  let px_per_m = (proj_y_scale * half_vp.y) / max(end_w, w_near);
  let phys_core_px = seg.p0_width.w * px_per_m;
  let min_core_px = mix(0.55, 1.35, clamp(energy, 0.0, 1.0));
  let core_px = clamp(max(phys_core_px, min_core_px), 0.55, 5.5);
  let quad_half_w_px = clamp(core_px * 5.2, 4.5, 22.0);
  let cap_px = min(quad_half_w_px * 0.5, max(seg_len_px * 0.55, 3.0));

  let end_sign = corner.y * 2.0 - 1.0;
  let along_px = corner.y * seg_len_px + end_sign * cap_px;
  let across_px = corner.x * quad_half_w_px;

  let base_px = mix(s0, s1, corner.y);
  let final_px = base_px + axis_px * (end_sign * cap_px) + perp_px * across_px;

  out.position = vec4f(final_px * ndc_per_px, 0.0, 1.0);
  out.local_px = vec2f(across_px, along_px);
  out.metrics = vec4f(seg_len_px, core_px, quad_half_w_px, end_w);
  out.params = vec2f(energy, cap_px);
  return out;
}

@fragment
fn fs_bolt(in: BoltVertexOut) -> @location(0) vec4f {
  let seg_len_px = in.metrics.x;
  let core_px = max(in.metrics.y, 0.65);
  let quad_half_w_px = max(in.metrics.z, 1.0);
  let bolt_view_z_world = in.metrics.w;
  let energy = in.params.x;

  let dx = abs(in.local_px.x);
  let dy = max(0.0, max(-in.local_px.y, in.local_px.y - seg_len_px));
  let dist_px = sqrt(dx * dx + dy * dy);
  let d_norm = dist_px / quad_half_w_px;
  if (d_norm >= 1.0) {
    discard;
  }

  let occ = bolt_scene_occlusion(in.position.xy, bolt_view_z_world);
  if (occ <= 1.0e-4) {
    discard;
  }

  // Exact 0.5 + 0.5 joint splice weighting across rounded end-caps prevents additive hot-dots at bends
  let start_blend = smoothstep(-0.75, 0.75, in.local_px.y);
  let end_blend = 1.0 - smoothstep(seg_len_px - 0.75, seg_len_px + 0.75, in.local_px.y);
  let joint_weight = 0.5 + 0.5 * (start_blend * end_blend);

  let d_core = dist_px / core_px;
  let core = exp(-d_core * d_core * 1.45);
  let sheath = exp(-d_core * d_core * 0.24) * 0.34;
  let corona = pow(max(1.0 - d_norm, 0.0), 3.4) * 0.12;

  let flash_intensity = bolt_u.camera_pos_intensity.w;
  let scale = flash_intensity * energy * joint_weight * occ;
  let hdr_709 = (
    bolt_u.core_color_scale.rgb * (core * 11.5) +
    bolt_u.corona_color_near.rgb * (sheath * 3.4 + corona * 1.1)
  ) * scale;

  let exposure = max(pre_exposure[0], 1.0e-6);
  let hdr_2020 = eengine_linear_rec709_to_rec2020(hdr_709 * exposure);
  return vec4f(max(hdr_2020, vec3f(0.0)), 0.0);
}
`;
