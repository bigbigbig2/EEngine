/**
 * Alpha coverage of an alpha-tested (MASK) material as a u8 image (`.ecov`).
 *
 * The alpha output of the material's own compiled appearance program is evaluated by the
 * engine's CPU interpreter (evaluateCompiledAppearance) at every texel of the program's
 * largest coverage texture. Exact whenever alpha depends on that texture alone (a texel
 * table); otherwise the other textures are sampled bilinearly at the texel centre.
 * Reducible = alpha depends only on one UV set through affine sample coordinates and on
 * texture samples; anything else stays MASK.
 *
 * One producer for every consumer: vegetation card geometrization and the offline mesh SDF
 * (engine/tools/vegetation/coverage-descriptor.mjs, engine/tools/offline-mask-coverage.mjs)
 * and the Web cooker mesh SDF (assets/web-cook/WebCookMeshSdf.ts). Read by asset-core
 * Cardify (CoverageImageV5).
 */
import type { AppearanceDecode, AppearanceTextureBinding } from "./AppearanceGraph.js";
import type { CompiledAppearanceGraph } from "./AppearanceGraphCompiler.js";
import { evaluateCompiledAppearance } from "./AppearanceGraphEvaluation.js";
import type { Texture } from "../texture/Texture.js";

export const ECOV_MAGIC = "ECOV0001";
export const ECOV_HEADER_BYTES = 56;

/** glTF sampler wrap -> ECOV wrap (CoverageWrapV5: 0 repeat, 1 clamp, 2 mirror). */
export const ECOV_WRAP_FROM_GLTF: ReadonlyMap<number, number> = new Map([
  [10497, 0],
  [33071, 1],
  [33648, 2]
]);

/** One decoded source image: RGBA8, row 0 at v = 0 (glTF convention). */
export interface AlphaCoverageImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  /** ECOV wrap modes (0 repeat, 1 clamp, 2 mirror). */
  readonly wrapS: number;
  readonly wrapT: number;
}

export type AlphaCoverageAffine = readonly [number, number, number, number, number, number];

export interface AlphaCoverageSampleInfo {
  readonly texture: number;
  readonly readMask: number;
  readonly decode: AppearanceDecode;
  readonly affine: AlphaCoverageAffine;
}

export type AlphaCoverageResult =
  | {
      readonly reducible: true;
      readonly width: number;
      readonly height: number;
      readonly uvSet: number;
      readonly wrapU: number;
      readonly wrapV: number;
      /** Image UV = affine(mesh UV): u' = a·u + b·v + e, v' = c·u + d·v + f. */
      readonly affine: AlphaCoverageAffine;
      readonly texels: Uint8Array;
      readonly exactness: "constant" | "texel-table" | "texel-centre";
      readonly constant?: number;
      readonly samples: readonly AlphaCoverageSampleInfo[];
    }
  | { readonly reducible: false; readonly reason: string };

export interface EvaluateAlphaCoverageInput {
  /** Alpha-only program: selectAppearanceProductProgram(program, { alpha: program.outputs.alpha }). */
  readonly coverage: CompiledAppearanceGraph;
  /** Source texture index of a sampled texture, or undefined when unknown. */
  readonly textureIndexOf: (texture: Texture) => number | undefined;
  /** Decoded images by source texture index. */
  readonly images: ReadonlyMap<number, AlphaCoverageImage>;
  readonly cutoff: number;
}

export function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Decoded texel [0..1]^4 for an appearance binding decode mode. */
export function decodeTexel(
  rgba: Uint8Array,
  offset: number,
  decode: AppearanceDecode
): [number, number, number, number] {
  const r = rgba[offset]! / 255,
    g = rgba[offset + 1]! / 255,
    b = rgba[offset + 2]! / 255,
    a = rgba[offset + 3]! / 255;
  return decode === "srgb-rgb" ? [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), a] : [r, g, b, a];
}

function wrapIndex(i: number, n: number, mode: number): number {
  if (mode === 1) return Math.min(Math.max(i, 0), n - 1);
  if (mode === 2) {
    const p = 2 * n,
      m = ((i % p) + p) % p;
    return m < n ? m : p - 1 - m;
  }
  return ((i % n) + n) % n;
}

/** Bilinear sample of a decoded image at texture UV, glTF row-0-at-v=0 convention. */
export function sampleBilinear(
  image: AlphaCoverageImage,
  u: number,
  v: number,
  decode: AppearanceDecode
): number[] {
  const x = u * image.width - 0.5,
    y = v * image.height - 0.5;
  const x0 = Math.floor(x),
    y0 = Math.floor(y),
    tx = x - x0,
    ty = y - y0;
  const out = [0, 0, 0, 0];
  const taps: readonly (readonly [number, number, number])[] = [
    [0, 0, (1 - tx) * (1 - ty)],
    [1, 0, tx * (1 - ty)],
    [0, 1, (1 - tx) * ty],
    [1, 1, tx * ty]
  ];
  for (const [dx, dy, w] of taps) {
    if (w === 0) continue;
    const ix = wrapIndex(x0 + dx, image.width, image.wrapS),
      iy = wrapIndex(y0 + dy, image.height, image.wrapT);
    const texel = decodeTexel(image.rgba, (iy * image.width + ix) * 4, decode);
    for (let k = 0; k < 4; ++k) out[k]! += texel[k]! * w;
  }
  return out;
}

