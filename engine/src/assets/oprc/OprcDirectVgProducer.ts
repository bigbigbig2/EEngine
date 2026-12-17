/**
 * Direct-VG Geometry Producer for OEG-PROC (`.oprc.pak` / `OP5PAK01`).
 *
 * Bypasses `web-cook` WASM QEM mesh simplification completely:
 * unpacks `OP5N` scene graph (`6,006` nodes) + `15,412` submeshes (`Strip-84`, `Parallelogram`,
 * `CAD Lathe`, `CAD Extrude`, `FullTwin/GeomTwin`, `1-bit + OctNormal`) directly into
 * `EEngine` Geometry Product V5 (`eengine-vg-v5-soa4-query5`) `256 KiB` SoA4 pages,
 * `OGC5` control index, and `OGI5`/`OQP5` sequence-mode query correspondence pages.
 */

import {
  OEGPACK_V4_ASSET_STRIDE,
  OEGPACK_V4_GROUP_DIRECTORY_STRIDE,
  OEGPACK_V4_HIERARCHY_STRIDE,
  OEGPACK_V4_INVALID_ID,
  OEGPACK_V4_PAGE_BYTES,
  OEGPACK_V4_VERTEX_FORMAT_STRIDE
} from "../GeometryAbiV4.js";
import {
  GEOMETRY_V5_GROUP_FLAGS,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES,
  encodeMeshletHeaderV5,
  encodeVertexFormatV5,
  geometryMeshletVertexBytesV5,
  geometryPositionHighOffsetV5,
  geometryVertexFormatV5,
  type VertexFormatRecordV5
} from "../GeometryAbiV5.js";
import {
  GEOMETRY_CONTROL_CLUSTER_BYTES,
  GEOMETRY_CONTROL_GROUP_BYTES
} from "../geometry-product/GeometryControlIndex.js";
import {
  GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE,
  GEOMETRY_PRODUCT_RUNTIME_PROFILE,
  GEOMETRY_PRODUCT_SCHEMA_VERSION,
  decodeGeometryProductPageRecordV1,
  markPageIntegrityPreverifiedV1,
  type GeometryPageProductV1,
  type GeometryPageReadPurpose,
  type GeometryProductDescriptorV1,
  type GeometryProductProviderV1,
  type GeometryProductRevisionSourceV1
} from "../geometry-product/GeometryProductV1.js";
import {
  GEOMETRY_QUERY_CLUSTER_BYTES,
  GEOMETRY_QUERY_GROUP_BYTES,
  GEOMETRY_QUERY_INDEX_HEADER_BYTES,
  GEOMETRY_QUERY_PAGE_DIRECTORY_BYTES,
  GEOMETRY_QUERY_VERSION
} from "../geometry-product/GeometryQueryProduct.js";
import type { VirtualGeometrySceneInstanceV1 } from "../geometry-product/VirtualGeometrySceneSourceV1.js";
import type { OprcParsedContainer } from "./OprcContainer.js";
import { sha256BytesSync } from "./OprcProceduralBc.js";
import { decompressOprcZstd } from "./OprcZstd.js";

const OP_STRIP84 = 0;
const OP_CAD_LATHE = 1;
const OP_CAD_EXTRUDE = 2;
const OP_DEDUP_FULL = 3;
const OP_DEDUP_GEOM = 4;

const POSITION_STEP_LOG2 = -13; // q = 2^-13 m = 0.12207 mm <= 0.125 mm
const posQuantScale = 8192;
const posDequantScale = 1 / 8192;
const MAX_MESHLETS_PER_GROUP = 32;
const MAX_GROUP_BYTES_TARGET = 196608;
/** Canonical EEngine V5 terminal root-cut parentError (`FLT_MAX`, matches `GeometryCooker.cpp` & `hierarchy_lod.ts`). */
const ROOT_PARENT_ERROR = 3.4028234663852886e38;

export interface OprcMaterialMeta {
  readonly name: string;
  readonly stem: string;
  readonly all_stems?: readonly string[];
  readonly is_tiling: boolean;
  readonly alpha_mode: "OPAQUE" | "MASK" | "BLEND";
  readonly alpha_cutoff: number;
  readonly base_factor: readonly [number, number, number, number];
  readonly spec_factor: readonly [number, number, number];
  readonly gloss_factor: number;
  readonly emi_factor: readonly [number, number, number];
}

export interface OprcLightMeta {
  readonly name?: string;
  readonly type: "directional" | "point" | "spot";
  readonly color: readonly [number, number, number];
  readonly intensity: number;
  readonly range?: number;
  readonly innerConeAngle?: number;
  readonly outerConeAngle?: number;
}

export interface OprcCameraMeta {
  readonly name?: string;
  readonly type: string;
  readonly perspective?: {
    readonly aspectRatio?: number;
    readonly yfov: number;
    readonly znear: number;
    readonly zfar?: number;
  };
}

export interface OprcLightPlacement {
  readonly nodeIndex: number;
  readonly lightIndex: number;
  readonly meta: OprcLightMeta;
  readonly worldMatrix: Float32Array;
}

export interface OprcCameraPlacement {
  readonly nodeIndex: number;
  readonly cameraIndex: number;
  readonly meta: OprcCameraMeta;
  readonly worldMatrix: Float32Array;
}

export interface OprcDecodedMesh {
  readonly meshIndex: number;
  readonly materialIndex: number;
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly normals: Float32Array;
  readonly triangles: Int32Array;
  readonly uvIslandPerm?: Int32Array;
}

