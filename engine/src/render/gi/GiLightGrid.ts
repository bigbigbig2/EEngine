import type { AuthoredDirectionalSky } from "../../material/InternalAuthoredDirectionalSky.js";
import { type GPULightCollection, packDirectionalLightRecord, packPointLightRecord, packSpotLightRecord, packRectAreaLightRecord } from "../../gpu/LightDatabase.js";
import { internalQuadraticSmooth, assertInternalLightRadiometryInput,internalAuthoredDirectionalEmitter } from "../../light/InternalLightRadiometry.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { DirectionalLight } from "../../light/DirectionalLight.js";
import type { PointLight } from "../../light/PointLight.js";
import type { RectAreaLight } from "../../light/RectAreaLight.js";
import type { SpotLight } from "../../light/SpotLight.js";
import { GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_SLOTS } from "../../shaders/gi/gi_world_sdf.js";
import {
  GI_CACHE_INFLUENCE_RADIUS_M,
  GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
  GI_DIRTY_COMPACT_BOX_LIMIT,
  GI_DIRTY_EVENT_LOCAL_LIGHT,
  GI_DIRTY_EVENT_LOCAL_LIGHT_SMOOTH,
  giCompactDirtyBoxesLinear,
  type GiDirtyBox, type GiDirtyShadowSource,
} from "./GiDynamicClassifier.js";
import { captureAmortizationOff, captureOverrideState } from "../../devtools/CaptureOverrides.js";

type GiWorldSdfPageCoord = readonly [number, number, number];

function giWorldSdfPageCoord(
  worldPosition: readonly [number, number, number],
  _level: number
): GiWorldSdfPageCoord {
  const span = Math.fround(0.5 * 7);
  return [
    Math.floor(worldPosition[0] / span),
    Math.floor(worldPosition[1] / span),
    Math.floor(worldPosition[2] / span),
  ];
}

function giWorldSdfRingSlot(coord: GiWorldSdfPageCoord, dim: number): number {
  const wrap = (v: number) => ((v % dim) + dim) % dim;
  return (wrap(coord[2]) * dim + wrap(coord[1])) * dim + wrap(coord[0]);
}

/** Coarse page span in world metres (matches GiWorldSdf level 1: 7 * 0.5 m = 3.5 m). */
export const GI_LIGHT_GRID_COARSE_SPAN = Math.fround(0.5 * 7);
/** Top-K acceleration tier capacity per coarse page (design §6.4.2, Card B B3). */
export const GI_LIGHT_GRID_K_LIGHT = 32;
/** Top-K acceleration tier capacity for infinite-range + non-sun directional lights in the global list. */
export const GI_LIGHT_GRID_GLOBAL_MAX = 64;
/** Initial resident light-record capacity (grows dynamically without truncation when active lights > 1024). */
export const GI_LIGHT_GRID_MAX_LIGHTS = 1024;
/** Initial overflow tail-pool word capacity appended to `gi_light_grid_data` (grows dynamically when exceeded). */
export const GI_LIGHT_GRID_INITIAL_TAIL_WORDS = 4096;
/** RIS candidate draws per updated cell (design §6.4.2). */
export const GI_LIGHT_GRID_RIS_CANDIDATES = 4;

// Keep the existing 64-byte record; nonzero profiles alone occupy a compact
// sparse suffix of the same owner gridData, addressed by the exact type tag.
export const GI_LIGHT_GRID_RECORD_WORDS = 16;
export const GI_LIGHT_GRID_RECORD_BYTES = GI_LIGHT_GRID_RECORD_WORDS * 4;
export const GI_LIGHT_TYPE_POINT = 0;
export const GI_LIGHT_TYPE_SPOT = 1;
export const GI_LIGHT_TYPE_DIRECTIONAL = 2;
export const GI_LIGHT_TYPE_RECT_AREA = 3;

export interface GiLightCpuRecord {
  readonly id: number;
  readonly type:
    | typeof GI_LIGHT_TYPE_POINT
    | typeof GI_LIGHT_TYPE_SPOT
    | typeof GI_LIGHT_TYPE_DIRECTIONAL
    | typeof GI_LIGHT_TYPE_RECT_AREA;
  readonly posOrDir: readonly [number, number, number];
  readonly colorIntensity: readonly [number, number, number];
  readonly range: number;
  readonly spotDir: readonly [number, number, number];
  readonly coneCos: number;
  readonly penumbraCos: number;
  readonly radius: number;
  /** Source participation: false is an explicit authored unshadowed light. */
  readonly castsShadow?: boolean;
  readonly quadraticSmooth?: number;
  readonly authoredSky?: AuthoredDirectionalSky;
  readonly sourceTriangleIndices?: readonly number[];
  /** Unit right axis for GI_LIGHT_TYPE_RECT_AREA (up = cross(spotDir, rectRight)). */
  readonly rectRight?: readonly [number, number, number];
  /** Half-width in meters for GI_LIGHT_TYPE_RECT_AREA. */
  readonly rectHalfW?: number;
  /** Half-height in meters for GI_LIGHT_TYPE_RECT_AREA. */
  readonly rectHalfH?: number;
  /** Two-sided flag for GI_LIGHT_TYPE_RECT_AREA. */
  readonly twoSided?: boolean;
  /** Sorting weight `luminance * max(range, 1)` used to partition Top-K acceleration tier vs overflow tail tier. */
  readonly importance: number;
}

export interface GiLightGridBuildResult {
  readonly lightCount: number;
  readonly globalCount: number;
  readonly globalTailCount: number;
  readonly pageOverflows: number;
  readonly globalOverflows: number;
  readonly recordOverflow: number;
  readonly displacedImportance: number;
  readonly compensatedImportance: number;
  readonly recordData: Float32Array;
  /** Nonzero authored profiles, in reverse ordinal order at gridData suffix. */
  readonly profileData: Float32Array;
  readonly authoredCoverageCount: number;
  readonly pageCounts: Uint32Array;
  readonly pageIndices: Uint32Array;
  readonly globalIndices: Uint32Array;
  /** `2 * slots` words: `[pageTailOffset, pageTailCount]` per coarse page slot (offset relative to `tailPool`). */
  readonly pageTailMeta: Uint32Array;
  /** Compact overflow index pool: `[globalTail (0..globalTailCount), ...pageTail slices]`. */
  readonly tailPool: Uint32Array;
}

