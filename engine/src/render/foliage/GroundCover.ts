/**
 * Generic Channel B Procedural Ground-Cover public data contracts.
 *
 * Strictly isolated from `GpuScene` and Virtual Geometry (V1): ground-cover
 * layers live on `Scene` and scatter directly into a bounded 24 B/instance GPU
 * buffer around the camera without ever creating CPU `Mesh` or `GpuScene` records.
 */

export const MAX_GROUND_COVER_LAYERS = 16;
export const MAX_MESH_GROUND_COVER_LAYERS = 8;
export const GROUND_COVER_INSTANCE_BYTES = 24;
export const DEFAULT_GROUND_COVER_MAX_INSTANCES = 262_144;
export const MAX_GROUND_COVER_INSTANCES = 524_286;

export interface CoverageMipLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * Castano / NVTT style coverage-preserving alpha mipmap generator:
 * - Downsamples RGB weighted by alpha (prevents dark transparent background fringes).
 * - Binary-searches a bounded alpha scale per mip level so alpha-tested coverage
 *   at `alphaCutoff` stays faithful to mip 0 instead of thinning out with distance.
 */
export function buildCoveragePreservingMipChain(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaCutoff = 0.35,
  maxAlphaBoost = 2.4
): CoverageMipLevel[] {
  if (width < 1 || height < 1 || rgba.length !== width * height * 4) {
    throw new RangeError("buildCoveragePreservingMipChain: rgba length must equal width * height * 4");
  }
  const levels: CoverageMipLevel[] = [{ width, height, data: rgba }];
  const cutoff255 = Math.max(1, Math.min(254, Math.round(alphaCutoff * 255)));

  // Measure target coverage fraction on mip 0
  const measureCoverage = (buf: Uint8Array, scale = 1.0): number => {
    const px = buf.length >> 2;
    let covered = 0;
    for (let i = 3; i < buf.length; i += 4) {
      if (Math.min(255, buf[i]! * scale) >= cutoff255) covered++;
    }
    return covered / Math.max(1, px);
  };
  const targetCoverage = alphaCutoff > 0 ? measureCoverage(rgba, 1.0) : 1.0;

  let prevW = width;
  let prevH = height;
  let prev = rgba;
  while (prevW > 1 || prevH > 1) {
    const nextW = Math.max(1, prevW >> 1);
    const nextH = Math.max(1, prevH >> 1);
    const next = new Uint8Array(nextW * nextH * 4);
    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(prevH - 1, y * 2);
      const sy1 = Math.min(prevH - 1, sy0 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = Math.min(prevW - 1, x * 2);
        const sx1 = Math.min(prevW - 1, sx0 + 1);
        const o00 = (sy0 * prevW + sx0) * 4;
        const o10 = (sy0 * prevW + sx1) * 4;
        const o01 = (sy1 * prevW + sx0) * 4;
        const o11 = (sy1 * prevW + sx1) * 4;
        const a00 = prev[o00 + 3]!;
        const a10 = prev[o10 + 3]!;
        const a01 = prev[o01 + 3]!;
        const a11 = prev[o11 + 3]!;
        const aSum = a00 + a10 + a01 + a11;
        const dst = (y * nextW + x) * 4;
        if (aSum > 0) {
          // Alpha-weighted RGB downsampling eliminates dark transparent halo bleeding
          const w00 = a00 / aSum;
          const w10 = a10 / aSum;
          const w01 = a01 / aSum;
          const w11 = a11 / aSum;
          next[dst] = Math.round(prev[o00]! * w00 + prev[o10]! * w10 + prev[o01]! * w01 + prev[o11]! * w11);
          next[dst + 1] = Math.round(prev[o00 + 1]! * w00 + prev[o10 + 1]! * w10 + prev[o01 + 1]! * w01 + prev[o11 + 1]! * w11);
          next[dst + 2] = Math.round(prev[o00 + 2]! * w00 + prev[o10 + 2]! * w10 + prev[o01 + 2]! * w01 + prev[o11 + 2]! * w11);
        } else {
          next[dst] = (prev[o00]! + prev[o10]! + prev[o01]! + prev[o11]!) >> 2;
          next[dst + 1] = (prev[o00 + 1]! + prev[o10 + 1]! + prev[o01 + 1]! + prev[o11 + 1]!) >> 2;
          next[dst + 2] = (prev[o00 + 2]! + prev[o10 + 2]! + prev[o01 + 2]! + prev[o11 + 2]!) >> 2;
        }
        next[dst + 3] = (aSum + 2) >> 2;
      }
    }

    if (alphaCutoff > 0 && targetCoverage > 0.005 && targetCoverage < 0.995 && nextW >= 4 && nextH >= 4) {
      let lo = 0.65;
      let hi = maxAlphaBoost;
      for (let iter = 0; iter < 8; iter++) {
        const mid = 0.5 * (lo + hi);
        if (measureCoverage(next, mid) < targetCoverage) lo = mid;
        else hi = mid;
      }
      const scale = 0.5 * (lo + hi);
      if (Math.abs(scale - 1.0) > 0.02) {
        for (let i = 3; i < next.length; i += 4) {
          next[i] = Math.min(255, Math.round(next[i]! * scale));
        }
      }
    }
    levels.push({ width: nextW, height: nextH, data: next });
    prevW = nextW;
    prevH = nextH;
    prev = next;
  }
  return levels;
}

