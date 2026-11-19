import { SSSR_FRAME_WGSL } from "./sssr_common.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../render/reflections/SssrAbi.js";

// Native reverse-Z nearest reduction. NPOT coverage is conservative in the
// normalized grids actually used by traversal; no cross-workgroup spin barrier.
export function sssrDepthReduceWgsl(raw: boolean): string {
  return /* wgsl */ `
@group(0) @binding(0) var source: ${raw ? "texture_depth_2d" : "texture_2d<f32>"};
@group(0) @binding(1) var output_depth: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let target_size = textureDimensions(output_depth);
  if (any(id.xy >= target_size)) {
    return;
  }
  let source_size = textureDimensions(source);
  let first = id.xy * source_size / target_size;
  let end = ((id.xy + 1u) * source_size + target_size - 1u) / target_size;
  var nearest = 0.0;
  for (var y = first.y; y < end.y; y++) {
    for (var x = first.x; x < end.x; x++) {
      nearest = max(nearest, textureLoad(source, vec2i(vec2u(x, y)), 0)${raw ? "" : ".x"});
    }
  }
  textureStore(output_depth, vec2i(id.xy), vec4f(nearest));
}
`;
}

// AMD MIT: prepare_blue_noise_texture.h::SampleRandomNumber/Vector2D.
export const SSSR_BLUE_NOISE_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> tables: array<u32>;
@group(0) @binding(2) var noise: texture_storage_2d<rg8unorm, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy;
  let index = (pixel.x + pixel.y * 128u) * 8u;
  let rotation = f32(frame.state.x & 255u) * 1.61803398875;
  let a = (f32(tables[0] ^ tables[65536u + index]) + 0.5) / 256.0;
  let b = (f32(tables[1] ^ tables[65537u + index]) + 0.5) / 256.0;
  textureStore(noise, vec2i(pixel), vec4f(fract(vec2f(a, b) + rotation), 0.0, 0.0));
}
`;

export const SSSR_INDIRECT_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> counts: array<u32>;
@group(0) @binding(2) var<storage, read_write> args: SssrIndirectWork;
@compute @workgroup_size(1)
fn main() {
  let ray_groups = counts[0] / 64u + select(0u, 1u, counts[0] % 64u != 0u);
  var ray_x = min(ray_groups, frame.capacity.y);
  if (ray_groups > frame.capacity.y) {
    ray_x = min(u32(ceil(sqrt(f32(ray_groups)))), frame.capacity.y);
  }
  let ray_y = (ray_groups + max(ray_x, 1u) - 1u) / max(ray_x, 1u);
  args.trace = SssrIndirectGrid(ray_x, ray_y, 1u);
  args.denoise = SssrIndirectGrid(select(0u, frame.capacity.x, ray_groups > 0u), (frame.work.y + 7u) / 8u, 1u);
  if (frame.dimensions.w == 0u) {
    let total = counts[0] + counts[2];
    args.total_rays = total;
    args.prepare[0] = SssrIndirectGrid(select(0u, 16u, total > 0u), 16u, 1u);
    for (var mip = 1u; mip <= frame.dimensions.z; mip++) {
      let extent = max(vec2u(1u), frame.dimensions.xy >> vec2u(mip));
      let grid = (extent + vec2u(7u)) / 8u;
      args.prepare[mip] = SssrIndirectGrid(select(0u, grid.x, total > 0u), grid.y, 1u);
    }
  }
}
`;
