import { OCTAHEDRAL_MAPPING_WGSL } from "../../shaders/environment_ibl.js";
import { PHYSICAL_SKY_PREFILTER_WGSL } from "../../shaders/physical_sky_ibl.js";
import { ENVIRONMENT_PREFILTER_WGSL } from "../../shaders/environment_prefilter.js";

export function octahedralAtlasExtent(size: number): readonly [number, number] {
  let height = 0;
  for (let level = 0; level < Math.floor(Math.log2(size)) + 1; level++) {
    height += Math.max(1, size >> level) + 2;
  }
  return [size + 2, height === size + 2 ? height + 1 : height];
}

export const OCTAHEDRAL_ATLAS_WGSL = /* wgsl */ `
${OCTAHEDRAL_MAPPING_WGSL}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let extent = textureDimensions(output);
  if (any(id.xy >= extent)) {
    return;
  }
  let levels = textureNumLevels(source);
  var total_height = 0u;
  for (var mip = 0u; mip < levels; mip++) {
    total_height += textureDimensions(source, i32(mip)).x + 2u;
  }
  if (id.y >= total_height) {
    textureStore(output, vec2i(id.xy), vec4f(0.0));
    return;
  }
  var origin = 0u;
  var level = 0u;
  loop {
    let size = textureDimensions(source, i32(level)).x;
    if (id.y < origin + size + 2u || level + 1u == levels) {
      if (id.x >= size + 2u) {
        textureStore(output, vec2i(id.xy), vec4f(0.0));
        return;
      }
      let coordinate = vec2i(id.xy) - vec2i(1, i32(origin) + 1);
      let folded = oct_wrap_coordinate(coordinate, i32(size));
      textureStore(output, vec2i(id.xy), textureLoad(source, vec2i(folded), i32(level)));
      return;
    }
    origin += size + 2u;
    level++;
  }
}
`;

export function octahedralAtlasPrefilterWgsl(): string {
  return (
    PHYSICAL_SKY_PREFILTER_WGSL.replace(
      "fn prefilter(@builtin(global_invocation_id) id:vec3u) {",
      `fn prefilter(@builtin(global_invocation_id) invocation:vec3u) {
  if (any(invocation.xy >= vec2u(atlas_tile.x + 2u))) { return; }
  let output_pixel = invocation.xy + vec2u(0u, atlas_tile.y);
  let folded = wrap(vec2i(invocation.xy) - vec2i(1), i32(atlas_tile.x));
  let id = vec3u(vec2u(folded), 0u);`
    )
      .replace("let size=textureDimensions(output_image);", "let size=vec2u(atlas_tile.x);")
      .replaceAll("textureStore(output_image,id.xy,", "textureStore(output_image,output_pixel,") +
    "\n@group(0) @binding(3) var<uniform> atlas_tile: vec4u;\n"
  );
}

export function octahedralAtlasDiffuseWgsl(): string {
  return ENVIRONMENT_PREFILTER_WGSL.replaceAll("textureDimensions(output_environment)", "vec2u(32u)")
    .replace(
      "fn convolve_diffuse(@builtin(global_invocation_id) id: vec3u) {",
      `fn convolve_diffuse(@builtin(global_invocation_id) invocation: vec3u) {
  if (any(invocation.xy >= vec2u(34u))) { return; }
  let output_pixel = invocation.xy;
  let id = vec3u(oct_wrap(vec2i(invocation.xy) - vec2i(1), 32), 0u);`
    )
    .replace(
      "textureStore(output_environment, id.xy, vec4f(PI *",
      "textureStore(output_environment, output_pixel, vec4f(PI *"
    );
}
