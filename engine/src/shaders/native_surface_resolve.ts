/** Uniform Unlit profile: a low sample is exactly constant within a validated
 * primitive quad. Exact masks exclude these four pixels. Includes representative
 * and never loads HDR; no stale half-color is read outside current low work. */
export const NATIVE_SURFACE_RESOLVE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> work: array<u32>;
@group(0) @binding(1) var low_color: texture_2d<f32>;
@group(0) @binding(2) var hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> settings: vec4u; // width, height, bins, reserved
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let tile_work = (group.y * groups.x + group.x) * 4u + lane / 16u;
  let quad = lane % 16u;
  let low_record = work[settings.z * 8u + 7u];
  if (tile_work >= work[low_record + 1u]) { return; }
  let address = work[low_record] + tile_work * 2u;
  if ((work[address + 1u] & (1u << quad)) == 0u) { return; }
  let tile = work[address];
  let tiles_x = (settings.x + 7u) / 8u;
  let pixel = vec2u((tile % tiles_x) * 8u + (quad % 4u) * 2u,
    (tile / tiles_x) * 8u + (quad / 4u) * 2u);
  let color = textureLoad(low_color, vec2i(pixel / 2u), 0);
  if (color.a == 0.0) {
    return;
  }
  for (var y = 0u; y < 2u; y++) {
    for (var x = 0u; x < 2u; x++) {
      let destination = pixel + vec2u(x, y);
      if (all(destination < settings.xy)) {
        textureStore(hdr, vec2i(destination), color);
      }
    }
  }
}
`;
