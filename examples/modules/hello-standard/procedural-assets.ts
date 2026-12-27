import {
  bakeProceduralMaterialSetCpu,
  createBeveledBoxPart,
  createCylinderPart,
  createLathePart,
  createStandardMaterialFromProceduralSet,
  finalizeProceduralGeometry,
  Geometry,
  ProceduralMaterialBaker,
  StandardMaterial,
  Texture,
  TextureFlags,
  TextureImage,
  transformPart,
  type BakedProceduralTextureSet,
  type HardSurfaceStyleOptions,
  type ProceduralPart,
  type Vec2Tuple
} from "../../../engine/src/index.ts";
import {
  loadAssetRelease,
  type AssetAccessEvent,
  type AssetReleaseScene
} from "../../../engine/src/assets.ts";
import {
  ATRIUM_BAKE_SIZE,
  ATRIUM_BESPOKE_SPECS,
  ATRIUM_GPU_EVAL_WGSL,
  ATRIUM_GPU_NORMAL_WGSL,
  ATRIUM_GPU_RECIPES,
  ATRIUM_RELEASE_DEFAULT_ROUTE,
  ATRIUM_TEXTURED_MATERIAL_SPECS
} from "./atrium-material-recipes.mjs";

// ============================================================================
// Geometry Winding & Precision Architectural Primitives
// ============================================================================

export function ensureOutwardWinding(part: ProceduralPart): ProceduralPart {
  let alignment = 0;
  const pos = part.positions;
  const nrm = part.normals;
  const idx = part.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i]! * 3;
    const i1 = idx[i + 1]! * 3;
    const i2 = idx[i + 2]! * 3;
    const e1x = pos[i1]! - pos[i0]!;
    const e1y = pos[i1 + 1]! - pos[i0 + 1]!;
    const e1z = pos[i1 + 2]! - pos[i0 + 2]!;
    const e2x = pos[i2]! - pos[i0]!;
    const e2y = pos[i2 + 1]! - pos[i0 + 1]!;
    const e2z = pos[i2 + 2]! - pos[i0 + 2]!;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const nx = nrm[i0]! + nrm[i1]! + nrm[i2]!;
    const ny = nrm[i0 + 1]! + nrm[i1 + 1]! + nrm[i2 + 1]!;
    const nz = nrm[i0 + 2]! + nrm[i1 + 2]! + nrm[i2 + 2]!;
    alignment += cx * nx + cy * ny + cz * nz;
  }
  if (alignment < 0) {
    for (let i = 0; i < idx.length; i += 3) {
      const tmp = idx[i + 1]!;
      idx[i + 1] = idx[i + 2]!;
      idx[i + 2] = tmp;
    }
  }
  return part;
}

/** Smooth outward-winding UV sphere part. */
export function createSmoothSpherePart(
  radius: number,
  stacks = 36,
  slices = 56,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  const vertCount = (stacks + 1) * (slices + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3);
  const tint = options.tint ?? [1, 1, 1];
  const indices: number[] = [];
  let v = 0;
  for (let i = 0; i <= stacks; i++) {
    const isNorthPole = i === 0;
    const isSouthPole = i === stacks;
    const phi = (i / stacks) * Math.PI;
    const sp = isNorthPole || isSouthPole ? 0.0 : Math.sin(phi);
    const cp = isNorthPole ? 1.0 : isSouthPole ? -1.0 : Math.cos(phi);
    for (let j = 0; j <= slices; j++) {
      const wrappedJ = j === slices ? 0 : j;
      const theta = (wrappedJ / slices) * Math.PI * 2;
      const ct = wrappedJ === 0 ? 1.0 : Math.cos(theta);
      const st = wrappedJ === 0 ? 0.0 : Math.sin(theta);
      const nx = sp * ct;
      const ny = cp;
      const nz = sp * st;
      positions[v * 3] = isNorthPole || isSouthPole ? 0.0 : nx * radius;
      positions[v * 3 + 1] = ny * radius;
      positions[v * 3 + 2] = isNorthPole || isSouthPole ? 0.0 : nz * radius;
      normals[v * 3] = nx;
      normals[v * 3 + 1] = ny;
      normals[v * 3 + 2] = nz;
      uvs[v * 2] = j / slices;
      uvs[v * 2 + 1] = i / stacks;
      colors[v * 3] = tint[0];
      colors[v * 3 + 1] = tint[1];
      colors[v * 3 + 2] = tint[2];
      v++;
    }
  }
  const stride = slices + 1;
  for (let i = 0; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      if (i > 0) {
        indices.push(a, a + 1, b);
      }
      if (i + 1 < stacks) {
        indices.push(a + 1, b + 1, b);
      }
    }
  }
  return transformPart(
    ensureOutwardWinding({
      positions,
      normals,
      uvs,
      colors,
      colorChannels: 3,
      indices: new Uint32Array(indices)
    }),
    options.transform
  );
}

/** Precision chamfered rectangular architectural/sculptural ring in XZ plane around +Y. */
export function createBeveledRingPart(
  majorRadius: number,
  radialWidth: number,
  axialHeight: number,
  bevel = 0.006,
  segments = 96,
  options: HardSurfaceStyleOptions = {}
): ProceduralPart {
  const hr = radialWidth * 0.5;
  const hh = axialHeight * 0.5;
  const b = Math.min(bevel, hr * 0.4, hh * 0.4);
  const loop: readonly Vec2Tuple[] = [
    [majorRadius - hr + b, -hh],
    [majorRadius + hr - b, -hh],
    [majorRadius + hr, -hh + b],
    [majorRadius + hr, hh - b],
    [majorRadius + hr - b, hh],
    [majorRadius - hr + b, hh],
    [majorRadius - hr, hh - b],
    [majorRadius - hr, -hh + b],
    [majorRadius - hr + b, -hh]
  ];
  return ensureOutwardWinding(createLathePart(loop, segments, options));
}

