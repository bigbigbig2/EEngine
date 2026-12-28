/** Private compact actual optical guide. Bank 0 stays the exact outgoing
 * radiance/status product. The five additional banks are written only by the
 * actual glass solver, with no replacement of radiance or fabricated path.
 * All bank strides are the input's logical lane count, not capacity. */
export const GI_OPTICAL_SAMPLE_BANKS = 6;
export const GI_OPTICAL_SAMPLE_BYTES = 16 * GI_OPTICAL_SAMPLE_BANKS;
export const GI_OPTICAL_SAMPLE_WAVE_BIT = 8192;
/** Scene-linear production estimate, exact raster key, independent RGB pilot statistics and actual depth. */
export const GI_GLASS_HISTORY_RECORD_BYTES = 64;
/** Optional *current-command only* reciprocal one-segment connection
 * product. The original six-bank optical guide stays unchanged. */
export const GI_OPTICAL_CONNECTION_BANKS=29;
export const GI_OPTICAL_CONNECTION_BYTES=GI_OPTICAL_CONNECTION_BANKS*16;
export const GI_OPTICAL_CONNECTION_WAVE_BIT=16384;
/** Independent current sparse pilot exterior guide. Banks6-8 are private;
 * never reinterpret old terminal or reciprocal connection evidence. */
export const GI_OPTICAL_ADAPTIVE_BANKS=9;
export const GI_OPTICAL_ADAPTIVE_BYTES=GI_OPTICAL_ADAPTIVE_BANKS*16;
export const GI_OPTICAL_ADAPTIVE_WAVE_BIT=65536;
export const GI_OPTICAL_SAMPLE_WGSL = /* wgsl */ `
const GI_OPTICAL_SAMPLE_BANKS:u32=${GI_OPTICAL_SAMPLE_BANKS}u;
const GI_OPTICAL_SAMPLE_WAVE_BIT:u32=${GI_OPTICAL_SAMPLE_WAVE_BIT}u;
const GI_OPTICAL_CONNECTION_BANKS:u32=${GI_OPTICAL_CONNECTION_BANKS}u;
const GI_OPTICAL_CONNECTION_WAVE_BIT:u32=${GI_OPTICAL_CONNECTION_WAVE_BIT}u;
const GI_OPTICAL_ADAPTIVE_BANKS:u32=${GI_OPTICAL_ADAPTIVE_BANKS}u;
const GI_OPTICAL_ADAPTIVE_WAVE_BIT:u32=${GI_OPTICAL_ADAPTIVE_WAVE_BIT}u;
// 6/7 view/geometric + eta, 8 current source address/flags,
// 9..14 exact base, 15..20 exact tail, 21 physical point/cone,
// 22 terminal Le / canonical area PDF, 23 terminal true normal,
// 24 actual continuation / admitted, 25 actual barycentric,
// 26 reciprocal integrand / PDF-or-unknown, 27 original raw outgoing,
// 28 actual reciprocal source status and rejection reason.
const GI_CONNECTION_PRIMARY_VALID:u32=1u;
const GI_CONNECTION_THIN:u32=2u;
const GI_CONNECTION_ENTERING:u32=4u;
const GI_OPTICAL_REFLECT_CONTINUOUS:u32=1u;
const GI_OPTICAL_TRANSMIT_CONTINUOUS:u32=2u;
const GI_OPTICAL_REFLECT_DELTA:u32=3u;
const GI_OPTICAL_TRANSMIT_DELTA:u32=4u;
const GI_OPTICAL_ENDPOINT_SURFACE:u32=1u;
const GI_OPTICAL_ENDPOINT_ENVIRONMENT:u32=2u;
fn gi_optical_sample_index(bank:u32,count:u32,index:u32)->u32{return bank*count+index;}
`;