const EMPTY_LIGHT_PROFILES = new Float32Array(0);
export interface GiAuthoredMaterialSource { readonly materialSlot:number; readonly authoredSky?:AuthoredDirectionalSky }
const EMPTY_AUTHORED_SOURCES:readonly GiAuthoredMaterialSource[]=[];
/** Only the current authenticated source/triangle and actual light-record ordinal
 * are linked. Arbitrary analytic lights, removed proposals and clones do not
 * match. No common buffer or ordinary-scene allocation. */
export function giAuthoredCoverageTable(lights:readonly GiLightCpuRecord[],materials:readonly GiAuthoredMaterialSource[]):number[]{
  if(!materials.some(m=>m.authoredSky?.sourceGeometryIdentity!==undefined))return [];
  const slots=new Map<string,number>();
  for(const m of materials){const key=m.authoredSky?.sourceGeometryIdentity;if(key){if(slots.has(key))throw new Error("Ambiguous authored GI material source identity");slots.set(key,m.materialSlot);}}
  const rows:number[]=[],seen=new Set<string>();
  for(const [i,l] of lights.entries()){
    const key=l.authoredSky?.sourceGeometryIdentity, slot=key===undefined?undefined:slots.get(key);
    if(slot===undefined||!l.sourceTriangleIndices?.length||l.type!==GI_LIGHT_TYPE_RECT_AREA||l.castsShadow===false||l.twoSided)continue;
    if(!Number.isSafeInteger(slot)||slot<0||slot>=0xffffffff||i>=0xffffffff)throw new Error("Invalid authored GI coverage address");
    for(const tri of l.sourceTriangleIndices){const id=slot+":"+tri;if(seen.has(id))throw new Error("Duplicate authored GI proposal partition");seen.add(id);rows.push(slot,tri,i);}
  }
  return rows;
}

const lum709 = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function effectiveLightReachRadius(l: GiLightCpuRecord): number {
  if (l.type === GI_LIGHT_TYPE_RECT_AREA) {
    return l.range + Math.hypot(l.rectHalfW ?? 0.5, l.rectHalfH ?? 0.5);
  }
  return l.range + Math.max(0, l.radius ?? 0);
}
/**
 * Physical inclusive source support of a complete coarse cell. This is not a
 * rank/energy threshold. Every sample which can produce positive incident
 * light remains in the same existing lossless page/global/tail proposal.
 * The cell is expanded for f32 publication and floor(p / span) addressing.
 */
function giLightCellDirectionalSupport(l:GiLightCpuRecord,x:number,y:number,z:number,span:number):boolean {
  // Authored directional emission's legacy GI source consumer evaluates at
  // its real biased origin (up to 25 mm). Keep that source's complete half-space
  // support rather than cull using the unshifted receiver plane.
  if(l.authoredSky)return true;
  if(l.type!==GI_LIGHT_TYPE_SPOT&&(l.type!==GI_LIGHT_TYPE_RECT_AREA||l.twoSided))return true;
  const pos=l.posOrDir.map(Math.fround),dir=l.spotDir.map(Math.fround);
  const mid=[(x+0.5)*span,(y+0.5)*span,(z+0.5)*span];
  const v=mid.map((m,k)=>m-pos[k]!);
  const scale=Math.max(1,span,...mid.map(Math.abs),...pos.map(Math.abs));
  const pad=Math.max(1.0e-4,scale*2.0e-6);
  const half=span*0.5+pad;
  if(![...pos,...dir,...v,pad].every(Number.isFinite))return true;
  const axial=v[0]!*dir[0]!+v[1]!*dir[1]!+v[2]!*dir[2]!;
  const axisLength=Math.hypot(...dir);
  if(!(axisLength>0.999&&axisLength<1.001))return true;
  if(l.type===GI_LIGHT_TYPE_RECT_AREA){
    // Every point in the expanded cell lies behind the authored emitter's
    // plane only if the maximum affine dot product is strictly negative.
    return axial+half*(Math.abs(dir[0]!)+Math.abs(dir[1]!)+Math.abs(dir[2]!))>=-pad*axisLength;
  }
  const cone=Math.fround(l.coneCos),radius=Math.max(0,l.radius,Math.fround(l.radius));
  if(!Number.isFinite(cone)||cone<=0||cone>1||!Number.isFinite(radius))return true;
  // Angular cap of every finite emitter point -> every cell point.
  // Includes true sphere samples and the smaller legacy quadrature support.
  const distance=Math.hypot(...v),bound=Math.sqrt(3)*half+radius+pad;
  if(!(distance>bound))return true;
  const outer=Math.acos(Math.max(-1,Math.min(1,(cone-2.0e-6)/axisLength)));
  const spread=Math.asin(Math.min(1,bound/distance));
  const cap=Math.min(Math.PI,outer+spread+2.0e-5);
  return axial>=Math.cos(cap)*distance*axisLength;
}


/**
 * Pure CPU coarse-page light binning with lossless overflow tail pool (Card B B3, no GPU, unit-testable).
 * Aligns 1:1 with GiWorldSdf's 23^3 toroidal coarse page table (`GI_WORLD_SDF_TABLE_DIM`).
 * Every active light (>32 per page, >64 global, >1024 total) remains reachable with strictly positive probability.
 */
