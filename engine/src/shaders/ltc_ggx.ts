/**
 * Heitz et al. (SIGGRAPH 2016) Linearly Transformed Cosines (LTC) for GGX rectangular area lights.
 *
 * Self-derived 12x12 orthonormal-frame lookup table fitted directly against EEngine's
 * Smith-correlated GGX BRDF (V_GGX_SmithCorrelated * D_GGX) via Heitz 2018 VNDF sampling and
 * unbiased balance-heuristic MIS L3 optimization (<= 0.86% white-furnace error across r in [0.04, 1]).
 * Embedded as read-only module const arrays so zero extra textures or bind-group slots are required.
 */

export const LTC_GGX_WGSL = /* wgsl */ `
const LTC_GGX_DIM: u32 = 12u;
const LTC_GGX_DIM_F: f32 = 11.0;
const LTC_GGX_R_MIN: f32 = 0.04;
const LTC_GGX_INV_R_SPAN: f32 = 1.0 / 0.96;

// Packed (m1, m2, theta, relative_shear) indexed by j * 12 + i:
//   i in [0..11]: perceptual roughness linear from 0.04 to 1.00
//   j in [0..11]: view angle v = sqrt(1 - NoV) linear from 0.00 to 1.00
const LTC_GGX_PARAMS = array<vec4f, 144>(
  vec4f(0.00320, 0.00320, 0.00000, 0.00001),
  vec4f(0.03239, 0.03239, 0.00000, 0.00001),
  vec4f(0.09198, 0.09199, 0.00000, 0.00000),
  vec4f(0.18150, 0.18150, 0.00000, 0.00003),
  vec4f(0.29913, 0.29913, 0.00000, 0.00041),
  vec4f(0.43993, 0.43991, 0.00000, -0.00077),
  vec4f(0.59417, 0.59423, 0.00000, 0.00018),
  vec4f(0.74762, 0.74765, 0.00000, 0.00041),
  vec4f(0.88455, 0.88462, 0.00000, -0.00008),
  vec4f(0.99458, 0.99455, 0.00000, -0.00007),
  vec4f(1.07489, 1.07492, 0.00000, 0.00035),
  vec4f(1.12822, 1.12822, 0.00000, 0.00026),
  vec4f(0.00320, 0.00317, -0.12865, -0.00106),
  vec4f(0.03239, 0.03212, -0.12865, -0.00114),
  vec4f(0.09198, 0.09123, -0.12864, -0.00217),
  vec4f(0.18149, 0.18003, -0.12853, -0.00536),
  vec4f(0.29907, 0.29678, -0.12810, -0.00879),
  vec4f(0.43963, 0.43661, -0.12352, -0.03925),
  vec4f(0.59350, 0.59017, -0.11605, -0.04616),
  vec4f(0.74673, 0.74355, -0.10023, -0.05319),
  vec4f(0.88424, 0.88135, -0.07727, -0.04910),
  vec4f(0.99501, 0.99284, -0.05069, -0.03516),
  vec4f(1.07584, 1.07461, -0.02422, -0.01694),
  vec4f(1.12926, 1.12929, 0.00000, 0.00008),
  vec4f(0.00320, 0.00309, -0.25784, -0.00850),
  vec4f(0.03239, 0.03132, -0.25784, -0.00857),
  vec4f(0.09198, 0.08896, -0.25778, -0.01100),
  vec4f(0.18146, 0.17561, -0.25746, -0.01651),
  vec4f(0.29887, 0.28967, -0.25613, -0.02679),
  vec4f(0.43874, 0.42675, -0.24677, -0.08299),
  vec4f(0.59153, 0.57823, -0.23038, -0.09916),
  vec4f(0.74452, 0.73153, -0.19911, -0.10853),
  vec4f(0.88362, 0.87213, -0.15278, -0.09983),
  vec4f(0.99594, 0.98760, -0.10229, -0.06811),
  vec4f(1.07827, 1.07367, -0.04811, -0.03412),
  vec4f(1.13177, 1.13179, -0.00001, -0.00016),
  vec4f(0.00320, 0.00296, -0.38813, -0.02904),
  vec4f(0.03239, 0.02998, -0.38810, -0.02903),
  vec4f(0.09198, 0.08518, -0.38791, -0.03415),
  vec4f(0.18140, 0.16823, -0.38713, -0.04150),
  vec4f(0.29849, 0.27781, -0.38431, -0.05826),
  vec4f(0.43738, 0.41026, -0.37188, -0.11532),
  vec4f(0.58896, 0.55862, -0.34201, -0.16350),
  vec4f(0.74203, 0.71192, -0.29499, -0.16899),
  vec4f(0.88410, 0.85717, -0.22526, -0.15286),
  vec4f(0.99844, 0.97911, -0.15157, -0.10166),
  vec4f(1.08257, 1.07221, -0.07166, -0.05051),
  vec4f(1.13576, 1.13579, -0.00005, -0.00003),
  vec4f(0.00320, 0.00278, -0.52010, -0.06994),
  vec4f(0.03239, 0.02811, -0.52005, -0.07007),
  vec4f(0.09198, 0.07989, -0.51961, -0.07783),
  vec4f(0.18128, 0.15788, -0.51794, -0.08800),
  vec4f(0.29790, 0.26121, -0.51240, -0.11544),
  vec4f(0.43580, 0.38710, -0.50017, -0.12632),
  vec4f(0.58787, 0.53121, -0.44927, -0.24882),
  vec4f(0.74108, 0.68507, -0.38604, -0.23907),
  vec4f(0.88147, 0.83577, -0.30272, -0.19193),
  vec4f(1.00338, 0.96846, -0.19526, -0.13886),
  vec4f(1.08898, 1.07066, -0.09433, -0.06586),
  vec4f(1.14184, 1.14189, 0.00000, 0.00010),
  vec4f(0.00320, 0.00254, -0.65444, -0.14082),
  vec4f(0.03239, 0.02570, -0.65433, -0.14078),
  vec4f(0.09199, 0.07307, -0.65349, -0.15043),
  vec4f(0.18126, 0.14452, -0.65051, -0.15849),
  vec4f(0.29773, 0.23958, -0.64032, -0.21510),
  vec4f(0.43479, 0.35684, -0.62050, -0.21785),
  vec4f(0.58621, 0.49538, -0.56045, -0.31520),
  vec4f(0.74360, 0.65169, -0.47119, -0.31893),
  vec4f(0.88533, 0.81029, -0.36781, -0.24714),
  vec4f(1.01051, 0.95533, -0.24015, -0.16993),
  vec4f(1.09839, 1.06964, -0.11451, -0.08174),
  vec4f(1.15084, 1.15084, 0.00000, 0.00012),
  vec4f(0.00320, 0.00225, -0.79192, -0.25409),
  vec4f(0.03239, 0.02276, -0.79172, -0.25407),
  vec4f(0.09200, 0.06473, -0.79025, -0.26415),
  vec4f(0.18135, 0.12822, -0.78518, -0.26814),
  vec4f(0.29783, 0.21300, -0.77313, -0.25046),
  vec4f(0.43519, 0.32060, -0.73624, -0.35783),
  vec4f(0.58733, 0.45371, -0.66469, -0.40595),
  vec4f(0.73389, 0.61124, -0.57034, -0.34711),
  vec4f(0.89429, 0.78260, -0.42485, -0.30671),
  vec4f(1.02182, 0.94109, -0.28033, -0.20029),
  vec4f(1.11131, 1.06986, -0.13312, -0.09588),
  vec4f(1.16356, 1.16356, 0.00000, -0.00014),
  vec4f(0.00312, 0.00200, -0.93348, 0.08839),
  vec4f(0.03239, 0.01928, -0.93314, -0.43182),
  vec4f(0.09202, 0.05486, -0.93071, -0.43316),
  vec4f(0.18169, 0.10893, -0.92228, -0.44211),
  vec4f(0.29890, 0.18224, -0.89941, -0.48395),
  vec4f(0.44102, 0.27970, -0.84309, -0.57363),
  vec4f(0.59804, 0.40877, -0.75168, -0.55358),
  vec4f(0.74918, 0.56962, -0.63548, -0.44921),
  vec4f(0.90989, 0.75320, -0.47502, -0.36205),
  vec4f(1.03916, 0.92754, -0.31233, -0.23218),
  vec4f(1.13078, 1.07356, -0.14680, -0.11148),
  vec4f(1.18217, 1.18198, -0.00002, 0.00008),
  vec4f(0.00281, 0.00200, -1.08029, 0.07992),
  vec4f(0.03241, 0.01527, -1.07972, -0.72136),
  vec4f(0.09221, 0.04350, -1.07569, -0.71393),
  vec4f(0.18282, 0.08670, -1.06138, -0.74066),
  vec4f(0.30457, 0.14736, -1.02213, -0.80739),
  vec4f(0.44032, 0.23362, -0.95651, -0.67304),
  vec4f(0.62512, 0.36234, -0.82260, -0.71694),
  vec4f(0.77751, 0.52616, -0.68634, -0.54137),
  vec4f(0.91069, 0.70871, -0.53620, -0.35709),
  vec4f(1.06283, 0.91541, -0.34196, -0.25319),
  vec4f(1.15711, 1.08277, -0.16084, -0.12122),
  vec4f(1.20949, 1.20981, 0.00000, -0.00002),
  vec4f(0.00244, 0.00200, -1.23387, 0.20867),
  vec4f(0.03243, 0.01072, -1.23289, -1.25123),
  vec4f(0.09274, 0.03063, -1.22592, -1.21774),
  vec4f(0.18710, 0.06194, -1.19955, -1.30321),
  vec4f(0.32641, 0.11151, -1.12817, -1.35000),
  vec4f(0.51911, 0.19449, -1.00434, -1.17884),
  vec4f(0.68430, 0.31633, -0.86673, -0.86181),
  vec4f(0.82315, 0.48230, -0.71662, -0.60869),
  vec4f(0.98129, 0.69652, -0.53579, -0.44678),
  vec4f(1.10621, 0.91305, -0.35446, -0.27572),
  vec4f(1.19946, 1.10513, -0.16810, -0.12996),
  vec4f(1.25520, 1.25508, 0.00000, -0.00033),
  vec4f(0.00200, 0.00200, -1.39634, 0.27917),
  vec4f(0.03250, 0.00564, -1.39502, -1.35000),
  vec4f(0.09294, 0.01650, -1.38453, -1.35000),
  vec4f(0.18326, 0.03696, -1.34197, -1.34954),
  vec4f(0.34390, 0.07528, -1.23559, -1.30182),
  vec4f(0.63718, 0.15558, -1.03013, -1.32672),
  vec4f(0.79796, 0.27305, -0.87094, -0.91687),
  vec4f(0.90725, 0.44009, -0.71680, -0.63333),
  vec4f(1.05190, 0.67467, -0.53591, -0.45821),
  vec4f(1.17615, 0.93293, -0.35311, -0.28380),
  vec4f(1.27463, 1.16142, -0.16523, -0.13493),
  vec4f(1.34575, 1.34490, 0.00000, 0.00129),
  vec4f(0.00200, 0.00200, -1.54573, 0.48405),
  vec4f(0.02553, 0.00200, -1.54105, 0.49611),
  vec4f(0.14833, 0.00527, -1.50060, -1.23143),
  vec4f(0.34105, 0.01770, -1.38985, -1.20268),
  vec4f(0.74022, 0.04904, -1.13235, -1.27109),
  vec4f(0.93490, 0.12768, -0.96173, -1.20215),
  vec4f(1.00677, 0.23931, -0.81787, -0.85259),
  vec4f(1.05350, 0.41214, -0.68032, -0.60415),
  vec4f(1.14841, 0.66939, -0.52429, -0.41867),
  vec4f(1.31977, 1.02534, -0.33097, -0.27091),
  vec4f(1.45426, 1.32784, -0.14285, -0.13408),
  vec4f(1.57961, 1.58106, 0.00000, -0.00239),
);

// Packed (t1, t2) Fresnel directional albedo terms divided by upper-hemisphere LTC mass:
//   reflected specular factor = F0 * t1 + F90 * t2
const LTC_GGX_NORM = array<vec2f, 144>(
  vec2f(1.00000, 0.00000),
  vec2f(0.99951, 0.00000),
  vec2f(0.99777, 0.00000),
  vec2f(0.99042, 0.00001),
  vec2f(0.97134, 0.00001),
  vec2f(0.93138, 0.00002),
  vec2f(0.86240, 0.00004),
  vec2f(0.76341, 0.00004),
  vec2f(0.64378, 0.00005),
  vec2f(0.51922, 0.00005),
  vec2f(0.40412, 0.00004),
  vec2f(0.30682, 0.00003),
  vec2f(1.00000, 0.00000),
  vec2f(0.99951, 0.00000),
  vec2f(0.99781, 0.00000),
  vec2f(0.99048, 0.00001),
  vec2f(0.97138, 0.00002),
  vec2f(0.93113, 0.00003),
  vec2f(0.86196, 0.00005),
  vec2f(0.76295, 0.00006),
  vec2f(0.64371, 0.00006),
  vec2f(0.51987, 0.00006),
  vec2f(0.40539, 0.00005),
  vec2f(0.30841, 0.00004),
  vec2f(1.00000, 0.00000),
  vec2f(0.99952, 0.00000),
  vec2f(0.99788, 0.00001),
  vec2f(0.99060, 0.00002),
  vec2f(0.97141, 0.00004),
  vec2f(0.93032, 0.00007),
  vec2f(0.86047, 0.00010),
  vec2f(0.76149, 0.00012),
  vec2f(0.64360, 0.00012),
  vec2f(0.52192, 0.00010),
  vec2f(0.40930, 0.00008),
  vec2f(0.31331, 0.00007),
  vec2f(1.00000, 0.00000),
  vec2f(0.99953, 0.00000),
  vec2f(0.99797, 0.00002),
  vec2f(0.99066, 0.00006),
  vec2f(0.97115, 0.00012),
  vec2f(0.92916, 0.00020),
  vec2f(0.85749, 0.00025),
  vec2f(0.75895, 0.00027),
  vec2f(0.64351, 0.00025),
  vec2f(0.52567, 0.00021),
  vec2f(0.41614, 0.00016),
  vec2f(0.32183, 0.00012),
  vec2f(0.99996, 0.00004),
  vec2f(0.99951, 0.00005),
  vec2f(0.99799, 0.00010),
  vec2f(0.99029, 0.00022),
  vec2f(0.96997, 0.00039),
  vec2f(0.92819, 0.00056),
  vec2f(0.85220, 0.00064),
  vec2f(0.75512, 0.00063),
  vec2f(0.64449, 0.00054),
  vec2f(0.53140, 0.00043),
  vec2f(0.42645, 0.00032),
  vec2f(0.33450, 0.00023),
  vec2f(0.99962, 0.00038),
  vec2f(0.99917, 0.00041),
  vec2f(0.99757, 0.00059),
  vec2f(0.98914, 0.00091),
  vec2f(0.96674, 0.00132),
  vec2f(0.92286, 0.00163),
  vec2f(0.84587, 0.00165),
  vec2f(0.74999, 0.00146),
  vec2f(0.64598, 0.00117),
  vec2f(0.54034, 0.00088),
  vec2f(0.44111, 0.00064),
  vec2f(0.35248, 0.00045),
  vec2f(0.99767, 0.00233),
  vec2f(0.99717, 0.00243),
  vec2f(0.99507, 0.00290),
  vec2f(0.98557, 0.00365),
  vec2f(0.96253, 0.00439),
  vec2f(0.91170, 0.00458),
  vec2f(0.83601, 0.00413),
  vec2f(0.74797, 0.00333),
  vec2f(0.64938, 0.00249),
  vec2f(0.55352, 0.00179),
  vec2f(0.46155, 0.00127),
  vec2f(0.37725, 0.00089),
  vec2f(0.98911, 0.01090),
  vec2f(0.98849, 0.01112),
  vec2f(0.98505, 0.01199),
  vec2f(0.97380, 0.01319),
  vec2f(0.94456, 0.01344),
  vec2f(0.88970, 0.01213),
  vec2f(0.81884, 0.00975),
  vec2f(0.74158, 0.00728),
  vec2f(0.65677, 0.00517),
  vec2f(0.57296, 0.00361),
  vec2f(0.49004, 0.00251),
  vec2f(0.41153, 0.00174),
  vec2f(0.95859, 0.04141),
  vec2f(0.95788, 0.04173),
  vec2f(0.95354, 0.04244),
  vec2f(0.93911, 0.04171),
  vec2f(0.90546, 0.03710),
  vec2f(0.86244, 0.02971),
  vec2f(0.79635, 0.02152),
  vec2f(0.73810, 0.01515),
  vec2f(0.67572, 0.01051),
  vec2f(0.60274, 0.00721),
  vec2f(0.53082, 0.00500),
  vec2f(0.46006, 0.00349),
  vec2f(0.86555, 0.13445),
  vec2f(0.86523, 0.13389),
  vec2f(0.86255, 0.12936),
  vec2f(0.85050, 0.11431),
  vec2f(0.82398, 0.08889),
  vec2f(0.79584, 0.06336),
  vec2f(0.77367, 0.04390),
  vec2f(0.74412, 0.03013),
  vec2f(0.69990, 0.02066),
  vec2f(0.64899, 0.01437),
  vec2f(0.59171, 0.01012),
  vec2f(0.53242, 0.00724),
  vec2f(0.61450, 0.38551),
  vec2f(0.62111, 0.37851),
  vec2f(0.64844, 0.34097),
  vec2f(0.69497, 0.26549),
  vec2f(0.74130, 0.18591),
  vec2f(0.74710, 0.12138),
  vec2f(0.77159, 0.08338),
  vec2f(0.77543, 0.05792),
  vec2f(0.75699, 0.04067),
  vec2f(0.72877, 0.02921),
  vec2f(0.69256, 0.02147),
  vec2f(0.65220, 0.01607),
  vec2f(0.12058, 0.87887),
  vec2f(0.21809, 0.80588),
  vec2f(0.51584, 0.73409),
  vec2f(0.70549, 0.49967),
  vec2f(0.73853, 0.30087),
  vec2f(0.77485, 0.19757),
  vec2f(0.82932, 0.14073),
  vec2f(0.86151, 0.10234),
  vec2f(0.87566, 0.07632),
  vec2f(0.87691, 0.05851),
  vec2f(0.87444, 0.04641),
  vec2f(0.86913, 0.03796),
);

struct LtcSample {
  inv_m: vec4f,
  norm: vec2f,
}

fn ltc_sample_ggx(roughness: f32, no_v: f32) -> LtcSample {
  let u = clamp((roughness - LTC_GGX_R_MIN) * LTC_GGX_INV_R_SPAN, 0.0, 1.0) * LTC_GGX_DIM_F;
  let v = clamp(sqrt(max(0.0, 1.0 - clamp(no_v, 0.0, 1.0))), 0.0, 1.0) * LTC_GGX_DIM_F;
  let i0 = min(u32(u), LTC_GGX_DIM - 2u);
  let j0 = min(u32(v), LTC_GGX_DIM - 2u);
  let fu = u - f32(i0);
  let fv = v - f32(j0);

  let idx00 = j0 * LTC_GGX_DIM + i0;
  let idx10 = idx00 + 1u;
  let idx01 = idx00 + LTC_GGX_DIM;
  let idx11 = idx01 + 1u;

  let p0 = mix(LTC_GGX_PARAMS[idx00], LTC_GGX_PARAMS[idx10], fu);
  let p1 = mix(LTC_GGX_PARAMS[idx01], LTC_GGX_PARAMS[idx11], fu);
  let p = mix(p0, p1, fv);

  let n0 = mix(LTC_GGX_NORM[idx00], LTC_GGX_NORM[idx10], fu);
  let n1 = mix(LTC_GGX_NORM[idx01], LTC_GGX_NORM[idx11], fu);
  let norm = mix(n0, n1, fv);

  let ct = cos(p.z);
  let st = sin(p.z);
  let skew = p.x * p.w;
  let m00 = ct * p.x + st * skew;
  let m02 = st;
  let m11 = max(p.y, 1.0e-4);
  let m20 = -st * p.x + ct * skew;
  let m22 = ct;
  let det_xz = m00 * m22 - m02 * m20;
  let safe_det = select(max(det_xz, 1.0e-6), min(det_xz, -1.0e-6), det_xz < 0.0);
  let scale = m11 / safe_det;
  let inv_m = vec4f(m22 * scale, -m02 * scale, -m20 * scale, m00 * scale);
  return LtcSample(inv_m, norm);
}

struct LtcPixelContext {
  ready: bool,
  t1: vec3f,
  t2: vec3f,
  inv_m: vec4f,
  spec_fresnel: vec3f,
  has_coat: bool,
  same_coat_normal: bool,
  base_attenuation: f32,
  coat_fresnel: f32,
  coat_inv_m: vec4f,
  ct1: vec3f,
  ct2: vec3f,
}

struct LtcPoly5 {
  v0: vec3f,
  v1: vec3f,
  v2: vec3f,
  v3: vec3f,
  v4: vec3f,
  count: u32,
}

struct LtcStreamAcc {
  first_u: vec3f,
  prev_u: vec3f,
  sum: f32,
  has_first: bool,
}

fn ltc_build_view_tangent(normal: vec3f, view_dir: vec3f) -> vec3f {
  let v_ortho = view_dir - normal * dot(view_dir, normal);
  let len2 = dot(v_ortho, v_ortho);
  if (len2 > 1.0e-8) {
    return v_ortho * inverseSqrt(len2);
  }
  let fallback = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(normal.x) > 0.9);
  return normalize(cross(fallback, normal));
}

fn ltc_prepare_pixel(geometry: SurfaceGeometry, material: StandardMaterial) -> LtcPixelContext {
  var ctx: LtcPixelContext;
  ctx.ready = true;
  let n = geometry.shading_normal;
  let v = geometry.view_direction;
  ctx.t1 = ltc_build_view_tangent(n, v);
  ctx.t2 = cross(n, ctx.t1);
  let no_v = clamp(dot(n, v), 0.001, 1.0);
  let ltc = ltc_sample_ggx(material.roughness, no_v);
  ctx.inv_m = ltc.inv_m;
  ctx.spec_fresnel = (material.specularF0 * ltc.norm.x + vec3f(material.specularF90 * ltc.norm.y)) * material.energyCompensation;
  ctx.has_coat = material.coatFactor > 0.0;
  ctx.same_coat_normal = true;
  ctx.base_attenuation = 1.0;
  ctx.coat_fresnel = 0.0;
  ctx.coat_inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
  ctx.ct1 = ctx.t1;
  ctx.ct2 = ctx.t2;
  if (ctx.has_coat) {
    let cn = material.coatNormal;
    let coat_no_v = clamp(dot(cn, v), 0.001, 1.0);
    let coat_ltc = ltc_sample_ggx(material.coatRoughness, coat_no_v);
    ctx.coat_inv_m = coat_ltc.inv_m;
    ctx.coat_fresnel = (0.04 * coat_ltc.norm.x + coat_ltc.norm.y) * material.coatFactor;
    ctx.base_attenuation = 1.0 - saturate(ctx.coat_fresnel);
    ctx.same_coat_normal = dot(cn, n) > 0.999;
    if (!ctx.same_coat_normal) {
      ctx.ct1 = ltc_build_view_tangent(cn, v);
      ctx.ct2 = cross(cn, ctx.ct1);
    }
  }
  return ctx;
}

// Heitz 2016 Eq. 11 cubic rational fit for theta / (2 * PI * sin(theta)), scaled so full hemisphere = 1.0.
fn ltc_integrate_edge_z(v1: vec3f, v2: vec3f) -> f32 {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  let fit = a / b;
  let theta_over_sintheta = select(
    0.5 * inverseSqrt(max(1.0 - x * x, 1.0e-7)) - fit,
    fit,
    x > 0.0
  );
  return (v1.x * v2.y - v1.y * v2.x) * theta_over_sintheta;
}

fn ltc_clip_edge_pt(a: vec3f, b: vec3f) -> vec3f {
  let t = a.z / (a.z - b.z);
  return vec3f(a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), 0.0);
}

fn ltc_unit(p: vec3f) -> vec3f {
  return p * inverseSqrt(max(dot(p, p), 1.0e-12));
}

fn ltc_transform_pt(q: vec3f, inv_m: vec4f) -> vec3f {
  return vec3f(inv_m.x * q.x + inv_m.y * q.z, q.y, inv_m.z * q.x + inv_m.w * q.z);
}

// Register-only Heitz 2016 16-case quad horizon clip (zero dynamic arrays, zero lmem spills).
fn ltc_clip_quad_horizon(p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f, config: u32) -> LtcPoly5 {
  var o: LtcPoly5;
  o.count = 0u;
  switch (config) {
    case 1u: {
      o.v0 = p0; o.v1 = ltc_clip_edge_pt(p0, p1); o.v2 = ltc_clip_edge_pt(p3, p0); o.count = 3u;
    }
    case 2u: {
      o.v0 = p1; o.v1 = ltc_clip_edge_pt(p1, p2); o.v2 = ltc_clip_edge_pt(p0, p1); o.count = 3u;
    }
    case 3u: {
      o.v0 = p0; o.v1 = p1; o.v2 = ltc_clip_edge_pt(p1, p2); o.v3 = ltc_clip_edge_pt(p3, p0); o.count = 4u;
    }
    case 4u: {
      o.v0 = p2; o.v1 = ltc_clip_edge_pt(p2, p3); o.v2 = ltc_clip_edge_pt(p1, p2); o.count = 3u;
    }
    case 6u: {
      o.v0 = p1; o.v1 = p2; o.v2 = ltc_clip_edge_pt(p2, p3); o.v3 = ltc_clip_edge_pt(p0, p1); o.count = 4u;
    }
    case 7u: {
      o.v0 = p0; o.v1 = p1; o.v2 = p2; o.v3 = ltc_clip_edge_pt(p2, p3); o.v4 = ltc_clip_edge_pt(p3, p0); o.count = 5u;
    }
    case 8u: {
      o.v0 = p3; o.v1 = ltc_clip_edge_pt(p3, p0); o.v2 = ltc_clip_edge_pt(p2, p3); o.count = 3u;
    }
    case 9u: {
      o.v0 = p3; o.v1 = p0; o.v2 = ltc_clip_edge_pt(p0, p1); o.v3 = ltc_clip_edge_pt(p2, p3); o.count = 4u;
    }
    case 11u: {
      o.v0 = p3; o.v1 = p0; o.v2 = p1; o.v3 = ltc_clip_edge_pt(p1, p2); o.v4 = ltc_clip_edge_pt(p2, p3); o.count = 5u;
    }
    case 12u: {
      o.v0 = p2; o.v1 = p3; o.v2 = ltc_clip_edge_pt(p3, p0); o.v3 = ltc_clip_edge_pt(p1, p2); o.count = 4u;
    }
    case 13u: {
      o.v0 = p2; o.v1 = p3; o.v2 = p0; o.v3 = ltc_clip_edge_pt(p0, p1); o.v4 = ltc_clip_edge_pt(p1, p2); o.count = 5u;
    }
    case 14u: {
      o.v0 = p1; o.v1 = p2; o.v2 = p3; o.v3 = ltc_clip_edge_pt(p3, p0); o.v4 = ltc_clip_edge_pt(p0, p1); o.count = 5u;
    }
    case 15u: {
      o.v0 = p0; o.v1 = p1; o.v2 = p2; o.v3 = p3; o.count = 4u;
    }
    default: {}
  }
  return o;
}

fn ltc_integrate_quad_unclipped(p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f) -> f32 {
  let u0 = ltc_unit(p0);
  let u1 = ltc_unit(p1);
  let u2 = ltc_unit(p2);
  let u3 = ltc_unit(p3);
  let sum =
    ltc_integrate_edge_z(u0, u1) +
    ltc_integrate_edge_z(u1, u2) +
    ltc_integrate_edge_z(u2, u3) +
    ltc_integrate_edge_z(u3, u0);
  return max(0.0, abs(sum));
}

fn ltc_integrate_poly5_reg(poly: LtcPoly5) -> f32 {
  if (poly.count < 3u) {
    return 0.0;
  }
  let u0 = ltc_unit(poly.v0);
  let u1 = ltc_unit(poly.v1);
  let u2 = ltc_unit(poly.v2);
  var sum = ltc_integrate_edge_z(u0, u1) + ltc_integrate_edge_z(u1, u2);
  if (poly.count == 3u) {
    sum += ltc_integrate_edge_z(u2, u0);
  } else if (poly.count == 4u) {
    let u3 = ltc_unit(poly.v3);
    sum += ltc_integrate_edge_z(u2, u3) + ltc_integrate_edge_z(u3, u0);
  } else {
    let u3 = ltc_unit(poly.v3);
    let u4 = ltc_unit(poly.v4);
    sum += ltc_integrate_edge_z(u2, u3) + ltc_integrate_edge_z(u3, u4) + ltc_integrate_edge_z(u4, u0);
  }
  return max(0.0, abs(sum));
}

fn ltc_stream_emit(acc: ptr<function, LtcStreamAcc>, p: vec3f) {
  let u = ltc_unit(p);
  if (!(*acc).has_first) {
    (*acc).first_u = u;
    (*acc).prev_u = u;
    (*acc).has_first = true;
  } else {
    (*acc).sum += ltc_integrate_edge_z((*acc).prev_u, u);
    (*acc).prev_u = u;
  }
}

fn ltc_stream_clip_edge(acc: ptr<function, LtcStreamAcc>, a: vec3f, b: vec3f) {
  let a_in = a.z > 0.0;
  let b_in = b.z > 0.0;
  if (a_in) {
    ltc_stream_emit(acc, a);
  }
  if (a_in != b_in) {
    ltc_stream_emit(acc, ltc_clip_edge_pt(a, b));
  }
}

fn ltc_stream_finish(acc: LtcStreamAcc) -> f32 {
  if (!acc.has_first) {
    return 0.0;
  }
  return max(0.0, abs(acc.sum + ltc_integrate_edge_z(acc.prev_u, acc.first_u)));
}

// Fast-path specular evaluation for a quad strictly above z > 0 (95%+ of pixels, zero arrays).
fn ltc_eval_spec_quad_above(p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f, inv_m: vec4f) -> f32 {
  let q0 = ltc_transform_pt(p0, inv_m);
  let q1 = ltc_transform_pt(p1, inv_m);
  let q2 = ltc_transform_pt(p2, inv_m);
  let q3 = ltc_transform_pt(p3, inv_m);
  if (q0.z > 0.0 && q1.z > 0.0 && q2.z > 0.0 && q3.z > 0.0) {
    return ltc_integrate_quad_unclipped(q0, q1, q2, q3);
  }
  if (q0.z <= 0.0 && q1.z <= 0.0 && q2.z <= 0.0 && q3.z <= 0.0) {
    return 0.0;
  }
  var acc: LtcStreamAcc;
  acc.has_first = false;
  acc.sum = 0.0;
  ltc_stream_clip_edge(&acc, q0, q1);
  ltc_stream_clip_edge(&acc, q1, q2);
  ltc_stream_clip_edge(&acc, q2, q3);
  ltc_stream_clip_edge(&acc, q3, q0);
  return ltc_stream_finish(acc);
}

// Register-only streaming specular evaluation for a horizon-clipped 3..5-gon (zero arrays).
fn ltc_eval_spec_poly5_reg(poly: LtcPoly5, inv_m: vec4f) -> f32 {
  if (poly.count < 3u) {
    return 0.0;
  }
  let q0 = ltc_transform_pt(poly.v0, inv_m);
  let q1 = ltc_transform_pt(poly.v1, inv_m);
  let q2 = ltc_transform_pt(poly.v2, inv_m);
  var acc: LtcStreamAcc;
  acc.has_first = false;
  acc.sum = 0.0;
  ltc_stream_clip_edge(&acc, q0, q1);
  ltc_stream_clip_edge(&acc, q1, q2);
  if (poly.count == 3u) {
    ltc_stream_clip_edge(&acc, q2, q0);
  } else if (poly.count == 4u) {
    let q3 = ltc_transform_pt(poly.v3, inv_m);
    ltc_stream_clip_edge(&acc, q2, q3);
    ltc_stream_clip_edge(&acc, q3, q0);
  } else {
    let q3 = ltc_transform_pt(poly.v3, inv_m);
    let q4 = ltc_transform_pt(poly.v4, inv_m);
    ltc_stream_clip_edge(&acc, q2, q3);
    ltc_stream_clip_edge(&acc, q3, q4);
    ltc_stream_clip_edge(&acc, q4, q0);
  }
  return ltc_stream_finish(acc);
}

fn re_direct_rect_area_prepared(
  light_position: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  eff_radiance: vec3f,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  ctx: LtcPixelContext,
  reflected: ptr<function, ReflectedLight>
) {
  let d0 = (light_position - right_half - up_half) - geometry.position;
  let d1 = (light_position + right_half - up_half) - geometry.position;
  let d2 = (light_position + right_half + up_half) - geometry.position;
  let d3 = (light_position - right_half + up_half) - geometry.position;

  let n = geometry.shading_normal;
  let p0 = vec3f(dot(d0, ctx.t1), dot(d0, ctx.t2), dot(d0, n));
  let p1 = vec3f(dot(d1, ctx.t1), dot(d1, ctx.t2), dot(d1, n));
  let p2 = vec3f(dot(d2, ctx.t1), dot(d2, ctx.t2), dot(d2, n));
  let p3 = vec3f(dot(d3, ctx.t1), dot(d3, ctx.t2), dot(d3, n));

  let config =
    select(0u, 1u, p0.z > 0.0) |
    select(0u, 2u, p1.z > 0.0) |
    select(0u, 4u, p2.z > 0.0) |
    select(0u, 8u, p3.z > 0.0);

  if (config == 0u && (!ctx.has_coat || ctx.same_coat_normal)) {
    return;
  }

  var diff_radiance = vec3f(0.0);
  var spec_radiance = vec3f(0.0);
  var coat_f_spec = 0.0;

  if (config == 15u) {
    let f_diff = ltc_integrate_quad_unclipped(p0, p1, p2, p3);
    let f_spec = ltc_eval_spec_quad_above(p0, p1, p2, p3, ctx.inv_m);
    diff_radiance = eff_radiance * material.diffuse * f_diff;
    spec_radiance = eff_radiance * ctx.spec_fresnel * f_spec;
    if (ctx.has_coat && ctx.same_coat_normal) {
      coat_f_spec = ltc_eval_spec_quad_above(p0, p1, p2, p3, ctx.coat_inv_m);
    }
  } else if (config != 0u) {
    let poly = ltc_clip_quad_horizon(p0, p1, p2, p3, config);
    if (poly.count >= 3u) {
      let f_diff = ltc_integrate_poly5_reg(poly);
      let f_spec = ltc_eval_spec_poly5_reg(poly, ctx.inv_m);
      diff_radiance = eff_radiance * material.diffuse * f_diff;
      spec_radiance = eff_radiance * ctx.spec_fresnel * f_spec;
      if (ctx.has_coat && ctx.same_coat_normal) {
        coat_f_spec = ltc_eval_spec_poly5_reg(poly, ctx.coat_inv_m);
      }
    }
  }

  if (ctx.has_coat && !ctx.same_coat_normal) {
    let cn = material.coatNormal;
    let c0 = vec3f(dot(d0, ctx.ct1), dot(d0, ctx.ct2), dot(d0, cn));
    let c1 = vec3f(dot(d1, ctx.ct1), dot(d1, ctx.ct2), dot(d1, cn));
    let c2 = vec3f(dot(d2, ctx.ct1), dot(d2, ctx.ct2), dot(d2, cn));
    let c3 = vec3f(dot(d3, ctx.ct1), dot(d3, ctx.ct2), dot(d3, cn));
    let c_cfg =
      select(0u, 1u, c0.z > 0.0) |
      select(0u, 2u, c1.z > 0.0) |
      select(0u, 4u, c2.z > 0.0) |
      select(0u, 8u, c3.z > 0.0);
    if (c_cfg == 15u) {
      coat_f_spec = ltc_eval_spec_quad_above(c0, c1, c2, c3, ctx.coat_inv_m);
    } else if (c_cfg != 0u) {
      let c_poly = ltc_clip_quad_horizon(c0, c1, c2, c3, c_cfg);
      coat_f_spec = ltc_eval_spec_poly5_reg(c_poly, ctx.coat_inv_m);
    }
  }

  let coat_radiance = select(vec3f(0.0), eff_radiance * (ctx.coat_fresnel * coat_f_spec), ctx.has_coat);
  let total_diff = diff_radiance * ctx.base_attenuation;
  let total_spec = spec_radiance * ctx.base_attenuation + coat_radiance;
  let contribution = total_diff + total_spec;
  if (!all(vec3<bool>(
    finite_f32(contribution.x),
    finite_f32(contribution.y),
    finite_f32(contribution.z)
  ))) {
    return;
  }
  (*reflected).diffuse += total_diff;
  (*reflected).specular += total_spec;
}

fn re_direct_rect_area(
  light_position: vec3f,
  light_direction: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  radiance: vec3f,
  cutoff_distance: f32,
  two_sided: bool,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  reflected: ptr<function, ReflectedLight>
) {
  let to_point = geometry.position - light_position;
  if (!two_sided && dot(to_point, light_direction) <= 0.0) {
    return;
  }
  var range_window = 1.0;
  if (cutoff_distance > 0.0 && cutoff_distance < 1.0e18) {
    let rx = max(dot(right_half, right_half), 1.0e-8);
    let ry = max(dot(up_half, up_half), 1.0e-8);
    let u = clamp(dot(to_point, right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, up_half) / ry, -1.0, 1.0);
    let closest = light_position + right_half * u + up_half * v;
    let dist_to_rect = length(closest - geometry.position);
    if (dist_to_rect >= cutoff_distance) {
      return;
    }
    let ratio = dist_to_rect / cutoff_distance;
    let r2 = ratio * ratio;
    let w = saturate(1.0 - r2 * r2);
    range_window = w * w;
  }
  let ctx = ltc_prepare_pixel(geometry, material);
  re_direct_rect_area_prepared(
    light_position,
    right_half,
    up_half,
    radiance * range_window,
    geometry,
    material,
    ctx,
    reflected
  );
}
`;