/**
 * Authored 3D PBR-textured mesh prototype scattered on GPU by Channel B
 * (UE LandscapeGrass / WickedEngine HairParticle mesh mode). Never enters `GpuScene` (V1).
 */
export interface GroundCoverMeshPrototype {
  readonly name?: string;
  /** Local-space vertex positions (`N * 3`, root at `y = 0`). */
  readonly positions: Float32Array;
  /** Local-space vertex normals (`N * 3`, unit length). */
  readonly normals: Float32Array;
  /** Vertex UVs (`N * 2`). */
  readonly uvs: Float32Array;
  /** Triangle index buffer (`Uint32Array` or `Uint16Array`). */
  readonly indices: Uint32Array | Uint16Array;
  /** RGBA8 sRGB albedo + alpha cutout texture (mip 0; optional offline prebuilt coverage-preserving mip chain). */
  readonly albedoMap: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
    readonly mips?: readonly CoverageMipLevel[];
  };
  /** Optional RGBA8 linear tangent-space normal map (optional offline prebuilt mip chain). */
  readonly normalMap?: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
    readonly mips?: readonly CoverageMipLevel[];
  };
  /** Alpha cutout threshold in `(0..1)` (default `0.35`; `<= 0` disables cutout). */
  readonly alphaCutoff?: number;
  /** Local height in meters for wind bend normalization & root AO (auto-derived if omitted). */
  readonly heightMeters?: number;
  /** Local bounding radius in meters for frustum culling (auto-derived if omitted). */
  readonly boundingRadius?: number;
  /** Base uniform scale multiplier (default `1.0`). */
  readonly baseScale?: number;
  /** Terrain-normal alignment weight in `[0..1]` (default `0.45`; use `0.9` for moss/ground litter). */
  readonly slopeAlign?: number;
}