export function giBuildLightGridCpu(
  lights: readonly GiLightCpuRecord[],
  coarseOrigin: GiWorldSdfPageCoord,
  dim = GI_WORLD_SDF_TABLE_DIM,
  kLight = GI_LIGHT_GRID_K_LIGHT,
  globalMax = GI_LIGHT_GRID_GLOBAL_MAX,
  materials:readonly GiAuthoredMaterialSource[]=EMPTY_AUTHORED_SOURCES
): GiLightGridBuildResult {
  const slots = dim * dim * dim;
  const lightCount = lights.length;
  const recordOverflow = 0;

  // Same existing physical record; no data or allocation for zero profiles.
  const recordData = new Float32Array(new ArrayBuffer(Math.max(1, lightCount) * GI_LIGHT_GRID_RECORD_BYTES));
  const pageCounts = new Uint32Array(new ArrayBuffer(slots * 4));
  const pageIndices = new Uint32Array(new ArrayBuffer(slots * kLight * 4));
  const globalIndices = new Uint32Array(new ArrayBuffer(globalMax * 4));
  const pageTailMeta = new Uint32Array(new ArrayBuffer(slots * 2 * 4));

  const half = Math.floor(dim / 2);
  const span = GI_LIGHT_GRID_COARSE_SPAN;
  const minPageX = coarseOrigin[0] - half;
  const maxPageX = coarseOrigin[0] + (dim - 1 - half);
  const minPageY = coarseOrigin[1] - half;
  const maxPageY = coarseOrigin[1] + (dim - 1 - half);
  const minPageZ = coarseOrigin[2] - half;
  const maxPageZ = coarseOrigin[2] + (dim - 1 - half);

  const touched = new Map<number, { idx: number; imp: number; id: number }[]>();
  const globalList: { idx: number; imp: number; id: number }[] = [];
  const coverage=giAuthoredCoverageTable(lights,materials);
  const authoredCoverageCount=coverage.length/3;
  // Reserve a true-u32 suffix table; the actual profile coefficient words
  // still use the existing reversed f32 layout and backward address.
  let profiles:number[]|null=coverage.length?new Array(coverage.length+1).fill(0):null;

  for (let i = 0; i < lightCount; i++) {
    const l = lights[i]!;
    const o = i * GI_LIGHT_GRID_RECORD_WORDS;
    recordData[o] = l.posOrDir[0];
    recordData[o + 1] = l.posOrDir[1];
    recordData[o + 2] = l.posOrDir[2];
    const smooth = l.quadraticSmooth ?? 0;
    if (l.authoredSky) {
      // The suffix is reversed at upload. A one-based backwards address
      // identifies this entire actual profile (including exact Smooth).
      (profiles ??= []).push(smooth,...[...l.authoredSky.words].reverse());
      const offset=profiles.length;
      if(offset>0x1fffff)throw new RangeError("GI directional profile address exceeds packed exact integer");
      recordData[o+3]=0x800000 + 4*offset + l.type;
    } else if (smooth > 0) {
      (profiles ??= []).push(smooth);
      const tag = l.type + 4 * profiles.length;
      if (tag > 0x7fffff) throw new RangeError("GI light radiometry profile ordinal exceeds exact packed integer");
      recordData[o + 3] = tag;
    } else {
      recordData[o + 3] = l.type;
    }
    // Signed integer tag preserves the full positive profile address. -1
    // denotes unshadowed Point without requiring a second buffer or -0.
    if (l.castsShadow === false) recordData[o + 3] = -1 - recordData[o + 3]!;
    recordData[o + 4] = l.colorIntensity[0];
    recordData[o + 5] = l.colorIntensity[1];
    recordData[o + 6] = l.colorIntensity[2];
    recordData[o + 7] = l.range;
    recordData[o + 8] = l.spotDir[0];
    recordData[o + 9] = l.spotDir[1];
    recordData[o + 10] = l.spotDir[2];
    if (l.type === GI_LIGHT_TYPE_RECT_AREA) {
      const halfW = Math.max(1e-4, l.rectHalfW ?? 0.5);
      const halfH = Math.max(1e-4, l.rectHalfH ?? 0.5);
      const right = l.rectRight ?? [1, 0, 0];
      recordData[o + 11] = l.twoSided ? -halfW : halfW;
      recordData[o + 12] = right[0];
      recordData[o + 13] = right[1];
      recordData[o + 14] = right[2];
      recordData[o + 15] = halfH;
    } else {
      recordData[o + 11] = l.coneCos;
      recordData[o + 12] = l.penumbraCos;
      recordData[o + 13] = l.radius;
      recordData[o + 14] = 0;
      recordData[o + 15] = 0;
    }

    if (l.type === GI_LIGHT_TYPE_DIRECTIONAL || !(l.range > 0) || l.range >= 1e18) {
      globalList.push({ idx: i, imp: l.importance, id: l.id });
      continue;
    }

    const reach=effectiveLightReachRadius(l)+(l.authoredSky?0.025:0);
    const r=reach+Math.max(1.0e-4,Math.max(1,reach,...l.posOrDir.map(Math.abs))*2.0e-6);
    const p0x = Math.max(minPageX, Math.floor((l.posOrDir[0] - r) / span));
    const p1x = Math.min(maxPageX, Math.floor((l.posOrDir[0] + r) / span));
    const p0y = Math.max(minPageY, Math.floor((l.posOrDir[1] - r) / span));
    const p1y = Math.min(maxPageY, Math.floor((l.posOrDir[1] + r) / span));
    const p0z = Math.max(minPageZ, Math.floor((l.posOrDir[2] - r) / span));
    const p1z = Math.min(maxPageZ, Math.floor((l.posOrDir[2] + r) / span));

    for (let pz = p0z; pz <= p1z; pz++) {
      for (let py = p0y; py <= p1y; py++) {
        for (let px = p0x; px <= p1x; px++) {
          const bx0 = px * span;
          const by0 = py * span;
          const bz0 = pz * span;
          const cx = Math.max(bx0, Math.min(l.posOrDir[0], bx0 + span));
          const cy = Math.max(by0, Math.min(l.posOrDir[1], by0 + span));
          const cz = Math.max(bz0, Math.min(l.posOrDir[2], bz0 + span));
          const dx = l.posOrDir[0] - cx;
          const dy = l.posOrDir[1] - cy;
          const dz = l.posOrDir[2] - cz;
          if (dx * dx + dy * dy + dz * dz > r * r || !giLightCellDirectionalSupport(l,px,py,pz,span)) {
            continue;
          }

          const slot = giWorldSdfRingSlot([px, py, pz], dim);
          let arr = touched.get(slot);
          if (arr === undefined) {
            arr = [];
            touched.set(slot, arr);
          }
          arr.push({ idx: i, imp: l.importance, id: l.id });
        }
      }
    }
  }

  const byImpDesc = (
    a: { idx: number; imp: number; id: number },
    b: { idx: number; imp: number; id: number }
  ): number => b.imp - a.imp || a.id - b.id || a.idx - b.idx;

  let globalOverflows = 0;
  let displacedImportance = 0;
  let compensatedImportance = 0;
  const tailChunks: number[] = [];

  if (globalList.length > globalMax) {
    globalList.sort(byImpDesc);
    globalOverflows = globalList.length - globalMax;
  }
  const globalCount = Math.min(globalList.length, globalMax);
  for (let j = 0; j < globalCount; j++) {
    globalIndices[j] = globalList[j]!.idx;
  }
  const globalTailCount = globalOverflows;
  for (let j = globalCount; j < globalList.length; j++) {
    const item = globalList[j]!;
    tailChunks.push(item.idx);
    displacedImportance += item.imp;
    compensatedImportance += item.imp;
  }

  let pageOverflows = 0;
  for (const [slot, arr] of touched) {
    if (arr.length > kLight) {
      arr.sort(byImpDesc);
      const overflowCount = arr.length - kLight;
      pageOverflows += overflowCount;
      const tailOffset = tailChunks.length;
      pageTailMeta[slot * 2] = tailOffset;
      pageTailMeta[slot * 2 + 1] = overflowCount;
      for (let j = kLight; j < arr.length; j++) {
        const item = arr[j]!;
        tailChunks.push(item.idx);
        displacedImportance += item.imp;
        compensatedImportance += item.imp;
      }
    }
    const n = Math.min(arr.length, kLight);
    pageCounts[slot] = n;
    const base = slot * kLight;
    for (let j = 0; j < n; j++) {
      pageIndices[base + j] = arr[j]!.idx;
    }
  }

  const tailPool = Uint32Array.from(tailChunks);
  const profileData=profiles===null?EMPTY_LIGHT_PROFILES:Float32Array.from(profiles.reverse());
  if(coverage.length){const words=new Uint32Array(profileData.buffer,profileData.byteOffset,profileData.length);words.set(coverage,words.length-coverage.length-1);words[words.length-1]=authoredCoverageCount;}

  return {
    lightCount,
    globalCount,
    globalTailCount,
    pageOverflows,
    globalOverflows,
    recordOverflow,
    displacedImportance,
    compensatedImportance,
    recordData,
    profileData,
    authoredCoverageCount,
    pageCounts,
    pageIndices,
    globalIndices,
    pageTailMeta,
    tailPool,
  };
}