/**
 * Smooth sculpted minimalist museum torus (standing upright in XY plane) with slightly
 * elliptical gallery profile — ideal for showcasing OpenPBR dual-lobe clearcoat reflections.
 */
export function createSculpturalTorusGeometry(
  id: string,
  majorRadius = 0.68,
  minorRadiusX = 0.22,
  minorRadiusZ = 0.16,
  majorSegs = 80,
  minorSegs = 40
): Geometry {
  const stride = minorSegs + 1;
  const vertCount = (majorSegs + 1) * stride;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3);
  const indices: number[] = [];

  let v = 0;
  for (let i = 0; i <= majorSegs; i++) {
    const u = i / majorSegs;
    const theta = u * Math.PI * 2;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    // Subtle sculptural swelling toward the upper arch like a hand-carved modern monolith
    const swell = 1.0 + 0.14 * st;
    for (let j = 0; j <= minorSegs; j++) {
      const w = j / minorSegs;
      const phi = w * Math.PI * 2;
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);

      const rx = minorRadiusX * swell;
      const rz = minorRadiusZ * swell;
      const r = majorRadius + rx * cp;

      positions[v * 3] = r * ct;
      positions[v * 3 + 1] = r * st;
      positions[v * 3 + 2] = rz * sp;

      const nx = (cp / rx) * ct;
      const ny = (cp / rx) * st;
      const nz = sp / rz;
      const invN = 1 / Math.max(1e-6, Math.hypot(nx, ny, nz));
      normals[v * 3] = nx * invN;
      normals[v * 3 + 1] = ny * invN;
      normals[v * 3 + 2] = nz * invN;

      uvs[v * 2] = u * 2;
      uvs[v * 2 + 1] = w;
      colors[v * 3] = 1;
      colors[v * 3 + 1] = 1;
      colors[v * 3 + 2] = 1;
      v++;
    }
  }

  for (let i = 0; i < majorSegs; i++) {
    const r0 = i * stride;
    const r1 = (i + 1) * stride;
    for (let j = 0; j < minorSegs; j++) {
      indices.push(r0 + j, r1 + j, r0 + j + 1, r1 + j, r1 + j + 1, r0 + j + 1);
    }
  }

  return finalizeProceduralGeometry(
    id,
    ensureOutwardWinding({
      positions,
      normals,
      uvs,
      colors,
      colorChannels: 3,
      indices: new Uint32Array(indices)
    })
  );
}

/**
 * Architectural museum track-light fixture (sleek anodized gunmetal cylindrical housing + stem)
 * oriented along +Z so `aimNodePlusZ` points both the fixture and its companion `SpotLight`.
 */
export function createTrackSpotFixtureGeometry(id: string): Geometry {
  const parts: ProceduralPart[] = [
    // Ceiling canopy block
    createBeveledBoxPart(0.08, 0.05, 0.14, 0.006, { transform: { position: [0, 0.18, -0.04] } }),
    // Articulated yoke stem
    createCylinderPart(0.012, 0.012, 0.16, 12, 0.002, { transform: { position: [0, 0.10, -0.02] } }),
    // Precision cylindrical spotlight barrel aligned along +Z
    createCylinderPart(0.056, 0.052, 0.22, 24, 0.005, {
      transform: { rotation: [Math.PI * 0.5, 0, 0], position: [0, 0, 0.02] }
    })
  ];
  return finalizeProceduralGeometry(id, parts);
}

