/**
 * Unified Shadow Atlas System: 4-Cascade Stabilized Sun CSM + Cached Local Shadow Atlas.
 *
 * Replaces all legacy VSM page-table passes (`VsmInvalidation`, `VsmDepthBounds`,
 * `VsmReceiverDemand`, `VsmAllocatePages`, `VsmAtlasRaster`, `VsmGeometryRaster`, `LocalVsmPass`)
 * with ONE clean 4096x4096 depth32float physical shadow atlas (64 MiB):
 *   - Sun C0: (0,    0,    2048, 2048) -> half-extent  10 m (0.98 cm/texel)
 *   - Sun C1: (2048, 0,    2048, 2048) -> half-extent  32 m (3.12 cm/texel)
 *   - Sun C2: (0,    2048, 1024, 1024) -> half-extent  96 m (18.75 cm/texel)
 *   - Sun C3: (0,    3072, 1024, 1024) -> half-extent 280 m (54.7 cm/texel)
 *   - Local Atlas: (1024..4096, 2048..4096) -> 96 cells of 256x256 (up to 16 hero 512x512 tiles
 *     for Spot/RectAreaLights + 256x256 tiles for PointLight cubemaps), statically cached per face!
 *
 * Zero work (`0.00 ms`, zero geometry traversal, zero compute, zero raster) on static AND pure
 * camera rotation frames when no caster or light moves!
 */
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import type { FinalPixelLightingDirectoryPlan } from "../../gpu/FinalPixelAbi.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import {
  GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
  GEOMETRY_PAGE_DEMAND_MAX_PRIORITY
} from "../../gpu/GeometryPageDemandAbiV1.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  LOCAL_VSM_FACE_PROJ_WORDS,
  LOCAL_VSM_LIGHT_HEADER_WORDS,
  LOCAL_VSM_MAX_FACES,
  LOCAL_VSM_MAX_LIGHTS
} from "../../gpu/GpuLocalVsmAbi.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GpuSceneBindings } from "../../gpu/GpuScene.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { estimateTextureBytes, type ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  SHADOW_ATLAS_CLEAR_WGSL,
  SHADOW_ATLAS_DEPTH_COPY_WGSL,
  SHADOW_CULL_AND_BIN_WGSL,
  shadowMaskedRasterWgsl,
  shadowOpaqueRasterWgsl,
  UNIFIED_SHADOW_BACK_CAP_PER_VIEW,
  UNIFIED_SHADOW_BINS_PER_VIEW,
  UNIFIED_SHADOW_ITEMS_PER_VIEW,
  UNIFIED_SHADOW_MASKED_CAP_PER_VIEW,
  UNIFIED_SHADOW_MAX_VIEWS,
  UNIFIED_SHADOW_NONE_CAP_PER_VIEW,
  UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE,
  UNIFIED_SHADOW_VIEW_STRIDE_BYTES,
  UNIFIED_SHADOW_VIEW_STRIDE_WORDS
} from "../../shaders/shadows/unified_shadow_raster.js";
import type { MovingShadowCasterBounds } from "../lighting/SunShadowPass.js";
import { nativeWinnerGeometry } from "../ResidentWinnerGeometry.js";
import { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import type { LocalVsmFramePlan } from "../vsm/LocalVsmDirector.js";
import type { DeformedFrameProduct } from "../../world/DeformationComputePass.js";
import type { DeformedGeometryPass } from "../../world/DeformedGeometryPass.js";

const SCOPE_SHADOW_CSM = 402;

export const UNIFIED_SHADOW_ATLAS_SIZE = 4096;

interface CascadeRect {
  readonly ox: number;
  readonly oy: number;
  readonly size: number;
  readonly halfExtent: number;
  readonly depthHalf: number;
  readonly hysteresisMeters: number;
}

const SUN_CASCADES: readonly CascadeRect[] = Object.freeze([
  { ox: 0, oy: 0, size: 2048, halfExtent: 10.0, depthHalf: 140.0, hysteresisMeters: 2.2 },
  { ox: 2048, oy: 0, size: 2048, halfExtent: 32.0, depthHalf: 180.0, hysteresisMeters: 7.0 },
  { ox: 0, oy: 2048, size: 1024, halfExtent: 96.0, depthHalf: 240.0, hysteresisMeters: 22.0 },
  { ox: 0, oy: 3072, size: 1024, halfExtent: 280.0, depthHalf: 420.0, hysteresisMeters: 64.0 }
]);

// Local shadow atlas occupies x in [1024, 4096), y in [2048, 4096): 12 x 8 = 96 cells of 256x256.
const LOCAL_CELL_SIZE = 256;
const LOCAL_ORIGIN_X = 1024;
const LOCAL_ORIGIN_Y = 2048;
const LOCAL_GRID_W = 12;
const LOCAL_GRID_H = 8;

interface AtlasTileRect {
  readonly ox: number;
  readonly oy: number;
  readonly size: number;
  readonly cellX: number;
  readonly cellY: number;
  readonly cellSpan: number; // 1 for 256x256, 2 for 512x512
}

interface AtlasScissorRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface CachedSunCascade {
  valid: boolean;
  staticValid: boolean;
  prevDynScissor: AtlasScissorRect | null;
  anchorX: number;
  anchorY: number;
  anchorZ: number;
  viewProj: Float32Array;
  texelWorld: number;
  depthSpan: number;
  orthoInvScale: [number, number, number];
}

interface CachedLocalFace {
  valid: boolean;
  staticValid: boolean;
  prevDynScissor: AtlasScissorRect | null;
  transformGen: number;
  sceneRev: number;
  streamRev: number;
  rect: AtlasTileRect | null;
}

interface DirtyRasterView {
  readonly rect: { readonly ox: number; readonly oy: number; readonly size: number };
  readonly scissor?: AtlasScissorRect;
  readonly viewProj: ArrayLike<number>;
  readonly viewProjOffset: number;
  readonly posAndRange: readonly [number, number, number, number];
}

export interface UnifiedShadowSunInputs {
  readonly active: boolean;
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly tanSunAngularRadius: number;
  readonly cameraPosition: readonly [number, number, number];
  readonly frameIndex: number;
  readonly staticSceneVersion: number;
  readonly streamingContentRevision: number;
  readonly hasMovingInstances: boolean;
  readonly movingCasterBounds: MovingShadowCasterBounds | null;
  readonly windTicked: boolean;
  readonly forceRefresh: boolean;
  readonly runtime: GpuRenderWorldRuntime;
  readonly scene: GpuSceneBindings;
  readonly mainExecution: ViewGeometryExecution;
  readonly cameraBuffer: GPUBuffer;
  readonly demandFrameIndex: number;
  readonly sseThreshold: number;
  readonly deformedFrame?: DeformedFrameProduct | null;
  readonly deformedGeometryPass?: DeformedGeometryPass | null;
}

export interface UnifiedShadowLocalInputs {
  readonly plan: LocalVsmFramePlan;
  readonly cameraPosition: readonly [number, number, number];
  readonly width: number;
  readonly height: number;
  readonly tanHalfFovY: number;
  readonly staticSceneVersion: number;
  readonly streamingContentRevision: number;
  readonly hasMovingInstances: boolean;
  readonly movingCasterBounds: MovingShadowCasterBounds | null;
  readonly windTicked: boolean;
  readonly forceRefresh: boolean;
  readonly runtime: GpuRenderWorldRuntime;
  readonly scene: GpuSceneBindings;
  readonly mainExecution: ViewGeometryExecution;
  readonly cameraBuffer: GPUBuffer;
  readonly demandFrameIndex: number;
  readonly sseThreshold: number;
  readonly lightingDirectory?: Readonly<{
    buffer: GPUBuffer;
    plan: FinalPixelLightingDirectoryPlan;
  }>;
  readonly deformedFrame?: DeformedFrameProduct | null;
  readonly deformedGeometryPass?: DeformedGeometryPass | null;
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-8) {
    return [0, 1, 0];
  }
  return [x / len, y / len, z / len];
}

