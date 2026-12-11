import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { DirectionalLight } from "../../light/DirectionalLight.js";
import type { PointLight } from "../../light/PointLight.js";
import type { RectAreaLight } from "../../light/RectAreaLight.js";
import type { SpotLight } from "../../light/SpotLight.js";
import { GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_TABLE_SLOTS } from "../../shaders/gi/gi_world_sdf.js";
import {
  GI_CACHE_INFLUENCE_RADIUS_M,
  GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
  GI_DIRTY_BOX_LIMIT,
  giMergeDirtyBoxes,
  type GiDirtyBox,
} from "./GiDynamicClassifier.js";
import { giWorldSdfPageCoord, giWorldSdfRingSlot, type GiWorldSdfPageCoord } from "./GiWorldSdf.js";
import { captureAmortizationOff, captureOverrideState } from "../../devtools/CaptureOverrides.js";

/** Coarse page span in world metres (matches GiWorldSdf level 1: 7 * 0.5 m = 3.5 m). */
export const GI_LIGHT_GRID_COARSE_SPAN = Math.fround(0.5 * 7);
/** Maximum local lights stored per coarse page (design §6.4.2, anchor A7). */
export const GI_LIGHT_GRID_K_LIGHT = 32;
/** Maximum infinite-range point/spot lights + non-sun directional lights in the global list. */
export const GI_LIGHT_GRID_GLOBAL_MAX = 64;
/** Maximum total light records uploaded to GI World (point + spot + non-sun directional). */
export const GI_LIGHT_GRID_MAX_LIGHTS = 1024;
/** RIS candidate draws per updated cell (design §6.4.2). */
export const GI_LIGHT_GRID_RIS_CANDIDATES = 4;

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
  /** Unit right axis for GI_LIGHT_TYPE_RECT_AREA (up = cross(spotDir, rectRight)). */
  readonly rectRight?: readonly [number, number, number];
  /** Half-width in meters for GI_LIGHT_TYPE_RECT_AREA. */
  readonly rectHalfW?: number;
  /** Half-height in meters for GI_LIGHT_TYPE_RECT_AREA. */
  readonly rectHalfH?: number;
  /** Two-sided flag for GI_LIGHT_TYPE_RECT_AREA. */
  readonly twoSided?: boolean;
  /** Sorting weight `luminance * max(range, 1)` used when a coarse page exceeds K_light. */
  readonly importance: number;
}

export interface GiLightGridBuildResult {
  readonly lightCount: number;
  readonly globalCount: number;
  readonly pageOverflows: number;
  readonly globalOverflows: number;
  readonly recordOverflow: number;
  readonly recordData: Float32Array;
  readonly pageCounts: Uint32Array;
  readonly pageIndices: Uint32Array;
  readonly globalIndices: Uint32Array;
}

const lum709 = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * Pure CPU coarse-page light binning (no GPU, unit-testable).
 * Aligns 1:1 with GiWorldSdf's 23^3 toroidal coarse page table (`GI_WORLD_SDF_TABLE_DIM`).
 */