// ============================================================================
// Bespoke Architectural PBR Texture Synthesis (512×512 Tileable Museum Surfaces)
// ============================================================================

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function linearToSrgbByte(lin: number): number {
  const c = clamp01(lin);
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

function hash2Periodic(ix: number, iy: number, px: number, py: number, seed: number): number {
  const x = ((ix % px) + px) % px;
  const y = ((iy % py) + py) % py;
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function tileNoise2D(u: number, v: number, px: number, py: number, seed: number): number {
  const fx = u * px;
  const fy = v * py;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const a = hash2Periodic(ix, iy, px, py, seed);
  const b = hash2Periodic(ix + 1, iy, px, py, seed);
  const c = hash2Periodic(ix, iy + 1, px, py, seed);
  const d = hash2Periodic(ix + 1, iy + 1, px, py, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileFbm2D(u: number, v: number, px: number, py: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let fx = px;
  let fy = py;
  for (let o = 0; o < octaves; o++) {
    sum += tileNoise2D(u, v, fx, fy, seed + o * 97) * amp;
    norm += amp;
    amp *= 0.5;
    fx <<= 1;
    fy <<= 1;
  }
  return sum / norm;
}

function makeTileableTexture(
  data: Uint8Array,
  size: number,
  colorSpace: 0 | 1,
  label: string,
  versionKey: string
): Texture {
  const image = TextureImage.fromSampler2D({
    width: size,
    height: size,
    itemSize: 4,
    data
  });
  image.color_space = colorSpace;
  const tex = Texture.from(image);
  tex.label = label;
  tex.flags = TextureFlags.GenerateMipMaps;
  tex.wrapS = 1;
  tex.wrapT = 1;
  tex.appearance_content_version = versionKey;
  return tex;
}

function bakeNormalFromHeight(height: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    const row = y * size;
    const rowM = ym * size;
    const rowP = yp * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const dx = (height[row + xp]! - height[row + xm]!) * strength;
      const dy = (height[rowP + x]! - height[rowM + x]!) * strength;
      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;
      const o = (row + x) * 4;
      out[o] = Math.round((nx * 0.5 + 0.5) * 255);
      out[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      out[o + 3] = 255;
    }
  }
  return out;
}

interface BespokePbrMaps {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
}

function buildMaterialFromMaps(
  maps: BespokePbrMaps,
  opts: {
    name: string;
    normalScale: number;
    roughnessFactor: number;
    occlusionStrength: number;
    uvScale?: readonly [number, number];
    diffuseRoughness?: number;
  }
): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = opts.name;
  mat.diffuse_color.set(1, 1, 1, 1);
  mat.texture_albedo = maps.albedo;
  mat.texture_normal = maps.normal;
  mat.texture_orm = maps.orm;
  mat.normal_scale = opts.normalScale;
  mat.roughness_factor = opts.roughnessFactor;
  mat.metallic_factor = 0.0;
  mat.ambient_factors.a = opts.occlusionStrength;
  mat.diffuse_roughness_factor = opts.diffuseRoughness ?? 0.35;
  if (opts.uvScale) {
    mat.base_color_uv_scale = [opts.uvScale[0], opts.uvScale[1]];
    mat.normal_uv_scale = [opts.uvScale[0], opts.uvScale[1]];
    mat.orm_uv_scale = [opts.uvScale[0], opts.uvScale[1]];
  }
  return mat;
}

/**
 * Synthesizes Tadao Ando–style architectural cast concrete panels: large smooth poured panels
 * with delicate horizontal reveal seams, subtle mineral mottling, and crisp recessed cone tie-holes.
 */
function synthesizeArchitecturalConcrete(size: number, seed: number): BespokePbrMaps {
  const count = size * size;
  const height = new Float32Array(count);
  const albedo = new Uint8Array(count * 4);
  const orm = new Uint8Array(count * 4);
  const inv = 1 / size;
  const baseRgb: readonly [number, number, number] = [0.65, 0.63, 0.60];

  for (let y = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const idx = y * size + x;
      const o = idx * 4;

      // 2x4 clean architectural shuttering formwork panels
      const px = Math.floor(u * 2);
      const py = Math.floor(v * 4);
      const lu = (u * 2) % 1;
      const lv = (v * 4) % 1;
      const panelVar = hash2Periodic(px, py, 2, 4, seed + 13);

      const macro = tileFbm2D(u, v, 4, 4, 4, seed + 31);
      const streak = tileFbm2D(u, v, 4, 18, 3, seed + 59);
      const micro = tileNoise2D(u, v, 64, 64, seed + 83);

      let tone = (0.96 + panelVar * 0.08) * (0.95 + macro * 0.10) * (0.98 + streak * 0.04) + (micro - 0.5) * 0.018;
      let h = 0.62 + (macro - 0.5) * 0.08 + (streak - 0.5) * 0.04 + (micro - 0.5) * 0.025;
      let ao = 0.96 + macro * 0.04;
      // Realistic matte board-formed concrete (0.74..0.86 -> stays cleanly above SSSR 0.55 roughness cutoff!)
      let rough = 0.74 + (1 - macro) * 0.10 + (panelVar - 0.5) * 0.04;

      // Fine shuttering panel joint lines (razor-thin architectural reveal)
      const edgeU = Math.min(lu, 1 - lu);
      const edgeV = Math.min(lv, 1 - lv);
      const seam = Math.min(edgeU * 2.0, edgeV);
      if (seam < 0.018) {
        const t = seam / 0.018;
        const groove = 1.0 - t * t * (3 - 2 * t);
        h -= groove * 0.35;
        tone *= 1.0 - groove * 0.22;
        ao *= 1.0 - groove * 0.35;
        rough = Math.min(0.95, rough + groove * 0.2);
      }

      // Authentic Tadao Ando recessed cone tie-holes (2 per panel at u=0.25, 0.75, v=0.5)
      const tx = Math.min(Math.abs(lu - 0.25), Math.abs(lu - 0.75)) * 2.0;
      const ty = Math.abs(lv - 0.5);
      const holeR = Math.hypot(tx, ty);
      if (holeR < 0.042) {
        const t = holeR / 0.042;
        const cone = 1.0 - t * t;
        h -= cone * 0.48;
        tone *= 1.0 - cone * 0.38;
        ao *= 1.0 - cone * 0.55;
        rough = Math.min(0.95, rough + cone * 0.22);
      }

      height[idx] = h;
      albedo[o] = linearToSrgbByte(baseRgb[0] * tone);
      albedo[o + 1] = linearToSrgbByte(baseRgb[1] * tone);
      albedo[o + 2] = linearToSrgbByte(baseRgb[2] * tone);
      albedo[o + 3] = 255;

      orm[o] = Math.round(clamp01(ao) * 255);
      orm[o + 1] = Math.round(clamp01(rough) * 255);
      orm[o + 2] = 0;
      orm[o + 3] = 255;
    }
  }

  return {
    albedo: makeTileableTexture(albedo, size, 1, "arch-concrete:albedo", "ac-a-v3"),
    normal: makeTileableTexture(bakeNormalFromHeight(height, size, 2.2), size, 0, "arch-concrete:normal", "ac-n-v3"),
    orm: makeTileableTexture(orm, size, 0, "arch-concrete:orm", "ac-orm-v4")
  };
}

/**
 * Synthesizes Peter Zumthor Therme Vals–inspired honed pale-warm quartzite architectural slabs
 * with subtle sedimentary banding, staggered elongated ashlar courses, and honed satin sheen.
 */
function synthesizeValsQuartziteSlabs(
  id: string,
  size: number,
  baseRgb: readonly [number, number, number],
  staggeredSlabs: boolean,
  roughRange: readonly [number, number],
  seed: number
): BespokePbrMaps {
  const count = size * size;
  const height = new Float32Array(count);
  const albedo = new Uint8Array(count * 4);
  const orm = new Uint8Array(count * 4);
  const inv = 1 / size;

  for (let y = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const idx = y * size + x;
      const o = idx * 4;

      const warp = (tileFbm2D(u, v, 4, 4, 3, seed + 17) - 0.5) * 0.06;
      const vein = tileFbm2D(u, v + warp, 4, 28, 4, seed + 41);
      const fine = tileFbm2D(u, v, 28, 28, 3, seed + 73);

      let tone = 0.90 + vein * 0.18 + (fine - 0.5) * 0.05;
      let h = 0.65 + (vein - 0.5) * 0.12 + (fine - 0.5) * 0.06;
      let ao = 0.95 + vein * 0.05;
      let rough = roughRange[0] + (1 - vein) * (roughRange[1] - roughRange[0]) + (fine - 0.5) * 0.05;

      if (staggeredSlabs) {
        const rowId = Math.floor(v * 4);
        const uOff = (rowId & 1) * 0.5;
        const lu = (u * 2 + uOff) % 1;
        const lv = (v * 4) % 1;
        const colId = Math.floor(u * 2 + uOff) % 2;
        const slabRand = hash2Periodic(colId, rowId, 2, 4, seed + 113);
        tone *= 0.92 + slabRand * 0.16;
        rough += (slabRand - 0.5) * 0.08;

        const edge = Math.min(Math.min(lu, 1 - lu) * 2.0, Math.min(lv, 1 - lv));
        if (edge < 0.020) {
          const t = edge / 0.020;
          const groove = 1.0 - t * t * (3 - 2 * t);
          h -= groove * 0.42;
          tone *= 1.0 - groove * 0.30;
          ao *= 1.0 - groove * 0.45;
          rough = Math.min(0.95, rough + groove * 0.25);
        }
      }

      height[idx] = h;
      albedo[o] = linearToSrgbByte(baseRgb[0] * tone);
      albedo[o + 1] = linearToSrgbByte(baseRgb[1] * tone);
      albedo[o + 2] = linearToSrgbByte(baseRgb[2] * tone);
      albedo[o + 3] = 255;

      orm[o] = Math.round(clamp01(ao) * 255);
      orm[o + 1] = Math.round(clamp01(rough) * 255);
      orm[o + 2] = 0;
      orm[o + 3] = 255;
    }
  }

  return {
    albedo: makeTileableTexture(albedo, size, 1, `${id}:albedo`, `${id}-a-v3`),
    normal: makeTileableTexture(
      bakeNormalFromHeight(height, size, staggeredSlabs ? 2.6 : 1.4),
      size,
      0,
      `${id}:normal`,
      `${id}-n-v3`
    ),
    orm: makeTileableTexture(orm, size, 0, `${id}:orm`, `${id}-orm-v3`)
  };
}

