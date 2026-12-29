/** Private compact actual optical guide. Bank 0 stays the exact outgoing
 * radiance/status product. The five additional banks are written only by the
 * actual glass solver, with no replacement of radiance or fabricated path.
 * All bank strides are the input's logical lane count, not capacity. */
export const GI_OPTICAL_SAMPLE_BANKS = 6;
export const GI_OPTICAL_SAMPLE_BYTES = 16 * GI_OPTICAL_SAMPLE_BANKS;
export const GI_OPTICAL_SAMPLE_WAVE_BIT = 8192;
/** Scene-linear production estimate, exact raster key, independent RGB pilot statistics and actual depth. */
export const GI_GLASS_HISTORY_RECORD_BYTES = 64;
export const GI_OPTICAL_SAMPLE_WGSL = /* wgsl */ `
const GI_OPTICAL_SAMPLE_BANKS:u32=${GI_OPTICAL_SAMPLE_BANKS}u;
const GI_OPTICAL_SAMPLE_WAVE_BIT:u32=${GI_OPTICAL_SAMPLE_WAVE_BIT}u;
const GI_OPTICAL_REFLECT_CONTINUOUS:u32=1u;
const GI_OPTICAL_TRANSMIT_CONTINUOUS:u32=2u;
const GI_OPTICAL_REFLECT_DELTA:u32=3u;
const GI_OPTICAL_TRANSMIT_DELTA:u32=4u;
const GI_OPTICAL_ENDPOINT_SURFACE:u32=1u;
const GI_OPTICAL_ENDPOINT_ENVIRONMENT:u32=2u;
fn gi_optical_sample_index(bank:u32,count:u32,index:u32)->u32{return bank*count+index;}
`;