export function giBuildLightGridCpu(
  lights: readonly GiLightCpuRecord[],
  coarseOrigin: GiWorldSdfPageCoord,
  dim = GI_WORLD_SDF_TABLE_DIM,
  kLight = GI_LIGHT_GRID_K_LIGHT,
  globalMax = GI_LIGHT_GRID_GLOBAL_MAX
): GiLightGridBuildResult {
  const slots = dim * dim * dim;
  const lightCount = Math.min(lights.length, GI_LIGHT_GRID_MAX_LIGHTS);
  const recordOverflow = Math.max(0, lights.length - GI_LIGHT_GRID_MAX_LIGHTS);

  // 16 floats (64 B) per light record
  const recordData = new Float32Array(new ArrayBuffer(Math.max(1, lightCount) * 64));
  const pageCounts = new Uint32Array(new ArrayBuffer(slots * 4));
  const pageIndices = new Uint32Array(new ArrayBuffer(slots * kLight * 4));
  const globalIndices = new Uint32Array(new ArrayBuffer(globalMax * 4));

  const half = Math.floor(dim / 2);
  const span = GI_LIGHT_GRID_COARSE_SPAN;
  const minPageX = coarseOrigin[0] - half;
  const maxPageX = coarseOrigin[0] + (dim - 1 - half);
  const minPageY = coarseOrigin[1] - half;
  const maxPageY = coarseOrigin[1] + (dim - 1 - half);
  const minPageZ = coarseOrigin[2] - half;
  const maxPageZ = coarseOrigin[2] + (dim - 1 - half);

  // Per-page candidate arrays only allocated for touched pages to keep CPU build fast.
  const touched = new Map<number, { idx: number; imp: number }[]>();
  const globalList: { idx: number; imp: number }[] = [];

  for (let i = 0; i < lightCount; i++) {
    const l = lights[i]!;
    const o = i * 16;
    recordData[o] = l.posOrDir[0];
    recordData[o + 1] = l.posOrDir[1];
    recordData[o + 2] = l.posOrDir[2];
    recordData[o + 3] = l.type;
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
      globalList.push({ idx: i, imp: l.importance });
      continue;
    }

    const r =
      l.type === GI_LIGHT_TYPE_RECT_AREA
        ? l.range + Math.hypot(l.rectHalfW ?? 0.5, l.rectHalfH ?? 0.5)
        : l.range;
    const p0x = Math.max(minPageX, Math.floor((l.posOrDir[0] - r) / span));
    const p1x = Math.min(maxPageX, Math.floor((l.posOrDir[0] + r) / span));
    const p0y = Math.max(minPageY, Math.floor((l.posOrDir[1] - r) / span));
    const p1y = Math.min(maxPageY, Math.floor((l.posOrDir[1] + r) / span));
    const p0z = Math.max(minPageZ, Math.floor((l.posOrDir[2] - r) / span));
    const p1z = Math.min(maxPageZ, Math.floor((l.posOrDir[2] + r) / span));

    for (let pz = p0z; pz <= p1z; pz++) {
      for (let py = p0y; py <= p1y; py++) {
        for (let px = p0x; px <= p1x; px++) {
          // Exact sphere-AABB overlap test against coarse page box.
          const bx0 = px * span;
          const by0 = py * span;
          const bz0 = pz * span;
          const cx = Math.max(bx0, Math.min(l.posOrDir[0], bx0 + span));
          const cy = Math.max(by0, Math.min(l.posOrDir[1], by0 + span));
          const cz = Math.max(bz0, Math.min(l.posOrDir[2], bz0 + span));
          const dx = l.posOrDir[0] - cx;
          const dy = l.posOrDir[1] - cy;
          const dz = l.posOrDir[2] - cz;
          if (dx * dx + dy * dy + dz * dz > r * r) continue;

          const slot = giWorldSdfRingSlot([px, py, pz], dim);
          let arr = touched.get(slot);
          if (arr === undefined) {
            arr = [];
            touched.set(slot, arr);
          }
          arr.push({ idx: i, imp: l.importance });
        }
      }
    }
  }

  let pageOverflows = 0;
  for (const [slot, arr] of touched) {
    if (arr.length > kLight) {
      arr.sort((a, b) => b.imp - a.imp);
      pageOverflows += arr.length - kLight;
    }
    const n = Math.min(arr.length, kLight);
    pageCounts[slot] = n;
    const base = slot * kLight;
    for (let j = 0; j < n; j++) {
      pageIndices[base + j] = arr[j]!.idx;
    }
  }

  let globalOverflows = 0;
  if (globalList.length > globalMax) {
    globalList.sort((a, b) => b.imp - a.imp);
    globalOverflows = globalList.length - globalMax;
  }
  const globalCount = Math.min(globalList.length, globalMax);
  for (let j = 0; j < globalCount; j++) {
    globalIndices[j] = globalList[j]!.idx;
  }

  return {
    lightCount,
    globalCount,
    pageOverflows,
    globalOverflows,
    recordOverflow,
    recordData,
    pageCounts,
    pageIndices,
    globalIndices,
  };
}

function lightAabb(l: GiLightCpuRecord): GiDirtyBox | null {
  if (l.type === GI_LIGHT_TYPE_DIRECTIONAL || !(l.range > 0) || l.range >= 1e18) return null;
  const r =
    l.type === GI_LIGHT_TYPE_RECT_AREA
      ? l.range + Math.hypot(l.rectHalfW ?? 0.5, l.rectHalfH ?? 0.5)
      : l.range;
  return {
    min: [l.posOrDir[0] - r, l.posOrDir[1] - r, l.posOrDir[2] - r],
    max: [l.posOrDir[0] + r, l.posOrDir[1] + r, l.posOrDir[2] + r],
    kind: GI_DIRTY_BOX_KIND_LOCAL_LIGHT,
    influenceRadius: GI_CACHE_INFLUENCE_RADIUS_M,
  };
}

