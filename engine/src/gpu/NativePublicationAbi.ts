/** Immutable native publication: 16B header, unchanged 32B directory entries,
 * followed by f32 constants stored as their original u32 bits. */
export const NATIVE_PUBLICATION_HEADER_WORDS = 4;
/** Numeric material raster flags: MASK=1, emissive image=2, hashed MASK=4, wind animated=8. */
export const NATIVE_MATERIAL_HASHED_ALPHA_FLAG = 4;
export const NATIVE_MATERIAL_WIND_FLAG = 8;
/** Final-visibility directory owns the exact nonzero EON byte, not compute shading. */
export const NATIVE_MATERIAL_CONSTANT_EON_FLAG = 16;
export function nativePublicationConstantAccessor(buffer: string): string {
  return /* wgsl */ `
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(${buffer}[${buffer}[2u] + base + slot]);
}
`;
}
export function nativePublicationAccessors(buffer: string): string {
  return /* wgsl */ `
fn native_material_count() -> u32 { return ${buffer}[1u]; }
fn native_material_entry(slot: u32) -> NativeMaterialDirectoryEntry {
  let at = ${buffer}[0u] + slot * 8u;
  return NativeMaterialDirectoryEntry(
    ${buffer}[at], ${buffer}[at + 1u], ${buffer}[at + 2u], ${buffer}[at + 3u],
    ${buffer}[at + 4u], ${buffer}[at + 5u], vec2u(${buffer}[at + 6u], ${buffer}[at + 7u]));
}
${nativePublicationConstantAccessor(buffer)}
`;
}

export function nativePublicationCachedConstantAccessors(buffer: string): string {
  return /* wgsl */ `
var<private> native_constant_offset: u32;
fn native_init_constant_offset() {
  native_constant_offset = ${buffer}[2u];
}
fn native_material_count() -> u32 { return ${buffer}[1u]; }
fn native_material_entry(slot: u32) -> NativeMaterialDirectoryEntry {
  let at = ${buffer}[0u] + slot * 8u;
  return NativeMaterialDirectoryEntry(
    ${buffer}[at], ${buffer}[at + 1u], ${buffer}[at + 2u], ${buffer}[at + 3u],
    ${buffer}[at + 4u], ${buffer}[at + 5u], vec2u(${buffer}[at + 6u], ${buffer}[at + 7u]));
}
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(${buffer}[native_constant_offset + base + slot]);
}
`;
}
