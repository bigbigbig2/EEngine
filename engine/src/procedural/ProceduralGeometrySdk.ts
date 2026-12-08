import { Geometry } from "../geometry/Geometry.js";
import { Attribute } from "../geometry/Attribute.js";
import { GeometryBuilder } from "../geometry/GeometryBuilder.js";
import { GeometryAttribute } from "../geometry/GeometryAttribute.js";
import { Texture, TextureImage } from "../texture/Texture.js";
import { TextureFlags } from "../texture/TextureFlags.js";

export type Vec2Tuple = readonly [number, number];
export type Vec3Tuple = readonly [number, number, number];

/**
 * Mutable intermediate mesh part used by procedural CAD & nature builders before
 * tangents are computed and sealed into an immutable EEngine `Geometry`.
 */
export interface ProceduralPart {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly colorChannels: 3 | 4;
  readonly indices: Uint32Array;
}

export interface PartTransform {
  readonly position?: Vec3Tuple;
  /** XYZ intrinsic Euler angles in radians. */
  readonly rotation?: Vec3Tuple;
  readonly scale?: number | Vec3Tuple;
}

export interface HardSurfaceStyleOptions {
  /** Base linear vertex tint multiplied with texture albedo (default [1, 1, 1]). */
  readonly tint?: Vec3Tuple;
  /** Automatic edge-wear brightening on beveled normals (0..1, default 0.35). */
  readonly edgeWear?: number;
  /** Ground/vertical AO darkening strength (0..1, default 0.22). */
  readonly ambientOcclusion?: number;
  /** Pivot alignment along Y ("center" | "bottom", default "center"). */
  readonly anchor?: "center" | "bottom";
  /** Optional world-metric UV multiplier (default 1 = 1 UV unit per meter). */
  readonly uvScale?: number;
  /** Optional transform applied in-place before returning. */
  readonly transform?: PartTransform;
  /** Deterministic seed for micro vertex-color wear variation. */
  readonly seed?: number;
}

export function createDeterministicRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(e0: number, e1: number, x: number): number {
  if (e0 === e1) {
    return x < e0 ? 0 : 1;
  }
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function hash3(x: number, y: number, z: number, seed = 0): number {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 1.37) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * Builds a column-major 4x4 TRS transform matrix matching EEngine `InstanceSet` layout.
 */
export function composeInstanceMatrix4(
  position: Vec3Tuple,
  rotationY: number,
  scale: number | Vec3Tuple = 1,
  rotationX = 0,
  rotationZ = 0
): Float32Array {
  const sx = typeof scale === "number" ? scale : scale[0];
  const sy = typeof scale === "number" ? scale : scale[1];
  const sz = typeof scale === "number" ? scale : scale[2];

  const cx = Math.cos(rotationX);
  const snx = Math.sin(rotationX);
  const cy = Math.cos(rotationY);
  const sny = Math.sin(rotationY);
  const cz = Math.cos(rotationZ);
  const snz = Math.sin(rotationZ);

  // R = Ry * Rx * Rz (standard YXZ yaw-pitch-roll)
  const m00 = (cy * cz + sny * snx * snz) * sx;
  const m10 = (cx * snz) * sx;
  const m20 = (-sny * cz + cy * snx * snz) * sx;

  const m01 = (-cy * snz + sny * snx * cz) * sy;
  const m11 = (cx * cz) * sy;
  const m21 = (sny * snz + cy * snx * cz) * sy;

  const m02 = (sny * cx) * sz;
  const m12 = (-snx) * sz;
  const m22 = (cy * cx) * sz;

  const out = new Float32Array(16);
  out[0] = m00;
  out[1] = m10;
  out[2] = m20;
  out[3] = 0;
  out[4] = m01;
  out[5] = m11;
  out[6] = m21;
  out[7] = 0;
  out[8] = m02;
  out[9] = m12;
  out[10] = m22;
  out[11] = 0;
  out[12] = position[0];
  out[13] = position[1];
  out[14] = position[2];
  out[15] = 1;
  return out;
}

/**
 * Applies an affine TRS transform in-place to a `ProceduralPart` (including inverse-transpose normals).
 */
export function transformPart(part: ProceduralPart, transform?: PartTransform): ProceduralPart {
  if (!transform) {
    return part;
  }
  const pos = transform.position ?? [0, 0, 0];
  const rot = transform.rotation ?? [0, 0, 0];
  const sc = transform.scale ?? 1;
  const sx = typeof sc === "number" ? sc : sc[0];
  const sy = typeof sc === "number" ? sc : sc[1];
  const sz = typeof sc === "number" ? sc : sc[2];

  const cx = Math.cos(rot[0]);
  const snx = Math.sin(rot[0]);
  const cy = Math.cos(rot[1]);
  const sny = Math.sin(rot[1]);
  const cz = Math.cos(rot[2]);
  const snz = Math.sin(rot[2]);

  // Rotation matrix R = Rz * Ry * Rx
  const r00 = cy * cz;
  const r01 = snx * sny * cz - cx * snz;
  const r02 = cx * sny * cz + snx * snz;
  const r10 = cy * snz;
  const r11 = snx * sny * snz + cx * cz;
  const r12 = cx * sny * snz - snx * cz;
  const r20 = -sny;
  const r21 = snx * cy;
  const r22 = cx * cy;

  const isx = Math.abs(sx) > 1e-6 ? 1 / sx : 1;
  const isy = Math.abs(sy) > 1e-6 ? 1 / sy : 1;
  const isz = Math.abs(sz) > 1e-6 ? 1 / sz : 1;

  const count = part.positions.length / 3;
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const px = part.positions[o]! * sx;
    const py = part.positions[o + 1]! * sy;
    const pz = part.positions[o + 2]! * sz;
    part.positions[o] = r00 * px + r01 * py + r02 * pz + pos[0];
    part.positions[o + 1] = r10 * px + r11 * py + r12 * pz + pos[1];
    part.positions[o + 2] = r20 * px + r21 * py + r22 * pz + pos[2];

    const nx = part.normals[o]! * isx;
    const ny = part.normals[o + 1]! * isy;
    const nz = part.normals[o + 2]! * isz;
    const rnx = r00 * nx + r01 * ny + r02 * nz;
    const rny = r10 * nx + r11 * ny + r12 * nz;
    const rnz = r20 * nx + r21 * ny + r22 * nz;
    const invLen = 1 / Math.max(1e-6, Math.hypot(rnx, rny, rnz));
    part.normals[o] = rnx * invLen;
    part.normals[o + 1] = rny * invLen;
    part.normals[o + 2] = rnz * invLen;
  }

  // Flip triangle winding if reflection scale is negative.
  if (sx * sy * sz < 0) {
    for (let i = 0; i < part.indices.length; i += 3) {
      const tmp = part.indices[i + 1]!;
      part.indices[i + 1] = part.indices[i + 2]!;
      part.indices[i + 2] = tmp;
    }
  }
  return part;
}

/**
 * Merges multiple `ProceduralPart` objects into a single unified part.
 */
export function mergeProceduralParts(parts: readonly ProceduralPart[]): ProceduralPart {
  if (parts.length === 0) {
    throw new RangeError("mergeProceduralParts requires at least one part");
  }
  const colorChannels: 3 | 4 = parts.some((p) => p.colorChannels === 4) ? 4 : 3;
  let totalVerts = 0;
  let totalIndices = 0;
  for (const part of parts) {
    totalVerts += part.positions.length / 3;
    totalIndices += part.indices.length;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const colors = new Float32Array(totalVerts * colorChannels);
  const indices = new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const part of parts) {
    const vCount = part.positions.length / 3;
    positions.set(part.positions, vOffset * 3);
    normals.set(part.normals, vOffset * 3);
    uvs.set(part.uvs, vOffset * 2);

    if (part.colorChannels === colorChannels) {
      colors.set(part.colors, vOffset * colorChannels);
    } else {
      for (let i = 0; i < vCount; i++) {
        const dst = (vOffset + i) * 4;
        const src = i * 3;
        colors[dst] = part.colors[src]!;
        colors[dst + 1] = part.colors[src + 1]!;
        colors[dst + 2] = part.colors[src + 2]!;
        colors[dst + 3] = 1.0;
      }
    }

    for (let i = 0; i < part.indices.length; i++) {
      indices[iOffset + i] = part.indices[i]! + vOffset;
    }
    vOffset += vCount;
    iOffset += part.indices.length;
  }

  return { positions, normals, uvs, colors, colorChannels, indices };
}

/**
 * Converts a `ProceduralPart` (or list of parts) into an immutable EEngine `Geometry`
 * with valid MikkTSpace-compatible tangents ready for WASM Virtual Geometry & GI SDF cooking.
 */
