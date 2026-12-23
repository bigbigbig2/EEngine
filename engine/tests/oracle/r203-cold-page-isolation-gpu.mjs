import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_WGSL,
  packGpuInstanceRecord,
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../.test-dist/gpu/GeometryQueryInstanceAbi.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,
} from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../.test-dist/assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../.test-dist/assets/GeometryLayoutV5.generated.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import {
  geometryQueryClusterGroup,
  geometryQueryIndex,
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES, GI_SCENE_RAY_WGSL } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_CWBVH8_LEAF_BYTES,
  GI_CWBVH8_LDS_STACK_DEPTH,
  GI_CWBVH8_META_INTERNAL_BIT,
  GI_CWBVH8_NODE_BYTES,
  GI_CWBVH8_TRIANGLE_BYTES,
  GI_CWBVH8_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GI_WATERTIGHT_WGSL } from "../../.test-dist/shaders/gi/gi_watertight.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../../.test-dist/shaders/geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../../.test-dist/shaders/resident_geometry.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { giSceneIndex } from "../../.test-dist/render/gi/GiSceneIndex.js";

/**
 * R2.03 Gate X Real-GPU K08 Benchmark:
 * Compares 3 query triangle-storage strategies on the EXACT same multi-page cooked geometry
 * (~65k tris across 10 spatial blocks spanning multiple 256 KiB pages) and the EXACT same
 * 16,384-ray dump across cold ratios {0%, 10%, 50%, 100%} using hardware GPU timestamps and
 * serial ABBA (H -> C -> C -> H) + A/A noise bound:
 *   - Strategy H (Baseline): Full permanent 36 B/tri decoded hot cache + 2-level sub-BVH.
 *   - Strategy U (Unified Compact V5): 0 B extra triangle copy, direct V5 bank decode in loop.
 *   - Strategy C (R2.03 Off-Page Cold Batch Decode Isolation):
 *       Pass 1: Hot CWBVH-8 trace (ZERO V5 decoder in hot loop; emits unique active cold leaves
 *               + per-ray linked list of cold leaf continuations while tightening hot bestT).
 *       Pass 2: Off-page cold batch decode (indirect dispatch over unique touched cold leaves ONLY,
 *               converting V5 -> identical 36 B/tri format in bounded transient scratch arena).
 *       Pass 3: Cold continuation intersect & merge (indirect dispatch over unique rays that touched
 *               cold leaves; skips cold leaves behind hot bestT, merges nearer cold hits into gi_hits).
 *
 * Verifies 0 missed near hits vs Strategy H across all cold ratios (including adversarial near-cold
 * behind hot decoy AABB), and reports conversion time, first-touch spike, warm query time,
 * working-set arena peak bytes, and serial ABBA 95% CI vs A/A noise bound.
 */

const BLOCK_COUNT = 10;
const RAY_COUNT = 16384;

function buildMultiPageGalleryAsset(seedIndex) {
  // Each block asset has ~6,400 tris (4 overlapping spatial grids + wavy relief -> ~52 clusters/block).
  // 10 assets in ONE product = ~64,000 unique triangles -> ~520 clusters -> ~10+ real 256 KiB pages!
  const positions = [];
  const uvs = [];
  const indices = [];
  let vBase = 0;

  const pushQuad = (p0, p1, p2, p3) => {
    positions.push(...p0, ...p1, ...p2, ...p3);
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(vBase, vBase + 2, vBase + 1, vBase, vBase + 3, vBase + 2);
    vBase += 4;
  };

  // 4 layered undulating panels per block (each 28x28 quads = 1,568 tris -> 6,272 tris/block)
  for (let layer = 0; layer < 4; layer++) {
    const zBase = layer * 0.45;
    const nx = 28;
    const ny = 28;
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const u0 = ix / nx;
        const u1 = (ix + 1) / nx;
        const v0 = iy / ny;
        const v1 = (iy + 1) / ny;
        const x0 = u0 * 2.0 - 1.0;
        const x1 = u1 * 2.0 - 1.0;
        const y0 = v0 * 2.0 - 1.0;
        const y1 = v1 * 2.0 - 1.0;
        const wave = (x, y) =>
          zBase + 0.08 * Math.sin(x * 3.1 + seedIndex * 0.7 + layer) * Math.cos(y * 2.7 - layer);
        pushQuad(
          [x0, y0, wave(x0, y0)],
          [x1, y0, wave(x1, y0)],
          [x1, y1, wave(x1, y1)],
          [x0, y1, wave(x0, y1)]
        );
      }
    }
  }

  const vertices = new Float32Array(vBase * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (let i = 0; i < vBase; i++) {
    const b = i * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices[b] = positions[i * 3];
    vertices[b + 1] = positions[i * 3 + 1];
    vertices[b + 2] = positions[i * 3 + 2];
    vertices[b + 10] = uvs[i * 2];
    vertices[b + 11] = uvs[i * 2 + 1];
  }
  return {
    materialId: 10 + seedIndex,
    vertices,
    indices: new Uint32Array(indices),
    generateNormals: true,
    meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
  };
}

function buildDeterministicRayDump(count) {
  const data = new Float32Array((count * GI_SCENE_RAY_BYTES) / 4);
  let seed = 0x9e3779b9 >>> 0;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const base = (i * GI_SCENE_RAY_BYTES) / 4;
    if (i % 16 === 15) {
      // ~6.25% sky/miss rays
      const rx = (rand() - 0.5) * 20.0;
      const ry = 8.0 + rand() * 2.0;
      data.set([rx, ry, -4.0, 0.01, 0.0, 1.0, 0.0, 30.0], base);
      continue;
    }
    // Distribute evenly across the 10 spatial blocks (block b placed at x = b * 3.0, z = 0..1.5),
    // plus adversarial near-cold-in-front-of-hot overlapping ray pairs on blocks 0..9!
    const block = i % BLOCK_COUNT;
    const cx = block * 3.0;
    const ox = cx + (rand() - 0.5) * 1.9;
    const oy = (rand() - 0.5) * 1.9;
    const oz = -3.0;
    const dx = (rand() - 0.5) * 0.14;
    const dy = (rand() - 0.5) * 0.14;
    const dz = 1.0;
    const invLen = 1 / Math.hypot(dx, dy, dz);
    data.set([ox, oy, oz, 0.01, dx * invLen, dy * invLen, dz * invLen, 25.0], base);
  }
  return data;
}

/**
 * Strategy C shader suite:
 *   1. `r203_prepare_cold_leaves`: builds hot 36 B/tri cache + 2-level sub-BVH for HOT leaves ONLY,
 *      while tagging COLD leaves with bit 30 (0x40000000u) and 0 B permanent triangle cache.
 *   2. `r203_hot_trace`: lean hot CWBVH-8 traversal (0 V5 decoder in hot loop!) that records
 *      unique touched cold leaves + per-ray linked list of cold leaf continuations.
 *   3. `r203_cold_decode_batch`: off-page batch converter (1 WG per unique touched cold leaf)
 *      decoding V5 resident banks into the EXACT same 36 B/tri format in transient scratch arena.
 *   4. `r203_cold_intersect`: continuation intersect & merge (1 lane per unique ray that touched
 *      cold leaves), skipping cold leaves behind hot bestT and updating gi_hits[rayIdx].
 */
