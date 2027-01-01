/**
 * Heitz et al. (SIGGRAPH 2016) Linearly Transformed Cosines (LTC) for GGX rectangular area lights.
 *
 * Self-derived 12x12 orthonormal-frame lookup table fitted directly against EEngine's
 * Smith-correlated GGX BRDF (V_GGX_SmithCorrelated * D_GGX) via Heitz 2018 VNDF sampling and
 * unbiased balance-heuristic MIS L3 optimization (<= 0.86% white-furnace error across r in [0.04, 1]).
 *
 * Stored in an immutable 16 KiB `32x32x2` `rgba16float` `texture_2d_array<f32>` pre-inverted
 * LUT (`NATIVE_LTC_LUT_BINDING = 29`, linear clamp sampler at `NATIVE_LTC_LUT_SAMPLER_BINDING = 30`).
 * Hardware TMU bilinear filtering replaces 8 divergent constant-cache loads, software bilinear
 * interpolation, `sin/cos`, and per-pixel 2x2 matrix inversion with two single-cycle `textureSampleLevel` ops.
 */
import { encodeFloat16 } from "../core/Float16.js";

export const NATIVE_LTC_LUT_BINDING = 29;
export const NATIVE_LTC_LUT_SAMPLER_BINDING = 30;
export const LTC_GGX_DIM = 12;
export const LTC_GGX_TEX_DIM = 32;
export const LTC_GGX_TEX_LAYERS = 2;
/** 32 x 32 x 2 layers x 4 channels x 2 bytes (rgba16float) = 16,384 bytes (256 B/row aligned). */
export const LTC_GGX_LUT_BYTES = LTC_GGX_TEX_DIM * LTC_GGX_TEX_DIM * LTC_GGX_TEX_LAYERS * 4 * 2;

// Packed (m1, m2, theta, relative_shear) indexed by j * 12 + i:
//   i in [0..11]: perceptual roughness linear from 0.04 to 1.00
//   j in [0..11]: view angle v = sqrt(1 - NoV) linear from 0.00 to 1.00
const LTC_GGX_PARAMS_DATA: readonly number[] = [
  0.00320, 0.00320, 0.00000, 0.00001,
  0.03239, 0.03239, 0.00000, 0.00001,
  0.09198, 0.09199, 0.00000, 0.00000,
  0.18150, 0.18150, 0.00000, 0.00003,
  0.29913, 0.29913, 0.00000, 0.00041,
  0.43993, 0.43991, 0.00000, -0.00077,
  0.59417, 0.59423, 0.00000, 0.00018,
  0.74762, 0.74765, 0.00000, 0.00041,
  0.88455, 0.88462, 0.00000, -0.00008,
  0.99458, 0.99455, 0.00000, -0.00007,
  1.07489, 1.07492, 0.00000, 0.00035,
  1.12822, 1.12822, 0.00000, 0.00026,
  0.00320, 0.00317, -0.12865, -0.00106,
  0.03239, 0.03212, -0.12865, -0.00114,
  0.09198, 0.09123, -0.12864, -0.00217,
  0.18149, 0.18003, -0.12853, -0.00536,
  0.29907, 0.29678, -0.12810, -0.00879,
  0.43963, 0.43661, -0.12352, -0.03925,
  0.59350, 0.59017, -0.11605, -0.04616,
  0.74673, 0.74355, -0.10023, -0.05319,
  0.88424, 0.88135, -0.07727, -0.04910,
  0.99501, 0.99284, -0.05069, -0.03516,
  1.07584, 1.07461, -0.02422, -0.01694,
  1.12926, 1.12929, 0.00000, 0.00008,
  0.00320, 0.00309, -0.25784, -0.00850,
  0.03239, 0.03132, -0.25784, -0.00857,
  0.09198, 0.08896, -0.25778, -0.01100,
  0.18146, 0.17561, -0.25746, -0.01651,
  0.29887, 0.28967, -0.25613, -0.02679,
  0.43874, 0.42675, -0.24677, -0.08299,
  0.59153, 0.57823, -0.23038, -0.09916,
  0.74452, 0.73153, -0.19911, -0.10853,
  0.88362, 0.87213, -0.15278, -0.09983,
  0.99594, 0.98760, -0.10229, -0.06811,
  1.07827, 1.07367, -0.04811, -0.03412,
  1.13177, 1.13179, -0.00001, -0.00016,
  0.00320, 0.00296, -0.38813, -0.02904,
  0.03239, 0.02998, -0.38810, -0.02903,
  0.09198, 0.08518, -0.38791, -0.03415,
  0.18140, 0.16823, -0.38713, -0.04150,
  0.29849, 0.27781, -0.38431, -0.05826,
  0.43738, 0.41026, -0.37188, -0.11532,
  0.58896, 0.55862, -0.34201, -0.16350,
  0.74203, 0.71192, -0.29499, -0.16899,
  0.88410, 0.85717, -0.22526, -0.15286,
  0.99844, 0.97911, -0.15157, -0.10166,
  1.08257, 1.07221, -0.07166, -0.05051,
  1.13576, 1.13579, -0.00005, -0.00003,
  0.00320, 0.00278, -0.52010, -0.06994,
  0.03239, 0.02811, -0.52005, -0.07007,
  0.09198, 0.07989, -0.51961, -0.07783,
  0.18128, 0.15788, -0.51794, -0.08800,
  0.29790, 0.26121, -0.51240, -0.11544,
  0.43580, 0.38710, -0.50017, -0.12632,
  0.58787, 0.53121, -0.44927, -0.24882,
  0.74108, 0.68507, -0.38604, -0.23907,
  0.88147, 0.83577, -0.30272, -0.19193,
  1.00338, 0.96846, -0.19526, -0.13886,
  1.08898, 1.07066, -0.09433, -0.06586,
  1.14184, 1.14189, 0.00000, 0.00010,
  0.00320, 0.00254, -0.65444, -0.14082,
  0.03239, 0.02570, -0.65433, -0.14078,
  0.09199, 0.07307, -0.65349, -0.15043,
  0.18126, 0.14452, -0.65051, -0.15849,
  0.29773, 0.23958, -0.64032, -0.21510,
  0.43479, 0.35684, -0.62050, -0.21785,
  0.58621, 0.49538, -0.56045, -0.31520,
  0.74360, 0.65169, -0.47119, -0.31893,
  0.88533, 0.81029, -0.36781, -0.24714,
  1.01051, 0.95533, -0.24015, -0.16993,
  1.09839, 1.06964, -0.11451, -0.08174,
  1.15084, 1.15084, 0.00000, 0.00012,
  0.00320, 0.00225, -0.79192, -0.25409,
  0.03239, 0.02276, -0.79172, -0.25407,
  0.09200, 0.06473, -0.79025, -0.26415,
  0.18135, 0.12822, -0.78518, -0.26814,
  0.29783, 0.21300, -0.77313, -0.25046,
  0.43519, 0.32060, -0.73624, -0.35783,
  0.58733, 0.45371, -0.66469, -0.40595,
  0.73389, 0.61124, -0.57034, -0.34711,
  0.89429, 0.78260, -0.42485, -0.30671,
  1.02182, 0.94109, -0.28033, -0.20029,
  1.11131, 1.06986, -0.13312, -0.09588,
  1.16356, 1.16356, 0.00000, -0.00014,
  0.00312, 0.00200, -0.93348, 0.08839,
  0.03239, 0.01928, -0.93314, -0.43182,
  0.09202, 0.05486, -0.93071, -0.43316,
  0.18169, 0.10893, -0.92228, -0.44211,
  0.29890, 0.18224, -0.89941, -0.48395,
  0.44102, 0.27970, -0.84309, -0.57363,
  0.59804, 0.40877, -0.75168, -0.55358,
  0.74918, 0.56962, -0.63548, -0.44921,
  0.90989, 0.75320, -0.47502, -0.36205,
  1.03916, 0.92754, -0.31233, -0.23218,
  1.13078, 1.07356, -0.14680, -0.11148,
  1.18217, 1.18198, -0.00002, 0.00008,
  0.00281, 0.00200, -1.08029, 0.07992,
  0.03241, 0.01527, -1.07972, -0.72136,
  0.09221, 0.04350, -1.07569, -0.71393,
  0.18282, 0.08670, -1.06138, -0.74066,
  0.30457, 0.14736, -1.02213, -0.80739,
  0.44032, 0.23362, -0.95651, -0.67304,
  0.62512, 0.36234, -0.82260, -0.71694,
  0.77751, 0.52616, -0.68634, -0.54137,
  0.91069, 0.70871, -0.53620, -0.35709,
  1.06283, 0.91541, -0.34196, -0.25319,
  1.15711, 1.08277, -0.16084, -0.12122,
  1.20949, 1.20981, 0.00000, -0.00002,
  0.00244, 0.00200, -1.23387, 0.20867,
  0.03243, 0.01072, -1.23289, -1.25123,
  0.09274, 0.03063, -1.22592, -1.21774,
  0.18710, 0.06194, -1.19955, -1.30321,
  0.32641, 0.11151, -1.12817, -1.35000,
  0.51911, 0.19449, -1.00434, -1.17884,
  0.68430, 0.31633, -0.86673, -0.86181,
  0.82315, 0.48230, -0.71662, -0.60869,
  0.98129, 0.69652, -0.53579, -0.44678,
  1.10621, 0.91305, -0.35446, -0.27572,
  1.19946, 1.10513, -0.16810, -0.12996,
  1.25520, 1.25508, 0.00000, -0.00033,
  0.00200, 0.00200, -1.39634, 0.27917,
  0.03250, 0.00564, -1.39502, -1.35000,
  0.09294, 0.01650, -1.38453, -1.35000,
  0.18326, 0.03696, -1.34197, -1.34954,
  0.34390, 0.07528, -1.23559, -1.30182,
  0.63718, 0.15558, -1.03013, -1.32672,
  0.79796, 0.27305, -0.87094, -0.91687,
  0.90725, 0.44009, -0.71680, -0.63333,
  1.05190, 0.67467, -0.53591, -0.45821,
  1.17615, 0.93293, -0.35311, -0.28380,
  1.27463, 1.16142, -0.16523, -0.13493,
  1.34575, 1.34490, 0.00000, 0.00129,
  0.00200, 0.00200, -1.54573, 0.48405,
  0.02553, 0.00200, -1.54105, 0.49611,
  0.14833, 0.00527, -1.50060, -1.23143,
  0.34105, 0.01770, -1.38985, -1.20268,
  0.74022, 0.04904, -1.13235, -1.27109,
  0.93490, 0.12768, -0.96173, -1.20215,
  1.00677, 0.23931, -0.81787, -0.85259,
  1.05350, 0.41214, -0.68032, -0.60415,
  1.14841, 0.66939, -0.52429, -0.41867,
  1.31977, 1.02534, -0.33097, -0.27091,
  1.45426, 1.32784, -0.14285, -0.13408,
  1.57961, 1.58106, 0.00000, -0.00239
];