export function finalizeProceduralGeometry(
  sourceId: string,
  input: ProceduralPart | readonly ProceduralPart[]
): Geometry {
  const merged = Array.isArray(input) ? mergeProceduralParts(input) : (input as ProceduralPart);
  const builder = new GeometryBuilder();
  builder.name = sourceId;
  builder.index = Attribute.from(merged.indices, 1, "index");
  builder.addAttribute(Attribute.from(merged.positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(merged.normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(merged.uvs, 2, GeometryAttribute.Uv0));
  builder.addAttribute(Attribute.from(merged.colors, merged.colorChannels, GeometryAttribute.Color));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

function bakeHardSurfaceVertexColors(
  positions: Float32Array,
  normals: Float32Array,
  minY: number,
  maxY: number,
  options: HardSurfaceStyleOptions
): Float32Array {
  const count = positions.length / 3;
  const colors = new Float32Array(count * 3);
  const tint = options.tint ?? [1, 1, 1];
  const edgeWear = options.edgeWear ?? 0.35;
  const aoStrength = options.ambientOcclusion ?? 0.22;
  const seed = options.seed ?? 17;
  const spanY = Math.max(1e-4, maxY - minY);

  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const px = positions[o]!;
    const py = positions[o + 1]!;
    const pz = positions[o + 2]!;
    const nx = normals[o]!;
    const ny = normals[o + 1]!;
    const nz = normals[o + 2]!;

    // Hemisphere + ground-proximity structural AO.
    const yNorm = clamp((py - minY) / spanY, 0, 1);
    const hemi = 0.5 + 0.5 * ny;
    const groundAo = lerp(1.0 - aoStrength, 1.0, smoothstep(0.0, 0.35, yNorm));
    const hemiAo = lerp(1.0 - aoStrength * 0.75, 1.0, hemi);
    let shade = groundAo * hemiAo;

    // Subtle spatial grain so adjacent flat panels never read artificially uniform.
    shade *= 0.94 + 0.12 * hash3(Math.round(px * 32), Math.round(py * 32), Math.round(pz * 32), seed);

    // Automatic bevel edge-wear brightening whenever normal lies off pure cardinal axes.
    const maxAxis = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz));
    if (edgeWear > 0 && maxAxis < 0.94) {
      const wearNoise = hash3(Math.round(px * 120), Math.round(py * 120), Math.round(pz * 120), seed + 91);
      const chip = smoothstep(0.45, 0.95, wearNoise);
      shade *= 1.0 + edgeWear * (0.28 + 0.72 * chip);
    }

    colors[o] = clamp(tint[0] * shade, 0, 2.0);
    colors[o + 1] = clamp(tint[1] * shade, 0, 2.0);
    colors[o + 2] = clamp(tint[2] * shade, 0, 2.0);
  }
  return colors;
}

/**
 * Hard-surface CAD primitive: 3x3x3 chamfered/beveled box with real edge highlights,
 * world-metric planar UVs, and automatic bevel edge-wear vertex shading.
 */
export function createBeveledBoxPart(
  width: number,
  height: number,
  depth: number,
  bevel = 0.025,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const hd = depth * 0.5;
  const b = Math.min(Math.max(0.001, bevel), hw - 1e-4, hh - 1e-4, hd - 1e-4);
  const uvScale = options.uvScale ?? 1.0;

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const gridPts = (half: number): readonly [number, number, number, number] => [
    -half,
    -(half - b),
    half - b,
    half
  ];
  const xs = gridPts(hw);
  const ys = gridPts(hh);
  const zs = gridPts(hd);

  // Build 6 faces with 3x3 quads each, projecting edge rings onto the rounded inner core.
  const faces: readonly {
    readonly axisU: 0 | 1 | 2;
    readonly axisV: 0 | 1 | 2;
    readonly axisN: 0 | 1 | 2;
    readonly uVals: readonly [number, number, number, number];
    readonly vVals: readonly [number, number, number, number];
    readonly nVal: number;
    readonly flipU: boolean;
    readonly flipV: boolean;
  }[] = [
    { axisU: 2, axisV: 1, axisN: 0, uVals: zs, vVals: ys, nVal: hw, flipU: true, flipV: true },
    { axisU: 2, axisV: 1, axisN: 0, uVals: zs, vVals: ys, nVal: -hw, flipU: false, flipV: true },
    { axisU: 0, axisV: 2, axisN: 1, uVals: xs, vVals: zs, nVal: hh, flipU: false, flipV: false },
    { axisU: 0, axisV: 2, axisN: 1, uVals: xs, vVals: zs, nVal: -hh, flipU: false, flipV: true },
    { axisU: 0, axisV: 1, axisN: 2, uVals: xs, vVals: ys, nVal: hd, flipU: false, flipV: true },
    { axisU: 0, axisV: 1, axisN: 2, uVals: xs, vVals: ys, nVal: -hd, flipU: true, flipV: true }
  ];

  const innerX = hw - b;
  const innerY = hh - b;
  const innerZ = hd - b;
  const pt = [0, 0, 0];

  for (const face of faces) {
    const baseVertex = positions.length / 3;
    const faceSign = face.nVal >= 0 ? 1 : -1;
    for (let row = 0; row < 4; row++) {
      const vr = face.flipV ? 3 - row : row;
      for (let col = 0; col < 4; col++) {
        const uc = face.flipU ? 3 - col : col;
        pt[face.axisU] = face.uVals[uc]!;
        pt[face.axisV] = face.vVals[vr]!;
        pt[face.axisN] = face.nVal;

        const cx = clamp(pt[0]!, -innerX, innerX);
        const cy = clamp(pt[1]!, -innerY, innerY);
        const cz = clamp(pt[2]!, -innerZ, innerZ);
        const dx = pt[0]! - cx;
        const dy = pt[1]! - cy;
        const dz = pt[2]! - cz;
        const dist = Math.hypot(dx, dy, dz);

        let px = pt[0]!;
        let py = pt[1]!;
        let pz = pt[2]!;
        let nx = 0;
        let ny = 0;
        let nz = 0;

        const onOuterX = Math.abs(px) >= hw - 1e-5 ? 1 : 0;
        const onOuterY = Math.abs(py) >= hh - 1e-5 ? 1 : 0;
        const onOuterZ = Math.abs(pz) >= hd - 1e-5 ? 1 : 0;

        if (dist > 1e-7 && onOuterX + onOuterY + onOuterZ >= 2) {
          nx = dx / dist;
          ny = dy / dist;
          nz = dz / dist;
          px = cx + nx * b;
          py = cy + ny * b;
          pz = cz + nz * b;
        } else {
          if (face.axisN === 0) {
            nx = faceSign;
          } else if (face.axisN === 1) {
            ny = faceSign;
          } else {
            nz = faceSign;
          }
        }

        positions.push(px, py, pz);
        normals.push(nx, ny, nz);

        // Metric box-projection UVs aligned to dominant normal axis.
        const ax = Math.abs(nx);
        const ay = Math.abs(ny);
        const az = Math.abs(nz);
        if (ax >= ay && ax >= az) {
          uvs.push(pz * uvScale, py * uvScale);
        } else if (ay >= ax && ay >= az) {
          uvs.push(px * uvScale, pz * uvScale);
        } else {
          uvs.push(px * uvScale, py * uvScale);
        }
      }
    }

    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        const a = baseVertex + row * 4 + col;
        const bIdx = baseVertex + (row + 1) * 4 + col;
        const c = baseVertex + (row + 1) * 4 + (col + 1);
        const d = baseVertex + row * 4 + (col + 1);
        indices.push(a, bIdx, d, bIdx, c, d);
      }
    }
  }

  const posArr = new Float32Array(positions);
  if (options.anchor === "bottom") {
    for (let i = 1; i < posArr.length; i += 3) {
      posArr[i] = posArr[i]! + hh;
    }
  }
  const nrmArr = new Float32Array(normals);
  const uvArr = new Float32Array(uvs);
  const minY = options.anchor === "bottom" ? 0 : -hh;
  const maxY = options.anchor === "bottom" ? height : hh;
  const colors = bakeHardSurfaceVertexColors(posArr, nrmArr, minY, maxY, options);

  return transformPart(
    {
      positions: posArr,
      normals: nrmArr,
      uvs: uvArr,
      colors,
      colorChannels: 3,
      indices: new Uint32Array(indices)
    },
    options.transform
  );
}

/**
 * Hard-surface CAD primitive: analytical lathe revolution from a 2D `[radius, y]` profile.
 * Automatically computes segment normals and sharp vs chamfered transitions.
 */
export function createLathePart(
  profile: readonly Vec2Tuple[],
  segments = 20,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  if (profile.length < 2) {
    throw new RangeError("createLathePart requires at least 2 profile points");
  }
  const uvScale = options.uvScale ?? 1.0;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  let minY = Infinity;
  let maxY = -Infinity;
  let arcV = 0;
  let baseVert = 0;

  for (let seg = 0; seg < profile.length - 1; seg++) {
    const [r0, y0] = profile[seg]!;
    const [r1, y1] = profile[seg + 1]!;
    const dr = r1 - r0;
    const dy = y1 - y0;
    const segLen = Math.hypot(dr, dy);
    if (segLen < 1e-6) {
      continue;
    }
    minY = Math.min(minY, y0, y1);
    maxY = Math.max(maxY, y0, y1);

    // Outward normal in (r, y) plane for ascending profile (y0 -> y1) or cap (r0 -> r1).
    const nr = dy / segLen;
    const ny = -dr / segLen;
    const circum = Math.PI * (r0 + r1);

    for (let i = 0; i <= segments; i++) {
      const uFrac = i / segments;
      const theta = uFrac * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      // Emit bottom and top ring vertices for sharp crease separation per segment.
      const v0 = arcV * uvScale;
      const v1 = (arcV + segLen) * uvScale;
      const uCoord = uFrac * Math.max(0.25, circum) * uvScale;

      positions.push(r0 * cosT, y0, r0 * sinT);
      normals.push(nr * cosT, ny, nr * sinT);
      uvs.push(uCoord, v0);

      positions.push(r1 * cosT, y1, r1 * sinT);
      normals.push(nr * cosT, ny, nr * sinT);
      uvs.push(uCoord, v1);
    }

    for (let i = 0; i < segments; i++) {
      const a = baseVert + i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      // Right-handed CCW outward winding around +Y axis.
      indices.push(a, b, c, c, b, d);
    }
    baseVert += (segments + 1) * 2;
    arcV += segLen;
  }

  const posArr = new Float32Array(positions);
  if (options.anchor === "bottom" && Number.isFinite(minY)) {
    for (let i = 1; i < posArr.length; i += 3) {
      posArr[i] = posArr[i]! - minY;
    }
    maxY -= minY;
    minY = 0;
  }
  const nrmArr = new Float32Array(normals);
  const colors = bakeHardSurfaceVertexColors(posArr, nrmArr, minY, maxY, options);

  return transformPart(
    {
      positions: posArr,
      normals: nrmArr,
      uvs: new Float32Array(uvs),
      colors,
      colorChannels: 3,
      indices: new Uint32Array(indices)
    },
    options.transform
  );
}