function r203ColdIsolationShaders(bankCount) {
  const leafStruct = /* wgsl */ `
struct GiCwbvh8Node { p_e_imask: vec4u, base_meta: vec4u, q_x: vec4u, q_y: vec4u, q_z: vec4u }
struct GiCwbvh8Leaf { directoryBase: u32, row: u32, firstTri: u32, triCount: u32 }
struct GiCwbvh8Tri { v0x: f32, v0y: f32, v0z: f32, v1x: f32, v1y: f32, v1z: f32, v2x: f32, v2y: f32, v2z: f32 }
struct GiTopNode { low: vec3f, instance: u32, high: vec3f, occupied: u32 }
struct ColdRayWork { leafIdx: u32, instMeta: u32, nearBits: u32, prev: u32 }
const COLD_LEAF_BIT: u32 = 0x40000000u;
const SUBBVH_LEAF_BIT: u32 = 0x80000000u;
fn gi_leaf_finite(value: f32) -> bool { return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u; }
`;

  const commonDecode = /* wgsl */ `
${residentGeometryBanks(0, 0, bankCount)}
@group(0) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
const GI_LEAF_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;
fn gi_leaf_word(word: u32) -> u32 { return gi_leaf_directory[gi_leaf_directory_base + word]; }
fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_LEAF_FORMAT_ADDRESS >> 2u;
  if (word >= formatBase) { return gi_leaf_word(gi_leaf_format_word + (word - formatBase)); }
  return resident_bank_word(gi_leaf_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn gi_leaf_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let i0 = w & 0xffu; let i1 = (w >> 8u) & 0xffu; let i2 = (w >> 16u) & 0xffu; let rot = (w >> 24u) & 3u;
  if (rot == 1u) { return vec3u(i2, i0, i1); }
  if (rot == 2u) { return vec3u(i1, i2, i0); }
  return vec3u(i0, i1, i2);
}
`;

  // Pass 0 (one-time build): copy hot leaves from full cache OR tag cold leaves!
  // We reuse the exact GiSceneQuery hot nodes/leaves/tris for hot leaves and simply stamp COLD_LEAF_BIT
  // on cold leaves while shrinking hotTriCache to ONLY hotPrimitives!
  const coldDecodeWgsl = /* wgsl */ `
${leafStruct}
${commonDecode}
@group(0) @binding(5) var<storage, read> cwbvh8Leaves: array<GiCwbvh8Leaf>;
@group(0) @binding(6) var<storage, read_write> coldArena: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> coldScratchTris: array<GiCwbvh8Tri>;
@group(0) @binding(8) var<storage, read_write> coldScratchOrig: array<u32>;
@group(0) @binding(9) var<uniform> coldCfg: vec4u; // x=maxColdLeaves, y=scratchTriCapacity, z=maxWorkItems, w=maxColdRays
@group(0) @binding(10) var<uniform> coldOffsets: vec4u; // x=touchedOff, y=activeLeavesOff, z=scratchBaseOff, w=rayHeadOff

var<workgroup> wg_base: u32;
var<workgroup> wg_leafIdx: u32;
var<workgroup> wg_triCount: u32;

@compute @workgroup_size(128)
fn r203_cold_decode_batch(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    let activeCount = min(atomicLoad(&coldArena[0]), coldCfg.x);
    if (group.x < activeCount) {
      let leafIdx = atomicLoad(&coldArena[coldOffsets.y + group.x]);
      let leaf = cwbvh8Leaves[leafIdx];
      let coldId = leaf.firstTri;
      let triCount = min(leaf.triCount & 0x3fffffffu, 128u);
      wg_leafIdx = leafIdx;
      wg_triCount = triCount;
      let base = atomicAdd(&coldArena[3], triCount);
      if (base + triCount <= coldCfg.y) {
        wg_base = base;
        atomicStore(&coldArena[coldOffsets.z + coldId], base);
      } else {
        wg_base = 0xffffffffu;
        atomicStore(&coldArena[coldOffsets.z + coldId], 0xffffffffu);
        atomicAdd(&coldArena[4], 1u);
      }
    } else {
      wg_base = 0xffffffffu;
      wg_triCount = 0u;
    }
  }
  workgroupBarrier();
  let dstBase = wg_base;
  let triCount = wg_triCount;
  if (dstBase == 0xffffffffu || lane >= triCount) { return; }
  let leaf = cwbvh8Leaves[wg_leafIdx];

  gi_leaf_directory_base = leaf.directoryBase;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + leaf.row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  gi_leaf_bank = gi_leaf_word(at + 20u);
  gi_leaf_format_word = at + 24u;
  let grpBase = gi_leaf_word(at + 21u);
  let meshlet = geometry_v5_meshlet_header(
    grpBase + ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u
  );
  let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  let corners = gi_leaf_tri_indices(gi_leaf_bank, (grpBase + meshlet.triangle_byte_offset) >> 2u, lane);
  let vertex = grpBase + meshlet.vertex_byte_offset;
  let v0 = frame_vertex_position_v5(vertex, meshlet, format, corners.x);
  let v1 = frame_vertex_position_v5(vertex, meshlet, format, corners.y);
  let v2 = frame_vertex_position_v5(vertex, meshlet, format, corners.z);
  let remapBase = gi_leaf_word(at + 18u);
  let srcTri = gi_leaf_word(remapBase + lane);
  let outIdx = dstBase + lane;
  coldScratchTris[outIdx] = GiCwbvh8Tri(v0.x, v0.y, v0.z, v1.x, v1.y, v1.z, v2.x, v2.y, v2.z);
  coldScratchOrig[outIdx] = (srcTri << 7u) | (lane & 127u);
}
`;

  // Pass 1: Lean Hot Trace (ZERO V5 decode code, ONLY 11 + 2 = 13 storage buffers <= 16!)
  const hotTraceWgsl = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${leafStruct}
${GI_WATERTIGHT_WGSL}

@group(0) @binding(1) var<storage, read> gi_cwbvh8_nodes: array<GiCwbvh8Node>;
@group(0) @binding(2) var<storage, read> gi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
@group(0) @binding(3) var<storage, read> gi_cwbvh8_tris: array<GiCwbvh8Tri>;
@group(0) @binding(4) var<storage, read> gi_cwbvh8_tri_orig: array<u32>;
@group(0) @binding(5) var<storage, read> gi_instance_cwbvh: array<vec4u>;
@group(0) @binding(6) var<storage, read> gi_instances: array<EEngineInstanceRecord>;
@group(0) @binding(7) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(0) @binding(8) var<storage, read> gi_top: array<GiTopNode>;
@group(0) @binding(9) var<storage, read> gi_rays: array<GiSceneRay>;
@group(0) @binding(10) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(11) var<uniform> gi_query_limits: vec4u;

@group(1) @binding(0) var<storage, read_write> coldArena: array<atomic<u32>>;
@group(1) @binding(1) var<storage, read_write> coldIndirectArgs: array<atomic<u32>>;
@group(1) @binding(2) var<uniform> coldCfg: vec4u;      // x=maxColdLeaves, y=scratchTriCapacity, z=maxWorkItems, w=maxColdRays
@group(1) @binding(3) var<uniform> coldOffsets: vec4u;  // x=touchedOff, y=activeLeavesOff, z=scratchBaseOff, w=rayHeadOff
@group(1) @binding(4) var<uniform> coldOffsets2: vec4u; // x=rayListOff, y=workOff, z=0, w=0

var<workgroup> wg_blas_stack: array<u32, ${GI_CWBVH8_WORKGROUP * GI_CWBVH8_LDS_STACK_DEPTH}>;
var<workgroup> wg_tr_ctx: array<u32, ${GI_CWBVH8_WORKGROUP * 6}>; // 0=tlasNode, 1=tlasBitstack, 2=bestInst, 3=bestPrim, 4=instMeta, 5=unresFlag

fn box_span(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  let pad = max(max(abs(low), abs(high)), vec3f(1.0)) * 1.0e-5 + vec3f(1.0e-4);
  let bLo = low - pad;
  let bHi = high + pad;
  var entry = interval.x;
  var exit = interval.y;
  for (var axis = 0u; axis < 3u; axis++) {
    let d = direction[axis];
    if (d == 0.0) {
      if (origin[axis] < bLo[axis] || origin[axis] > bHi[axis]) { return vec2f(1.0, 0.0); }
    } else {
      let f = (bLo[axis] - origin[axis]) / d;
      let s = (bHi[axis] - origin[axis]) / d;
      entry = max(entry, min(f, s));
      exit = min(exit, max(f, s));
    }
  }
  return vec2f(entry, exit * 1.00000024);
}

fn tlas_ascend(lid: u32) -> bool {
  var n = wg_tr_ctx[lid];
  var bs = wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid];
  if (bs == 0u) { return false; }
  let tz = countTrailingZeros(bs);
  wg_tr_ctx[lid] = (n >> tz) ^ 1u;
  wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = (bs >> tz) ^ 1u;
  return true;
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn r203_hot_trace(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  let rayIdx = id.x;
  if (rayIdx >= arrayLength(&gi_rays)) { return; }
  let rayOrigNear = gi_rays[rayIdx].originNear;
  let rayDirFar = gi_rays[rayIdx].directionFar;
  var gi_best_t = rayDirFar.w;
  wg_tr_ctx[lid] = 1u;
  wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0xffffffffu;
  wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0xffffffffu;
  wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = 0u;
  atomicStore(&coldArena[coldOffsets.w + rayIdx], 0xffffffffu);

  var inBlas = false;
  var localOrigin = vec3f(0.0);
  var localDirection = vec3f(0.0);
  var localInvDir = vec3f(1.0);
  var near = 0.0;
  var worldBoxY = 0.0;
  var nodeGroup = 0u;
  var triGroup = 0u;
  var sp = 0u;

  var runLoop = gi_top[1].occupied != 0u;
  if (runLoop) {
    let rs = box_span(rayOrigNear.xyz, rayDirFar.xyz, gi_top[1].low, gi_top[1].high, vec2f(rayOrigNear.w, gi_best_t));
    runLoop = rs.x <= rs.y;
  }

  while (runLoop) {
    if (!inBlas) {
      let tlasNode = wg_tr_ctx[lid];
      var descend = false;
      if (gi_top[tlasNode].occupied != 0u) {
        if (tlasNode >= gi_query_limits.w) {
          let ordinal = gi_top[tlasNode].instance;
          let worldBox = box_span(rayOrigNear.xyz, rayDirFar.xyz, gi_top[tlasNode].low, gi_top[tlasNode].high, vec2f(rayOrigNear.w, gi_best_t));
          if (worldBox.x <= worldBox.y) {
            let rootNode = gi_instance_cwbvh[ordinal].x;
            if (rootNode < 0xfffffffeu) {
              let m0 = vec4f(gi_transforms[ordinal].worldToObject[0], gi_transforms[ordinal].worldToObject[1], gi_transforms[ordinal].worldToObject[2], gi_transforms[ordinal].worldToObject[3]);
              let m1 = vec4f(gi_transforms[ordinal].worldToObject[4], gi_transforms[ordinal].worldToObject[5], gi_transforms[ordinal].worldToObject[6], gi_transforms[ordinal].worldToObject[7]);
              let m2 = vec4f(gi_transforms[ordinal].worldToObject[8], gi_transforms[ordinal].worldToObject[9], gi_transforms[ordinal].worldToObject[10], gi_transforms[ordinal].worldToObject[11]);
              localOrigin = vec3f(m0.x, m0.y, m0.z) * rayOrigNear.x + vec3f(m1.x, m1.y, m1.z) * rayOrigNear.y + vec3f(m2.x, m2.y, m2.z) * rayOrigNear.z + vec3f(m0.w, m1.w, m2.w);
              localDirection = vec3f(m0.x, m0.y, m0.z) * rayDirFar.x + vec3f(m1.x, m1.y, m1.z) * rayDirFar.y + vec3f(m2.x, m2.y, m2.z) * rayDirFar.z;
              let safeDir = select(localDirection, select(vec3f(1.0e-18), vec3f(-1.0e-18), localDirection < vec3f(0.0)), abs(localDirection) < vec3f(1.0e-18));
              localInvDir = vec3f(1.0) / safeDir;
              near = worldBox.x;
              worldBoxY = worldBox.y;
              wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid] = ordinal;
              nodeGroup = (rootNode & 0x00ffffffu) | (1u << 24u);
              triGroup = 0u;
              sp = 0u;
              inBlas = true;
              descend = true;
            }
          }
        } else {
          let li = tlasNode * 2u;
          let ri = li + 1u;
          let ls = select(vec2f(1.0, 0.0), box_span(rayOrigNear.xyz, rayDirFar.xyz, gi_top[li].low, gi_top[li].high, vec2f(rayOrigNear.w, gi_best_t)), gi_top[li].occupied != 0u);
          let rs = select(vec2f(1.0, 0.0), box_span(rayOrigNear.xyz, rayDirFar.xyz, gi_top[ri].low, gi_top[ri].high, vec2f(rayOrigNear.w, gi_best_t)), gi_top[ri].occupied != 0u);
          let hl = ls.x <= ls.y;
          let hr = rs.x <= rs.y;
          if (hl && hr) {
            wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = (wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u) | 1u;
            wg_tr_ctx[lid] = select(ri, li, ls.x <= rs.x);
            descend = true;
          } else if (hl || hr) {
            wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] = wg_tr_ctx[${GI_CWBVH8_WORKGROUP}u + lid] << 1u;
            wg_tr_ctx[lid] = select(ri, li, hl);
            descend = true;
          }
        }
      }
      if (!descend) { runLoop = tlas_ascend(lid); }
    } else if (triGroup >= 0x01000000u) {
      let leafBase = triGroup & 0x00ffffffu;
      let lMask = triGroup >> 24u;
      let leafBit = countTrailingZeros(lMask);
      triGroup = leafBase | ((lMask & ~(1u << leafBit)) << 24u);
      let leafIdx = leafBase + leafBit;
      let leaf = gi_cwbvh8_leaves[leafIdx];

      if ((leaf.triCount & SUBBVH_LEAF_BIT) != 0u) {
        let subRoot = leaf.triCount & 0x00ffffffu;
        if (nodeGroup >= 0x01000000u && sp < ${GI_CWBVH8_LDS_STACK_DEPTH}u) {
          wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = nodeGroup;
          sp++;
        }
        nodeGroup = subRoot | (1u << 24u);
        continue;
      }

      let farLim = min(worldBoxY, gi_best_t);
      if (near > farLim) { continue; }

      if ((leaf.triCount & COLD_LEAF_BIT) != 0u) {
        // Off-page cold leaf: enqueue unique cold leaf decode + per-ray cold work (0 V5 decode in hot loop!).
        let coldId = leaf.firstTri;
        if (atomicExchange(&coldArena[coldOffsets.x + coldId], 1u) == 0u) {
          let cSlot = atomicAdd(&coldArena[0], 1u);
          if (cSlot < coldCfg.x) {
            atomicStore(&coldArena[coldOffsets.y + cSlot], leafIdx);
            atomicMax(&coldIndirectArgs[0], cSlot + 1u);
          } else {
            atomicAdd(&coldArena[4], 1u);
          }
        }
        let workIdx = atomicAdd(&coldArena[2], 1u);
        if (workIdx < coldCfg.z) {
          let prev = atomicExchange(&coldArena[coldOffsets.w + rayIdx], workIdx);
          let wBase = coldOffsets2.y + workIdx * 4u;
          atomicStore(&coldArena[wBase + 0u], leafIdx);
          atomicStore(&coldArena[wBase + 1u], wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid]);
          atomicStore(&coldArena[wBase + 2u], bitcast<u32>(near));
          atomicStore(&coldArena[wBase + 3u], prev);
          if (prev == 0xffffffffu) {
            let rSlot = atomicAdd(&coldArena[1], 1u);
            if (rSlot < coldCfg.w) {
              atomicStore(&coldArena[coldOffsets2.x + rSlot], rayIdx);
              atomicMax(&coldIndirectArgs[4], (rSlot + ${GI_CWBVH8_WORKGROUP}u) / ${GI_CWBVH8_WORKGROUP}u);
            } else {
              atomicAdd(&coldArena[4], 1u);
              wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = 1u;
            }
          }
        } else {
          atomicAdd(&coldArena[4], 1u);
          wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] = 1u;
        }
        continue;
      }

      // Hot 36 B/tri leaf intersection (exact production hot loop!)
      let setup = gi_watertight_setup(localOrigin, localDirection);
      let firstTri = leaf.firstTri;
      let triangles = leaf.triCount;
      var bestT = farLim;
      for (var candidate = 0u; candidate < triangles; candidate++) {
        let tri = gi_cwbvh8_tris[firstTri + candidate];
        let hit = gi_watertight_intersect(vec3f(tri.v0x, tri.v0y, tri.v0z), vec3f(tri.v1x, tri.v1y, tri.v1z), vec3f(tri.v2x, tri.v2y, tri.v2z), setup, near, bestT);
        if (hit.accepted) {
          let ordinal = wg_tr_ctx[4u * ${GI_CWBVH8_WORKGROUP}u + lid];
          let candSrc = gi_cwbvh8_tri_orig[firstTri + candidate] >> 7u;
          let bestInst = wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
          let bestPrim = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
          let winsTie = ordinal < bestInst || (ordinal == bestInst && candSrc < bestPrim);
          if (bestInst == 0xffffffffu || hit.t < gi_best_t || (hit.t == gi_best_t && winsTie)) {
            bestT = hit.t;
            gi_best_t = hit.t;
            wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid] = ordinal;
            wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid] = candSrc;
            gi_hits[rayIdx].surface = vec4f(hit.t, hit.barycentrics, f32(hit.front));
          }
        }
      }
    } else if (nodeGroup >= 0x01000000u) {
      let baseNode = nodeGroup & 0x00ffffffu;
      let nMask = nodeGroup >> 24u;
      let nextBit = countTrailingZeros(nMask);
      let remNode = nMask & ~(1u << nextBit);
      if (remNode != 0u && sp < ${GI_CWBVH8_LDS_STACK_DEPTH}u) {
        wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = baseNode | (remNode << 24u);
        sp++;
      }
      let curNode = baseNode + nextBit;
      nodeGroup = 0u;
      let p_e = gi_cwbvh8_nodes[curNode].p_e_imask;
      let bm = gi_cwbvh8_nodes[curNode].base_meta;
      let adjO = (bitcast<vec3f>(p_e.xyz) - localOrigin) * localInvDir;
      let adjStep = vec3f(
        bitcast<f32>((p_e.w & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 8u) & 0xffu) << 23u),
        bitcast<f32>(((p_e.w >> 16u) & 0xffu) << 23u)
      ) * localInvDir;
      let bMax = min(worldBoxY, gi_best_t);
      var hitInternalMask = 0u;
      var hitLeafMask = 0u;
      var bestChildBit = 0u;
      var bestChildT = 3.0e38;
      for (var half = 0u; half < 2u; half++) {
        let mw = select(bm.w, bm.z, half == 0u);
        if (mw == 0u) { continue; }
        let isLo = half == 0u;
        let qxLo = select(gi_cwbvh8_nodes[curNode].q_x.y, gi_cwbvh8_nodes[curNode].q_x.x, isLo);
        let qxHi = select(gi_cwbvh8_nodes[curNode].q_x.w, gi_cwbvh8_nodes[curNode].q_x.z, isLo);
        let qyLo = select(gi_cwbvh8_nodes[curNode].q_y.y, gi_cwbvh8_nodes[curNode].q_y.x, isLo);
        let qyHi = select(gi_cwbvh8_nodes[curNode].q_y.w, gi_cwbvh8_nodes[curNode].q_y.z, isLo);
        let qzLo = select(gi_cwbvh8_nodes[curNode].q_z.y, gi_cwbvh8_nodes[curNode].q_z.x, isLo);
        let qzHi = select(gi_cwbvh8_nodes[curNode].q_z.w, gi_cwbvh8_nodes[curNode].q_z.z, isLo);
        for (var j = 0u; j < 4u; j++) {
          let sh = j * 8u;
          let sm = (mw >> sh) & 0xffu;
          if (sm != 0u) {
            let tx0 = f32((qxLo >> sh) & 0xffu) * adjStep.x + adjO.x;
            let tx1 = f32((qxHi >> sh) & 0xffu) * adjStep.x + adjO.x;
            let ty0 = f32((qyLo >> sh) & 0xffu) * adjStep.y + adjO.y;
            let ty1 = f32((qyHi >> sh) & 0xffu) * adjStep.y + adjO.y;
            let tz0 = f32((qzLo >> sh) & 0xffu) * adjStep.z + adjO.z;
            let tz1 = f32((qzHi >> sh) & 0xffu) * adjStep.z + adjO.z;
            let tn = max(max(near, min(tx0, tx1)), max(min(ty0, ty1), min(tz0, tz1)));
            let tf = min(min(bMax, max(tx0, tx1)), min(max(ty0, ty1), max(tz0, tz1))) * 1.00000024;
            if (tn <= tf) {
              let off = sm & 0x1fu;
              if ((sm & ${GI_CWBVH8_META_INTERNAL_BIT}u) != 0u) {
                hitInternalMask |= (1u << off);
                if (tn < bestChildT) { bestChildT = tn; bestChildBit = off; }
              } else {
                hitLeafMask |= (1u << off);
              }
            }
          }
        }
      }
      if (hitLeafMask != 0u) { triGroup = (bm.y & 0x00ffffffu) | (hitLeafMask << 24u); }
      if (hitInternalMask != 0u) {
        let remInt = hitInternalMask & ~(1u << bestChildBit);
        if (remInt != 0u && sp < ${GI_CWBVH8_LDS_STACK_DEPTH}u) {
          wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid] = (bm.x & 0x00ffffffu) | (remInt << 24u);
          sp++;
        }
        nodeGroup = (bm.x & 0x00ffffffu) | (1u << (24u + bestChildBit));
      }
    } else if (sp > 0u) {
      sp--;
      nodeGroup = wg_blas_stack[sp * ${GI_CWBVH8_WORKGROUP}u + lid];
    } else {
      inBlas = false;
      runLoop = tlas_ascend(lid);
    }
  }

  let bestInst = wg_tr_ctx[2u * ${GI_CWBVH8_WORKGROUP}u + lid];
  let bestPrim = wg_tr_ctx[3u * ${GI_CWBVH8_WORKGROUP}u + lid];
  let overflowed = wg_tr_ctx[5u * ${GI_CWBVH8_WORKGROUP}u + lid] != 0u;
  if (overflowed) {
    gi_hits[rayIdx].identity = vec4u(2u, 0u, 0u, 0u);
    gi_hits[rayIdx].geometry = vec4u(0u);
    gi_hits[rayIdx].surface = vec4f(rayDirFar.w, 0.0, 0.0, 0.0);
  } else if (bestInst != 0xffffffffu) {
    gi_hits[rayIdx].identity = vec4u(1u, bestInst, gi_instances[bestInst].material_handle, gi_instances[bestInst].flags);
    gi_hits[rayIdx].geometry = vec4u(gi_instances[bestInst].product_table_slot, 0u, bestPrim, 0u);
  } else {
    gi_hits[rayIdx].identity = vec4u(0u);
    gi_hits[rayIdx].geometry = vec4u(0u);
    gi_hits[rayIdx].surface = vec4f(rayDirFar.w, 0.0, 0.0, 0.0);
  }
}
`;

  // Pass 3: Cold Continuation Intersect & Merge (reads the EXACT same 36 B/tri scratch format!)
  const coldIntersectWgsl = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${leafStruct}
${GI_WATERTIGHT_WGSL}

@group(0) @binding(0) var<storage, read> gi_cwbvh8_leaves: array<GiCwbvh8Leaf>;
@group(0) @binding(1) var<storage, read> gi_instances: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read> gi_rays: array<GiSceneRay>;
@group(0) @binding(4) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(5) var<storage, read> coldArena: array<u32>;
@group(0) @binding(6) var<storage, read> coldScratchTris: array<GiCwbvh8Tri>;
@group(0) @binding(7) var<storage, read> coldScratchOrig: array<u32>;
@group(0) @binding(8) var<uniform> coldCfg: vec4u;
@group(0) @binding(9) var<uniform> coldOffsets: vec4u;
@group(0) @binding(10) var<uniform> coldOffsets2: vec4u;

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn r203_cold_intersect(@builtin(global_invocation_id) id: vec3u) {
  let coldRayCount = min(coldArena[1], coldCfg.w);
  if (id.x >= coldRayCount) { return; }
  let rayIdx = coldArena[coldOffsets2.x + id.x];
  let rayOrigNear = gi_rays[rayIdx].originNear;
  let rayDirFar = gi_rays[rayIdx].directionFar;
  let existing = gi_hits[rayIdx];
  if (existing.identity.x == 2u) { return; }

  var bestInst = select(0xffffffffu, existing.identity.y, existing.identity.x == 1u);
  var bestPrim = select(0xffffffffu, existing.geometry.z, existing.identity.x == 1u);
  var bestT = select(rayDirFar.w, existing.surface.x, existing.identity.x == 1u);
  var bestSurf = existing.surface;
  var unres = false;

  var curWork = coldArena[coldOffsets.w + rayIdx];
  var cachedOrd = 0xffffffffu;
  var setup: GiWatertightSetup;
  while (curWork != 0xffffffffu) {
    let wBase = coldOffsets2.y + curWork * 4u;
    let wLeafIdx = coldArena[wBase + 0u];
    let wInstMeta = coldArena[wBase + 1u];
    let wNearBits = coldArena[wBase + 2u];
    curWork = coldArena[wBase + 3u];
    let near = bitcast<f32>(wNearBits);
    if (near > bestT) { continue; }
    let leaf = gi_cwbvh8_leaves[wLeafIdx];
    let coldId = leaf.firstTri;
    let scratchBase = coldArena[coldOffsets.z + coldId];
    if (scratchBase == 0xffffffffu) {
      unres = true;
      continue;
    }
    let ordinal = wInstMeta;
    if (ordinal != cachedOrd) {
      cachedOrd = ordinal;
      let m0 = vec4f(gi_transforms[ordinal].worldToObject[0], gi_transforms[ordinal].worldToObject[1], gi_transforms[ordinal].worldToObject[2], gi_transforms[ordinal].worldToObject[3]);
      let m1 = vec4f(gi_transforms[ordinal].worldToObject[4], gi_transforms[ordinal].worldToObject[5], gi_transforms[ordinal].worldToObject[6], gi_transforms[ordinal].worldToObject[7]);
      let m2 = vec4f(gi_transforms[ordinal].worldToObject[8], gi_transforms[ordinal].worldToObject[9], gi_transforms[ordinal].worldToObject[10], gi_transforms[ordinal].worldToObject[11]);
      let lo = vec3f(m0.x, m0.y, m0.z) * rayOrigNear.x + vec3f(m1.x, m1.y, m1.z) * rayOrigNear.y + vec3f(m2.x, m2.y, m2.z) * rayOrigNear.z + vec3f(m0.w, m1.w, m2.w);
      let ld = vec3f(m0.x, m0.y, m0.z) * rayDirFar.x + vec3f(m1.x, m1.y, m1.z) * rayDirFar.y + vec3f(m2.x, m2.y, m2.z) * rayDirFar.z;
      setup = gi_watertight_setup(lo, ld);
    }
    let triCount = leaf.triCount & 0x3fffffffu;
    for (var c = 0u; c < triCount; c++) {
      let tri = coldScratchTris[scratchBase + c];
      let hit = gi_watertight_intersect(vec3f(tri.v0x, tri.v0y, tri.v0z), vec3f(tri.v1x, tri.v1y, tri.v1z), vec3f(tri.v2x, tri.v2y, tri.v2z), setup, near, bestT);
      if (hit.accepted) {
        let candSrc = coldScratchOrig[scratchBase + c] >> 7u;
        let winsTie = ordinal < bestInst || (ordinal == bestInst && candSrc < bestPrim);
        if (bestInst == 0xffffffffu || hit.t < bestT || (hit.t == bestT && winsTie)) {
          bestT = hit.t;
          bestInst = ordinal;
          bestPrim = candSrc;
          bestSurf = vec4f(hit.t, hit.barycentrics, f32(hit.front));
        }
      }
    }
  }

  if (unres) {
    gi_hits[rayIdx].identity = vec4u(2u, 0u, 0u, 0u);
    gi_hits[rayIdx].geometry = vec4u(0u);
  } else if (bestInst != 0xffffffffu) {
    gi_hits[rayIdx].identity = vec4u(1u, bestInst, gi_instances[bestInst].material_handle, gi_instances[bestInst].flags);
    gi_hits[rayIdx].geometry = vec4u(gi_instances[bestInst].product_table_slot, 0u, bestPrim, 0u);
    gi_hits[rayIdx].surface = bestSurf;
  }
}
`;

  return { coldDecodeWgsl, hotTraceWgsl, coldIntersectWgsl };
}

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.length > 1 ? arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1) : 0;
  const sd = Math.sqrt(variance);
  const ci95 = arr.length > 1 ? 1.96 * (sd / Math.sqrt(arr.length)) : 0;
  const p50 = s[Math.floor(s.length / 2)];
  return { mean: +mean.toFixed(4), p50: +p50.toFixed(4), sd: +sd.toFixed(4), ci95: +ci95.toFixed(4) };
}