function clampedFallback(binding: AppearanceTextureBinding): number[] {
  return [...binding.fallback].map((v) => Math.min(Math.max(v, binding.range.low), binding.range.high));
}

/** Affine map uv -> sample UV, recovered by probing and verified at extra points. */
function probeAffines(
  program: CompiledAppearanceGraph,
  inputName: string | undefined,
  sampleIndexOf: (binding: AppearanceTextureBinding) => number
): Map<number, AlphaCoverageAffine> | null {
  const captured = (uv: readonly [number, number]): Map<number, readonly [number, number]> => {
    const seen = new Map<number, readonly [number, number]>();
    evaluateCompiledAppearance(program, {
      inputs: inputName ? { [inputName]: uv } : {},
      sample: (binding, transformed) => {
        seen.set(sampleIndexOf(binding), transformed);
        return clampedFallback(binding);
      }
    });
    return seen;
  };
  const p0 = captured([0, 0]),
    p1 = captured([1, 0]),
    p2 = captured([0, 1]);
  const affines = new Map<number, AlphaCoverageAffine>();
  for (const [index, o] of p0) {
    const a = p1.get(index),
      b = p2.get(index);
    if (!a || !b) return null;
    affines.set(index, [a[0] - o[0], b[0] - o[0], a[1] - o[1], b[1] - o[1], o[0], o[1]]);
  }
  const checks: readonly (readonly [number, number])[] = [
    [0.37, 0.81],
    [-1.25, 2.5],
    [0.5, -0.75],
    [3.0, 3.0]
  ];
  for (const uv of checks) {
    const seen = captured(uv);
    for (const [index, m] of affines) {
      const t = seen.get(index);
      const u = m[0] * uv[0] + m[1] * uv[1] + m[4],
        v = m[2] * uv[0] + m[3] * uv[1] + m[5];
      if (!t || Math.abs(t[0] - u) > 1e-4 || Math.abs(t[1] - v) > 1e-4) return null;
    }
  }
  return affines;
}

function invertAffine([a, b, c, d, e, f]: AlphaCoverageAffine): AlphaCoverageAffine | null {
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [d / det, -b / det, -c / det, a / det, (b * f - d * e) / det, (c * e - a * f) / det];
}

export function encodeEcov(input: {
  readonly width: number;
  readonly height: number;
  readonly uvSet: number;
  readonly wrapU: number;
  readonly wrapV: number;
  readonly cutoff: number;
  readonly affine: AlphaCoverageAffine;
  readonly texels: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(ECOV_HEADER_BYTES + input.texels.length);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 8; ++i) bytes[i] = ECOV_MAGIC.charCodeAt(i);
  [input.width, input.height, input.uvSet, input.wrapU, input.wrapV].forEach((v, i) =>
    view.setUint32(8 + i * 4, v, true)
  );
  view.setFloat32(28, input.cutoff, true);
  input.affine.forEach((v, i) => view.setFloat32(32 + i * 4, v, true));
  bytes.set(input.texels, ECOV_HEADER_BYTES);
  return bytes;
}