function sameLightRecord(a: GiLightCpuRecord, b: GiLightCpuRecord): boolean {
  const ar = a.rectRight ?? [1, 0, 0];
  const br = b.rectRight ?? [1, 0, 0];
  return (
    a.type === b.type &&
    Math.abs(a.posOrDir[0] - b.posOrDir[0]) <= 1e-4 &&
    Math.abs(a.posOrDir[1] - b.posOrDir[1]) <= 1e-4 &&
    Math.abs(a.posOrDir[2] - b.posOrDir[2]) <= 1e-4 &&
    Math.abs(a.colorIntensity[0] - b.colorIntensity[0]) <= 1e-4 &&
    Math.abs(a.colorIntensity[1] - b.colorIntensity[1]) <= 1e-4 &&
    Math.abs(a.colorIntensity[2] - b.colorIntensity[2]) <= 1e-4 &&
    Math.abs(a.range - b.range) <= 1e-4 &&
    Math.abs((a.radius ?? 0) - (b.radius ?? 0)) <= 1e-4 &&
    Math.abs(a.spotDir[0] - b.spotDir[0]) <= 1e-4 &&
    Math.abs(a.spotDir[1] - b.spotDir[1]) <= 1e-4 &&
    Math.abs(a.spotDir[2] - b.spotDir[2]) <= 1e-4 &&
    Math.abs(a.coneCos - b.coneCos) <= 1e-4 &&
    Math.abs(a.penumbraCos - b.penumbraCos) <= 1e-4 &&
    Math.abs((a.rectHalfW ?? 0) - (b.rectHalfW ?? 0)) <= 1e-4 &&
    Math.abs((a.rectHalfH ?? 0) - (b.rectHalfH ?? 0)) <= 1e-4 &&
    Boolean(a.twoSided) === Boolean(b.twoSided) &&
    Math.abs(ar[0] - br[0]) <= 1e-4 &&
    Math.abs(ar[1] - br[1]) <= 1e-4 &&
    Math.abs(ar[2] - br[2]) <= 1e-4
  );
}

/**
 * Computes affected local-light world AABBs between `previous` and `next` snapshots (anchor A1).
 * Returns `fullReset = true` if any infinite-range or directional light changed.
 */
export function giDiffLightSnapshots(
  previous: readonly GiLightCpuRecord[],
  next: readonly GiLightCpuRecord[]
): { readonly fullReset: boolean; readonly dirtyBoxes: readonly GiDirtyBox[] } {
  const prevById = new Map<number, GiLightCpuRecord>();
  for (const l of previous) prevById.set(l.id, l);
  const nextById = new Map<number, GiLightCpuRecord>();
  for (const l of next) nextById.set(l.id, l);

  const raw: GiDirtyBox[] = [];
  let fullReset = false;

  for (const l of next) {
    const old = prevById.get(l.id);
    if (old !== undefined && sameLightRecord(old, l)) continue;
    const bNew = lightAabb(l);
    const bOld = old !== undefined ? lightAabb(old) : null;
    if (bNew === null || (old !== undefined && bOld === null)) {
      fullReset = true;
      break;
    }
    raw.push(bNew);
    if (bOld !== null) raw.push(bOld);
  }
  if (!fullReset) {
    for (const old of previous) {
      if (nextById.has(old.id)) continue;
      const bOld = lightAabb(old);
      if (bOld === null) {
        fullReset = true;
        break;
      }
      raw.push(bOld);
    }
  }
  if (fullReset) {
    return { fullReset: true, dirtyBoxes: [] };
  }
  const { boxes } = giMergeDirtyBoxes(raw, GI_DIRTY_BOX_LIMIT);
  return { fullReset: false, dirtyBoxes: boxes };
}