/**
 * Convenience CAD cylinder with optional chamfered end rims.
 */
export function createCylinderPart(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  segments = 20,
  bevel = 0.012,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  const hh = height * 0.5;
  const b = Math.min(Math.max(0, bevel), radiusTop * 0.45, radiusBottom * 0.45, height * 0.25);
  const profile: Vec2Tuple[] =
    b > 1e-4
      ? [
          [0, -hh],
          [Math.max(0.001, radiusBottom - b), -hh],
          [radiusBottom, -hh + b],
          [radiusTop, hh - b],
          [Math.max(0.001, radiusTop - b), hh],
          [0, hh]
        ]
      : [
          [0, -hh],
          [radiusBottom, -hh],
          [radiusTop, hh],
          [0, hh]
        ];
  return createLathePart(profile, segments, options);
}

/**
 * Hard-surface CAD primitive: sweeps a circular pipe/cable along a 3D Catmull-Rom curve
 * using a twist-free Parallel Transport Frame.
 */
export function createTubeSweepPart(
  controlPoints: readonly Vec3Tuple[],
  radius: number,
  radialSegments = 10,
  tubularSegments = 24,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  if (controlPoints.length < 2) {
    throw new RangeError("createTubeSweepPart requires at least 2 control points");
  }
  const uvScale = options.uvScale ?? 1.0;

  const evalCatmull = (tGlobal: number): [number, number, number] => {
    const n = controlPoints.length - 1;
    const scaled = clamp(tGlobal, 0, 1) * n;
    const seg = Math.min(n - 1, Math.floor(scaled));
    const t = scaled - seg;
    const p0 = controlPoints[Math.max(0, seg - 1)]!;
    const p1 = controlPoints[seg]!;
    const p2 = controlPoints[seg + 1]!;
    const p3 = controlPoints[Math.min(n, seg + 2)]!;
    const t2 = t * t;
    const t3 = t2 * t;
    const cr = (a: number, b: number, c: number, d: number) =>
      0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
    return [cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1]), cr(p0[2], p1[2], p2[2], p3[2])];
  };

  const centers: [number, number, number][] = [];
  const tangents: [number, number, number][] = [];
  const lengths: number[] = [0];
  for (let i = 0; i <= tubularSegments; i++) {
    const pt = evalCatmull(i / tubularSegments);
    centers.push(pt);
    if (i > 0) {
      const prev = centers[i - 1]!;
      lengths.push(lengths[i - 1]! + Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]));
    }
  }
  for (let i = 0; i <= tubularSegments; i++) {
    const prev = centers[Math.max(0, i - 1)]!;
    const next = centers[Math.min(tubularSegments, i + 1)]!;
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const dz = next[2] - prev[2];
    const inv = 1 / Math.max(1e-6, Math.hypot(dx, dy, dz));
    tangents.push([dx * inv, dy * inv, dz * inv]);
  }

  // Parallel Transport Frame initialization.
  const t0 = tangents[0]!;
  let refX = 0;
  let refY = 1;
  let refZ = 0;
  if (Math.abs(t0[1]) > 0.92) {
    refX = 1;
    refY = 0;
    refZ = 0;
  }
  let bx = t0[1] * refZ - t0[2] * refY;
  let by = t0[2] * refX - t0[0] * refZ;
  let bz = t0[0] * refY - t0[1] * refX;
  const invB0 = 1 / Math.max(1e-6, Math.hypot(bx, by, bz));
  bx *= invB0;
  by *= invB0;
  bz *= invB0;
  let nx = by * t0[2] - bz * t0[1];
  let ny = bz * t0[0] - bx * t0[2];
  let nz = bx * t0[1] - by * t0[0];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let minY = Infinity;
  let maxY = -Infinity;
  const circum = 2 * Math.PI * radius;

  for (let i = 0; i <= tubularSegments; i++) {
    const center = centers[i]!;
    const tan = tangents[i]!;
    if (i > 0) {
      // Gram-Schmidt orthogonalize previous normal against current tangent.
      const dotNT = nx * tan[0] + ny * tan[1] + nz * tan[2];
      nx -= dotNT * tan[0];
      ny -= dotNT * tan[1];
      nz -= dotNT * tan[2];
      const invN = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
      nx *= invN;
      ny *= invN;
      nz *= invN;
      bx = tan[1] * nz - tan[2] * ny;
      by = tan[2] * nx - tan[0] * nz;
      bz = tan[0] * ny - tan[1] * nx;
    }

    const vCoord = lengths[i]! * uvScale;
    for (let j = 0; j <= radialSegments; j++) {
      const frac = j / radialSegments;
      const theta = frac * Math.PI * 2;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const rnx = nx * c + bx * s;
      const rny = ny * c + by * s;
      const rnz = nz * c + bz * s;
      const px = center[0] + rnx * radius;
      const py = center[1] + rny * radius;
      const pz = center[2] + rnz * radius;
      positions.push(px, py, pz);
      normals.push(rnx, rny, rnz);
      uvs.push(frac * circum * uvScale, vCoord);
      minY = Math.min(minY, py);
      maxY = Math.max(maxY, py);
    }
  }

  const stride = radialSegments + 1;
  for (let i = 0; i < tubularSegments; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + j + 1;
      const d = i * stride + j + 1;
      indices.push(a, d, b, b, d, c);
    }
  }

  const posArr = new Float32Array(positions);
  const nrmArr = new Float32Array(normals);
  const colors = bakeHardSurfaceVertexColors(posArr, nrmArr, minY, maxY, options);
  return transformPart(
    {
      positions: posArr,
      normals: nrmArr,
      uvs: new Float32Array(uvs),
      colors,
      colorChannels: 3,
      indices: new Uint32Array(indices)
    },
    options.transform
  );
}

/**
 * Hard-surface CAD primitive: structural industrial H-beam / I-beam between two 3D points.
 */