export function decodeEcov(bytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly uvSet: number;
  readonly wrapU: number;
  readonly wrapV: number;
  readonly cutoff: number;
  readonly affine: AlphaCoverageAffine;
  readonly texels: Uint8Array;
} {
  if (bytes.byteLength < ECOV_HEADER_BYTES) {
    throw new RangeError("ECOV buffer shorter than header");
  }
  for (let i = 0; i < 8; ++i) {
    if (bytes[i] !== ECOV_MAGIC.charCodeAt(i)) {
      throw new Error("Invalid ECOV magic header");
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const uvSet = view.getUint32(16, true);
  const wrapU = view.getUint32(20, true);
  const wrapV = view.getUint32(24, true);
  const cutoff = view.getFloat32(28, true);
  const affine: AlphaCoverageAffine = [
    view.getFloat32(32, true),
    view.getFloat32(36, true),
    view.getFloat32(40, true),
    view.getFloat32(44, true),
    view.getFloat32(48, true),
    view.getFloat32(52, true)
  ];
  const expected = width * height;
  if (bytes.byteLength < ECOV_HEADER_BYTES + expected) {
    throw new RangeError("ECOV buffer truncated");
  }
  return {
    width,
    height,
    uvSet,
    wrapU,
    wrapV,
    cutoff,
    affine,
    texels: bytes.subarray(ECOV_HEADER_BYTES, ECOV_HEADER_BYTES + expected)
  };
}

/** Evaluates one material's coverage program into a u8 image. */
export function evaluateCoverage({
  coverage,
  textureIndexOf,
  images
}: EvaluateAlphaCoverageInput): AlphaCoverageResult {
  const inputs = coverage.inputs;
  if (inputs.length > 1) return { reducible: false, reason: `alpha reads ${inputs.length} inputs` };
  const input = inputs[0];
  // The UV set comes from the program's coordinate domains, not from the input's name.
  const domains = [
    ...new Set(coverage.instructions.flatMap((instruction) => instruction.coordinateDomains ?? []))
  ];
  if (
    input &&
    (input.width !== 2 ||
      input.domain !== "surface" ||
      domains.length !== 1 ||
      !["uv0", "uv1"].includes(domains[0]!))
  )
    return { reducible: false, reason: `alpha reads input '${input.name}' outside one UV set` };
  const uvSet = domains[0] === "uv1" ? 1 : 0;
  if (coverage.productReads?.length)
    return { reducible: false, reason: "alpha reads a baked appearance product" };
  const samples = coverage.samples;
  const sampleIndexOf = (binding: AppearanceTextureBinding): number =>
    samples.findIndex((s) => s.binding === binding);
  if (samples.length === 0) {
    const value = evaluateCompiledAppearance(coverage, {
      inputs: input ? { [input.name]: [0, 0] } : {},
      sample: () => [1, 1, 1, 1]
    }).alpha![0]!;
    return {
      reducible: true,
      constant: value,
      width: 1,
      height: 1,
      uvSet: 0,
      wrapU: 0,
      wrapV: 0,
      affine: [1, 0, 0, 1, 0, 0],
      texels: Uint8Array.of(Math.round(Math.min(Math.max(value, 0), 1) * 255)),
      exactness: "constant",
      samples: []
    };
  }
  const affines = probeAffines(coverage, input?.name, sampleIndexOf);
  if (!affines || affines.size !== samples.length)
    return { reducible: false, reason: "sample coordinates are not affine in the UV input" };
  const sampleInfo = samples.map((s, index) => ({
    index,
    texture: textureIndexOf(s.binding.texture),
    readMask: s.readMask,
    decode: s.binding.decode,
    affine: affines.get(index)!
  }));
  if (sampleInfo.some((s) => s.texture === undefined || !images.has(s.texture)))
    return { reducible: false, reason: "alpha samples an unknown texture" };
  const imageOf = (texture: number | undefined): AlphaCoverageImage => images.get(texture!)!;
  const primary = sampleInfo.reduce((best, s) => {
    const a = imageOf(s.texture),
      b = imageOf(best.texture);
    return a.width * a.height > b.width * b.height ? s : best;
  });
  const inverse = invertAffine(primary.affine);
  if (!inverse) return { reducible: false, reason: "primary sample coordinates are singular" };
  const image = imageOf(primary.texture);
  const W = image.width,
    H = image.height;
  const texels = new Uint8Array(W * H);
  const quantize = (alpha: number): number => Math.round(Math.min(Math.max(alpha, 0), 1) * 255);
  const evaluateAt = (uv: readonly [number, number], sampleOverride: readonly number[] | undefined): number =>
    evaluateCompiledAppearance(coverage, {
      inputs: input ? { [input.name]: uv } : {},
      sample: (binding, transformed) => {
        const index = sampleIndexOf(binding);
        if (index === primary.index && sampleOverride) return sampleOverride;
        return sampleBilinear(
          imageOf(sampleInfo[index]!.texture),
          transformed[0],
          transformed[1],
          binding.decode
        );
      }
    }).alpha![0]!;
  const texelUv = (x: number, y: number): [number, number] => {
    const u = (x + 0.5) / W,
      v = (y + 0.5) / H;
    return [inverse[0] * u + inverse[1] * v + inverse[4], inverse[2] * u + inverse[3] * v + inverse[5]];
  };
  let exactness: "texel-table" | "texel-centre";
  if (samples.length === 1) {
    // Alpha is a function of the primary texel only: memoize on the channels it reads.
    exactness = "texel-table";
    const memo = new Map<number, number>();
    const mask = primary.readMask;
    for (let y = 0; y < H; ++y)
      for (let x = 0; x < W; ++x) {
        const at = (y * W + x) * 4;
        let key = 0;
        for (let k = 0; k < 4; ++k) if (mask & (1 << k)) key = key * 256 + image.rgba[at + k]!;
        let value = memo.get(key);
        if (value === undefined) {
          value = quantize(evaluateAt(texelUv(x, y), decodeTexel(image.rgba, at, primary.decode)));
          memo.set(key, value);
        }
        texels[y * W + x] = value;
      }
  } else {
    exactness = "texel-centre";
    for (let y = 0; y < H; ++y)
      for (let x = 0; x < W; ++x) {
        const at = (y * W + x) * 4;
        texels[y * W + x] = quantize(evaluateAt(texelUv(x, y), decodeTexel(image.rgba, at, primary.decode)));
      }
  }
  return {
    reducible: true,
    width: W,
    height: H,
    uvSet,
    wrapU: image.wrapS,
    wrapV: image.wrapT,
    affine: primary.affine,
    texels,
    exactness,
    samples: sampleInfo.map(({ texture, readMask, decode, affine }) => ({
      texture: texture!,
      readMask,
      decode,
      affine
    }))
  };
}