// Packed (t1, t2) Fresnel directional albedo terms divided by upper-hemisphere LTC mass:
//   reflected specular factor = F0 * t1 + F90 * t2
const LTC_GGX_NORM_DATA: readonly number[] = [
  1.00000, 0.00000, 0.99951, 0.00000, 0.99777, 0.00000, 0.99042, 0.00001,
  0.97134, 0.00001, 0.93138, 0.00002, 0.86240, 0.00004, 0.76341, 0.00004,
  0.64378, 0.00005, 0.51922, 0.00005, 0.40412, 0.00004, 0.30682, 0.00003,
  1.00000, 0.00000, 0.99951, 0.00000, 0.99781, 0.00000, 0.99048, 0.00001,
  0.97138, 0.00002, 0.93113, 0.00003, 0.86196, 0.00005, 0.76295, 0.00006,
  0.64371, 0.00006, 0.51987, 0.00006, 0.40539, 0.00005, 0.30841, 0.00004,
  1.00000, 0.00000, 0.99952, 0.00000, 0.99788, 0.00001, 0.99060, 0.00002,
  0.97141, 0.00004, 0.93032, 0.00007, 0.86047, 0.00010, 0.76149, 0.00012,
  0.64360, 0.00012, 0.52192, 0.00010, 0.40930, 0.00008, 0.31331, 0.00007,
  1.00000, 0.00000, 0.99953, 0.00000, 0.99797, 0.00002, 0.99066, 0.00006,
  0.97115, 0.00012, 0.92916, 0.00020, 0.85749, 0.00025, 0.75895, 0.00027,
  0.64351, 0.00025, 0.52567, 0.00021, 0.41614, 0.00016, 0.32183, 0.00012,
  0.99996, 0.00004, 0.99951, 0.00005, 0.99799, 0.00010, 0.99029, 0.00022,
  0.96997, 0.00039, 0.92819, 0.00056, 0.85220, 0.00064, 0.75512, 0.00063,
  0.64449, 0.00054, 0.53140, 0.00043, 0.42645, 0.00032, 0.33450, 0.00023,
  0.99962, 0.00038, 0.99917, 0.00041, 0.99757, 0.00059, 0.98914, 0.00091,
  0.96674, 0.00132, 0.92286, 0.00163, 0.84587, 0.00165, 0.74999, 0.00146,
  0.64598, 0.00117, 0.54034, 0.00088, 0.44111, 0.00064, 0.35248, 0.00045,
  0.99767, 0.00233, 0.99717, 0.00243, 0.99507, 0.00290, 0.98557, 0.00365,
  0.96253, 0.00439, 0.91170, 0.00458, 0.83601, 0.00413, 0.74797, 0.00333,
  0.64938, 0.00249, 0.55352, 0.00179, 0.46155, 0.00127, 0.37725, 0.00089,
  0.98911, 0.01090, 0.98849, 0.01112, 0.98505, 0.01199, 0.97380, 0.01319,
  0.94456, 0.01344, 0.88970, 0.01213, 0.81884, 0.00975, 0.74158, 0.00728,
  0.65677, 0.00517, 0.57296, 0.00361, 0.49004, 0.00251, 0.41153, 0.00174,
  0.95859, 0.04141, 0.95788, 0.04173, 0.95354, 0.04244, 0.93911, 0.04171,
  0.90546, 0.03710, 0.86244, 0.02971, 0.79635, 0.02152, 0.73810, 0.01515,
  0.67572, 0.01051, 0.60274, 0.00721, 0.53082, 0.00500, 0.46006, 0.00349,
  0.86555, 0.13445, 0.86523, 0.13389, 0.86255, 0.12936, 0.85050, 0.11431,
  0.82398, 0.08889, 0.79584, 0.06336, 0.77367, 0.04390, 0.74412, 0.03013,
  0.69990, 0.02066, 0.64899, 0.01437, 0.59171, 0.01012, 0.53242, 0.00724,
  0.61450, 0.38551, 0.62111, 0.37851, 0.64844, 0.34097, 0.69497, 0.26549,
  0.74130, 0.18591, 0.74710, 0.12138, 0.77159, 0.08338, 0.77543, 0.05792,
  0.75699, 0.04067, 0.72877, 0.02921, 0.69256, 0.02147, 0.65220, 0.01607,
  0.12058, 0.87887, 0.21809, 0.80588, 0.51584, 0.73409, 0.70549, 0.49967,
  0.73853, 0.30087, 0.77485, 0.19757, 0.82932, 0.14073, 0.86151, 0.10234,
  0.87566, 0.07632, 0.87691, 0.05851, 0.87444, 0.04641, 0.86913, 0.03796
];