export interface GroundCoverSurfaceOptions {
  /** World-space minimum X of the covered surface domain (meters). */
  readonly originX: number;
  /** World-space minimum Z of the covered surface domain (meters). */
  readonly originZ: number;
  /** World-space X extent of the surface domain (meters, > 0). */
  readonly sizeX: number;
  /** World-space Z extent of the surface domain (meters, > 0). */
  readonly sizeZ: number;
  /** Minimum world Y corresponding to heightMap value 0.0 (meters). */
  readonly minHeight?: number;
  /** Maximum world Y corresponding to heightMap value 1.0 (meters). */
  readonly maxHeight?: number;
  /** Flat fallback height used when no heightMap is provided (meters, default 0). */
  readonly baseHeight?: number;
  /**
   * Optional normalized height field (`r32float` CPU data in `[0..1]`, row-major
   * `width * height`, row 0 = `originZ`, col 0 = `originX`).
   */
  readonly heightMap?: {
    readonly width: number;
    readonly height: number;
    readonly data: Float32Array;
  };
  /**
   * Optional 4-channel RGBA8 density / exclusion mask (`width * height * 4`).
   * Each channel `[0..255]` maps to `[0..1]` density for `layer.densityChannel`.
   */
  readonly densityMap?: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
  /**
   * Optional RGBA8 linear/sRGB ground color map (`width * height * 4`) sampled
   * for Ghost of Tsushima root color blending.
   */
  readonly albedoMap?: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
  /** Fallback linear ground albedo used when no `albedoMap` is provided. */
  readonly flatGroundColor?: readonly [number, number, number];
}

export class GroundCoverSurface {
  readonly originX: number;
  readonly originZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly baseHeight: number;
  readonly heightMap?: { readonly width: number; readonly height: number; readonly data: Float32Array };
  readonly densityMap?: { readonly width: number; readonly height: number; readonly data: Uint8Array };
  readonly albedoMap?: { readonly width: number; readonly height: number; readonly data: Uint8Array };
  readonly flatGroundColor: readonly [number, number, number];
  readonly revision: number;

  private static nextRevision = 1;

  constructor(options: GroundCoverSurfaceOptions) {
    if (!Number.isFinite(options.originX) || !Number.isFinite(options.originZ)) {
      throw new RangeError("GroundCoverSurface originX/originZ must be finite");
    }
    if (!Number.isFinite(options.sizeX) || options.sizeX <= 0 || !Number.isFinite(options.sizeZ) || options.sizeZ <= 0) {
      throw new RangeError("GroundCoverSurface sizeX/sizeZ must be finite and > 0");
    }
    this.originX = options.originX;
    this.originZ = options.originZ;
    this.sizeX = options.sizeX;
    this.sizeZ = options.sizeZ;
    this.baseHeight = options.baseHeight ?? 0;
    this.minHeight = options.minHeight ?? this.baseHeight;
    this.maxHeight = options.maxHeight ?? this.baseHeight;
    if (!Number.isFinite(this.minHeight) || !Number.isFinite(this.maxHeight) || this.maxHeight < this.minHeight) {
      throw new RangeError("GroundCoverSurface minHeight/maxHeight must be finite and maxHeight >= minHeight");
    }
    if (options.heightMap) {
      const { width, height, data } = options.heightMap;
      if (width < 1 || height < 1 || data.length !== width * height) {
        throw new RangeError("GroundCoverSurface heightMap length must equal width * height");
      }
      this.heightMap = options.heightMap;
    }
    if (options.densityMap) {
      const { width, height, data } = options.densityMap;
      if (width < 1 || height < 1 || data.length !== width * height * 4) {
        throw new RangeError("GroundCoverSurface densityMap length must equal width * height * 4");
      }
      this.densityMap = options.densityMap;
    }
    if (options.albedoMap) {
      const { width, height, data } = options.albedoMap;
      if (width < 1 || height < 1 || data.length !== width * height * 4) {
        throw new RangeError("GroundCoverSurface albedoMap length must equal width * height * 4");
      }
      this.albedoMap = options.albedoMap;
    }
    const c = options.flatGroundColor ?? [0.11, 0.14, 0.06];
    this.flatGroundColor = [c[0], c[1], c[2]];
    this.revision = GroundCoverSurface.nextRevision++;
  }