/**
 * Exact CPU mirror of `gi_surface_cache_update_trace`'s unbiased 2-tier RIS (`Top-K` acceleration tier + `Tail` overflow tier).
 * Allocates 3 draws to `Top-K` and 1 draw to `Tail` whenever both tiers are non-empty, guaranteeing every active light
 * has strictly positive proposal probability and exact unit expectation `E[est] === sum_i irradiance(i)`.
 */
export function giTwoTierRisSampleCpu(
  built: GiLightGridBuildResult,
  pageSlot: number | null,
  evalIrradiance: (lightIndex: number) => number,
  nextU32: () => number,
  kLight = GI_LIGHT_GRID_K_LIGHT
): number {
  const pageCount = pageSlot !== null ? (built.pageCounts[pageSlot] ?? 0) : 0;
  const pageTailOffset = pageSlot !== null ? (built.pageTailMeta[pageSlot * 2] ?? 0) : 0;
  const pageTailCount = pageSlot !== null ? (built.pageTailMeta[pageSlot * 2 + 1] ?? 0) : 0;
  const globalCount = built.globalCount;
  const globalTailCount = built.globalTailCount;
  const topTotal = pageCount + globalCount;
  const tailTotal = pageTailCount + globalTailCount;
  if (topTotal + tailTotal === 0) {
    return 0;
  }
  const tailDraws = tailTotal > 0 ? (topTotal > 0 ? 1 : 4) : 0;
  const topDraws = topTotal > 0 ? Math.min(topTotal, 4 - tailDraws) : 0;
  const draws = topDraws + tailDraws;
  let wSum = 0;
  let chosenIrr = 0;
  let chosenW = 0;
  for (let m = 0; m < draws; m++) {
    const rng = nextU32() >>> 0;
    let lightIdx = 0;
    let tierScale = 0;
    if (m < topDraws) {
      const pick = topTotal <= topDraws ? m : rng % topTotal;
      lightIdx =
        pick < pageCount
          ? built.pageIndices[pageSlot! * kLight + pick]!
          : built.globalIndices[pick - pageCount]!;
      tierScale = topTotal / topDraws;
    } else {
      const tIdx = m - topDraws;
      const pick = tailTotal <= tailDraws ? tIdx : rng % tailTotal;
      lightIdx =
        pick < pageTailCount
          ? built.tailPool[pageTailOffset + pick]!
          : built.tailPool[pick - pageTailCount]!;
      tierScale = tailTotal / tailDraws;
    }
    const irr = Math.max(0, evalIrradiance(lightIdx));
    const weight = irr * tierScale;
    wSum += weight;
    const u = (nextU32() >>> 0) / 4294967295;
    if (weight > 0 && u * wSum < weight) {
      chosenIrr = irr;
      chosenW = irr;
    }
  }
  return wSum > 0 && chosenW > 0 ? chosenIrr * (wSum / Math.max(chosenW, 1e-7)) : 0;
}

function lightAabb(l: GiLightCpuRecord, smoothMotion = false): GiDirtyBox | null {
  if (l.type === GI_LIGHT_TYPE_DIRECTIONAL) {
    return null;
  }
  const infiniteRange = !(l.range > 0) || l.range >= 1e18;
  if (infiniteRange) return null; // Positive inverse-square support extends beyond any arbitrary reach.
  const r = effectiveLightReachRadius(l);
  return {
    min: [l.posOrDir[0] - r, l.posOrDir[1] - r, l.posOrDir[2] - r],
    max: [l.posOrDir[0] + r, l.posOrDir[1] + r, l.posOrDir[2] + r],
    kind: GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
    influenceRadius: smoothMotion ? 0 : GI_CACHE_INFLUENCE_RADIUS_M,
    eventMask: smoothMotion ? GI_DIRTY_EVENT_LOCAL_LIGHT_SMOOTH : GI_DIRTY_EVENT_LOCAL_LIGHT,
  };
}

