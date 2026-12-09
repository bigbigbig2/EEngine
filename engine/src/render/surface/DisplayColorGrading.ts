/**
 * Full Filament-aligned display color grading & tone mapping LUT builder
 * (based on Filament ColorGrading.cpp + GT7ToneMapper + Troy Sobotka AgX + Adobe `.cube` 3D LUT).
 * Scene input works in linear Rec.2020; baked offline into a 32^3 3D LUT for zero runtime cost.
 */
import { sampleCubeLutTetrahedral, type CubeLut3D } from "../post/CubeLutParser.js";
import type { ColorGradingSettings, LutApplicationSpace, ToneMappingMode } from "../post/PostProcessSettings.js";

type Rgb = readonly [number, number, number];
type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

const REC2020_TO_SRGB: Mat3 = [
  1.660491, -0.1245505, -0.0181508, -0.5876411, 1.1328999, -0.1005789, -0.0728499, -0.0083494, 1.1187297
];
const SRGB_TO_REC2020: Mat3 = [
  0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.088, 0.0433, 0.0113, 0.8956
];
const REC2020_TO_P3: Mat3 = [
  1.325984, -0.064249, 0.001639, -0.279603, 1.062031, -0.01901, -0.046381, 0.002218, 1.017371
];
const REC2020_TO_XYZ: Mat3 = [
  0.636953, 0.2626983, 0, 0.1446169, 0.6780088, 0.0280731, 0.1688558, 0.0592929, 1.0608272
];
const XYZ_TO_REC2020: Mat3 = [
  1.7166634, -0.6666738, 0.0176425, -0.3556733, 1.6164557, -0.042777, -0.2533681, 0.0157683, 0.9422433
];
const XYZ_TO_CAT16: Mat3 = [
  0.401288, -0.250268, -0.002079, 0.650173, 1.204414, 0.048952, -0.051461, 0.045854, 0.953127
];
const CAT16_TO_XYZ: Mat3 = [
  1.862068, 0.387527, -0.015841, -1.011255, 0.621447, -0.034123, 0.149187, -0.008974, 1.049964
];

// Troy Sobotka / Blender 4 AgX inset & outset matrices (column-major for sRGB linear input).
const AGX_INSET_MATRIX: Mat3 = [
  0.842479062253094, 0.0423282422610123, 0.0423756549057051,
  0.0784335999999992, 0.878468636469772, 0.0784336,
  0.0792237451477643, 0.0791661274605434, 0.879142973793104
];
const AGX_OUTSET_MATRIX: Mat3 = [
  1.19687900512017, -0.0528968517574562, -0.0529716355144438,
  -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
  -0.0990297440797205, -0.0989611768448433, 1.15107367264116
];
const AGX_MIN_EV = -12.47393;
const AGX_MAX_EV = 4.026069;

const LUMA: Rgb = [0.2627002, 0.6779981, 0.0593017];
const SRGB_LUMA: Rgb = [0.2126, 0.7152, 0.0722];
const D65_LMS: Rgb = [0.975533, 1.016483, 1.084837];
const IDENTITY: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export interface SdrGradeOptions {
  readonly exposureOffsetEv?: number;
  readonly temperature?: number;
  readonly tint?: number;
  readonly slope?: Rgb;
  readonly offset?: Rgb;
  readonly power?: Rgb;
  readonly shadows?: Rgb;
  readonly midtones?: Rgb;
  readonly highlights?: Rgb;
  readonly tonalRanges?: readonly [number, number, number, number];
  readonly channelMixer?: readonly [Rgb, Rgb, Rgb];
  readonly contrast?: number;
  readonly vibrance?: number;
  readonly saturation?: number;
  readonly toneMapping?: ToneMappingMode;
  readonly cubeLut?: CubeLut3D | null;
  readonly lutIntensity?: number;
  readonly lutSpace?: LutApplicationSpace;
  readonly hdrPeakNits?: number;
  readonly hdrPaperWhiteNits?: number;
}

const mul = (m: Mat3, v: Rgb): Rgb => [
  m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
  m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
  m[2] * v[0] + m[5] * v[1] + m[8] * v[2]
];

