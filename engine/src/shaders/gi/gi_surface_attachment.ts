/** Existing surface-cache identity metadata for actual current rigid source.
 * Low6 are current spatial axis/LOD, bit6 authored side, bits7..29 current
 * frame low23, bit30 dynamic attachment, bit31 physical retained source.
 * Stable identity words are primitive + exact barycentric y/z f32 bits.
 * Source lease/ordinal/material/product/generation remain separately exact.
 */
export const GI_SURFACE_ATTACHMENT=Object.freeze({
 retained:0x80000000,attached:0x40000000,side:0x40,frameShift:7,frameMask:0x7fffff,stableMask:0xc0000040,
});
