/**
 * MIT WGSL mip generation & canonical channel restore shaders for ImageTextureTranscoder.
 * Supports linear box, sRGB linear-light downsampling, alpha-weighted coverage-scaled box,
 * and tangent-space XY normal renormalization (including exact odd-dimension polyphase box).
 */

export const GPU_IMAGE_RESTORE_WGSL = /* wgsl */ `
struct RestoreParams {
  constants: vec4<i32>,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var destination: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: RestoreParams;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (any(id.xy >= textureDimensions(destination))) {
    return;
  }
  var color = textureLoad(source, vec2<i32>(id.xy), 0);
  for (var channel = 0u; channel < 4u; channel++) {
    if (params.constants[channel] >= 0) {
      color[channel] = f32(params.constants[channel]) / 255.0;
    }
  }
  textureStore(destination, id.xy, color);
}
`;

export const GPU_IMAGE_MIPS_WGSL = /* wgsl */ `
struct MipParams {
  mode: u32,
  alpha_scale: f32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var destination: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> params: MipParams;

fn linear_to_srgb_channel(c: f32) -> f32 {
  let clamped = clamp(c, 0.0, 1.0);
  if (clamped <= 0.0031308) {
    return clamped * 12.92;
  }
  return 1.055 * pow(clamped, 1.0 / 2.4) - 0.055;
}

fn linear_to_srgb(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    linear_to_srgb_channel(rgb.r),
    linear_to_srgb_channel(rgb.g),
    linear_to_srgb_channel(rgb.b)
  );
}

fn decode_xy_normal(xy: vec2<f32>) -> vec3<f32> {
  let nxy = xy * 2.0 - vec2<f32>(1.0);
  let nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
  return vec3<f32>(nxy, nz);
}

fn polyphase_weights(src_dim: u32, dst_dim: u32, coord: u32) -> vec3<f32> {
  if ((src_dim & 1u) == 0u || src_dim == 1u) {
    return vec3<f32>(0.5, 0.5, 0.0);
  }
  let inv = 1.0 / f32(src_dim);
  let w0 = f32(dst_dim - coord) * inv;
  let w1 = f32(dst_dim) * inv;
  let w2 = f32(coord + 1u) * inv;
  return vec3<f32>(w0, w1, w2);
}

@compute @workgroup_size(8, 8)
fn mipmap_compute(@builtin(global_invocation_id) id: vec3<u32>) {
  let dst_dim = textureDimensions(destination);
  if (any(id.xy >= dst_dim)) {
    return;
  }
  let src_dim = textureDimensions(source);
  let wx = polyphase_weights(src_dim.x, dst_dim.x, id.x);
  let wy = polyphase_weights(src_dim.y, dst_dim.y, id.y);
  let nx = select(2u, 3u, (src_dim.x & 1u) != 0u && src_dim.x > 1u);
  let ny = select(2u, 3u, (src_dim.y & 1u) != 0u && src_dim.y > 1u);
  let base = id.xy * 2u;
  let max_coord = vec2<i32>(src_dim) - vec2<i32>(1);

  let is_srgb = (params.mode & 1u) != 0u;
  let is_alpha_weighted = (params.mode & 2u) != 0u;
  let is_normal_xy = params.mode == 4u;

  var out_color = vec4<f32>(0.0);

  if (is_normal_xy) {
    var accum_n = vec3<f32>(0.0);
    for (var dy = 0u; dy < ny; dy++) {
      for (var dx = 0u; dx < nx; dx++) {
        let w = wx[dx] * wy[dy];
        let coord = min(vec2<i32>(base + vec2<u32>(dx, dy)), max_coord);
        let texel = textureLoad(source, coord, 0);
        accum_n += decode_xy_normal(texel.xy) * w;
      }
    }
    let len = length(accum_n);
    let n = select(vec3<f32>(0.0, 0.0, 1.0), accum_n / len, len > 1e-6);
    out_color = vec4<f32>(n.xy * 0.5 + vec2<f32>(0.5), 0.0, 1.0);
  } else if (is_alpha_weighted) {
    var accum_rgb = vec3<f32>(0.0);
    var accum_rgb_unweighted = vec3<f32>(0.0);
    var accum_a = 0.0;
    var accum_w_a = 0.0;
    for (var dy = 0u; dy < ny; dy++) {
      for (var dx = 0u; dx < nx; dx++) {
        let w = wx[dx] * wy[dy];
        let coord = min(vec2<i32>(base + vec2<u32>(dx, dy)), max_coord);
        let texel = textureLoad(source, coord, 0);
        accum_a += texel.a * w;
        accum_rgb += texel.rgb * (texel.a * w);
        accum_w_a += texel.a * w;
        accum_rgb_unweighted += texel.rgb * w;
      }
    }
    let rgb_linear = select(accum_rgb_unweighted, accum_rgb / accum_w_a, accum_w_a > 1e-5);
    let rgb = select(rgb_linear, linear_to_srgb(rgb_linear), is_srgb);
    let alpha = clamp(accum_a * params.alpha_scale, 0.0, 1.0);
    out_color = vec4<f32>(rgb, alpha);
  } else {
    var accum = vec4<f32>(0.0);
    for (var dy = 0u; dy < ny; dy++) {
      for (var dx = 0u; dx < nx; dx++) {
        let w = wx[dx] * wy[dy];
        let coord = min(vec2<i32>(base + vec2<u32>(dx, dy)), max_coord);
        accum += textureLoad(source, coord, 0) * w;
      }
    }
    let rgb = select(accum.rgb, linear_to_srgb(accum.rgb), is_srgb);
    out_color = vec4<f32>(rgb, clamp(accum.a, 0.0, 1.0));
  }

  textureStore(destination, id.xy, out_color);
}
`;

export const GPU_IMAGE_MIPS_FRAGMENT_WGSL = /* wgsl */ `
struct MipParams {
  mode: u32,
  alpha_scale: f32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;
@group(0) @binding(3) var<uniform> params: MipParams;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn fullscreen_vs(@builtin(vertex_index) vid: u32) -> VsOut {
  let positions = array<vec2<f32>, 4>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, 1.0)
  );
  let uvs = array<vec2<f32>, 4>(
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0)
  );
  var out: VsOut;
  out.pos = vec4<f32>(positions[vid], 0.0, 1.0);
  out.uv = uvs[vid];
  return out;
}

@fragment
fn mipmap_fs(in: VsOut) -> @location(0) vec4<f32> {
  let sampled = textureSampleLevel(source, linear_sampler, in.uv, 0.0);
  if (params.mode == 4u) {
    let nxy = sampled.xy * 2.0 - vec2<f32>(1.0);
    let nz = sqrt(max(0.0, 1.0 - dot(nxy, nxy)));
    let n = normalize(vec3<f32>(nxy, nz));
    return vec4<f32>(n.xy * 0.5 + vec2<f32>(0.5), 0.0, 1.0);
  }
  return sampled;
}
`;