/**
 * Synthesizes smoked architectural oiled walnut timber with flowing fine wood grain and warm satin oil sheen.
 */
function synthesizeSmokedWalnut(size: number, seed: number): BespokePbrMaps {
  const count = size * size;
  const height = new Float32Array(count);
  const albedo = new Uint8Array(count * 4);
  const orm = new Uint8Array(count * 4);
  const inv = 1 / size;
  const darkWood: readonly [number, number, number] = [0.095, 0.056, 0.032];
  const warmWood: readonly [number, number, number] = [0.21, 0.13, 0.075];

  for (let y = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const idx = y * size + x;
      const o = idx * 4;

      const drift = (tileFbm2D(u, v, 3, 2, 3, seed + 19) - 0.5) * 0.22;
      const ringArg = (u * 14.0 + drift * 8.0) * Math.PI * 2;
      const ring = 0.5 + 0.5 * Math.sin(ringArg + tileFbm2D(u, v, 6, 3, 3, seed + 43) * 4.5);
      const fibers = tileFbm2D(u, v, 36, 6, 3, seed + 67);
      const pores = tileNoise2D(u, v, 64, 16, seed + 97);
      const poreDip = pores < 0.12 ? (0.12 - pores) / 0.12 : 0;

      const blend = clamp01(ring * 0.65 + fibers * 0.35 - poreDip * 0.28);
      const h = 0.55 + (fibers - 0.5) * 0.18 + (ring - 0.5) * 0.08 - poreDip * 0.32;
      const rough = 0.40 + (1 - blend) * 0.16 + poreDip * 0.22;
      const ao = 0.92 + blend * 0.08 - poreDip * 0.18;

      height[idx] = h;
      albedo[o] = linearToSrgbByte(darkWood[0] + (warmWood[0] - darkWood[0]) * blend);
      albedo[o + 1] = linearToSrgbByte(darkWood[1] + (warmWood[1] - darkWood[1]) * blend);
      albedo[o + 2] = linearToSrgbByte(darkWood[2] + (warmWood[2] - darkWood[2]) * blend);
      albedo[o + 3] = 255;

      orm[o] = Math.round(clamp01(ao) * 255);
      orm[o + 1] = Math.round(clamp01(rough) * 255);
      orm[o + 2] = 0;
      orm[o + 3] = 255;
    }
  }

  return {
    albedo: makeTileableTexture(albedo, size, 1, "smoked-walnut:albedo", "sw-a-v3"),
    normal: makeTileableTexture(bakeNormalFromHeight(height, size, 1.85), size, 0, "smoked-walnut:normal", "sw-n-v3"),
    orm: makeTileableTexture(orm, size, 0, "smoked-walnut:orm", "sw-orm-v3")
  };
}