function sameLightRecord(a: GiLightCpuRecord, b: GiLightCpuRecord): boolean {
  // Compare the values actually represented by the GPU record, not a per-update
  // epsilon. Small authored edits must not disappear forever as snapshots advance.
  const same = (x: number, y: number) => Math.fround(x) === Math.fround(y);
  const same3 = (x: readonly number[], y: readonly number[]) => x.every((v, i) => same(v, y[i]!));
  return a.type === b.type &&
    (a.castsShadow !== false) === (b.castsShadow !== false) &&
    same(a.quadraticSmooth ?? 0, b.quadraticSmooth ?? 0) &&
    a.authoredSky?.key === b.authoredSky?.key &&
    (a.sourceTriangleIndices===b.sourceTriangleIndices||Boolean(a.sourceTriangleIndices&&b.sourceTriangleIndices&&a.sourceTriangleIndices.length===b.sourceTriangleIndices.length&&a.sourceTriangleIndices.every((v,i)=>v===b.sourceTriangleIndices![i]))) &&
    same3(a.posOrDir, b.posOrDir) &&
    same3(a.colorIntensity, b.colorIntensity) &&
    same(a.range, b.range) &&
    same(a.radius ?? 0, b.radius ?? 0) &&
    same3(a.spotDir, b.spotDir) &&
    same(a.coneCos, b.coneCos) &&
    same(a.penumbraCos, b.penumbraCos) &&
    same(a.rectHalfW ?? 0, b.rectHalfW ?? 0) &&
    same(a.rectHalfH ?? 0, b.rectHalfH ?? 0) &&
    Boolean(a.twoSided) === Boolean(b.twoSided) &&
    same3(a.rectRight ?? [1, 0, 0], b.rectRight ?? [1, 0, 0]);
}

/**
 * Computes affected local-light world AABBs between `previous` and `next` snapshots (anchor A1).
 * Returns `fullReset = true` if any infinite-range or directional light changed.
 */
export function giDiffLightSnapshots(
  previous: readonly GiLightCpuRecord[],
  next: readonly GiLightCpuRecord[]
): { readonly fullReset: boolean; readonly hadStep: boolean; readonly dirtyBoxes: readonly GiDirtyBox[] } {
  const prevById = new Map<number, GiLightCpuRecord>();
  for (const l of previous) {
    prevById.set(l.id, l);
  }
  const nextById = new Map<number, GiLightCpuRecord>();
  for (const l of next) {
    nextById.set(l.id, l);
  }

  const raw: GiDirtyBox[] = [];
  let fullReset = false;
  let hadStep = false;

  for (const l of next) {
    const old = prevById.get(l.id);
    if (old !== undefined && sameLightRecord(old, l)) {
      continue;
    }
    let lightHadStep = false;
    if (old === undefined) {
      hadStep = true;
      lightHadStep = true;
    } else {
      const oldLum = lum709(old.colorIntensity[0], old.colorIntensity[1], old.colorIntensity[2]);
      const newLum = lum709(l.colorIntensity[0], l.colorIntensity[1], l.colorIntensity[2]);
      const maxLum = Math.max(oldLum, newLum, 1e-4);
      const maxRange = Math.max(old.range, l.range, 1e-4);
      const changedColor = l.colorIntensity.some((v, i) =>
        Math.abs(v - old.colorIntensity[i]!) > 0.25 * Math.max(Math.abs(v), Math.abs(old.colorIntensity[i]!), 1e-8));
      if (old.type !== l.type || (old.castsShadow !== false) !== (l.castsShadow !== false) || (old.quadraticSmooth ?? 0) !== (l.quadraticSmooth ?? 0) || old.authoredSky?.key!==l.authoredSky?.key ||
          changedColor || Math.abs(newLum - oldLum) > 0.25 * maxLum || Math.abs(l.range - old.range) > 0.25 * maxRange) {
        hadStep = true;
        lightHadStep = true;
      }
    }
    const smoothMotion = !lightHadStep;
    const bNew = lightAabb(l, smoothMotion);
    const bOld = old !== undefined ? lightAabb(old, smoothMotion) : null;
    if (bNew === null || (old !== undefined && bOld === null)) {
      fullReset = true;
      if (lightHadStep) {
        hadStep = true;
      }
      break;
    }
    raw.push(bNew);
    if (
      bOld !== null &&
      (bOld.min[0] !== bNew.min[0] ||
        bOld.min[1] !== bNew.min[1] ||
        bOld.min[2] !== bNew.min[2] ||
        bOld.max[0] !== bNew.max[0] ||
        bOld.max[1] !== bNew.max[1] ||
        bOld.max[2] !== bNew.max[2])
    ) {
      raw.push(bOld);
    }
  }
  if (!fullReset) {
    for (const old of previous) {
      if (nextById.has(old.id)) {
        continue;
      }
      hadStep = true;
      const bOld = lightAabb(old);
      if (bOld === null) {
        fullReset = true;
        break;
      }
      raw.push(bOld);
    }
  }
  if (fullReset) {
    return { fullReset: true, hadStep, dirtyBoxes: [] };
  }
  const { boxes } = giCompactDirtyBoxesLinear(raw, GI_DIRTY_COMPACT_BOX_LIMIT);
  return { fullReset: false, hadStep, dirtyBoxes: boxes };
}