  /** Creates a flat ground-cover domain covering `[centerX - halfX, centerX + halfX]` × Z. */
  static flat(options: {
    readonly y?: number;
    readonly sizeX?: number;
    readonly sizeZ?: number;
    readonly centerX?: number;
    readonly centerZ?: number;
    readonly groundColor?: readonly [number, number, number];
    readonly densityMap?: GroundCoverSurfaceOptions["densityMap"];
    readonly albedoMap?: GroundCoverSurfaceOptions["albedoMap"];
  } = {}): GroundCoverSurface {
    const sizeX = options.sizeX ?? 200;
    const sizeZ = options.sizeZ ?? 200;
    const cx = options.centerX ?? 0;
    const cz = options.centerZ ?? 0;
    const y = options.y ?? 0;
    return new GroundCoverSurface({
      originX: cx - sizeX * 0.5,
      originZ: cz - sizeZ * 0.5,
      sizeX,
      sizeZ,
      minHeight: y,
      maxHeight: y,
      baseHeight: y,
      flatGroundColor: options.groundColor,
      densityMap: options.densityMap,
      albedoMap: options.albedoMap
    });
  }

  /** Creates a heightfield ground-cover surface from world-space height values. */
  static fromHeightfield(options: {
    readonly originX: number;
    readonly originZ: number;
    readonly sizeX: number;
    readonly sizeZ: number;
    readonly width: number;
    readonly height: number;
    readonly worldHeights: Float32Array;
    readonly densityMap?: GroundCoverSurfaceOptions["densityMap"];
    readonly albedoMap?: GroundCoverSurfaceOptions["albedoMap"];
    readonly flatGroundColor?: readonly [number, number, number];
  }): GroundCoverSurface {
    const { width, height, worldHeights } = options;
    if (width < 1 || height < 1 || worldHeights.length !== width * height) {
      throw new RangeError("fromHeightfield worldHeights length must equal width * height");
    }
    let minH = Infinity;
    let maxH = -Infinity;
    for (let i = 0; i < worldHeights.length; i++) {
      const h = worldHeights[i]!;
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
    const span = maxH - minH;
    const norm = new Float32Array(worldHeights.length);
    if (span > 1e-6) {
      const inv = 1 / span;
      for (let i = 0; i < worldHeights.length; i++) {
        norm[i] = (worldHeights[i]! - minH) * inv;
      }
    }
    return new GroundCoverSurface({
      originX: options.originX,
      originZ: options.originZ,
      sizeX: options.sizeX,
      sizeZ: options.sizeZ,
      minHeight: minH,
      maxHeight: maxH,
      baseHeight: minH,
      heightMap: { width, height, data: norm },
      densityMap: options.densityMap,
      albedoMap: options.albedoMap,
      flatGroundColor: options.flatGroundColor
    });
  }
}

export interface GroundCoverLayerOptions {
  readonly name?: string;
  readonly enabled?: boolean;
  /** World-space spacing between scatter cells in meters (default 0.22). */
  readonly cellSize?: number;
  /** Number of blades generated per world cell (`1..4`, default 1). */
  readonly bladesPerCell?: number;
  /** Maximum scatter radius around camera in meters (default 45). */
  readonly maxDistance?: number;
  /** Distance at which outer height sink and density fade begins (default 34). */
  readonly fadeStartDistance?: number;
  /** Distance switching from high-LOD (5-seg) to low-LOD (2-seg) blades (default 16). */
  readonly lodDistance?: number;
  /** Base blade width in meters (default 0.055). */
  readonly bladeWidth?: number;
  /** Base blade height in meters (default 0.42). */
  readonly bladeHeight?: number;
  /** Random height variation in `[0..0.85]` (default 0.42). */
  readonly heightRandomness?: number;
  /** Minimum static blade lean in radians (default 0.12). */
  readonly leanMin?: number;
  /** Maximum static blade lean in radians (default 0.48). */
  readonly leanMax?: number;
  /** Cross-blade curved normal strength (`bevy_feronia CURVE_NORMALS`, default 0.55). */
  readonly curveFactor?: number;
  /** Voronoi clump cell size in meters (default 2.4). */
  readonly clumpScale?: number;
  /** Voronoi clump influence in `[0..1]` (default 0.65). */
  readonly clumpStrength?: number;
  /** Distance blade widening multiplier >= 1.0 (default 1.75). */
  readonly distanceWidening?: number;
  /** Minimum cosine of terrain normal Y (default 0.65 -> culls slopes steeper than ~50 deg). */
  readonly minSlopeCos?: number;
  /** Minimum density mask value required to spawn in `[0..1]` (default 0.05). */
  readonly minDensity?: number;
  /** Which channel (0=R, 1=G, 2=B, 3=A) of `GroundCoverSurface.densityMap` to sample (default 0). */
  readonly densityChannel?: 0 | 1 | 2 | 3;
  /** Deterministic seed offset distinguishing species layers (default 0). */
  readonly seed?: number;
  /** Linear base albedo color (default dark lush green). */
  readonly baseColor?: readonly [number, number, number];
  /** Linear tip albedo color (default warm sunlit grass green). */
  readonly tipColor?: readonly [number, number, number];
  /** Linear clump variation tint color (default golden dry-grass accent). */
  readonly clumpColor?: readonly [number, number, number];
  /** Linear subsurface transmission tint color (default bright chartreuse). */
  readonly subsurfaceColor?: readonly [number, number, number];
  /** Filament subsurface weight in `[0..1]` (default 0.72). */
  readonly subsurfaceWeight?: number;
  /** Filament subsurface lobe power (default 10.0). */
  readonly subsurfacePower?: number;
  /** Filament subsurface thickness in `[0..1]` (default 0.30). */
  readonly subsurfaceThickness?: number;
  /** Surface roughness in `[0.08..1.0]` (default 0.50). */
  readonly roughness?: number;
  /** Global wind field bend response multiplier (default 0.85). */
  readonly windStrength?: number;
  /** High-frequency blade flutter amplitude (default 0.55). */
  readonly windFlutter?: number;
  /** Tsushima root terrain-normal blend weight in `[0..1]` (default 0.60). */
  readonly rootNormalBlend?: number;
  /** Tsushima root terrain-color blend weight in `[0..1]` (default 0.45). */
  readonly rootColorBlend?: number;
  /** Root ambient occlusion floor in `[0.05..1.0]` (default 0.28). */
  readonly rootAo?: number;
  /**
   * Optional authored 3D PBR-textured mesh prototype (fern, grass clump, moss patch, litter).
   * When provided, Channel B scatters this 3D mesh on GPU around the camera via
   * `drawIndexedIndirect` with zero `GpuScene` instances instead of procedural blades.
   */
  readonly mesh?: GroundCoverMeshPrototype;
  /** Terrain-normal tilt alignment weight for mesh prototypes in `[0..1]` (overrides `mesh.slopeAlign`). */
  readonly slopeAlign?: number;
}

export class GroundCoverLayer {
  readonly name: string;
  enabled: boolean;
  cellSize: number;
  bladesPerCell: number;
  maxDistance: number;
  fadeStartDistance: number;
  lodDistance: number;
  bladeWidth: number;
  bladeHeight: number;
  heightRandomness: number;
  leanMin: number;
  leanMax: number;
  curveFactor: number;
  clumpScale: number;
  clumpStrength: number;
  distanceWidening: number;
  minSlopeCos: number;
  minDensity: number;
  densityChannel: 0 | 1 | 2 | 3;
  seed: number;
  baseColor: [number, number, number];
  tipColor: [number, number, number];
  clumpColor: [number, number, number];
  subsurfaceColor: [number, number, number];
  subsurfaceWeight: number;
  subsurfacePower: number;
  subsurfaceThickness: number;
  roughness: number;
  windStrength: number;
  windFlutter: number;
  rootNormalBlend: number;
  rootColorBlend: number;
  rootAo: number;
  readonly mesh?: GroundCoverMeshPrototype;
  slopeAlign: number;

