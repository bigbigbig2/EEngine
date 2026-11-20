/**
 * Shared nearest reverse-Z depth pyramid (FrameProgram `nearest-depth`).
 * Logical mip 0 is the final opaque depth; this owner writes mips 1..6 into one
 * r32float texture at half extent. Consumers: SSSR intersection and GI screen
 * probes. Workgroup 8x8, one dispatch per mip, no atomics or barriers.
 */
// Native reverse-Z nearest reduction. NPOT coverage is conservative in the
// normalized grids actually used by traversal; no cross-workgroup spin barrier.
export function nearestDepthReduceWgsl(raw: boolean): string {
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