/** Extracts CPU light records from `GPULightCollection.source.elements`. */
export function giExtractLightRecords(lights: GPULightCollection | undefined): GiLightCpuRecord[] {
  if (lights === undefined) {
    return [];
  }
  const out: GiLightCpuRecord[] = [];
  const triple = (v: ArrayLike<number>): [number, number, number] => [v[0]!, v[1]!, v[2]!];
  const physicalRange = (x: number): number => Number.isFinite(x) && x > 0 && x < 1e18 ? x : 0;
  for (const el of lights.source.elements) {
    assertInternalLightRadiometryInput(el);
    const quadraticSmooth = internalQuadraticSmooth(el);
    const authoredEmitter=internalAuthoredDirectionalEmitter(el);
    const authoredSky=authoredEmitter?.profile;
    // Match the actual Node3D source identity and packed radiance. Slot/rank is
    // a per-publication addressing decision, never a GI history owner.
    const id = el.id;
    const intensity = el.intensity;
    const col = el.color;
    const scale = captureAmortizationOff("revert.gi-cache-local-light") && lum709(col.r, col.g, col.b) > 0
      ? intensity / lum709(col.r, col.g, col.b) : intensity;
    const ci: [number, number, number] = [Math.fround(col.r * scale), Math.fround(col.g * scale), Math.fround(col.b * scale)];
    if (!ci.some(v => v > 0)) continue;
    const lum = lum709(...ci);

    if ((el as PointLight).isPointLight === true) {
      const r = packPointLightRecord(el as PointLight);
      const range = physicalRange(r.distance);
      const radius = Math.max(0, Number(r.radius));
      out.push({
        id, type: GI_LIGHT_TYPE_POINT, posOrDir: triple(r.position),
        colorIntensity: ci, quadraticSmooth, castsShadow: el.casts_shadow, range, spotDir: [0, -1, 0],
        coneCos: -1, penumbraCos: -1, radius,
        importance: lum * Math.max(range + radius, 1),
      });
    } else if ((el as SpotLight).isSpotLight === true) {
      const r = packSpotLightRecord(el as SpotLight);
      const range = physicalRange(r.distance);
      const radius = Math.max(0, Number(r.radius));
      out.push({
        id, type: GI_LIGHT_TYPE_SPOT, posOrDir: triple(r.position),
        colorIntensity: ci, quadraticSmooth, castsShadow: el.casts_shadow, range, spotDir: triple(r.direction),
        coneCos: r.coneCos, penumbraCos: r.penumbraCos, radius,
        importance: lum * Math.max(range + radius, 1),
      });
    } else if ((el as RectAreaLight).isRectAreaLight === true) {
      const light = el as RectAreaLight;
      const r = packRectAreaLightRecord(light);
      // Grid schema stores flux, unlike the direct database's L=Phi/(pi*A*sides).
      // All grid consumers convert it with the SAME canonical emitter area and side.
      const right = triple(r.right_half);
      const halfW = Math.max(1e-4, Math.hypot(...right));
      const halfH = Math.max(1e-4, Math.hypot(...triple(r.up_half)));
      const range = physicalRange(r.distance);
      const radius = Math.hypot(halfW, halfH);
      out.push({
        id, type: GI_LIGHT_TYPE_RECT_AREA, posOrDir: triple(r.position),
        colorIntensity: ci, quadraticSmooth, castsShadow: el.casts_shadow, ...(authoredSky ? { authoredSky } : {}), ...(authoredEmitter?.sourceTriangleIndices?{sourceTriangleIndices:authoredEmitter.sourceTriangleIndices}:{}),
        range, spotDir: triple(r.direction), coneCos: 0, penumbraCos: 0, radius,
        rectRight: right.map(v => v / halfW) as [number, number, number],
        rectHalfW: halfW, rectHalfH: halfH, twoSided: light.twoSided,
        importance: lum * Math.max(range > 0 ? range + radius : 25, 1),
      });
    } else if ((el as DirectionalLight).isDirectionalLight === true) {
      const r = packDirectionalLightRecord(el as DirectionalLight);
      out.push({
        id, type: GI_LIGHT_TYPE_DIRECTIONAL,
        posOrDir: triple(r.direction).map(v => -v) as [number, number, number],
        colorIntensity: ci, quadraticSmooth, castsShadow: el.casts_shadow, range: 0, spotDir: [0, -1, 0],
        coneCos: -1, penumbraCos: -1, radius: 0, importance: lum * 100,
      });
    }
  }
  return out;
}

export const GI_LIGHT_GRID_GLOBAL_OFFSET = 0;
export const GI_LIGHT_GRID_COUNTS_OFFSET = GI_LIGHT_GRID_GLOBAL_MAX;
export const GI_LIGHT_GRID_INDICES_OFFSET = GI_LIGHT_GRID_GLOBAL_MAX + GI_WORLD_SDF_TABLE_SLOTS;
export const GI_LIGHT_GRID_TAIL_META_OFFSET =
  GI_LIGHT_GRID_INDICES_OFFSET + GI_WORLD_SDF_TABLE_SLOTS * GI_LIGHT_GRID_K_LIGHT;
export const GI_LIGHT_GRID_TAIL_POOL_OFFSET = GI_LIGHT_GRID_TAIL_META_OFFSET + GI_WORLD_SDF_TABLE_SLOTS * 2;
export const GI_LIGHT_GRID_DATA_WORDS = GI_LIGHT_GRID_TAIL_POOL_OFFSET + GI_LIGHT_GRID_INITIAL_TAIL_WORDS;

export interface GiLightGridResources {
  /** Exact revision actually synchronized into these GPU source records. */
  readonly publicationRevision?:number;
  readonly lightCount?:number;
  readonly hasShadowedSources?:boolean;
  readonly uniform: GPUBuffer;
  readonly records: GPUBuffer;
  readonly gridData: GPUBuffer;
}

function nextCapacity(current: number, needed: number): number {
  let cap = Math.max(1, current);
  while (cap < needed) {
    cap *= 2;
  }
  return cap;
}

/**
 * GPU owner for G3b World Coarse-Page Light Grid with lossless overflow tail pool (Card B B3).
 * Rebuilds only when `lights.publicationRevision` or coarse window origin changes.
 */
export class GiLightGrid {
  readonly uniform: GPUBuffer;
  records: GPUBuffer;
  gridData: GPUBuffer;

  private uniformHandle: ResourceHandle | null = null;
  private recordsHandle: ResourceHandle | null = null;
  private gridDataHandle: ResourceHandle | null = null;
  private readonly pendingRetired = new Set<{ buf: GPUBuffer; handle: ResourceHandle | null }>();
  private recordCapacity = GI_LIGHT_GRID_MAX_LIGHTS;
  private gridDataWordsCapacity = GI_LIGHT_GRID_DATA_WORDS;

  private lastRevision = -1;
  private lastOverrideRevision = -1;
  private lastOrigin: GiWorldSdfPageCoord | null = null;
  private lastSnapshot: GiLightCpuRecord[] = [];
  private shadowedSourcePresent=false;
  private lastMaterialSources:readonly GiAuthoredMaterialSource[]=EMPTY_AUTHORED_SOURCES;
  private materialCoverageKey="";
  private destroyed = false;