export interface OprcDirectVgBuildResult {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly provider: GeometryProductProviderV1;
  readonly meshes: readonly OprcDecodedMesh[];
  readonly instances: readonly VirtualGeometrySceneInstanceV1[];
  readonly materialsMeta: readonly OprcMaterialMeta[];
  readonly lights: readonly OprcLightPlacement[];
  readonly cameras: readonly OprcCameraPlacement[];
  readonly stats: {
    readonly meshCount: number;
    readonly submeshCount: number;
    readonly sourceTriangleCount: number;
    readonly meshletCount: number;
    readonly groupCount: number;
    readonly pageCount: number;
    readonly totalPageBytes: number;
    readonly unpackMs: number;
  };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Exact IEEE-754 binary32 -> binary16 conversion matching WGSL `unpack2x16float`. */
export function float32ToFloat16Bits(val: number): number {
  f32Scratch[0] = val;
  const x = u32Scratch[0]!;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - exp);
    return sign | ((mant + 0x1000) >>> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  const rounded = mant + 0xfff + ((mant >>> 13) & 1);
  if (rounded >= 0x800000) {
    exp++;
    if (exp >= 31) return sign | 0x7c00;
    return sign | (exp << 10);
  }
  return sign | (exp << 10) | (rounded >>> 13);
}

export function packFloat16x2(a: number, b: number): number {
  return (float32ToFloat16Bits(a) | (float32ToFloat16Bits(b) << 16)) >>> 0;
}

/** Matches WGSL `geometry_v5_oct_decode(unpack2x16snorm(packed))`. */
export function packOctSnorm16x2(nx: number, ny: number, nz: number): number {
  const l1 = Math.max(1e-8, Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  let ex = nx / l1;
  let ey = ny / l1;
  if (nz < 0) {
    const ox = (1 - Math.abs(ey)) * (ex >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(ex)) * (ey >= 0 ? 1 : -1);
    ex = ox;
    ey = oy;
  }
  const qx = Math.max(-32767, Math.min(32767, Math.round(ex * 32767))) & 0xffff;
  const qy = Math.max(-32767, Math.min(32767, Math.round(ey * 32767))) & 0xffff;
  return (qx | (qy << 16)) >>> 0;
}

function unpackZigzagStream(buf: Uint8Array, offset: number): { readonly values: Int32Array; readonly nextOffset: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nTags = view.getUint32(offset, true);
  const n16 = view.getUint32(offset + 4, true);
  const n32 = view.getUint32(offset + 8, true);
  let pos = offset + 12;
  const tagsOff = pos;
  pos += nTags;
  const p16Off = pos;
  pos += n16 * 2;
  const p32Off = pos;
  pos += n32 * 4;

  const out = new Int32Array(nTags);
  let i16 = 0;
  let i32 = 0;
  for (let i = 0; i < nTags; i++) {
    const t = buf[tagsOff + i]!;
    let zz: number;
    if (t < 253) {
      zz = t;
    } else if (t === 253) {
      zz = view.getUint16(p16Off + i16 * 2, true);
      i16++;
    } else {
      zz = view.getUint32(p32Off + i32 * 4, true);
      i32++;
    }
    out[i] = (zz >>> 1) ^ -(zz & 1);
  }
  return { values: out, nextOffset: pos };
}

function getBitMsb(bytes: Uint8Array, bitIndex: number): number {
  return (bytes[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
}

function composeTrsColumnMajor(
  tx: number,
  ty: number,
  tz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number
): Float32Array {
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;
  return out;
}

function multiplyMat4ColumnMajor(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/** Reusable zero-allocation arena for Strip-84 & Parallelogram causal decoding across 15,412 submeshes. */
class ParallelogramArena {
  assigned = new Uint8Array(4096);
  mode = new Uint8Array(4096);
  pa = new Int32Array(4096);
  pb = new Int32Array(4096);
  pc = new Int32Array(4096);
  wOfS = new Int32Array(4096);
  qBuf = new Int32Array(4096 * 3);
  recW = new Float32Array(4096 * 3);
  trisW = new Int32Array(4096 * 3);
  keyA = new Int32Array(32768);
  keyB = new Int32Array(32768);
  vals = new Int32Array(32768);

  ensure(vNeed: number, tNeed: number): void {
    if (vNeed > this.assigned.length) {
      let c = this.assigned.length;
      while (c < vNeed) c *= 2;
      this.assigned = new Uint8Array(c);
      this.mode = new Uint8Array(c);
      this.pa = new Int32Array(c);
      this.pb = new Int32Array(c);
      this.pc = new Int32Array(c);
      this.wOfS = new Int32Array(c);
      this.qBuf = new Int32Array(c * 3);
      this.recW = new Float32Array(c * 3);
    }
    if (tNeed * 3 > this.trisW.length) {
      let c = this.trisW.length / 3;
      while (c < tNeed) c *= 2;
      this.trisW = new Int32Array(c * 3);
    }
    let hNeed = 16;
    while (hNeed < tNeed * 6 + 16) hNeed *= 2;
    if (hNeed > this.keyA.length) {
      this.keyA = new Int32Array(hNeed);
      this.keyB = new Int32Array(hNeed);
      this.vals = new Int32Array(hNeed);
    }
  }

  buildSchedule(V: number, T: number, tris: Int32Array): void {
    const { mode, pa, pb, pc, assigned, keyA, keyB, vals } = this;
    for (let v = 0; v < V; v++) {
      mode[v] = 1;
      pa[v] = v > 0 ? v - 1 : 0;
      pb[v] = 0;
      pc[v] = 0;
    }
    if (V <= 1 || T <= 0) return;
    assigned.fill(0, 0, V);
    assigned[0] = 1;

    let cap = 16;
    while (cap < T * 6 + 16) cap *= 2;
    const mask = cap - 1;
    keyA.fill(-1, 0, cap);

    for (let t = 0; t < T; t++) {
      const i0 = tris[t * 3]!;
      const i1 = tris[t * 3 + 1]!;
      const i2 = tris[t * 3 + 2]!;
      for (let c = 0; c < 3; c++) {
        const v = c === 0 ? i0 : c === 1 ? i1 : i2;
        if (v >= 0 && v < V && assigned[v] === 0) {
          const a = c === 0 ? i1 : c === 1 ? i2 : i0;
          const b = c === 0 ? i2 : c === 1 ? i0 : i1;
          if (a < v && b < v && a !== b) {
            // Lookup reverse half-edge (b -> a)
            let slot = ((Math.imul(b, 0x9e3779b1) ^ Math.imul(a, 0x85ebca77)) >>> 0) & mask;
            let foundOpp = -1;
            while (keyA[slot] !== -1) {
              if (keyA[slot] === b && keyB[slot] === a) {
                if (vals[slot]! < v) foundOpp = vals[slot]!;
                break;
              }
              slot = (slot + 1) & mask;
            }
            if (foundOpp >= 0) {
              mode[v] = 3;
              pa[v] = a;
              pb[v] = b;
              pc[v] = foundOpp;
            } else {
              mode[v] = 2;
              pa[v] = a;
              pb[v] = b;
            }
          } else if (a < v) {
            mode[v] = 1;
            pa[v] = a;
          } else if (b < v) {
            mode[v] = 1;
            pa[v] = b;
          }
          assigned[v] = 1;
        }
      }
      for (let e = 0; e < 3; e++) {
        const eu = e === 0 ? i0 : e === 1 ? i1 : i2;
        const ew = e === 0 ? i1 : e === 1 ? i2 : i0;
        const eo = e === 0 ? i2 : e === 1 ? i0 : i1;
        if (eu === ew) continue;
        let slot = ((Math.imul(eu, 0x9e3779b1) ^ Math.imul(ew, 0x85ebca77)) >>> 0) & mask;
        while (keyA[slot] !== -1 && !(keyA[slot] === eu && keyB[slot] === ew)) {
          slot = (slot + 1) & mask;
        }
        if (keyA[slot] === -1) {
          keyA[slot] = eu;
          keyB[slot] = ew;
          vals[slot] = eo;
        }
      }
    }
  }
}

function octEncodeInt(nx: number, ny: number, nz: number, Q: number): [number, number] {
  const l1 = Math.max(1e-8, Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  let px = nx / l1;
  let py = ny / l1;
  if (nz < 0) {
    const ox = (1 - Math.abs(py)) * (px >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(px)) * (py >= 0 ? 1 : -1);
    px = ox;
    py = oy;
  }
  const u = Math.max(-Q, Math.min(Q, Math.round(px * Q)));
  const v = Math.max(-Q, Math.min(Q, Math.round(py * Q)));
  return [u, v];
}

function octDecodeInt(uIn: number, vIn: number, Q: number, out: Float32Array, outOff: number): void {
  const u = Math.max(-Q, Math.min(Q, uIn));
  const v = Math.max(-Q, Math.min(Q, vIn));
  let fx = u / Q;
  let fy = v / Q;
  const fz = 1 - Math.abs(fx) - Math.abs(fy);
  if (fz < 0) {
    const ox = (1 - Math.abs(fy)) * (fx >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(fx)) * (fy >= 0 ? 1 : -1);
    fx = ox;
    fy = oy;
  }
  const len = Math.max(1e-8, Math.hypot(fx, fy, fz));
  out[outOff] = fx / len;
  out[outOff + 1] = fy / len;
  out[outOff + 2] = fz / len;
}

function readF32ArrayLe(bytes: Uint8Array, byteOffset: number, count: number): Float32Array {
  if (((bytes.byteOffset + byteOffset) & 3) === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset + byteOffset, count);
  }
  const copy = bytes.slice(byteOffset, byteOffset + count * 4);
  return new Float32Array(copy.buffer);
}

function readI16ArrayLe(bytes: Uint8Array, byteOffset: number, count: number): Int16Array {
  if (((bytes.byteOffset + byteOffset) & 1) === 0) {
    return new Int16Array(bytes.buffer, bytes.byteOffset + byteOffset, count);
  }
  const copy = bytes.slice(byteOffset, byteOffset + count * 2);
  return new Int16Array(copy.buffer);
}

function readU16ArrayLe(bytes: Uint8Array, byteOffset: number, count: number): Uint16Array {
  if (((bytes.byteOffset + byteOffset) & 1) === 0) {
    return new Uint16Array(bytes.buffer, bytes.byteOffset + byteOffset, count);
  }
  const copy = bytes.slice(byteOffset, byteOffset + count * 2);
  return new Uint16Array(copy.buffer);
}

function readU32ArrayLe(bytes: Uint8Array, byteOffset: number, count: number): Uint32Array {
  if (((bytes.byteOffset + byteOffset) & 3) === 0) {
    return new Uint32Array(bytes.buffer, bytes.byteOffset + byteOffset, count);
  }
  const copy = bytes.slice(byteOffset, byteOffset + count * 4);
  return new Uint32Array(copy.buffer);
}

function invertTranspose3x3(A: Float32Array, aOff: number, flipSign: boolean): Float32Array {
  const a00 = A[aOff]!, a01 = A[aOff + 1]!, a02 = A[aOff + 2]!;
  const a10 = A[aOff + 3]!, a11 = A[aOff + 4]!, a12 = A[aOff + 5]!;
  const a20 = A[aOff + 6]!, a21 = A[aOff + 7]!, a22 = A[aOff + 8]!;

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const invDet = Math.abs(det) > 1e-12 ? 1 / det : 1;
  const s = (flipSign !== (det < 0) ? -1 : 1) * invDet;
  // In row-vector convention `n_out = n_in @ inv(A)^T`; cofactor matrix `C` IS `det * inv(A)^T`!
  return new Float32Array([
    c00 * s, c01 * s, c02 * s,
    c10 * s, c11 * s, c12 * s,
    c20 * s, c21 * s, c22 * s
  ]);
}

interface RawMeshlet {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly flags: number;
  readonly materialId: number;
  readonly bboxMin: readonly [number, number, number];
  readonly bboxMax: readonly [number, number, number];
  readonly positionOrigin: readonly [number, number, number];
  readonly triangleBytes: Uint8Array;
  readonly vertexBytes: Uint8Array;
  readonly firstSourceTriangle: number;
}

interface PackedGroup {
  readonly assetIndex: number;
  readonly groupFlags: number;
  readonly vertexFormatId: number;
  readonly bboxMin: readonly [number, number, number];
  readonly bboxMax: readonly [number, number, number];
  readonly boundsSphere: readonly [number, number, number, number];
  readonly meshlets: readonly RawMeshlet[];
  readonly payload: Uint8Array;
  pageId: number;
  offsetInPage: number;
}

interface HierarchyNodeSpec {
  readonly boundsSphere: readonly [number, number, number, number];
  readonly bboxMin: readonly [number, number, number];
  readonly bboxMax: readonly [number, number, number];
  readonly maxParentError: number;
  readonly packedNodeData: number;
}

function sphereFromAabb(
  min: readonly [number, number, number],
  max: readonly [number, number, number]
): readonly [number, number, number, number] {
  const cx = Math.fround(0.5 * (min[0] + max[0]));
  const cy = Math.fround(0.5 * (min[1] + max[1]));
  const cz = Math.fround(0.5 * (min[2] + max[2]));
  const dx = Math.max(Math.abs(max[0] - cx), Math.abs(cx - min[0]));
  const dy = Math.max(Math.abs(max[1] - cy), Math.abs(cy - min[1]));
  const dz = Math.max(Math.abs(max[2] - cz), Math.abs(cz - min[2]));
  const r = Math.fround(Math.hypot(dx, dy, dz) * 1.0001);
  return [cx, cy, cz, r];
}

function sliceMeshIntoMeshlets(
  mesh: OprcDecodedMesh,
  alphaMode: "OPAQUE" | "MASK" | "BLEND",
  format: VertexFormatRecordV5
): RawMeshlet[] {
  const { positions, uvs, normals, triangles, materialIndex } = mesh;
  const totalTris = triangles.length / 3;
  if (totalTris === 0 || positions.length === 0) {
    // Emit a degenerate 1-tri tiny placeholder at origin if an empty mesh ever occurs
    const triBytes = new Uint8Array([0, 0, 0]);
    const vBytes = new Uint8Array(geometryMeshletVertexBytesV5(1, format, false));
    return [
      {
        vertexCount: 1,
        triangleCount: 1,
        flags: GEOMETRY_V5_MESHLET_FLAGS.opaque,
        materialId: Math.max(0, materialIndex),
        bboxMin: [0, 0, 0],
        bboxMax: [0, 0, 0],
        positionOrigin: [0, 0, 0],
        triangleBytes: triBytes,
        vertexBytes: vBytes,
        firstSourceTriangle: 0
      }
    ];
  }

  const baseMeshletFlags =
    alphaMode === "MASK"
      ? GEOMETRY_V5_MESHLET_FLAGS.mask |
        GEOMETRY_V5_MESHLET_FLAGS.twoSided |
        GEOMETRY_V5_MESHLET_FLAGS.castsShadow
      : alphaMode === "BLEND"
        ? GEOMETRY_V5_MESHLET_FLAGS.blend | GEOMETRY_V5_MESHLET_FLAGS.twoSided
        : GEOMETRY_V5_MESHLET_FLAGS.opaque | GEOMETRY_V5_MESHLET_FLAGS.castsShadow;

  const posQuantScale = 2 ** -format.positionStepLog2;
  const posDequantScale = 2 ** format.positionStepLog2;
  const numVerts = positions.length / 3;
  const globalToLocal = new Int32Array(numVerts).fill(-1);
  const localVertIds = new Int32Array(128);
  const localTris = new Uint8Array(128 * 3);
  const qx = new Int32Array(128);
  const qy = new Int32Array(128);
  const qz = new Int32Array(128);

  const meshlets: RawMeshlet[] = [];
  let lvCount = 0;
  let ltCount = 0;
  let firstTri = 0;

  const flush = (): void => {
    if (ltCount === 0 || lvCount === 0) return;
    let minQx = 0x7fffffff, minQy = 0x7fffffff, minQz = 0x7fffffff;
    let maxQx = -0x7fffffff, maxQy = -0x7fffffff, maxQz = -0x7fffffff;
    for (let i = 0; i < lvCount; i++) {
      const gv = localVertIds[i]!;
      const x = Math.round(positions[gv * 3]! * posQuantScale);
      const y = Math.round(positions[gv * 3 + 1]! * posQuantScale);
      const z = Math.round(positions[gv * 3 + 2]! * posQuantScale);
      qx[i] = x;
      qy[i] = y;
      qz[i] = z;
      if (x < minQx) minQx = x;
      if (y < minQy) minQy = y;
      if (z < minQz) minQz = z;
      if (x > maxQx) maxQx = x;
      if (y > maxQy) maxQy = y;
      if (z > maxQz) maxQz = z;
    }
    const maxDelta = Math.max(maxQx - minQx, maxQy - minQy, maxQz - minQz);
    const wide = maxDelta > 65535;
    const flags = baseMeshletFlags | (wide ? GEOMETRY_V5_MESHLET_FLAGS.widePosition : 0);

    const vByteLen = geometryMeshletVertexBytesV5(lvCount, format, wide);
    const vBuf = new Uint8Array(vByteLen);
    const vView = new DataView(vBuf.buffer);
    const nrmBase = format.normalOffset * lvCount;
    const uv0Base = format.uv0Offset * lvCount;
    const zBase = format.positionZOffset * lvCount;
    const highBase = geometryPositionHighOffsetV5(lvCount, format);

    for (let i = 0; i < lvCount; i++) {
      const gv = localVertIds[i]!;
      const dx = (qx[i]! - minQx) >>> 0;
      const dy = (qy[i]! - minQy) >>> 0;
      const dz = (qz[i]! - minQz) >>> 0;
      vView.setUint16(i * 4, dx & 0xffff, true);
      vView.setUint16(i * 4 + 2, dy & 0xffff, true);
      vView.setUint16(zBase + i * 2, dz & 0xffff, true);
      if (wide) {
        vView.setUint16(highBase + i * 6, dx >>> 16, true);
        vView.setUint16(highBase + i * 6 + 2, dy >>> 16, true);
        vView.setUint16(highBase + i * 6 + 4, dz >>> 16, true);
      }
      const nx = normals[gv * 3]!;
      const ny = normals[gv * 3 + 1]!;
      const nz = normals[gv * 3 + 2]!;
      vView.setUint32(nrmBase + i * 4, packOctSnorm16x2(nx, ny, nz), true);
      const u = uvs[gv * 2]!;
      const v = uvs[gv * 2 + 1]!;
      vView.setUint32(uv0Base + i * 4, packFloat16x2(u, v), true);
    }

    const bMin: [number, number, number] = [
      Math.fround(minQx * posDequantScale),
      Math.fround(minQy * posDequantScale),
      Math.fround(minQz * posDequantScale)
    ];
    const bMax: [number, number, number] = [
      Math.fround(maxQx * posDequantScale),
      Math.fround(maxQy * posDequantScale),
      Math.fround(maxQz * posDequantScale)
    ];

    meshlets.push({
      vertexCount: lvCount,
      triangleCount: ltCount,
      flags,
      materialId: Math.max(0, materialIndex),
      bboxMin: bMin,
      bboxMax: bMax,
      positionOrigin: [minQx, minQy, minQz],
      triangleBytes: localTris.slice(0, ltCount * 3),
      vertexBytes: vBuf,
      firstSourceTriangle: firstTri
    });

    for (let i = 0; i < lvCount; i++) {
      globalToLocal[localVertIds[i]!] = -1;
    }
    lvCount = 0;
    ltCount = 0;
  };

  for (let t = 0; t < totalTris; t++) {
    const g0 = triangles[t * 3]!;
    const g1 = triangles[t * 3 + 1]!;
    const g2 = triangles[t * 3 + 2]!;
    let addVerts = 0;
    if (globalToLocal[g0]! < 0) addVerts++;
    if (g1 !== g0 && globalToLocal[g1]! < 0) addVerts++;
    if (g2 !== g0 && g2 !== g1 && globalToLocal[g2]! < 0) addVerts++;

    if (ltCount >= 128 || lvCount + addVerts > 128) {
      flush();
      firstTri = t;
    }
    if (ltCount === 0) {
      firstTri = t;
    }
    const mapV = (gv: number): number => {
      let lv = globalToLocal[gv]!;
      if (lv < 0) {
        lv = lvCount++;
        globalToLocal[gv] = lv;
        localVertIds[lv] = gv;
      }
      return lv;
    };
    localTris[ltCount * 3] = mapV(g0);
    localTris[ltCount * 3 + 1] = mapV(g1);
    localTris[ltCount * 3 + 2] = mapV(g2);
    ltCount++;
  }
  flush();
  return meshlets;
}

function packGroupPayload(
  assetIndex: number,
  groupFlags: number,
  meshlets: readonly RawMeshlet[]
): PackedGroup {
  const mCount = meshlets.length;
  const meshletHeaderOffset = 64;
  const triangleDataOffset = Math.ceil((meshletHeaderOffset + mCount * GEOMETRY_V5_MESHLET_HEADER_BYTES) / 4) * 4;
  let totalTriBytes = 0;
  for (const m of meshlets) totalTriBytes += m.triangleBytes.byteLength;
  const vertexDataOffset = Math.ceil((triangleDataOffset + totalTriBytes) / 4) * 4;
  let totalVertBytes = 0;
  for (const m of meshlets) totalVertBytes = Math.ceil((totalVertBytes + m.vertexBytes.byteLength) / 4) * 4;
  const payloadBytes = Math.ceil((vertexDataOffset + totalVertBytes) / 16) * 16;

  const buf = new Uint8Array(payloadBytes);
  const view = new DataView(buf.buffer);

  const gMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const gMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const m of meshlets) {
    for (let a = 0; a < 3; a++) {
      if (m.bboxMin[a]! < gMin[a]!) gMin[a] = m.bboxMin[a]!;
      if (m.bboxMax[a]! > gMax[a]!) gMax[a] = m.bboxMax[a]!;
    }
  }
  const sphere = sphereFromAabb(gMin, gMax);

  // GroupHeaderV4 (64 B)
  view.setFloat32(0, sphere[0], true);
  view.setFloat32(4, sphere[1], true);
  view.setFloat32(8, sphere[2], true);
  view.setFloat32(12, sphere[3], true);
  view.setFloat32(16, gMin[0], true);
  view.setFloat32(20, gMin[1], true);
  view.setFloat32(24, gMin[2], true);
  view.setFloat32(28, gMax[0], true);
  view.setFloat32(32, gMax[1], true);
  view.setFloat32(36, gMax[2], true);
  view.setFloat32(40, ROOT_PARENT_ERROR, true); // parentError (terminal root LOD0 cut)
  view.setUint16(44, mCount, true);
  view.setUint8(46, 0); // lodLevel = 0
  view.setUint8(47, 0); // vertexFormatId = 0
  view.setUint32(48, meshletHeaderOffset, true);
  view.setUint32(52, triangleDataOffset, true);
  view.setUint32(56, vertexDataOffset, true);
  view.setUint32(60, payloadBytes, true);

  let triCursor = triangleDataOffset;
  let vertCursor = vertexDataOffset;
  for (let i = 0; i < mCount; i++) {
    const m = meshlets[i]!;
    encodeMeshletHeaderV5(view, meshletHeaderOffset + i * GEOMETRY_V5_MESHLET_HEADER_BYTES, {
      vertexCount: m.vertexCount,
      triangleCount: m.triangleCount,
      flags: m.flags,
      vertexByteOffset: vertCursor,
      triangleByteOffset: triCursor,
      refineGroupId: OEGPACK_V4_INVALID_ID,
      materialId: m.materialId,
      bboxMin: m.bboxMin,
      bboxMax: m.bboxMax,
      positionOrigin: m.positionOrigin
    });
    buf.set(m.triangleBytes, triCursor);
    triCursor += m.triangleBytes.byteLength;
    buf.set(m.vertexBytes, vertCursor);
    vertCursor = Math.ceil((vertCursor + m.vertexBytes.byteLength) / 4) * 4;
  }

  return {
    assetIndex,
    groupFlags,
    vertexFormatId: 0,
    bboxMin: gMin,
    bboxMax: gMax,
    boundsSphere: sphere,
    meshlets,
    payload: buf,
    pageId: 0,
    offsetInPage: 0
  };
}

function buildAssetHierarchy8Ary(
  groupBegin: number,
  groups: readonly PackedGroup[],
  hierarchyBegin: number
): { readonly nodes: readonly HierarchyNodeSpec[]; readonly rootNodeId: number } {
  // Build bottom-up 8-ary tree, then emit nodes so every internal node's children are contiguous!
  interface TempNode {
    readonly bboxMin: readonly [number, number, number];
    readonly bboxMax: readonly [number, number, number];
    readonly boundsSphere: readonly [number, number, number, number];
    readonly leafGroupId?: number;
    readonly leafMeshletCount?: number;
    readonly children?: readonly TempNode[];
  }

  let level: TempNode[] = groups.map((g, idx) => ({
    bboxMin: g.bboxMin,
    bboxMax: g.bboxMax,
    boundsSphere: g.boundsSphere,
    leafGroupId: groupBegin + idx,
    leafMeshletCount: g.meshlets.length
  }));

  while (level.length > 1) {
    const next: TempNode[] = [];
    for (let i = 0; i < level.length; i += 8) {
      const slice = level.slice(i, Math.min(i + 8, level.length));
      const bMin: [number, number, number] = [Infinity, Infinity, Infinity];
      const bMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (const c of slice) {
        for (let a = 0; a < 3; a++) {
          if (c.bboxMin[a]! < bMin[a]!) bMin[a] = c.bboxMin[a]!;
          if (c.bboxMax[a]! > bMax[a]!) bMax[a] = c.bboxMax[a]!;
        }
      }
      next.push({
        bboxMin: bMin,
        bboxMax: bMax,
        boundsSphere: sphereFromAabb(bMin, bMax),
        children: slice
      });
    }
    level = next;
  }

  const root = level[0]!;
  // BFS layout guarantees each internal node's children occupy a contiguous range [childStart .. childStart+count)
  const ordered: Array<{ node: TempNode; childStart: number }> = [{ node: root, childStart: -1 }];
  for (let idx = 0; idx < ordered.length; idx++) {
    const cur = ordered[idx]!;
    if (cur.node.children) {
      cur.childStart = hierarchyBegin + ordered.length;
      for (const c of cur.node.children) {
        ordered.push({ node: c, childStart: -1 });
      }
    }
  }

  const specs: HierarchyNodeSpec[] = ordered.map((entry) => {
    const n = entry.node;
    let packed: number;
    if (n.leafGroupId !== undefined) {
      packed = (1 | (n.leafGroupId << 1) | (((n.leafMeshletCount! - 1) & 0x7f) << 25)) >>> 0;
    } else {
      const count = n.children!.length;
      packed = (((entry.childStart & 0x07ffffff) << 1) | ((count & 0x0f) << 28)) >>> 0;
    }
    return {
      boundsSphere: n.boundsSphere,
      bboxMin: n.bboxMin,
      bboxMax: n.bboxMax,
      maxParentError: ROOT_PARENT_ERROR,
      packedNodeData: packed
    };
  });

  return { nodes: specs, rootNodeId: hierarchyBegin };
}

/**
 * Unpacks an `OEG10MPK` parsed container's `GEOM551 ` section directly into a production
 * `EEngine` `GeometryProductProviderV1` (`eengine-vg-v5-soa4-query5`), scene instances,
 * lights, cameras, and decoded mesh references.
 */
export async function buildOprcDirectVgProduct(
  container: OprcParsedContainer,
  pakIdentitySource?: Uint8Array
): Promise<OprcDirectVgBuildResult> {
  const t0 = performance.now();
  const textDecoder = new TextDecoder("utf-8", { fatal: true });

  const mustChunk = (tag: string): Uint8Array => {
    const zst = container.geomChunks.get(tag);
    if (!zst) throw new Error(`GEOM551 missing required chunk '${tag}'`);
    return decompressOprcZstd(zst);
  };

  // 1. Decode OP5N scene graph (nodes, world matrices, materials, lights, cameras)
  const rawOp5n = mustChunk("OP5N");
  if (
    rawOp5n[0] !== 0x4f ||
    rawOp5n[1] !== 0x50 ||
    rawOp5n[2] !== 0x35 ||
    rawOp5n[3] !== 0x4e
  ) {
    throw new Error("Expected OP5N scene graph magic");
  }
  const vOp5n = new DataView(rawOp5n.buffer, rawOp5n.byteOffset, rawOp5n.byteLength);
  const nNodes = vOp5n.getUint32(4, true);
  const nMeshes = vOp5n.getUint32(8, true);
  const nM = vOp5n.getUint32(12, true);
  const nT = vOp5n.getUint32(16, true);
  const nR = vOp5n.getUint32(20, true);
  const nS = vOp5n.getUint32(24, true);
  const nL = vOp5n.getUint32(28, true);
  const nC = vOp5n.getUint32(32, true);
  const lJson = vOp5n.getUint32(36, true);

  let pos = 40;
  const parentMap = readI16ArrayLe(rawOp5n, pos, nNodes); pos += nNodes * 2;
  const nodeFlags = rawOp5n.subarray(pos, pos + nNodes); pos += nNodes;
  const meshIds = readI16ArrayLe(rawOp5n, pos, nM); pos += nM * 2;
  const lightIds = readI16ArrayLe(rawOp5n, pos, nL); pos += nL * 2;
  const camIds = readI16ArrayLe(rawOp5n, pos, nC); pos += nC * 2;
  const tArr = readF32ArrayLe(rawOp5n, pos, nT * 3); pos += nT * 12;
  const rArr = readF32ArrayLe(rawOp5n, pos, nR * 4); pos += nR * 16;
  const sArr = readF32ArrayLe(rawOp5n, pos, nS * 3); pos += nS * 12;
  const meshMat = readI16ArrayLe(rawOp5n, pos, nMeshes); pos += nMeshes * 2;
  const metaJson = JSON.parse(textDecoder.decode(rawOp5n.subarray(pos, pos + lJson))) as {
    materials: OprcMaterialMeta[];
    lights: OprcLightMeta[];
    cameras: OprcCameraMeta[];
  };

  const localMats: Float32Array[] = new Array(nNodes);
  const nodeMeshId = new Int32Array(nNodes).fill(-1);
  const nodeLightId = new Int32Array(nNodes).fill(-1);
  const nodeCamId = new Int32Array(nNodes).fill(-1);

  let im = 0, it = 0, ir = 0, isIdx = 0, il = 0, ic = 0;
  for (let i = 0; i < nNodes; i++) {
    const fl = nodeFlags[i]!;
    let tx = 0, ty = 0, tz = 0;
    let qx = 0, qy = 0, qz = 0, qw = 1;
    let sx = 1, sy = 1, sz = 1;
    if (fl & 1) nodeMeshId[i] = meshIds[im++]!;
    if (fl & 2) {
      tx = tArr[it * 3]!; ty = tArr[it * 3 + 1]!; tz = tArr[it * 3 + 2]!;
      it++;
    }
    if (fl & 4) {
      qx = rArr[ir * 4]!; qy = rArr[ir * 4 + 1]!; qz = rArr[ir * 4 + 2]!; qw = rArr[ir * 4 + 3]!;
      ir++;
    }
    if (fl & 8) {
      sx = sArr[isIdx * 3]!; sy = sArr[isIdx * 3 + 1]!; sz = sArr[isIdx * 3 + 2]!;
      isIdx++;
    }
    if (fl & 16) nodeLightId[i] = lightIds[il++]!;
    if (fl & 32) nodeCamId[i] = camIds[ic++]!;
    localMats[i] = composeTrsColumnMajor(tx, ty, tz, qx, qy, qz, qw, sx, sy, sz);
  }

  const worldMats: Array<Float32Array | undefined> = new Array(nNodes);
  const getWorldMat = (idx: number): Float32Array => {
    const existing = worldMats[idx];
    if (existing) return existing;
    const p = parentMap[idx]!;
    const w = p < 0 ? localMats[idx]! : multiplyMat4ColumnMajor(getWorldMat(p), localMats[idx]!);
    worldMats[idx] = w;
    return w;
  };
  for (let i = 0; i < nNodes; i++) getWorldMat(i);

  const instances: VirtualGeometrySceneInstanceV1[] = [];
  const lights: OprcLightPlacement[] = [];
  const cameras: OprcCameraPlacement[] = [];

  for (let i = 0; i < nNodes; i++) {
    const w = worldMats[i]!;
    const mi = nodeMeshId[i]!;
    if (mi >= 0 && mi < nMeshes) {
      const matIdx = Math.max(0, meshMat[mi]!);
      instances.push({
        assetIndex: mi,
        materialIndex: matIdx,
        transform: w
      });
    }
    const li = nodeLightId[i]!;
    if (li >= 0 && li < metaJson.lights.length) {
      lights.push({ nodeIndex: i, lightIndex: li, meta: metaJson.lights[li]!, worldMatrix: w });
    }
    const ci = nodeCamId[i]!;
    if (ci >= 0 && ci < metaJson.cameras.length) {
      cameras.push({ nodeIndex: i, cameraIndex: ci, meta: metaJson.cameras[ci]!, worldMatrix: w });
    }
  }

  // 2. Decode META, TOPO, POS3, CADP, DEDP, UV2D, NRM3, UVIS streams
  const bMeta = mustChunk("META");
  const vMeta = new DataView(bMeta.buffer, bMeta.byteOffset, bMeta.byteLength);
  const metaMeshes = vMeta.getUint32(0, true);
  const nSubs = vMeta.getUint32(4, true);
  if (metaMeshes !== nMeshes) {
    throw new Error(`OP5PAK01 mesh count mismatch (${metaMeshes} vs ${nMeshes})`);
  }
  let mp = 8;
  const meshSubCounts = readU16ArrayLe(bMeta, mp, nMeshes); mp += nMeshes * 2;
  const subOps = bMeta.subarray(mp, mp + nSubs); mp += nSubs;
  const subNrmFlags = bMeta.subarray(mp, mp + nSubs); mp += nSubs;
  const zSubVs = unpackZigzagStream(bMeta, mp); mp = zSubVs.nextOffset;
  const zSubT = unpackZigzagStream(bMeta, mp); mp = zSubT.nextOffset;
  const subVs = zSubVs.values;
  const subT = zSubT.values;
  const nArch = subVs.length;
  const subSteps = readF32ArrayLe(bMeta, mp, nArch); mp += nArch * 4;
  let nOp0 = 0;
  let nUvSubs = 0;
  for (let i = 0; i < nSubs; i++) {
    const op = subOps[i]!;
    if (op === OP_STRIP84) nOp0++;
    if (op === OP_STRIP84 || op === OP_CAD_LATHE || op === OP_CAD_EXTRUDE || op === OP_DEDUP_GEOM) {
      nUvSubs++;
    }
  }
  const subPmins = readF32ArrayLe(bMeta, mp, nOp0 * 3); mp += nOp0 * 12;
  const subUvmins = readF32ArrayLe(bMeta, mp, nUvSubs * 2);

  const bTopo = mustChunk("TOPO");
  const vTopo = new DataView(bTopo.buffer, bTopo.byteOffset, bTopo.byteLength);
  const lOps = vTopo.getUint32(0, true);
  const lTags = vTopo.getUint32(4, true);
  let tp = 8;
  const opcodesAll = bTopo.subarray(tp, tp + lOps); tp += lOps;
  const idxTagsAll = bTopo.subarray(tp, tp + lTags); tp += lTags;
  const zIdxEsc = unpackZigzagStream(bTopo, tp); tp = zIdxEsc.nextOffset;
  const idxEscAll = zIdxEsc.values;
  const nSeamBits = vTopo.getUint32(tp, true); tp += 4;
  const nSeamBytes = (nSeamBits + 7) >>> 3;
  const seamBytesAll = bTopo.subarray(tp, tp + nSeamBytes); tp += nSeamBytes;
  const seamWrefAll = unpackZigzagStream(bTopo, tp).values;

  const bPos = mustChunk("POS3");
  const zDpX = unpackZigzagStream(bPos, 0);
  const zDpY = unpackZigzagStream(bPos, zDpX.nextOffset);
  const zDpZ = unpackZigzagStream(bPos, zDpY.nextOffset);
  const dpXAll = zDpX.values;
  const dpYAll = zDpY.values;
  const dpZAll = zDpZ.values;

  const bCad = mustChunk("CADP");
  const vCad = new DataView(bCad.buffer, bCad.byteOffset, bCad.byteLength);
  const nLathe = vCad.getUint32(0, true);
  const nExtr = vCad.getUint32(4, true);
  let cp = 8;
  const latheFrames = readF32ArrayLe(bCad, cp, nLathe * 9); cp += nLathe * 36;
  const latheKs = readU16ArrayLe(bCad, cp, nLathe); cp += nLathe * 2;
  const zLdz = unpackZigzagStream(bCad, cp); cp = zLdz.nextOffset;
  const zLdr = unpackZigzagStream(bCad, cp); cp = zLdr.nextOffset;
  const zLdring = unpackZigzagStream(bCad, cp); cp = zLdring.nextOffset;
  const zLdang = unpackZigzagStream(bCad, cp); cp = zLdang.nextOffset;
  const extrFrames = readF32ArrayLe(bCad, cp, nExtr * 9); cp += nExtr * 36;
  const extrKMs = readU16ArrayLe(bCad, cp, nExtr * 2); cp += nExtr * 4;
  const zEds = unpackZigzagStream(bCad, cp); cp = zEds.nextOffset;
  const zEdpx = unpackZigzagStream(bCad, cp); cp = zEdpx.nextOffset;
  const zEdpy = unpackZigzagStream(bCad, cp); cp = zEdpy.nextOffset;
  const zEdstat = unpackZigzagStream(bCad, cp); cp = zEdstat.nextOffset;
  const zEdprof = unpackZigzagStream(bCad, cp);

  const bDed = mustChunk("DEDP");
  const vDed = new DataView(bDed.buffer, bDed.byteOffset, bDed.byteLength);
  const nDed = vDed.getUint32(0, true);
  const nMuv = vDed.getUint32(4, true);
  let dpOff = 8;
  const dedProtos = readU32ArrayLe(bDed, dpOff, nDed); dpOff += nDed * 4;
  const dedAs = readF32ArrayLe(bDed, dpOff, nDed * 9); dpOff += nDed * 36;
  const dedTs = readF32ArrayLe(bDed, dpOff, nDed * 3); dpOff += nDed * 12;
  const dedMuvs = readF32ArrayLe(bDed, dpOff, nMuv * 6);

  const bUv = mustChunk("UV2D");
  const zDuvU = unpackZigzagStream(bUv, 0);
  const zDuvV = unpackZigzagStream(bUv, zDuvU.nextOffset);
  const duvUAll = zDuvU.values;
  const duvVAll = zDuvV.values;

  const bNrm = mustChunk("NRM3");
  const vNrm = new DataView(bNrm.buffer, bNrm.byteOffset, bNrm.byteLength);
  const nNrmBits = vNrm.getUint32(0, true);
  const nNrmBytes = (nNrmBits + 7) >>> 3;
  let npOff = 4;
  const nrmOkBytes = bNrm.subarray(npOff, npOff + nNrmBytes); npOff += nNrmBytes;
  const nDoct = vNrm.getUint32(npOff, true); npOff += 4;
  const doctUAll = new Int8Array(bNrm.buffer, bNrm.byteOffset + npOff, nDoct); npOff += nDoct;
  const doctVAll = new Int8Array(bNrm.buffer, bNrm.byteOffset + npOff, nDoct);

  // 3. Reconstruct all 15,412 submeshes
  interface DecodedSubmesh {
    readonly pos: Float32Array;
    readonly uv: Float32Array;
    readonly nrm: Float32Array;
    readonly tris: Int32Array;
    readonly trisSched: Int32Array;
  }

  const arena = new ParallelogramArena();
  const decodedSubs: DecodedSubmesh[] = new Array(nSubs);

  let pArch = 0, pOp0 = 0, pUvSub = 0, pOpcodes = 0;
  let tagPtr = 0, escPtr = 0;
  let pSeamB = 0, pSeamRef = 0, pDp = 0;
  let pLathe = 0, pLatheK = 0, pLatheV = 0;
  let pExtr = 0, pExtrK = 0, pExtrM = 0, pExtrV = 0;
  let pDed = 0, pMuv = 0, pDuv = 0, pNrmB = 0, pDoct = 0;

  const decodeUvStream = (Vs: number, T: number, trisSched: Int32Array, uvMinU: number, uvMinV: number): Float32Array => {
    arena.ensure(Vs, T);
    arena.buildSchedule(Vs, T, trisSched);
    const uvq = arena.qBuf;
    if (Vs > 0) {
      uvq[0] = duvUAll[pDuv]!;
      uvq[1] = duvVAll[pDuv]!;
    }
    for (let v = 1; v < Vs; v++) {
      const m = arena.mode[v]!;
      const a2 = arena.pa[v]! * 2;
      const b2 = arena.pb[v]! * 2;
      const c2 = arena.pc[v]! * 2;
      let pu: number, pv: number;
      if (m === 3) {
        pu = uvq[a2]! + uvq[b2]! - uvq[c2]!;
        pv = uvq[a2 + 1]! + uvq[b2 + 1]! - uvq[c2 + 1]!;
      } else if (m === 2) {
        pu = (uvq[a2]! + uvq[b2]!) >> 1;
        pv = (uvq[a2 + 1]! + uvq[b2 + 1]!) >> 1;
      } else {
        pu = uvq[a2]!;
        pv = uvq[a2 + 1]!;
      }
      uvq[v * 2] = pu + duvUAll[pDuv + v]!;
      uvq[v * 2 + 1] = pv + duvVAll[pDuv + v]!;
    }
    pDuv += Vs;
    const outUv = new Float32Array(Vs * 2);
    const inv2048 = 1 / 2048;
    for (let v = 0; v < Vs; v++) {
      outUv[v * 2] = uvMinU + uvq[v * 2]! * inv2048;
      outUv[v * 2 + 1] = uvMinV + uvq[v * 2 + 1]! * inv2048;
    }
    return outUv;
  };

  const decodeNormalStream = (Vs: number, T: number, recPos: Float32Array, trisFinal: Int32Array, useQ63: boolean): Float32Array => {
    const outNrm = new Float32Array(Vs * 3);
    if (Vs === 0) return outNrm;
    if (T === 0) {
      for (let v = 0; v < Vs; v++) outNrm[v * 3 + 1] = 1;
      pNrmB += Vs;
      return outNrm;
    }
    for (let t = 0; t < T; t++) {
      const i0 = trisFinal[t * 3]! * 3;
      const i1 = trisFinal[t * 3 + 1]! * 3;
      const i2 = trisFinal[t * 3 + 2]! * 3;
      const e1x = recPos[i1]! - recPos[i0]!;
      const e1y = recPos[i1 + 1]! - recPos[i0 + 1]!;
      const e1z = recPos[i1 + 2]! - recPos[i0 + 2]!;
      const e2x = recPos[i2]! - recPos[i0]!;
      const e2y = recPos[i2 + 1]! - recPos[i0 + 1]!;
      const e2z = recPos[i2 + 2]! - recPos[i0 + 2]!;
      let cx = e1y * e2z - e1z * e2y;
      let cy = e1z * e2x - e1x * e2z;
      let cz = e1x * e2y - e1y * e2x;
      const fl = Math.max(1e-8, Math.hypot(cx, cy, cz));
      cx /= fl; cy /= fl; cz /= fl;
      outNrm[i0] = outNrm[i0]! + cx; outNrm[i0 + 1] = outNrm[i0 + 1]! + cy; outNrm[i0 + 2] = outNrm[i0 + 2]! + cz;
      outNrm[i1] = outNrm[i1]! + cx; outNrm[i1 + 1] = outNrm[i1 + 1]! + cy; outNrm[i1 + 2] = outNrm[i1 + 2]! + cz;
      outNrm[i2] = outNrm[i2]! + cx; outNrm[i2 + 1] = outNrm[i2 + 1]! + cy; outNrm[i2 + 2] = outNrm[i2 + 2]! + cz;
    }
    const Q = useQ63 ? 63 : 31;
    for (let v = 0; v < Vs; v++) {
      let nx = outNrm[v * 3]!;
      let ny = outNrm[v * 3 + 1]!;
      let nz = outNrm[v * 3 + 2]!;
      const sl = Math.hypot(nx, ny, nz);
      if (sl > 1e-7) {
        nx /= sl; ny /= sl; nz /= sl;
      } else {
        nx = 0; ny = 1; nz = 0;
      }
      const ok = getBitMsb(nrmOkBytes, pNrmB + v);
      if (ok === 0) {
        const [qu, qv] = octEncodeInt(nx, ny, nz, Q);
        const du = doctUAll[pDoct]!;
        const dv = doctVAll[pDoct]!;
        pDoct++;
        octDecodeInt(qu + du, qv + dv, Q, outNrm, v * 3);
      } else {
        outNrm[v * 3] = nx;
        outNrm[v * 3 + 1] = ny;
        outNrm[v * 3 + 2] = nz;
      }
    }
    pNrmB += Vs;
    return outNrm;
  };

  for (let sid = 0; sid < nSubs; sid++) {
    const op = subOps[sid]!;
    const nfl = subNrmFlags[sid]!;
    const useQ63 = (nfl & 1) !== 0;
    const nrmReuse = ((nfl >>> 1) & 1) !== 0;
    const flipW = ((nfl >>> 2) & 1) !== 0;

    if (op === OP_DEDUP_FULL || op === OP_DEDUP_GEOM) {
      const protoId = dedProtos[pDed]!;
      const aOff = pDed * 9;
      const tOff = pDed * 3;
      pDed++;
      const P = decodedSubs[protoId]!;
      const Vs = P.pos.length / 3;
      const T = P.trisSched.length / 3;

      const recPos = new Float32Array(Vs * 3);
      const a00 = dedAs[aOff]!, a01 = dedAs[aOff + 1]!, a02 = dedAs[aOff + 2]!;
      const a10 = dedAs[aOff + 3]!, a11 = dedAs[aOff + 4]!, a12 = dedAs[aOff + 5]!;
      const a20 = dedAs[aOff + 6]!, a21 = dedAs[aOff + 7]!, a22 = dedAs[aOff + 8]!;
      const tx = dedTs[tOff]!, ty = dedTs[tOff + 1]!, tz = dedTs[tOff + 2]!;
      for (let v = 0; v < Vs; v++) {
        const px = P.pos[v * 3]!, py = P.pos[v * 3 + 1]!, pz = P.pos[v * 3 + 2]!;
        recPos[v * 3] = px * a00 + py * a10 + pz * a20 + tx;
        recPos[v * 3 + 1] = px * a01 + py * a11 + pz * a21 + ty;
        recPos[v * 3 + 2] = px * a02 + py * a12 + pz * a22 + tz;
      }

      let trisFinal: Int32Array;
      if (flipW) {
        trisFinal = new Int32Array(T * 3);
        for (let t = 0; t < T; t++) {
          trisFinal[t * 3] = P.trisSched[t * 3]!;
          trisFinal[t * 3 + 1] = P.trisSched[t * 3 + 2]!;
          trisFinal[t * 3 + 2] = P.trisSched[t * 3 + 1]!;
        }
      } else {
        trisFinal = P.trisSched;
      }

      let recUv: Float32Array;
      if (op === OP_DEDUP_FULL) {
        const mOff = pMuv * 6;
        pMuv++;
        const m00 = dedMuvs[mOff]!, m01 = dedMuvs[mOff + 1]!;
        const m10 = dedMuvs[mOff + 2]!, m11 = dedMuvs[mOff + 3]!;
        const m20 = dedMuvs[mOff + 4]!, m21 = dedMuvs[mOff + 5]!;
        recUv = new Float32Array(Vs * 2);
        for (let v = 0; v < Vs; v++) {
          const u = P.uv[v * 2]!, w = P.uv[v * 2 + 1]!;
          recUv[v * 2] = u * m00 + w * m10 + m20;
          recUv[v * 2 + 1] = u * m01 + w * m11 + m21;
        }
      } else {
        const uMin = subUvmins[pUvSub * 2]!;
        const vMin = subUvmins[pUvSub * 2 + 1]!;
        pUvSub++;
        recUv = decodeUvStream(Vs, T, P.trisSched, uMin, vMin);
      }

      let recNrm: Float32Array;
      if (nrmReuse) {
        const invT = invertTranspose3x3(dedAs, aOff, flipW);
        recNrm = new Float32Array(Vs * 3);
        for (let v = 0; v < Vs; v++) {
          const nx = P.nrm[v * 3]!, ny = P.nrm[v * 3 + 1]!, nz = P.nrm[v * 3 + 2]!;
          const rx = nx * invT[0]! + ny * invT[3]! + nz * invT[6]!;
          const ry = nx * invT[1]! + ny * invT[4]! + nz * invT[7]!;
          const rz = nx * invT[2]! + ny * invT[5]! + nz * invT[8]!;
          const len = Math.max(1e-7, Math.hypot(rx, ry, rz));
          recNrm[v * 3] = rx / len;
          recNrm[v * 3 + 1] = ry / len;
          recNrm[v * 3 + 2] = rz / len;
        }
      } else {
        recNrm = decodeNormalStream(Vs, T, recPos, trisFinal, useQ63);
      }

      decodedSubs[sid] = {
        pos: recPos,
        uv: recUv,
        nrm: recNrm,
        tris: trisFinal,
        trisSched: P.trisSched
      };
      continue;
    }

    const Vs = subVs[pArch]!;
    const T = subT[pArch]!;
    const stepLocal = subSteps[pArch]!;
    pArch++;

    arena.ensure(Vs, T);
    const trisO = new Int32Array(T * 3);
    let hwm = 0;
    const readV = (): number => {
      const tag = idxTagsAll[tagPtr++]!;
      if (tag === 0) return hwm++;
      if (tag < 254) return hwm - tag;
      return hwm - idxEscAll[escPtr++]!;
    };
    for (let t = 0; t < T; t++) {
      const sop = opcodesAll[pOpcodes + t]!;
      if (sop === 0) {
        trisO[t * 3] = readV();
        trisO[t * 3 + 1] = readV();
        trisO[t * 3 + 2] = readV();
      } else {
        const opm = sop - 1;
        const look = (opm / 3) | 0;
        const e = opm - look * 3;
        const pt3 = (t - 1 - look) * 3;
        const tip = readV();
        trisO[t * 3] = trisO[pt3 + ((e + 1) % 3)]!;
        trisO[t * 3 + 1] = trisO[pt3 + e]!;
        trisO[t * 3 + 2] = tip;
      }
    }
    pOpcodes += T;

    let Vw = 0;
    for (let v = 0; v < Vs; v++) {
      if (getBitMsb(seamBytesAll, pSeamB + v)) {
        arena.wOfS[v] = Vw++;
      } else {
        arena.wOfS[v] = Vw - 1 - seamWrefAll[pSeamRef++]!;
      }
    }
    pSeamB += Vs;

    if (op === OP_CAD_LATHE) {
      const fOff = pLathe * 9;
      const K = latheKs[pLathe]!;
      pLathe++;
      arena.ensure(Math.max(Vs, Vw, K * 2), T);
      const ox = latheFrames[fOff]!, oy = latheFrames[fOff + 1]!, oz = latheFrames[fOff + 2]!;
      const ax = latheFrames[fOff + 3]!, ay = latheFrames[fOff + 4]!, az = latheFrames[fOff + 5]!;
      const ux = latheFrames[fOff + 6]!, uy = latheFrames[fOff + 7]!, uz = latheFrames[fOff + 8]!;
      const vx = ay * uz - az * uy;
      const vy = az * ux - ax * uz;
      const vz = ax * uy - ay * ux;

      const zq = arena.qBuf;
      let cz = 0, cr = 0;
      for (let k = 0; k < K; k++) {
        cz += zLdz.values[pLatheK + k]!;
        cr += zLdr.values[pLatheK + k]!;
        zq[k] = cz;
        zq[K + k] = cr;
      }
      pLatheK += K;

      let cring = 0, cang = 0;
      const k2pi = (2 * Math.PI) / 8192;
      const recW = arena.recW;
      for (let w = 0; w < Vw; w++) {
        cring += zLdring.values[pLatheV + w]!;
        cang += zLdang.values[pLatheV + w]!;
        const th = (cang & 8191) * k2pi;
        const rw = cring < 0 ? 0 : cring >= K ? K - 1 : cring;
        const zf = zq[rw]! * stepLocal;
        const rf = zq[K + rw]! * stepLocal;
        const rc = rf * Math.cos(th);
        const rs = rf * Math.sin(th);
        recW[w * 3] = ox + zf * ax + rc * ux + rs * vx;
        recW[w * 3 + 1] = oy + zf * ay + rc * uy + rs * vy;
        recW[w * 3 + 2] = oz + zf * az + rc * uz + rs * vz;
      }
      pLatheV += Vw;
    } else if (op === OP_CAD_EXTRUDE) {
      const fOff = pExtr * 9;
      const K = extrKMs[pExtr * 2]!;
      const M = extrKMs[pExtr * 2 + 1]!;
      pExtr++;
      arena.ensure(Math.max(Vs, Vw, K + M * 2), T);
      const ox = extrFrames[fOff]!, oy = extrFrames[fOff + 1]!, oz = extrFrames[fOff + 2]!;
      const ax = extrFrames[fOff + 3]!, ay = extrFrames[fOff + 4]!, az = extrFrames[fOff + 5]!;
      const ux = extrFrames[fOff + 6]!, uy = extrFrames[fOff + 7]!, uz = extrFrames[fOff + 8]!;
      const vx = ay * uz - az * uy;
      const vy = az * ux - ax * uz;
      const vz = ax * uy - ay * ux;

      const sq = arena.qBuf;
      let cs = 0, cpx = 0, cpy = 0;
      for (let k = 0; k < K; k++) {
        cs += zEds.values[pExtrK + k]!;
        sq[k] = cs;
      }
      pExtrK += K;
      for (let m = 0; m < M; m++) {
        cpx += zEdpx.values[pExtrM + m]!;
        cpy += zEdpy.values[pExtrM + m]!;
        sq[K + m] = cpx;
        sq[K + M + m] = cpy;
      }
      pExtrM += M;

      let cst = 0, cpr = 0;
      const recW = arena.recW;
      for (let w = 0; w < Vw; w++) {
        cst += zEdstat.values[pExtrV + w]!;
        cpr += zEdprof.values[pExtrV + w]!;
        const is0 = cst < 0 ? 0 : cst >= K ? K - 1 : cst;
        const ip0 = cpr < 0 ? 0 : cpr >= M ? M - 1 : cpr;
        const sf = sq[is0]! * stepLocal;
        const xf = sq[K + ip0]! * stepLocal;
        const yf = sq[K + M + ip0]! * stepLocal;
        recW[w * 3] = ox + sf * ax + xf * ux + yf * vx;
        recW[w * 3 + 1] = oy + sf * ay + xf * uy + yf * vy;
        recW[w * 3 + 2] = oz + sf * az + xf * uz + yf * vz;
      }
      pExtrV += Vw;
    } else {
      const pMinX = subPmins[pOp0 * 3]!;
      const pMinY = subPmins[pOp0 * 3 + 1]!;
      const pMinZ = subPmins[pOp0 * 3 + 2]!;
      pOp0++;
      for (let i = 0; i < T * 3; i++) {
        arena.trisW[i] = arena.wOfS[trisO[i]!]!;
      }
      arena.buildSchedule(Vw, T, arena.trisW);
      const q = arena.qBuf;
      if (Vw > 0) {
        q[0] = dpXAll[pDp]!;
        q[1] = dpYAll[pDp]!;
        q[2] = dpZAll[pDp]!;
      }
      for (let w = 1; w < Vw; w++) {
        const m = arena.mode[w]!;
        const a3 = arena.pa[w]! * 3;
        const b3 = arena.pb[w]! * 3;
        const c3 = arena.pc[w]! * 3;
        let px: number, py: number, pz: number;
        if (m === 3) {
          px = q[a3]! + q[b3]! - q[c3]!;
          py = q[a3 + 1]! + q[b3 + 1]! - q[c3 + 1]!;
          pz = q[a3 + 2]! + q[b3 + 2]! - q[c3 + 2]!;
        } else if (m === 2) {
          px = (q[a3]! + q[b3]!) >> 1;
          py = (q[a3 + 1]! + q[b3 + 1]!) >> 1;
          pz = (q[a3 + 2]! + q[b3 + 2]!) >> 1;
        } else {
          px = q[a3]!;
          py = q[a3 + 1]!;
          pz = q[a3 + 2]!;
        }
        q[w * 3] = px + dpXAll[pDp + w]!;
        q[w * 3 + 1] = py + dpYAll[pDp + w]!;
        q[w * 3 + 2] = pz + dpZAll[pDp + w]!;
      }
      pDp += Vw;
      const recW = arena.recW;
      for (let w = 0; w < Vw; w++) {
        recW[w * 3] = pMinX + q[w * 3]! * stepLocal;
        recW[w * 3 + 1] = pMinY + q[w * 3 + 1]! * stepLocal;
        recW[w * 3 + 2] = pMinZ + q[w * 3 + 2]! * stepLocal;
      }
    }

    const recPosS = new Float32Array(Vs * 3);
    for (let v = 0; v < Vs; v++) {
      const w3 = arena.wOfS[v]! * 3;
      recPosS[v * 3] = arena.recW[w3]!;
      recPosS[v * 3 + 1] = arena.recW[w3 + 1]!;
      recPosS[v * 3 + 2] = arena.recW[w3 + 2]!;
    }

    const uMin = subUvmins[pUvSub * 2]!;
    const vMin = subUvmins[pUvSub * 2 + 1]!;
    pUvSub++;
    const recUvS = decodeUvStream(Vs, T, trisO, uMin, vMin);
    const recNrmS = decodeNormalStream(Vs, T, recPosS, trisO, useQ63);

    decodedSubs[sid] = {
      pos: recPosS,
      uv: recUvS,
      nrm: recNrmS,
      tris: trisO,
      trisSched: trisO
    };
  }

  // 4. Assemble 551 meshes + UVIS island permutations
  const uvIslPerms = new Map<number, Int32Array>();
  if (container.geomChunks.has("UVIS")) {
    const bUvis = mustChunk("UVIS");
    const vUvis = new DataView(bUvis.buffer, bUvis.byteOffset, bUvis.byteLength);
    const nUe = vUvis.getUint32(0, true);
    let upI = 4;
    for (let u = 0; u < nUe; u++) {
      const miU = vUvis.getUint16(upI, true);
      const pLen = vUvis.getUint16(upI + 2, true);
      upI += 4;
      const perm = new Int32Array(pLen);
      for (let k = 0; k < pLen; k++) perm[k] = bUvis[upI + k]!;
      upI += pLen;
      uvIslPerms.set(miU, perm);
    }
  }

  const meshes: OprcDecodedMesh[] = new Array(nMeshes);
  let subPtr = 0;
  let totalSourceTriangles = 0;
  for (let mi = 0; mi < nMeshes; mi++) {
    const cnt = meshSubCounts[mi]!;
    const matIdx = Math.max(0, meshMat[mi]!);
    const perm = uvIslPerms.get(mi);
    if (cnt === 1) {
      const s0 = decodedSubs[subPtr]!;
      totalSourceTriangles += s0.tris.length / 3;
      meshes[mi] = {
        meshIndex: mi,
        materialIndex: matIdx,
        positions: s0.pos,
        uvs: s0.uv,
        normals: s0.nrm,
        triangles: s0.tris,
        ...(perm ? { uvIslandPerm: perm } : {})
      };
    } else {
      let totalV = 0;
      let totalT = 0;
      for (let k = 0; k < cnt; k++) {
        const sk = decodedSubs[subPtr + k]!;
        totalV += sk.pos.length / 3;
        totalT += sk.tris.length / 3;
      }
      totalSourceTriangles += totalT;
      const posM = new Float32Array(totalV * 3);
      const uvM = new Float32Array(totalV * 2);
      const nrmM = new Float32Array(totalV * 3);
      const triM = new Int32Array(totalT * 3);
      let vOff = 0;
      let tOff = 0;
      for (let k = 0; k < cnt; k++) {
        const sk = decodedSubs[subPtr + k]!;
        const vLen = sk.pos.length / 3;
        posM.set(sk.pos, vOff * 3);
        uvM.set(sk.uv, vOff * 2);
        nrmM.set(sk.nrm, vOff * 3);
        for (let j = 0; j < sk.tris.length; j++) {
          triM[tOff + j] = sk.tris[j]! + vOff;
        }
        vOff += vLen;
        tOff += sk.tris.length;
      }
      meshes[mi] = {
        meshIndex: mi,
        materialIndex: matIdx,
        positions: posM,
        uvs: uvM,
        normals: nrmM,
        triangles: triM,
        ...(perm ? { uvIslandPerm: perm } : {})
      };
    }
    subPtr += cnt;
  }

  // 4.5. Normalize extreme KHR_mesh_quantization node scales (e.g. 100x cm->m transforms over unit-cube
  // local meshes) into true ~1:1 world meters so CWBVH-8 Moller-Trumbore det precision, local AABB padding,
  // GiSceneQuery, VSM, and SunShadow operate at physical meter scale (`(M * diag(1/S)) * (S * p) === M * p`).
  const meshScales: number[][] = Array.from({ length: nMeshes }, () => []);
  for (const inst of instances) {
    const m = inst.transform;
    const sx = Math.hypot(m[0]!, m[1]!, m[2]!);
    const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
    const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
    const s = (sx + sy + sz) / 3;
    if (Number.isFinite(s) && s > 1e-4) {
      meshScales[inst.assetIndex]!.push(s);
    }
  }
  const meshBakeScale = new Float32Array(nMeshes).fill(1);
  for (let mi = 0; mi < nMeshes; mi++) {
    const arr = meshScales[mi]!;
    if (arr.length === 0) continue;
    arr.sort((a, b) => a - b);
    const median = arr[arr.length >>> 1]!;
    if (median > 2.0 || median < 0.5) {
      meshBakeScale[mi] = median;
      const pos = meshes[mi]!.positions;
      for (let i = 0; i < pos.length; i++) {
        pos[i] = pos[i]! * median;
      }
    }
  }
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i]!;
    const s = meshBakeScale[inst.assetIndex]!;
    if (s !== 1) {
      const invS = 1 / s;
      const m = new Float32Array(inst.transform);
      m[0] = m[0]! * invS; m[1] = m[1]! * invS; m[2] = m[2]! * invS;
      m[4] = m[4]! * invS; m[5] = m[5]! * invS; m[6] = m[6]! * invS;
      m[8] = m[8]! * invS; m[9] = m[9]! * invS; m[10] = m[10]! * invS;
      instances[i] = {
        assetIndex: inst.assetIndex,
        materialIndex: inst.materialIndex,
        transform: m
      };
    }
  }

  // 5. Direct-VG: Auto-calibrate positionStepLog2 so world-space step <= 0.125 mm
  let maxInstanceScale = 1;
  for (const inst of instances) {
    const m = inst.transform;
    const sx = Math.hypot(m[0]!, m[1]!, m[2]!);
    const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
    const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
    const sMax = Math.max(sx, sy, sz);
    if (Number.isFinite(sMax) && sMax > maxInstanceScale) maxInstanceScale = sMax;
  }
  let maxLocalAbs = 1e-3;
  for (let mi = 0; mi < nMeshes; mi++) {
    const p = meshes[mi]!.positions;
    for (let i = 0; i < p.length; i++) {
      const a = Math.abs(p[i]!);
      if (a > maxLocalAbs) maxLocalAbs = a;
    }
  }
  const desiredStepLog2 = Math.floor(Math.log2((1 / 8192) / maxInstanceScale));
  const safeMinStepLog2 = Math.max(-28, Math.ceil(Math.log2(maxLocalAbs / 1e8)));
  const effectiveStepLog2 = Math.max(safeMinStepLog2, Math.min(POSITION_STEP_LOG2, desiredStepLog2));
  const vertexFormat = geometryVertexFormatV5(1 | 2 | 8, 0, effectiveStepLog2);
  const vertexFormatsBytes = new Uint8Array(OEGPACK_V4_VERTEX_FORMAT_STRIDE);
  encodeVertexFormatV5(new DataView(vertexFormatsBytes.buffer), 0, vertexFormat);

  const allGroups: PackedGroup[] = [];
  const allHierarchyNodes: HierarchyNodeSpec[] = [];
  const rootNodeIdsList: number[] = [];
  const assetGroupRanges: Array<{
    readonly groupBegin: number;
    readonly groupCount: number;
    readonly hierarchyBegin: number;
    readonly hierarchyCount: number;
    readonly rootBegin: number;
    readonly sourceTris: number;
    readonly meshletCount: number;
    readonly bboxMin: readonly [number, number, number];
    readonly bboxMax: readonly [number, number, number];
    readonly boundsSphere: readonly [number, number, number, number];
  }> = new Array(nMeshes);

  let totalMeshlets = 0;
  for (let mi = 0; mi < nMeshes; mi++) {
    const mesh = meshes[mi]!;
    const matMeta = metaJson.materials[mesh.materialIndex];
    const alphaMode = matMeta?.alpha_mode ?? "OPAQUE";
    const groupFlags =
      GEOMETRY_V5_GROUP_FLAGS.bootstrap |
      (alphaMode === "MASK"
        ? GEOMETRY_V5_GROUP_FLAGS.mask | GEOMETRY_V5_GROUP_FLAGS.twoSided
        : alphaMode === "BLEND"
          ? GEOMETRY_V5_GROUP_FLAGS.blend | GEOMETRY_V5_GROUP_FLAGS.twoSided
          : GEOMETRY_V5_GROUP_FLAGS.opaque);

    const meshlets = sliceMeshIntoMeshlets(mesh, alphaMode, vertexFormat);
    totalMeshlets += meshlets.length;

    const groupBegin = allGroups.length;
    const assetGroups: PackedGroup[] = [];
    let batch: RawMeshlet[] = [];
    let batchEstBytes = 64;

    for (const ml of meshlets) {
      const mlEst =
        GEOMETRY_V5_MESHLET_HEADER_BYTES + ml.triangleBytes.byteLength + ml.vertexBytes.byteLength + 8;
      if (
        batch.length > 0 &&
        (batch.length >= MAX_MESHLETS_PER_GROUP || batchEstBytes + mlEst > MAX_GROUP_BYTES_TARGET)
      ) {
        const g = packGroupPayload(mi, groupFlags, batch);
        assetGroups.push(g);
        allGroups.push(g);
        batch = [];
        batchEstBytes = 64;
      }
      batch.push(ml);
      batchEstBytes += mlEst;
    }
    if (batch.length > 0) {
      const g = packGroupPayload(mi, groupFlags, batch);
      assetGroups.push(g);
      allGroups.push(g);
    }

    const aMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const aMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const g of assetGroups) {
      for (let a = 0; a < 3; a++) {
        if (g.bboxMin[a]! < aMin[a]!) aMin[a] = g.bboxMin[a]!;
        if (g.bboxMax[a]! > aMax[a]!) aMax[a] = g.bboxMax[a]!;
      }
    }

    const hierarchyBegin = allHierarchyNodes.length;
    const tree = buildAssetHierarchy8Ary(groupBegin, assetGroups, hierarchyBegin);
    for (const hn of tree.nodes) allHierarchyNodes.push(hn);
    const rootBegin = rootNodeIdsList.length;
    rootNodeIdsList.push(tree.rootNodeId);

    assetGroupRanges[mi] = {
      groupBegin,
      groupCount: assetGroups.length,
      hierarchyBegin,
      hierarchyCount: tree.nodes.length,
      rootBegin,
      sourceTris: Math.max(1, mesh.triangles.length / 3),
      meshletCount: meshlets.length,
      bboxMin: aMin,
      bboxMax: aMax,
      boundsSphere: sphereFromAabb(aMin, aMax)
    };
  }

  // Pack contiguous groups into <= 256 KiB pages
  const pageBuffers: Uint8Array[] = [];
  const pageFirstGroup: number[] = [];
  const pageGroupCount: number[] = [];
  let curPageChunks: Uint8Array[] = [];
  let curPageOffset = 0;
  let curFirstGroup = 0;

  const flushPage = (endGroupExclusive: number): void => {
    const count = endGroupExclusive - curFirstGroup;
    if (count <= 0) return;
    const pageBytes = new Uint8Array(curPageOffset);
    let cursor = 0;
    for (const c of curPageChunks) {
      pageBytes.set(c, cursor);
      cursor += c.byteLength;
    }
    pageBuffers.push(pageBytes);
    pageFirstGroup.push(curFirstGroup);
    pageGroupCount.push(count);
    curPageChunks = [];
    curPageOffset = 0;
    curFirstGroup = endGroupExclusive;
  };

  for (let gi = 0; gi < allGroups.length; gi++) {
    const g = allGroups[gi]!;
    if (curPageOffset > 0 && curPageOffset + g.payload.byteLength > OEGPACK_V4_PAGE_BYTES) {
      flushPage(gi);
    }
    g.pageId = pageBuffers.length;
    g.offsetInPage = curPageOffset;
    curPageChunks.push(g.payload);
    curPageOffset += g.payload.byteLength;
  }
  flushPage(allGroups.length);

  const pageCount = pageBuffers.length;
  const groupCount = allGroups.length;

  // 6. Build assetRecords, hierarchyNodes, groupDirectory, pageRecords, bootstrapPageIds, activationPageIds
  const bootstrapPageIdsList: number[] = [];
  const assetRecords = new Uint8Array(nMeshes * OEGPACK_V4_ASSET_STRIDE);
  const vAssets = new DataView(assetRecords.buffer);
  for (let mi = 0; mi < nMeshes; mi++) {
    const r = assetGroupRanges[mi]!;
    const at = mi * OEGPACK_V4_ASSET_STRIDE;
    // 32-byte deterministic assetId
    const idStr = `oprc-bistro-mesh-${mi.toString().padStart(5, "0")}`;
    for (let k = 0; k < Math.min(32, idStr.length); k++) {
      assetRecords[at + k] = idStr.charCodeAt(k);
    }
    const assetPages = new Set<number>();
    for (let gi = r.groupBegin; gi < r.groupBegin + r.groupCount; gi++) {
      assetPages.add(allGroups[gi]!.pageId);
    }
    const bootstrapBegin = bootstrapPageIdsList.length;
    const sortedAssetPages = [...assetPages].sort((a, b) => a - b);
    for (const pid of sortedAssetPages) bootstrapPageIdsList.push(pid);

    vAssets.setFloat32(at + 32, r.boundsSphere[0], true);
    vAssets.setFloat32(at + 36, r.boundsSphere[1], true);
    vAssets.setFloat32(at + 40, r.boundsSphere[2], true);
    vAssets.setFloat32(at + 44, r.boundsSphere[3], true);
    vAssets.setFloat32(at + 48, r.bboxMin[0], true);
    vAssets.setFloat32(at + 52, r.bboxMin[1], true);
    vAssets.setFloat32(at + 56, r.bboxMin[2], true);
    vAssets.setFloat32(at + 60, r.bboxMax[0], true);
    vAssets.setFloat32(at + 64, r.bboxMax[1], true);
    vAssets.setFloat32(at + 68, r.bboxMax[2], true);
    vAssets.setUint32(at + 72, r.rootBegin, true);
    vAssets.setUint32(at + 76, 1, true);
    vAssets.setUint32(at + 80, r.hierarchyBegin, true);
    vAssets.setUint32(at + 84, r.hierarchyCount, true);
    vAssets.setUint32(at + 88, r.groupBegin, true);
    vAssets.setUint32(at + 92, r.groupCount, true);
    vAssets.setUint32(at + 96, bootstrapBegin, true);
    vAssets.setUint32(at + 100, sortedAssetPages.length, true);
    vAssets.setUint32(at + 104, r.sourceTris, true);
    vAssets.setUint32(at + 108, r.meshletCount, true);
    vAssets.setUint32(at + 112, r.meshletCount, true);
    vAssets.setUint32(at + 116, 0, true);
  }

  const hierarchyNodes = new Uint8Array(allHierarchyNodes.length * OEGPACK_V4_HIERARCHY_STRIDE);
  const vHier = new DataView(hierarchyNodes.buffer);
  for (let i = 0; i < allHierarchyNodes.length; i++) {
    const hn = allHierarchyNodes[i]!;
    const at = i * OEGPACK_V4_HIERARCHY_STRIDE;
    vHier.setFloat32(at, hn.boundsSphere[0], true);
    vHier.setFloat32(at + 4, hn.boundsSphere[1], true);
    vHier.setFloat32(at + 8, hn.boundsSphere[2], true);
    vHier.setFloat32(at + 12, hn.boundsSphere[3], true);
    vHier.setFloat32(at + 16, hn.bboxMin[0], true);
    vHier.setFloat32(at + 20, hn.bboxMin[1], true);
    vHier.setFloat32(at + 24, hn.bboxMin[2], true);
    vHier.setFloat32(at + 28, hn.bboxMax[0], true);
    vHier.setFloat32(at + 32, hn.bboxMax[1], true);
    vHier.setFloat32(at + 36, hn.bboxMax[2], true);
    vHier.setFloat32(at + 40, hn.maxParentError, true);
    vHier.setUint32(at + 44, hn.packedNodeData, true);
  }

  const groupDirectory = new Uint8Array(groupCount * OEGPACK_V4_GROUP_DIRECTORY_STRIDE);
  const vGroupDir = new DataView(groupDirectory.buffer);
  for (let gi = 0; gi < groupCount; gi++) {
    const g = allGroups[gi]!;
    const at = gi * OEGPACK_V4_GROUP_DIRECTORY_STRIDE;
    vGroupDir.setUint32(at, g.pageId, true);
    vGroupDir.setUint32(at + 4, g.offsetInPage, true);
    vGroupDir.setUint32(at + 8, g.payload.byteLength, true);
    vGroupDir.setUint32(at + 12, g.groupFlags, true);
  }

  // Compute identities & page records
  const idSeed = pakIdentitySource
    ? pakIdentitySource.subarray(0, Math.min(pakIdentitySource.byteLength, 65536))
    : new TextEncoder().encode(`oprc-direct-vg-${nMeshes}-${totalMeshlets}-${container.byteLength}`);
  const sourceIdentityHash = sha256BytesSync(idSeed);
  const recipeHash = sha256BytesSync(
    new TextEncoder().encode(`eengine-oprc-direct-vg-v5-soa4-query5-step${effectiveStepLog2}`)
  );
  const productIdInput = new Uint8Array(64);
  productIdInput.set(sourceIdentityHash, 0);
  productIdInput.set(recipeHash, 32);
  const productId = sha256BytesSync(productIdInput);

  const pageRecords = new Uint8Array(pageCount * GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE);
  const vPageRec = new DataView(pageRecords.buffer);
  let totalPageBytes = 0;
  for (let pi = 0; pi < pageCount; pi++) {
    const pBuf = pageBuffers[pi]!;
    totalPageBytes += pBuf.byteLength;
    const at = pi * GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE;
    // Fast deterministic 128-bit digest marker in decodedHash128
    vPageRec.setUint32(at, (0x4f505243 ^ pi) >>> 0, true);
    vPageRec.setUint32(at + 4, pBuf.byteLength, true);
    vPageRec.setUint32(at + 8, pageFirstGroup[pi]!, true);
    vPageRec.setUint32(at + 12, pageGroupCount[pi]!, true);
    vPageRec.setUint32(at + 16, pageFirstGroup[pi]!, true);
    vPageRec.setUint32(at + 20, pageGroupCount[pi]!, true);
    vPageRec.setUint32(at + 24, pBuf.byteLength, true);
    vPageRec.setUint32(at + 28, 0, true);
  }

  // 7. Build OGC5 ControlIndex + OGI5 QueryIndex + OQP5 QueryPages
  const controlGroupsOff = 64;
  const controlClustersOff = controlGroupsOff + groupCount * GEOMETRY_CONTROL_GROUP_BYTES;
  const controlTotalBytes = controlClustersOff + totalMeshlets * GEOMETRY_CONTROL_CLUSTER_BYTES;
  const controlIndex = new Uint8Array(controlTotalBytes);
  const vCtrl = new DataView(controlIndex.buffer);
  vCtrl.setUint32(0, 0x3543474f, true); // "OGC5"
  vCtrl.setUint32(4, 5, true);
  vCtrl.setUint32(8, controlTotalBytes, true);
  vCtrl.setUint32(12, groupCount, true);
  vCtrl.setUint32(16, totalMeshlets, true);
  vCtrl.setUint32(20, controlGroupsOff, true);
  vCtrl.setUint32(24, controlClustersOff, true);

  const queryGroupsOff = GEOMETRY_QUERY_INDEX_HEADER_BYTES;
  const queryClustersOff = queryGroupsOff + groupCount * GEOMETRY_QUERY_GROUP_BYTES;
  const queryPagesOff = queryClustersOff + totalMeshlets * GEOMETRY_QUERY_CLUSTER_BYTES;
  const queryTotalBytes = queryPagesOff + pageCount * GEOMETRY_QUERY_PAGE_DIRECTORY_BYTES;
  const queryIndex = new Uint8Array(queryTotalBytes);
  const vQuery = new DataView(queryIndex.buffer);
  vQuery.setUint32(0, 0x3549474f, true); // "OGI5"
  vQuery.setUint32(4, GEOMETRY_QUERY_VERSION, true);
  vQuery.setUint32(8, GEOMETRY_QUERY_INDEX_HEADER_BYTES, true);
  vQuery.setUint32(12, queryTotalBytes, true);
  queryIndex.set(recipeHash, 16);
  vQuery.setUint32(48, groupCount, true);
  vQuery.setUint32(52, totalMeshlets, true);
  vQuery.setUint32(56, pageCount, true);
  vQuery.setUint32(60, nMeshes, true);
  vQuery.setUint32(64, queryGroupsOff, true);
  vQuery.setUint32(68, queryClustersOff, true);
  vQuery.setUint32(72, queryPagesOff, true);
  vQuery.setUint32(76, 0, true);

  let clusterCursor = 0;
  const clusterFirstSourceTri = new Uint32Array(totalMeshlets);
  for (let gi = 0; gi < groupCount; gi++) {
    const g = allGroups[gi]!;
    const mCount = g.meshlets.length;

    // Control Group (80 B)
    const cAt = controlGroupsOff + gi * GEOMETRY_CONTROL_GROUP_BYTES;
    vCtrl.setUint32(cAt, g.pageId, true);
    vCtrl.setUint32(cAt + 4, g.assetIndex, true);
    vCtrl.setUint32(cAt + 8, clusterCursor, true);
    vCtrl.setUint32(cAt + 12, mCount, true);
    vCtrl.setUint32(cAt + 16, g.vertexFormatId, true);
    vCtrl.setUint32(cAt + 20, 0, true); // lod = 0
    vCtrl.setUint32(cAt + 24, g.groupFlags, true);
    vCtrl.setFloat32(cAt + 28, ROOT_PARENT_ERROR, true); // parentError (must match GroupHeaderV4 for V5 DAG cut)
    vCtrl.setFloat32(cAt + 32, g.boundsSphere[0], true);
    vCtrl.setFloat32(cAt + 36, g.boundsSphere[1], true);
    vCtrl.setFloat32(cAt + 40, g.boundsSphere[2], true);
    vCtrl.setFloat32(cAt + 44, g.boundsSphere[3], true);
    vCtrl.setFloat32(cAt + 48, g.bboxMin[0], true);
    vCtrl.setFloat32(cAt + 52, g.bboxMin[1], true);
    vCtrl.setFloat32(cAt + 56, g.bboxMin[2], true);
    vCtrl.setFloat32(cAt + 60, g.bboxMax[0], true);
    vCtrl.setFloat32(cAt + 64, g.bboxMax[1], true);
    vCtrl.setFloat32(cAt + 68, g.bboxMax[2], true);

    // Query Group (64 B)
    const qAt = queryGroupsOff + gi * GEOMETRY_QUERY_GROUP_BYTES;
    vQuery.setUint32(qAt, g.pageId, true);
    vQuery.setUint32(qAt + 4, g.assetIndex, true);
    vQuery.setUint32(qAt + 8, clusterCursor, true);
    vQuery.setUint32(qAt + 12, mCount, true);
    vQuery.setUint32(qAt + 16, g.vertexFormatId, true);
    vQuery.setUint32(qAt + 20, 0, true); // lod = 0
    vQuery.setUint32(qAt + 24, g.groupFlags, true);
    vQuery.setFloat32(qAt + 28, ROOT_PARENT_ERROR, true);
    vQuery.setFloat32(qAt + 32, g.bboxMin[0], true);
    vQuery.setFloat32(qAt + 36, g.bboxMin[1], true);
    vQuery.setFloat32(qAt + 40, g.bboxMin[2], true);
    vQuery.setFloat32(qAt + 44, g.bboxMax[0], true);
    vQuery.setFloat32(qAt + 48, g.bboxMax[1], true);
    vQuery.setFloat32(qAt + 52, g.bboxMax[2], true);

    for (let li = 0; li < mCount; li++) {
      const ml = g.meshlets[li]!;
      const cid = clusterCursor + li;
      const packedCounts = ((ml.triangleCount & 0xffff) | ((ml.vertexCount & 0xffff) << 16)) >>> 0;
      clusterFirstSourceTri[cid] = ml.firstSourceTriangle;

      const ccAt = controlClustersOff + cid * GEOMETRY_CONTROL_CLUSTER_BYTES;
      vCtrl.setUint32(ccAt, OEGPACK_V4_INVALID_ID, true);
      vCtrl.setUint32(ccAt + 4, packedCounts, true);
      vCtrl.setUint32(ccAt + 8, ml.materialId, true);
      vCtrl.setUint32(ccAt + 12, 64 + li * GEOMETRY_V5_MESHLET_HEADER_BYTES, true);

      const qcAt = queryClustersOff + cid * GEOMETRY_QUERY_CLUSTER_BYTES;
      vQuery.setUint32(qcAt, OEGPACK_V4_INVALID_ID, true);
      vQuery.setUint32(qcAt + 4, packedCounts, true);
    }
    clusterCursor += mCount;
  }

  // Build OQP5 Query Pages (arithmetic sequence mode = 0 => 64 + pageClusterCount * 20 B)
  const queryPageBuffers: Uint8Array[] = new Array(pageCount);
  let pageFirstCluster = 0;
  for (let pi = 0; pi < pageCount; pi++) {
    const fGrp = pageFirstGroup[pi]!;
    const gCnt = pageGroupCount[pi]!;
    let pClusters = 0;
    for (let gi = fGrp; gi < fGrp + gCnt; gi++) {
      pClusters += allGroups[gi]!.meshlets.length;
    }
    const qpLen = 64 + pClusters * 20;
    const qpBuf = new Uint8Array(qpLen);
    const vQp = new DataView(qpBuf.buffer);
    vQp.setUint32(0, 0x3550514f, true); // "OQP5"
    vQp.setUint32(4, GEOMETRY_QUERY_VERSION, true);
    vQp.setUint32(8, pi, true);
    vQp.setUint32(12, pClusters, true);
    vQp.setUint32(16, qpLen, true);
    vQp.setUint32(20, 64, true);
    vQp.setUint32(24, qpLen, true);

    for (let k = 0; k < pClusters; k++) {
      const cid = pageFirstCluster + k;
      const rAt = 64 + k * 20;
      vQp.setUint32(rAt, cid, true);
      vQp.setUint32(rAt + 4, 0, true); // col 0 sequence mode
      vQp.setUint32(rAt + 8, clusterFirstSourceTri[cid]!, true);
      vQp.setUint32(rAt + 12, 0, true); // col 1 sequence mode
      vQp.setUint32(rAt + 16, 0, true);
    }
    pageFirstCluster += pClusters;
    queryPageBuffers[pi] = qpBuf;

    const qpDigest = sha256BytesSync(qpBuf);
    const qpdAt = queryPagesOff + pi * GEOMETRY_QUERY_PAGE_DIRECTORY_BYTES;
    queryIndex.set(qpDigest, qpdAt);
    vQuery.setUint32(qpdAt + 32, qpLen, true);
    vQuery.setUint32(qpdAt + 36, pClusters, true);
  }

  // Finalize OGI5 header SHA-256 ([80..112) zeroed during digest)
  const queryIndexDigest = sha256BytesSync(queryIndex);
  queryIndex.set(queryIndexDigest, 80);

  const activationPageIds = Uint32Array.from({ length: pageCount }, (_, i) => i);

  const descriptor: GeometryProductDescriptorV1 = Object.freeze({
    schemaVersion: GEOMETRY_PRODUCT_SCHEMA_VERSION,
    runtimeProfile: GEOMETRY_PRODUCT_RUNTIME_PROFILE,
    productId,
    revision: 0,
    producerId: "eengine-oprc-direct-vg",
    producerVersion: "1.0.0",
    producerKind: "web-runtime",
    sourceIdentityKind: "content-sha256",
    sourceIdentityHash,
    recipeHash,
    decodedPageBytes: OEGPACK_V4_PAGE_BYTES,
    assetRecords,
    hierarchyNodes,
    groupDirectory,
    controlIndex,
    queryIndex,
    pageRecords,
    vertexFormats: vertexFormatsBytes,
    rootNodeIds: Uint32Array.from(rootNodeIdsList),
    bootstrapPageIds: Uint32Array.from(bootstrapPageIdsList),
    activationPageIds
  });

  const pageHash128s: Array<Uint8Array | undefined> = new Array(pageCount);
  const getPageHash128 = (pi: number): Uint8Array => {
    let h = pageHash128s[pi];
    if (!h) {
      h = sha256BytesSync(pageBuffers[pi]!).subarray(0, 16).slice();
      pageHash128s[pi] = h;
    }
    return h;
  };

  let released = false;
  const makePagePayload = (
    pageId: number,
    purpose: GeometryPageReadPurpose = "query"
  ): GeometryPageProductV1 => {
    if (released) {
      throw new Error("OPRC Direct-VG geometry product revision was released");
    }
    if (!Number.isInteger(pageId) || pageId < 0 || pageId >= pageCount) {
      throw new RangeError(`OPRC geometry pageId ${pageId} out of range 0..${pageCount - 1}`);
    }
    const expected = decodeGeometryProductPageRecordV1(descriptor, pageId);
    const gBuf = pageBuffers[pageId]!;
    const bytes = gBuf.slice().buffer;
    return markPageIntegrityPreverifiedV1(
      Object.freeze({
        productId: descriptor.productId.slice(),
        revision: descriptor.revision,
        pageId,
        decodedHash128: expected.decodedHash128.slice(),
        decodedPageHash128: getPageHash128(pageId).slice(),
        bytes,
        ...(purpose === "render"
          ? {}
          : { queryBytes: queryPageBuffers[pageId]!.slice().buffer })
      })
    );
  };

  const revisionSource: GeometryProductRevisionSourceV1 = Object.freeze({
    descriptor,
    replayable: true as const,
    readPage: async (
      pageId: number,
      signal?: AbortSignal,
      _priority?: 0 | 1 | 2,
      purpose?: GeometryPageReadPurpose
    ) => {
      signal?.throwIfAborted();
      return makePagePayload(pageId, purpose ?? "query");
    },
    readPages: async (
      pageIds: ArrayLike<number>,
      signal?: AbortSignal,
      _priority?: 0 | 1 | 2,
      purpose?: GeometryPageReadPurpose
    ) => {
      signal?.throwIfAborted();
      const out: GeometryPageProductV1[] = new Array(pageIds.length);
      for (let i = 0; i < pageIds.length; i++) {
        out[i] = makePagePayload(pageIds[i]!, purpose ?? "query");
      }
      return out;
    },
    openMeshSdf: async () => null,
    release: () => {
      released = true;
    }
  });

  let yielded = false;
  const provider: GeometryProductProviderV1 = {
    async *revisions(signal?: AbortSignal): AsyncIterable<GeometryProductRevisionSourceV1> {
      signal?.throwIfAborted();
      if (yielded) return;
      yielded = true;
      yield revisionSource;
    }
  };

  const unpackMs = performance.now() - t0;

  return {
    descriptor,
    provider,
    meshes,
    instances,
    materialsMeta: metaJson.materials,
    lights,
    cameras,
    stats: {
      meshCount: nMeshes,
      submeshCount: nSubs,
      sourceTriangleCount: totalSourceTriangles,
      meshletCount: totalMeshlets,
      groupCount,
      pageCount,
      totalPageBytes,
      unpackMs
    }
  };
}
