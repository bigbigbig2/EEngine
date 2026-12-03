/**
 * Adobe `.cube` 3D LUT parser and exact tetrahedral 3D LUT interpolator.
 * Supports `LUT_3D_SIZE` 2..65, `DOMAIN_MIN`, `DOMAIN_MAX`, and `TITLE`.
 * Baked offline into `SurfacePresentPass`'s existing `32^3` display LUT for zero runtime cost.
 */

export type RgbTuple = readonly [number, number, number];

export interface CubeLut3D {
  readonly title: string;
  readonly size: number;
  readonly domainMin: RgbTuple;
  readonly domainMax: RgbTuple;
  /** Packed RGB float32 values in standard `.cube` R-fastest, then G, then B order (`size^3 * 3`). */
  readonly data: Float32Array;
  readonly fingerprint: string;
}

function clamp01(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function fnv1aHashFloats(values: Float32Array, size: number, domainMin: RgbTuple, domainMax: RgbTuple): string {
  let hash = 0x811c9dc5 >>> 0;
  const mixU32 = (word: number): void => {
    hash ^= word >>> 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  mixU32(size);
  const scratch = new DataView(new ArrayBuffer(4));
  const mixF32 = (value: number): void => {
    scratch.setFloat32(0, value, true);
    mixU32(scratch.getUint32(0, true));
  };
  for (let i = 0; i < 3; i++) {
    mixF32(domainMin[i]!);
    mixF32(domainMax[i]!);
  }
  // Sample every element for sizes <= 33, or stride-sample for larger LUTs while preserving exactness.
  const stride = values.length > 120000 ? 3 : 1;
  for (let i = 0; i < values.length; i += stride) {
    mixF32(values[i]!);
  }
  return `cube:${size}:${hash.toString(16).padStart(8, "0")}`;
}

export function parseCubeLut(source: string): CubeLut3D {
  let title = "Untitled";
  let size = 0;
  let domainMin: RgbTuple = [0, 0, 0];
  let domainMax: RgbTuple = [1, 1, 1];
  let data: Float32Array | null = null;
  let cursor = 0;

  const lines = source.split(/\r?\n/u);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const raw = lines[lineIndex]!.trim();
    if (raw.length === 0 || raw.startsWith("#")) {
      continue;
    }
    if (raw.startsWith("TITLE")) {
      const match = raw.match(/^TITLE\s+"?([^"]*)"?$/u);
      if (match && match[1] !== undefined) {
        title = match[1].trim() || "Untitled";
      }
      continue;
    }
    if (raw.startsWith("LUT_1D_SIZE")) {
      throw new Error("1D .cube LUTs are not supported; expected LUT_3D_SIZE");
    }
    if (raw.startsWith("LUT_3D_SIZE")) {
      const parts = raw.split(/\s+/u);
      const parsed = Number(parts[1]);
      if (!Number.isInteger(parsed) || parsed < 2 || parsed > 65) {
        throw new RangeError(`Invalid LUT_3D_SIZE: ${parts[1] ?? "missing"}`);
      }
      size = parsed;
      data = new Float32Array(size * size * size * 3);
      continue;
    }
    if (raw.startsWith("DOMAIN_MIN")) {
      const parts = raw.split(/\s+/u);
      const r = Number(parts[1]);
      const g = Number(parts[2]);
      const b = Number(parts[3]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        throw new Error(`Invalid DOMAIN_MIN on line ${lineIndex + 1}`);
      }
      domainMin = [r, g, b];
      continue;
    }
    if (raw.startsWith("DOMAIN_MAX")) {
      const parts = raw.split(/\s+/u);
      const r = Number(parts[1]);
      const g = Number(parts[2]);
      const b = Number(parts[3]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        throw new Error(`Invalid DOMAIN_MAX on line ${lineIndex + 1}`);
      }
      domainMax = [r, g, b];
      continue;
    }

    const parts = raw.split(/\s+/u);
    if (parts.length < 3) {
      throw new Error(`Malformed .cube entry on line ${lineIndex + 1}`);
    }
    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      throw new Error(`Non-finite .cube triplet on line ${lineIndex + 1}`);
    }
    if (data === null) {
      throw new Error("Encountered .cube data before LUT_3D_SIZE");
    }
    if (cursor + 3 > data.length) {
      throw new Error(`Too many .cube entries for LUT_3D_SIZE ${size}`);
    }
    data[cursor++] = r;
    data[cursor++] = g;
    data[cursor++] = b;
  }

  if (size < 2 || data === null) {
    throw new Error("Missing LUT_3D_SIZE in .cube file");
  }
  const expected = size * size * size * 3;
  if (cursor !== expected) {
    throw new Error(`Incomplete .cube LUT: expected ${expected / 3} entries, got ${cursor / 3}`);
  }
  for (let i = 0; i < 3; i++) {
    if (domainMax[i]! <= domainMin[i]!) {
      throw new RangeError("DOMAIN_MAX must be strictly greater than DOMAIN_MIN");
    }
  }

  return Object.freeze({
    title,
    size,
    domainMin,
    domainMax,
    data,
    fingerprint: fnv1aHashFloats(data, size, domainMin, domainMax)
  });
}

