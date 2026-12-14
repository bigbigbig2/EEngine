/**
 * Faithful 1:1 WGSL port of Microsoft DirectXTex `DirectXTex/Shaders/BC7Encode.hlsl`.
 * Upstream: https://github.com/microsoft/DirectXTex @ 368b2d89c2278fd59bec49b04abb1159183ce1ab (MIT)
 *
 * Retains the complete 4-pass, all-8-mode (modes 0..7) DirectXTex BC7 encoder:
 * - All 64 2-subset part_ids (modes 1, 3, 7) and 64 3-subset part_ids (modes 0, 2)
 * - All 4 component rotations (modes 4, 5), index selector (mode 4), and P-bit combinations
 * - Exact quantize / unquantize / compress_endpoints0..7 and block_package0..7 bit layouts
 * - Uniform-control-flow workgroupBarrier() + clamped sub-rect source coords + row-strided output
 */

/** Shared MIT DirectXTex BC7 partition tables, index LUTs, and EndpointPair struct. */
export const DIRECTXTEX_BC7_TABLES_WGSL = /* wgsl */ `
const MAX_UINT: u32 = 0xffffffffu;
const MIN_UINT: u32 = 0u;
const THREAD_GROUP_SIZE: u32 = 64u;

const candidateSectionBit = array<u32, 64>(
  0xCCCCu, 0x8888u, 0xEEEEu, 0xECC8u,
  0xC880u, 0xFEECu, 0xFEC8u, 0xEC80u,
  0xC800u, 0xFFECu, 0xFE80u, 0xE800u,
  0xFFE8u, 0xFF00u, 0xFFF0u, 0xF000u,
  0xF710u, 0x008Eu, 0x7100u, 0x08CEu,
  0x008Cu, 0x7310u, 0x3100u, 0x8CCEu,
  0x088Cu, 0x3110u, 0x6666u, 0x366Cu,
  0x17E8u, 0x0FF0u, 0x718Eu, 0x399Cu,
  0xaaaau, 0xf0f0u, 0x5a5au, 0x33ccu,
  0x3c3cu, 0x55aau, 0x9696u, 0xa55au,
  0x73ceu, 0x13c8u, 0x324cu, 0x3bdcu,
  0x6996u, 0xc33cu, 0x9966u, 0x0660u,
  0x0272u, 0x04e4u, 0x4e40u, 0x2720u,
  0xc936u, 0x936cu, 0x39c6u, 0x639cu,
  0x9336u, 0x9cc6u, 0x817eu, 0xe718u,
  0xccf0u, 0x0fccu, 0x7744u, 0xee22u
);

const candidateSectionBit2 = array<u32, 64>(
  0xaa685050u, 0x6a5a5040u, 0x5a5a4200u, 0x5450a0a8u,
  0xa5a50000u, 0xa0a05050u, 0x5555a0a0u, 0x5a5a5050u,
  0xaa550000u, 0xaa555500u, 0xaaaa5500u, 0x90909090u,
  0x94949494u, 0xa4a4a4a4u, 0xa9a59450u, 0x2a0a4250u,
  0xa5945040u, 0x0a425054u, 0xa5a5a500u, 0x55a0a0a0u,
  0xa8a85454u, 0x6a6a4040u, 0xa4a45000u, 0x1a1a0500u,
  0x0050a4a4u, 0xaaa59090u, 0x14696914u, 0x69691400u,
  0xa08585a0u, 0xaa821414u, 0x50a4a450u, 0x6a5a0200u,
  0xa9a58000u, 0x5090a0a8u, 0xa8a09050u, 0x24242424u,
  0x00aa5500u, 0x24924924u, 0x24499224u, 0x50a50a50u,
  0x500aa550u, 0xaaaa4444u, 0x66660000u, 0xa5a0a5a0u,
  0x50a050a0u, 0x69286928u, 0x44aaaa44u, 0x66666600u,
  0xaa444444u, 0x54a854a8u, 0x95809580u, 0x96969600u,
  0xa85454a8u, 0x80959580u, 0xaa141414u, 0x96960000u,
  0xaaaa1414u, 0xa05050a0u, 0xa0a5a5a0u, 0x96000000u,
  0x40804080u, 0xa9a8a9a8u, 0xaaaaaa44u, 0x2a4a5254u
);

const candidateFixUpIndex1D = array<vec2<u32>, 128>(
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 8u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 8u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),

  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 6u, 0u), vec2<u32>( 8u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 6u, 0u),
  vec2<u32>( 6u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 6u, 0u), vec2<u32>( 8u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u), vec2<u32>(15u, 0u),

  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>(15u, 8u), vec2<u32>(15u, 3u),
  vec2<u32>( 8u,15u), vec2<u32>( 3u,15u), vec2<u32>(15u, 3u), vec2<u32>(15u, 8u),
  vec2<u32>( 8u,15u), vec2<u32>( 8u,15u), vec2<u32>( 6u,15u), vec2<u32>( 6u,15u),
  vec2<u32>( 6u,15u), vec2<u32>( 5u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u),
  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>( 8u,15u), vec2<u32>(15u, 3u),
  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>( 6u,15u), vec2<u32>(10u, 8u),
  vec2<u32>( 5u, 3u), vec2<u32>( 8u,15u), vec2<u32>( 8u, 6u), vec2<u32>( 6u,10u),
  vec2<u32>( 8u,15u), vec2<u32>( 5u,15u), vec2<u32>(15u,10u), vec2<u32>(15u, 8u),

  vec2<u32>( 8u,15u), vec2<u32>(15u, 3u), vec2<u32>( 3u,15u), vec2<u32>( 5u,10u),
  vec2<u32>( 6u,10u), vec2<u32>(10u, 8u), vec2<u32>( 8u, 9u), vec2<u32>(15u,10u),
  vec2<u32>(15u, 6u), vec2<u32>( 3u,15u), vec2<u32>(15u, 8u), vec2<u32>( 5u,15u),
  vec2<u32>(15u, 3u), vec2<u32>(15u, 6u), vec2<u32>(15u, 6u), vec2<u32>(15u, 8u),
  vec2<u32>( 3u,15u), vec2<u32>(15u, 3u), vec2<u32>( 5u,15u), vec2<u32>( 5u,15u),
  vec2<u32>( 5u,15u), vec2<u32>( 8u,15u), vec2<u32>( 5u,15u), vec2<u32>(10u,15u),
  vec2<u32>( 5u,15u), vec2<u32>(10u,15u), vec2<u32>( 8u,15u), vec2<u32>(13u,15u),
  vec2<u32>(15u, 3u), vec2<u32>(12u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u)
);

const candidateFixUpIndex1DOrdered = array<vec2<u32>, 128>(
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 8u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 8u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),

  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 6u, 0u), vec2<u32>( 8u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>( 8u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>( 2u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 6u, 0u),
  vec2<u32>( 6u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 6u, 0u), vec2<u32>( 8u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u), vec2<u32>(15u, 0u),
  vec2<u32>(15u, 0u), vec2<u32>( 2u, 0u), vec2<u32>( 2u, 0u), vec2<u32>(15u, 0u),

  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>( 8u,15u), vec2<u32>( 3u,15u),
  vec2<u32>( 8u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u,15u), vec2<u32>( 8u,15u),
  vec2<u32>( 8u,15u), vec2<u32>( 8u,15u), vec2<u32>( 6u,15u), vec2<u32>( 6u,15u),
  vec2<u32>( 6u,15u), vec2<u32>( 5u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u),
  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>( 8u,15u), vec2<u32>( 3u,15u),
  vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u), vec2<u32>( 6u,15u), vec2<u32>( 8u,10u),
  vec2<u32>( 3u, 5u), vec2<u32>( 8u,15u), vec2<u32>( 6u, 8u), vec2<u32>( 6u,10u),
  vec2<u32>( 8u,15u), vec2<u32>( 5u,15u), vec2<u32>(10u,15u), vec2<u32>( 8u,15u),

  vec2<u32>( 8u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u,15u), vec2<u32>( 5u,10u),
  vec2<u32>( 6u,10u), vec2<u32>( 8u,10u), vec2<u32>( 8u, 9u), vec2<u32>(10u,15u),
  vec2<u32>( 6u,15u), vec2<u32>( 3u,15u), vec2<u32>( 8u,15u), vec2<u32>( 5u,15u),
  vec2<u32>( 3u,15u), vec2<u32>( 6u,15u), vec2<u32>( 6u,15u), vec2<u32>( 8u,15u),
  vec2<u32>( 3u,15u), vec2<u32>( 3u,15u), vec2<u32>( 5u,15u), vec2<u32>( 5u,15u),
  vec2<u32>( 5u,15u), vec2<u32>( 8u,15u), vec2<u32>( 5u,15u), vec2<u32>(10u,15u),
  vec2<u32>( 5u,15u), vec2<u32>(10u,15u), vec2<u32>( 8u,15u), vec2<u32>(13u,15u),
  vec2<u32>( 3u,15u), vec2<u32>(12u,15u), vec2<u32>( 3u,15u), vec2<u32>( 3u, 8u)
);

const aWeight = array<array<u32, 16>, 3>(
  array<u32, 16>(0u,  4u,  9u, 13u, 17u, 21u, 26u, 30u, 34u, 38u, 43u, 47u, 51u, 55u, 60u, 64u),
  array<u32, 16>(0u,  9u, 18u, 27u, 37u, 46u, 55u, 64u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u),
  array<u32, 16>(0u, 21u, 43u, 64u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u,  0u)
);

const aStep = array<array<u32, 64>, 3>(
  // 4-bit index: 0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64
  array<u32, 64>(
    0u, 0u, 0u, 1u, 1u, 1u, 1u, 2u,
    2u, 2u, 2u, 2u, 3u, 3u, 3u, 3u,
    4u, 4u, 4u, 4u, 5u, 5u, 5u, 5u,
    6u, 6u, 6u, 6u, 6u, 7u, 7u, 7u,
    7u, 8u, 8u, 8u, 8u, 9u, 9u, 9u,
    9u,10u,10u,10u,10u,10u,11u,11u,
   11u,11u,12u,12u,12u,12u,13u,13u,
   13u,13u,14u,14u,14u,14u,15u,15u
  ),
  // 3-bit index: 0, 9, 18, 27, 37, 46, 55, 64
  array<u32, 64>(
    0u,0u,0u,0u,0u,1u,1u,1u,
    1u,1u,1u,1u,1u,1u,2u,2u,
    2u,2u,2u,2u,2u,2u,2u,3u,
    3u,3u,3u,3u,3u,3u,3u,3u,
    3u,4u,4u,4u,4u,4u,4u,4u,
    4u,4u,5u,5u,5u,5u,5u,5u,
    5u,5u,5u,6u,6u,6u,6u,6u,
    6u,6u,6u,6u,7u,7u,7u,7u
  ),
  // 2-bit index: 0, 21, 43, 64
  array<u32, 64>(
    0u,0u,0u,0u,0u,0u,0u,0u,
    0u,0u,0u,1u,1u,1u,1u,1u,
    1u,1u,1u,1u,1u,1u,1u,1u,
    1u,1u,1u,1u,1u,1u,1u,1u,
    1u,2u,2u,2u,2u,2u,2u,2u,
    2u,2u,2u,2u,2u,2u,2u,2u,
    2u,2u,2u,2u,2u,2u,3u,3u,
    3u,3u,3u,3u,3u,3u,3u,3u
  )
);

struct Bc7Params {
  src_offset_x: u32,
  src_offset_y: u32,
  width: u32,
  height: u32,
  num_block_x: u32,
  num_block_y: u32,
  mode_id: u32,
  dst_row_stride_vec4: u32,
  alpha_weight: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct EndpointPair {
  lo: vec4<u32>,
  hi: vec4<u32>,
};
`;