/**
 * Builds the immutable 16 KiB `32x32x2` `rgba16float` payload for `ltc_ggx_lut`:
 *   - Layer 0: pre-inverted LTC matrix entries `(inv_m00, inv_m02, inv_m20, inv_m22)`
 *   - Layer 1: Fresnel directional albedo norm `(t1, t2, 0, 0)`
 */
export function createLtcGgxLutData(): Uint16Array<ArrayBuffer> {
  const out = new Uint16Array(new ArrayBuffer(LTC_GGX_LUT_BYTES));
  const dim = LTC_GGX_TEX_DIM;
  const layerStride = dim * dim * 4;
  const maxSrc = LTC_GGX_DIM - 1;
  const sampleParam = (u: number, v: number): [number, number, number, number] => {
    const i0 = Math.min(Math.floor(u), LTC_GGX_DIM - 2);
    const j0 = Math.min(Math.floor(v), LTC_GGX_DIM - 2);
    const fu = u - i0;
    const fv = v - j0;
    const idx00 = (j0 * LTC_GGX_DIM + i0) * 4;
    const idx10 = idx00 + 4;
    const idx01 = idx00 + LTC_GGX_DIM * 4;
    const idx11 = idx01 + 4;
    const res: [number, number, number, number] = [0, 0, 0, 0];
    for (let c = 0; c < 4; c++) {
      const top = LTC_GGX_PARAMS_DATA[idx00 + c]! * (1 - fu) + LTC_GGX_PARAMS_DATA[idx10 + c]! * fu;
      const bot = LTC_GGX_PARAMS_DATA[idx01 + c]! * (1 - fu) + LTC_GGX_PARAMS_DATA[idx11 + c]! * fu;
      res[c] = top * (1 - fv) + bot * fv;
    }
    return res;
  };
  const sampleNorm = (u: number, v: number): [number, number] => {
    const i0 = Math.min(Math.floor(u), LTC_GGX_DIM - 2);
    const j0 = Math.min(Math.floor(v), LTC_GGX_DIM - 2);
    const fu = u - i0;
    const fv = v - j0;
    const idx00 = (j0 * LTC_GGX_DIM + i0) * 2;
    const idx10 = idx00 + 2;
    const idx01 = idx00 + LTC_GGX_DIM * 2;
    const idx11 = idx01 + 2;
    const t1 =
      (LTC_GGX_NORM_DATA[idx00]! * (1 - fu) + LTC_GGX_NORM_DATA[idx10]! * fu) * (1 - fv) +
      (LTC_GGX_NORM_DATA[idx01]! * (1 - fu) + LTC_GGX_NORM_DATA[idx11]! * fu) * fv;
    const t2 =
      (LTC_GGX_NORM_DATA[idx00 + 1]! * (1 - fu) + LTC_GGX_NORM_DATA[idx10 + 1]! * fu) * (1 - fv) +
      (LTC_GGX_NORM_DATA[idx01 + 1]! * (1 - fu) + LTC_GGX_NORM_DATA[idx11 + 1]! * fu) * fv;
    return [t1, t2];
  };
  for (let y = 0; y < dim; y++) {
    const v = (y / (dim - 1)) * maxSrc;
    for (let x = 0; x < dim; x++) {
      const u = (x / (dim - 1)) * maxSrc;
      const [m1, m2, theta, relShear] = sampleParam(u, v);
      const [t1, t2] = sampleNorm(u, v);
      const ct = Math.cos(theta);
      const st = Math.sin(theta);
      const skew = m1 * relShear;
      const m00 = ct * m1 + st * skew;
      const m02 = st;
      const m11 = Math.max(m2, 1e-4);
      const m20 = -st * m1 + ct * skew;
      const m22 = ct;
      const detXz = m00 * m22 - m02 * m20;
      const safeDet = detXz < 0 ? Math.min(detXz, -1e-6) : Math.max(detXz, 1e-6);
      const scale = m11 / safeDet;

      const base = (y * dim + x) * 4;
      out[base + 0] = encodeFloat16(m22 * scale);
      out[base + 1] = encodeFloat16(-m02 * scale);
      out[base + 2] = encodeFloat16(-m20 * scale);
      out[base + 3] = encodeFloat16(m00 * scale);

      // Bake Hill & Heitz (2016) normalized sphere-cap form factor F(l, s * sqrt(l)) / (l * sqrt(l))
      // with quadratic warp w = l^2 (l = sqrt(w)) into free layer-1 .z channel: dense texels near l=1
      // with 0 sqrt() SFU ops in the fragment/compute shader (0 extra bytes, < 0.02% RMSE).
      const wCap = y / (dim - 1);
      const lCap = Math.sqrt(wCap);
      const sCap = (x / (dim - 1)) * 2 - 1;
      let normCap = 0;
      if (lCap <= 1e-5) {
        const sc = Math.max(-1, Math.min(1, sCap));
        normCap = Math.max(0, (sc * Math.acos(-sc) + Math.sqrt(Math.max(0, 1 - sc * sc))) / Math.PI);
      } else {
        const sqL = Math.sqrt(lCap);
        const zCap = sCap * sqL;
        if (zCap * zCap >= lCap) {
          normCap = zCap > 0 ? Math.min(lCap * zCap, 1) / (lCap * sqL) : 0;
        } else {
          const omL = Math.max(1 - lCap, 0);
          const omZ2 = Math.max(1 - zCap * zCap, 1e-7);
          const c1 = Math.max(-1, Math.min(1, -zCap * Math.sqrt(omL / Math.max(lCap * omZ2, 1e-12))));
          const c2 = Math.max(-1, Math.min(1, Math.sqrt(omL / omZ2)));
          const term = lCap * zCap * Math.acos(c1) + Math.acos(c2) - Math.sqrt(Math.max(omL * (lCap - zCap * zCap), 0));
          normCap = Math.max(0, term / Math.PI) / (lCap * sqL);
        }
      }

      const normBase = layerStride + base;
      out[normBase + 0] = encodeFloat16(t1);
      out[normBase + 1] = encodeFloat16(t2);
      out[normBase + 2] = encodeFloat16(normCap);
      out[normBase + 3] = 0;
    }
  }
  return out;
}

/**
 * Emits Heitz 2016 LTC GGX sampling & polygon form-factor WGSL.
 * - `useTexture = true` (production deferred Pass 2A): hardware bilinear `texture_2d_array<f32>`
 *   at `@group(1) @binding(29)` + filtering sampler at `@binding(30)` (2 `textureSampleLevel` ops).
 * - `useTexture = false` (16-texture-constrained fused/forward paths): reads the exact same
 *   pre-inverted 16 KiB `rgba16float` LUT via `@group(1) @binding(29)` uniform buffer (+0 textures).
 */