/** Synthesizes understated hand-troweled earthy lime plaster for recessed warm museum alcoves. */
function synthesizeWarmClayPlaster(size: number, seed: number): BespokePbrMaps {
  const count = size * size;
  const height = new Float32Array(count);
  const albedo = new Uint8Array(count * 4);
  const orm = new Uint8Array(count * 4);
  const inv = 1 / size;
  const baseRgb: readonly [number, number, number] = [0.43, 0.22, 0.145];

  for (let y = 0; y < size; y++) {
    const v = y * inv;
    for (let x = 0; x < size; x++) {
      const u = x * inv;
      const idx = y * size + x;
      const o = idx * 4;
      const cA = tileFbm2D(u, v, 3, 3, 4, seed + 11);
      const cB = tileFbm2D(u + cA * 0.14, v - cA * 0.10, 6, 4, 3, seed + 47);
      const grain = tileNoise2D(u, v, 48, 48, seed + 79);
      const mottle = 0.88 + cB * 0.22 + (grain - 0.5) * 0.03;

      height[idx] = 0.5 + (cB - 0.5) * 0.20 + (grain - 0.5) * 0.06;
      albedo[o] = linearToSrgbByte(baseRgb[0] * mottle);
      albedo[o + 1] = linearToSrgbByte(baseRgb[1] * (mottle * 0.97 + 0.03 * cA));
      albedo[o + 2] = linearToSrgbByte(baseRgb[2] * mottle);
      albedo[o + 3] = 255;

      orm[o] = Math.round(clamp01(0.92 + cB * 0.08) * 255);
      orm[o + 1] = Math.round(clamp01(0.76 + (1 - cB) * 0.14) * 255);
      orm[o + 2] = 0;
      orm[o + 3] = 255;
    }
  }

  return {
    albedo: makeTileableTexture(albedo, size, 1, "warm-clay-plaster:albedo", "wcp-a-v3"),
    normal: makeTileableTexture(bakeNormalFromHeight(height, size, 1.05), size, 0, "warm-clay-plaster:normal", "wcp-n-v3"),
    orm: makeTileableTexture(orm, size, 0, "warm-clay-plaster:orm", "wcp-orm-v3")
  };
}

// ============================================================================
// Atrium Material Palette
// ============================================================================

export interface AtriumMaterialReleaseInfo {
  readonly url: string;
  readonly releaseId: string;
  readonly loadMs: number;
  readonly rangeReads: number;
  readonly fetchedBytes: number;
  readonly textureCount: number;
  readonly onlineBakeUsed: false;
}

export interface AtriumMaterials {
  readonly archConcrete: StandardMaterial;
  readonly valsStoneFloor: StandardMaterial;
  readonly flutedLimestone: StandardMaterial;
  readonly darkBasalt: StandardMaterial;
  readonly smokedWalnut: StandardMaterial;
  readonly warmClayAccent: StandardMaterial;
  readonly brushedBronze: StandardMaterial;
  readonly darkGunmetal: StandardMaterial;
  readonly acousticFelt: StandardMaterial;
  readonly mirrorSteel: StandardMaterial;
  readonly oxbloodLacquer: StandardMaterial;
  readonly balustradeGlass: StandardMaterial;
  readonly opticalCrystal: StandardMaterial;
  readonly canalWater: StandardMaterial;
  readonly warmLinearDiffuser: StandardMaterial;
  readonly bakeMs: number;
  readonly textureCount: number;
  readonly release?: AtriumMaterialReleaseInfo;
  readonly dispose?: () => Promise<void>;
}

interface AtriumScalarMaterials {
  readonly brushedBronze: StandardMaterial;
  readonly darkGunmetal: StandardMaterial;
  readonly acousticFelt: StandardMaterial;
  readonly mirrorSteel: StandardMaterial;
  readonly oxbloodLacquer: StandardMaterial;
  readonly balustradeGlass: StandardMaterial;
  readonly opticalCrystal: StandardMaterial;
  readonly canalWater: StandardMaterial;
  readonly warmLinearDiffuser: StandardMaterial;
}