/** Shared MIT DirectXTex BC7 rotation, endpoint quantization, block_package0..7, and step_index helpers.
 * Consumes caller-declared `var<workgroup> shared_temp` containing `endPoint_low_quantized`,
 * `endPoint_high_quantized`, `error` (color index), and `mode` (alpha index). */
export const DIRECTXTEX_BC7_PACK_HELPERS_WGSL = /* wgsl */ `
fn apply_rotation(v: vec4<u32>, rotation: u32) -> vec4<u32> {
  if (rotation == 1u) {
    return vec4<u32>(v.a, v.g, v.b, v.r);
  }
  if (rotation == 2u) {
    return vec4<u32>(v.r, v.a, v.b, v.g);
  }
  if (rotation == 3u) {
    return vec4<u32>(v.r, v.g, v.a, v.b);
  }
  return v;
}

fn quantize_u4(color: vec4<u32>, prec: u32) -> vec4<u32> {
  return (((color << vec4<u32>(8u)) + color) * ((1u << prec) - 1u) + vec4<u32>(32768u)) >> vec4<u32>(16u);
}

fn unquantize_u4(color: vec4<u32>, prec: u32) -> vec4<u32> {
  let shifted = color << vec4<u32>(8u - prec);
  return shifted | (shifted >> vec4<u32>(prec));
}

fn compress_endpoints0(ep: ptr<function, EndpointPair>, p_bits: vec2<u32>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = (quantize_u4((*ep).lo.rgbb, 5u).rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.x);
  (*ep).lo = vec4<u32>(unquantize_u4(vec4<u32>(q0_rgb, 0u), 5u).rgb, 255u);
  q.lo = vec4<u32>(q0_rgb, 255u) << vec4<u32>(3u);

  let q1_rgb = (quantize_u4((*ep).hi.rgbb, 5u).rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.y);
  (*ep).hi = vec4<u32>(unquantize_u4(vec4<u32>(q1_rgb, 0u), 5u).rgb, 255u);
  q.hi = vec4<u32>(q1_rgb, 255u) << vec4<u32>(3u);
  return q;
}

fn compress_endpoints1(ep: ptr<function, EndpointPair>, p_bits: vec2<u32>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = (quantize_u4((*ep).lo.rgbb, 7u).rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.x);
  (*ep).lo = vec4<u32>(unquantize_u4(vec4<u32>(q0_rgb, 0u), 7u).rgb, 255u);
  q.lo = vec4<u32>(q0_rgb, 255u) << vec4<u32>(1u);

  let q1_rgb = (quantize_u4((*ep).hi.rgbb, 7u).rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.y);
  (*ep).hi = vec4<u32>(unquantize_u4(vec4<u32>(q1_rgb, 0u), 7u).rgb, 255u);
  q.hi = vec4<u32>(q1_rgb, 255u) << vec4<u32>(1u);
  return q;
}

fn compress_endpoints2(ep: ptr<function, EndpointPair>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = quantize_u4((*ep).lo.rgbb, 5u).rgb;
  (*ep).lo = vec4<u32>(unquantize_u4(vec4<u32>(q0_rgb, 0u), 5u).rgb, 255u);
  q.lo = vec4<u32>(q0_rgb, 255u) << vec4<u32>(3u);

  let q1_rgb = quantize_u4((*ep).hi.rgbb, 5u).rgb;
  (*ep).hi = vec4<u32>(unquantize_u4(vec4<u32>(q1_rgb, 0u), 5u).rgb, 255u);
  q.hi = vec4<u32>(q1_rgb, 255u) << vec4<u32>(3u);
  return q;
}

fn compress_endpoints3(ep: ptr<function, EndpointPair>, p_bits: vec2<u32>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = ((*ep).lo.rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.x);
  (*ep).lo = vec4<u32>(q0_rgb, 255u);
  q.lo = vec4<u32>(q0_rgb, 255u);

  let q1_rgb = ((*ep).hi.rgb & vec3<u32>(0xfffffffeu)) | vec3<u32>(p_bits.y);
  (*ep).hi = vec4<u32>(q1_rgb, 255u);
  q.hi = vec4<u32>(q1_rgb, 255u);
  return q;
}

fn compress_endpoints4(ep: ptr<function, EndpointPair>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = quantize_u4((*ep).lo.rgbb, 5u).rgb;
  let q0_a = quantize_u4(vec4<u32>((*ep).lo.a), 6u).r;
  (*ep).lo = vec4<u32>(unquantize_u4(vec4<u32>(q0_rgb, 0u), 5u).rgb, unquantize_u4(vec4<u32>(q0_a), 6u).r);
  q.lo = vec4<u32>(q0_rgb << vec3<u32>(3u), q0_a << 2u);

  let q1_rgb = quantize_u4((*ep).hi.rgbb, 5u).rgb;
  let q1_a = quantize_u4(vec4<u32>((*ep).hi.a), 6u).r;
  (*ep).hi = vec4<u32>(unquantize_u4(vec4<u32>(q1_rgb, 0u), 5u).rgb, unquantize_u4(vec4<u32>(q1_a), 6u).r);
  q.hi = vec4<u32>(q1_rgb << vec3<u32>(3u), q1_a << 2u);
  return q;
}

fn compress_endpoints5(ep: ptr<function, EndpointPair>) -> EndpointPair {
  var q: EndpointPair;
  let q0_rgb = quantize_u4((*ep).lo.rgbb, 7u).rgb;
  let q0_a = (*ep).lo.a;
  (*ep).lo = vec4<u32>(unquantize_u4(vec4<u32>(q0_rgb, 0u), 7u).rgb, q0_a);
  q.lo = vec4<u32>(q0_rgb << vec3<u32>(1u), q0_a);

  let q1_rgb = quantize_u4((*ep).hi.rgbb, 7u).rgb;
  let q1_a = (*ep).hi.a;
  (*ep).hi = vec4<u32>(unquantize_u4(vec4<u32>(q1_rgb, 0u), 7u).rgb, q1_a);
  q.hi = vec4<u32>(q1_rgb << vec3<u32>(1u), q1_a);
  return q;
}

fn compress_endpoints6(ep: ptr<function, EndpointPair>, p_bits: vec2<u32>) -> EndpointPair {
  var q: EndpointPair;
  q.lo = ((*ep).lo & vec4<u32>(0xfffffffeu)) | vec4<u32>(p_bits.x);
  (*ep).lo = q.lo;
  q.hi = ((*ep).hi & vec4<u32>(0xfffffffeu)) | vec4<u32>(p_bits.y);
  (*ep).hi = q.hi;
  return q;
}

fn compress_endpoints7(ep: ptr<function, EndpointPair>, p_bits: vec2<u32>) -> EndpointPair {
  var q: EndpointPair;
  let q0 = (quantize_u4((*ep).lo, 6u) & vec4<u32>(0xfffffffeu)) | vec4<u32>(p_bits.x);
  (*ep).lo = unquantize_u4(q0, 6u);
  q.lo = q0 << vec4<u32>(2u);

  let q1 = (quantize_u4((*ep).hi, 6u) & vec4<u32>(0xfffffffeu)) | vec4<u32>(p_bits.y);
  (*ep).hi = unquantize_u4(q1, 6u);
  q.hi = q1 << vec4<u32>(2u);
  return q;
}

fn get_ep_l(thread_base: u32, subset: u32) -> vec4<u32> {
  return shared_temp[thread_base + subset].endPoint_low_quantized;
}

fn get_ep_h(thread_base: u32, subset: u32) -> vec4<u32> {
  return shared_temp[thread_base + subset].endPoint_high_quantized;
}

fn get_ci(thread_base: u32, index: u32) -> u32 {
  return shared_temp[thread_base + index].error;
}

fn get_ai(thread_base: u32, index: u32) -> u32 {
  return shared_temp[thread_base + index].mode;
}

fn block_package0(part_id: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  let l1 = get_ep_l(tb, 1u); let h1 = get_ep_h(tb, 1u);
  let l2 = get_ep_l(tb, 2u); let h2 = get_ep_h(tb, 2u);
  var block = vec4<u32>(0u);
  block.x = 0x01u | ((part_id - 64u) << 1u)
    | ((l0.r & 0xF0u) <<  1u) | ((h0.r & 0xF0u) <<  5u)
    | ((l1.r & 0xF0u) <<  9u) | ((h1.r & 0xF0u) << 13u)
    | ((l2.r & 0xF0u) << 17u) | ((h2.r & 0xF0u) << 21u)
    | ((l0.g & 0xF0u) << 25u);
  block.y = ((l0.g & 0xF0u) >>  7u) | ((h0.g & 0xF0u) >>  3u)
    | ((l1.g & 0xF0u) <<  1u) | ((h1.g & 0xF0u) <<  5u)
    | ((l2.g & 0xF0u) <<  9u) | ((h2.g & 0xF0u) << 13u)
    | ((l0.b & 0xF0u) << 17u) | ((h0.b & 0xF0u) << 21u)
    | ((l1.b & 0xF0u) << 25u);
  block.z = ((l1.b & 0xF0u) >>  7u) | ((h1.b & 0xF0u) >>  3u)
    | ((l2.b & 0xF0u) <<  1u) | ((h2.b & 0xF0u) <<  5u)
    | ((l0.r & 0x08u) << 10u) | ((h0.r & 0x08u) << 11u)
    | ((l1.r & 0x08u) << 12u) | ((h1.r & 0x08u) << 13u)
    | ((l2.r & 0x08u) << 14u) | ((h2.r & 0x08u) << 15u)
    | (get_ci(tb, 0u) << 19u);
  let fix = candidateFixUpIndex1DOrdered[part_id];
  var i = 1u;
  let lim0 = min(fix.x, 4u);
  for (; i <= lim0; i++) {
    block.z |= get_ci(tb, i) << (i * 3u + 18u);
  }
  if (fix.x < 4u) {
    block.z |= get_ci(tb, 4u) << 29u;
    i += 1u;
  } else {
    block.w |= (get_ci(tb, 4u) & 0x04u) >> 2u;
    for (; i <= fix.x; i++) {
      block.w |= get_ci(tb, i) << (i * 3u - 14u);
    }
  }
  for (; i <= fix.y; i++) {
    block.w |= get_ci(tb, i) << (i * 3u - 15u);
  }
  for (; i < 16u; i++) {
    block.w |= get_ci(tb, i) << (i * 3u - 16u);
  }
  return block;
}

fn block_package1(part_id: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  let l1 = get_ep_l(tb, 1u); let h1 = get_ep_h(tb, 1u);
  var block = vec4<u32>(0u);
  block.x = 0x02u | (part_id << 2u)
    | ((l0.r & 0xFCu) <<  6u) | ((h0.r & 0xFCu) << 12u)
    | ((l1.r & 0xFCu) << 18u) | ((h1.r & 0xFCu) << 24u);
  block.y = ((l0.g & 0xFCu) >>  2u) | ((h0.g & 0xFCu) <<  4u)
    | ((l1.g & 0xFCu) << 10u) | ((h1.g & 0xFCu) << 16u)
    | ((l0.b & 0xFCu) << 22u) | ((h0.b & 0xFCu) << 28u);
  block.z = ((h0.b & 0xFCu) >>  4u) | ((l1.b & 0xFCu) <<  2u)
    | ((h1.b & 0xFCu) <<  8u)
    | ((l0.r & 0x02u) << 15u) | ((l1.r & 0x02u) << 16u)
    | (get_ci(tb, 0u) << 18u);
  let fix0 = candidateFixUpIndex1DOrdered[part_id].x;
  if (fix0 == 15u) {
    block.w = (get_ci(tb, 15u) << 30u) | (get_ci(tb, 14u) << 27u) | (get_ci(tb, 13u) << 24u)
      | (get_ci(tb, 12u) << 21u) | (get_ci(tb, 11u) << 18u) | (get_ci(tb, 10u) << 15u)
      | (get_ci(tb, 9u) << 12u) | (get_ci(tb, 8u) << 9u) | (get_ci(tb, 7u) << 6u)
      | (get_ci(tb, 6u) << 3u) | get_ci(tb, 5u);
    block.z |= (get_ci(tb, 4u) << 29u) | (get_ci(tb, 3u) << 26u) | (get_ci(tb, 2u) << 23u)
      | (get_ci(tb, 1u) << 20u) | (get_ci(tb, 0u) << 18u);
  } else if (fix0 == 2u) {
    block.w = (get_ci(tb, 15u) << 29u) | (get_ci(tb, 14u) << 26u) | (get_ci(tb, 13u) << 23u)
      | (get_ci(tb, 12u) << 20u) | (get_ci(tb, 11u) << 17u) | (get_ci(tb, 10u) << 14u)
      | (get_ci(tb, 9u) << 11u) | (get_ci(tb, 8u) << 8u) | (get_ci(tb, 7u) << 5u)
      | (get_ci(tb, 6u) << 2u) | (get_ci(tb, 5u) >> 1u);
    block.z |= (get_ci(tb, 5u) << 31u) | (get_ci(tb, 4u) << 28u) | (get_ci(tb, 3u) << 25u)
      | (get_ci(tb, 2u) << 23u) | (get_ci(tb, 1u) << 20u) | (get_ci(tb, 0u) << 18u);
  } else if (fix0 == 8u) {
    block.w = (get_ci(tb, 15u) << 29u) | (get_ci(tb, 14u) << 26u) | (get_ci(tb, 13u) << 23u)
      | (get_ci(tb, 12u) << 20u) | (get_ci(tb, 11u) << 17u) | (get_ci(tb, 10u) << 14u)
      | (get_ci(tb, 9u) << 11u) | (get_ci(tb, 8u) << 9u) | (get_ci(tb, 7u) << 6u)
      | (get_ci(tb, 6u) << 3u) | get_ci(tb, 5u);
    block.z |= (get_ci(tb, 4u) << 29u) | (get_ci(tb, 3u) << 26u) | (get_ci(tb, 2u) << 23u)
      | (get_ci(tb, 1u) << 20u) | (get_ci(tb, 0u) << 18u);
  } else {
    block.w = (get_ci(tb, 15u) << 29u) | (get_ci(tb, 14u) << 26u) | (get_ci(tb, 13u) << 23u)
      | (get_ci(tb, 12u) << 20u) | (get_ci(tb, 11u) << 17u) | (get_ci(tb, 10u) << 14u)
      | (get_ci(tb, 9u) << 11u) | (get_ci(tb, 8u) << 8u) | (get_ci(tb, 7u) << 5u)
      | (get_ci(tb, 6u) << 3u) | get_ci(tb, 5u);
    block.z |= (get_ci(tb, 4u) << 29u) | (get_ci(tb, 3u) << 26u) | (get_ci(tb, 2u) << 23u)
      | (get_ci(tb, 1u) << 20u) | (get_ci(tb, 0u) << 18u);
  }
  return block;
}

fn block_package2(part_id: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  let l1 = get_ep_l(tb, 1u); let h1 = get_ep_h(tb, 1u);
  let l2 = get_ep_l(tb, 2u); let h2 = get_ep_h(tb, 2u);
  var block = vec4<u32>(0u);
  block.x = 0x04u | ((part_id - 64u) << 3u)
    | ((l0.r & 0xF8u) <<  6u) | ((h0.r & 0xF8u) << 11u)
    | ((l1.r & 0xF8u) << 16u) | ((h1.r & 0xF8u) << 21u)
    | ((l2.r & 0xF8u) << 26u);
  block.y = ((l2.r & 0xF8u) >>  6u) | ((h2.r & 0xF8u) >>  1u)
    | ((l0.g & 0xF8u) <<  4u) | ((h0.g & 0xF8u) <<  9u)
    | ((l1.g & 0xF8u) << 14u) | ((h1.g & 0xF8u) << 19u)
    | ((l2.g & 0xF8u) << 24u);
  block.z = ((h2.g & 0xF8u) >>  3u) | ((l0.b & 0xF8u) <<  2u)
    | ((h0.b & 0xF8u) <<  7u) | ((l1.b & 0xF8u) << 12u)
    | ((h1.b & 0xF8u) << 17u) | ((l2.b & 0xF8u) << 22u)
    | ((h2.b & 0xF8u) << 27u);
  block.w = ((h2.b & 0xF8u) >>  5u) | (get_ci(tb, 0u) << 3u);
  let fix = candidateFixUpIndex1DOrdered[part_id];
  var i = 1u;
  for (; i <= fix.x; i++) {
    block.w |= get_ci(tb, i) << (i * 2u + 2u);
  }
  for (; i <= fix.y; i++) {
    block.w |= get_ci(tb, i) << (i * 2u + 1u);
  }
  for (; i < 16u; i++) {
    block.w |= get_ci(tb, i) << (i * 2u);
  }
  return block;
}

fn block_package3(part_id: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  let l1 = get_ep_l(tb, 1u); let h1 = get_ep_h(tb, 1u);
  var block = vec4<u32>(0u);
  block.x = 0x08u | (part_id << 4u)
    | ((l0.r & 0xFEu) <<  9u) | ((h0.r & 0xFEu) << 16u)
    | ((l1.r & 0xFEu) << 23u) | ((h1.r & 0xFEu) << 30u);
  block.y = ((h1.r & 0xFEu) >>  2u) | ((l0.g & 0xFEu) <<  5u)
    | ((h0.g & 0xFEu) << 12u) | ((l1.g & 0xFEu) << 19u)
    | ((h1.g & 0xFEu) << 26u);
  block.z = ((h1.g & 0xFEu) >>  6u) | ((l0.b & 0xFEu) <<  1u)
    | ((h0.b & 0xFEu) <<  8u) | ((l1.b & 0xFEu) << 15u)
    | ((h1.b & 0xFEu) << 22u)
    | ((l0.r & 0x01u) << 30u) | ((h0.r & 0x01u) << 31u);
  block.w = ((l1.r & 0x01u) <<  0u) | ((h1.r & 0x01u) <<  1u)
    | (get_ci(tb, 0u) << 2u);
  let fix0 = candidateFixUpIndex1DOrdered[part_id].x;
  var i = 1u;
  for (; i <= fix0; i++) {
    block.w |= get_ci(tb, i) << (i * 2u + 1u);
  }
  for (; i < 16u; i++) {
    block.w |= get_ci(tb, i) << (i * 2u);
  }
  return block;
}

fn block_package4(rotation: u32, index_selector: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  var block = vec4<u32>(0u);
  block.x = 0x10u | ((rotation & 3u) << 5u) | ((index_selector & 1u) << 7u)
    | ((l0.r & 0xF8u) <<  5u) | ((h0.r & 0xF8u) << 10u)
    | ((l0.g & 0xF8u) << 15u) | ((h0.g & 0xF8u) << 20u)
    | ((l0.b & 0xF8u) << 25u);
  block.y = ((l0.b & 0xF8u) >>  7u) | ((h0.b & 0xF8u) >>  2u)
    | ((l0.a & 0xFCu) <<  4u) | ((h0.a & 0xFCu) << 10u)
    | ((get_ci(tb, 0u) & 1u) << 18u) | (get_ci(tb, 1u) << 19u) | (get_ci(tb, 2u) << 21u) | (get_ci(tb, 3u) << 23u)
    | (get_ci(tb, 4u) << 25u) | (get_ci(tb, 5u) << 27u) | (get_ci(tb, 6u) << 29u) | (get_ci(tb, 7u) << 31u);
  block.z = (get_ci(tb, 7u) >>  1u) | (get_ci(tb, 8u) <<  1u) | (get_ci(tb, 9u) <<  3u) | (get_ci(tb, 10u) <<  5u)
    | (get_ci(tb, 11u) <<  7u) | (get_ci(tb, 12u) <<  9u) | (get_ci(tb, 13u) << 11u) | (get_ci(tb, 14u) << 13u)
    | (get_ci(tb, 15u) << 15u) | ((get_ai(tb, 0u) & 3u) << 17u) | (get_ai(tb, 1u) << 19u) | (get_ai(tb, 2u) << 22u)
    | (get_ai(tb, 3u) << 25u) | (get_ai(tb, 4u) << 28u) | (get_ai(tb, 5u) << 31u);
  block.w = (get_ai(tb, 5u) >>  1u) | (get_ai(tb, 6u) <<  2u) | (get_ai(tb, 7u) <<  5u) | (get_ai(tb, 8u) <<  8u)
    | (get_ai(tb, 9u) << 11u) | (get_ai(tb, 10u) << 14u) | (get_ai(tb, 11u) << 17u) | (get_ai(tb, 12u) << 20u)
    | (get_ai(tb, 13u) << 23u) | (get_ai(tb, 14u) << 26u) | (get_ai(tb, 15u) << 29u);
  return block;
}

fn block_package5(rotation: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  var block = vec4<u32>(0u);
  block.x = 0x20u | (rotation << 6u)
    | ((l0.r & 0xFEu) <<  7u) | ((h0.r & 0xFEu) << 14u)
    | ((l0.g & 0xFEu) << 21u) | ((h0.g & 0xFEu) << 28u);
  block.y = ((h0.g & 0xFEu) >>  4u) | ((l0.b & 0xFEu) <<  3u)
    | ((h0.b & 0xFEu) << 10u) | (l0.a << 18u) | (h0.a << 26u);
  block.z = (h0.a >>  6u)
    | (get_ci(tb, 0u) <<  2u) | (get_ci(tb, 1u) <<  3u) | (get_ci(tb, 2u) <<  5u) | (get_ci(tb, 3u) <<  7u)
    | (get_ci(tb, 4u) <<  9u) | (get_ci(tb, 5u) << 11u) | (get_ci(tb, 6u) << 13u) | (get_ci(tb, 7u) << 15u)
    | (get_ci(tb, 8u) << 17u) | (get_ci(tb, 9u) << 19u) | (get_ci(tb, 10u) << 21u) | (get_ci(tb, 11u) << 23u)
    | (get_ci(tb, 12u) << 25u) | (get_ci(tb, 13u) << 27u) | (get_ci(tb, 14u) << 29u) | (get_ci(tb, 15u) << 31u);
  block.w = (get_ci(tb, 15u) >> 1u) | (get_ai(tb, 0u) <<  1u) | (get_ai(tb, 1u) <<  2u) | (get_ai(tb, 2u) <<  4u)
    | (get_ai(tb, 3u) <<  6u) | (get_ai(tb, 4u) <<  8u) | (get_ai(tb, 5u) << 10u) | (get_ai(tb, 6u) << 12u)
    | (get_ai(tb, 7u) << 14u) | (get_ai(tb, 8u) << 16u) | (get_ai(tb, 9u) << 18u) | (get_ai(tb, 10u) << 20u)
    | (get_ai(tb, 11u) << 22u) | (get_ai(tb, 12u) << 24u) | (get_ai(tb, 13u) << 26u) | (get_ai(tb, 14u) << 28u)
    | (get_ai(tb, 15u) << 30u);
  return block;
}

fn block_package6(tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  var block = vec4<u32>(0u);
  block.x = 0x40u
    | ((l0.r & 0xFEu) <<  6u) | ((h0.r & 0xFEu) << 13u)
    | ((l0.g & 0xFEu) << 20u) | ((h0.g & 0xFEu) << 27u);
  block.y = ((h0.g & 0xFEu) >>  5u) | ((l0.b & 0xFEu) <<  2u)
    | ((h0.b & 0xFEu) <<  9u) | ((l0.a & 0xFEu) << 16u)
    | ((h0.a & 0xFEu) << 23u) | ((l0.r & 0x01u) << 31u);
  block.z = (h0.r & 0x01u)
    | (get_ci(tb, 0u) <<  1u) | (get_ci(tb, 1u) <<  4u) | (get_ci(tb, 2u) <<  8u) | (get_ci(tb, 3u) << 12u)
    | (get_ci(tb, 4u) << 16u) | (get_ci(tb, 5u) << 20u) | (get_ci(tb, 6u) << 24u) | (get_ci(tb, 7u) << 28u);
  block.w = (get_ci(tb, 8u) <<  0u) | (get_ci(tb, 9u) <<  4u) | (get_ci(tb, 10u) <<  8u) | (get_ci(tb, 11u) << 12u)
    | (get_ci(tb, 12u) << 16u) | (get_ci(tb, 13u) << 20u) | (get_ci(tb, 14u) << 24u) | (get_ci(tb, 15u) << 28u);
  return block;
}

fn block_package7(part_id: u32, tb: u32) -> vec4<u32> {
  let l0 = get_ep_l(tb, 0u); let h0 = get_ep_h(tb, 0u);
  let l1 = get_ep_l(tb, 1u); let h1 = get_ep_h(tb, 1u);
  var block = vec4<u32>(0u);
  block.x = 0x80u | (part_id << 8u)
    | ((l0.r & 0xF8u) << 11u) | ((h0.r & 0xF8u) << 16u)
    | ((l1.r & 0xF8u) << 21u) | ((h1.r & 0xF8u) << 26u);
  block.y = ((h1.r & 0xF8u) >>  6u) | ((l0.g & 0xF8u) >>  1u)
    | ((h0.g & 0xF8u) <<  4u) | ((l1.g & 0xF8u) <<  9u)
    | ((h1.g & 0xF8u) << 14u) | ((l0.b & 0xF8u) << 19u)
    | ((h0.b & 0xF8u) << 24u);
  block.z = ((l1.b & 0xF8u) >>  3u) | ((h1.b & 0xF8u) <<  2u)
    | ((l0.a & 0xF8u) <<  7u) | ((h0.a & 0xF8u) << 12u)
    | ((l1.a & 0xF8u) << 17u) | ((h1.a & 0xF8u) << 22u)
    | ((l0.r & 0x04u) << 28u) | ((h0.r & 0x04u) << 29u);
  block.w = ((l1.r & 0x04u) >>  2u) | ((h1.r & 0x04u) >>  1u)
    | (get_ci(tb, 0u) <<  2u);
  let fix0 = candidateFixUpIndex1DOrdered[part_id].x;
  var i = 1u;
  for (; i <= fix0; i++) {
    block.w |= get_ci(tb, i) << (i * 2u + 1u);
  }
  for (; i < 16u; i++) {
    block.w |= get_ci(tb, i) << (i * 2u);
  }
  return block;
}

fn step_index(prec: u32, dot_val: i32, span_norm_sqr: i32) -> u32 {
  if (span_norm_sqr <= 0 || dot_val <= 0) {
    return 0u;
  }
  if (dot_val < span_norm_sqr) {
    let bucket = min(u32(f32(dot_val) * 63.49999 / f32(span_norm_sqr)), 63u);
    return aStep[prec][bucket];
  }
  return aStep[prec][63u];
}
`;