export function createSteelHBeamPart(
  start: Vec3Tuple,
  end: Vec3Tuple,
  depth = 0.34,
  flangeWidth = 0.20,
  thickness = 0.022,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const dz = end[2] - start[2];
  const length = Math.max(0.05, Math.hypot(dx, dy, dz));
  const mid: Vec3Tuple = [(start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5, (start[2] + end[2]) * 0.5];

  const parts: ProceduralPart[] = [
    createBeveledBoxPart(flangeWidth, thickness, length, 0.004, {
      ...options,
      transform: { position: [0, (depth - thickness) * 0.5, 0] }
    }),
    createBeveledBoxPart(flangeWidth, thickness, length, 0.004, {
      ...options,
      transform: { position: [0, -(depth - thickness) * 0.5, 0] }
    }),
    createBeveledBoxPart(thickness * 0.85, Math.max(0.02, depth - thickness * 2), length, 0.003, {
      ...options,
      transform: { position: [0, 0, 0] }
    })
  ];
  const merged = mergeProceduralParts(parts);

  // Align local +Z axis to (end - start).
  const yaw = Math.atan2(dx, dz);
  const horiz = Math.hypot(dx, dz);
  const pitch = -Math.atan2(dy, horiz);
  return transformPart(merged, {
    position: mid,
    rotation: [pitch, yaw, 0]
  });
}

// ============================================================================
// Natural Photoreal Primitives: Stratified Rocks, Conifer Trees, Terrain Biome
// ============================================================================

export interface StratifiedRockOptions {
  readonly radius?: number;
  readonly scale?: Vec3Tuple;
  readonly subdivisions?: number;
  readonly fracturePlanes?: number;
  readonly strataStrength?: number;
  readonly mossAmount?: number;
  readonly seed?: number;
  readonly uvScale?: number;
  readonly transform?: PartTransform;
}

/**
 * Generates a photorealistic stratified volcanic/alpine boulder by subdividing an
 * icosahedron, applying Voronoi-like fracture planes + 3D domain-warped geological
 * strata, and baking moss/dampness AO into vertex colors.
 */
export function createStratifiedRockPart(options: StratifiedRockOptions = {}): ProceduralPart {
  const radius = options.radius ?? 1.4;
  const scale = options.scale ?? [1.25, 0.78, 1.05];
  const subdivisions = clamp(Math.round(options.subdivisions ?? 3), 1, 4);
  const fractureCount = options.fracturePlanes ?? 9;
  const strataStrength = options.strataStrength ?? 0.22;
  const mossAmount = options.mossAmount ?? 0.45;
  const seed = options.seed ?? 404;
  const uvScale = options.uvScale ?? 0.45;
  const rng = createDeterministicRng(seed);

  // Start with a unit icosahedron.
  const phi = (1 + Math.sqrt(5)) * 0.5;
  let verts: [number, number, number][] = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1]
  ].map(([x, y, z]) => {
    const inv = 1 / Math.hypot(x!, y!, z!);
    return [x! * inv, y! * inv, z! * inv];
  });

  let faces: [number, number, number][] = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1]
  ];

  for (let sub = 0; sub < subdivisions; sub++) {
    const midCache = new Map<string, number>();
    const nextFaces: [number, number, number][] = [];
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const existing = midCache.get(key);
      if (existing !== undefined) {
        return existing;
      }
      const va = verts[a]!;
      const vb = verts[b]!;
      const mx = (va[0] + vb[0]) * 0.5;
      const my = (va[1] + vb[1]) * 0.5;
      const mz = (va[2] + vb[2]) * 0.5;
      const inv = 1 / Math.hypot(mx, my, mz);
      const id = verts.length;
      verts.push([mx * inv, my * inv, mz * inv]);
      midCache.set(key, id);
      return id;
    };
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      nextFaces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nextFaces;
  }

  // Generate random fracture planes to carve authentic angular geological facets.
  const planes: Array<{ nx: number; ny: number; nz: number; d: number; softness: number }> = [];
  for (let i = 0; i < fractureCount; i++) {
    const u = rng() * 2 - 1;
    const theta = rng() * Math.PI * 2;
    const s = Math.sqrt(Math.max(0, 1 - u * u));
    planes.push({
      nx: s * Math.cos(theta),
      ny: u,
      nz: s * Math.sin(theta),
      d: 0.62 + rng() * 0.34,
      softness: 0.08 + rng() * 0.14
    });
  }

  // Smooth value noise in 3D for geological domain-warped layering.
  const noise3 = (x: number, y: number, z: number, s: number): number => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const iz = Math.floor(z);
    const fx = x - ix;
    const fy = y - iy;
    const fz = z - iz;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const uz = fz * fz * (3 - 2 * fz);
    const c000 = hash3(ix, iy, iz, s);
    const c100 = hash3(ix + 1, iy, iz, s);
    const c010 = hash3(ix, iy + 1, iz, s);
    const c110 = hash3(ix + 1, iy + 1, iz, s);
    const c001 = hash3(ix, iy, iz + 1, s);
    const c101 = hash3(ix + 1, iy, iz + 1, s);
    const c011 = hash3(ix, iy + 1, iz + 1, s);
    const c111 = hash3(ix + 1, iy + 1, iz + 1, s);
    const x00 = lerp(c000, c100, ux);
    const x10 = lerp(c010, c110, ux);
    const x01 = lerp(c001, c101, ux);
    const x11 = lerp(c011, c111, ux);
    return lerp(lerp(x00, x10, uy), lerp(x01, x11, uy), uz);
  };

  const tiltX = (rng() - 0.5) * 0.45;
  const tiltZ = (rng() - 0.5) * 0.45;
  const displaced: [number, number, number][] = [];
  let minY = Infinity;
  let maxY = -Infinity;

  for (const v of verts) {
    let px = v[0];
    let py = v[1];
    let pz = v[2];

    // Smooth-min plane slicing produces crisp facets without self-intersection.
    let r = 1.0;
    for (const pl of planes) {
      const proj = px * pl.nx + py * pl.ny + pz * pl.nz;
      if (proj > pl.d) {
        const excess = proj - pl.d;
        const cut = excess - pl.softness * Math.log(1 + Math.exp(Math.min(12, excess / pl.softness))) * 0.35;
        r = Math.min(r, pl.d / Math.max(0.2, proj - cut * 0.3));
      }
    }
    px *= r;
    py *= r;
    pz *= r;

    // Sedimentary/volcanic strata + multi-octave crags.
    const warp = (noise3(px * 2.1, py * 2.1, pz * 2.1, seed + 13) - 0.5) * 0.45;
    const strataPhase = (py + px * tiltX + pz * tiltZ + warp) * 7.5;
    const strata = Math.sin(strataPhase) * 0.5 + 0.25 * Math.sin(strataPhase * 2.3 + 1.1);
    const crag =
      (noise3(px * 3.2, py * 3.2, pz * 3.2, seed + 41) - 0.5) * 0.24 +
      (noise3(px * 7.4, py * 7.4, pz * 7.4, seed + 97) - 0.5) * 0.11;

    const disp = 1.0 + strata * strataStrength * 0.42 + crag;
    const fx = px * disp * radius * scale[0];
    let fy = py * disp * radius * scale[1];
    const fz = pz * disp * radius * scale[2];
    // Flatten underside slightly so boulders seat firmly into sloped ground.
    if (fy < -radius * scale[1] * 0.55) {
      fy = lerp(fy, -radius * scale[1] * 0.55, 0.55);
    }
    displaced.push([fx, fy, fz]);
    minY = Math.min(minY, fy);
    maxY = Math.max(maxY, fy);
  }

  // Embed base slightly below local Y=0 so it never floats on uneven terrain.
  const seatShift = -minY - (maxY - minY) * 0.18;
  for (const p of displaced) {
    p[1] += seatShift;
  }
  minY += seatShift;
  maxY += seatShift;

  // Compute area-weighted vertex normals.
  const vCount = displaced.length;
  const positions = new Float32Array(vCount * 3);
  const normals = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  const colors = new Float32Array(vCount * 3);
  const indices = new Uint32Array(faces.length * 3);

  for (let i = 0; i < vCount; i++) {
    const p = displaced[i]!;
    positions[i * 3] = p[0];
    positions[i * 3 + 1] = p[1];
    positions[i * 3 + 2] = p[2];
  }

  for (let i = 0; i < faces.length; i++) {
    const [ia, ib, ic] = faces[i]!;
    indices[i * 3] = ia;
    indices[i * 3 + 1] = ib;
    indices[i * 3 + 2] = ic;
    const a = displaced[ia]!;
    const b = displaced[ib]!;
    const c = displaced[ic]!;
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    const fnx = aby * acz - abz * acy;
    const fny = abz * acx - abx * acz;
    const fnz = abx * acy - aby * acx;
    for (const idx of [ia, ib, ic]) {
      normals[idx * 3] = normals[idx * 3]! + fnx;
      normals[idx * 3 + 1] = normals[idx * 3 + 1]! + fny;
      normals[idx * 3 + 2] = normals[idx * 3 + 2]! + fnz;
    }
  }

  const spanY = Math.max(0.1, maxY - minY);
  for (let i = 0; i < vCount; i++) {
    const o = i * 3;
    const invLen = 1 / Math.max(1e-6, Math.hypot(normals[o]!, normals[o + 1]!, normals[o + 2]!));
    const nx = normals[o]! * invLen;
    const ny = normals[o + 1]! * invLen;
    const nz = normals[o + 2]! * invLen;
    normals[o] = nx;
    normals[o + 1] = ny;
    normals[o + 2] = nz;

    const px = positions[o]!;
    const py = positions[o + 1]!;
    const pz = positions[o + 2]!;

    // Polar-pinch-free box-projected metric UVs so boulder tops stay crisp at close range.
    const ax = Math.abs(nx);
    const ay = Math.abs(ny);
    const az = Math.abs(nz);
    if (ay >= ax && ay >= az) {
      uvs[i * 2] = px * uvScale;
      uvs[i * 2 + 1] = pz * uvScale;
    } else if (ax >= az) {
      uvs[i * 2] = pz * uvScale;
      uvs[i * 2 + 1] = py * uvScale;
    } else {
      uvs[i * 2] = px * uvScale;
      uvs[i * 2 + 1] = py * uvScale;
    }

    // Ground dampness + top-facing moss tint modulation baked cleanly into vertex color.
    const hNorm = clamp((py - minY) / spanY, 0, 1);
    const upMask = smoothstep(0.45, 0.86, ny);
    const mossMask = upMask * mossAmount * smoothstep(0.28, 0.72, noise3(px * 1.4, py * 1.4, pz * 1.4, seed + 211));
    const groundAo = lerp(0.50, 1.0, smoothstep(0.0, 0.38, hNorm));
    const rockTintR = lerp(0.88, 0.58, mossMask) * groundAo;
    const rockTintG = lerp(0.90, 0.96, mossMask) * groundAo;
    const rockTintB = lerp(0.93, 0.48, mossMask) * groundAo;
    colors[o] = rockTintR;
    colors[o + 1] = rockTintG;
    colors[o + 2] = rockTintB;
  }

  return transformPart(
    {
      positions,
      normals,
      uvs,
      colors,
      colorChannels: 3,
      indices
    },
    options.transform
  );
}

export interface ProceduralConiferTreeOptions {
  readonly height?: number;
  readonly baseRadius?: number;
  readonly crownRadius?: number;
  readonly whorlCount?: number;
  readonly seed?: number;
}

export interface ProceduralConiferTreeResult {
  /** Curved trunk + root flare + woody whorl limbs (RGBA wind weights encoded). */
  readonly trunk: Geometry;
  /** 3D arched crossed multi-needle bough canopy (RGBA wind weights encoded). */
  readonly foliage: Geometry;
  readonly height: number;
  readonly crownRadius: number;
}

/**
 * Generates a photorealistic biomechanical alpine conifer (`Abies` / `Picea` silhouette):
 * - Organic curved trunk with flared root buttresses and drooping whorled primary branches.
 * - Multi-layered 3D arched & crossed bough fronds matching the 2x2 procedural conifer atlas.
 * - Encodes EEngine `wind_vertex_color_weights` RGBA = (trunkSway, leafFlutter, phase, canopyAO)
 *   so trees sway organically with `Scene.wind` and VSM foliage WPO out of the box.
 */