/** Extracts CPU light records from `GPULightCollection.source.elements`. */
export function giExtractLightRecords(lights: GPULightCollection | undefined): GiLightCpuRecord[] {
  if (lights === undefined) return [];
  const out: GiLightCpuRecord[] = [];
  let fallbackId = 1;
  for (const el of lights.source.elements) {
    const id = typeof (el as { id?: number }).id === "number" ? (el as { id: number }).id : fallbackId++;
    const intensity = Math.max(0, Number((el as { intensity?: number }).intensity ?? 1));
    const col = (el as { color?: { r: number; g: number; b: number } }).color ?? { r: 1, g: 1, b: 1 };
    // M1 R6 (2026-12-10): same convention as LightDatabase.writeLightColor (color * intensity, no luminance
    // normalisation). The old `intensity / lum(color)` scaling claimed to match it but did not: every non-white
    // light reached the surface cache 1 / lum(color) brighter than the screen shades it. The luminance test stays
    // only to skip black lights. revert.gi-cache-local-light restores the old scaling.
    const colLum = lum709(col.r, col.g, col.b);
    if (colLum <= 1e-6 || intensity <= 1e-6) continue;
    const scale = captureAmortizationOff("revert.gi-cache-local-light") ? intensity / colLum : intensity;
    const ci: [number, number, number] = [col.r * scale, col.g * scale, col.b * scale];
    const lum = lum709(ci[0], ci[1], ci[2]);
    if (lum <= 1e-6) continue;

    if ((el as PointLight).isPointLight === true) {
      const p = el as PointLight;
      const pos = typeof p.getWorldPosition === "function" ? p.getWorldPosition() : p.position;
      const range = Math.max(0, Number(p.distance ?? 0));
      out.push({
        id,
        type: GI_LIGHT_TYPE_POINT,
        posOrDir: [pos.x, pos.y, pos.z],
        colorIntensity: ci,
        range,
        spotDir: [0, -1, 0],
        coneCos: -1,
        penumbraCos: -1,
        radius: Math.max(0, Number((p as { radius?: number }).radius ?? 0)),
        importance: lum * Math.max(range, 1),
      });
    } else if ((el as SpotLight).isSpotLight === true) {
      const s = el as SpotLight;
      const pos = typeof s.getWorldPosition === "function" ? s.getWorldPosition() : s.position;
      const dir = (s as { world_direction?: { x: number; y: number; z: number } }).world_direction ?? { x: 0, y: -1, z: 0 };
      const dLen = Math.hypot(dir.x, dir.y, dir.z) || 1;
      const range = Math.max(0, Number(s.distance ?? 0));
      const angle = Number((s as { angle?: number }).angle ?? Math.PI / 4);
      const penumbra = Number((s as { penumbra?: number }).penumbra ?? 0);
      const coneCos = Math.cos(angle);
      const penumbraCos = Math.cos(angle * (1 - Math.max(0, Math.min(1, penumbra))));
      out.push({
        id,
        type: GI_LIGHT_TYPE_SPOT,
        posOrDir: [pos.x, pos.y, pos.z],
        colorIntensity: ci,
        range,
        spotDir: [dir.x / dLen, dir.y / dLen, dir.z / dLen],
        coneCos,
        penumbraCos,
        radius: Math.max(0, Number((s as { radius?: number }).radius ?? 0)),
        importance: lum * Math.max(range, 1),
      });
    } else if ((el as RectAreaLight).isRectAreaLight === true) {
      const r = el as RectAreaLight;
      const wm = r.worldMatrix;
      const px = wm ? wm[12]! : r.position.x;
      const py = wm ? wm[13]! : r.position.y;
      const pz = wm ? wm[14]! : r.position.z;
      let dx = wm ? wm[8]! : 0;
      let dy = wm ? wm[9]! : -1;
      let dz = wm ? wm[10]! : 0;
      const dLen = Math.hypot(dx, dy, dz);
      if (dLen > 1e-6) {
        dx /= dLen;
        dy /= dLen;
        dz /= dLen;
      } else {
        dx = 0;
        dy = -1;
        dz = 0;
      }
      let rx = wm ? wm[0]! : 1;
      let ry = wm ? wm[1]! : 0;
      let rz = wm ? wm[2]! : 0;
      const rDotD = rx * dx + ry * dy + rz * dz;
      rx -= dx * rDotD;
      ry -= dy * rDotD;
      rz -= dz * rDotD;
      let rLen = Math.hypot(rx, ry, rz);
      if (rLen <= 1e-6) {
        if (Math.abs(dx) < 0.9) {
          rx = 1 - dx * dx;
          ry = -dx * dy;
          rz = -dx * dz;
        } else {
          rx = -dy * dx;
          ry = 1 - dy * dy;
          rz = -dy * dz;
        }
        rLen = Math.hypot(rx, ry, rz) || 1;
      }
      rx /= rLen;
      ry /= rLen;
      rz /= rLen;
      const rawDist = Number(r.distance ?? 0);
      const range = !Number.isFinite(rawDist) || rawDist <= 0 || rawDist >= 1e18 ? 0 : rawDist;
      const halfW = Math.max(1e-4, Number(r.width ?? 1) * 0.5);
      const halfH = Math.max(1e-4, Number(r.height ?? 1) * 0.5);
      out.push({
        id,
        type: GI_LIGHT_TYPE_RECT_AREA,
        posOrDir: [px, py, pz],
        colorIntensity: ci,
        range,
        spotDir: [dx, dy, dz],
        coneCos: 0,
        penumbraCos: 0,
        radius: Math.hypot(halfW, halfH),
        rectRight: [rx, ry, rz],
        rectHalfW: halfW,
        rectHalfH: halfH,
        twoSided: Boolean(r.twoSided),
        importance: lum * Math.max(range > 0 ? range : 25, 1),
      });
    } else if ((el as DirectionalLight).isDirectionalLight === true) {
      const d = el as DirectionalLight;
      const dir = (d as { world_direction?: { x: number; y: number; z: number } }).world_direction ?? { x: 0, y: -1, z: 0 };
      const dLen = Math.hypot(dir.x, dir.y, dir.z) || 1;
      out.push({
        id,
        type: GI_LIGHT_TYPE_DIRECTIONAL,
        posOrDir: [-dir.x / dLen, -dir.y / dLen, -dir.z / dLen],
        colorIntensity: ci,
        range: 0,
        spotDir: [0, -1, 0],
        coneCos: -1,
        penumbraCos: -1,
        radius: 0,
        importance: lum * 100,
      });
    }
  }
  return out;
}