function compose(a: Mat3, b: Mat3): Mat3 {
  const columns = [mul(a, [b[0], b[1], b[2]]), mul(a, [b[3], b[4], b[5]]), mul(a, [b[6], b[7], b[8]])];
  return columns.flat() as unknown as Mat3;
}

const dot = (a: Rgb, b: Rgb): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mix = (a: number, b: number, w: number): number => a + (b - a) * w;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number): number => {
  const denom = b - a;
  if (Math.abs(denom) < 1e-6) {
    return x >= b ? 1 : 0;
  }
  const t = clamp01((x - a) / denom);
  return t * t * (3 - 2 * t);
};
const map = (v: Rgb, f: (x: number, i: number) => number): Rgb => [f(v[0], 0), f(v[1], 1), f(v[2], 2)];

function srgbOetf(x: number): number {
  const c = clamp01(x);
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

function srgbEotf(x: number): number {
  const c = clamp01(x);
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToLogC(x: number): number {
  return 0.244161 * Math.log10(5.555556 * Math.max(0, x) + 0.047996) + 0.386036;
}

export function logCToLinear(x: number): number {
  return Math.max(0, (10 ** ((x - 0.386036) / 0.244161) - 0.047996) / 5.555556);
}

/** LogC value at linear 0.0 (~0.06403766); remapping display LUT [LOGC_BLACK, 1] -> [0, 1] reclaims dark texels 0..1. */
export const DISPLAY_LUT_LOGC_BLACK = linearToLogC(0);

export function linearToDisplayLutCoord(x: number): number {
  return clamp01((linearToLogC(x) - DISPLAY_LUT_LOGC_BLACK) / (1 - DISPLAY_LUT_LOGC_BLACK));
}

export function displayLutCoordToLinear(u: number): number {
  const logC = DISPLAY_LUT_LOGC_BLACK + clamp01(u) * (1 - DISPLAY_LUT_LOGC_BLACK);
  return logCToLinear(logC);
}

function whiteBalance(temperature: number, tint: number): Mat3 {
  if (temperature === 0 && tint === 0) {
    return IDENTITY;
  }
  const x = 0.31271 - temperature * (temperature < 0 ? 0.0214 : 0.066);
  const y = 2.87 * x - 3 * x * x - 0.275 + tint * 0.066;
  const lms = mul(XYZ_TO_CAT16, [x / y, 1, (1 - x - y) / y]);
  const diagonal: Mat3 = [D65_LMS[0] / lms[0], 0, 0, 0, D65_LMS[1] / lms[1], 0, 0, 0, D65_LMS[2] / lms[2]];
  return compose(
    compose(compose(XYZ_TO_REC2020, CAT16_TO_XYZ), diagonal),
    compose(XYZ_TO_CAT16, REC2020_TO_XYZ)
  );
}

function pqEncode(nits: number): number {
  const y = (Math.max(0, nits) / 10000) ** 0.1593017578125;
  return ((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y)) ** 78.84375;
}

function pqDecode(encoded: number): number {
  const y = Math.max(0, encoded) ** (1 / 78.84375);
  return 10000 * (Math.max(y - 0.8359375, 0) / (18.8515625 - 18.6875 * y)) ** (1 / 0.1593017578125);
}

function rec2020ToIctcp(v: Rgb): Rgb {
  const l = pqEncode(((1688 * v[0] + 2146 * v[1] + 262 * v[2]) * 100) / 4096);
  const m = pqEncode(((683 * v[0] + 2951 * v[1] + 462 * v[2]) * 100) / 4096);
  const s = pqEncode(((99 * v[0] + 309 * v[1] + 3688 * v[2]) * 100) / 4096);
  return [(l + m) * 0.5, (6610 * l - 13613 * m + 7003 * s) / 4096, (17933 * l - 17390 * m - 543 * s) / 4096];
}

function ictcpToRec2020(v: Rgb): Rgb {
  const l = pqDecode(v[0] + 0.00860904 * v[1] + 0.11103 * v[2]);
  const m = pqDecode(v[0] - 0.00860904 * v[1] - 0.11103 * v[2]);
  const s = pqDecode(v[0] + 0.560031 * v[1] - 0.320627 * v[2]);
  return [
    Math.max(0, (3.43661 * l - 2.50645 * m + 0.0698454 * s) / 100),
    Math.max(0, (-0.79133 * l + 1.9836 * m - 0.192271 * s) / 100),
    Math.max(0, (-0.0259499 * l - 0.0989137 * m + 1.12486 * s) / 100)
  ];
}

/**
 * Asymptotic C1-continuous GT7-inspired tone mapper in scene-linear Rec.2020.
 * `peak` and `paperWhite` are in 100-nit units (e.g. SDR: 2.5 / 2.5; HDR 1000 nit: 10.0 / 2.5).
 * Anchoring the subtle filmic toe to `paperWhite` preserves identical shadow/midtone contrast across SDR and HDR,
 * while the generalized rational shoulder asymptotes smoothly to `peak` (6+ stops of highlight roll-off with zero
 * premature flat clipping at 1.47x white) and preserves hue via ICtCp highlight desaturation.
 */
function gt7Rec2020(v: Rgb, peak: number, paperWhite: number): Rgb {
  const s0 = 0.30 * peak;
  const d = Math.max(peak - s0, 1e-4);
  const toeEnd = Math.min(0.26 * paperWhite, s0);
  const toePower = 1.15;
  const shoulderPower = 1.2;
  const invShoulderPower = 1 / shoulderPower;
  const skewed = map(v, (x) => {
    if (x <= 0) {
      return 0;
    }
    if (x >= s0) {
      const u = (x - s0) / d;
      return s0 + d * (u / (1 + u ** shoulderPower) ** invShoulderPower);
    }
    if (x < toeEnd && toeEnd > 1e-5) {
      const w = smoothstep(0, toeEnd, x);
      return mix(toeEnd * (x / toeEnd) ** toePower, x, w);
    }
    return x;
  });
  const original = rec2020ToIctcp(v);
  const mapped = rec2020ToIctcp(skewed);
  const fade = 1 - smoothstep(0.95, 1.22, original[0] / pqEncode(peak * 100));
  const chromatic = ictcpToRec2020([mapped[0], original[1] * fade, original[2] * fade]);
  return map(skewed, (x, i) => Math.min(peak, mix(x, chromatic[i]!, 0.6)));
}

/**
 * Filament GT7 SDR target: 250-nit paper white calibrated to photographic scene-linear units
 * (middle gray 0.18 -> sRGB ~117/255, diffuse white 1.0 -> sRGB ~217/255, smooth asymptotic roll-off past 16.0).
 */
export function gt7SdrRec2020(v: Rgb): Rgb {
  const scaled: Rgb = [v[0] * 2.5, v[1] * 2.5, v[2] * 2.5];
  return map(gt7Rec2020(scaled, 2.5, 2.5), (x) => x / 2.5);
}

function agxDefaultContrastApprox(x: number): number {
  const x2 = x * x;
  const x4 = x2 * x2;
  return (
    15.5 * x4 * x2 -
    40.14 * x4 * x +
    31.96 * x4 -
    6.868 * x2 * x +
    0.4298 * x2 +
    0.1191 * x -
    0.00232
  );
}

/**
 * Troy Sobotka / Blender 4 / Unreal AgX display transform.
 * Naturally rotates and desaturates high-energy warm tungsten & neon highlights smoothly toward white
 * without ACES's orange/yellow plastic shift. Input & output are Linear Rec.2020.
 */
export function agxToneMapRec2020(input: Rgb, punchy: boolean): Rgb {
  const srgbIn = map(mul(REC2020_TO_SRGB, input), (x) => Math.max(0, x));
  const inset = mul(AGX_INSET_MATRIX, srgbIn);
  const logEncoded = map(inset, (x) => {
    const safe = Math.max(x, 1e-10);
    return clamp01((Math.log2(safe) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV));
  });
  const curved = map(logEncoded, (x) => agxDefaultContrastApprox(x));
  let display = map(mul(AGX_OUTSET_MATRIX, curved), clamp01);
  if (punchy) {
    const powered = map(display, (x) => Math.pow(x, 1.35));
    const luma = dot(powered, SRGB_LUMA);
    display = map(powered, (x) => clamp01(luma + 1.4 * (x - luma)));
  }
  // AgX outset produces ~gamma 2.2 display-encoded sRGB; linearize back to Rec.2020 linear.
  const linearSrgb = map(display, (x) => Math.pow(clamp01(x), 2.2));
  return map(mul(SRGB_TO_REC2020, linearSrgb), (x) => Math.max(0, x));
}

function applyChannelMixer(v: Rgb, mixer: readonly [Rgb, Rgb, Rgb]): Rgb {
  const r = Math.max(0, mixer[0][0] * v[0] + mixer[0][1] * v[1] + mixer[0][2] * v[2]);
  const g = Math.max(0, mixer[1][0] * v[0] + mixer[1][1] * v[1] + mixer[1][2] * v[2]);
  const b = Math.max(0, mixer[2][0] * v[0] + mixer[2][1] * v[1] + mixer[2][2] * v[2]);
  return [r, g, b];
}

function applyShadowsMidtonesHighlights(
  v: Rgb,
  shadows: Rgb,
  midtones: Rgb,
  highlights: Rgb,
  ranges: readonly [number, number, number, number]
): Rgb {
  const luma = dot(v, LUMA);
  const shadowWeight = 1 - smoothstep(ranges[0], ranges[1], luma);
  const highlightWeight = smoothstep(ranges[2], ranges[3], luma);
  const midtoneWeight = Math.max(0, 1 - shadowWeight - highlightWeight);
  return [
    Math.max(0, v[0] * (shadows[0] * shadowWeight + midtones[0] * midtoneWeight + highlights[0] * highlightWeight)),
    Math.max(0, v[1] * (shadows[1] * shadowWeight + midtones[1] * midtoneWeight + highlights[1] * highlightWeight)),
    Math.max(0, v[2] * (shadows[2] * shadowWeight + midtones[2] * midtoneWeight + highlights[2] * highlightWeight))
  ];
}

function isIdentityTuple(v: Rgb | undefined, target: number): boolean {
  if (v === undefined) {
    return true;
  }
  return v[0] === target && v[1] === target && v[2] === target;
}

function isIdentityMixer(m: readonly [Rgb, Rgb, Rgb] | undefined): boolean {
  if (m === undefined) {
    return true;
  }
  return (
    m[0][0] === 1 && m[0][1] === 0 && m[0][2] === 0 &&
    m[1][0] === 0 && m[1][1] === 1 && m[1][2] === 0 &&
    m[2][0] === 0 && m[2][1] === 0 && m[2][2] === 1
  );
}

function gradeUntonedRec2020(input: Rgb, options: SdrGradeOptions): Rgb {
  const evGain = options.exposureOffsetEv ? Math.pow(2, options.exposureOffsetEv) : 1;
  let v: Rgb = evGain === 1 ? input : [input[0] * evGain, input[1] * evGain, input[2] * evGain];

  // 1. CAT16 White Balance
  v = map(mul(whiteBalance(options.temperature ?? 0, options.tint ?? 0), v), (x) => Math.max(0, x));

  // 2. 3x3 Channel Mixer (in linear Rec.2020)
  if (!isIdentityMixer(options.channelMixer)) {
    v = applyChannelMixer(v, options.channelMixer!);
  }

  // 3. Filament Shadows / Midtones / Highlights tonal wheels
  if (
    !isIdentityTuple(options.shadows, 1) ||
    !isIdentityTuple(options.midtones, 1) ||
    !isIdentityTuple(options.highlights, 1)
  ) {
    v = applyShadowsMidtonesHighlights(
      v,
      options.shadows ?? [1, 1, 1],
      options.midtones ?? [1, 1, 1],
      options.highlights ?? [1, 1, 1],
      options.tonalRanges ?? [0, 0.333, 0.55, 1]
    );
  }

  // 4. Filament hdrColorAt: LogC -> ASC CDL -> Contrast -> optional LogC .cube LUT -> linear
  const slope = options.slope ?? [1, 1, 1];
  const offset = options.offset ?? [0, 0, 0];
  const power = options.power ?? [1, 1, 1];
  const contrast = options.contrast ?? 1;
  let logC = map(v, (x, i) => {
    let c = linearToLogC(x) * slope[i]! + offset[i]!;
    if (c > 0) {
      c **= power[i]!;
    }
    return c * contrast + 0.4135884 * (1 - contrast);
  });

  if (options.cubeLut && options.lutSpace === "logc" && (options.lutIntensity ?? 1) > 0) {
    const lutAmount = clamp01(options.lutIntensity ?? 1);
    const sampled = sampleCubeLutTetrahedral(options.cubeLut, [
      clamp01(logC[0]),
      clamp01(logC[1]),
      clamp01(logC[2])
    ]);
    logC = [
      mix(logC[0], sampled[0], lutAmount),
      mix(logC[1], sampled[1], lutAmount),
      mix(logC[2], sampled[2], lutAmount)
    ];
  }
  v = map(logC, (c) => logCToLinear(c));

  // 5. Vibrance & Saturation in linear Rec.2020
  const vibrance = options.vibrance ?? 1;
  if (vibrance !== 1) {
    const factor = (vibrance - 1) / (1 + Math.exp(-(v[0] - Math.max(v[1], v[2])) * 3)) + 1;
    const y = dot(v, LUMA);
    v = map(v, (x) => y * (1 - factor) + x * factor);
  }
  const saturation = options.saturation ?? 1;
  if (saturation !== 1) {
    const y = dot(v, LUMA);
    v = map(v, (x) => y + saturation * (x - y));
  }
  return map(v, (x) => Math.max(0, x));
}

export function gradeSdrRec2020(input: Rgb, options: SdrGradeOptions = {}): Rgb {
  const linear = gradeUntonedRec2020(input, options);
  let toned: Rgb;
  switch (options.toneMapping ?? "engine") {
    case "agx":
      toned = agxToneMapRec2020(linear, false);
      break;
    case "agx-punchy":
      toned = agxToneMapRec2020(linear, true);
      break;
    case "neutral":
      toned = neutralToneMap(linear);
      break;
    case "reinhard":
      toned = map(linear, (x) => x / (1 + x));
      break;
    case "aces":
      toned = mul(SRGB_TO_REC2020, threeAcesToneMap(mul(REC2020_TO_SRGB, linear)));
      break;
    default:
      toned = gt7SdrRec2020(linear);
      break;
  }

  // Creative sRGB `.cube` 3D LUT applied after Tone Mapping via exact tetrahedral interpolation
  if (options.cubeLut && (options.lutSpace ?? "srgb") === "srgb" && (options.lutIntensity ?? 1) > 0) {
    const lutAmount = clamp01(options.lutIntensity ?? 1);
    const srgbLinear = mul(REC2020_TO_SRGB, toned);
    const srgbEncoded: Rgb = [srgbOetf(srgbLinear[0]), srgbOetf(srgbLinear[1]), srgbOetf(srgbLinear[2])];
    const sampled = sampleCubeLutTetrahedral(options.cubeLut, srgbEncoded);
    const blendedEncoded: Rgb = [
      mix(srgbEncoded[0], sampled[0], lutAmount),
      mix(srgbEncoded[1], sampled[1], lutAmount),
      mix(srgbEncoded[2], sampled[2], lutAmount)
    ];
    const outLinearSrgb: Rgb = [
      srgbEotf(blendedEncoded[0]),
      srgbEotf(blendedEncoded[1]),
      srgbEotf(blendedEncoded[2])
    ];
    toned = map(mul(SRGB_TO_REC2020, outLinearSrgb), (x) => Math.max(0, x));
  }
  return toned;
}

function threeAcesToneMap(input: Rgb): Rgb {
  const inputMatrix: Mat3 = [
    0.59719, 0.076, 0.0284,
    0.35458, 0.90834, 0.13383,
    0.04823, 0.01566, 0.83777
  ];
  const outputMatrix: Mat3 = [
    1.60475, -0.10208, -0.00327,
    -0.53108, 1.10813, -0.07276,
    -0.07367, -0.00605, 1.07602
  ];
  const color = map(mul(inputMatrix, map(input, (value) => value / 0.6)), (value) => Math.max(0, value));
  const fit = map(color, (value) => {
    const a = value * (value + 0.0245786) - 0.000090537;
    const b = value * (0.983729 * value + 0.432951) + 0.238081;
    return a / b;
  });
  return map(mul(outputMatrix, fit), clamp01);
}

function neutralToneMap(color: Rgb): Rgb {
  const result = [...color] as [number, number, number];
  const minimum = Math.min(...result);
  const offset = minimum < 0.08 ? minimum - 6.25 * minimum * minimum : 0.04;
  for (let index = 0; index < 3; index++) {
    result[index] = Math.max(0, result[index]! - offset);
  }
  const peak = Math.max(...result);
  if (peak < 0.76) {
    return result;
  }
  const distance = 0.24;
  const mappedPeak = 1 - (distance * distance) / (peak + distance - 0.76);
  const compression = mappedPeak / peak;
  const desaturation = 1 - 1 / (0.15 * (peak - mappedPeak) + 1);
  const compressed = result.map((value) => value * compression) as [number, number, number];
  const gray = [mappedPeak, mappedPeak, mappedPeak] as const;
  return [
    mix(compressed[0], gray[0], desaturation),
    mix(compressed[1], gray[1], desaturation),
    mix(compressed[2], gray[2], desaturation)
  ];
}

const P3_LUMA: Rgb = [0.2289746, 0.6917385, 0.0792869];

function neutralToneMapHdr(color: Rgb, headroom: number): Rgb {
  const result = [...color] as [number, number, number];
  const minimum = Math.min(...result);
  const offset = minimum < 0.08 ? minimum - 6.25 * minimum * minimum : 0.04;
  for (let index = 0; index < 3; index++) {
    result[index] = Math.max(0, result[index]! - offset);
  }
  const peak = Math.max(...result);
  const knee = 0.76 * headroom;
  if (peak < knee) {
    return result;
  }
  const distance = 0.24 * headroom;
  const mappedPeak = headroom - (distance * distance) / (peak + distance - knee);
  const compression = mappedPeak / peak;
  const desaturation = 1 - 1 / (0.15 * ((peak - mappedPeak) / Math.max(headroom, 1)) + 1);
  const compressed = result.map((value) => value * compression) as [number, number, number];
  return [
    mix(compressed[0], mappedPeak, desaturation),
    mix(compressed[1], mappedPeak, desaturation),
    mix(compressed[2], mappedPeak, desaturation)
  ];
}

function softGamutMapP3(p3: Rgb): Rgb {
  const minC = Math.min(p3[0], p3[1], p3[2]);
  if (minC >= 0) {
    return p3;
  }
  const luma = Math.max(0, dot(p3, P3_LUMA));
  if (luma <= 1e-6) {
    return [Math.max(0, p3[0]), Math.max(0, p3[1]), Math.max(0, p3[2])];
  }
  const denom = luma - minC;
  const t = denom > 1e-6 ? clamp01(luma / denom) : 0;
  return [
    Math.max(0, luma + (p3[0] - luma) * t),
    Math.max(0, luma + (p3[1] - luma) * t),
    Math.max(0, luma + (p3[2] - luma) * t)
  ];
}

/**
 * Extended linear Display-P3 output; 1.0 denotes `hdrPaperWhiteNits` (default 250 nits).
 * Honors all `toneMapping` modes, configurable peak/paper-white nits, and both LogC and sRGB `.cube` LUTs.
 */
export function gradeHdrP3(input: Rgb, options: SdrGradeOptions = {}): Rgb {
  const peakNits = Math.max(250, Math.min(10000, options.hdrPeakNits ?? 1000));
  const paperWhiteNits = Math.max(80, Math.min(peakNits, options.hdrPaperWhiteNits ?? 250));
  const peakRel100 = peakNits / 100;
  const paperRel100 = paperWhiteNits / 100;
  const headroom = peakNits / paperWhiteNits;

  const linear = gradeUntonedRec2020(input, options);
  let extendedRec2020: Rgb;
  switch (options.toneMapping ?? "engine") {
    case "agx": {
      const scaled = map(linear, (x) => x / headroom);
      extendedRec2020 = map(agxToneMapRec2020(scaled, false), (x) => x * headroom);
      break;
    }
    case "agx-punchy": {
      const scaled = map(linear, (x) => x / headroom);
      extendedRec2020 = map(agxToneMapRec2020(scaled, true), (x) => x * headroom);
      break;
    }
    case "aces": {
      const scaled = map(linear, (x) => x / headroom);
      const srgbMapped = threeAcesToneMap(mul(REC2020_TO_SRGB, scaled));
      extendedRec2020 = map(mul(SRGB_TO_REC2020, srgbMapped), (x) => Math.max(0, x) * headroom);
      break;
    }
    case "neutral":
      extendedRec2020 = neutralToneMapHdr(linear, headroom);
      break;
    case "reinhard":
      extendedRec2020 = map(linear, (x) => x / (1 + x / headroom));
      break;
    default: {
      const scaled: Rgb = [linear[0] * paperRel100, linear[1] * paperRel100, linear[2] * paperRel100];
      extendedRec2020 = map(gt7Rec2020(scaled, peakRel100, paperRel100), (x) => x / paperRel100);
      break;
    }
  }

  // Apply creative sRGB `.cube` 3D LUT via headroom decomposition so HDR highlights > 1.0 are preserved.
  if (options.cubeLut && (options.lutSpace ?? "srgb") === "srgb" && (options.lutIntensity ?? 1) > 0) {
    const lutAmount = clamp01(options.lutIntensity ?? 1);
    const peakChannel = Math.max(extendedRec2020[0], extendedRec2020[1], extendedRec2020[2]);
    if (peakChannel > 1e-6) {
      const hdrFactor = Math.max(1, peakChannel);
      const baseRec2020: Rgb = [
        extendedRec2020[0] / hdrFactor,
        extendedRec2020[1] / hdrFactor,
        extendedRec2020[2] / hdrFactor
      ];
      const srgbLinear = mul(REC2020_TO_SRGB, baseRec2020);
      const srgbClamped: Rgb = [clamp01(srgbLinear[0]), clamp01(srgbLinear[1]), clamp01(srgbLinear[2])];
      const clampedInRec2020 = mul(SRGB_TO_REC2020, srgbClamped);
      const wideGamutDelta: Rgb = [
        baseRec2020[0] - clampedInRec2020[0],
        baseRec2020[1] - clampedInRec2020[1],
        baseRec2020[2] - clampedInRec2020[2]
      ];
      const srgbEncoded: Rgb = [srgbOetf(srgbClamped[0]), srgbOetf(srgbClamped[1]), srgbOetf(srgbClamped[2])];
      const sampled = sampleCubeLutTetrahedral(options.cubeLut, srgbEncoded);
      const blendedEncoded: Rgb = [
        mix(srgbEncoded[0], sampled[0], lutAmount),
        mix(srgbEncoded[1], sampled[1], lutAmount),
        mix(srgbEncoded[2], sampled[2], lutAmount)
      ];
      const gradedLinearSrgb: Rgb = [
        srgbEotf(blendedEncoded[0]),
        srgbEotf(blendedEncoded[1]),
        srgbEotf(blendedEncoded[2])
      ];
      const gradedRec2020 = mul(SRGB_TO_REC2020, gradedLinearSrgb);
      extendedRec2020 = [
        Math.max(0, gradedRec2020[0] + wideGamutDelta[0]) * hdrFactor,
        Math.max(0, gradedRec2020[1] + wideGamutDelta[1]) * hdrFactor,
        Math.max(0, gradedRec2020[2] + wideGamutDelta[2]) * hdrFactor
      ];
    }
  }

  return softGamutMapP3(mul(REC2020_TO_P3, extendedRec2020));
}

export function colorGradingOptionsFromSettings(settings: Readonly<ColorGradingSettings>): SdrGradeOptions {
  return {
    exposureOffsetEv: settings.exposureOffsetEv,
    temperature: settings.temperature,
    tint: settings.tint,
    slope: settings.slope,
    offset: settings.offset,
    power: settings.power,
    shadows: settings.shadows,
    midtones: settings.midtones,
    highlights: settings.highlights,
    tonalRanges: settings.tonalRanges,
    channelMixer: settings.channelMixer,
    contrast: settings.contrast,
    vibrance: settings.vibrance,
    saturation: settings.saturation,
    toneMapping: settings.toneMapping,
    cubeLut: settings.cubeLut,
    lutIntensity: settings.lutIntensity,
    lutSpace: settings.lutSpace,
    hdrPeakNits: settings.hdrPeakNits,
    hdrPaperWhiteNits: settings.hdrPaperWhiteNits
  };
}

export function colorGradingFingerprint(options: SdrGradeOptions): string {
  const f = (n: number | undefined, fallback: number): string => Math.fround(n ?? fallback).toString();
  const rgb = (v: Rgb | undefined, def: Rgb): string =>
    `${f(v?.[0], def[0])},${f(v?.[1], def[1])},${f(v?.[2], def[2])}`;
  const ranges = options.tonalRanges ?? [0, 0.333, 0.55, 1];
  const cm = options.channelMixer;
  return [
    options.toneMapping ?? "engine",
    f(options.exposureOffsetEv, 0),
    f(options.temperature, 0),
    f(options.tint, 0),
    f(options.contrast, 1),
    f(options.vibrance, 1),
    f(options.saturation, 1),
    rgb(options.slope, [1, 1, 1]),
    rgb(options.offset, [0, 0, 0]),
    rgb(options.power, [1, 1, 1]),
    rgb(options.shadows, [1, 1, 1]),
    rgb(options.midtones, [1, 1, 1]),
    rgb(options.highlights, [1, 1, 1]),
    `${f(ranges[0], 0)},${f(ranges[1], 0.333)},${f(ranges[2], 0.55)},${f(ranges[3], 1)}`,
    cm ? `${rgb(cm[0], [1, 0, 0])};${rgb(cm[1], [0, 1, 0])};${rgb(cm[2], [0, 0, 1])}` : "id",
    options.cubeLut ? `${options.cubeLut.fingerprint}@${f(options.lutIntensity, 1)}:${options.lutSpace ?? "srgb"}` : "nolut",
    `${f(options.hdrPeakNits, 1000)}/${f(options.hdrPaperWhiteNits, 250)}`
  ].join("|");
}

export function buildSdrDisplayLut(size: number, options: SdrGradeOptions = {}): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(size) || size < 2 || size > 64) {
    throw new RangeError("SDR LUT size");
  }
  const data = new Uint8Array(new ArrayBuffer(size ** 3 * 4));
  let out = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const linear: Rgb = [
          displayLutCoordToLinear(r / (size - 1)),
          displayLutCoordToLinear(g / (size - 1)),
          displayLutCoordToLinear(b / (size - 1))
        ];
        const graded = mul(REC2020_TO_SRGB, gradeSdrRec2020(linear, options));
        for (const c of graded) {
          data[out++] = Math.round(srgbOetf(c) * 255);
        }
        data[out++] = 255;
      }
    }
  }
  return data;
}