function buildAtriumScalarMaterials(): AtriumScalarMaterials {
  const brushedBronze = new StandardMaterial();
  brushedBronze.name = "Patinated Brushed Architectural Bronze";
  brushedBronze.diffuse_color.set(0.78, 0.61, 0.36, 1.0);
  brushedBronze.f82_tint.set(0.96, 0.85, 0.64);
  brushedBronze.metallic_factor = 1.0;
  brushedBronze.roughness_factor = 0.19;
  brushedBronze.anisotropy_strength = 0.46;

  const darkGunmetal = new StandardMaterial();
  darkGunmetal.name = "Dark Anodized Architectural Gunmetal";
  darkGunmetal.diffuse_color.set(0.14, 0.145, 0.155, 1.0);
  darkGunmetal.f82_tint.set(0.42, 0.44, 0.48);
  darkGunmetal.metallic_factor = 0.92;
  darkGunmetal.roughness_factor = 0.32;

  const acousticFelt = new StandardMaterial();
  acousticFelt.name = "Matte Charcoal Architectural Acoustic Felt";
  acousticFelt.diffuse_color.set(0.032, 0.033, 0.036, 1.0);
  acousticFelt.metallic_factor = 0.0;
  acousticFelt.roughness_factor = 0.94;
  acousticFelt.diffuse_roughness_factor = 0.72;

  const mirrorSteel = new StandardMaterial();
  mirrorSteel.name = "Mirror Polished Stainless Steel";
  mirrorSteel.diffuse_color.set(0.92, 0.94, 0.96, 1.0);
  mirrorSteel.metallic_factor = 1.0;
  mirrorSteel.roughness_factor = 0.036;

  const oxbloodLacquer = new StandardMaterial();
  oxbloodLacquer.name = "Deep Oxblood Ceramic Clearcoat Lacquer";
  oxbloodLacquer.diffuse_color.set(0.24, 0.024, 0.028, 1.0);
  oxbloodLacquer.metallic_factor = 0.0;
  oxbloodLacquer.roughness_factor = 0.22;
  oxbloodLacquer.clearcoat_factor = 1.0;
  oxbloodLacquer.clearcoat_roughness_factor = 0.024;
  oxbloodLacquer.coat_ior_factor = 1.56;

  const balustradeGlass = new StandardMaterial();
  balustradeGlass.name = "Low-Iron Architectural Glass Balustrade";
  balustradeGlass.diffuse_color.set(0.94, 0.98, 0.97, 1.0);
  balustradeGlass.metallic_factor = 0.0;
  balustradeGlass.roughness_factor = 0.018;
  balustradeGlass.transmission_factor = 0.93;
  balustradeGlass.ior_factor = 1.52;
  balustradeGlass.thickness_factor = 0.04;
  balustradeGlass.attenuation_color.set(0.88, 0.96, 0.94);
  balustradeGlass.attenuation_distance = 1.8;

  const opticalCrystal = new StandardMaterial();
  opticalCrystal.name = "Solid Optical Crystal Prism Glass";
  opticalCrystal.diffuse_color.set(0.96, 0.99, 1.0, 1.0);
  opticalCrystal.metallic_factor = 0.0;
  opticalCrystal.roughness_factor = 0.015;
  opticalCrystal.transmission_factor = 0.97;
  opticalCrystal.ior_factor = 1.52;
  opticalCrystal.thickness_factor = 0.42;
  opticalCrystal.attenuation_color.set(0.93, 0.98, 1.0);
  opticalCrystal.attenuation_distance = 3.8;
  opticalCrystal.dispersion_factor = 0.0;

  // Serene architectural black-mirror reflecting water (optically flat calm surface: avoids 8-bit normal quantization ripples)
  const canalWater = new StandardMaterial();
  canalWater.name = "Black-Mirror Reflecting Canal Water";
  canalWater.diffuse_color.set(0.010, 0.015, 0.020, 1.0);
  canalWater.metallic_factor = 0.0;
  canalWater.ior_factor = 1.333;
  canalWater.roughness_factor = 0.015;
  canalWater.clearcoat_factor = 0.0;

  const warmLinearDiffuser = new StandardMaterial();
  warmLinearDiffuser.name = "2700K Linear Cove Diffuser Glass";
  warmLinearDiffuser.diffuse_color.set(1.0, 0.91, 0.76, 1.0);
  warmLinearDiffuser.roughness_factor = 0.28;
  warmLinearDiffuser.emissive_factor.set(4.2, 2.95, 1.65);

  return {
    brushedBronze,
    darkGunmetal,
    acousticFelt,
    mirrorSteel,
    oxbloodLacquer,
    balustradeGlass,
    opticalCrystal,
    canalWater,
    warmLinearDiffuser
  };
}

/**
 * Loads Atelier Lumière's prebaked PBR materials from its offline content-addressed AssetRelease.
 * Normal startup path: zero online GPU procedural baking, zero readback (`mapAsync`), and zero
 * silent fallback to degraded materials if the release pack is missing or tampered with.
 */