  lightCount = 0;
  globalCount = 0;
  globalTailCount = 0;
  tailPoolWords = 0;
  pageOverflows = 0;
  globalOverflows = 0;
  displacedImportance = 0;
  compensatedImportance = 0;
  rebuilds = 0;

  constructor(private readonly device: GPUDevice, private readonly accounting?: ResourceAccounting) {
    const st = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const u = this.createTrackedBuffer("GI light grid uniform", 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.uniform = u.buf;
    this.uniformHandle = u.handle;
    const rec = this.createTrackedBuffer("GI light grid records", this.recordCapacity * GI_LIGHT_GRID_RECORD_BYTES, st);
    this.records = rec.buf;
    this.recordsHandle = rec.handle;
    const gd = this.createTrackedBuffer("GI light grid packed data", this.gridDataWordsCapacity * 4, st);
    this.gridData = gd.buf;
    this.gridDataHandle = gd.handle;
    device.queue.writeBuffer(
      this.uniform,
      0,
      new Uint32Array([0, 0, 0, 0, 0, 0, GI_LIGHT_GRID_K_LIGHT, GI_WORLD_SDF_TABLE_DIM])
    );
  }

  private createTrackedBuffer(
    label: string,
    size: number,
    usage: GPUBufferUsageFlags
  ): { buf: GPUBuffer; handle: ResourceHandle | null } {
    const buf = this.device.createBuffer({ label, size, usage });
    const handle =
      this.accounting !== undefined
        ? this.accounting.created({ kind: "buffer", category: "resident", owner: "GI/light grid", label, bytes: size }, buf)
        : null;
    return { buf, handle };
  }

  private retireBufferAfterQueue(buf: GPUBuffer, handle: ResourceHandle | null): void {
    const item = { buf, handle };
    this.pendingRetired.add(item);
    const finalize = () => {
      if (!this.pendingRetired.delete(item)) {
        return;
      }
      item.buf.destroy();
      if (item.handle !== null && this.accounting !== undefined) {
        this.accounting.destroyed(item.handle);
      }
    };
    const fence = this.device.queue.onSubmittedWorkDone?.();
    if (fence && typeof fence.then === "function") {
      void fence.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  /** Source reach and extent for actual possible local shadow segments. No irradiance cutoff,
   * including unbounded inverse-square lights. Unshadowed lights do not enter this product. */
  occluderTransportSources(geometry: readonly GiDirtyBox[]): readonly GiDirtyShadowSource[] {
    if (geometry.length === 0) return [];
    const out: GiDirtyShadowSource[] = [];
    for (const light of this.lastSnapshot) {
      if (light.castsShadow === false || (!light.authoredSky&&!light.colorIntensity.some(v => v > 0))) continue;
      const support=lightAabb(light);
      const pad=0.25;
      if(support!==null && !geometry.some(b=>b.min.every((v,i)=>v<=support.max[i]!+pad && b.max[i]!>=support.min[i]!-pad)))continue;
      // Rect sample offsets are bounded by |w|+|h| even after represented-axis rounding.
      const radius=light.type===GI_LIGHT_TYPE_RECT_AREA
        ? Math.abs(light.rectHalfW??0.5)+Math.abs(light.rectHalfH??0.5)
        : Math.max(0,light.radius);
      out.push({center:light.posOrDir,radius,reach:light.range>0&&light.range<1e18?light.range+radius:3e30});
    }
    return out;
  }

  get resources(): GiLightGridResources {
    return {
      uniform: this.uniform,
      records: this.records,
      gridData: this.gridData,
      hasShadowedSources:this.shadowedSourcePresent,publicationRevision:this.lastRevision,lightCount:this.lightCount,
    };
  }

  get allocatedBytes(): number {
    return this.uniform.size + this.records.size + this.gridData.size;
  }

  /**
   * Synchronizes the World light grid if `lights.publicationRevision` or coarse origin changed.
   * Returns selective invalidation boxes (or `fullReset = true`) when lights changed.
   */
  sync(
    lights: GPULightCollection | undefined,
    referenceCamera: readonly [number, number, number],
    materialSources:readonly GiAuthoredMaterialSource[]=EMPTY_AUTHORED_SOURCES
  ): { readonly changed: boolean; readonly fullReset: boolean; readonly hadStep: boolean; readonly dirtyBoxes: readonly GiDirtyBox[] } {
    if (this.destroyed) {
      return { changed: false, fullReset: false, hadStep: false, dirtyBoxes: [] };
    }
    const rev = lights?.publicationRevision ?? 0;
    const origin = giWorldSdfPageCoord(referenceCamera, 1);
    const originChanged =
      this.lastOrigin === null ||
      this.lastOrigin[0] !== origin[0] ||
      this.lastOrigin[1] !== origin[1] ||
      this.lastOrigin[2] !== origin[2];
    const overrideRevision = captureOverrideState().revision;
    const revChanged = rev !== this.lastRevision || overrideRevision !== this.lastOverrideRevision;
    let materialChanged=false;
    if(materialSources!==this.lastMaterialSources){
      const key=materialSources.filter(m=>m.authoredSky?.sourceGeometryIdentity!==undefined).map(m=>m.materialSlot+":"+m.authoredSky!.sourceGeometryIdentity).join("|");
      materialChanged=key!==this.materialCoverageKey;
      this.materialCoverageKey=key;this.lastMaterialSources=materialSources;
    }

    if (!revChanged && !originChanged && !materialChanged) {
      return { changed: false, fullReset: false, hadStep: false, dirtyBoxes: [] };
    }

    const nextSnapshot = revChanged ? giExtractLightRecords(lights) : this.lastSnapshot;
    if(revChanged)this.shadowedSourcePresent=nextSnapshot.some(light=>light.castsShadow!==false&&(light.authoredSky!==undefined||light.colorIntensity.some(v=>v>0)));
    const diff =
      revChanged && this.lastRevision !== -1
        ? giDiffLightSnapshots(this.lastSnapshot, nextSnapshot)
        : { fullReset: false, hadStep: false, dirtyBoxes: [] as readonly GiDirtyBox[] };

    const prevLightCount = this.lightCount;
    const prevTailWords = this.tailPoolWords;
    const built = giBuildLightGridCpu(nextSnapshot,origin,GI_WORLD_SDF_TABLE_DIM,GI_LIGHT_GRID_K_LIGHT,GI_LIGHT_GRID_GLOBAL_MAX,materialSources);
    this.lightCount = built.lightCount;
    this.globalCount = built.globalCount;
    this.globalTailCount = built.globalTailCount;
    this.tailPoolWords = built.tailPool.length;
    this.pageOverflows += built.pageOverflows;
    this.globalOverflows += built.globalOverflows;
    this.displacedImportance = built.displacedImportance;
    this.compensatedImportance = built.compensatedImportance;
    this.rebuilds++;

    const st = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    if (built.lightCount > this.recordCapacity) {
      const nextRecCap = nextCapacity(this.recordCapacity, built.lightCount);
      const prevBuf = this.records;
      const prevHandle = this.recordsHandle;
      const rec = this.createTrackedBuffer("GI light grid records", nextRecCap * GI_LIGHT_GRID_RECORD_BYTES, st);
      this.records = rec.buf;
      this.recordsHandle = rec.handle;
      this.recordCapacity = nextRecCap;
      this.retireBufferAfterQueue(prevBuf, prevHandle);
    }

    const neededGridWords = GI_LIGHT_GRID_TAIL_POOL_OFFSET + built.tailPool.length + built.profileData.length;
    if (neededGridWords > this.gridDataWordsCapacity) {
      const nextWordsCap = nextCapacity(this.gridDataWordsCapacity, neededGridWords);
      const prevBuf = this.gridData;
      const prevHandle = this.gridDataHandle;
      const gd = this.createTrackedBuffer("GI light grid packed data", nextWordsCap * 4, st);
      this.gridData = gd.buf;
      this.gridDataHandle = gd.handle;
      this.gridDataWordsCapacity = nextWordsCap;
      this.retireBufferAfterQueue(prevBuf, prevHandle);
    }

    const uBuf = new ArrayBuffer(32);
    const i32 = new Int32Array(uBuf);
    const u32 = new Uint32Array(uBuf);
    i32[0] = origin[0];
    i32[1] = origin[1];
    i32[2] = origin[2];
    u32[3] = built.globalTailCount | (built.authoredCoverageCount>0?0x80000000:0);
    u32[4] = built.lightCount;
    u32[5] = built.globalCount;
    u32[6] = GI_LIGHT_GRID_K_LIGHT;
    u32[7] = GI_WORLD_SDF_TABLE_DIM;

    this.device.queue.writeBuffer(this.uniform, 0, uBuf);
    if (built.lightCount > 0) {
      this.device.queue.writeBuffer(
        this.records,
        0,
        built.recordData.buffer as ArrayBuffer,
        built.recordData.byteOffset,
        built.lightCount * GI_LIGHT_GRID_RECORD_BYTES
      );
    }
    if (built.profileData.length > 0) {
      this.device.queue.writeBuffer(this.gridData, (this.gridDataWordsCapacity - built.profileData.length) * 4,
        built.profileData.buffer as ArrayBuffer, built.profileData.byteOffset, built.profileData.byteLength);
    }
    if (built.globalCount > 0) {
      this.device.queue.writeBuffer(
        this.gridData,
        GI_LIGHT_GRID_GLOBAL_OFFSET * 4,
        built.globalIndices.buffer as ArrayBuffer,
        built.globalIndices.byteOffset,
        built.globalCount * 4
      );
    }
    if (built.lightCount > 0 || prevLightCount > 0) {
      this.device.queue.writeBuffer(
        this.gridData,
        GI_LIGHT_GRID_COUNTS_OFFSET * 4,
        built.pageCounts.buffer as ArrayBuffer,
        built.pageCounts.byteOffset,
        built.pageCounts.byteLength
      );
      if (built.lightCount > 0) {
        this.device.queue.writeBuffer(
          this.gridData,
          GI_LIGHT_GRID_INDICES_OFFSET * 4,
          built.pageIndices.buffer as ArrayBuffer,
          built.pageIndices.byteOffset,
          built.pageIndices.byteLength
        );
      }
      if (built.tailPool.length > 0 || prevTailWords > 0) {
        this.device.queue.writeBuffer(
          this.gridData,
          GI_LIGHT_GRID_TAIL_META_OFFSET * 4,
          built.pageTailMeta.buffer as ArrayBuffer,
          built.pageTailMeta.byteOffset,
          built.pageTailMeta.byteLength
        );
      }
      if (built.tailPool.length > 0) {
        this.device.queue.writeBuffer(
          this.gridData,
          GI_LIGHT_GRID_TAIL_POOL_OFFSET * 4,
          built.tailPool.buffer as ArrayBuffer,
          built.tailPool.byteOffset,
          built.tailPool.byteLength
        );
      }
    }

    const actualChanged =
      this.lastRevision === -1 ? revChanged : diff.fullReset || diff.hadStep || diff.dirtyBoxes.length > 0;
    this.lastRevision = rev;
    this.lastOverrideRevision = overrideRevision;
    this.lastOrigin = origin;
    this.lastSnapshot = nextSnapshot;
    return { changed: actualChanged||materialChanged, fullReset: diff.fullReset||materialChanged, hadStep: diff.hadStep||materialChanged, dirtyBoxes: diff.dirtyBoxes };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.uniform.destroy();
    this.records.destroy();
    this.gridData.destroy();
    if (this.accounting !== undefined) {
      if (this.uniformHandle !== null) {
        this.accounting.destroyed(this.uniformHandle);
      }
      if (this.recordsHandle !== null) {
        this.accounting.destroyed(this.recordsHandle);
      }
      if (this.gridDataHandle !== null) {
        this.accounting.destroyed(this.gridDataHandle);
      }
    }
    for (const item of this.pendingRetired) {
      item.buf.destroy();
      if (item.handle !== null && this.accounting !== undefined) {
        this.accounting.destroyed(item.handle);
      }
    }
    this.pendingRetired.clear();
  }
}