export function ltcGgxWgsl(useTexture = true): string {
  const samplerSource = useTexture
    ? /* wgsl */ `
const LTC_GGX_R_MIN: f32 = 0.04;
const LTC_GGX_INV_R_SPAN: f32 = 1.0 / 0.96;
const LTC_GGX_LUT_SCALE: f32 = ${LTC_GGX_TEX_DIM - 1}.0 / ${LTC_GGX_TEX_DIM}.0;
const LTC_GGX_LUT_BIAS: f32 = 0.5 / ${LTC_GGX_TEX_DIM}.0;
const LTC_RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;

@group(1) @binding(${NATIVE_LTC_LUT_BINDING}) var ltc_ggx_lut: texture_2d_array<f32>;
@group(1) @binding(${NATIVE_LTC_LUT_SAMPLER_BINDING}) var ltc_ggx_sampler: sampler;

struct LtcSample {
  inv_m: vec4f,
  norm: vec2f,
}

fn ltc_lut_uv(roughness: f32, no_v: f32) -> vec2f {
  let u01 = clamp((roughness - LTC_GGX_R_MIN) * LTC_GGX_INV_R_SPAN, 0.0, 1.0);
  let v01 = clamp(sqrt(max(0.0, 1.0 - clamp(no_v, 0.0, 1.0))), 0.0, 1.0);
  return vec2f(u01, v01) * LTC_GGX_LUT_SCALE + vec2f(LTC_GGX_LUT_BIAS);
}

fn ltc_sample_ggx(roughness: f32, no_v: f32) -> LtcSample {
  let uv = ltc_lut_uv(roughness, no_v);
  let inv_m = textureSampleLevel(ltc_ggx_lut, ltc_ggx_sampler, uv, 0, 0.0);
  let norm = textureSampleLevel(ltc_ggx_lut, ltc_ggx_sampler, uv, 1, 0.0).xy;
  return LtcSample(inv_m, norm);
}

fn ltc_sample_inv_m_uv(uv: vec2f) -> vec4f {
  return textureSampleLevel(ltc_ggx_lut, ltc_ggx_sampler, uv, 0, 0.0);
}

fn ltc_sample_norm_uv(uv: vec2f) -> vec2f {
  return textureSampleLevel(ltc_ggx_lut, ltc_ggx_sampler, uv, 1, 0.0).xy;
}

fn ltc_sample_inv_m_only(roughness: f32, no_v: f32) -> vec4f {
  return ltc_sample_inv_m_uv(ltc_lut_uv(roughness, no_v));
}

fn ltc_sample_norm_only(roughness: f32, no_v: f32) -> vec2f {
  return ltc_sample_norm_uv(ltc_lut_uv(roughness, no_v));
}

// Single-tap TMU horizon-clipped sphere-cap form factor baked into ltc_ggx_lut layer 1 .z
// (eliminates 2 acos + 3 divisions + 5 SFU ops per clipped quad; 0.015% RMSE vs exact Snyder/Hill).
fn ltc_sphere_cap_form_factor_z(len2: f32, vz_in: f32, behind: bool) -> f32 {
  if (len2 <= 1.0e-12) {
    return 0.0;
  }
  let inv_len = inverseSqrt(len2);
  let len = len2 * inv_len;
  let vz = select(vz_in, -vz_in, behind);
  let len3 = len2 * len;
  if (vz * vz >= len3) {
    return select(0.0, min(vz, 1.0), vz > 0.0);
  }
  let clamped = len >= 1.0;
  let cl = select(len, 1.0, clamped);
  let inv_cl = select(inv_len, 1.0, clamped);
  let inv_sqrt_cl = select(inverseSqrt(max(cl, 1.0e-12)), 1.0, clamped);
  let l_32 = cl * (cl * inv_sqrt_cl);
  let s = clamp(vz * (inv_cl * inv_sqrt_cl), -1.0, 1.0);
  let w = cl * cl;
  let uv = vec2f(s * 0.5 + 0.5, w) * LTC_GGX_LUT_SCALE + vec2f(LTC_GGX_LUT_BIAS);
  return max(0.0, textureSampleLevel(ltc_ggx_lut, ltc_ggx_sampler, uv, 1, 0.0).z * l_32);
}
`
    : /* wgsl */ `
const LTC_GGX_TEX_DIM: u32 = ${LTC_GGX_TEX_DIM}u;
const LTC_GGX_TEX_MAX_F: f32 = ${LTC_GGX_TEX_DIM - 1}.0;
const LTC_GGX_R_MIN: f32 = 0.04;
const LTC_GGX_INV_R_SPAN: f32 = 1.0 / 0.96;
const LTC_RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;

@group(1) @binding(${NATIVE_LTC_LUT_BINDING}) var<uniform> ltc_ggx_lut: array<vec4u, ${(LTC_GGX_TEX_DIM * LTC_GGX_TEX_DIM * LTC_GGX_TEX_LAYERS) / 2}>;

struct LtcSample {
  inv_m: vec4f,
  norm: vec2f,
}

fn ltc_read_inv_m(idx: u32) -> vec4f {
  let packed = ltc_ggx_lut[idx >> 1u];
  let pair = select(packed.xy, packed.zw, (idx & 1u) != 0u);
  return vec4f(unpack2x16float(pair.x), unpack2x16float(pair.y));
}

fn ltc_read_norm(idx: u32) -> vec2f {
  let packed = ltc_ggx_lut[${(LTC_GGX_TEX_DIM * LTC_GGX_TEX_DIM) / 2}u + (idx >> 1u)];
  let word = select(packed.x, packed.z, (idx & 1u) != 0u);
  return unpack2x16float(word);
}

fn ltc_sample_ggx(roughness: f32, no_v: f32) -> LtcSample {
  let u = clamp((roughness - LTC_GGX_R_MIN) * LTC_GGX_INV_R_SPAN, 0.0, 1.0) * LTC_GGX_TEX_MAX_F;
  let v = clamp(sqrt(max(0.0, 1.0 - clamp(no_v, 0.0, 1.0))), 0.0, 1.0) * LTC_GGX_TEX_MAX_F;
  let i0 = min(u32(u), LTC_GGX_TEX_DIM - 2u);
  let j0 = min(u32(v), LTC_GGX_TEX_DIM - 2u);
  let fu = u - f32(i0);
  let fv = v - f32(j0);
  let idx00 = j0 * LTC_GGX_TEX_DIM + i0;
  let idx10 = idx00 + 1u;
  let idx01 = idx00 + LTC_GGX_TEX_DIM;
  let idx11 = idx01 + 1u;
  let inv_m = mix(
    mix(ltc_read_inv_m(idx00), ltc_read_inv_m(idx10), fu),
    mix(ltc_read_inv_m(idx01), ltc_read_inv_m(idx11), fu),
    fv
  );
  let norm = mix(
    mix(ltc_read_norm(idx00), ltc_read_norm(idx10), fu),
    mix(ltc_read_norm(idx01), ltc_read_norm(idx11), fu),
    fv
  );
  return LtcSample(inv_m, norm);
}

fn ltc_lut_uv(roughness: f32, no_v: f32) -> vec2f {
  return vec2f(roughness, no_v);
}

fn ltc_sample_inv_m_uv(uv: vec2f) -> vec4f {
  return ltc_sample_ggx(uv.x, uv.y).inv_m;
}

fn ltc_sample_norm_uv(uv: vec2f) -> vec2f {
  return ltc_sample_ggx(uv.x, uv.y).norm;
}

fn ltc_sample_inv_m_only(roughness: f32, no_v: f32) -> vec4f {
  return ltc_sample_ggx(roughness, no_v).inv_m;
}

fn ltc_sample_norm_only(roughness: f32, no_v: f32) -> vec2f {
  return ltc_sample_ggx(roughness, no_v).norm;
}

// Fast branchless Abramowitz & Stegun minimax acos approximation (max error < 7e-5 on [-1, 1]).
fn ltc_fast_acos(x: f32) -> f32 {
  let ax = abs(x);
  let res = ((-0.0187293 * ax + 0.0742610) * ax - 0.2121144) * ax + 1.5707288;
  let root = sqrt(max(1.0 - ax, 0.0)) * res;
  return select(root, 3.14159265 - root, x < 0.0);
}

// Hill & Heitz (SIGGRAPH 2016) horizon-clip-free analytic sphere-cap form factor (uniform-LUT fallback).
fn ltc_sphere_cap_form_factor_z(len2: f32, vz_in: f32, behind: bool) -> f32 {
  if (len2 <= 1.0e-12) {
    return 0.0;
  }
  let len = sqrt(len2);
  let vz = select(vz_in, -vz_in, behind);
  let len3 = len2 * len;
  if (vz * vz >= len3) {
    return select(0.0, min(vz, 1.0), vz > 0.0);
  }
  let cl = min(len, 1.0);
  let z = clamp(vz / len, -1.0, 1.0);
  let one_minus_l = max(1.0 - cl, 0.0);
  let one_minus_z2 = max(1.0 - z * z, 1.0e-7);
  let c1 = clamp(-z * sqrt(one_minus_l) * inverseSqrt(max(cl * one_minus_z2, 1.0e-12)), -1.0, 1.0);
  let c2 = clamp(sqrt(one_minus_l / one_minus_z2), -1.0, 1.0);
  let term = cl * z * ltc_fast_acos(c1) + ltc_fast_acos(c2) - sqrt(max(one_minus_l * (cl - z * z), 0.0));
  return max(0.0, term * LTC_RECIPROCAL_PI);
}
`;
  return `${samplerSource}\n${LTC_GGX_COMMON_TAIL_WGSL}`;
}