export function buildProceduralConiferTree(options: ProceduralConiferTreeOptions = {}): ProceduralConiferTreeResult {
  const height = options.height ?? 14.5;
  const baseRadius = options.baseRadius ?? height * 0.028;
  const crownRadius = options.crownRadius ?? height * 0.25;
  const whorlCount = options.whorlCount ?? Math.max(7, Math.round(height * 0.85));
  const seed = options.seed ?? 1337;
  const rng = createDeterministicRng(seed);

  const trunkPos: number[] = [];
  const trunkNrm: number[] = [];
  const trunkUv: number[] = [];
  const trunkCol: number[] = [];
  const trunkIdx: number[] = [];

  const leanX = (rng() - 0.5) * height * 0.045;
  const leanZ = (rng() - 0.5) * height * 0.045;
  const swayPhase = rng();

  const trunkCenterAt = (t: number): [number, number, number] => {
    const bend = t * t;
    const wobbleX = Math.sin(t * Math.PI * 2.2 + seed * 0.3) * height * 0.012 * t;
    const wobbleZ = Math.cos(t * Math.PI * 1.9 + seed * 0.7) * height * 0.012 * t;
    return [leanX * bend + wobbleX, t * height - 0.15, leanZ * bend + wobbleZ];
  };

  // Helper: emits a tapered organic branch cylinder with RGBA wind weights.
  const appendWoodLimb = (
    points: readonly [number, number, number][],
    radii: readonly number[],
    radialSegs: number,
    isTrunk: boolean,
    branchPhase: number
  ): void => {
    const baseVert = trunkPos.length / 3;
    const rings = points.length;
    let arcLen = 0;

    for (let i = 0; i < rings; i++) {
      const p = points[i]!;
      const r = radii[i]!;
      if (i > 0) {
        const prev = points[i - 1]!;
        arcLen += Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]);
      }
      const prev = points[Math.max(0, i - 1)]!;
      const next = points[Math.min(rings - 1, i + 1)]!;
      const tx = next[0] - prev[0];
      const ty = next[1] - prev[1];
      const tz = next[2] - prev[2];
      const invT = 1 / Math.max(1e-6, Math.hypot(tx, ty, tz));
      const dtx = tx * invT;
      const dty = ty * invT;
      const dtz = tz * invT;

      const refX = Math.abs(dty) > 0.92 ? 1 : 0;
      const refY = Math.abs(dty) > 0.92 ? 0 : 1;
      let ux = dty * 0 - dtz * refY;
      let uy = dtz * refX - dtx * 0;
      let uz = dtx * refY - dty * refX;
      const invU = 1 / Math.max(1e-6, Math.hypot(ux, uy, uz));
      ux *= invU;
      uy *= invU;
      uz *= invU;
      const vx = dty * uz - dtz * uy;
      const vy = dtz * ux - dtx * uz;
      const vz = dtx * uy - dty * ux;

      const tNorm = i / Math.max(1, rings - 1);
      const heightFrac = clamp(p[1] / height, 0, 1);
      const windTrunk = clamp(heightFrac * heightFrac * 0.95, 0, 1);
      const windFlutter = isTrunk ? 0.0 : clamp(tNorm * 0.45, 0, 1);
      const ao = isTrunk ? lerp(0.55, 0.95, smoothstep(0.0, 0.25, heightFrac)) : lerp(0.58, 0.88, tNorm);
      const circum = Math.max(0.35, 2 * Math.PI * r);

      for (let j = 0; j <= radialSegs; j++) {
        const frac = j / radialSegs;
        const theta = frac * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        // Root buttress fluting near trunk base.
        const buttress =
          isTrunk && tNorm < 0.16 ? 1.0 + (1.0 - tNorm / 0.16) * (0.28 + 0.24 * Math.sin(theta * 5 + seed)) : 1.0;
        const rad = r * buttress;
        const nx = ux * c + vx * s;
        const ny = uy * c + vy * s;
        const nz = uz * c + vz * s;

        trunkPos.push(p[0] + nx * rad, p[1] + ny * rad, p[2] + nz * rad);
        trunkNrm.push(nx, ny, nz);
        trunkUv.push(frac * circum * 0.85, arcLen * 0.55);
        trunkCol.push(windTrunk, windFlutter, branchPhase, ao);
      }
    }

    const stride = radialSegs + 1;
    for (let i = 0; i < rings - 1; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = baseVert + i * stride + j;
        const b = (i + 1) * stride + j + baseVert;
        const c = (i + 1) * stride + j + 1 + baseVert;
        const d = baseVert + i * stride + j + 1;
        trunkIdx.push(a, d, b, b, d, c);
      }
    }
  };

  // Build main tapered trunk with root flare.
  const trunkRings = 16;
  const trunkPts: [number, number, number][] = [];
  const trunkRadii: number[] = [];
  for (let i = 0; i <= trunkRings; i++) {
    const t = i / trunkRings;
    trunkPts.push(trunkCenterAt(t));
    const rootFlare = t < 0.12 ? 1.0 + Math.pow(1.0 - t / 0.12, 2.0) * 0.55 : 1.0;
    const taper = Math.pow(1.0 - t * 0.94, 0.85);
    trunkRadii.push(Math.max(0.025, baseRadius * taper * rootFlare));
  }
  appendWoodLimb(trunkPts, trunkRadii, 10, true, swayPhase);

  // Foliage geometry arrays (3D arched crossed boughs using 2x2 atlas).
  const folPos: number[] = [];
  const folNrm: number[] = [];
  const folUv: number[] = [];
  const folCol: number[] = [];
  const folIdx: number[] = [];

  const appendArchedFrond = (
    root: Vec3Tuple,
    dir: Vec3Tuple,
    length: number,
    width: number,
    archDrop: number,
    rollRad: number,
    variant: number,
    canopyHeightFrac: number,
    radialAo: number,
    phase: number
  ): void => {
    const u0 = (variant & 1) * 0.5 + 0.012;
    const u1 = u0 + 0.476;
    const v0 = (variant >>> 1) * 0.5 + 0.012;
    const v1 = v0 + 0.476;

    const invD = 1 / Math.max(1e-6, Math.hypot(dir[0], dir[1], dir[2]));
    const fx = dir[0] * invD;
    const fy = dir[1] * invD;
    const fz = dir[2] * invD;

    // Right vector horizontal perpendicular to forward direction, rolled by rollRad.
    let rx = -fz;
    let ry = 0;
    let rz = fx;
    const invR = 1 / Math.max(1e-5, Math.hypot(rx, rz));
    rx *= invR;
    rz *= invR;

    const ux0 = fy * rz - fz * ry;
    const uy0 = fz * rx - fx * rz;
    const uz0 = fx * ry - fy * rx;

    const cr = Math.cos(rollRad);
    const sr = Math.sin(rollRad);
    const sideX = rx * cr + ux0 * sr;
    const sideY = ry * cr + uy0 * sr;
    const sideZ = rz * cr + uz0 * sr;
    const upX = -rx * sr + ux0 * cr;
    const upY = -ry * sr + uy0 * cr;
    const upZ = -rz * sr + uz0 * cr;

    const segsAlong = 3;
    const baseVert = folPos.length / 3;
    const windTrunk = clamp(canopyHeightFrac * canopyHeightFrac * 0.95, 0.05, 1.0);

    for (let s = 0; s <= segsAlong; s++) {
      const t = s / segsAlong;
      // Arched parabolic droop with upward upturned bough tip (classic Abies / Picea curve).
      const curveY = -archDrop * Math.sin(t * Math.PI * 0.85) + archDrop * 0.28 * t * t * t;
      const cx = root[0] + fx * (length * t);
      const cy = root[1] + fy * (length * t) + curveY;
      const cz = root[2] + fz * (length * t);

      const halfW = width * 0.5 * (0.68 + 0.36 * Math.sin(t * Math.PI * 0.88 + 0.12));
      const vCoord = lerp(v1, v0, t);
      const flutter = clamp(0.18 + 0.82 * t, 0, 1);
      // Canopy depth AO: brighter on upper sunlit outer tips, deeper near trunk core.
      const vertAo = clamp(radialAo * lerp(0.62, 1.0, t) * lerp(0.58, 1.0, canopyHeightFrac), 0.25, 1.0);

      for (let col = 0; col < 3; col++) {
        const across = col - 1; // -1, 0, +1 -> V-fold ridge along bough spine for 3D volume!
        const fold = across === 0 ? width * 0.14 : -width * 0.05;
        const px = cx + sideX * (across * halfW) + upX * fold;
        const py = cy + sideY * (across * halfW) + upY * fold;
        const pz = cz + sideZ * (across * halfW) + upZ * fold;

        // Spherically blended crown-outward normal gives lush, soft volumetric canopy lighting.
        const nxRaw = upX * 0.72 + sideX * (across * 0.42) + fx * (0.28 * t);
        const nyRaw = upY * 0.72 + sideY * (across * 0.42) + 0.35;
        const nzRaw = upZ * 0.72 + sideZ * (across * 0.42) + fz * (0.28 * t);
        const invN = 1 / Math.max(1e-6, Math.hypot(nxRaw, nyRaw, nzRaw));

        folPos.push(px, py, pz);
        folNrm.push(nxRaw * invN, nyRaw * invN, nzRaw * invN);
        folUv.push(lerp(u0, u1, col * 0.5), vCoord);
        folCol.push(windTrunk, flutter, phase, vertAo);
      }
    }

    for (let s = 0; s < segsAlong; s++) {
      const r0 = baseVert + s * 3;
      const r1 = baseVert + (s + 1) * 3;
      folIdx.push(r0, r0 + 1, r1, r0 + 1, r1 + 1, r1);
      folIdx.push(r0 + 1, r0 + 2, r1 + 1, r0 + 2, r1 + 2, r1 + 1);
    }
  };

  // Emit whorled primary limbs + rich multi-layered crossed bough sprays from 18% to 97% height.
  const startFrac = 0.18;
  for (let w = 0; w < whorlCount; w++) {
    const tWhorl = lerp(startFrac, 0.96, w / Math.max(1, whorlCount - 1));
    const trunkPt = trunkCenterAt(tWhorl);
    // Classic conifer conical-parabolic silhouette envelope.
    const env = Math.pow(1.0 - (tWhorl - startFrac) / (1.0 - startFrac + 0.06), 0.78);
    const limbCount = w < whorlCount - 2 ? Math.round(lerp(6, 4, (tWhorl - startFrac) / 0.8)) : 3;
    const baseAzimuth = w * 2.399963 + seed * 0.5; // Golden-angle phyllotaxis!

    for (let b = 0; b < limbCount; b++) {
      const az = baseAzimuth + (b / limbCount) * Math.PI * 2 + (rng() - 0.5) * 0.34;
      const limbLen = crownRadius * env * (0.82 + rng() * 0.34);
      const droop = lerp(0.32, -0.22, tWhorl) + (rng() - 0.5) * 0.12;
      const cosA = Math.cos(az);
      const sinA = Math.sin(az);
      const bPhase = rng();

      // Woody primary branch skeleton on lower/mid whorls.
      if (limbLen > 0.75) {
        const bPts: [number, number, number][] = [];
        const bRad: number[] = [];
        const rStart = Math.max(0.022, baseRadius * (1 - tWhorl * 0.75) * 0.42);
        for (let s = 0; s <= 4; s++) {
          const st = s / 4;
          const dist = limbLen * 0.76 * st;
          const sag = -droop * dist * (0.4 + 0.6 * st) + 0.18 * limbLen * st * st * st;
          bPts.push([trunkPt[0] + cosA * dist, trunkPt[1] + sag, trunkPt[2] + sinA * dist]);
          bRad.push(Math.max(0.012, rStart * (1 - st * 0.78)));
        }
        appendWoodLimb(bPts, bRad, 5, false, bPhase);
      }

      // Main outward frond + crossed angled volume frond + lateral sub-fronds.
      const frondW = clamp(limbLen * 0.66, 0.58, 2.35);
      const mainDir: Vec3Tuple = [cosA, -droop * 0.45, sinA];
      appendArchedFrond(
        trunkPt,
        mainDir,
        limbLen * 1.12,
        frondW,
        limbLen * 0.18,
        (rng() - 0.5) * 0.28,
        Math.floor(rng() * 4),
        tWhorl,
        0.92,
        bPhase
      );
      // Crossed vertical-ish partner card so grazing/side views keep lush volumetric thickness.
      appendArchedFrond(
        [trunkPt[0] + cosA * limbLen * 0.18, trunkPt[1] - droop * limbLen * 0.08, trunkPt[2] + sinA * limbLen * 0.18],
        [cosA, -droop * 0.35 + 0.08, sinA],
        limbLen * 0.94,
        frondW * 0.86,
        limbLen * 0.14,
        (rng() < 0.5 ? 1 : -1) * (0.68 + rng() * 0.25),
        Math.floor(rng() * 4),
        tWhorl,
        0.86,
        bPhase
      );

      // Pair of flanking side sprays on broader lower/mid branches.
      if (limbLen > 1.35) {
        const midPt: Vec3Tuple = [
          trunkPt[0] + cosA * limbLen * 0.42,
          trunkPt[1] - droop * limbLen * 0.22,
          trunkPt[2] + sinA * limbLen * 0.42
        ];
        for (const side of [-1, 1] as const) {
          const sAz = az + side * (0.62 + rng() * 0.22);
          appendArchedFrond(
            midPt,
            [Math.cos(sAz), -droop * 0.25, Math.sin(sAz)],
            limbLen * 0.68,
            frondW * 0.72,
            limbLen * 0.12,
            side * (0.22 + rng() * 0.24),
            Math.floor(rng() * 4),
            tWhorl,
            0.96,
            rng()
          );
        }
      }
    }
  }

  // Crown spire leader tips: narrow tapered vertical cluster so alpine spruce silhouettes terminate sharply.
  const subApexPt = trunkCenterAt(0.92);
  for (let i = 0; i < 4; i++) {
    const az = i * (Math.PI * 0.5) + seed * 0.35;
    appendArchedFrond(
      subApexPt,
      [Math.cos(az) * 0.42, 0.78, Math.sin(az) * 0.42],
      Math.max(0.75, height * 0.068),
      Math.max(0.36, crownRadius * 0.16),
      0.04,
      (i & 1 ? 0.35 : -0.35),
      i & 3,
      0.94,
      0.98,
      swayPhase
    );
  }
  const apexPt = trunkCenterAt(0.96);
  for (let i = 0; i < 3; i++) {
    const az = i * ((Math.PI * 2) / 3) + seed * 0.2;
    appendArchedFrond(
      [apexPt[0], apexPt[1] - 0.18, apexPt[2]],
      [Math.cos(az) * 0.10, 0.99, Math.sin(az) * 0.10],
      Math.max(0.85, height * 0.075),
      Math.max(0.30, crownRadius * 0.12),
      0.02,
      i * 0.72,
      i & 3,
      1.0,
      1.0,
      swayPhase
    );
  }

  const trunk = finalizeProceduralGeometry(`proc-conifer-trunk-${seed}`, {
    positions: new Float32Array(trunkPos),
    normals: new Float32Array(trunkNrm),
    uvs: new Float32Array(trunkUv),
    colors: new Float32Array(trunkCol),
    colorChannels: 4,
    indices: new Uint32Array(trunkIdx)
  });

  const foliage = finalizeProceduralGeometry(`proc-conifer-foliage-${seed}`, {
    positions: new Float32Array(folPos),
    normals: new Float32Array(folNrm),
    uvs: new Float32Array(folUv),
    colors: new Float32Array(folCol),
    colorChannels: 4,
    indices: new Uint32Array(folIdx)
  });

  return { trunk, foliage, height, crownRadius };
}