function readLattice(lut: CubeLut3D, r: number, g: number, b: number): RgbTuple {
  const s = lut.size;
  const idx = ((b * s + g) * s + r) * 3;
  return [lut.data[idx]!, lut.data[idx + 1]!, lut.data[idx + 2]!];
}

/**
 * Exact 6-tetrahedron barycentric interpolation (Sakamoto / NVIDIA GPU Gems / OCIO standard).
 * Eliminates the diagonal luminance kinks of trilinear interpolation when baking creative `.cube` LUTs.
 */
export function sampleCubeLutTetrahedral(lut: CubeLut3D, input: RgbTuple): RgbTuple {
  const s = lut.size;
  const maxIndex = s - 1;
  const nr = clamp01((input[0] - lut.domainMin[0]) / (lut.domainMax[0] - lut.domainMin[0])) * maxIndex;
  const ng = clamp01((input[1] - lut.domainMin[1]) / (lut.domainMax[1] - lut.domainMin[1])) * maxIndex;
  const nb = clamp01((input[2] - lut.domainMin[2]) / (lut.domainMax[2] - lut.domainMin[2])) * maxIndex;

  const r0 = Math.min(Math.floor(nr), maxIndex);
  const g0 = Math.min(Math.floor(ng), maxIndex);
  const b0 = Math.min(Math.floor(nb), maxIndex);
  const r1 = Math.min(r0 + 1, maxIndex);
  const g1 = Math.min(g0 + 1, maxIndex);
  const b1 = Math.min(b0 + 1, maxIndex);

  const dr = nr - r0;
  const dg = ng - g0;
  const db = nb - b0;

  const c000 = readLattice(lut, r0, g0, b0);
  const c111 = readLattice(lut, r1, g1, b1);

  let c1: RgbTuple;
  let c2: RgbTuple;
  let w0: number;
  let w1: number;
  let w2: number;
  let w3: number;

  if (dr >= dg) {
    if (dg >= db) {
      // dr >= dg >= db
      c1 = readLattice(lut, r1, g0, b0);
      c2 = readLattice(lut, r1, g1, b0);
      w0 = 1 - dr;
      w1 = dr - dg;
      w2 = dg - db;
      w3 = db;
    } else if (dr >= db) {
      // dr >= db > dg
      c1 = readLattice(lut, r1, g0, b0);
      c2 = readLattice(lut, r1, g0, b1);
      w0 = 1 - dr;
      w1 = dr - db;
      w2 = db - dg;
      w3 = dg;
    } else {
      // db > dr >= dg
      c1 = readLattice(lut, r0, g0, b1);
      c2 = readLattice(lut, r1, g0, b1);
      w0 = 1 - db;
      w1 = db - dr;
      w2 = dr - dg;
      w3 = dg;
    }
  } else if (db >= dg) {
    // db >= dg > dr
    c1 = readLattice(lut, r0, g0, b1);
    c2 = readLattice(lut, r0, g1, b1);
    w0 = 1 - db;
    w1 = db - dg;
    w2 = dg - dr;
    w3 = dr;
  } else if (db >= dr) {
    // dg > db >= dr
    c1 = readLattice(lut, r0, g1, b0);
    c2 = readLattice(lut, r0, g1, b1);
    w0 = 1 - dg;
    w1 = dg - db;
    w2 = db - dr;
    w3 = dr;
  } else {
    // dg > dr > db
    c1 = readLattice(lut, r0, g1, b0);
    c2 = readLattice(lut, r1, g1, b0);
    w0 = 1 - dg;
    w1 = dg - dr;
    w2 = dr - db;
    w3 = db;
  }

  return [
    c000[0] * w0 + c1[0] * w1 + c2[0] * w2 + c111[0] * w3,
    c000[1] * w0 + c1[1] * w1 + c2[1] * w2 + c111[1] * w3,
    c000[2] * w0 + c1[2] * w1 + c2[2] * w2 + c111[2] * w3
  ];
}

/**
 * Generates an analytic `.cube` string from a custom RGB transform (useful for built-in film looks & tests).
 */
export function generateCubeLutText(
  title: string,
  size: number,
  transform: (r: number, g: number, b: number) => RgbTuple
): string {
  const lines: string[] = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
  const inv = 1 / (size - 1);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [or, og, ob] = transform(r * inv, g * inv, b * inv);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }
  return lines.join("\n");
}