function cross3(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number
): [number, number, number] {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function sunLightBasis(sunDir: readonly [number, number, number]): {
  readonly r: [number, number, number];
  readonly u: [number, number, number];
  readonly s: [number, number, number];
} {
  const s = normalize3(sunDir[0], sunDir[1], sunDir[2]);
  const ref: [number, number, number] = Math.abs(s[1]) < 0.98 ? [0, 1, 0] : [1, 0, 0];
  const rRaw = cross3(ref[0], ref[1], ref[2], s[0], s[1], s[2]);
  const r = normalize3(rRaw[0], rRaw[1], rRaw[2]);
  const u = cross3(s[0], s[1], s[2], r[0], r[1], r[2]);
  return { r, u, s };
}

function buildSunCascadeViewProj(
  basis: { readonly r: [number, number, number]; readonly u: [number, number, number]; readonly s: [number, number, number] },
  anchorX: number,
  anchorY: number,
  anchorZ: number,
  halfExtent: number,
  depthHalf: number,
  out: Float32Array
): [number, number, number] {
  const invHalf = 1.0 / halfExtent;
  const zFar = anchorZ - depthHalf;
  const invSpan = 1.0 / (2.0 * depthHalf);
  const { r, u, s } = basis;
  // Column-major mat4x4f:
  // ndc.x = (dot(P, r) - anchorX) * invHalf
  // ndc.y = (dot(P, u) - anchorY) * invHalf
  // ndc.z = (dot(P, s) - zFar) * invSpan   (Reverse-Z: zNear=anchorZ+depthHalf -> 1.0, zFar -> 0.0)
  out[0] = r[0] * invHalf;
  out[1] = u[0] * invHalf;
  out[2] = s[0] * invSpan;
  out[3] = 0;

  out[4] = r[1] * invHalf;
  out[5] = u[1] * invHalf;
  out[6] = s[1] * invSpan;
  out[7] = 0;

  out[8] = r[2] * invHalf;
  out[9] = u[2] * invHalf;
  out[10] = s[2] * invSpan;
  out[11] = 0;

  out[12] = -anchorX * invHalf;
  out[13] = -anchorY * invHalf;
  out[14] = -zFar * invSpan;
  out[15] = 1;

  return [invHalf, invHalf, invSpan];
}

function boundsContainedInSunCascade(
  bounds: MovingShadowCasterBounds,
  basis: { readonly r: [number, number, number]; readonly u: [number, number, number] },
  anchorX: number,
  anchorY: number,
  halfExtent: number
): boolean {
  const cx = 0.5 * (bounds.min[0] + bounds.max[0]);
  const cy = 0.5 * (bounds.min[1] + bounds.max[1]);
  const cz = 0.5 * (bounds.min[2] + bounds.max[2]);
  const ex = 0.5 * (bounds.max[0] - bounds.min[0]);
  const ey = 0.5 * (bounds.max[1] - bounds.min[1]);
  const ez = 0.5 * (bounds.max[2] - bounds.min[2]);
  const lx = cx * basis.r[0] + cy * basis.r[1] + cz * basis.r[2];
  const ly = cx * basis.u[0] + cy * basis.u[1] + cz * basis.u[2];
  const rx = ex * Math.abs(basis.r[0]) + ey * Math.abs(basis.r[1]) + ez * Math.abs(basis.r[2]);
  const ry = ex * Math.abs(basis.u[0]) + ey * Math.abs(basis.u[1]) + ez * Math.abs(basis.u[2]);
  return (
    Math.abs(lx - anchorX) + rx <= halfExtent &&
    Math.abs(ly - anchorY) + ry <= halfExtent
  );
}

function boundsIntersectSunCascade(
  bounds: MovingShadowCasterBounds,
  basis: { readonly r: [number, number, number]; readonly u: [number, number, number] },
  anchorX: number,
  anchorY: number,
  halfExtent: number
): boolean {
  const cx = 0.5 * (bounds.min[0] + bounds.max[0]);
  const cy = 0.5 * (bounds.min[1] + bounds.max[1]);
  const cz = 0.5 * (bounds.min[2] + bounds.max[2]);
  const ex = 0.5 * (bounds.max[0] - bounds.min[0]);
  const ey = 0.5 * (bounds.max[1] - bounds.min[1]);
  const ez = 0.5 * (bounds.max[2] - bounds.min[2]);
  const lx = cx * basis.r[0] + cy * basis.r[1] + cz * basis.r[2];
  const ly = cx * basis.u[0] + cy * basis.u[1] + cz * basis.u[2];
  const rx = ex * Math.abs(basis.r[0]) + ey * Math.abs(basis.r[1]) + ez * Math.abs(basis.r[2]);
  const ry = ex * Math.abs(basis.u[0]) + ey * Math.abs(basis.u[1]) + ez * Math.abs(basis.u[2]);
  return (
    Math.abs(lx - anchorX) <= halfExtent + rx &&
    Math.abs(ly - anchorY) <= halfExtent + ry
  );
}

function boundsIntersectSphere(
  bounds: MovingShadowCasterBounds,
  sx: number,
  sy: number,
  sz: number,
  radius: number
): boolean {
  const px = Math.max(bounds.min[0], Math.min(sx, bounds.max[0]));
  const py = Math.max(bounds.min[1], Math.min(sy, bounds.max[1]));
  const pz = Math.max(bounds.min[2], Math.min(sz, bounds.max[2]));
  const dx = sx - px;
  const dy = sy - py;
  const dz = sz - pz;
  return dx * dx + dy * dy + dz * dz <= radius * radius;
}

/** Tests whether an AABB intersects a column-major Reverse-Z frustum (clip x,y in [-w, w], z in [0, w]). */
function boundsIntersectFrustum(
  bounds: MovingShadowCasterBounds,
  m: Float32Array,
  off: number
): boolean {
  // Column-major matrix M: row r has entries (m[off+r], m[off+4+r], m[off+8+r], m[off+12+r]).
  const r00 = m[off + 0]!, r01 = m[off + 4]!, r02 = m[off + 8]!, r03 = m[off + 12]!;
  const r10 = m[off + 1]!, r11 = m[off + 5]!, r12 = m[off + 9]!, r13 = m[off + 13]!;
  const r20 = m[off + 2]!, r21 = m[off + 6]!, r22 = m[off + 10]!, r23 = m[off + 14]!;
  const r30 = m[off + 3]!, r31 = m[off + 7]!, r32 = m[off + 11]!, r33 = m[off + 15]!;
  const minX = bounds.min[0], minY = bounds.min[1], minZ = bounds.min[2];
  const maxX = bounds.max[0], maxY = bounds.max[1], maxZ = bounds.max[2];
  // 6 inward-pointing planes: w+x>=0, w-x>=0, w+y>=0, w-y>=0, z>=0 (far), w-z>=0 (near).
  const check = (a: number, b: number, c: number, d: number): boolean => {
    const px = a >= 0 ? maxX : minX;
    const py = b >= 0 ? maxY : minY;
    const pz = c >= 0 ? maxZ : minZ;
    return a * px + b * py + c * pz + d >= 0;
  };
  return (
    check(r30 + r00, r31 + r01, r32 + r02, r33 + r03) &&
    check(r30 - r00, r31 - r01, r32 - r02, r33 - r03) &&
    check(r30 + r10, r31 + r11, r32 + r12, r33 + r13) &&
    check(r30 - r10, r31 - r11, r32 - r12, r33 - r13) &&
    check(r20, r21, r22, r23) &&
    check(r30 - r20, r31 - r21, r32 - r22, r33 - r23)
  );
}

/**
 * Conservatively projects moving caster AABB(s) into a shadow atlas view rect [ox, ox+size) x [oy, oy+size),
 * padded by `padTexels` for PCF footprint & depth-bias overhang. Falls back to the full rect whenever any
 * perspective corner approaches or crosses w <= 1e-4 (caster overlapping the light near plane).
 */
function projectBoundsToAtlasScissor(
  bounds: MovingShadowCasterBounds | null,
  m: ArrayLike<number>,
  off: number,
  rect: { readonly ox: number; readonly oy: number; readonly size: number },
  padTexels = 12
): AtlasScissorRect | null {
  if (bounds === null) {
    return { x: rect.ox, y: rect.oy, w: rect.size, h: rect.size };
  }
  const fullRect: AtlasScissorRect = { x: rect.ox, y: rect.oy, w: rect.size, h: rect.size };
  const boxes =
    bounds.boxes !== undefined && bounds.boxes.length > 0
      ? bounds.boxes
      : [{ min: bounds.min, max: bounds.max }];

  const m0 = m[off + 0]!, m1 = m[off + 1]!, m3 = m[off + 3]!;
  const m4 = m[off + 4]!, m5 = m[off + 5]!, m7 = m[off + 7]!;
  const m8 = m[off + 8]!, m9 = m[off + 9]!, m11 = m[off + 11]!;
  const m12 = m[off + 12]!, m13 = m[off + 13]!, m15 = m[off + 15]!;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let bi = 0; bi < boxes.length; bi++) {
    const b = boxes[bi]!;
    const xs0 = b.min[0], xs1 = b.max[0];
    const ys0 = b.min[1], ys1 = b.max[1];
    const zs0 = b.min[2], zs1 = b.max[2];
    for (let ix = 0; ix < 2; ix++) {
      const px = ix === 0 ? xs0 : xs1;
      for (let iy = 0; iy < 2; iy++) {
        const py = iy === 0 ? ys0 : ys1;
        for (let iz = 0; iz < 2; iz++) {
          const pz = iz === 0 ? zs0 : zs1;
          const cw = m3 * px + m7 * py + m11 * pz + m15;
          if (!(cw > 1e-4)) {
            return fullRect;
          }
          const invW = 1.0 / cw;
          const ndcX = (m0 * px + m4 * py + m8 * pz + m12) * invW;
          const ndcY = (m1 * px + m5 * py + m9 * pz + m13) * invW;
          const fx = rect.ox + (ndcX * 0.5 + 0.5) * rect.size;
          const fy = rect.oy + (0.5 - ndcY * 0.5) * rect.size;
          if (fx < minX) minX = fx;
          if (fx > maxX) maxX = fx;
          if (fy < minY) minY = fy;
          if (fy > maxY) maxY = fy;
        }
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }
  const x0 = Math.max(rect.ox, Math.floor(minX) - padTexels);
  const y0 = Math.max(rect.oy, Math.floor(minY) - padTexels);
  const x1 = Math.min(rect.ox + rect.size, Math.ceil(maxX) + padTexels);
  const y1 = Math.min(rect.oy + rect.size, Math.ceil(maxY) + padTexels);
  if (x1 <= x0 || y1 <= y0) {
    return null;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function unionAtlasScissor(
  a: AtlasScissorRect | null,
  b: AtlasScissorRect | null,
  rect: { readonly ox: number; readonly oy: number; readonly size: number }
): AtlasScissorRect {
  if (a === null && b === null) {
    return { x: rect.ox, y: rect.oy, w: rect.size, h: rect.size };
  }
  if (a === null) {
    return b!;
  }
  if (b === null) {
    return a;
  }
  const x0 = Math.max(rect.ox, Math.min(a.x, b.x));
  const y0 = Math.max(rect.oy, Math.min(a.y, b.y));
  const x1 = Math.min(rect.ox + rect.size, Math.max(a.x + a.w, b.x + b.w));
  const y1 = Math.min(rect.oy + rect.size, Math.max(a.y + a.h, b.y + b.h));
  if (x1 <= x0 || y1 <= y0) {
    return { x: rect.ox, y: rect.oy, w: rect.size, h: rect.size };
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export class UnifiedShadowSystem {
  readonly atlasDepth: GPUTexture;
  readonly atlasDepthView: GPUTextureView;
  readonly sunConstantsBuffer: GPUBuffer;
  readonly compareSampler: GPUSampler;

  private readonly device: GPUDevice;
  private readonly handles: ResourceHandle[] = [];
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly bankCount: number;

  private readonly sunConstantsData = new ArrayBuffer(VSM_PROJECTION_CONSTANT_BYTES);
  private readonly sunConstantsF32 = new Float32Array(this.sunConstantsData);
  private readonly sunCascades: CachedSunCascade[] = SUN_CASCADES.map((c) => ({
    valid: false,
    staticValid: false,
    prevDynScissor: null,
    anchorX: 0,
    anchorY: 0,
    anchorZ: 0,
    viewProj: new Float32Array(16),
    texelWorld: (2.0 * c.halfExtent) / c.size,
    depthSpan: 2.0 * c.depthHalf,
    orthoInvScale: [1 / c.halfExtent, 1 / c.halfExtent, 1 / (2 * c.depthHalf)]
  }));
  private lastSunDir: [number, number, number] = [0, 1, 0];
  private lastSunSceneRev = -1;
  private lastSunStreamRev = -1;
  private directionChangingCasterProfile=false;

  private hasDirectionChangingCasters(runtime:GpuRenderWorldRuntime):boolean {
    return runtime.transparentShadowCasterCount>0&&runtime.nativeMaterials?.hasNoStraightTransparentTransmission===true;
  }
  /** The straight-channel caster admission is a physical geometry property,
   * not a material color, roughness magnitude or VT address revision. Only a
   * change of admitted domain invalidates the atlas here. Existing caster/
   * coverage/streaming/motion revisions still own actual geometry changes. */
  private syncStraightCasterSource(runtime:GpuRenderWorldRuntime):void {
    const next=this.hasDirectionChangingCasters(runtime);
    if(this.directionChangingCasterProfile===next)return;
    this.directionChangingCasterProfile=next;
    for(const c of this.sunCascades){c.valid=false;c.staticValid=false;c.prevDynScissor=null;}
    for(const c of this.localFaceCache){c.valid=false;c.staticValid=false;c.prevDynScissor=null;}
  }

  // Local shadow atlas static cell occupancy (12x8 grid of 256x256 cells)
  private readonly localCellGrid = new Uint8Array(LOCAL_GRID_W * LOCAL_GRID_H);
  private readonly localFaceCache: CachedLocalFace[] = Array.from({ length: LOCAL_VSM_MAX_FACES }, () => ({
    valid: false,
    staticValid: false,
    prevDynScissor: null,
    transformGen: -1,
    sceneRev: -1,
    streamRev: -1,
    rect: null
  }));
  // Lazy static-only shadow depth snapshot (allocated ONLY on scenes with moving casters -> 0 B on static scenes!).
  private staticAtlasDepth: GPUTexture | null = null;
  private staticAtlasDepthView: GPUTextureView | null = null;
  private readonly knownDynamicSlots = new Set<number>();
  private readonly localHeaderBuf: GPUBuffer;
  private readonly localFaceBuf: GPUBuffer;
  private readonly localFaceStaging = new Uint32Array(LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_PROJ_WORDS);
  private readonly localFaceStagingF32 = new Float32Array(this.localFaceStaging.buffer);

  // Shared raster scratch buffers (reused by Sun CSM & Local Shadow Atlas passes)
  private readonly cullParamsBuf: GPUBuffer;
  private readonly targetViewsBuf: GPUBuffer;
  private readonly drawItemsBuf: GPUBuffer;
  private readonly cullDispatchArgsBuf: GPUBuffer;
  private readonly indirectArgsBuf: GPUBuffer;
  private readonly rasterUniformBuf: GPUBuffer;
  private readonly targetViewsScratch = new Float32Array(
    UNIFIED_SHADOW_MAX_VIEWS * UNIFIED_SHADOW_VIEW_STRIDE_WORDS
  );
  private readonly rasterUniformScratch = new ArrayBuffer(
    UNIFIED_SHADOW_MAX_VIEWS * UNIFIED_SHADOW_BINS_PER_VIEW * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE
  );
  private readonly rasterUniformF32 = new Float32Array(this.rasterUniformScratch);
  private readonly rasterUniformU32 = new Uint32Array(this.rasterUniformScratch);

  // Separate ViewGeometryExecution instances for Sun & Local (created lazily, run ONLY when dirty!)
  private readonly sunGeoStates = new Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>();
  private readonly sunDynGeoStates = new Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>();
  private readonly localGeoStates = new Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>();
  private readonly localDynGeoStates = new Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>();
  private shadowGeoGen = 0;

  // Pipelines
  private clearPipe?: PreparedRenderPipeline;
  private copyDepthPipe?: PreparedRenderPipeline;
  private prepCullPipe?: PreparedComputePipeline;
  private resetBinsPipe?: PreparedComputePipeline;
  private cullPipe?: PreparedComputePipeline;
  private opaqueBackPipe?: PreparedRenderPipeline;
  private opaqueNonePipe?: PreparedRenderPipeline;
  private opaqueWindBackPipe?: PreparedRenderPipeline;
  private opaqueWindNonePipe?: PreparedRenderPipeline;
  private readonly maskedPipelines = new Map<
    string,
    { pipeline: GPURenderPipeline | null; readonly frameInputsBuffer: GPUBuffer; task:Promise<void>; failure?:unknown }
  >();
  private maskedPublication: object | null = null;
  private prepared = false;
  private preparePromise: Promise<void> | null = null;
  private destroyed = false;

  constructor(private readonly graphics: GraphicsContext) {
    this.device = graphics.device;
    this.bankCount = activeGeometryBankCount(this.device);
    const accounting = graphics.resource_accounting;

    this.atlasDepth = this.device.createTexture({
      label: "UnifiedShadow/4096x4096 depth atlas",
      size: [UNIFIED_SHADOW_ATLAS_SIZE, UNIFIED_SHADOW_ATLAS_SIZE],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    this.handles.push(
      accounting.created(
        {
          kind: "texture",
          owner: "UnifiedShadowSystem",
          category: "resident",
          bytes: estimateTextureBytes({
            width: UNIFIED_SHADOW_ATLAS_SIZE,
            height: UNIFIED_SHADOW_ATLAS_SIZE,
            format: "depth32float"
          }),
          label: this.atlasDepth.label
        },
        this.atlasDepth
      )
    );
    this.atlasDepthView = this.atlasDepth.createView({ dimension: "2d", aspect: "depth-only" });

    this.compareSampler = this.device.createSampler({
      label: "UnifiedShadow/compare greater-equal",
      minFilter: "linear",
      magFilter: "linear",
      compare: "greater-equal",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });

    const mkBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const buf = this.device.createBuffer({ label, size, usage });
      this.handles.push(
        accounting.created(
          { kind: "buffer", owner: "UnifiedShadowSystem", category: "resident", bytes: size, label },
          buf
        )
      );
      return buf;
    };

    this.sunConstantsBuffer = mkBuf(
      "UnifiedShadow/sun CSM constants",
      VSM_PROJECTION_CONSTANT_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.localHeaderBuf = mkBuf(
      "UnifiedShadow/local light headers",
      LOCAL_VSM_MAX_LIGHTS * LOCAL_VSM_LIGHT_HEADER_WORDS * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.localFaceBuf = mkBuf(
      "UnifiedShadow/local face projections",
      LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_PROJ_WORDS * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.cullParamsBuf = mkBuf(
      "UnifiedShadow/cull params",
      32,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.targetViewsBuf = mkBuf(
      "UnifiedShadow/dirty target views",
      UNIFIED_SHADOW_MAX_VIEWS * UNIFIED_SHADOW_VIEW_STRIDE_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.drawItemsBuf = mkBuf(
      "UnifiedShadow/draw items",
      UNIFIED_SHADOW_MAX_VIEWS * UNIFIED_SHADOW_ITEMS_PER_VIEW * 4,
      GPUBufferUsage.STORAGE
    );
    this.cullDispatchArgsBuf = mkBuf(
      "UnifiedShadow/cull dispatch args",
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.indirectArgsBuf = mkBuf(
      "UnifiedShadow/indirect args",
      (4 + UNIFIED_SHADOW_MAX_VIEWS * UNIFIED_SHADOW_BINS_PER_VIEW * 4) * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.rasterUniformBuf = mkBuf(
      "UnifiedShadow/raster view uniforms",
      this.rasterUniformScratch.byteLength,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
  }

  get isReady(): boolean {
    return this.prepared;
  }

  invalidateAll(): void {
    for (const c of this.sunCascades) {
      c.valid = false;
      c.staticValid = false;
      c.prevDynScissor = null;
    }
    for (const f of this.localFaceCache) {
      f.valid = false;
      f.staticValid = false;
      f.prevDynScissor = null;
    }
    this.knownDynamicSlots.clear();
  }

  private ensureStaticAtlasDepthView(): GPUTextureView {
    if (this.staticAtlasDepth === null) {
      this.staticAtlasDepth = this.device.createTexture({
        label: "UnifiedShadow/4096x4096 static depth snapshot",
        size: [UNIFIED_SHADOW_ATLAS_SIZE, UNIFIED_SHADOW_ATLAS_SIZE],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      });
      this.handles.push(
        this.graphics.resource_accounting.created(
          {
            kind: "texture",
            owner: "UnifiedShadowSystem",
            category: "resident",
            bytes: estimateTextureBytes({
              width: UNIFIED_SHADOW_ATLAS_SIZE,
              height: UNIFIED_SHADOW_ATLAS_SIZE,
              format: "depth32float"
            }),
            label: this.staticAtlasDepth.label
          },
          this.staticAtlasDepth
        )
      );
      this.staticAtlasDepthView = this.staticAtlasDepth.createView({ dimension: "2d", aspect: "depth-only" });
    }
    return this.staticAtlasDepthView!;
  }

  private copyDepthRects(
    command: GPUCommandContext,
    srcView: GPUTextureView,
    dstView: GPUTextureView,
    rects: readonly { readonly ox: number; readonly oy: number; readonly size: number }[]
  ): void {
    if (rects.length === 0) {
      return;
    }
    const copyPipe = this.copyDepthPipe!.requirePrepared();
    const copyBg = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/copy_depth_g0",
      layout: copyPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: srcView }]
    });
    const pass = beginNativeRenderPass(command, SCOPE_SHADOW_CSM, {
      label: "UnifiedShadow/static_depth_snapshot",
      colorAttachments: [],
      depthStencilAttachment: {
        view: dstView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    pass.setPipeline(copyPipe);
    pass.setBindGroup(0, copyBg);
    for (const rect of rects) {
      pass.setViewport(rect.ox, rect.oy, rect.size, rect.size, 0, 1);
      pass.setScissorRect(rect.ox, rect.oy, rect.size, rect.size);
      pass.draw(3, 1, 0, 0);
    }
    pass.end();
  }

  /**
   * Track exact moving caster physical slots so any previously static object that starts moving
   * immediately invalidates static shadow snapshots (zero ghost shadows), while steady moving
   * casters reuse the cached static depth snapshot via GPU DMA copy + dynamic-only overlay.
   */
  private syncDynamicCasterSet(bounds: MovingShadowCasterBounds | null): boolean {
    if (bounds === null || bounds.boxes === undefined || bounds.boxes.length === 0) {
      return false;
    }
    let newlyDynamic = false;
    for (const box of bounds.boxes) {
      if (!this.knownDynamicSlots.has(box.slot)) {
        this.knownDynamicSlots.add(box.slot);
        newlyDynamic = true;
      }
    }
    if (newlyDynamic) {
      for (const c of this.sunCascades) {
        c.staticValid = false;
        c.prevDynScissor = null;
      }
      for (const f of this.localFaceCache) {
        f.staticValid = false;
        f.prevDynScissor = null;
      }
    }
    return true;
  }

  private ensurePipelines(): void {
    if (this.clearPipe !== undefined) {
      return;
    }
    const clearMod = this.device.createShaderModule({
      label: "UnifiedShadow/clear",
      code: SHADOW_ATLAS_CLEAR_WGSL
    });
    this.clearPipe = new PreparedRenderPipeline(this.device, {
      label: "UnifiedShadow/clear",
      layout: "auto",
      vertex: { module: clearMod, entryPoint: "clear_vs" },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const copyDepthMod = this.device.createShaderModule({
      label: "UnifiedShadow/copy_depth",
      code: SHADOW_ATLAS_DEPTH_COPY_WGSL
    });
    this.copyDepthPipe = new PreparedRenderPipeline(this.device, {
      label: "UnifiedShadow/copy_depth",
      layout: "auto",
      vertex: { module: copyDepthMod, entryPoint: "copy_vs" },
      fragment: { module: copyDepthMod, entryPoint: "copy_fs", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });

    const cullMod = this.device.createShaderModule({
      label: "UnifiedShadow/cull",
      code: SHADOW_CULL_AND_BIN_WGSL
    });
    this.prepCullPipe = new PreparedComputePipeline(this.device, {
      label: "UnifiedShadow/prepare_cull_dispatch",
      layout: "auto",
      compute: { module: cullMod, entryPoint: "prepare_cull_dispatch" }
    });
    this.resetBinsPipe = new PreparedComputePipeline(this.device, {
      label: "UnifiedShadow/reset_view_bins",
      layout: "auto",
      compute: { module: cullMod, entryPoint: "reset_view_bins" }
    });
    this.cullPipe = new PreparedComputePipeline(this.device, {
      label: "UnifiedShadow/cull_and_bin",
      layout: "auto",
      compute: { module: cullMod, entryPoint: "cull_and_bin" }
    });

    const makeOpaque = (wind: boolean, cullMode: GPUCullMode): PreparedRenderPipeline => {
      const mod = this.device.createShaderModule({
        label: `UnifiedShadow/opaque_${wind ? "wind_" : ""}${cullMode}`,
        code: shadowOpaqueRasterWgsl(this.bankCount, wind)
      });
      const g0Entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform", hasDynamicOffset: true } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        ...Array.from({ length: this.bankCount }, (_, i) => ({
          binding: 4 + i,
          visibility: GPUShaderStage.VERTEX,
          buffer: { type: "read-only-storage" as const }
        }))
      ];
      const g1Entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        ...(wind
          ? [
              { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" as const } },
              { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" as const } },
              { binding: 8, visibility: GPUShaderStage.VERTEX, texture: { sampleType: "float" as const } },
              { binding: 9, visibility: GPUShaderStage.VERTEX, sampler: { type: "filtering" as const } }
            ]
          : [])
      ];
      const layout = this.device.createPipelineLayout({
        bindGroupLayouts: [
          this.device.createBindGroupLayout({ entries: g0Entries }),
          this.device.createBindGroupLayout({ entries: g1Entries })
        ]
      });
      return new PreparedRenderPipeline(this.device, {
        label: `UnifiedShadow/opaque_${wind ? "wind_" : ""}${cullMode}`,
        layout,
        vertex: { module: mod, entryPoint: "vs" },
        primitive: { topology: "triangle-list", frontFace: "ccw", cullMode },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater",
          depthBias: -1,
          depthBiasSlopeScale: -1.0
        }
      });
    };

    this.opaqueBackPipe = makeOpaque(false, "back");
    this.opaqueNonePipe = makeOpaque(false, "none");
    this.opaqueWindBackPipe = makeOpaque(true, "back");
    this.opaqueWindNonePipe = makeOpaque(true, "none");
  }

  preparePipelines(options?: { readonly hierarchyMaxDepth?: number; readonly banks?: number }): Promise<void> {
    if (this.destroyed) {
      return Promise.resolve();
    }
    this.ensurePipelines();
    if (this.preparePromise !== null) {
      return this.preparePromise;
    }
    const jobs: Promise<unknown>[] = [
      this.clearPipe!.prepare(),
      this.copyDepthPipe!.prepare(),
      this.prepCullPipe!.prepare(),
      this.resetBinsPipe!.prepare(),
      this.cullPipe!.prepare(),
      this.opaqueBackPipe!.prepare(),
      this.opaqueNonePipe!.prepare(),
      this.opaqueWindBackPipe!.prepare(),
      this.opaqueWindNonePipe!.prepare(),
      ViewGeometryExecution.preparePipelines(this.graphics, options?.banks ?? this.bankCount, {
        includeDeepFallback: (options?.hierarchyMaxDepth ?? 12) > 12
      })
    ];
    this.preparePromise = Promise.all(jobs).then(() => {
      this.prepared = true;
    });
    return this.preparePromise;
  }

  private getOrCreateGeoExecution(
    map: Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>,
    cameraBuffer: GPUBuffer,
    mainExecution: ViewGeometryExecution,
    runtime: GpuRenderWorldRuntime,
    scene: GpuSceneBindings,
    command: GPUCommandContext
  ): ViewGeometryExecution {
    const existing = map.get(cameraBuffer);
    if (existing !== undefined && existing.main === mainExecution) {
      return existing.execution;
    }
    const execution = new ViewGeometryExecution(
      this.graphics,
      runtime,
      scene,
      cameraBuffer,
      undefined,
      false,
      existing?.execution,
      "opaque",
      mainExecution.instances,
      undefined,
      undefined,
      mainExecution.globalWindOwner
    );
    map.set(cameraBuffer, { main: mainExecution, execution });
    if (existing !== undefined) {
      command.destroyAfterGpuDone(existing.execution);
    }
    return execution;
  }

  private allocateLocalTile(preferLarge: boolean): AtlasTileRect | null {
    if (preferLarge) {
      for (let cy = 0; cy <= LOCAL_GRID_H - 2; cy += 2) {
        for (let cx = 0; cx <= LOCAL_GRID_W - 2; cx += 2) {
          const i00 = cy * LOCAL_GRID_W + cx;
          const i10 = i00 + 1;
          const i01 = i00 + LOCAL_GRID_W;
          const i11 = i01 + 1;
          if (
            this.localCellGrid[i00] === 0 &&
            this.localCellGrid[i10] === 0 &&
            this.localCellGrid[i01] === 0 &&
            this.localCellGrid[i11] === 0
          ) {
            this.localCellGrid[i00] = 1;
            this.localCellGrid[i10] = 1;
            this.localCellGrid[i01] = 1;
            this.localCellGrid[i11] = 1;
            return {
              ox: LOCAL_ORIGIN_X + cx * LOCAL_CELL_SIZE,
              oy: LOCAL_ORIGIN_Y + cy * LOCAL_CELL_SIZE,
              size: LOCAL_CELL_SIZE * 2,
              cellX: cx,
              cellY: cy,
              cellSpan: 2
            };
          }
        }
      }
    }
    for (let cy = 0; cy < LOCAL_GRID_H; cy++) {
      for (let cx = 0; cx < LOCAL_GRID_W; cx++) {
        const idx = cy * LOCAL_GRID_W + cx;
        if (this.localCellGrid[idx] === 0) {
          this.localCellGrid[idx] = 1;
          return {
            ox: LOCAL_ORIGIN_X + cx * LOCAL_CELL_SIZE,
            oy: LOCAL_ORIGIN_Y + cy * LOCAL_CELL_SIZE,
            size: LOCAL_CELL_SIZE,
            cellX: cx,
            cellY: cy,
            cellSpan: 1
          };
        }
      }
    }
    return null;
  }

  private freeLocalTile(rect: AtlasTileRect | null): void {
    if (rect === null) {
      return;
    }
    for (let dy = 0; dy < rect.cellSpan; dy++) {
      for (let dx = 0; dx < rect.cellSpan; dx++) {
        const idx = (rect.cellY + dy) * LOCAL_GRID_W + (rect.cellX + dx);
        if (idx >= 0 && idx < this.localCellGrid.length) {
          this.localCellGrid[idx] = 0;
        }
      }
    }
  }

  /**
   * Update & rasterize ONLY dirty Sun CSM cascades into the shared 4096x4096 depth atlas.
   * Writes updated 480-byte SunCsmConstants buffer every frame.
   * Returns true if at least one cascade was rasterized.
   */
  encodeSun(command: GPUCommandContext, inputs: UnifiedShadowSunInputs): boolean {
    if (this.destroyed || !inputs.active) {
      this.sunConstantsF32.fill(0);
      command.writeBuffer(this.sunConstantsBuffer, 0, this.sunConstantsData, 0, VSM_PROJECTION_CONSTANT_BYTES);
      return false;
    }
    this.syncStraightCasterSource(inputs.runtime);
    const basis = sunLightBasis(inputs.sunDirectionToLight);
    const sunMoved =
      Math.hypot(
        basis.s[0] - this.lastSunDir[0],
        basis.s[1] - this.lastSunDir[1],
        basis.s[2] - this.lastSunDir[2]
      ) > 1e-4;
    const sunStreamChanged = inputs.streamingContentRevision !== this.lastSunStreamRev;
    const globalDirty =
      inputs.forceRefresh ||
      sunMoved ||
      inputs.staticSceneVersion !== this.lastSunSceneRev ||
      sunStreamChanged;

    const cam = inputs.cameraPosition;
    const camLX = cam[0] * basis.r[0] + cam[1] * basis.r[1] + cam[2] * basis.r[2];
    const camLY = cam[0] * basis.u[0] + cam[1] * basis.u[1] + cam[2] * basis.u[2];
    const camLZ = cam[0] * basis.s[0] + cam[1] * basis.s[1] + cam[2] * basis.s[2];

    if (inputs.staticSceneVersion !== this.lastSunSceneRev) {
      this.knownDynamicSlots.clear();
    }
    const canUseStaticSplit =
      inputs.hasMovingInstances &&
      !inputs.windTicked &&
      this.syncDynamicCasterSet(inputs.movingCasterBounds);

    const dirtyIndices: number[] = [];
    const dirtyDynamicHit: boolean[] = [];
    const dirtyStaticNeeded: boolean[] = [];
    for (let ci = 0; ci < SUN_CASCADES.length; ci++) {
      const spec = SUN_CASCADES[ci]!;
      const cache = this.sunCascades[ci]!;
      const texel = (2.0 * spec.halfExtent) / spec.size;
      const distXY = Math.hypot(camLX - cache.anchorX, camLY - cache.anchorY);
      const distZ = Math.abs(camLZ - cache.anchorZ);
      const snapped = !cache.valid || globalDirty || distXY > spec.hysteresisMeters || distZ > spec.depthHalf * 0.45;
      let dynamicHit = false;
      if (inputs.hasMovingInstances) {
        if (inputs.movingCasterBounds !== null) {
          const ax = snapped ? Math.round(camLX / texel) * texel : cache.anchorX;
          const ay = snapped ? Math.round(camLY / texel) * texel : cache.anchorY;
          dynamicHit = boundsIntersectSunCascade(inputs.movingCasterBounds, basis, ax, ay, spec.halfExtent);
          // For distant coarse cascades (C2/C3), skip redundant per-frame dynamic re-raster when the
          // moving occluder is already strictly contained inside the finer cascade ci - 1 (all shadows
          // cast by that occluder are already sampled at higher resolution from cascade ci - 1!).
          if (dynamicHit && ci >= 2) {
            const prevSpec = SUN_CASCADES[ci - 1]!;
            const prevCache = this.sunCascades[ci - 1]!;
            if (
              prevCache.valid &&
              boundsContainedInSunCascade(
                inputs.movingCasterBounds,
                basis,
                prevCache.anchorX,
                prevCache.anchorY,
                prevSpec.halfExtent * 0.85
              )
            ) {
              dynamicHit = false;
            }
          }
        } else {
          dynamicHit = ci <= 1;
        }
      }
      if (inputs.windTicked && ci <= 1) {
        dynamicHit = true;
      }
      const needsErasePrev = !snapped && canUseStaticSplit && cache.staticValid && cache.prevDynScissor !== null;
      if (snapped || dynamicHit || needsErasePrev) {
        if (snapped) {
          cache.anchorX = Math.round(camLX / texel) * texel;
          cache.anchorY = Math.round(camLY / texel) * texel;
          cache.anchorZ = Math.round(camLZ / 4.0) * 4.0;
          cache.staticValid = false;
          cache.prevDynScissor = null;
        }
        cache.orthoInvScale = buildSunCascadeViewProj(
          basis,
          cache.anchorX,
          cache.anchorY,
          cache.anchorZ,
          spec.halfExtent,
          spec.depthHalf,
          cache.viewProj
        );
        cache.texelWorld = texel;
        cache.depthSpan = 2.0 * spec.depthHalf;
        dirtyIndices.push(ci);
        dirtyDynamicHit.push(dynamicHit || needsErasePrev);
        dirtyStaticNeeded.push(snapped || !cache.staticValid);
      }
    }

    // Pack 480-byte SunCsmConstants (exact layout shared by vsm_sampling.ts and SunShadowPass).
    const f = this.sunConstantsF32;
    f.fill(0);
    const invAtlas = 1.0 / UNIFIED_SHADOW_ATLAS_SIZE;
    for (let ci = 0; ci < 4; ci++) {
      const spec = SUN_CASCADES[ci]!;
      const cache = this.sunCascades[ci]!;
      f.set(cache.viewProj, ci * 16);
      const aOff = 64 + ci * 4;
      f[aOff + 0] = spec.ox * invAtlas;
      f[aOff + 1] = spec.oy * invAtlas;
      f[aOff + 2] = spec.size * invAtlas;
      f[aOff + 3] = spec.size * invAtlas;
      f[80 + ci] = cache.texelWorld;
      f[84 + ci] = cache.depthSpan;
    }
    f[88] = basis.s[0];
    f[89] = basis.s[1];
    f[90] = basis.s[2];
    f[91] = Math.max(0.0005, inputs.tanSunAngularRadius);
    const hasReadyCascades =
      this.sunCascades.some((c) => c.valid) || (this.prepared && dirtyIndices.length > 0);
    f[92] = invAtlas;
    f[93] = invAtlas;
    f[94] = hasReadyCascades ? 4.0 : 0.0;
    f[95] = hasReadyCascades ? 1.0 : 0.0;
    f[96] = cam[0];
    f[97] = cam[1];
    f[98] = cam[2];
    f[99] = inputs.frameIndex & 255;
    // The shared light-space product publishes only actual complete raster
    // cascades. A requested/dirty tile is not a currently usable source.
    const publish = () => {
      f[100] = this.sunCascades.reduce((mask,c,i)=>mask|(c.valid?1<<i:0),0);
      command.writeBuffer(this.sunConstantsBuffer,0,this.sunConstantsData,0,VSM_PROJECTION_CONSTANT_BYTES);
    };
    if (dirtyIndices.length === 0) { publish(); return false; }
    if (!this.prepared) throw new Error("Current Sun shadow raster pipeline is unavailable");

    const buildSunHierarchyView = (indices: readonly number[]): GeometryHierarchyView => {
      let minLX = Infinity;
      let maxLX = -Infinity;
      let minLY = Infinity;
      let maxLY = -Infinity;
      for (const ci of indices) {
        const spec = SUN_CASCADES[ci]!;
        const cache = this.sunCascades[ci]!;
        minLX = Math.min(minLX, cache.anchorX - spec.halfExtent);
        maxLX = Math.max(maxLX, cache.anchorX + spec.halfExtent);
        minLY = Math.min(minLY, cache.anchorY - spec.halfExtent);
        maxLY = Math.max(maxLY, cache.anchorY + spec.halfExtent);
      }
      return {
        kind: "orthographic",
        cameraPosition: cam,
        viewportHeight: 1536,
        verticalWorldSize: Math.max(1.0, maxLY - minLY),
        frustumPlanes: [
          [basis.r[0], basis.r[1], basis.r[2], -minLX],
          [-basis.r[0], -basis.r[1], -basis.r[2], maxLX],
          [basis.u[0], basis.u[1], basis.u[2], -minLY],
          [-basis.u[0], -basis.u[1], -basis.u[2], maxLY],
          [0, 0, 0, 1],
          [0, 0, 0, 1]
        ]
      };
    };

    const makeSunView = (ci: number): DirtyRasterView => {
      const spec = SUN_CASCADES[ci]!;
      const cache = this.sunCascades[ci]!;
      return {
        rect: { ox: spec.ox, oy: spec.oy, size: spec.size },
        viewProj: cache.viewProj,
        viewProjOffset: 0,
        posAndRange: [cache.orthoInvScale[0], cache.orthoInvScale[1], cache.orthoInvScale[2], 0.0]
      };
    };

    let maskedPending = false;
    if (canUseStaticSplit) {
      const staticBakeIndices: number[] = [];
      const staticBakeViews: DirtyRasterView[] = [];
      const staticBakeSnapshotRects: { readonly ox: number; readonly oy: number; readonly size: number }[] = [];
      const dynamicOnlyIndices: number[] = [];
      const dynamicOverlayIndices: number[] = [];
      const dynamicOverlayViews: DirtyRasterView[] = [];
      const fullCombinedIndices: number[] = [];
      const fullCombinedViews: DirtyRasterView[] = [];

      for (let i = 0; i < dirtyIndices.length; i++) {
        const ci = dirtyIndices[i]!;
        const dynHit = dirtyDynamicHit[i]!;
        const needStatic = dirtyStaticNeeded[i]!;
        const view = makeSunView(ci);
        if (dynHit) {
          if (needStatic) {
            staticBakeIndices.push(ci);
            staticBakeViews.push(view);
            staticBakeSnapshotRects.push(view.rect);
          } else {
            dynamicOnlyIndices.push(ci);
          }
          dynamicOverlayIndices.push(ci);
          dynamicOverlayViews.push(view);
        } else {
          fullCombinedIndices.push(ci);
          fullCombinedViews.push(view);
        }
      }

      if (fullCombinedViews.length > 0 && staticBakeViews.length === 0) {
        // Static-only cascades (no moving caster overlap) can be rasterized in a single combined pass.
        maskedPending =
          this.rasterDirtyViews(
            command,
            this.sunGeoStates,
            buildSunHierarchyView(fullCombinedIndices),
            fullCombinedViews,
            inputs.cameraPosition,
            inputs.runtime,
            inputs.scene,
            inputs.mainExecution,
            inputs.cameraBuffer,
            inputs.demandFrameIndex,
            Math.max(1.0, inputs.sseThreshold),
            1536
          ) || maskedPending;
        if (!maskedPending) {
          for (const ci of fullCombinedIndices) {
            this.sunCascades[ci]!.staticValid = false;
            this.sunCascades[ci]!.prevDynScissor = null;
          }
        }
      } else if (staticBakeViews.length > 0) {
        // Merge any non-dynamic dirty cascades into the static-only bake (and add them to dynamic overlay too
        // so any stopped DynamicShadowCaster is never omitted when staticBake runs with excludedFlags |= DynamicShadowCaster).
        for (let i = 0; i < fullCombinedIndices.length; i++) {
          staticBakeIndices.push(fullCombinedIndices[i]!);
          staticBakeViews.push(fullCombinedViews[i]!);
          staticBakeSnapshotRects.push(fullCombinedViews[i]!.rect);
          dynamicOverlayIndices.push(fullCombinedIndices[i]!);
          dynamicOverlayViews.push(fullCombinedViews[i]!);
        }
        const staticTexView = this.ensureStaticAtlasDepthView();
        const staticPending = this.rasterDirtyViews(
          command,
          this.sunGeoStates,
          buildSunHierarchyView(staticBakeIndices),
          staticBakeViews,
          inputs.cameraPosition,
          inputs.runtime,
          inputs.scene,
          inputs.mainExecution,
          inputs.cameraBuffer,
          inputs.demandFrameIndex,
          Math.max(1.0, inputs.sseThreshold),
          1536,
          { excludedExtraFlags: GPU_INSTANCE_FLAGS.DynamicShadowCaster }
        );
        maskedPending = maskedPending || staticPending;
        this.copyDepthRects(command, this.atlasDepthView, staticTexView, staticBakeSnapshotRects);
        if (!staticPending) {
          for (const ci of staticBakeIndices) {
            this.sunCascades[ci]!.staticValid = true;
          }
        }
      }

      if (dynamicOverlayViews.length > 0) {
        const dynamicOnlySet = new Set(dynamicOnlyIndices);
        const restoreStaticMask = dynamicOverlayIndices.map((ci) => dynamicOnlySet.has(ci));
        const hasRestore = dynamicOnlyIndices.length > 0;
        const scissoredDynamicViews: DirtyRasterView[] = [];
        const nextDynScissors: (AtlasScissorRect | null)[] = [];
        for (let i = 0; i < dynamicOverlayIndices.length; i++) {
          const ci = dynamicOverlayIndices[i]!;
          const view = dynamicOverlayViews[i]!;
          const cache = this.sunCascades[ci]!;
          const currScissor = projectBoundsToAtlasScissor(
            inputs.movingCasterBounds,
            cache.viewProj,
            0,
            view.rect,
            12
          );
          nextDynScissors.push(currScissor);
          if (restoreStaticMask[i]) {
            const tight =
              cache.prevDynScissor !== null
                ? unionAtlasScissor(cache.prevDynScissor, currScissor, view.rect)
                : { x: view.rect.ox, y: view.rect.oy, w: view.rect.size, h: view.rect.size };
            scissoredDynamicViews.push({ ...view, scissor: tight });
          } else {
            scissoredDynamicViews.push(view);
          }
        }
        const dynPending = this.rasterDirtyViews(
          command,
          this.sunDynGeoStates,
          buildSunHierarchyView(dynamicOverlayIndices),
          scissoredDynamicViews,
          inputs.cameraPosition,
          inputs.runtime,
          inputs.scene,
          inputs.mainExecution,
          inputs.cameraBuffer,
          inputs.demandFrameIndex,
          Math.max(1.0, inputs.sseThreshold),
          1536,
          {
            requiredExtraFlags: GPU_INSTANCE_FLAGS.DynamicShadowCaster,
            skipClear: true,
            ...(hasRestore
              ? {
                  restoreFromStaticView: this.ensureStaticAtlasDepthView(),
                  restoreStaticMask
                }
              : {})
          }
        );
        if (!dynPending) {
          for (let i = 0; i < dynamicOverlayIndices.length; i++) {
            this.sunCascades[dynamicOverlayIndices[i]!]!.prevDynScissor = nextDynScissors[i] ?? null;
          }
        }
        maskedPending = maskedPending || dynPending;
      }
    } else {
      const dirtyViews = dirtyIndices.map(makeSunView);
      maskedPending = this.rasterDirtyViews(
        command,
        this.sunGeoStates,
        buildSunHierarchyView(dirtyIndices),
        dirtyViews,
        inputs.cameraPosition,
        inputs.runtime,
        inputs.scene,
        inputs.mainExecution,
        inputs.cameraBuffer,
        inputs.demandFrameIndex,
        Math.max(1.0, inputs.sseThreshold),
        1536
      );
      if (!maskedPending) {
        for (const ci of dirtyIndices) {
          this.sunCascades[ci]!.staticValid = false;
          this.sunCascades[ci]!.prevDynScissor = null;
        }
      }
    }

    if (maskedPending) {
      for (const ci of dirtyIndices) {
        const cache = this.sunCascades[ci]!;
        cache.valid = false;
        cache.staticValid = false;
        cache.prevDynScissor = null;
      }
      throw new Error("Current Sun shadow alpha raster pipeline is unavailable");
    }
    if (
      inputs.deformedFrame &&
      inputs.deformedFrame.count > 0 &&
      inputs.deformedGeometryPass &&
      dirtyIndices.length > 0
    ) {
      inputs.deformedGeometryPass.encodeShadowDepth(
        command.gpu_encoder,
        inputs.deformedFrame,
        this.atlasDepthView,
        dirtyIndices.map(makeSunView)
      );
    }
    {
      this.lastSunDir = [basis.s[0], basis.s[1], basis.s[2]];
      this.lastSunSceneRev = inputs.staticSceneVersion;
      this.lastSunStreamRev = inputs.streamingContentRevision;
      for (const ci of dirtyIndices) {
        this.sunCascades[ci]!.valid = true;
      }
    }
    // The GPU command's consumers read this only after the raster producer.
    // Aborted/failed work must never publish a cache tile as actual next-frame
    // depth, even if preparation completed on the CPU.
    const invalidate=()=>{for(const ci of dirtyIndices){const c=this.sunCascades[ci]!;c.valid=false;c.staticValid=false;c.prevDynScissor=null;}};
    command.observeSubmission({submitted:()=>{},aborted:invalidate,failed:invalidate});
    publish();
    return true;
  }

  /**
   * Update & rasterize ONLY dirty Cached Local Shadow Atlas faces, and publish headers + face
   * projections (with packed atlasRectUv in words 20..23) into `FinalPixelLightingDirectory`.
   * Zero GPU work (`0.00 ms`) when all faces are statically cached!
   */
  encodeLocal(command: GPUCommandContext, inputs: UnifiedShadowLocalInputs): boolean {
    const plan = inputs.plan;
    if (this.destroyed || !plan.active || plan.faceCount <= 0) {
      return false;
    }

    this.syncStraightCasterSource(inputs.runtime);
    const faceCount = Math.min(plan.faceCount, LOCAL_VSM_MAX_FACES);
    const lightCount = Math.min(plan.lightCount, LOCAL_VSM_MAX_LIGHTS);
    const faceWordsIn = plan.faceWords;
    const faceFloatsIn = new Float32Array(faceWordsIn.buffer, faceWordsIn.byteOffset, faceWordsIn.length);
    const headerWordsIn = plan.headerWords;

    // Reclaim tiles belonging to faces beyond current faceCount or with changed light count.
    for (let f = faceCount; f < LOCAL_VSM_MAX_FACES; f++) {
      const cache = this.localFaceCache[f]!;
      if (cache.rect !== null) {
        this.freeLocalTile(cache.rect);
        cache.rect = null;
        cache.valid = false;
        cache.staticValid = false;
        cache.prevDynScissor = null;
      }
    }

    // Actual header-selected faces, not every index up to the high-water
    // mark. A hole must neither allocate an atlas tile nor become a source.
    const faceActive=new Uint8Array(faceCount);
    const facePreferLarge=new Uint8Array(faceCount);
    for (let li = 0; li < lightCount; li++) {
      const firstFace = headerWordsIn[li * LOCAL_VSM_LIGHT_HEADER_WORDS + 0] ?? 0;
      const fc = headerWordsIn[li * LOCAL_VSM_LIGHT_HEADER_WORDS + 1] ?? 0;
      if(fc===0||firstFace+fc>faceCount)throw new Error("Local shadow header has no complete atlas faces");
      const preferLarge=fc===1?1:0;
      for(let k=0;k<fc;k++){
        const face=firstFace+k;
        if(faceActive[face])throw new Error("Local shadow atlas face has more than one source");
        faceActive[face]=1;
        facePreferLarge[face]=preferLarge;
      }
    }

    const canUseStaticSplit =
      inputs.hasMovingInstances &&
      !inputs.windTicked &&
      this.syncDynamicCasterSet(inputs.movingCasterBounds);

    const invAtlas = 1.0 / UNIFIED_SHADOW_ATLAS_SIZE;
    const dirtyFaces: number[] = [];
    const dirtyViews: DirtyRasterView[] = [];
    const dirtyStaticNeeded: boolean[] = [];
    const dirtyDynamicHit: boolean[] = [];

    for (let fi = 0; fi < faceCount; fi++) {
      const base = fi * LOCAL_VSM_FACE_PROJ_WORDS;
      const transformGen = faceWordsIn[base + 22] ?? 0;
      const cache = this.localFaceCache[fi]!;
      if(!faceActive[fi]){
        if(cache.rect!==null)this.freeLocalTile(cache.rect);
        cache.rect=null;cache.valid=false;cache.staticValid=false;cache.prevDynScissor=null;
        this.localFaceStaging.fill(0,base,base+LOCAL_VSM_FACE_PROJ_WORDS);
        continue;
      }
      const wantLarge = facePreferLarge[fi] === 1;
      if (cache.rect === null || (wantLarge && cache.rect.cellSpan === 1 && faceCount <= 16)) {
        if (cache.rect !== null) {
          this.freeLocalTile(cache.rect);
          cache.rect = null;
        }
        cache.rect = this.allocateLocalTile(wantLarge) ?? this.allocateLocalTile(false);
        cache.valid = false;
        cache.staticValid = false;
        cache.prevDynScissor = null;
      }
      const rect = cache.rect;
      // Copy 20 words (mat4 viewProj + vec4 lightPosRange) into staging and write atlasRectUv into words 20..23!
      for (let w = 0; w < 20; w++) {
        this.localFaceStaging[base + w] = faceWordsIn[base + w]!;
      }
      if(rect===null){
        throw new Error("EEngine transport unavailable: local shadow atlas has no physical tile for an admitted source face");
      }
      this.localFaceStagingF32[base+20]=rect.ox*invAtlas;
      this.localFaceStagingF32[base+21]=rect.oy*invAtlas;
      this.localFaceStagingF32[base+22]=rect.size*invAtlas;
      this.localFaceStagingF32[base+23]=rect.size*invAtlas;

      const lx = faceFloatsIn[base + 16]!;
      const ly = faceFloatsIn[base + 17]!;
      const lz = faceFloatsIn[base + 18]!;
      const range = Math.max(0.1, faceFloatsIn[base + 19]!);

      let dynamicHit = false;
      if (inputs.hasMovingInstances) {
        dynamicHit =
          inputs.movingCasterBounds === null ||
          (boundsIntersectSphere(inputs.movingCasterBounds, lx, ly, lz, range) &&
            boundsIntersectFrustum(inputs.movingCasterBounds, faceFloatsIn, base));
      }
      if (inputs.windTicked) {
        dynamicHit = true;
      }

      const localStreamDirty = cache.streamRev !== inputs.streamingContentRevision;
      const staticDirty =
        inputs.forceRefresh ||
        !cache.valid ||
        cache.transformGen !== transformGen ||
        cache.sceneRev !== inputs.staticSceneVersion ||
        localStreamDirty;
      const needsErasePrev = !staticDirty && canUseStaticSplit && cache.staticValid && cache.prevDynScissor !== null;
      const dirty = staticDirty || dynamicHit || needsErasePrev;

      if(dirty && dirtyViews.length>=UNIFIED_SHADOW_MAX_VIEWS){
        throw new Error("EEngine transport unavailable: required local shadow raster views exceed current work domain");
      }
      if(dirty){
        if (staticDirty) {
          cache.staticValid = false;
          cache.prevDynScissor = null;
        }
        dirtyFaces.push(fi);
        dirtyStaticNeeded.push(staticDirty || !cache.staticValid);
        dirtyDynamicHit.push(dynamicHit || needsErasePrev);
        dirtyViews.push({
          rect: { ox: rect.ox, oy: rect.oy, size: rect.size },
          viewProj: this.localFaceStagingF32,
          viewProjOffset: base,
          posAndRange: [lx, ly, lz, range]
        });
      }
    }

    // A later graph/query failure aborts the command. The old atlas
    // contents must not be accepted under a source revision that never
    // executed, even if all CPU staging completed.
    command.onAborted.addOne(()=>{
      for(const face of dirtyFaces){
        const cache=this.localFaceCache[face]!;
        cache.valid=false;cache.staticValid=false;cache.prevDynScissor=null;
      }
    });

    // Always publish lightweight light headers & face projections into FinalPixel lighting directory (~5 KiB total).
    const headerBytes = lightCount * LOCAL_VSM_LIGHT_HEADER_WORDS * 4;
    const faceBytes = faceCount * LOCAL_VSM_FACE_PROJ_WORDS * 4;
    command.writeBuffer(this.localHeaderBuf, 0, headerWordsIn.buffer, headerWordsIn.byteOffset, headerBytes);
    command.writeBuffer(
      this.localFaceBuf,
      0,
      this.localFaceStaging.buffer,
      this.localFaceStaging.byteOffset,
      faceBytes
    );
    if (inputs.lightingDirectory !== undefined) {
      const { buffer: dst, plan: dirPlan } = inputs.lightingDirectory;
      if (dirPlan.localShadowHeaderBytes > 0) {
        command.copyBufferToBuffer(
          this.localHeaderBuf,
          0,
          dst,
          dirPlan.localShadowHeaderOffset,
          Math.min(headerBytes, dirPlan.localShadowHeaderBytes)
        );
      }
      if (dirPlan.localShadowFaceBytes > 0) {
        command.copyBufferToBuffer(
          this.localFaceBuf,
          0,
          dst,
          dirPlan.localShadowFaceOffset,
          Math.min(faceBytes, dirPlan.localShadowFaceBytes)
        );
      }
    }

    if (dirtyViews.length === 0) return false;
    if (!this.prepared) throw new Error("Current local shadow raster pipeline is unavailable");

    const buildLocalHierarchyView = (views: readonly DirtyRasterView[]): GeometryHierarchyView => {
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (const dv of views) {
        const [lx, ly, lz, r] = dv.posAndRange;
        minX = Math.min(minX, lx - r);
        minY = Math.min(minY, ly - r);
        minZ = Math.min(minZ, lz - r);
        maxX = Math.max(maxX, lx + r);
        maxY = Math.max(maxY, ly + r);
        maxZ = Math.max(maxZ, lz + r);
      }
      const pad = 1.0;
      const fovY = Math.min(Math.PI - 0.05, Math.max(0.05, 2.0 * Math.atan(Math.max(0.05, inputs.tanHalfFovY))));
      return {
        kind: "perspective",
        cameraPosition: inputs.cameraPosition,
        verticalFovRadians: fovY,
        viewportHeight: Math.max(1, inputs.height),
        nearPlane: 0.1,
        frustumPlanes: [
          [1, 0, 0, -(minX - pad)],
          [-1, 0, 0, maxX + pad],
          [0, 1, 0, -(minY - pad)],
          [0, -1, 0, maxY + pad],
          [0, 0, 1, -(minZ - pad)],
          [0, 0, -1, maxZ + pad]
        ]
      };
    };

    let maskedPending = false;
    if (canUseStaticSplit) {
      const staticBakeFaces: number[] = [];
      const staticBakeViews: DirtyRasterView[] = [];
      const dynamicOnlyFaces: number[] = [];
      const dynamicOverlayFaces: number[] = [];
      const dynamicOverlayViews: DirtyRasterView[] = [];
      const fullCombinedFaces: number[] = [];
      const fullCombinedViews: DirtyRasterView[] = [];

      for (let i = 0; i < dirtyViews.length; i++) {
        const fi = dirtyFaces[i]!;
        const dv = dirtyViews[i]!;
        const dynHit = dirtyDynamicHit[i]!;
        const needStatic = dirtyStaticNeeded[i]!;
        if (dynHit) {
          if (needStatic) {
            staticBakeFaces.push(fi);
            staticBakeViews.push(dv);
          } else {
            dynamicOnlyFaces.push(fi);
          }
          dynamicOverlayFaces.push(fi);
          dynamicOverlayViews.push(dv);
        } else {
          fullCombinedFaces.push(fi);
          fullCombinedViews.push(dv);
        }
      }

      if (fullCombinedViews.length > 0 && staticBakeViews.length === 0) {
        maskedPending =
          this.rasterDirtyViews(
            command,
            this.localGeoStates,
            buildLocalHierarchyView(fullCombinedViews),
            fullCombinedViews,
            inputs.cameraPosition,
            inputs.runtime,
            inputs.scene,
            inputs.mainExecution,
            inputs.cameraBuffer,
            inputs.demandFrameIndex,
            Math.max(1.0, inputs.sseThreshold),
            Math.max(1, inputs.width)
          ) || maskedPending;
        if (!maskedPending) {
          for (const fi of fullCombinedFaces) {
            this.localFaceCache[fi]!.staticValid = false;
            this.localFaceCache[fi]!.prevDynScissor = null;
          }
        }
      } else if (staticBakeViews.length > 0) {
        for (let i = 0; i < fullCombinedFaces.length; i++) {
          staticBakeFaces.push(fullCombinedFaces[i]!);
          staticBakeViews.push(fullCombinedViews[i]!);
          dynamicOverlayFaces.push(fullCombinedFaces[i]!);
          dynamicOverlayViews.push(fullCombinedViews[i]!);
        }
        const staticTexView = this.ensureStaticAtlasDepthView();
        const staticPending = this.rasterDirtyViews(
          command,
          this.localGeoStates,
          buildLocalHierarchyView(staticBakeViews),
          staticBakeViews,
          inputs.cameraPosition,
          inputs.runtime,
          inputs.scene,
          inputs.mainExecution,
          inputs.cameraBuffer,
          inputs.demandFrameIndex,
          Math.max(1.0, inputs.sseThreshold),
          Math.max(1, inputs.width),
          { excludedExtraFlags: GPU_INSTANCE_FLAGS.DynamicShadowCaster }
        );
        maskedPending = maskedPending || staticPending;
        this.copyDepthRects(
          command,
          this.atlasDepthView,
          staticTexView,
          staticBakeViews.map((dv) => dv.rect)
        );
        if (!staticPending) {
          for (const fi of staticBakeFaces) {
            this.localFaceCache[fi]!.staticValid = true;
          }
        }
      }

      if (dynamicOverlayViews.length > 0) {
        const dynamicOnlySet = new Set(dynamicOnlyFaces);
        const restoreStaticMask = dynamicOverlayFaces.map((fi) => dynamicOnlySet.has(fi));
        const hasRestore = dynamicOnlyFaces.length > 0;
        const scissoredDynamicViews: DirtyRasterView[] = [];
        const nextDynScissors: (AtlasScissorRect | null)[] = [];
        for (let i = 0; i < dynamicOverlayFaces.length; i++) {
          const fi = dynamicOverlayFaces[i]!;
          const dv = dynamicOverlayViews[i]!;
          const cache = this.localFaceCache[fi]!;
          const currScissor = projectBoundsToAtlasScissor(
            inputs.movingCasterBounds,
            dv.viewProj,
            dv.viewProjOffset,
            dv.rect,
            12
          );
          nextDynScissors.push(currScissor);
          if (restoreStaticMask[i]) {
            const tight =
              cache.prevDynScissor !== null
                ? unionAtlasScissor(cache.prevDynScissor, currScissor, dv.rect)
                : { x: dv.rect.ox, y: dv.rect.oy, w: dv.rect.size, h: dv.rect.size };
            scissoredDynamicViews.push({ ...dv, scissor: tight });
          } else {
            scissoredDynamicViews.push(dv);
          }
        }
        const dynPending = this.rasterDirtyViews(
          command,
          this.localDynGeoStates,
          buildLocalHierarchyView(dynamicOverlayViews),
          scissoredDynamicViews,
          inputs.cameraPosition,
          inputs.runtime,
          inputs.scene,
          inputs.mainExecution,
          inputs.cameraBuffer,
          inputs.demandFrameIndex,
          Math.max(1.0, inputs.sseThreshold),
          Math.max(1, inputs.width),
          {
            requiredExtraFlags: GPU_INSTANCE_FLAGS.DynamicShadowCaster,
            skipClear: true,
            ...(hasRestore
              ? {
                  restoreFromStaticView: this.ensureStaticAtlasDepthView(),
                  restoreStaticMask
                }
              : {})
          }
        );
        if (!dynPending) {
          for (let i = 0; i < dynamicOverlayFaces.length; i++) {
            this.localFaceCache[dynamicOverlayFaces[i]!]!.prevDynScissor = nextDynScissors[i] ?? null;
          }
        }
        maskedPending = maskedPending || dynPending;
      }
    } else {
      maskedPending = this.rasterDirtyViews(
        command,
        this.localGeoStates,
        buildLocalHierarchyView(dirtyViews),
        dirtyViews,
        inputs.cameraPosition,
        inputs.runtime,
        inputs.scene,
        inputs.mainExecution,
        inputs.cameraBuffer,
        inputs.demandFrameIndex,
        Math.max(1.0, inputs.sseThreshold),
        Math.max(1, inputs.width)
      );
      if (!maskedPending) {
        for (const fi of dirtyFaces) {
          this.localFaceCache[fi]!.staticValid = false;
          this.localFaceCache[fi]!.prevDynScissor = null;
        }
      }
    }

    if (maskedPending) {
      for (const fi of dirtyFaces) {
        const cache = this.localFaceCache[fi]!;
        cache.valid = false;
        cache.staticValid = false;
        cache.prevDynScissor = null;
      }
      throw new Error("Current local shadow alpha raster pipeline is unavailable");
    }
    if (
      inputs.deformedFrame &&
      inputs.deformedFrame.count > 0 &&
      inputs.deformedGeometryPass &&
      dirtyViews.length > 0
    ) {
      inputs.deformedGeometryPass.encodeShadowDepth(
        command.gpu_encoder,
        inputs.deformedFrame,
        this.atlasDepthView,
        dirtyViews
      );
    }
    {
      for (const fi of dirtyFaces) {
        const cache = this.localFaceCache[fi]!;
        const base = fi * LOCAL_VSM_FACE_PROJ_WORDS;
        cache.transformGen = faceWordsIn[base + 22] ?? 0;
        cache.sceneRev = inputs.staticSceneVersion;
        cache.streamRev = inputs.streamingContentRevision;
        cache.valid = true;
      }
    }
    return true;
  }

  /** Prepare the actual Native alpha-caster shader classes before any graph
   * attempts to sample their atlas. No draw can convert compiling into clear. */
  prepareMaskedRaster(command:GPUCommandContext,pub:NonNullable<GpuRenderWorldRuntime["nativeMaterials"]>["publication"],windEnabled:boolean):readonly Promise<void>[] {
    if(this.maskedPublication!==pub){
      const stale=[...this.maskedPipelines.values()];
      this.maskedPipelines.clear();this.maskedPublication=pub;
      if(stale.length)command.retireAfterGpuDone(()=>{for(const entry of stale)entry.frameInputsBuffer.destroy();});
    }
    const pending:Promise<void>[]=[];
    for(let classIdx=1;classIdx<pub.rasterClasses.length;classIdx++){
      const route=pub.rasterClasses[classIdx]!;
      if(route.program===null)continue;
      const key=`${classIdx}/${Number(route.hashed)}/${Number(windEnabled)}`;
      let cached=this.maskedPipelines.get(key);
      if (cached === undefined) {
        const mod = this.device.createShaderModule({
          label: `UnifiedShadow/masked_${classIdx}`,
          code: shadowMaskedRasterWgsl(route.program, classIdx, route.hashed, this.bankCount, windEnabled)
        });
        const g0Layout = this.device.createBindGroupLayout({
          entries: [
            {
              binding: 0,
              visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
              buffer: { type: "uniform", hasDynamicOffset: true }
            },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            ...Array.from({ length: this.bankCount }, (_, i) => ({
              binding: 4 + i,
              visibility: GPUShaderStage.VERTEX,
              buffer: { type: "read-only-storage" as const }
            }))
          ]
        });
        const g1Layout = this.device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
            {
              binding: 2,
              visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
              buffer: { type: "read-only-storage" }
            },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
            ...(windEnabled
              ? [
                  { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" as const } },
                  { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" as const } },
                  { binding: 8, visibility: GPUShaderStage.VERTEX, texture: { sampleType: "float" as const } },
                  { binding: 9, visibility: GPUShaderStage.VERTEX, sampler: { type: "filtering" as const } }
                ]
              : [])
          ]
        });
        const g2Layout = this.device.createBindGroupLayout({
          entries: route.layoutEntries.map((entry) => ({
            ...entry,
            visibility: GPUShaderStage.FRAGMENT
          }))
        });
        const pipeLayout = this.device.createPipelineLayout({
          bindGroupLayouts: [g0Layout, g1Layout, g2Layout]
        });
        const frameInputsBuffer = this.device.createBuffer({
          label: `UnifiedShadow/masked_inputs_${classIdx}`,
          size: Math.max(16, route.frameInputs.byteLength),
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        this.device.queue.writeBuffer(frameInputsBuffer, 0, route.frameInputs);
        const entry: { pipeline: GPURenderPipeline | null; readonly frameInputsBuffer: GPUBuffer; task:Promise<void>; failure?:unknown } = {
          pipeline: null, frameInputsBuffer, task:Promise.resolve()
        };
        this.maskedPipelines.set(key, entry);
        entry.task=PipelineCompilationQueue.forDevice(this.device)
          .run(
            () =>
              this.device.createRenderPipelineAsync({
                label: `UnifiedShadow/masked_${classIdx}`,
                layout: pipeLayout,
                vertex: { module: mod, entryPoint: "vs" },
                fragment: { module: mod, entryPoint: "fs", targets: [] },
                primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
                depthStencil: {
                  format: "depth32float",
                  depthWriteEnabled: true,
                  depthCompare: "greater",
                  depthBias: -1,
                  depthBiasSlopeScale: -1.0
                }
              }),
            `UnifiedShadow/masked_${classIdx}`,
            PipelineCompilationPriority.Normal
          )
          .then(
            (pipeline) => {
              if (this.maskedPipelines.get(key) === entry) {
                entry.pipeline = pipeline;
              }
            },
            (error) => {entry.failure=error;}
          );
        cached = entry;
      }
      if(cached.failure!==undefined)throw cached.failure;
      if(cached.pipeline===null)pending.push(cached.task);
    }
    return pending;
  }

  private rasterDirtyViews(
    command: GPUCommandContext,
    geoMap: Map<GPUBuffer, { main: ViewGeometryExecution; execution: ViewGeometryExecution }>,
    hierarchyView: GeometryHierarchyView,
    dirtyViews: readonly DirtyRasterView[],
    cameraPosition: readonly [number, number, number],
    runtime: GpuRenderWorldRuntime,
    scene: GpuSceneBindings,
    mainExecution: ViewGeometryExecution,
    cameraBuffer: GPUBuffer,
    demandFrameIndex: number,
    sse: number,
    viewportWidth: number,
    options?: Readonly<{
      requiredExtraFlags?: number;
      excludedExtraFlags?: number;
      skipClear?: boolean;
      restoreFromStaticView?: GPUTextureView;
      restoreStaticMask?: readonly boolean[];
    }>
  ): boolean {
    const viewCount = Math.min(dirtyViews.length, UNIFIED_SHADOW_MAX_VIEWS);
    if (viewCount === 0) {
      return false;
    }
    const directionChangingCasters=this.hasDirectionChangingCasters(runtime);
    const pub = runtime.nativeMaterials?.publication;
    if (pub === undefined) {
      return false;
    }
    const geoExec = this.getOrCreateGeoExecution(
      geoMap,
      cameraBuffer,
      mainExecution,
      runtime,
      scene,
      command
    );

    // Pack target views for compute cull AND per-(view, bin) dynamic uniforms for vertex raster.
    for (let vi = 0; vi < viewCount; vi++) {
      const dv = dirtyViews[vi]!;
      const tBase = vi * UNIFIED_SHADOW_VIEW_STRIDE_WORDS;
      for (let m = 0; m < 16; m++) {
        this.targetViewsScratch[tBase + m] = dv.viewProj[dv.viewProjOffset + m]!;
      }
      this.targetViewsScratch[tBase + 16] = dv.posAndRange[0];
      this.targetViewsScratch[tBase + 17] = dv.posAndRange[1];
      this.targetViewsScratch[tBase + 18] = dv.posAndRange[2];
      this.targetViewsScratch[tBase + 19] = dv.posAndRange[3];
      this.targetViewsScratch[tBase + 20] = dv.rect.ox;
      this.targetViewsScratch[tBase + 21] = dv.rect.oy;
      this.targetViewsScratch[tBase + 22] = dv.rect.size;
      this.targetViewsScratch[tBase + 23] = 0;

      const binOffsets = [
        vi * UNIFIED_SHADOW_ITEMS_PER_VIEW,
        vi * UNIFIED_SHADOW_ITEMS_PER_VIEW + UNIFIED_SHADOW_BACK_CAP_PER_VIEW,
        vi * UNIFIED_SHADOW_ITEMS_PER_VIEW + UNIFIED_SHADOW_BACK_CAP_PER_VIEW + UNIFIED_SHADOW_NONE_CAP_PER_VIEW
      ];
      for (let b = 0; b < UNIFIED_SHADOW_BINS_PER_VIEW; b++) {
        const slot = vi * UNIFIED_SHADOW_BINS_PER_VIEW + b;
        const wOff = (slot * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE) / 4;
        for (let m = 0; m < 16; m++) {
          this.rasterUniformF32[wOff + m] = dv.viewProj[dv.viewProjOffset + m]!;
        }
        this.rasterUniformF32[wOff + 16] = cameraPosition[0];
        this.rasterUniformF32[wOff + 17] = cameraPosition[1];
        this.rasterUniformF32[wOff + 18] = cameraPosition[2];
        this.rasterUniformU32[wOff + 19] = binOffsets[b]!;
      }
    }

    command.writeBuffer(
      this.cullParamsBuf,
      0,
      new Uint32Array([
        viewCount,
        UNIFIED_SHADOW_BACK_CAP_PER_VIEW,
        UNIFIED_SHADOW_NONE_CAP_PER_VIEW,
        UNIFIED_SHADOW_MASKED_CAP_PER_VIEW,
        Number(directionChangingCasters),0,0,0
      ]).buffer,
      0,
      32
    );
    command.writeBuffer(
      this.targetViewsBuf,
      0,
      this.targetViewsScratch.buffer,
      0,
      viewCount * UNIFIED_SHADOW_VIEW_STRIDE_BYTES
    );
    command.writeBuffer(
      this.rasterUniformBuf,
      0,
      this.rasterUniformScratch,
      0,
      viewCount * UNIFIED_SHADOW_BINS_PER_VIEW * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE
    );

    const wind = mainExecution.globalWindOwner.bindings;
    const windEnabled =
      (mainExecution.globalWindOwner.publicationFor(command)?.plan.activeMaxDisplacement ?? 0) > 0 &&
      runtime.nativeMaterials?.hasWindAnimated === true;
    const windEntries: GPUBindGroupEntry[] = windEnabled
      ? [
          { binding: 6, resource: { buffer: scene.instances } },
          { binding: 7, resource: { buffer: wind.uniformBuffer } },
          { binding: 8, resource: wind.textureView },
          { binding: 9, resource: wind.sampler }
        ]
      : [];

    this.shadowGeoGen = (this.shadowGeoGen + 1) >>> 0;
    if (this.shadowGeoGen === 0) {
      this.shadowGeoGen = 1;
    }
    const gen = this.shadowGeoGen;

    geoExec.begin(command, {
      hierarchyView,
      shadowTiles: undefined,
      viewportWidth,
      sse,
      generation: gen,
      feedbackFrame: demandFrameIndex,
      previousHzb: null,
      requiredFlags: (GPU_INSTANCE_FLAGS.CastsShadow | (options?.requiredExtraFlags ?? 0)) >>> 0,
      excludedFlags:
        ((directionChangingCasters?0:GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow) |
          (options?.excludedExtraFlags ?? 0)) >>>
        0,
      demandFlags: GEOMETRY_PAGE_DEMAND_MAX_PRIORITY | GEOMETRY_PAGE_DEMAND_FLAG_SHADOW,
      coneEnabled: false
    });

    const winnerGeo = nativeWinnerGeometry(geoExec, runtime);
    const banks = winnerGeo.banks;
    if (banks.length !== this.bankCount) {
      throw new Error(`UnifiedShadowSystem bank count mismatch: ${banks.length} != ${this.bankCount}`);
    }

    if(this.maskedPublication!==pub)throw new Error("Native shadow material generation was not prepared");
    const maskedDraws: { readonly pipeline: GPURenderPipeline; readonly g0: GPUBindGroup; readonly g1: GPUBindGroup; readonly g2: GPUBindGroup }[]=[];
    let maskedPending=false;
    for(let classIdx=1;classIdx<pub.rasterClasses.length;classIdx++){
      const route=pub.rasterClasses[classIdx]!;
      if(route.program===null)continue;
      const key=`${classIdx}/${Number(route.hashed)}/${Number(windEnabled)}`;
      const cached=this.maskedPipelines.get(key);
      if(!cached)throw new Error("Native shadow material shader was not prepared");
      if(cached.failure!==undefined)throw cached.failure;
      if (cached.pipeline === null) {
        maskedPending = true;
        continue;
      }
      const g0 = this.bindGroups.create(this.device, {
        label: `UnifiedShadow/masked_${classIdx}_g0`,
        layout: cached.pipeline.getBindGroupLayout(0),
        entries: [
          {
            binding: 0,
            resource: { buffer: this.rasterUniformBuf, size: UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE }
          },
          { binding: 1, resource: { buffer: winnerGeo.instances } },
          { binding: 2, resource: { buffer: winnerGeo.completion } },
          { binding: 3, resource: { buffer: winnerGeo.residentClusters } },
          ...banks.map((bank, i) => ({ binding: 4 + i, resource: { buffer: bank } }))
        ]
      });
      const g1 = this.bindGroups.create(this.device, {
        label: `UnifiedShadow/masked_${classIdx}_g1`,
        layout: cached.pipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: this.drawItemsBuf } },
          { binding: 1, resource: { buffer: pub.rasterConstants } },
          { binding: 2, resource: { buffer: pub.rasterDirectory } },
          { binding: 3, resource: { buffer: cached.frameInputsBuffer } },
          ...windEntries
        ]
      });
      const g2 = this.bindGroups.create(this.device, {
        label: `UnifiedShadow/masked_${classIdx}_g2`,
        layout: cached.pipeline.getBindGroupLayout(2),
        entries: [...route.materialEntries]
      });
      maskedDraws.push({ pipeline: cached.pipeline, g0, g1, g2 });
    }

    const prepCullPipe = this.prepCullPipe!.requirePrepared();
    const resetBinsPipe = this.resetBinsPipe!.requirePrepared();
    const cullPipe = this.cullPipe!.requirePrepared();
    const clearPipe = this.clearPipe!.requirePrepared();
    const backPipe = (windEnabled ? this.opaqueWindBackPipe! : this.opaqueBackPipe!).requirePrepared();
    const nonePipe = (windEnabled ? this.opaqueWindNonePipe! : this.opaqueNonePipe!).requirePrepared();

    const prepG0 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/prep_g0",
      layout: prepCullPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cullParamsBuf } },
        { binding: 2, resource: { buffer: winnerGeo.completion } }
      ]
    });
    const prepG1 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/prep_g1",
      layout: prepCullPipe.getBindGroupLayout(1),
      entries: [{ binding: 3, resource: { buffer: this.cullDispatchArgsBuf } }]
    });
    const resetG0 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/reset_g0",
      layout: resetBinsPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.cullParamsBuf } }]
    });
    const resetG1 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/reset_g1",
      layout: resetBinsPipe.getBindGroupLayout(1),
      entries: [{ binding: 3, resource: { buffer: this.indirectArgsBuf } }]
    });
    const cullG0 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/cull_g0",
      layout: cullPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.cullParamsBuf } },
        { binding: 1, resource: { buffer: winnerGeo.instances } },
        { binding: 2, resource: { buffer: winnerGeo.completion } },
        { binding: 3, resource: { buffer: winnerGeo.residentClusters } }
      ]
    });
    const cullG1 = this.bindGroups.create(this.device, {
      label: "UnifiedShadow/cull_g1",
      layout: cullPipe.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: this.targetViewsBuf } },
        { binding: 1, resource: { buffer: pub.rasterDirectory } },
        { binding: 2, resource: { buffer: this.drawItemsBuf } },
        { binding: 3, resource: { buffer: this.indirectArgsBuf } },
        { binding: 4, resource: { buffer: wind.uniformBuffer } }
      ]
    });

    const makeOpaqueGroups = (pipe: GPURenderPipeline, tag: string) => [
      this.bindGroups.create(this.device, {
        label: `UnifiedShadow/${tag}_g0`,
        layout: pipe.getBindGroupLayout(0),
        entries: [
          {
            binding: 0,
            resource: { buffer: this.rasterUniformBuf, size: UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE }
          },
          { binding: 1, resource: { buffer: winnerGeo.instances } },
          { binding: 2, resource: { buffer: winnerGeo.completion } },
          { binding: 3, resource: { buffer: winnerGeo.residentClusters } },
          ...banks.map((bank, i) => ({ binding: 4 + i, resource: { buffer: bank } }))
        ]
      }),
      this.bindGroups.create(this.device, {
        label: `UnifiedShadow/${tag}_g1`,
        layout: pipe.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: { buffer: this.drawItemsBuf } }, ...windEntries]
      })
    ] as const;

    const [backG0, backG1] = makeOpaqueGroups(backPipe, "back");
    const [noneG0, noneG1] = makeOpaqueGroups(nonePipe, "none");

    let cleared = options?.skipClear === true;
    let restored = false;
    const restoreView = options?.restoreFromStaticView;
    const restoreMask = options?.restoreStaticMask;
    const copyPipe = restoreView !== undefined ? this.copyDepthPipe!.requirePrepared() : null;
    const copyBg =
      restoreView !== undefined && copyPipe !== null
        ? this.bindGroups.create(this.device, {
            label: "UnifiedShadow/restore_static_depth_g0",
            layout: copyPipe.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: restoreView }]
          })
        : null;
    geoExec.selectBatches(command, () => {
      const cullPass = beginNativeComputePass(command, SCOPE_SHADOW_CSM, {
        label: "UnifiedShadow/cull_and_bin"
      });
      cullPass.setPipeline(resetBinsPipe);
      cullPass.setBindGroup(0, resetG0);
      cullPass.setBindGroup(1, resetG1);
      cullPass.dispatchWorkgroups(Math.ceil((viewCount * UNIFIED_SHADOW_BINS_PER_VIEW) / 64));

      cullPass.setPipeline(prepCullPipe);
      cullPass.setBindGroup(0, prepG0);
      cullPass.setBindGroup(1, prepG1);
      cullPass.dispatchWorkgroups(1);

      cullPass.setPipeline(cullPipe);
      cullPass.setBindGroup(0, cullG0);
      cullPass.setBindGroup(1, cullG1);
      cullPass.dispatchWorkgroupsIndirect(this.cullDispatchArgsBuf, 0);
      cullPass.end();

      const renderPass = beginNativeRenderPass(command, SCOPE_SHADOW_CSM, {
        label: "UnifiedShadow/atlas_raster",
        colorAttachments: [],
        depthStencilAttachment: {
          view: this.atlasDepthView,
          depthLoadOp: "load",
          depthStoreOp: "store"
        }
      });
      for (let vi = 0; vi < viewCount; vi++) {
        const dv = dirtyViews[vi]!;
        const rect = dv.rect;
        const sc = dv.scissor;
        renderPass.setViewport(rect.ox, rect.oy, rect.size, rect.size, 0, 1);
        if (sc !== undefined) {
          renderPass.setScissorRect(sc.x, sc.y, sc.w, sc.h);
        } else {
          renderPass.setScissorRect(rect.ox, rect.oy, rect.size, rect.size);
        }
        if (!cleared) {
          renderPass.setPipeline(clearPipe);
          renderPass.draw(3, 1, 0, 0);
        } else if (!restored && copyPipe !== null && copyBg !== null && (restoreMask === undefined || restoreMask[vi] === true)) {
          renderPass.setPipeline(copyPipe);
          renderPass.setBindGroup(0, copyBg);
          renderPass.draw(3, 1, 0, 0);
        }
        const slotBase = vi * UNIFIED_SHADOW_BINS_PER_VIEW;
        const backIndirectOff = (4 + (slotBase + 0) * 4) * 4;
        const noneIndirectOff = (4 + (slotBase + 1) * 4) * 4;
        const maskIndirectOff = (4 + (slotBase + 2) * 4) * 4;

        renderPass.setPipeline(backPipe);
        renderPass.setBindGroup(0, backG0, [(slotBase + 0) * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE]);
        renderPass.setBindGroup(1, backG1);
        renderPass.drawIndirect(this.indirectArgsBuf, backIndirectOff);

        renderPass.setPipeline(nonePipe);
        renderPass.setBindGroup(0, noneG0, [(slotBase + 1) * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE]);
        renderPass.setBindGroup(1, noneG1);
        renderPass.drawIndirect(this.indirectArgsBuf, noneIndirectOff);

        if (maskedDraws.length > 0) {
          const maskDynOff = (slotBase + 2) * UNIFIED_SHADOW_RASTER_UNIFORM_STRIDE;
          for (const md of maskedDraws) {
            renderPass.setPipeline(md.pipeline);
            renderPass.setBindGroup(0, md.g0, [maskDynOff]);
            renderPass.setBindGroup(1, md.g1);
            renderPass.setBindGroup(2, md.g2);
            renderPass.drawIndirect(this.indirectArgsBuf, maskIndirectOff);
          }
        }
      }
      renderPass.end();
      cleared = true;
      restored = true;
    });

    return maskedPending;
  }

  releaseForRuntime(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    for (const map of [this.sunGeoStates, this.sunDynGeoStates, this.localGeoStates, this.localDynGeoStates]) {
      for (const [cam, state] of map) {
        if (state.execution.runtime.instanceHandle !== runtime.instanceHandle) {
          continue;
        }
        map.delete(cam);
        command.destroyAfterGpuDone(state.execution);
      }
    }
    this.invalidateAll();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const map of [this.sunGeoStates, this.sunDynGeoStates, this.localGeoStates, this.localDynGeoStates]) {
      for (const state of map.values()) {
        state.execution.destroy();
      }
      map.clear();
    }
    for (const entry of this.maskedPipelines.values()) {
      entry.frameInputsBuffer.destroy();
    }
    this.maskedPipelines.clear();
    for (const h of this.handles) {
      this.graphics.resource_accounting.destroyed(h);
    }
    this.handles.length = 0;
    this.atlasDepth.destroy();
    this.staticAtlasDepth?.destroy();
    this.staticAtlasDepth = null;
    this.staticAtlasDepthView = null;
    this.sunConstantsBuffer.destroy();
    this.localHeaderBuf.destroy();
    this.localFaceBuf.destroy();
    this.cullParamsBuf.destroy();
    this.targetViewsBuf.destroy();
    this.drawItemsBuf.destroy();
    this.cullDispatchArgsBuf.destroy();
    this.indirectArgsBuf.destroy();
    this.rasterUniformBuf.destroy();
  }
}