export const GI_LIGHT_GRID_GLOBAL_OFFSET = 0;
export const GI_LIGHT_GRID_COUNTS_OFFSET = GI_LIGHT_GRID_GLOBAL_MAX;
export const GI_LIGHT_GRID_INDICES_OFFSET = GI_LIGHT_GRID_GLOBAL_MAX + GI_WORLD_SDF_TABLE_SLOTS;
export const GI_LIGHT_GRID_DATA_WORDS = GI_LIGHT_GRID_INDICES_OFFSET + GI_WORLD_SDF_TABLE_SLOTS * GI_LIGHT_GRID_K_LIGHT;

export interface GiLightGridResources {
  readonly uniform: GPUBuffer;
  readonly records: GPUBuffer;
  readonly gridData: GPUBuffer;
}

/**
 * GPU owner for G3b World Coarse-Page Light Grid.
 * Rebuilds only when `lights.publicationRevision` or coarse window origin changes.
 */
export class GiLightGrid {
  private readonly handles: ResourceHandle[] = [];
  readonly uniform: GPUBuffer;
  readonly records: GPUBuffer;
  readonly gridData: GPUBuffer;

  private lastRevision = -1;
  /** M1 R6: re-extract records when the diagnostic override set changes (revert.gi-cache-local-light). */
  private lastOverrideRevision = -1;
  private lastOrigin: GiWorldSdfPageCoord | null = null;
  private lastSnapshot: GiLightCpuRecord[] = [];
  private destroyed = false;

  lightCount = 0;
  globalCount = 0;
  pageOverflows = 0;
  globalOverflows = 0;
  rebuilds = 0;

  constructor(private readonly device: GPUDevice, private readonly accounting?: ResourceAccounting) {
    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const b = device.createBuffer({ label, size, usage });
      if (accounting !== undefined) {
        this.handles.push(accounting.created({ kind: "buffer", category: "resident", owner: "GI/light grid", label, bytes: size }, b));
      }
      return b;
    };
    const st = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    // Uniform: origin.xyz (i32) + pad, counts: lightCount, globalCount, kLight, dim (u32) = 32 B
    this.uniform = makeBuf("GI light grid uniform", 32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.records = makeBuf("GI light grid records", GI_LIGHT_GRID_MAX_LIGHTS * 64, st);
    this.gridData = makeBuf("GI light grid packed data", GI_LIGHT_GRID_DATA_WORDS * 4, st);
    device.queue.writeBuffer(this.uniform, 0, new Uint32Array([0, 0, 0, 0, 0, 0, GI_LIGHT_GRID_K_LIGHT, GI_WORLD_SDF_TABLE_DIM]));
  }