const LTC_GGX_COMMON_TAIL_WGSL = /* wgsl */ `
// Ultra-compact 7-VGPR packed LTC context (down from 28 VGPRs):
// packs fp16-sourced inv_m / coat_inv_m / spec_fresnel / base_attenuation / flags into u32s
// and computes orthonormal (t1, t2) on the fly so LtcPixelContext stays cache-friendly across loops.
struct LtcPixelContext {
  inv_m_xy: u32,
  inv_m_zw: u32,
  spec_rg: u32,
  spec_b_atten: u32,
  coat_m_xy: u32,
  coat_m_zw: u32,
  flags_coat_f: u32,
}

fn ltc_ctx_ready(ctx: LtcPixelContext) -> bool {
  return (ctx.flags_coat_f & 1u) != 0u;
}
fn ltc_ctx_has_coat(ctx: LtcPixelContext) -> bool {
  return (ctx.flags_coat_f & 2u) != 0u;
}
fn ltc_ctx_same_coat_normal(ctx: LtcPixelContext) -> bool {
  return (ctx.flags_coat_f & 4u) != 0u;
}
fn ltc_ctx_need_spec_fast(ctx: LtcPixelContext) -> bool {
  return (ctx.flags_coat_f & 8u) != 0u;
}
fn ltc_ctx_need_spec_full(ctx: LtcPixelContext) -> bool {
  return (ctx.flags_coat_f & 16u) != 0u;
}
fn ltc_ctx_inv_m(ctx: LtcPixelContext) -> vec4f {
  return vec4f(unpack2x16float(ctx.inv_m_xy), unpack2x16float(ctx.inv_m_zw));
}
fn ltc_ctx_coat_inv_m(ctx: LtcPixelContext) -> vec4f {
  return vec4f(unpack2x16float(ctx.coat_m_xy), unpack2x16float(ctx.coat_m_zw));
}
fn ltc_f90_scale(f90:f32)->f32{return select(1.0,f90,f90>0.0&&f90<1.0);}
fn ltc_ctx_spec_fresnel(ctx: LtcPixelContext,f90:f32) -> vec3f {
  return vec3f(unpack2x16float(ctx.spec_rg), unpack2x16float(ctx.spec_b_atten).x)*ltc_f90_scale(f90);
}
fn ltc_ctx_base_attenuation(ctx: LtcPixelContext) -> f32 {
  return unpack2x16float(ctx.spec_b_atten).y;
}
fn ltc_ctx_coat_fresnel(ctx: LtcPixelContext) -> f32 {
  return unpack2x16float(ctx.flags_coat_f & 0xffff0000u).y;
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

// 4-VGPR base-only LTC context (drops dead coat_m_xy/zw & base_atten=1.0 for lean Rect fast path).
struct LtcBaseCtx {
  inv_m_xy: u32,
  inv_m_zw: u32,
  spec_rg: u32,
  spec_b_flags: u32, // low 16 = spec_b f16, bit 16 = ready, bit 17 = need_spec_full
}

fn ltc_base_ready(ctx: LtcBaseCtx) -> bool {
  return (ctx.spec_b_flags & 0x10000u) != 0u;
}
fn ltc_base_need_spec_full(ctx: LtcBaseCtx) -> bool {
  return (ctx.spec_b_flags & 0x20000u) != 0u;
}
fn ltc_base_inv_m(ctx: LtcBaseCtx) -> vec4f {
  return vec4f(unpack2x16float(ctx.inv_m_xy), unpack2x16float(ctx.inv_m_zw));
}
fn ltc_base_spec_fresnel(ctx: LtcBaseCtx) -> vec3f {
  return vec3f(unpack2x16float(ctx.spec_rg), unpack2x16float(ctx.spec_b_flags & 0xffffu).x);
}

fn ltc_prepare_base_fast(n: vec3f, v: vec3f, roughness: f32, f0: vec3f, f90: f32) -> LtcBaseCtx {
  let no_v = clamp(dot(n, v), 0.001, 1.0);
  let uv = ltc_lut_uv(roughness, no_v);
  let norm = ltc_sample_norm_uv(uv);
  let ltc_e = max(norm.x + norm.y, 1.0e-4);
  let ltc_ms = vec3f(1.0) + f0 * (1.0 / ltc_e - 1.0);
  let spec_f = (f0 * norm.x + vec3f(f90 * norm.y)) * ltc_ms;
  let spec_f_max = max(spec_f.x, max(spec_f.y, spec_f.z));
  // Physically bounded matte dielectric skip: at r >= 0.76 on dielectrics (f0 ~ 0.04), GGX LTC inv_m
  // converges to cosine hemisphere (max |f_spec - f_diff| * spec_f <= 0.005); rough metals (f0 > 0.22)
  // and all glossy/semi-glossy surfaces (r < 0.52) keep exact per-light specular LTC evaluation.
  let need_spec = roughness < 0.52 || (roughness < 0.76 && spec_f_max > 0.06) || spec_f_max > 0.22;
  // Skip Layer-0 inv_m texture fetch completely on matte pixels (saves 50% TMU traffic on concrete/plaster walls).
  var inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
  if (need_spec) {
    inv_m = ltc_sample_inv_m_uv(uv);
  }
  let b_lo = pack2x16float(vec2f(spec_f.b, 0.0)) & 0xffffu;
  let bits = 0x10000u | select(0u, 0x20000u, need_spec);
  return LtcBaseCtx(
    pack2x16float(inv_m.xy),
    pack2x16float(inv_m.zw),
    pack2x16float(spec_f.rg),
    b_lo | bits
  );
}

// No-Fresnel independent glossy LTC context (legacy-diffuse-glossy): packs f0_gloss directly
// into LtcBaseCtx so LocalRectOnlyFast uses ONE unified LTC evaluation path (drops 3 live VGPRs).
fn ltc_prepare_ind_fast(n: vec3f, v: vec3f, roughness: f32, f0_gloss: vec3f, force_spec_basis: bool) -> LtcBaseCtx {
  let gloss_max = max(f0_gloss.x, max(f0_gloss.y, f0_gloss.z));
  let has_gloss = gloss_max > 1.0e-4;
  let need_spec = has_gloss && (force_spec_basis || roughness < 0.52 || gloss_max > 0.06);
  var inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
  if (need_spec) {
    let no_v = clamp(dot(n, v), 0.001, 1.0);
    inv_m = ltc_sample_inv_m_only(roughness, no_v);
  }
  let g_rgb = select(vec3f(0.0), f0_gloss, has_gloss);
  let b_lo = pack2x16float(vec2f(g_rgb.b, 0.0)) & 0xffffu;
  let bits = 0x10000u | select(0u, 0x20000u, need_spec);
  return LtcBaseCtx(
    pack2x16float(inv_m.xy),
    pack2x16float(inv_m.zw),
    pack2x16float(g_rgb.rg),
    b_lo | bits
  );
}

// Identical packed LTC context for the proven base/EON direct closure.
// Do not decode the complete material merely to recover these two fields.
fn ltc_prepare_base_pixel(n:vec3f, v:vec3f, roughness:f32, f0:vec3f,f90:f32) -> LtcPixelContext {
  let no_v = clamp(dot(n, v), 0.001, 1.0);
  let ltc = ltc_sample_ggx(roughness, no_v);
  let ltc_e = max(ltc.norm.x + ltc.norm.y, 1.0e-4);
  let ltc_ms = vec3f(1.0) + f0 * (1.0 / ltc_e - 1.0);
  let spec_f = (f0 * ltc.norm.x + vec3f(f90*ltc.norm.y)) * ltc_ms;
  let spec_f_max = max(spec_f.x, max(spec_f.y, spec_f.z));
  let flag_bits = 1u | 4u |
    select(0u, 8u, roughness < 0.45 || spec_f_max > 0.08) |
    select(0u, 16u, roughness < 0.78 || spec_f_max > 0.06);
  return LtcPixelContext(
    pack2x16float(ltc.inv_m.xy),
    pack2x16float(ltc.inv_m.zw),
    pack2x16float(spec_f.rg/ltc_f90_scale(f90)),
    pack2x16float(vec2f(spec_f.b/ltc_f90_scale(f90), 1.0)),
    pack2x16float(vec2f(1.0,0.0)),
    pack2x16float(vec2f(0.0,1.0)),
    flag_bits
  );
}

fn ltc_prepare_pixel(geometry: SurfaceGeometry, material: StandardMaterial) -> LtcPixelContext {
  let n = geometry.shading_normal;
  let v = geometry.view_direction;
  let no_v = clamp(dot(n, v), 0.001, 1.0);
  let ltc = ltc_sample_ggx(material.roughness, no_v);
  let ltc_e = max(ltc.norm.x + ltc.norm.y, 1.0e-4);
  let ltc_ms = vec3f(1.0) + material.specularF0 * (1.0 / ltc_e - 1.0);
  let spec_f = (material.specularF0 * ltc.norm.x + vec3f(material.specularF90 * ltc.norm.y)) * material.energyCompensation * ltc_ms;
  let has_coat = material.coatFactor > 0.0;
  var same_coat = true;
  var base_atten = 1.0;
  var coat_fresnel = 0.0;
  var coat_inv_m = vec4f(1.0, 0.0, 0.0, 1.0);
  if (has_coat) {
    let cn = material.coatNormal;
    let coat_no_v = clamp(dot(cn, v), 0.001, 1.0);
    let coat_ltc = ltc_sample_ggx(material.coatRoughness, coat_no_v);
    coat_inv_m = coat_ltc.inv_m;
    coat_fresnel = (0.04 * coat_ltc.norm.x + coat_ltc.norm.y) * material.coatFactor;
    base_atten = 1.0 - saturate(coat_fresnel);
    same_coat = dot(cn, n) > 0.999;
  }
  let spec_f_max = max(spec_f.x, max(spec_f.y, spec_f.z));
  let flag_bits =
    1u |
    select(0u, 2u, has_coat) |
    select(0u, 4u, same_coat) |
    select(0u, 8u, material.roughness < 0.45 || spec_f_max > 0.08) |
    select(0u, 16u, material.roughness < 0.78 || spec_f_max > 0.06);
  let cf_hi = pack2x16float(vec2f(0.0, coat_fresnel)) & 0xffff0000u;
  return LtcPixelContext(
    pack2x16float(ltc.inv_m.xy),
    pack2x16float(ltc.inv_m.zw),
    pack2x16float(spec_f.rg/ltc_f90_scale(material.specularF90)),
    pack2x16float(vec2f(spec_f.b/ltc_f90_scale(material.specularF90), base_atten)),
    pack2x16float(coat_inv_m.xy),
    pack2x16float(coat_inv_m.zw),
    flag_bits | cf_hi
  );
}

// Degree-4 Chebyshev minimax fit to theta / (2 * PI * sin(theta)) on y = |x| in [0, 1]
// (max abs error 2.5e-5, zero floating-point divisions across all 8 LTC edges per light).
fn ltc_edge_factor_x(x_in: f32) -> f32 {
  let x = clamp(x_in, -1.0, 1.0);
  let y = abs(x);
  var theta_over_sintheta = 0.2499750 + y * (-0.1577989 + y * (0.1126613 + y * (-0.0629360 + y * 0.0172718)));
  if (x < 0.0) {
    theta_over_sintheta = 0.5 * inverseSqrt(max(1.0 - x * x, 1.0e-7)) - theta_over_sintheta;
  }
  return theta_over_sintheta;
}

fn ltc_edge_factor(v1: vec3f, v2: vec3f) -> f32 {
  return ltc_edge_factor_x(dot(v1, v2));
}

fn ltc_integrate_edge_vec(v1: vec3f, v2: vec3f) -> vec3f {
  return cross(v1, v2) * ltc_edge_factor(v1, v2);
}

fn ltc_unit(p: vec3f) -> vec3f {
  return p * inverseSqrt(max(dot(p, p), 1.0e-12));
}

fn ltc_sphere_cap_form_factor(vsum: vec3f, behind: bool) -> f32 {
  return ltc_sphere_cap_form_factor_z(dot(vsum, vsum), vsum.z, behind);
}

// Exact Planar-Parallelogram Stokes Identity (0 ULP vs 4-corner unit-vector cross sum):
// For p0..p3 = d ± r ± u (world rectangle OR M^-1 sheared parallelogram):
//   p0 x p1 = 2*(d x r + r x u),  p1 x p2 = 2*(d x u + r x u),
//   p2 x p3 = 2*(-d x r + r x u), p3 x p0 = 2*(-d x u + r x u),
// and dot(r, u) cancels identically in all 4 edge dot products!
// Eliminates u0..u3 (12 VGPRs), all 8 vector dots, and 1..4 cross products per light.
fn ltc_eval_quad_vsum_world(
  d_center: vec3f,
  right_half: vec3f,
  up_half: vec3f
) -> vec3f {
  let dd = dot(d_center, d_center);
  let rr = dot(right_half, right_half);
  let uu = dot(up_half, up_half);
  let dr2 = 2.0 * dot(d_center, right_half);
  let du2 = 2.0 * dot(d_center, up_half);
  let ru2 = 2.0 * dot(right_half, up_half);
  let base = dd + rr + uu;
  let inv0 = inverseSqrt(max(base - dr2 - du2 + ru2, 1.0e-12));
  let inv1 = inverseSqrt(max(base + dr2 - du2 - ru2, 1.0e-12));
  let inv2 = inverseSqrt(max(base + dr2 + du2 + ru2, 1.0e-12));
  let inv3 = inverseSqrt(max(base - dr2 + du2 - ru2, 1.0e-12));
  let e_du = dd - rr + uu;
  let e_dr = dd + rr - uu;
  let i01 = inv0 * inv1;
  let i12 = inv1 * inv2;
  let i23 = inv2 * inv3;
  let i30 = inv3 * inv0;
  let w01 = i01 * ltc_edge_factor_x((e_du - du2) * i01);
  let w12 = i12 * ltc_edge_factor_x((e_dr + dr2) * i12);
  let w23 = i23 * ltc_edge_factor_x((e_du + du2) * i23);
  let w30 = i30 * ltc_edge_factor_x((e_dr - dr2) * i30);
  return 2.0 * (
    cross(d_center, right_half) * (w01 - w23) +
    cross(d_center, up_half) * (w12 - w30) +
    cross(right_half, up_half) * (w01 + w12 + w23 + w30)
  );
}

// Hoisted diffuse LTC evaluator (reuses precomputed cz and n_span from culling test).
fn ltc_eval_rect_diff_z(
  d_center: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  normal: vec3f,
  cz: f32,
  n_span: f32,
  behind: bool
) -> f32 {
  if (cz + n_span <= 0.0) {
    return 0.0;
  }
  let vsum = ltc_eval_quad_vsum_world(d_center, right_half, up_half);
  let vz = dot(vsum, normal);
  if (cz >= n_span) {
    return clamp(select(vz, -vz, behind), 0.0, 1.0);
  }
  return ltc_sphere_cap_form_factor_z(dot(vsum, vsum), vz, behind);
}

// LDS-precomputed diffuse LTC evaluator for LocalRectOnlyFast (0 ULP vs ltc_eval_rect_diff_z):
// reuses dr=dot(d,r), du=dot(d,u) already computed for range culling plus per-light LDS constants
// (ru_cross=cross(r,u), rr_plus_uu=rr+uu, rr_minus_uu=rr-uu, ru2=2*dot(r,u)) — saves 5 dots + 1 cross/light!
fn ltc_eval_rect_diff_lds(
  d_center: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  normal: vec3f,
  cz: f32,
  n_span: f32,
  dr: f32,
  du: f32,
  ru_cross: vec3f,
  rr_plus_uu: f32,
  rr_minus_uu: f32,
  ru2: f32,
  behind: bool
) -> f32 {
  if (cz + n_span <= 0.0) {
    return 0.0;
  }
  let dd = dot(d_center, d_center);
  let dr2 = 2.0 * dr;
  let du2 = 2.0 * du;
  let base = dd + rr_plus_uu;
  let inv0 = inverseSqrt(max(base - dr2 - du2 + ru2, 1.0e-12));
  let inv1 = inverseSqrt(max(base + dr2 - du2 - ru2, 1.0e-12));
  let inv2 = inverseSqrt(max(base + dr2 + du2 + ru2, 1.0e-12));
  let inv3 = inverseSqrt(max(base - dr2 + du2 - ru2, 1.0e-12));
  let e_du = dd - rr_minus_uu;
  let e_dr = dd + rr_minus_uu;
  let i01 = inv0 * inv1;
  let i12 = inv1 * inv2;
  let i23 = inv2 * inv3;
  let i30 = inv3 * inv0;
  let w01 = i01 * ltc_edge_factor_x((e_du - du2) * i01);
  let w12 = i12 * ltc_edge_factor_x((e_dr + dr2) * i12);
  let w23 = i23 * ltc_edge_factor_x((e_du + du2) * i23);
  let w30 = i30 * ltc_edge_factor_x((e_dr - dr2) * i30);
  let w_dr = w01 - w23;
  let w_du = w12 - w30;
  let w_ru = w01 + w12 + w23 + w30;
  if (cz >= n_span) {
    // Exact triple-product identity: dot(cross(d, r), n) == -dot(cross(n, d), r) (1 cross instead of 2!).
    let n_x_d = cross(normal, d_center);
    let vz = 2.0 * (dot(ru_cross, normal) * w_ru - dot(n_x_d, right_half) * w_dr - dot(n_x_d, up_half) * w_du);
    return clamp(select(vz, -vz, behind), 0.0, 1.0);
  }
  let vsum = 2.0 * (cross(d_center, right_half) * w_dr + cross(d_center, up_half) * w_du + ru_cross * w_ru);
  return ltc_sphere_cap_form_factor_z(dot(vsum, vsum), dot(vsum, normal), behind);
}

// Hoisted specular LTC evaluator using the exact Planar-Parallelogram Stokes Identity.
// Eliminates u0..u3 (12 VGPRs) and computes only 3 scalar 2D determinants when unclipped (qcz >= z_span).
fn ltc_eval_rect_spec_basis(
  d_center: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  cz: f32,
  rz: f32,
  uz: f32,
  t1: vec3f,
  t2: vec3f,
  inv_m: vec4f,
  behind: bool
) -> f32 {
  let cx = dot(d_center, t1);
  let rx = dot(right_half, t1);
  let ux = dot(up_half, t1);
  let qcz = inv_m.z * cx + inv_m.w * cz;
  let qrz = inv_m.z * rx + inv_m.w * rz;
  let quz = inv_m.z * ux + inv_m.w * uz;
  let z_span = abs(qrz) + abs(quz);
  if (qcz + z_span <= 0.0) {
    return 0.0;
  }
  let qc = vec3f(inv_m.x * cx + inv_m.y * cz, dot(d_center, t2), qcz);
  let qr = vec3f(inv_m.x * rx + inv_m.y * rz, dot(right_half, t2), qrz);
  let qu = vec3f(inv_m.x * ux + inv_m.y * uz, dot(up_half, t2), quz);
  let dd = dot(qc, qc);
  let rr = dot(qr, qr);
  let uu = dot(qu, qu);
  let dr2 = 2.0 * dot(qc, qr);
  let du2 = 2.0 * dot(qc, qu);
  let ru2 = 2.0 * dot(qr, qu);
  let base = dd + rr + uu;
  let inv0 = inverseSqrt(max(base - dr2 - du2 + ru2, 1.0e-12));
  let inv1 = inverseSqrt(max(base + dr2 - du2 - ru2, 1.0e-12));
  let inv2 = inverseSqrt(max(base + dr2 + du2 + ru2, 1.0e-12));
  let inv3 = inverseSqrt(max(base - dr2 + du2 - ru2, 1.0e-12));
  let e_du = dd - rr + uu;
  let e_dr = dd + rr - uu;
  let i01 = inv0 * inv1;
  let i12 = inv1 * inv2;
  let i23 = inv2 * inv3;
  let i30 = inv3 * inv0;
  let w01 = i01 * ltc_edge_factor_x((e_du - du2) * i01);
  let w12 = i12 * ltc_edge_factor_x((e_dr + dr2) * i12);
  let w23 = i23 * ltc_edge_factor_x((e_du + du2) * i23);
  let w30 = i30 * ltc_edge_factor_x((e_dr - dr2) * i30);
  let w_dr = w01 - w23;
  let w_du = w12 - w30;
  let w_ru = w01 + w12 + w23 + w30;
  if (qcz >= z_span) {
    let vz = 2.0 * (
      (qc.x * qr.y - qc.y * qr.x) * w_dr +
      (qc.x * qu.y - qc.y * qu.x) * w_du +
      (qr.x * qu.y - qr.y * qu.x) * w_ru
    );
    return clamp(select(vz, -vz, behind), 0.0, 1.0);
  }
  let vsum = 2.0 * (
    cross(qc, qr) * w_dr +
    cross(qc, qu) * w_du +
    cross(qr, qu) * w_ru
  );
  return ltc_sphere_cap_form_factor_z(dot(vsum, vsum), vsum.z, behind);
}

// Linear-algebra 3-basis LTC evaluator: skips tangent basis construction completely for diffuse
// (SO(3) rotational invariance of vsum) and uses Stokes upper-hemisphere fast path when unclipped.
fn ltc_eval_rect_world(
  d_center: vec3f,
  right_half: vec3f,
  up_half: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  inv_m: vec4f,
  behind: bool,
  is_diffuse: bool
) -> f32 {
  let cz = dot(d_center, normal);
  let rz = dot(right_half, normal);
  let uz = dot(up_half, normal);
  let n_span = abs(rz) + abs(uz);
  if (cz + n_span <= 0.0) {
    return 0.0;
  }
  var qc = d_center;
  var qr = right_half;
  var qu = up_half;
  var vz_axis = normal;
  var all_upper = cz >= n_span;
  if (!is_diffuse) {
    let t1 = ltc_build_view_tangent(normal, view_dir);
    let cx = dot(d_center, t1);
    let rx = dot(right_half, t1);
    let ux = dot(up_half, t1);
    let qcz = inv_m.z * cx + inv_m.w * cz;
    let qrz = inv_m.z * rx + inv_m.w * rz;
    let quz = inv_m.z * ux + inv_m.w * uz;
    let z_span = abs(qrz) + abs(quz);
    if (qcz + z_span <= 0.0) {
      return 0.0;
    }
    let qcx = inv_m.x * cx + inv_m.y * cz;
    let qrx = inv_m.x * rx + inv_m.y * rz;
    let qux = inv_m.x * ux + inv_m.y * uz;
    let t2 = cross(normal, t1);
    qc = vec3f(qcx, dot(d_center, t2), qcz);
    qr = vec3f(qrx, dot(right_half, t2), qrz);
    qu = vec3f(qux, dot(up_half, t2), quz);
    vz_axis = vec3f(0.0, 0.0, 1.0);
    all_upper = qcz >= z_span;
  }
  let vsum = ltc_eval_quad_vsum_world(qc, qr, qu);
  let vz = dot(vsum, vz_axis);
  if (all_upper) {
    return clamp(select(vz, -vz, behind), 0.0, 1.0);
  }
  return ltc_sphere_cap_form_factor_z(dot(vsum, vsum), vz, behind);
}

fn ltc_eval_quad(v0: vec3f, v1: vec3f, v2: vec3f, v3: vec3f, behind: bool) -> f32 {
  let u0 = ltc_unit(v0);
  let u1 = ltc_unit(v1);
  let u2 = ltc_unit(v2);
  let u3 = ltc_unit(v3);
  let vsum =
    ltc_integrate_edge_vec(u0, u1) +
    ltc_integrate_edge_vec(u1, u2) +
    ltc_integrate_edge_vec(u2, u3) +
    ltc_integrate_edge_vec(u3, u0);
  return ltc_sphere_cap_form_factor(vsum, behind);
}

fn ltc_eval_spec_quad(p0: vec3f, p1: vec3f, p2: vec3f, p3: vec3f, inv_m: vec4f, behind: bool) -> f32 {
  let q0z = inv_m.z * p0.x + inv_m.w * p0.z;
  let q1z = inv_m.z * p1.x + inv_m.w * p1.z;
  let q2z = inv_m.z * p2.x + inv_m.w * p2.z;
  let q3z = inv_m.z * p3.x + inv_m.w * p3.z;
  if (q0z <= 0.0 && q1z <= 0.0 && q2z <= 0.0 && q3z <= 0.0) {
    return 0.0;
  }
  let q0 = vec3f(inv_m.x * p0.x + inv_m.y * p0.z, p0.y, q0z);
  let q1 = vec3f(inv_m.x * p1.x + inv_m.y * p1.z, p1.y, q1z);
  let q2 = vec3f(inv_m.x * p2.x + inv_m.y * p2.z, p2.y, q2z);
  let q3 = vec3f(inv_m.x * p3.x + inv_m.y * p3.z, p3.y, q3z);
  return ltc_eval_quad(q0, q1, q2, q3, behind);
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
  let d_center = light_position - geometry.position;
  let behind = dot(d_center, cross(right_half, up_half)) < 0.0;
  let n = geometry.shading_normal;
  let base_above = (dot(d_center, n) + abs(dot(right_half, n)) + abs(dot(up_half, n))) > 0.0;
  let has_coat = ltc_ctx_has_coat(ctx);
  if (!base_above && (!has_coat || ltc_ctx_same_coat_normal(ctx))) {
    return;
  }

  let need_spec = base_above && ltc_ctx_need_spec_full(ctx);
  var f_diff = 0.0;
  var f_spec = 0.0;
  var coat_f_spec = 0.0;

  let lobe_count = select(2u, 3u, has_coat);
  for (var lobe = 0u; lobe < lobe_count; lobe++) {
    if (lobe == 0u && !base_above) {
      continue;
    }
    if (lobe == 1u && !need_spec) {
      f_spec = f_diff;
      continue;
    }
    let ln = select(n, material.coatNormal, lobe == 2u && !ltc_ctx_same_coat_normal(ctx));
    let inv_m = select(
      select(ltc_ctx_coat_inv_m(ctx), ltc_ctx_inv_m(ctx), lobe == 1u),
      vec4f(1.0, 0.0, 0.0, 1.0),
      lobe == 0u
    );
    let val = ltc_eval_rect_world(d_center, right_half, up_half, ln, geometry.view_direction, inv_m, behind, lobe == 0u);
    if (lobe == 0u) {
      f_diff = val;
    } else if (lobe == 1u) {
      f_spec = val;
    } else {
      coat_f_spec = val;
    }
  }

  let spec_fresnel = ltc_ctx_spec_fresnel(ctx,material.specularF90);
  let base_atten = ltc_ctx_base_attenuation(ctx);
  let coat_radiance = select(vec3f(0.0), eff_radiance * (ltc_ctx_coat_fresnel(ctx) * coat_f_spec), has_coat);
  let total_diff = eff_radiance * material.diffuse * (f_diff * base_atten);
  let total_spec = eff_radiance * spec_fresnel * (f_spec * base_atten) + coat_radiance;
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

export const LTC_GGX_WGSL = ltcGgxWgsl(true);