export const DIRECTXTEX_BC7_WGSL = /* wgsl */ `
${DIRECTXTEX_BC7_TABLES_WGSL}

struct BufferShared {
  pixel: vec4<u32>,
  error: u32,
  mode: u32,
  part_id: u32,
  index_selector: u32,
  rotation: u32,
  endPoint_low: vec4<u32>,
  endPoint_high: vec4<u32>,
  endPoint_low_quantized: vec4<u32>,
  endPoint_high_quantized: vec4<u32>,
};

@group(0) @binding(0) var g_Input: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> g_InBuff: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> g_OutBuff: array<vec4<u32>>;
@group(0) @binding(3) var<uniform> params: Bc7Params;

var<workgroup> shared_temp: array<BufferShared, 64>;

fn load_block_pixel(base_x: u32, base_y: u32, thread_in_block: u32) -> vec4<u32> {
  let max_x = params.src_offset_x + params.width - 1u;
  let max_y = params.src_offset_y + params.height - 1u;
  let px = min(params.src_offset_x + base_x + (thread_in_block & 3u), max_x);
  let py = min(params.src_offset_y + base_y + (thread_in_block >> 2u), max_y);
  let raw = textureLoad(g_Input, vec2<i32>(i32(px), i32(py)), 0);
  var p = vec4<u32>(clamp(round(raw * 255.0), vec4<f32>(0.0), vec4<f32>(255.0)));
  if (params.alpha_weight == 0.0) {
    p.a = 255u;
  }
  return p;
}

fn compute_error(diff: vec4<u32>) -> u32 {
  let rgb_err = diff.r * diff.r + diff.g * diff.g + diff.b * diff.b;
  return u32(f32(rgb_err) + params.alpha_weight * f32(diff.a * diff.a));
}

${DIRECTXTEX_BC7_PACK_HELPERS_WGSL}

// Pass 1: Evaluate modes 4, 5, 6 (1 subset per block). 4 blocks along X per 64-thread workgroup.
// Dispatch: (ceil(num_block_x / 4), num_block_y, 1).
@compute @workgroup_size(64, 1, 1)
fn TryMode456CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let blockInGroup = GI >> 4u;
  let threadBase = blockInGroup << 4u;
  let threadInBlock = GI - threadBase;

  let block_x = groupID.x * 4u + blockInGroup;
  let block_y = groupID.y;
  let in_bounds = block_x < params.num_block_x && block_y < params.num_block_y;
  let safe_bx = min(block_x, params.num_block_x - 1u);
  let safe_by = min(block_y, params.num_block_y - 1u);
  let blockID = safe_by * params.num_block_x + safe_bx;
  let base_x = safe_bx * 4u;
  let base_y = safe_by * 4u;

  let loaded = load_block_pixel(base_x, base_y, threadInBlock);
  shared_temp[GI].pixel = loaded;
  shared_temp[GI].endPoint_low = loaded;
  shared_temp[GI].endPoint_high = loaded;
  workgroupBarrier();

  if (threadInBlock < 8u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 8u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 8u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock < 4u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 4u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 4u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock < 2u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 2u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 2u].endPoint_high);
  }
  workgroupBarrier();
  if (threadInBlock < 1u) {
    shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 1u].endPoint_low);
    shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 1u].endPoint_high);
  }
  workgroupBarrier();

  var endPoint = EndpointPair(shared_temp[threadBase].endPoint_low, shared_temp[threadBase].endPoint_high);
  var error = MAX_UINT;
  var mode = 0u;
  var index_selector = 0u;
  var rotation = 0u;

  var indexPrec = vec2<u32>(2u, 2u);
  if (threadInBlock < 8u) {
    if ((threadInBlock & 1u) == 0u) {
      index_selector = 0u;
      indexPrec = vec2<u32>(2u, 1u);
    } else {
      index_selector = 1u;
      indexPrec = vec2<u32>(1u, 2u);
    }
  }

  if (threadInBlock < 12u) {
    if (threadInBlock < 2u || threadInBlock == 8u) {
      rotation = 0u;
    } else if (threadInBlock < 4u || threadInBlock == 9u) {
      rotation = 1u;
    } else if (threadInBlock < 6u || threadInBlock == 10u) {
      rotation = 2u;
    } else {
      rotation = 3u;
    }
    endPoint.lo = apply_rotation(endPoint.lo, rotation);
    endPoint.hi = apply_rotation(endPoint.hi, rotation);

    if (threadInBlock < 8u) {
      mode = 4u;
      _ = compress_endpoints4(&endPoint);
    } else {
      mode = 5u;
      _ = compress_endpoints5(&endPoint);
    }

    var pixel = apply_rotation(shared_temp[threadBase].pixel, rotation);
    var span = vec4<i32>(endPoint.hi) - vec4<i32>(endPoint.lo);
    let span_norm_sqr = vec2<i32>(dot(span.rgb, span.rgb), span.a * span.a);

    let d0_rgb = vec3<i32>(pixel.rgb) - vec3<i32>(endPoint.lo.rgb);
    let d1_rgb = vec3<i32>(pixel.rgb) - vec3<i32>(endPoint.hi.rgb);
    if (dot(d0_rgb, d0_rgb) > dot(d1_rgb, d1_rgb)) {
      span = vec4<i32>(-span.rgb, span.a);
      let tmp = endPoint.lo.rgb;
      endPoint.lo = vec4<u32>(endPoint.hi.rgb, endPoint.lo.a);
      endPoint.hi = vec4<u32>(tmp, endPoint.hi.a);
    }
    let d0_a = i32(pixel.a) - i32(endPoint.lo.a);
    let d1_a = i32(pixel.a) - i32(endPoint.hi.a);
    if (d0_a * d0_a > d1_a * d1_a) {
      span.a = -span.a;
      let tmp_a = endPoint.lo.a;
      endPoint.lo.a = endPoint.hi.a;
      endPoint.hi.a = tmp_a;
    }

    error = 0u;
    for (var i = 0u; i < 16u; i++) {
      pixel = apply_rotation(shared_temp[threadBase + i].pixel, rotation);
      let dp_rgb = dot(span.rgb, vec3<i32>(pixel.rgb) - vec3<i32>(endPoint.lo.rgb));
      let color_index = step_index(indexPrec.x, dp_rgb, span_norm_sqr.x);
      let dp_a = span.a * (i32(pixel.a) - i32(endPoint.lo.a));
      let alpha_index = step_index(indexPrec.y, dp_a, span_norm_sqr.y);

      let w_rgb = aWeight[indexPrec.x][color_index];
      let w_a = aWeight[indexPrec.y][alpha_index];
      let rec_rgb = ((64u - w_rgb) * endPoint.lo.rgb + w_rgb * endPoint.hi.rgb + vec3<u32>(32u)) >> vec3<u32>(6u);
      let rec_a = ((64u - w_a) * endPoint.lo.a + w_a * endPoint.hi.a + 32u) >> 6u;
      let pixel_r = vec4<u32>(rec_rgb, rec_a);
      let diff = apply_rotation(max(pixel_r, pixel) - min(pixel_r, pixel), rotation);
      error += compute_error(diff);
    }
  } else {
    let p = threadInBlock - 12u;
    _ = compress_endpoints6(&endPoint, vec2<u32>(p & 1u, (p >> 1u) & 1u));

    let pixel0 = shared_temp[threadBase].pixel;
    var span = vec4<i32>(endPoint.hi) - vec4<i32>(endPoint.lo);
    let span_norm_sqr = dot(span, span);
    let dp0 = dot(span, vec4<i32>(pixel0) - vec4<i32>(endPoint.lo));
    if (span_norm_sqr > 0 && dp0 >= 0 && u32(f32(dp0) * 63.49999) > u32(32 * span_norm_sqr)) {
      span = -span;
      let tmp = endPoint.lo;
      endPoint.lo = endPoint.hi;
      endPoint.hi = tmp;
    }

    error = 0u;
    for (var i = 0u; i < 16u; i++) {
      let pixel = shared_temp[threadBase + i].pixel;
      let dp = dot(span, vec4<i32>(pixel) - vec4<i32>(endPoint.lo));
      let color_index = step_index(0u, dp, span_norm_sqr);
      let w = aWeight[0u][color_index];
      let pixel_r = ((64u - w) * endPoint.lo + w * endPoint.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
      let diff = max(pixel_r, pixel) - min(pixel_r, pixel);
      error += compute_error(diff);
    }

    mode = 6u;
    rotation = p;
  }

  shared_temp[GI].error = error;
  shared_temp[GI].mode = mode;
  shared_temp[GI].index_selector = index_selector;
  shared_temp[GI].rotation = rotation;
  workgroupBarrier();

  if (threadInBlock < 8u && shared_temp[GI].error > shared_temp[GI + 8u].error) {
    shared_temp[GI].error = shared_temp[GI + 8u].error;
    shared_temp[GI].mode = shared_temp[GI + 8u].mode;
    shared_temp[GI].index_selector = shared_temp[GI + 8u].index_selector;
    shared_temp[GI].rotation = shared_temp[GI + 8u].rotation;
  }
  workgroupBarrier();
  if (threadInBlock < 4u && shared_temp[GI].error > shared_temp[GI + 4u].error) {
    shared_temp[GI].error = shared_temp[GI + 4u].error;
    shared_temp[GI].mode = shared_temp[GI + 4u].mode;
    shared_temp[GI].index_selector = shared_temp[GI + 4u].index_selector;
    shared_temp[GI].rotation = shared_temp[GI + 4u].rotation;
  }
  workgroupBarrier();
  if (threadInBlock < 2u && shared_temp[GI].error > shared_temp[GI + 2u].error) {
    shared_temp[GI].error = shared_temp[GI + 2u].error;
    shared_temp[GI].mode = shared_temp[GI + 2u].mode;
    shared_temp[GI].index_selector = shared_temp[GI + 2u].index_selector;
    shared_temp[GI].rotation = shared_temp[GI + 2u].rotation;
  }
  workgroupBarrier();
  if (threadInBlock == 0u) {
    if (shared_temp[GI].error > shared_temp[GI + 1u].error) {
      shared_temp[GI].error = shared_temp[GI + 1u].error;
      shared_temp[GI].mode = shared_temp[GI + 1u].mode;
      shared_temp[GI].index_selector = shared_temp[GI + 1u].index_selector;
      shared_temp[GI].rotation = shared_temp[GI + 1u].rotation;
    }
    if (in_bounds) {
      g_OutBuff[blockID] = vec4<u32>(
        shared_temp[GI].error,
        (shared_temp[GI].index_selector << 31u) | shared_temp[GI].mode,
        0u,
        shared_temp[GI].rotation
      );
    }
  }
}

// Pass 2: Evaluate modes 1, 3, or 7 (2 subsets, all 64 part_ids). 1 block per 64-thread workgroup.
// Dispatch: (num_block_x, num_block_y, 1).
@compute @workgroup_size(64, 1, 1)
fn TryMode137CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let block_x = groupID.x;
  let block_y = groupID.y;
  let in_bounds = block_x < params.num_block_x && block_y < params.num_block_y;
  let safe_bx = min(block_x, params.num_block_x - 1u);
  let safe_by = min(block_y, params.num_block_y - 1u);
  let blockID = safe_by * params.num_block_x + safe_bx;
  let base_x = safe_bx * 4u;
  let base_y = safe_by * 4u;

  if (GI < 16u) {
    shared_temp[GI].pixel = load_block_pixel(base_x, base_y, GI);
  }
  workgroupBarrier();

  let part_id = GI;
  var ep0 = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
  var ep1 = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
  let bits = candidateSectionBit[part_id];
  for (var i = 0u; i < 16u; i++) {
    let pixel = shared_temp[i].pixel;
    if (((bits >> i) & 1u) == 1u) {
      ep1.lo = min(ep1.lo, pixel);
      ep1.hi = max(ep1.hi, pixel);
    } else {
      ep0.lo = min(ep0.lo, pixel);
      ep0.hi = max(ep0.hi, pixel);
    }
  }

  let backup0 = ep0;
  let backup1 = ep1;
  let mode_id = params.mode_id;
  let max_p = select(4u, 2u, mode_id == 1u);
  let step_selector = select(2u, 1u, mode_id == 1u);
  let fix1 = candidateFixUpIndex1D[part_id].x;

  var final_p0 = 0u;
  var final_p1 = 0u;
  var best_err0 = MAX_UINT;
  var best_err1 = MAX_UINT;

  for (var p = 0u; p < max_p; p++) {
    ep0 = backup0;
    ep1 = backup1;
    let p_vec = select(vec2<u32>(p & 1u, (p >> 1u) & 1u), vec2<u32>(p), mode_id == 1u);
    if (mode_id == 1u) {
      _ = compress_endpoints1(&ep0, p_vec);
      _ = compress_endpoints1(&ep1, p_vec);
    } else if (mode_id == 3u) {
      _ = compress_endpoints3(&ep0, p_vec);
      _ = compress_endpoints3(&ep1, p_vec);
    } else {
      _ = compress_endpoints7(&ep0, p_vec);
      _ = compress_endpoints7(&ep1, p_vec);
    }

    var span0 = vec4<i32>(ep0.hi) - vec4<i32>(ep0.lo);
    var span1 = vec4<i32>(ep1.hi) - vec4<i32>(ep1.lo);
    if (mode_id != 7u) {
      span0.w = 0;
      span1.w = 0;
    }

    let norm0 = dot(span0, span0);
    let norm1 = dot(span1, span1);

    let dp0 = dot(span0, vec4<i32>(shared_temp[0u].pixel) - vec4<i32>(ep0.lo));
    if (norm0 > 0 && dp0 > 0 && u32(f32(dp0) * 63.49999) > u32(32 * norm0)) {
      span0 = -span0;
      let tmp = ep0.lo; ep0.lo = ep0.hi; ep0.hi = tmp;
    }
    let dp1 = dot(span1, vec4<i32>(shared_temp[fix1].pixel) - vec4<i32>(ep1.lo));
    if (norm1 > 0 && dp1 > 0 && u32(f32(dp1) * 63.49999) > u32(32 * norm1)) {
      span1 = -span1;
      let tmp = ep1.lo; ep1.lo = ep1.hi; ep1.hi = tmp;
    }

    var p_err0 = 0u;
    var p_err1 = 0u;
    for (var i = 0u; i < 16u; i++) {
      let pixel = shared_temp[i].pixel;
      let subset_index = (bits >> i) & 1u;
      var color_index = 0u;
      var pixel_r = vec4<u32>(0u);
      if (subset_index == 1u) {
        let dp = dot(span1, vec4<i32>(pixel) - vec4<i32>(ep1.lo));
        color_index = step_index(step_selector, dp, norm1);
        let w = aWeight[step_selector][color_index];
        pixel_r = ((64u - w) * ep1.lo + w * ep1.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
      } else {
        let dp = dot(span0, vec4<i32>(pixel) - vec4<i32>(ep0.lo));
        color_index = step_index(step_selector, dp, norm0);
        let w = aWeight[step_selector][color_index];
        pixel_r = ((64u - w) * ep0.lo + w * ep0.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
      }
      if (mode_id != 7u) {
        pixel_r.a = 255u;
      }
      let diff = max(pixel_r, pixel) - min(pixel_r, pixel);
      let pe = compute_error(diff);
      if (subset_index == 1u) {
        p_err1 += pe;
      } else {
        p_err0 += pe;
      }
    }

    if (p_err0 < best_err0) {
      best_err0 = p_err0;
      final_p0 = p;
    }
    if (p_err1 < best_err1) {
      best_err1 = p_err1;
      final_p1 = p;
    }
  }

  shared_temp[GI].error = best_err0 + best_err1;
  shared_temp[GI].mode = mode_id;
  shared_temp[GI].part_id = part_id;
  shared_temp[GI].rotation = select((final_p1 << 2u) | final_p0, (final_p1 << 1u) | final_p0, mode_id == 1u);
  workgroupBarrier();

  if (GI < 32u && shared_temp[GI].error > shared_temp[GI + 32u].error) {
    shared_temp[GI].error = shared_temp[GI + 32u].error;
    shared_temp[GI].mode = shared_temp[GI + 32u].mode;
    shared_temp[GI].part_id = shared_temp[GI + 32u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 32u].rotation;
  }
  workgroupBarrier();
  if (GI < 16u && shared_temp[GI].error > shared_temp[GI + 16u].error) {
    shared_temp[GI].error = shared_temp[GI + 16u].error;
    shared_temp[GI].mode = shared_temp[GI + 16u].mode;
    shared_temp[GI].part_id = shared_temp[GI + 16u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 16u].rotation;
  }
  workgroupBarrier();
  if (GI < 8u && shared_temp[GI].error > shared_temp[GI + 8u].error) {
    shared_temp[GI].error = shared_temp[GI + 8u].error;
    shared_temp[GI].mode = shared_temp[GI + 8u].mode;
    shared_temp[GI].part_id = shared_temp[GI + 8u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 8u].rotation;
  }
  workgroupBarrier();
  if (GI < 4u && shared_temp[GI].error > shared_temp[GI + 4u].error) {
    shared_temp[GI].error = shared_temp[GI + 4u].error;
    shared_temp[GI].mode = shared_temp[GI + 4u].mode;
    shared_temp[GI].part_id = shared_temp[GI + 4u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 4u].rotation;
  }
  workgroupBarrier();
  if (GI < 2u && shared_temp[GI].error > shared_temp[GI + 2u].error) {
    shared_temp[GI].error = shared_temp[GI + 2u].error;
    shared_temp[GI].mode = shared_temp[GI + 2u].mode;
    shared_temp[GI].part_id = shared_temp[GI + 2u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 2u].rotation;
  }
  workgroupBarrier();
  if (GI == 0u) {
    if (shared_temp[0u].error > shared_temp[1u].error) {
      shared_temp[0u].error = shared_temp[1u].error;
      shared_temp[0u].mode = shared_temp[1u].mode;
      shared_temp[0u].part_id = shared_temp[1u].part_id;
      shared_temp[0u].rotation = shared_temp[1u].rotation;
    }
    if (in_bounds) {
      let prev = g_InBuff[blockID];
      if (prev.x > shared_temp[0u].error) {
        g_OutBuff[blockID] = vec4<u32>(
          shared_temp[0u].error,
          shared_temp[0u].mode,
          shared_temp[0u].part_id,
          shared_temp[0u].rotation
        );
      } else {
        g_OutBuff[blockID] = prev;
      }
    }
  }
}

// Pass 3: Evaluate modes 0 or 2 (3 subsets, 16 or 64 part_ids). 1 block per 64-thread workgroup.
// Dispatch: (num_block_x, num_block_y, 1).
@compute @workgroup_size(64, 1, 1)
fn TryMode02CS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let block_x = groupID.x;
  let block_y = groupID.y;
  let in_bounds = block_x < params.num_block_x && block_y < params.num_block_y;
  let safe_bx = min(block_x, params.num_block_x - 1u);
  let safe_by = min(block_y, params.num_block_y - 1u);
  let blockID = safe_by * params.num_block_x + safe_bx;
  let base_x = safe_bx * 4u;
  let base_y = safe_by * 4u;

  if (GI < 16u) {
    shared_temp[GI].pixel = load_block_pixel(base_x, base_y, GI);
  }
  workgroupBarrier();

  shared_temp[GI].error = MAX_UINT;
  let mode_id = params.mode_id;
  let num_part_ids = select(64u, 16u, mode_id == 0u);

  if (GI < num_part_ids) {
    let part_id = GI + 64u;
    var ep0 = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
    var ep1 = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
    var ep2 = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
    let bits2 = candidateSectionBit2[GI];
    for (var i = 0u; i < 16u; i++) {
      let pixel = shared_temp[i].pixel;
      let subset_index = (bits2 >> (i * 2u)) & 3u;
      if (subset_index == 2u) {
        ep2.lo = min(ep2.lo, pixel);
        ep2.hi = max(ep2.hi, pixel);
      } else if (subset_index == 1u) {
        ep1.lo = min(ep1.lo, pixel);
        ep1.hi = max(ep1.hi, pixel);
      } else {
        ep0.lo = min(ep0.lo, pixel);
        ep0.hi = max(ep0.hi, pixel);
      }
    }

    let backup0 = ep0;
    let backup1 = ep1;
    let backup2 = ep2;
    let max_p = select(1u, 4u, mode_id == 0u);
    let step_selector = select(2u, 1u, mode_id == 0u);
    let fix = candidateFixUpIndex1D[part_id];

    var final_p0 = 0u;
    var final_p1 = 0u;
    var final_p2 = 0u;
    var best_err0 = MAX_UINT;
    var best_err1 = MAX_UINT;
    var best_err2 = MAX_UINT;

    for (var p = 0u; p < max_p; p++) {
      ep0 = backup0;
      ep1 = backup1;
      ep2 = backup2;
      if (mode_id == 0u) {
        let p_vec = vec2<u32>(p & 1u, (p >> 1u) & 1u);
        _ = compress_endpoints0(&ep0, p_vec);
        _ = compress_endpoints0(&ep1, p_vec);
        _ = compress_endpoints0(&ep2, p_vec);
      } else {
        _ = compress_endpoints2(&ep0);
        _ = compress_endpoints2(&ep1);
        _ = compress_endpoints2(&ep2);
      }

      var span0 = vec4<i32>(vec3<i32>(ep0.hi.rgb) - vec3<i32>(ep0.lo.rgb), 0);
      var span1 = vec4<i32>(vec3<i32>(ep1.hi.rgb) - vec3<i32>(ep1.lo.rgb), 0);
      var span2 = vec4<i32>(vec3<i32>(ep2.hi.rgb) - vec3<i32>(ep2.lo.rgb), 0);
      let norm0 = dot(span0, span0);
      let norm1 = dot(span1, span1);
      let norm2 = dot(span2, span2);

      let dp0 = dot(span0, vec4<i32>(shared_temp[0u].pixel) - vec4<i32>(ep0.lo));
      if (norm0 > 0 && dp0 > 0 && u32(f32(dp0) * 63.49999) > u32(32 * norm0)) {
        span0 = -span0;
        let tmp = ep0.lo; ep0.lo = ep0.hi; ep0.hi = tmp;
      }
      let dp1 = dot(span1, vec4<i32>(shared_temp[fix.x].pixel) - vec4<i32>(ep1.lo));
      if (norm1 > 0 && dp1 > 0 && u32(f32(dp1) * 63.49999) > u32(32 * norm1)) {
        span1 = -span1;
        let tmp = ep1.lo; ep1.lo = ep1.hi; ep1.hi = tmp;
      }
      let dp2 = dot(span2, vec4<i32>(shared_temp[fix.y].pixel) - vec4<i32>(ep2.lo));
      if (norm2 > 0 && dp2 > 0 && u32(f32(dp2) * 63.49999) > u32(32 * norm2)) {
        span2 = -span2;
        let tmp = ep2.lo; ep2.lo = ep2.hi; ep2.hi = tmp;
      }

      var p_err0 = 0u;
      var p_err1 = 0u;
      var p_err2 = 0u;
      for (var i = 0u; i < 16u; i++) {
        let pixel = shared_temp[i].pixel;
        let subset_index = (bits2 >> (i * 2u)) & 3u;
        var pixel_r = vec4<u32>(0u);
        if (subset_index == 2u) {
          let dp = dot(span2, vec4<i32>(pixel) - vec4<i32>(ep2.lo));
          let ci = step_index(step_selector, dp, norm2);
          let w = aWeight[step_selector][ci];
          pixel_r = ((64u - w) * ep2.lo + w * ep2.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
        } else if (subset_index == 1u) {
          let dp = dot(span1, vec4<i32>(pixel) - vec4<i32>(ep1.lo));
          let ci = step_index(step_selector, dp, norm1);
          let w = aWeight[step_selector][ci];
          pixel_r = ((64u - w) * ep1.lo + w * ep1.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
        } else {
          let dp = dot(span0, vec4<i32>(pixel) - vec4<i32>(ep0.lo));
          let ci = step_index(step_selector, dp, norm0);
          let w = aWeight[step_selector][ci];
          pixel_r = ((64u - w) * ep0.lo + w * ep0.hi + vec4<u32>(32u)) >> vec4<u32>(6u);
        }
        pixel_r.a = 255u;
        let diff = max(pixel_r, pixel) - min(pixel_r, pixel);
        let pe = compute_error(diff);
        if (subset_index == 2u) {
          p_err2 += pe;
        } else if (subset_index == 1u) {
          p_err1 += pe;
        } else {
          p_err0 += pe;
        }
      }

      if (p_err0 < best_err0) { best_err0 = p_err0; final_p0 = p; }
      if (p_err1 < best_err1) { best_err1 = p_err1; final_p1 = p; }
      if (p_err2 < best_err2) { best_err2 = p_err2; final_p2 = p; }
    }

    shared_temp[GI].error = best_err0 + best_err1 + best_err2;
    shared_temp[GI].part_id = part_id;
    shared_temp[GI].rotation = (final_p2 << 4u) | (final_p1 << 2u) | final_p0;
  }
  workgroupBarrier();

  if (GI < 32u && shared_temp[GI].error > shared_temp[GI + 32u].error) {
    shared_temp[GI].error = shared_temp[GI + 32u].error;
    shared_temp[GI].part_id = shared_temp[GI + 32u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 32u].rotation;
  }
  workgroupBarrier();
  if (GI < 16u && shared_temp[GI].error > shared_temp[GI + 16u].error) {
    shared_temp[GI].error = shared_temp[GI + 16u].error;
    shared_temp[GI].part_id = shared_temp[GI + 16u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 16u].rotation;
  }
  workgroupBarrier();
  if (GI < 8u && shared_temp[GI].error > shared_temp[GI + 8u].error) {
    shared_temp[GI].error = shared_temp[GI + 8u].error;
    shared_temp[GI].part_id = shared_temp[GI + 8u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 8u].rotation;
  }
  workgroupBarrier();
  if (GI < 4u && shared_temp[GI].error > shared_temp[GI + 4u].error) {
    shared_temp[GI].error = shared_temp[GI + 4u].error;
    shared_temp[GI].part_id = shared_temp[GI + 4u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 4u].rotation;
  }
  workgroupBarrier();
  if (GI < 2u && shared_temp[GI].error > shared_temp[GI + 2u].error) {
    shared_temp[GI].error = shared_temp[GI + 2u].error;
    shared_temp[GI].part_id = shared_temp[GI + 2u].part_id;
    shared_temp[GI].rotation = shared_temp[GI + 2u].rotation;
  }
  workgroupBarrier();
  if (GI == 0u) {
    if (shared_temp[0u].error > shared_temp[1u].error) {
      shared_temp[0u].error = shared_temp[1u].error;
      shared_temp[0u].part_id = shared_temp[1u].part_id;
      shared_temp[0u].rotation = shared_temp[1u].rotation;
    }
    if (in_bounds) {
      let prev = g_InBuff[blockID];
      if (prev.x > shared_temp[0u].error) {
        g_OutBuff[blockID] = vec4<u32>(
          shared_temp[0u].error,
          mode_id,
          shared_temp[0u].part_id,
          shared_temp[0u].rotation
        );
      } else {
        g_OutBuff[blockID] = prev;
      }
    }
  }
}

// Pass 4: Pack winning BC7 mode / part_id / rotation / P-bits into 128-bit BC7 block.
// 4 blocks along X per 64-thread workgroup. Dispatch: (ceil(num_block_x / 4), num_block_y, 1).
@compute @workgroup_size(64, 1, 1)
fn EncodeBlockCS(
  @builtin(local_invocation_index) GI: u32,
  @builtin(workgroup_id) groupID: vec3<u32>
) {
  let blockInGroup = GI >> 4u;
  let threadBase = blockInGroup << 4u;
  let threadInBlock = GI - threadBase;

  let block_x = groupID.x * 4u + blockInGroup;
  let block_y = groupID.y;
  let in_bounds = block_x < params.num_block_x && block_y < params.num_block_y;
  let safe_bx = min(block_x, params.num_block_x - 1u);
  let safe_by = min(block_y, params.num_block_y - 1u);
  let safeBlockID = safe_by * params.num_block_x + safe_bx;
  let base_x = safe_bx * 4u;
  let base_y = safe_by * 4u;

  let best = g_InBuff[safeBlockID];
  let mode = best.y & 0x7fffffffu;
  let part_id = best.z;
  let index_selector = (best.y >> 31u) & 1u;
  let rotation = best.w;

  var loaded = load_block_pixel(base_x, base_y, threadInBlock);
  if (mode == 4u || mode == 5u) {
    loaded = apply_rotation(loaded, rotation);
  }
  shared_temp[GI].pixel = loaded;
  workgroupBarrier();

  let bits = candidateSectionBit[min(part_id, 63u)];
  let bits2 = candidateSectionBit2[select(0u, min(part_id - 64u, 63u), part_id >= 64u)];

  var ep = EndpointPair(vec4<u32>(MAX_UINT), vec4<u32>(MIN_UINT));
  var ep_quantized = EndpointPair(vec4<u32>(0u), vec4<u32>(0u));

  for (var ii = 2i; ii >= 0i; ii--) {
    var sub_lo = vec4<u32>(MAX_UINT);
    var sub_hi = vec4<u32>(MIN_UINT);
    let pixel = shared_temp[GI].pixel;
    let subset_index = (bits >> threadInBlock) & 1u;
    let subset_index2 = (bits2 >> (threadInBlock * 2u)) & 3u;

    if (ii == 0i) {
      if (mode == 0u || mode == 2u) {
        if (subset_index2 == 0u) { sub_lo = pixel; sub_hi = pixel; }
      } else if (mode == 1u || mode == 3u || mode == 7u) {
        if (subset_index == 0u) { sub_lo = pixel; sub_hi = pixel; }
      } else {
        sub_lo = pixel; sub_hi = pixel;
      }
    } else if (ii == 1i) {
      if (mode == 0u || mode == 2u) {
        if (subset_index2 == 1u) { sub_lo = pixel; sub_hi = pixel; }
      } else if (mode == 1u || mode == 3u || mode == 7u) {
        if (subset_index == 1u) { sub_lo = pixel; sub_hi = pixel; }
      }
    } else {
      if ((mode == 0u || mode == 2u) && subset_index2 == 2u) {
        sub_lo = pixel; sub_hi = pixel;
      }
    }

    shared_temp[GI].endPoint_low = sub_lo;
    shared_temp[GI].endPoint_high = sub_hi;
    workgroupBarrier();

    if (threadInBlock < 8u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 8u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 8u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock < 4u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 4u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 4u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock < 2u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 2u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 2u].endPoint_high);
    }
    workgroupBarrier();
    if (threadInBlock == 0u) {
      shared_temp[GI].endPoint_low = min(shared_temp[GI].endPoint_low, shared_temp[GI + 1u].endPoint_low);
      shared_temp[GI].endPoint_high = max(shared_temp[GI].endPoint_high, shared_temp[GI + 1u].endPoint_high);
    }
    workgroupBarrier();

    if (ii == i32(threadInBlock)) {
      ep.lo = shared_temp[threadBase].endPoint_low;
      ep.hi = shared_temp[threadBase].endPoint_high;
    }
  }

  if (threadInBlock < 3u) {
    let p_bits = select(
      vec2<u32>((rotation >> (threadInBlock * 2u)) & 1u, (rotation >> (threadInBlock * 2u + 1u)) & 1u),
      vec2<u32>((rotation >> threadInBlock) & 1u),
      mode == 1u
    );

    if (mode == 0u) {
      ep_quantized = compress_endpoints0(&ep, p_bits);
    } else if (mode == 1u) {
      ep_quantized = compress_endpoints1(&ep, p_bits);
    } else if (mode == 2u) {
      ep_quantized = compress_endpoints2(&ep);
    } else if (mode == 3u) {
      ep_quantized = compress_endpoints3(&ep, p_bits);
    } else if (mode == 4u) {
      ep_quantized = compress_endpoints4(&ep);
    } else if (mode == 5u) {
      ep_quantized = compress_endpoints5(&ep);
    } else if (mode == 6u) {
      ep_quantized = compress_endpoints6(&ep, p_bits);
    } else {
      ep_quantized = compress_endpoints7(&ep, p_bits);
    }

    var span = vec4<i32>(ep.hi) - vec4<i32>(ep.lo);
    if (mode < 4u) {
      span.w = 0;
    }

    if (mode == 4u || mode == 5u) {
      if (threadInBlock == 0u) {
        let span_norm_sqr = vec2<i32>(dot(span.rgb, span.rgb), span.a * span.a);
        let p0 = shared_temp[threadBase].pixel;
        let dp = vec2<i32>(
          dot(span.rgb, vec3<i32>(p0.rgb) - vec3<i32>(ep.lo.rgb)),
          span.a * (i32(p0.a) - i32(ep.lo.a))
        );
        if (span_norm_sqr.x > 0 && dp.x > 0 && u32(f32(dp.x) * 63.49999) > u32(32 * span_norm_sqr.x)) {
          let t0 = ep.lo.rgb;
          ep.lo = vec4<u32>(ep.hi.rgb, ep.lo.a);
          ep.hi = vec4<u32>(t0, ep.hi.a);
          let q0 = ep_quantized.lo.rgb;
          ep_quantized.lo = vec4<u32>(ep_quantized.hi.rgb, ep_quantized.lo.a);
          ep_quantized.hi = vec4<u32>(q0, ep_quantized.hi.a);
        }
        if (span_norm_sqr.y > 0 && dp.y > 0 && u32(f32(dp.y) * 63.49999) > u32(32 * span_norm_sqr.y)) {
          let t0 = ep.lo.a; ep.lo.a = ep.hi.a; ep.hi.a = t0;
          let q0 = ep_quantized.lo.a; ep_quantized.lo.a = ep_quantized.hi.a; ep_quantized.hi.a = q0;
        }
      }
    } else {
      var fix_p = 0u;
      if (threadInBlock == 1u) {
        fix_p = candidateFixUpIndex1D[part_id].x;
      } else if (threadInBlock == 2u) {
        fix_p = candidateFixUpIndex1D[part_id].y;
      }
      let span_norm_sqr = dot(span, span);
      let dp = dot(span, vec4<i32>(shared_temp[threadBase + fix_p].pixel) - vec4<i32>(ep.lo));
      if (span_norm_sqr > 0 && dp > 0 && u32(f32(dp) * 63.49999) > u32(32 * span_norm_sqr)) {
        let t0 = ep.lo; ep.lo = ep.hi; ep.hi = t0;
        let q0 = ep_quantized.lo; ep_quantized.lo = ep_quantized.hi; ep_quantized.hi = q0;
      }
    }

    shared_temp[GI].endPoint_low = ep.lo;
    shared_temp[GI].endPoint_high = ep.hi;
    shared_temp[GI].endPoint_low_quantized = ep_quantized.lo;
    shared_temp[GI].endPoint_high_quantized = ep_quantized.hi;
  }
  workgroupBarrier();

  var color_index = 0u;
  var alpha_index = 0u;
  var indexPrec = vec2<u32>(2u, 2u);
  if (mode == 0u || mode == 1u) {
    indexPrec = vec2<u32>(1u, 1u);
  } else if (mode == 6u) {
    indexPrec = vec2<u32>(0u, 0u);
  } else if (mode == 4u) {
    indexPrec = select(vec2<u32>(1u, 2u), vec2<u32>(2u, 1u), index_selector == 0u);
  }

  var subset_index = 0u;
  if (mode == 0u || mode == 2u) {
    subset_index = (bits2 >> (threadInBlock * 2u)) & 3u;
  } else if (mode == 1u || mode == 3u || mode == 7u) {
    subset_index = (bits >> threadInBlock) & 1u;
  }

  let sub_lo = shared_temp[threadBase + subset_index].endPoint_low;
  let sub_hi = shared_temp[threadBase + subset_index].endPoint_high;
  var span = vec4<i32>(sub_hi) - vec4<i32>(sub_lo);
  if (mode < 4u) {
    span.w = 0;
  }
  let cur_pixel = shared_temp[GI].pixel;

  if (mode == 4u || mode == 5u) {
    let norm_rgb = dot(span.rgb, span.rgb);
    let norm_a = span.a * span.a;
    let dp_rgb = dot(span.rgb, vec3<i32>(cur_pixel.rgb) - vec3<i32>(sub_lo.rgb));
    color_index = step_index(indexPrec.x, dp_rgb, norm_rgb);
    let dp_a = span.a * (i32(cur_pixel.a) - i32(sub_lo.a));
    alpha_index = step_index(indexPrec.y, dp_a, norm_a);
    if (index_selector != 0u) {
      let tmp = color_index;
      color_index = alpha_index;
      alpha_index = tmp;
    }
  } else {
    let norm_all = dot(span, span);
    let dp_all = dot(span, vec4<i32>(cur_pixel) - vec4<i32>(sub_lo));
    color_index = step_index(indexPrec.x, dp_all, norm_all);
  }

  shared_temp[GI].error = color_index;
  shared_temp[GI].mode = alpha_index;
  workgroupBarrier();

  if (threadInBlock == 0u && in_bounds) {
    var block = vec4<u32>(0u);
    if (mode == 0u) {
      block = block_package0(part_id, threadBase);
    } else if (mode == 1u) {
      block = block_package1(part_id, threadBase);
    } else if (mode == 2u) {
      block = block_package2(part_id, threadBase);
    } else if (mode == 3u) {
      block = block_package3(part_id, threadBase);
    } else if (mode == 4u) {
      block = block_package4(rotation, index_selector, threadBase);
    } else if (mode == 5u) {
      block = block_package5(rotation, threadBase);
    } else if (mode == 6u) {
      block = block_package6(threadBase);
    } else {
      block = block_package7(part_id, threadBase);
    }
    let out_idx = safe_by * params.dst_row_stride_vec4 + safe_bx;
    g_OutBuff[out_idx] = block;
  }
}
`;
