import {NATIVE_EON_FIELD_SOURCE,NATIVE_F90_SOURCE_POINT,NATIVE_F90_SOURCE_FOOTPRINT,NATIVE_F90_SOURCE_TEXTURE_POINT,NATIVE_INDEPENDENT_SOURCE_POINT,NATIVE_INDEPENDENT_SOURCE_FOOTPRINT,NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT,NATIVE_DIRECTIONAL_SOURCE_POINT,NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT,NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT} from "../../gpu/GpuNativeMaterialPublication.js";
export const GI_F90_DEFERRED_TAG=0x46533932;
/** Low-frequency shared field product, explicitly NOT an exact solved receipt. */
export const GI_CURRENT_FIELD_OUTGOING_TAG=0x4649454c;
/** Real first-hit local outgoing radiance. The ray segment still owes T/S. */
export const GI_CURRENT_FIELD_ENDPOINT_TAG=0x46494545;
/** Actual EON-only source awaiting its same-source directional incident response. */
export const GI_CURRENT_EON_ENDPOINT_TAG=0x46454f4e;
/** Actual current ordinary geometry hit awaits its retained-source owner. */
export const GI_CURRENT_SOURCE_DEMAND_TAG=0x46534451;
/** Real canonical ordinary endpoint needs the exact medium/optical tail. */
export const GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG=0x46534d52;
export const NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT=0x494e4434,NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT=0x494e4435;
export const GI_SOURCE_EXACT_TAG_WGSL=/* wgsl */`
fn gi_source_eon_field_tag(tag:u32)->bool{return tag==${NATIVE_EON_FIELD_SOURCE}u;}
fn gi_source_requires_exact_tag(tag:u32)->bool {
 return gi_source_eon_field_tag(tag)||tag==${NATIVE_F90_SOURCE_POINT}u||tag==${NATIVE_F90_SOURCE_TEXTURE_POINT}u||tag==${NATIVE_F90_SOURCE_FOOTPRINT}u||
 tag==${NATIVE_INDEPENDENT_SOURCE_POINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_FOOTPRINT}u||
 tag==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT}u||tag==${NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT}u||
 tag==${NATIVE_DIRECTIONAL_SOURCE_POINT}u||tag==${NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT}u||tag==${NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT}u;
}
`;