// ============================================================================
// Procedural Alpine Terrain + Outpost Pad / Road Carving + Biome Scatter
// ============================================================================

export interface ProceduralTerrainOptions {
  readonly worldSizeMeters?: number;
  readonly gridRes?: number;
  readonly seed?: number;
  /** Flat industrial/sci-fi outpost pad center and radius (meters). */
  readonly padCenter?: Vec2Tuple;
  readonly padRadius?: number;
  readonly padElevation?: number;
  /** Catmull-Rom 2D control points for a carved dirt/gravel service road. */
  readonly roadPoints?: readonly Vec2Tuple[];
  readonly roadHalfWidth?: number;
}

export interface BiomePlacement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly scale: number;
  readonly variant: number;
  readonly tiltX: number;
  readonly tiltZ: number;
}

export interface ProceduralTerrainResult {
  readonly geometry: Geometry;
  readonly worldSizeMeters: number;
  readonly gridRes: number;
  readonly originX: number;
  readonly originZ: number;
  readonly heights: Float32Array;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly sampleHeight: (x: number, z: number) => number;
  readonly sampleNormal: (x: number, z: number) => Vec3Tuple;
  readonly samplePadMask: (x: number, z: number) => number;
  readonly sampleRoadMask: (x: number, z: number) => number;
  /** Macro sRGB terrain albedo texture (512x512). */
  readonly macroAlbedoTexture: Texture;
  /** Macro linear splat texture: R=trail/pad gravel, G=forest floor, B=rock cliff, A=meadow (512x512). */
  readonly splatTexture: Texture;
  /** GroundCoverSurface density map RGBA8 (256x256): R=meadow grass, G=ferns, B=moss, A=litter. */
  readonly groundCoverDensity: { readonly width: number; readonly height: number; readonly data: Uint8Array };
  /** GroundCoverSurface macro albedo RGBA8 (256x256) for grass root color blending. */
  readonly groundCoverAlbedo: { readonly width: number; readonly height: number; readonly data: Uint8Array };
  /** Ecological scatter placements generated deterministically with pad/road exclusion. */
  readonly trees: readonly BiomePlacement[];
  readonly rocks: readonly BiomePlacement[];
}

function fbm2Cpu(x: number, z: number, seed: number, octaves = 5): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let fx = x;
  let fz = z;
  for (let i = 0; i < octaves; i++) {
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const ux = tx * tx * (3 - 2 * tx);
    const uz = tz * tz * (3 - 2 * tz);
    const s = seed + i * 71;
    const a = hash3(ix, iz, 0, s);
    const b = hash3(ix + 1, iz, 0, s);
    const c = hash3(ix, iz + 1, 0, s);
    const d = hash3(ix + 1, iz + 1, 0, s);
    sum += amp * lerp(lerp(a, b, ux), lerp(c, d, ux), uz);
    norm += amp;
    amp *= 0.5;
    // Domain rotation suppresses axis-aligned artifacts.
    const nx = fx * 1.62 + fz * 1.18 + 13.7;
    const nz = -fx * 1.18 + fz * 1.62 + 7.3;
    fx = nx;
    fz = nz;
  }
  return sum / norm;
}

/**
 * Generates an alpine valley terrain with a cleanly graded sci-fi/industrial outpost pad,
 * carved Catmull-Rom service road, macro splat maps, GroundCover density fields,
 * and collision-free ecological tree/boulder scatter placements.
 */