  constructor(options: GroundCoverLayerOptions = {}) {
    this.name = options.name ?? "ground-cover";
    this.enabled = options.enabled ?? true;
    this.cellSize = Math.max(0.05, options.cellSize ?? 0.22);
    this.bladesPerCell = Math.min(4, Math.max(1, Math.round(options.bladesPerCell ?? 1)));
    this.maxDistance = Math.max(2, options.maxDistance ?? 45);
    this.fadeStartDistance = Math.min(this.maxDistance * 0.98, Math.max(1, options.fadeStartDistance ?? this.maxDistance * 0.75));
    this.lodDistance = Math.min(this.maxDistance, Math.max(1, options.lodDistance ?? 16));
    this.bladeWidth = Math.max(0.005, options.bladeWidth ?? 0.055);
    const hasMesh = options.mesh !== undefined;
    this.bladeHeight = Math.max(0.02, options.bladeHeight ?? (hasMesh ? 1.0 : 0.42));
    this.heightRandomness = Math.min(0.85, Math.max(0, options.heightRandomness ?? (hasMesh ? 0.35 : 0.42)));
    this.leanMin = Math.max(0, options.leanMin ?? 0.12);
    this.leanMax = Math.max(this.leanMin, options.leanMax ?? 0.48);
    this.curveFactor = Math.min(1.4, Math.max(0, options.curveFactor ?? 0.55));
    this.clumpScale = Math.max(0.25, options.clumpScale ?? 2.4);
    this.clumpStrength = Math.min(1, Math.max(0, options.clumpStrength ?? 0.65));
    this.distanceWidening = Math.max(1, options.distanceWidening ?? 1.75);
    this.minSlopeCos = Math.min(1, Math.max(-1, options.minSlopeCos ?? 0.65));
    this.minDensity = Math.min(1, Math.max(0, options.minDensity ?? 0.05));
    this.densityChannel = options.densityChannel ?? 0;
    this.seed = Math.trunc(options.seed ?? 0) >>> 0;
    const base = options.baseColor ?? (hasMesh ? [1.0, 1.0, 1.0] : [0.035, 0.085, 0.018]);
    const tip = options.tipColor ?? [0.22, 0.36, 0.075];
    const clump = options.clumpColor ?? (hasMesh ? [0.42, 0.42, 0.42] : [0.26, 0.28, 0.07]);
    const sss = options.subsurfaceColor ?? [0.42, 0.65, 0.12];
    this.baseColor = [base[0], base[1], base[2]];
    this.tipColor = [tip[0], tip[1], tip[2]];
    this.clumpColor = [clump[0], clump[1], clump[2]];
    this.subsurfaceColor = [sss[0], sss[1], sss[2]];
    this.subsurfaceWeight = Math.min(1, Math.max(0, options.subsurfaceWeight ?? (hasMesh ? 0.55 : 0.72)));
    this.subsurfacePower = Math.max(0.5, options.subsurfacePower ?? 10.0);
    this.subsurfaceThickness = Math.min(1, Math.max(0, options.subsurfaceThickness ?? 0.30));
    this.roughness = Math.min(1, Math.max(0.08, options.roughness ?? (hasMesh ? 0.65 : 0.50)));
    this.windStrength = Math.max(0, options.windStrength ?? (hasMesh ? 0.55 : 0.85));
    this.windFlutter = Math.max(0, options.windFlutter ?? (hasMesh ? 0.35 : 0.55));
    this.rootNormalBlend = Math.min(1, Math.max(0, options.rootNormalBlend ?? (hasMesh ? 0.30 : 0.60)));
    this.rootColorBlend = Math.min(1, Math.max(0, options.rootColorBlend ?? (hasMesh ? 0.25 : 0.45)));
    this.rootAo = Math.min(1, Math.max(0.05, options.rootAo ?? (hasMesh ? 0.42 : 0.28)));
    this.mesh = options.mesh;
    this.slopeAlign = Math.min(1, Math.max(0, options.slopeAlign ?? options.mesh?.slopeAlign ?? 0.45));
  }
}