  get resources(): GiLightGridResources {
    return {
      uniform: this.uniform,
      records: this.records,
      gridData: this.gridData,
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
    referenceCamera: readonly [number, number, number]
  ): { readonly changed: boolean; readonly fullReset: boolean; readonly dirtyBoxes: readonly GiDirtyBox[] } {
    if (this.destroyed) return { changed: false, fullReset: false, dirtyBoxes: [] };
    const rev = lights?.publicationRevision ?? 0;
    const origin = giWorldSdfPageCoord(referenceCamera, 1);
    const originChanged =
      this.lastOrigin === null ||
      this.lastOrigin[0] !== origin[0] ||
      this.lastOrigin[1] !== origin[1] ||
      this.lastOrigin[2] !== origin[2];
    const overrideRevision = captureOverrideState().revision;
    const revChanged = rev !== this.lastRevision || overrideRevision !== this.lastOverrideRevision;

    if (!revChanged && !originChanged) {
      return { changed: false, fullReset: false, dirtyBoxes: [] };
    }

    const nextSnapshot = revChanged ? giExtractLightRecords(lights) : this.lastSnapshot;
    const diff =
      revChanged && this.lastRevision !== -1
        ? giDiffLightSnapshots(this.lastSnapshot, nextSnapshot)
        : { fullReset: false, dirtyBoxes: [] as readonly GiDirtyBox[] };

    const prevLightCount = this.lightCount;
    const built = giBuildLightGridCpu(nextSnapshot, origin);
    this.lightCount = built.lightCount;
    this.globalCount = built.globalCount;
    this.pageOverflows += built.pageOverflows;
    this.globalOverflows += built.globalOverflows;
    this.rebuilds++;

    const uBuf = new ArrayBuffer(32);
    const i32 = new Int32Array(uBuf);
    const u32 = new Uint32Array(uBuf);
    i32[0] = origin[0];
    i32[1] = origin[1];
    i32[2] = origin[2];
    i32[3] = 0;
    u32[4] = built.lightCount;
    u32[5] = built.globalCount;
    u32[6] = GI_LIGHT_GRID_K_LIGHT;
    u32[7] = GI_WORLD_SDF_TABLE_DIM;

    this.device.queue.writeBuffer(this.uniform, 0, uBuf);
    if (built.lightCount > 0) {
      this.device.queue.writeBuffer(this.records, 0, built.recordData.buffer as ArrayBuffer, built.recordData.byteOffset, built.lightCount * 64);
    }
    if (built.globalCount > 0) {
      this.device.queue.writeBuffer(this.gridData, GI_LIGHT_GRID_GLOBAL_OFFSET * 4, built.globalIndices.buffer as ArrayBuffer, built.globalIndices.byteOffset, built.globalCount * 4);
    }
    if (built.lightCount > 0 || prevLightCount > 0) {
      this.device.queue.writeBuffer(this.gridData, GI_LIGHT_GRID_COUNTS_OFFSET * 4, built.pageCounts.buffer as ArrayBuffer, built.pageCounts.byteOffset, built.pageCounts.byteLength);
      if (built.lightCount > 0) {
        this.device.queue.writeBuffer(this.gridData, GI_LIGHT_GRID_INDICES_OFFSET * 4, built.pageIndices.buffer as ArrayBuffer, built.pageIndices.byteOffset, built.pageIndices.byteLength);
      }
    }

    this.lastRevision = rev;
    this.lastOverrideRevision = overrideRevision;
    this.lastOrigin = origin;
    this.lastSnapshot = nextSnapshot;
    return { changed: revChanged, fullReset: diff.fullReset, dirtyBoxes: diff.dirtyBoxes };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uniform.destroy();
    this.records.destroy();
    this.gridData.destroy();
    if (this.accounting !== undefined) {
      for (const h of this.handles) this.accounting.destroyed(h);
    }
  }
}