/** rgba16float LUT preserves values above 1 for extended HDR presentation. */
export function buildHdrDisplayLut(size: number, options: SdrGradeOptions = {}): Uint16Array<ArrayBuffer> {
  if (!Number.isInteger(size) || size < 2 || size > 64) {
    throw new RangeError("HDR LUT size");
  }
  const data = new Uint16Array(new ArrayBuffer(size ** 3 * 8));
  let out = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const linear: Rgb = [
          displayLutCoordToLinear(r / (size - 1)),
          displayLutCoordToLinear(g / (size - 1)),
          displayLutCoordToLinear(b / (size - 1))
        ];
        for (const value of gradeHdrP3(linear, options)) {
          data[out++] = floatToHalf(value);
        }
        data[out++] = 0x3c00;
      }
    }
  }
  return data;
}

function floatToHalf(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value <= 0) {
    return 0;
  }
  const bytes = new ArrayBuffer(4);
  const bits = new DataView(bytes);
  bits.setFloat32(0, Math.min(value, 65504), true);
  const word = bits.getUint32(0, true);
  const exponent = ((word >>> 23) & 0xff) - 127 + 15;
  const mantissa = word & 0x7fffff;
  if (exponent <= 0) {
    return exponent < -10 ? 0 : (mantissa | 0x800000) >>> (14 - exponent);
  }
  if (exponent >= 31) {
    return 0x7bff;
  }
  return (exponent << 10) | (mantissa >>> 13);
}