export function buildProceduralTerrainField(options: ProceduralTerrainOptions = {}): ProceduralTerrainResult {
  const worldSizeMeters = options.worldSizeMeters ?? 180;
  const gridRes = options.gridRes ?? 129;
  const seed = options.seed ?? 2026;
  const halfSize = worldSizeMeters * 0.5;
  const originX = -halfSize;
  const originZ = -halfSize;
  const padCenter = options.padCenter ?? [0, 0];
  const padRadius = options.padRadius ?? 18.5;
  const padElevation = options.padElevation ?? 2.2;
  const roadHalfWidth = options.roadHalfWidth ?? 3.4;
  const roadControl = options.roadPoints ?? [
    [-halfSize + 4, 42],
    [-46, 30],
    [-22, 18],
    [-4, 14],
    [16, 18],
    [44, 28],
    [halfSize - 4, 46]
  ];

  // Sample dense road polyline for fast exact distance queries.
  const roadSamples: [number, number][] = [];
  const roadSteps = 96;
  for (let i = 0; i <= roadSteps; i++) {
    const u = (i / roadSteps) * (roadControl.length - 1);
    const seg = Math.min(roadControl.length - 2, Math.floor(u));
    const t = u - seg;
    const p0 = roadControl[Math.max(0, seg - 1)]!;
    const p1 = roadControl[seg]!;
    const p2 = roadControl[seg + 1]!;
    const p3 = roadControl[Math.min(roadControl.length - 1, seg + 2)]!;
    const t2 = t * t;
    const t3 = t2 * t;
    const cr = (a: number, b: number, c: number, d: number) =>
      0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
    roadSamples.push([cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1])]);
  }

  const distanceToRoad = (x: number, z: number): number => {
    let bestSq = Infinity;
    for (let i = 0; i < roadSamples.length - 1; i++) {
      const a = roadSamples[i]!;
      const b = roadSamples[i + 1]!;
      const abx = b[0] - a[0];
      const abz = b[1] - a[1];
      const lenSq = Math.max(1e-6, abx * abx + abz * abz);
      const t = clamp(((x - a[0]) * abx + (z - a[1]) * abz) / lenSq, 0, 1);
      const px = a[0] + abx * t;
      const pz = a[1] + abz * t;
      const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
      if (dSq < bestSq) {
        bestSq = dSq;
      }
    }
    return Math.sqrt(bestSq);
  };

  const samplePadMask = (x: number, z: number): number => {
    // Rounded-box apron mask tightly matching the 29m x 25m concrete foundation plinth
    // so lush alpine meadow grass grows right up to the perimeter curb.
    const dx = Math.max(0, Math.abs(x - padCenter[0]) - Math.max(4, padRadius - 2.2));
    const dz = Math.max(0, Math.abs(z - padCenter[1]) - Math.max(4, padRadius - 4.2));
    const edgeDist = Math.hypot(dx, dz);
    return 1.0 - smoothstep(0.6, 5.2, edgeDist);
  };

  const sampleRoadMask = (x: number, z: number): number => {
    const d = distanceToRoad(x, z);
    return 1.0 - smoothstep(roadHalfWidth * 0.65, roadHalfWidth * 1.45, d);
  };

  const evalHeight = (x: number, z: number): number => {
    // Domain-warped alpine valley rising into dramatic surrounding ridges.
    const warpX = (fbm2Cpu(x * 0.011, z * 0.011, seed + 5, 3) - 0.5) * 18.0;
    const warpZ = (fbm2Cpu(x * 0.011 + 21.3, z * 0.011 - 9.7, seed + 17, 3) - 0.5) * 18.0;
    const wx = x + warpX;
    const wz = z + warpZ;

    const macro = fbm2Cpu(wx * 0.013, wz * 0.013, seed + 31, 5);
    const ridgeN = 1.0 - Math.abs(fbm2Cpu(wx * 0.018, wz * 0.018, seed + 61, 4) * 2.0 - 1.0);
    const micro = (fbm2Cpu(x * 0.09, z * 0.09, seed + 109, 3) - 0.5) * 0.75;

    const rFromPad = Math.hypot(x - padCenter[0], z - padCenter[1]) / halfSize;
    // Amphitheater bowl rising smoothly to alpine hills at the edges, framing the outpost.
    const bowl = Math.pow(clamp((rFromPad - 0.16) / 0.84, 0, 1.3), 1.75) * 16.5;
    // Lower gentle stream depression in the south-east foreground.
    const creek = Math.exp(-Math.pow((z - 32 - Math.sin(x * 0.05) * 6) / 11, 2)) * 2.4;

    let h = padElevation - 0.9 + (macro - 0.45) * 8.2 + ridgeN * ridgeN * 4.5 + bowl + micro - creek;

    const roadW = sampleRoadMask(x, z);
    if (roadW > 0.001) {
      const roadTarget = padElevation - 0.08 + Math.sin(x * 0.03) * 0.35 + bowl * 0.18;
      h = lerp(h, roadTarget, roadW * 0.82);
    }

    const padW = samplePadMask(x, z);
    if (padW > 0.001) {
      h = lerp(h, padElevation, smoothstep(0.0, 1.0, padW));
    }
    return h;
  };

  const heights = new Float32Array(gridRes * gridRes);
  let minHeight = Infinity;
  let maxHeight = -Infinity;
  const step = worldSizeMeters / (gridRes - 1);

  for (let gz = 0; gz < gridRes; gz++) {
    const z = originZ + gz * step;
    for (let gx = 0; gx < gridRes; gx++) {
      const x = originX + gx * step;
      const h = evalHeight(x, z);
      heights[gz * gridRes + gx] = h;
      if (h < minHeight) {
        minHeight = h;
      }
      if (h > maxHeight) {
        maxHeight = h;
      }
    }
  }

  const sampleHeight = (x: number, z: number): number => {
    const fx = clamp((x - originX) / step, 0, gridRes - 1.0001);
    const fz = clamp((z - originZ) / step, 0, gridRes - 1.0001);
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const h00 = heights[iz * gridRes + ix]!;
    const h10 = heights[iz * gridRes + ix + 1]!;
    const h01 = heights[(iz + 1) * gridRes + ix]!;
    const h11 = heights[(iz + 1) * gridRes + ix + 1]!;
    return lerp(lerp(h00, h10, tx), lerp(h01, h11, tx), tz);
  };

  const sampleNormal = (x: number, z: number): Vec3Tuple => {
    const eps = step * 0.75;
    const hL = sampleHeight(x - eps, z);
    const hR = sampleHeight(x + eps, z);
    const hD = sampleHeight(x, z - eps);
    const hU = sampleHeight(x, z + eps);
    const nx = hL - hR;
    const ny = 2 * eps;
    const nz = hD - hU;
    const inv = 1 / Math.hypot(nx, ny, nz);
    return [nx * inv, ny * inv, nz * inv];
  };

  // Build terrain mesh geometry.
  const vCount = gridRes * gridRes;
  const positions = new Float32Array(vCount * 3);
  const normals = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);
  const colors = new Float32Array(vCount * 3);
  const indices = new Uint32Array((gridRes - 1) * (gridRes - 1) * 6);

  for (let gz = 0; gz < gridRes; gz++) {
    const z = originZ + gz * step;
    for (let gx = 0; gx < gridRes; gx++) {
      const x = originX + gx * step;
      const i = gz * gridRes + gx;
      const h = heights[i]!;
      const n = sampleNormal(x, z);
      positions[i * 3] = x;
      positions[i * 3 + 1] = h;
      positions[i * 3 + 2] = z;
      normals[i * 3] = n[0];
      normals[i * 3 + 1] = n[1];
      normals[i * 3 + 2] = n[2];
      uvs[i * 2] = gx / (gridRes - 1);
      uvs[i * 2 + 1] = gz / (gridRes - 1);
      colors[i * 3] = 1.0;
      colors[i * 3 + 1] = 1.0;
      colors[i * 3 + 2] = 1.0;
    }
  }

  let ii = 0;
  for (let gz = 0; gz < gridRes - 1; gz++) {
    for (let gx = 0; gx < gridRes - 1; gx++) {
      const a = gz * gridRes + gx;
      const b = a + 1;
      const c = a + gridRes;
      const d = c + 1;
      // Right-handed +Y outward CCW: (a, c, b), (b, c, d).
      indices[ii++] = a;
      indices[ii++] = c;
      indices[ii++] = b;
      indices[ii++] = b;
      indices[ii++] = c;
      indices[ii++] = d;
    }
  }

  const geometry = finalizeProceduralGeometry(`proc-terrain-${seed}`, {
    positions,
    normals,
    uvs,
    colors,
    colorChannels: 3,
    indices
  });

  // Ecological scatter: trees (conifer groves with sunlit clearings) + stratified boulders.
  const rng = createDeterministicRng(seed + 9001);
  const trees: BiomePlacement[] = [];
  const rocks: BiomePlacement[] = [];
  const occupied = new Map<string, Array<{ x: number; z: number; r: number }>>();
  const hashCell = 4.0;
  const canPlace = (x: number, z: number, minDist: number): boolean => {
    const cx = Math.floor(x / hashCell);
    const cz = Math.floor(z / hashCell);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        const list = occupied.get(`${cx + dx},${cz + dz}`);
        if (!list) {
          continue;
        }
        for (const pt of list) {
          const d = Math.hypot(x - pt.x, z - pt.z);
          if (d < minDist + pt.r) {
            return false;
          }
        }
      }
    }
    return true;
  };
  const registerPlaced = (x: number, z: number, r: number): void => {
    const key = `${Math.floor(x / hashCell)},${Math.floor(z / hashCell)}`;
    let list = occupied.get(key);
    if (!list) {
      list = [];
      occupied.set(key, list);
    }
    list.push({ x, z, r });
  };

  // Scatter dense alpine conifer forest around outpost pad & road while leaving sunlit meadow pockets.
  const treeCandidates = 1350;
  for (let i = 0; i < treeCandidates && trees.length < 340; i++) {
    const x = (rng() * 2 - 1) * (halfSize - 5);
    const z = (rng() * 2 - 1) * (halfSize - 5);
    const padDist = Math.hypot(x - padCenter[0], z - padCenter[1]);
    if (padDist < padRadius + 4.8) {
      continue;
    }
    if (sampleRoadMask(x, z) > 0.14) {
      continue;
    }
    const n = sampleNormal(x, z);
    if (n[1] < 0.68) {
      continue;
    }
    // Natural grove clumping with meadow clearings in the south foreground.
    const groveNoise = fbm2Cpu(x * 0.032 + 11.4, z * 0.032 - 5.2, seed + 303, 3);
    const clearingBoost = z > 10 && z < 34 && Math.abs(x + 14) < 20 ? -0.22 : 0.0;
    if (groveNoise + clearingBoost < 0.34) {
      continue;
    }
    const scale = lerp(0.72, 1.38, Math.pow(rng(), 0.85));
    const spacing = 2.6 * scale;
    if (!canPlace(x, z, spacing)) {
      continue;
    }
    registerPlaced(x, z, spacing * 0.55);
    trees.push({
      x,
      y: sampleHeight(x, z) - 0.12,
      z,
      yaw: rng() * Math.PI * 2,
      scale,
      variant: Math.floor(rng() * 3),
      tiltX: (rng() - 0.5) * 0.06,
      tiltZ: (rng() - 0.5) * 0.06
    });
  }

  // Scatter stratified boulders along slopes, pad perimeter, and rocky outcrops.
  for (let i = 0; i < 650 && rocks.length < 150; i++) {
    const x = (rng() * 2 - 1) * (halfSize - 6);
    const z = (rng() * 2 - 1) * (halfSize - 6);
    const padDist = Math.hypot(x - padCenter[0], z - padCenter[1]);
    if (padDist < padRadius + 1.5 || sampleRoadMask(x, z) > 0.25) {
      continue;
    }
    const n = sampleNormal(x, z);
    const slopeFactor = 1.0 - n[1];
    const rockNoise = fbm2Cpu(x * 0.055, z * 0.055, seed + 509, 3);
    if (slopeFactor < 0.06 && rockNoise < 0.56) {
      continue;
    }
    const scale = lerp(0.55, 2.25, Math.pow(rng(), 1.6));
    if (!canPlace(x, z, scale * 1.15)) {
      continue;
    }
    registerPlaced(x, z, scale * 0.7);
    rocks.push({
      x,
      y: sampleHeight(x, z) - 0.08 * scale,
      z,
      yaw: rng() * Math.PI * 2,
      scale,
      variant: Math.floor(rng() * 4),
      tiltX: (rng() - 0.5) * 0.22,
      tiltZ: (rng() - 0.5) * 0.22
    });
  }

  // Synthesize 512x512 macro albedo + splat map AND 256x256 GroundCover density/albedo maps.
  const texSize = 512;
  const macroBytes = new Uint8Array(texSize * texSize * 4);
  const splatBytes = new Uint8Array(texSize * texSize * 4);
  const gcSize = 256;
  const gcDensity = new Uint8Array(gcSize * gcSize * 4);
  const gcAlbedo = new Uint8Array(gcSize * gcSize * 4);

  const toSrgb = (lin: number): number => {
    const c = clamp(lin, 0, 1);
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(s * 255);
  };

  const sampleTerrainWeights = (x: number, z: number) => {
    const n = sampleNormal(x, z);
    const slope = 1.0 - n[1];
    const padW = samplePadMask(x, z);
    const roadW = sampleRoadMask(x, z);
    const forestNoise = fbm2Cpu(x * 0.032 + 11.4, z * 0.032 - 5.2, seed + 303, 3);
    const macroVar = fbm2Cpu(x * 0.055 - 4.1, z * 0.055 + 8.3, seed + 701, 4);

    const wTrail = clamp(Math.max(padW * 0.95, roadW), 0, 1);
    const wRock = clamp(smoothstep(0.11, 0.28, slope) * (1 - wTrail), 0, 1);
    const rem = Math.max(0, 1 - wTrail - wRock);
    const forestFrac = smoothstep(0.32, 0.62, forestNoise);
    const wForest = rem * forestFrac;
    const wMeadow = rem * (1 - forestFrac);

    // Rich Cascade alpine macro palette modulated by macro noise.
    const shade = 0.76 + 0.46 * macroVar;
    const r = (wMeadow * 0.052 + wForest * 0.044 + wTrail * 0.098 + wRock * 0.072) * shade;
    const g = (wMeadow * 0.096 + wForest * 0.056 + wTrail * 0.088 + wRock * 0.076) * shade;
    const b = (wMeadow * 0.024 + wForest * 0.022 + wTrail * 0.070 + wRock * 0.080) * shade;
    return { wTrail, wForest, wRock, wMeadow, r, g, b, padW, roadW, slope, macroVar };
  };

  for (let py = 0; py < texSize; py++) {
    const z = originZ + ((py + 0.5) / texSize) * worldSizeMeters;
    for (let px = 0; px < texSize; px++) {
      const x = originX + ((px + 0.5) / texSize) * worldSizeMeters;
      const w = sampleTerrainWeights(x, z);
      const o = (py * texSize + px) * 4;
      macroBytes[o] = toSrgb(w.r);
      macroBytes[o + 1] = toSrgb(w.g);
      macroBytes[o + 2] = toSrgb(w.b);
      macroBytes[o + 3] = 255;

      splatBytes[o] = Math.round(clamp(w.wTrail, 0, 1) * 255);
      splatBytes[o + 1] = Math.round(clamp(w.wForest, 0, 1) * 255);
      splatBytes[o + 2] = Math.round(clamp(w.wRock, 0, 1) * 255);
      splatBytes[o + 3] = Math.round(clamp(w.wMeadow, 0, 1) * 255);
    }
  }

  for (let py = 0; py < gcSize; py++) {
    const z = originZ + ((py + 0.5) / gcSize) * worldSizeMeters;
    for (let px = 0; px < gcSize; px++) {
      const x = originX + ((px + 0.5) / gcSize) * worldSizeMeters;
      const w = sampleTerrainWeights(x, z);
      const excl = (1 - smoothstep(0.18, 0.58, Math.max(w.padW, w.roadW))) * (1 - smoothstep(0.22, 0.38, w.slope));
      const grassClump = fbm2Cpu(x * 0.075, z * 0.075, seed + 811, 3);
      // Wicked-style sharp meadow boundary density with lush clearing coverage around the pad.
      const meadowRaw = clamp(w.wMeadow * 1.25 + w.wForest * 0.45, 0, 1);
      const meadowSharp = lerp(Math.pow(meadowRaw, 2.0), meadowRaw, 0.52) * smoothstep(0.14, 0.58, grassClump) * excl;
      const fernDens = clamp((w.wForest * 1.15 + w.wMeadow * 0.55) * smoothstep(0.18, 0.62, w.macroVar) * excl, 0, 1);
      const mossDens = clamp((w.wForest * 0.65 + w.wRock * 0.45) * excl, 0, 1);
      const litterDens = clamp(w.wForest * 1.1 * excl, 0, 1);

      const o = (py * gcSize + px) * 4;
      gcDensity[o] = Math.round(clamp(meadowSharp, 0, 1) * 255);
      gcDensity[o + 1] = Math.round(fernDens * 255);
      gcDensity[o + 2] = Math.round(mossDens * 255);
      gcDensity[o + 3] = Math.round(litterDens * 255);

      gcAlbedo[o] = toSrgb(w.r);
      gcAlbedo[o + 1] = toSrgb(w.g);
      gcAlbedo[o + 2] = toSrgb(w.b);
      gcAlbedo[o + 3] = 255;
    }
  }

  const wrapTex = (data: Uint8Array, colorSpace: 0 | 1, label: string, version: string): Texture => {
    const img = TextureImage.fromSampler2D({ width: texSize, height: texSize, itemSize: 4, data });
    img.color_space = colorSpace;
    const t = Texture.from(img);
    t.label = label;
    t.flags = TextureFlags.GenerateMipMaps;
    t.wrapS = 0;
    t.wrapT = 0;
    t.appearance_content_version = version;
    return t;
  };

  return {
    geometry,
    worldSizeMeters,
    gridRes,
    originX,
    originZ,
    heights,
    minHeight,
    maxHeight,
    sampleHeight,
    sampleNormal,
    samplePadMask,
    sampleRoadMask,
    macroAlbedoTexture: wrapTex(macroBytes, 1, "proc-terrain:macro-albedo", `proc-terrain:v1:${seed}:albedo`),
    splatTexture: wrapTex(splatBytes, 0, "proc-terrain:splat", `proc-terrain:v1:${seed}:splat`),
    groundCoverDensity: { width: gcSize, height: gcSize, data: gcDensity },
    groundCoverAlbedo: { width: gcSize, height: gcSize, data: gcAlbedo },
    trees,
    rocks
  };
}