export async function loadAtriumMaterialsFromRelease(
  releaseUrl?: string,
  signal?: AbortSignal
): Promise<AtriumMaterials> {
  const t0 = performance.now();
  const baseHref = typeof location !== "undefined" ? location.href : "http://127.0.0.1/";
  const resolvedUrl = new URL(releaseUrl ?? ATRIUM_RELEASE_DEFAULT_ROUTE, baseHref).href;
  let rangeReads = 0;
  let fetchedBytes = 0;
  const observe = (event: AssetAccessEvent): void => {
    rangeReads += event.ranges;
    fetchedBytes += event.bytes;
  };

  let releaseScene: AssetReleaseScene | undefined;
  try {
    releaseScene = await loadAssetRelease(resolvedUrl, signal, observe, { rangeConcurrency: 8 });
    const slots = ATRIUM_TEXTURED_MATERIAL_SPECS.map((spec) => spec.slot);
    if (releaseScene.materialProduct.instances.length < slots.length) {
      throw new Error(
        `hello-standard material release has ${releaseScene.materialProduct.instances.length} instances; expected at least ${slots.length}`
      );
    }
    const loaded = await releaseScene.loadMaterials(slots, signal);
    const byField = new Map<string, StandardMaterial>();
    let textureCount = 0;
    for (let i = 0; i < ATRIUM_TEXTURED_MATERIAL_SPECS.length; i++) {
      const spec = ATRIUM_TEXTURED_MATERIAL_SPECS[i]!;
      const mat = loaded[i];
      if (!mat) {
        throw new Error(`hello-standard material slot ${spec.slot} (${spec.field}) missing from release`);
      }
      if (!mat.texture_albedo?.image_source || !mat.texture_normal?.image_source || !mat.texture_orm?.image_source) {
        throw new Error(
          `hello-standard material slot ${spec.slot} (${spec.field}) is missing prebaked ImageTextureSource bindings`
        );
      }
      mat.name = spec.name;
      byField.set(spec.field, mat);
      textureCount += 3;
    }

    const evidence = releaseScene.release.evidence();
    const loadMs = performance.now() - t0;
    const owner = releaseScene;
    const scalar = buildAtriumScalarMaterials();
    return {
      archConcrete: byField.get("archConcrete")!,
      valsStoneFloor: byField.get("valsStoneFloor")!,
      flutedLimestone: byField.get("flutedLimestone")!,
      darkBasalt: byField.get("darkBasalt")!,
      smokedWalnut: byField.get("smokedWalnut")!,
      warmClayAccent: byField.get("warmClayAccent")!,
      ...scalar,
      bakeMs: 0,
      textureCount,
      release: {
        url: resolvedUrl,
        releaseId: owner.release.root.releaseId,
        loadMs,
        rangeReads: Math.max(rangeReads, evidence.reads),
        fetchedBytes: Math.max(fetchedBytes, evidence.fetchedBytes),
        textureCount,
        onlineBakeUsed: false
      },
      dispose: async () => {
        owner.close();
      }
    };
  } catch (error) {
    releaseScene?.close();
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to load hello-standard offline material release (${resolvedUrl}): ${detail}. ` +
        "Run `npm --prefix examples run cook:hello-standard` to generate or repair the pack.",
      { cause: error }
    );
  }
}

interface AtriumGpuBakePipelines {
  readonly evalLayout: GPUBindGroupLayout;
  readonly normalLayout: GPUBindGroupLayout;
  readonly evalPipeline: GPUComputePipeline;
  readonly normalPipeline: GPUComputePipeline;
}

const atriumGpuBakeCache = new WeakMap<GPUDevice, Promise<AtriumGpuBakePipelines>>();

function getAtriumGpuBakePipelines(device: GPUDevice): Promise<AtriumGpuBakePipelines> {
  let pending = atriumGpuBakeCache.get(device);
  if (pending !== undefined) return pending;
  const evalLayout = device.createBindGroupLayout({
    label: "atrium-gpu-eval-bgl",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const normalLayout = device.createBindGroupLayout({
    label: "atrium-gpu-normal-bgl",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const evalMod = device.createShaderModule({ label: "atrium-gpu-eval", code: ATRIUM_GPU_EVAL_WGSL });
  const normMod = device.createShaderModule({ label: "atrium-gpu-normal", code: ATRIUM_GPU_NORMAL_WGSL });
  pending = Promise.all([
    device.createComputePipelineAsync({
      label: "atrium-gpu-eval",
      layout: device.createPipelineLayout({ bindGroupLayouts: [evalLayout] }),
      compute: { module: evalMod, entryPoint: "main" }
    }),
    device.createComputePipelineAsync({
      label: "atrium-gpu-normal",
      layout: device.createPipelineLayout({ bindGroupLayouts: [normalLayout] }),
      compute: { module: normMod, entryPoint: "main" }
    })
  ]).then(([evalPipeline, normalPipeline]) => ({ evalLayout, normalLayout, evalPipeline, normalPipeline }));
  atriumGpuBakeCache.set(device, pending);
  void pending.catch(() => {
    if (atriumGpuBakeCache.get(device) === pending) atriumGpuBakeCache.delete(device);
  });
  return pending;
}

async function synthesizeAtriumMapsGpu(device: GPUDevice, size: number): Promise<readonly BespokePbrMaps[]> {
  const { evalLayout, normalLayout, evalPipeline, normalPipeline } = await getAtriumGpuBakePipelines(device);
  const specs = ATRIUM_BESPOKE_SPECS;

  const mapBytes = size * size * 4;
  const albedoBuf = device.createBuffer({ label: "atrium-bake-albedo", size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const ormBuf = device.createBuffer({ label: "atrium-bake-orm", size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const heightBuf = device.createBuffer({ label: "atrium-bake-height", size: mapBytes, usage: GPUBufferUsage.STORAGE });
  const normalBuf = device.createBuffer({ label: "atrium-bake-normal", size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({
    label: "atrium-bake-readback",
    size: mapBytes * 3 * specs.length,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const ubos: GPUBuffer[] = [];
  const groups = Math.ceil(size / 8);
  try {
    const encoder = device.createCommandEncoder({ label: "atrium-gpu-bake-batch" });
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]!;
      const ubo = device.createBuffer({ label: `atrium-bake-ubo-${i}`, size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      ubos.push(ubo);
      const raw = new ArrayBuffer(48);
      const u32 = new Uint32Array(raw, 0, 4);
      const f32 = new Float32Array(raw, 16, 8);
      u32[0] = size;
      u32[1] = s.kind;
      u32[2] = s.seed;
      u32[3] = s.flags;
      f32[0] = s.baseRgb[0];
      f32[1] = s.baseRgb[1];
      f32[2] = s.baseRgb[2];
      f32[3] = s.normalStrength;
      f32[4] = s.rough[0];
      f32[5] = s.rough[1];
      device.queue.writeBuffer(ubo, 0, raw);

      const pass = encoder.beginComputePass({ label: `atrium-bake-${i}` });
      pass.setPipeline(evalPipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: evalLayout,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: { buffer: albedoBuf } },
            { binding: 2, resource: { buffer: ormBuf } },
            { binding: 3, resource: { buffer: heightBuf } }
          ]
        })
      );
      pass.dispatchWorkgroups(groups, groups, 1);

      pass.setPipeline(normalPipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: normalLayout,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: { buffer: heightBuf } },
            { binding: 2, resource: { buffer: normalBuf } }
          ]
        })
      );
      pass.dispatchWorkgroups(groups, groups, 1);
      pass.end();

      const baseOff = i * 3 * mapBytes;
      encoder.copyBufferToBuffer(albedoBuf, 0, readback, baseOff, mapBytes);
      encoder.copyBufferToBuffer(normalBuf, 0, readback, baseOff + mapBytes, mapBytes);
      encoder.copyBufferToBuffer(ormBuf, 0, readback, baseOff + 2 * mapBytes, mapBytes);
    }
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readback.getMappedRange());
    const results: BespokePbrMaps[] = [];
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]!;
      const baseOff = i * 3 * mapBytes;
      const albedo = mapped.slice(baseOff, baseOff + mapBytes);
      const normal = mapped.slice(baseOff + mapBytes, baseOff + 2 * mapBytes);
      const orm = mapped.slice(baseOff + 2 * mapBytes, baseOff + 3 * mapBytes);
      results.push({
        albedo: makeTileableTexture(albedo, size, 1, s.labels[0], s.keys[0]),
        normal: makeTileableTexture(normal, size, 0, s.labels[1], s.keys[1]),
        orm: makeTileableTexture(orm, size, 0, s.labels[2], s.keys[2])
      });
    }
    readback.unmap();
    return results;
  } finally {
    albedoBuf.destroy();
    ormBuf.destroy();
    heightBuf.destroy();
    normalBuf.destroy();
    readback.destroy();
    for (const ubo of ubos) ubo.destroy();
  }
}

/**
 * Explicit authoring / offline diagnostic procedural material baker.
 * NOT used on normal `hello-standard` startup (use `loadAtriumMaterialsFromRelease` instead).
 */
export async function bakeAtriumMaterials(device?: GPUDevice): Promise<AtriumMaterials> {
  const t0 = performance.now();
  let gpuSets: ReadonlyMap<string, BakedProceduralTextureSet>;
  let concreteMaps: BespokePbrMaps;
  let floorMaps: BespokePbrMaps;
  let pierMaps: BespokePbrMaps;
  let walnutMaps: BespokePbrMaps;
  let clayMaps: BespokePbrMaps;

  if (device) {
    const baker = new ProceduralMaterialBaker(device);
    try {
      const [res, bespoke] = await Promise.all([
        baker.bakeBatch(ATRIUM_GPU_RECIPES),
        synthesizeAtriumMapsGpu(device, ATRIUM_BAKE_SIZE)
      ]);
      gpuSets = res.sets;
      [concreteMaps, floorMaps, pierMaps, walnutMaps, clayMaps] = bespoke as [
        BespokePbrMaps,
        BespokePbrMaps,
        BespokePbrMaps,
        BespokePbrMaps,
        BespokePbrMaps
      ];
    } finally {
      baker.dispose();
    }
  } else {
    const cpuSets = new Map<string, BakedProceduralTextureSet>();
    for (const r of ATRIUM_GPU_RECIPES) {
      cpuSets.set(r.id, bakeProceduralMaterialSetCpu({ ...r, size: 128 }));
    }
    gpuSets = cpuSets;
    const texRes = 128;
    concreteMaps = synthesizeArchitecturalConcrete(texRes, 101);
    floorMaps = synthesizeValsQuartziteSlabs("vals-floor", texRes, [0.52, 0.495, 0.455], true, [0.36, 0.54], 202);
    pierMaps = synthesizeValsQuartziteSlabs("limestone-pier", texRes, [0.64, 0.615, 0.565], false, [0.56, 0.72], 303);
    walnutMaps = synthesizeSmokedWalnut(texRes, 404);
    clayMaps = synthesizeWarmClayPlaster(texRes, 505);
  }

  const bakeMs = performance.now() - t0;

  const archConcrete = buildMaterialFromMaps(concreteMaps, {
    name: "Board-Formed Architectural Concrete",
    normalScale: 0.28,
    roughnessFactor: 0.96,
    occlusionStrength: 0.54,
    uvScale: [0.28, 0.28],
    diffuseRoughness: 0.38
  });

  const valsStoneFloor = buildMaterialFromMaps(floorMaps, {
    name: "Honed Vals Quartzite Ashlar Paving",
    normalScale: 0.46,
    roughnessFactor: 0.92,
    occlusionStrength: 0.65,
    uvScale: [0.32, 0.32],
    diffuseRoughness: 0.25
  });

  const flutedLimestone = buildMaterialFromMaps(pierMaps, {
    name: "Honed Warm Architectural Limestone",
    normalScale: 0.32,
    roughnessFactor: 0.90,
    occlusionStrength: 0.55,
    uvScale: [0.38, 0.38],
    diffuseRoughness: 0.30
  });

  const darkBasalt = createStandardMaterialFromProceduralSet(gpuSets.get("honed-basalt-gpu")!, {
    name: "Honed Dark Basalt Slate",
    normalScale: 0.26,
    roughnessFactor: 0.44,
    metallicFactor: 0.0,
    occlusionStrength: 0.52
  });
  darkBasalt.clearcoat_factor = 0.22;
  darkBasalt.clearcoat_roughness_factor = 0.22;

  const smokedWalnut = buildMaterialFromMaps(walnutMaps, {
    name: "Oiled Smoked Architectural Walnut",
    normalScale: 0.42,
    roughnessFactor: 0.92,
    occlusionStrength: 0.58,
    uvScale: [0.65, 0.45],
    diffuseRoughness: 0.28
  });

  const warmClayAccent = buildMaterialFromMaps(clayMaps, {
    name: "Muted Sienna Architectural Lime Plaster",
    normalScale: 0.30,
    roughnessFactor: 0.92,
    occlusionStrength: 0.45,
    uvScale: [0.42, 0.42],
    diffuseRoughness: 0.48
  });

  const scalar = buildAtriumScalarMaterials();

  return {
    archConcrete,
    valsStoneFloor,
    flutedLimestone,
    darkBasalt,
    smokedWalnut,
    warmClayAccent,
    ...scalar,
    bakeMs,
    textureCount: ATRIUM_GPU_RECIPES.length * 3 + 15
  };
}