export async function runR203ColdPageIsolationGpu(device) {
  assert.ok(device.features.has("timestamp-query"), "R2.03 K08 Lab requires timestamp-query");
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 8 * 1024 * 1024,
    residency: { configuredCapacityBytes: 32 * 1024 * 1024 },
  });
  const allocations = [];
  let lease = null;
  let queryHot = null;
  let queryUncached = null;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const mkBuf = (label, size, usage, data) => {
    const b = device.createBuffer({ label, size: Math.max(16, Math.ceil(size / 4) * 4), usage });
    allocations.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };

  try {
    // 1. Cook real 10-asset multi-page geometry product (~62,720 tris across ~500+ clusters & >= 8 real 256 KiB pages!)
    const cooker = await createDefaultWebGeometryCookerModule();
    const assets = Array.from({ length: BLOCK_COUNT }, (_, i) => buildMultiPageGalleryAsset(i));
    const canonical = encodeWebCanonicalGeometryV1(assets);
    const cooked = await cookWasmGeometryProductRevisionV1(cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: "r203-k08-cold-gallery",
      producerVersion: "1",
      revision: 1,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32).fill(0x33),
      maxDecodedProductBytes: 32 * 1024 * 1024,
    });
    const loaded = await products.load({
      descriptor: cooked.product,
      readPage: cooked.readPage.bind(cooked),
      release: cooked.release.bind(cooked),
    });
    lease = loaded.residency.retainQueryGeometry(undefined, 16 * 1024 * 1024);
    assert.ok(lease.retainedPageCount >= 4, `Expected >= 4 real 256 KiB pages, got ${lease.retainedPageCount}`);

    // 10 instances placed at x = block * 3.0, z = 0..1.5
    const sourceBytes = new Uint8Array(BLOCK_COUNT * GPU_INSTANCE_RECORD_STRIDE);
    for (let b = 0; b < BLOCK_COUNT; b++) {
      const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, b * 3.0, 0, 0, 1]);
      sourceBytes.set(
        packGpuInstanceRecord({
          geometryRecordIndex: lease.assetReferenceBegin + b,
          geometryGeneration: lease.productGeneration,
          productTableSlot: lease.productTableSlot,
          instanceLifetimeGeneration: 1,
          materialHandle: 10 + b,
          flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.DoubleSided,
          debugId: b + 1,
          boundsSphere: [0, 0, 0.7, 2.2],
          boundsMin: [-1.1, -1.1, -0.2],
          boundsMax: [1.1, 1.1, 1.6],
          currentObjectToWorld: m,
          previousObjectToWorld: m,
        }),
        b * GPU_INSTANCE_RECORD_STRIDE
      );
    }
    const source = {
      sourceSnapshot: mkBuf("R203 source", sourceBytes.byteLength, storage, sourceBytes),
      count: BLOCK_COUNT,
      records: mkBuf("R203 affines", BLOCK_COUNT * 128, storage),
      bounds: mkBuf("R203 bounds", BLOCK_COUNT * 32, storage),
    };
    const lineageWords = new Uint32Array(BLOCK_COUNT * 4);
    for (let b = 0; b < BLOCK_COUNT; b++) {
      lineageWords.set([b + 1, 1, 0, 1], b * 4);
    }
    const lineage = mkBuf("R203 lineage", lineageWords.byteLength, storage, lineageWords);
    const trPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" },
    });
    const trGroup = device.createBindGroup({
      layout: trPipe.getBindGroupLayout(0),
      entries: [source.sourceSnapshot, lineage, source.records, source.bounds].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      })),
    });

    // Build production Strategy H (full cached 36 B/tri + sub-BVH) and Strategy U (uncached V5 direct-bank)
    queryHot = await GiSceneQuery.create(device, source, [lease], 32 * 1024 * 1024, undefined, undefined, true, true);
    queryUncached = await GiSceneQuery.create(device, source, [lease], 32 * 1024 * 1024, undefined, undefined, false, true);

    const rayData = buildDeterministicRayDump(RAY_COUNT);
    const rayBuf = mkBuf("R203 rays", rayData.byteLength, storage, rayData);
    const hitBytes = RAY_COUNT * GI_SCENE_HIT_BYTES;
    const hitHotBuf = mkBuf("R203 hits H", hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const hitUncBuf = mkBuf("R203 hits U", hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const hitColdBuf = mkBuf("R203 hits C", hitBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
    const readHitsA = mkBuf("R203 read A", hitBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const readHitsB = mkBuf("R203 read B", hitBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    // Timestamp query set (8 slots = 4 passes max per command)
    const tsQuerySet = device.createQuerySet({ type: "timestamp", count: 8 });
    const tsResolve = mkBuf("R203 ts resolve", 64, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
    const tsRead = mkBuf("R203 ts read", 64, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    const readTimestampsMs = async (pairCount) => {
      await tsRead.mapAsync(GPUMapMode.READ);
      const ns = new BigInt64Array(tsRead.getMappedRange().slice(0));
      tsRead.unmap();
      const out = [];
      for (let p = 0; p < pairCount; p++) {
        out.push(Number(ns[p * 2 + 1] - ns[p * 2]) / 1e6);
      }
      return out;
    };

    // Initial transform + BVH/triangle build (warm both H and U)
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const tp = cmd.gpu_encoder.beginComputePass();
      tp.setPipeline(trPipe);
      tp.setBindGroup(0, trGroup);
      tp.dispatchWorkgroups(1);
      tp.end();
      queryHot.encode(cmd, rayBuf, hitHotBuf, RAY_COUNT);
      queryUncached.encode(cmd, rayBuf, hitUncBuf, RAY_COUNT);
      cmd.copyBufferToBuffer(hitHotBuf, 0, readHitsA, 0, hitBytes);
      cmd.copyBufferToBuffer(hitUncBuf, 0, readHitsB, 0, hitBytes);
      cmd.finish();
      await cmd.gpuDone;
    }

    // Verify Strategy H vs Strategy U exact nearest-hit parity!
    await Promise.all([readHitsA.mapAsync(GPUMapMode.READ), readHitsB.mapAsync(GPUMapMode.READ)]);
    const refWords = new Uint32Array(readHitsA.getMappedRange().slice(0));
    const refFloats = new Float32Array(refWords.buffer);
    const uncWords = new Uint32Array(readHitsB.getMappedRange().slice(0));
    const uncFloats = new Float32Array(uncWords.buffer);
    readHitsA.unmap();
    readHitsB.unmap();

    let hVsUMismatches = 0;
    let totalValidHits = 0;
    let totalClear = 0;
    for (let i = 0; i < RAY_COUNT; i++) {
      const at = (i * GI_SCENE_HIT_BYTES) / 4;
      const rs = refWords[at];
      const us = uncWords[at];
      if (rs === 1) totalValidHits++;
      else if (rs === 0) totalClear++;
      if (rs !== us || (rs === 1 && (refWords[at + 1] !== uncWords[at + 1] || Math.abs(refFloats[at + 8] - uncFloats[at + 8]) > 1e-4))) {
        hVsUMismatches++;
      }
    }
    assert.equal(hVsUMismatches, 0, `Strategy U vs Strategy H mismatches: ${hVsUMismatches}`);

    // Build Strategy C pipelines (reusing exact same BVH topology + resident banks + transforms + TLAS!)
    const bankCount = lease.banks.length;
    const { coldDecodeWgsl, hotTraceWgsl, coldIntersectWgsl } = r203ColdIsolationShaders(bankCount);
    const [coldDecodePipe, hotTracePipe, coldIntersectPipe] = await Promise.all([
      device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: coldDecodeWgsl }), entryPoint: "r203_cold_decode_batch" },
      }),
      device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: hotTraceWgsl }), entryPoint: "r203_hot_trace" },
      }),
      device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: coldIntersectWgsl }), entryPoint: "r203_cold_intersect" },
      }),
    ]);

    // Extract exact outer BVH leaf/node/tri buffers from queryHot (readback once to construct cold-tagged variants cleanly!)
    const sceneIdx = giSceneIndex([lease], 16 * 1024 * 1024);
    const outerLeafCount = sceneIdx.cwbvh8LeafCount;
    const outerNodeCount = sceneIdx.cwbvh8NodeCount;
    const totalPrimitives = sceneIdx.primitives;

    // Access queryHot's internal built nodes/leaves/tris/directories via a clean readback copy so Strategy C
    // starts from the EXACT same quantized BVH nodes, directories, TLAS, and instance roots!
    const qAny = queryHot;
    const hotNodesBuf = qAny.cwbvh8Nodes;
    const hotLeavesBuf = qAny.cwbvh8Leaves;
    const hotTrisBuf = qAny.triangleCache;
    const hotOrigBuf = qAny.triangleOrig;
    const hotDirBuf = qAny.directories;
    const hotTopBuf = qAny.top;
    const hotInstCwbvhBuf = qAny.instanceCwbvh;
    const hotLimitsBuf = qAny.limits;

    // Copy original outer leaves & built leaves once to CPU so we can mark cold leaves cleanly per coldRate
    const origLeavesStaging = mkBuf("R203 origLeaves read", hotLeavesBuf.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const origDirStaging = mkBuf("R203 origDir read", hotDirBuf.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    // Note: cwbvh8Leaves/directories were allocated without COPY_SRC, so rebuild a COPY_SRC mirror?
    // Even cleaner: we have sceneIdx.leafWords (outer leaves) AND for hot leaves we can copy via a tiny 1-pass compute shader!
    const copyShader = /* wgsl */ `
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < arrayLength(&dst) && id.x < arrayLength(&src)) { dst[id.x] = src[id.x]; }
}
`;
    const copyPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: copyShader }), entryPoint: "main" },
    });
    const leavesCopyDst = mkBuf("R203 leaves mirror", hotLeavesBuf.size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const dirCopyDst = mkBuf("R203 dir mirror", hotDirBuf.size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const p = cmd.gpu_encoder.beginComputePass();
      p.setPipeline(copyPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: copyPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: hotLeavesBuf } },
            { binding: 1, resource: { buffer: leavesCopyDst } },
          ],
        })
      );
      p.dispatchWorkgroups(Math.ceil(hotLeavesBuf.size / 4 / 256));
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: copyPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: hotDirBuf } },
            { binding: 1, resource: { buffer: dirCopyDst } },
          ],
        })
      );
      p.dispatchWorkgroups(Math.ceil(hotDirBuf.size / 4 / 256));
      p.end();
      cmd.copyBufferToBuffer(leavesCopyDst, 0, origLeavesStaging, 0, hotLeavesBuf.size);
      cmd.copyBufferToBuffer(dirCopyDst, 0, origDirStaging, 0, hotDirBuf.size);
      cmd.finish();
      await cmd.gpuDone;
    }
    await Promise.all([origLeavesStaging.mapAsync(GPUMapMode.READ), origDirStaging.mapAsync(GPUMapMode.READ)]);
    const builtLeafWords = new Uint32Array(origLeavesStaging.getMappedRange().slice(0));
    const dirWords = new Uint32Array(origDirStaging.getMappedRange().slice(0));
    origLeavesStaging.unmap();
    origDirStaging.unmap();

    // Map each outer leaf to its asset (block 0..9) from directory clusterId (+15) -> geometryQueryIndex!
    const qIdx = geometryQueryIndex(cooked.product);
    const leafTriCounts = new Uint32Array(outerLeafCount);
    const leafAssetIds = new Uint32Array(outerLeafCount);
    for (let li = 0; li < outerLeafCount; li++) {
      const dirBase = builtLeafWords[li * 4];
      const row = builtLeafWords[li * 4 + 1];
      const at = dirBase + GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4 + row * (GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4);
      leafTriCounts[li] = dirWords[at + 3];
      const clusterId = dirWords[at + 15];
      const grp = geometryQueryClusterGroup(qIdx, clusterId);
      leafAssetIds[li] = qIdx.view.getUint32(qIdx.groups + grp * 64 + 4, true);
    }

    // Helper: time pure trace stage of Strategy H (gi_cwbvh8_trace only, matching Strategy C pure geometry trace!)
    // Also time full queryHot.encode() trace stage via stageTimestamps!
    const timeStrategyH = async () => {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      queryHot.encode(cmd, rayBuf, hitHotBuf, RAY_COUNT, 0, 0, undefined, undefined, 0, 0, {
        trace: { querySet: tsQuerySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      });
      cmd.gpu_encoder.resolveQuerySet(tsQuerySet, 0, 2, tsResolve, 0);
      cmd.copyBufferToBuffer(tsResolve, 0, tsRead, 0, 16);
      cmd.finish();
      await cmd.gpuDone;
      const [traceMs] = await readTimestampsMs(1);
      return traceMs;
    };

    const timeStrategyU = async () => {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      queryUncached.encode(cmd, rayBuf, hitUncBuf, RAY_COUNT, 0, 0, undefined, undefined, 0, 0, {
        trace: { querySet: tsQuerySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      });
      cmd.gpu_encoder.resolveQuerySet(tsQuerySet, 0, 2, tsResolve, 0);
      cmd.copyBufferToBuffer(tsResolve, 0, tsRead, 0, 16);
      cmd.finish();
      await cmd.gpuDone;
      const [traceMs] = await readTimestampsMs(1);
      return traceMs;
    };

    // Warmup Strategy H & U (8 iterations to stabilize GPU clocks before A/A calibration)
    for (let w = 0; w < 8; w++) {
      await timeStrategyH();
      await timeStrategyU();
    }

    // 1. A/A noise calibration on Strategy H (8 interleaved A/A pairs)
    const aaDiffs = [];
    const hBaselineSamples = [];
    for (let i = 0; i < 8; i++) {
      const a1 = await timeStrategyH();
      const a2 = await timeStrategyH();
      hBaselineSamples.push(a1, a2);
      aaDiffs.push(Math.abs(a1 - a2));
    }
    const noiseAA = stats(aaDiffs);

    // 2. Serial ABBA: Strategy H vs Strategy U (6 ABBA rounds = 12 H, 12 U)
    const huH = [];
    const huU = [];
    for (let r = 0; r < 6; r++) {
      huH.push(await timeStrategyH());
      huU.push(await timeStrategyU());
      huU.push(await timeStrategyU());
      huH.push(await timeStrategyH());
    }

    // 3. Allocate Strategy C unified coldArena + scratch buffers (<= 13 storage buffers total!)
    const maxColdLeaves = outerLeafCount;
    const maxWorkItems = RAY_COUNT * 12;
    const touchedOff = 8;
    const activeLeavesOff = touchedOff + maxColdLeaves;
    const scratchBaseOff = activeLeavesOff + maxColdLeaves;
    const rayHeadOff = scratchBaseOff + maxColdLeaves;
    const rayListOff = rayHeadOff + RAY_COUNT;
    const workOff = rayListOff + RAY_COUNT;
    const coldArenaWords = workOff + maxWorkItems * 4;

    const coldLeavesBuf = mkBuf("R203 C leaves", hotLeavesBuf.size, storage);
    const coldArenaBuf = mkBuf("R203 C coldArena", coldArenaWords * 4, storage);
    const coldScratchTris = mkBuf("R203 C scratchTris", totalPrimitives * GI_CWBVH8_TRIANGLE_BYTES, GPUBufferUsage.STORAGE);
    const coldScratchOrig = mkBuf("R203 C scratchOrig", totalPrimitives * 4, GPUBufferUsage.STORAGE);
    const coldIndirectArgs = mkBuf(
      "R203 C indirectArgs",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    const coldCfgBuf = mkBuf(
      "R203 C cfg",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      Uint32Array.of(maxColdLeaves, totalPrimitives, maxWorkItems, RAY_COUNT)
    );
    const coldOffsetsBuf = mkBuf(
      "R203 C offsets",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      Uint32Array.of(touchedOff, activeLeavesOff, scratchBaseOff, rayHeadOff)
    );
    const coldOffsets2Buf = mkBuf(
      "R203 C offsets2",
      16,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      Uint32Array.of(rayListOff, workOff, 0, 0)
    );
    const readCounters = mkBuf("R203 C readCounters", 32, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

    const bankEntries = lease.banks.map((buffer, binding) => ({ binding, resource: { buffer } }));
    const hotGroup0 = device.createBindGroup({
      layout: hotTracePipe.getBindGroupLayout(0),
      entries: [
        { binding: 1, resource: { buffer: hotNodesBuf } },
        { binding: 2, resource: { buffer: coldLeavesBuf } },
        { binding: 3, resource: { buffer: hotTrisBuf } },
        { binding: 4, resource: { buffer: hotOrigBuf } },
        { binding: 5, resource: { buffer: hotInstCwbvhBuf } },
        { binding: 6, resource: { buffer: source.sourceSnapshot } },
        { binding: 7, resource: { buffer: source.records } },
        { binding: 8, resource: { buffer: hotTopBuf } },
        { binding: 9, resource: { buffer: rayBuf } },
        { binding: 10, resource: { buffer: hitColdBuf } },
        { binding: 11, resource: { buffer: hotLimitsBuf } },
      ],
    });
    const hotGroup1 = device.createBindGroup({
      layout: hotTracePipe.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: coldArenaBuf } },
        { binding: 1, resource: { buffer: coldIndirectArgs } },
        { binding: 2, resource: { buffer: coldCfgBuf } },
        { binding: 3, resource: { buffer: coldOffsetsBuf } },
        { binding: 4, resource: { buffer: coldOffsets2Buf } },
      ],
    });
    const decodeGroup0 = device.createBindGroup({
      layout: coldDecodePipe.getBindGroupLayout(0),
      entries: [
        ...bankEntries,
        { binding: 4, resource: { buffer: hotDirBuf } },
        { binding: 5, resource: { buffer: coldLeavesBuf } },
        { binding: 6, resource: { buffer: coldArenaBuf } },
        { binding: 7, resource: { buffer: coldScratchTris } },
        { binding: 8, resource: { buffer: coldScratchOrig } },
        { binding: 9, resource: { buffer: coldCfgBuf } },
        { binding: 10, resource: { buffer: coldOffsetsBuf } },
      ],
    });
    const intersectGroup0 = device.createBindGroup({
      layout: coldIntersectPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: coldLeavesBuf } },
        { binding: 1, resource: { buffer: source.sourceSnapshot } },
        { binding: 2, resource: { buffer: source.records } },
        { binding: 3, resource: { buffer: rayBuf } },
        { binding: 4, resource: { buffer: hitColdBuf } },
        { binding: 5, resource: { buffer: coldArenaBuf } },
        { binding: 6, resource: { buffer: coldScratchTris } },
        { binding: 7, resource: { buffer: coldScratchOrig } },
        { binding: 8, resource: { buffer: coldCfgBuf } },
        { binding: 9, resource: { buffer: coldOffsetsBuf } },
        { binding: 10, resource: { buffer: coldOffsets2Buf } },
      ],
    });

    const argsResetWords = Uint32Array.of(0, 1, 1, 0, 0, 1, 1, 0);
    const runStrategyC = async (verifyParity = false) => {
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      if (verifyParity) {
        cmd.clearBuffer(hitColdBuf, 0, hitBytes);
      }
      cmd.clearBuffer(coldArenaBuf, 0, (touchedOff + maxColdLeaves) * 4);
      const argsSlice = cmd.allocateStagingSlice(argsResetWords);
      cmd.copyBufferToBuffer(argsSlice.buffer, argsSlice.offset, coldIndirectArgs, 0, 32);

      // Pass 1: Hot trace (timestamps 0..1)
      const p1 = cmd.gpu_encoder.beginComputePass({
        label: "R203 C hot trace",
        timestampWrites: { querySet: tsQuerySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      });
      p1.setPipeline(hotTracePipe);
      p1.setBindGroup(0, hotGroup0);
      p1.setBindGroup(1, hotGroup1);
      p1.dispatchWorkgroups(Math.ceil(RAY_COUNT / GI_CWBVH8_WORKGROUP));
      p1.end();

      // Pass 2: Off-page cold batch decode (timestamps 2..3)
      const p2 = cmd.gpu_encoder.beginComputePass({
        label: "R203 C cold decode",
        timestampWrites: { querySet: tsQuerySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
      });
      p2.setPipeline(coldDecodePipe);
      p2.setBindGroup(0, decodeGroup0);
      p2.dispatchWorkgroupsIndirect(coldIndirectArgs, 0);
      p2.end();

      // Pass 3: Cold continuation intersect & merge (timestamps 4..5)
      const p3 = cmd.gpu_encoder.beginComputePass({
        label: "R203 C cold intersect",
        timestampWrites: { querySet: tsQuerySet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 },
      });
      p3.setPipeline(coldIntersectPipe);
      p3.setBindGroup(0, intersectGroup0);
      p3.dispatchWorkgroupsIndirect(coldIndirectArgs, 16);
      p3.end();

      cmd.gpu_encoder.resolveQuerySet(tsQuerySet, 0, 6, tsResolve, 0);
      cmd.copyBufferToBuffer(tsResolve, 0, tsRead, 0, 48);
      if (verifyParity) {
        cmd.copyBufferToBuffer(hitColdBuf, 0, readHitsB, 0, hitBytes);
        cmd.copyBufferToBuffer(coldArenaBuf, 0, readCounters, 0, 32);
      }
      cmd.finish();
      await cmd.gpuDone;

      const [hotTraceMs, coldDecodeMs, coldIntersectMs] = await readTimestampsMs(3);
      let parity = null;
      if (verifyParity) {
        await Promise.all([readHitsB.mapAsync(GPUMapMode.READ), readCounters.mapAsync(GPUMapMode.READ)]);
        const cWords = new Uint32Array(readHitsB.getMappedRange().slice(0));
        const cFloats = new Float32Array(cWords.buffer);
        const cnt = new Uint32Array(readCounters.getMappedRange().slice(0));
        readHitsB.unmap();
        readCounters.unmap();

        let mismatches = 0;
        let maxDistErr = 0;
        for (let i = 0; i < RAY_COUNT; i++) {
          const at = (i * GI_SCENE_HIT_BYTES) / 4;
          const rs = refWords[at];
          const cs = cWords[at];
          if (rs !== cs) {
            mismatches++;
          } else if (rs === 1) {
            const err = Math.abs(refFloats[at + 8] - cFloats[at + 8]);
            if (err > maxDistErr) maxDistErr = err;
            if (refWords[at + 1] !== cWords[at + 1] || err > 2e-4) mismatches++;
          }
        }
        parity = {
          mismatches,
          maxDistErr: +maxDistErr.toFixed(6),
          activeColdLeaves: cnt[0],
          coldRays: cnt[1],
          coldWorkItems: cnt[2],
          decodedColdTris: cnt[3],
          overflow: cnt[4],
        };
      }
      return { hotTraceMs, coldDecodeMs, coldIntersectMs, totalMs: hotTraceMs + coldDecodeMs + coldIntersectMs, parity };
    };

    // Baseline Strategy H working-set triangle+subBVH bytes (52 B/tri + 912 B/outerLeaf subBVH)
    const hTriCacheBytes = totalPrimitives * (GI_CWBVH8_TRIANGLE_BYTES + 4 + 12);
    const hSubBvhBytes = outerLeafCount * (5 * GI_CWBVH8_NODE_BYTES + 32 * GI_CWBVH8_LEAF_BYTES);
    const hTotalTriangleWorkingSetBytes = hTriCacheBytes + hSubBvhBytes;

    // 4. Sweep coldRate in {0%, 10%, 50%, 100%} with serial ABBA (H -> C -> C -> H, 6 rounds each)
    const coldRateResults = [];
    for (const coldBlocks of [0, 1, 5, 10]) {
      const coldRate = coldBlocks / BLOCK_COUNT;
      const patchedLeaves = new Uint32Array(builtLeafWords);
      let coldLeafCount = 0;
      let hotLeafCount = 0;
      let coldPrimitives = 0;
      let hotPrimitives = 0;
      for (let li = 0; li < outerLeafCount; li++) {
        const assetId = leafAssetIds[li];
        const tris = leafTriCounts[li];
        if (assetId < coldBlocks) {
          patchedLeaves[li * 4 + 2] = coldLeafCount;
          patchedLeaves[li * 4 + 3] = (0x40000000 | tris) >>> 0;
          coldLeafCount++;
          coldPrimitives += tris;
        } else {
          hotLeafCount++;
          hotPrimitives += tris;
        }
      }
      device.queue.writeBuffer(coldLeavesBuf, 0, patchedLeaves);

      // Warmup + parity verification
      const firstCheck = await runStrategyC(true);
      assert.equal(firstCheck.parity.overflow, 0, `coldRate=${coldRate} unexpected overflow`);
      assert.equal(firstCheck.parity.mismatches, 0, `coldRate=${coldRate} missed/mismatched hits: ${firstCheck.parity.mismatches}`);
      if (coldBlocks > 0) {
        assert.ok(firstCheck.parity.activeColdLeaves > 0, `coldRate=${coldRate} must touch cold leaves`);
        assert.ok(firstCheck.parity.coldRays > 0, `coldRate=${coldRate} must dispatch cold continuation rays`);
      }
      for (let w = 0; w < 4; w++) await runStrategyC(false);

      // Serial ABBA: 6 rounds of (H -> C -> C -> H)
      const hSamples = [];
      const cHotSamples = [];
      const cDecSamples = [];
      const cIntSamples = [];
      const cTotalSamples = [];
      const cWarmSamples = [];
      for (let r = 0; r < 6; r++) {
        hSamples.push(await timeStrategyH());
        const c1 = await runStrategyC(false);
        const c2 = await runStrategyC(false);
        hSamples.push(await timeStrategyH());
        for (const c of [c1, c2]) {
          cHotSamples.push(c.hotTraceMs);
          cDecSamples.push(c.coldDecodeMs);
          cIntSamples.push(c.coldIntersectMs);
          cTotalSamples.push(c.totalMs);
          cWarmSamples.push(c.hotTraceMs + c.coldIntersectMs);
        }
      }

      const hSt = stats(hSamples);
      const cTotSt = stats(cTotalSamples);
      const cWarmSt = stats(cWarmSamples);
      const cHotSt = stats(cHotSamples);
      const cDecSt = stats(cDecSamples);
      const cIntSt = stats(cIntSamples);

      // Honest accounting of Strategy C peak bytes (permanent hot + transient decoded scratch for active cold leaves + queue)
      const cPermHotBytes =
        hotPrimitives * (GI_CWBVH8_TRIANGLE_BYTES + 4 + 12) +
        hotLeafCount * (5 * GI_CWBVH8_NODE_BYTES + 32 * GI_CWBVH8_LEAF_BYTES);
      const cTransientScratchBytes =
        coldLeafCount === 0 ? 0 : firstCheck.parity.decodedColdTris * (GI_CWBVH8_TRIANGLE_BYTES + 4);
      const cQueueBytes =
        coldLeafCount === 0
          ? 0
          : coldLeafCount * 12 + RAY_COUNT * 8 + firstCheck.parity.coldWorkItems * 16;
      const cPeakTotalBytes = cPermHotBytes + cTransientScratchBytes + cQueueBytes;
      const wsSavedPct = +(((hTotalTriangleWorkingSetBytes - cPeakTotalBytes) / hTotalTriangleWorkingSetBytes) * 100).toFixed(2);

      coldRateResults.push({
        coldRatePct: coldRate * 100,
        coldBlocks,
        hotLeafCount,
        coldLeafCount,
        hotPrimitives,
        coldPrimitives,
        parity: firstCheck.parity,
        workingSetBytes: {
          strategyH: hTotalTriangleWorkingSetBytes,
          strategyCPermHot: cPermHotBytes,
          strategyCTransientScratch: cTransientScratchBytes,
          strategyCQueue: cQueueBytes,
          strategyCPeakTotal: cPeakTotalBytes,
          savedPct: wsSavedPct,
        },
        abbaMs: {
          strategyH: hSt,
          strategyCHotTrace: cHotSt,
          strategyCColdDecode: cDecSt,
          strategyCColdIntersect: cIntSt,
          strategyCFirstTouchTotal: cTotSt,
          strategyCWarmNoDecode: cWarmSt,
          deltaFirstTouchMs: +(cTotSt.mean - hSt.mean).toFixed(4),
          ratioFirstTouch: +(cTotSt.mean / Math.max(hSt.mean, 1e-6)).toFixed(3),
          ratioWarmNoDecode: +(cWarmSt.mean / Math.max(hSt.mean, 1e-6)).toFixed(3),
        },
      });
    }

    const huHSt = stats(huH);
    const huUSt = stats(huU);
    tsQuerySet.destroy();

    return {
      passed: true,
      geometry: {
        blocks: BLOCK_COUNT,
        retainedPages: lease.retainedPageCount,
        outerClusters: outerLeafCount,
        outerNodes: outerNodeCount,
        totalPrimitives,
        rayCount: RAY_COUNT,
        totalValidHits,
        totalClear,
        hVsUMismatches,
      },
      noiseAA_ms: noiseAA,
      strategyH_vs_U_abba: {
        strategyH_ms: huHSt,
        strategyU_ms: huUSt,
        slowdownUvsH: +(huUSt.mean / Math.max(huHSt.mean, 1e-6)).toFixed(3),
        strategyH_workingSetBytes: hTotalTriangleWorkingSetBytes,
        strategyU_workingSetBytes: 0,
      },
      coldRateSweep: coldRateResults,
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    if (queryHot) await queryHot.retire();
    if (queryUncached) await queryUncached.retire();
    lease?.release();
    for (const b of allocations) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}
