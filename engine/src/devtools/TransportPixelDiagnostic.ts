/**
 * On-demand, strictly bounded GPU readback helpers for:
 *   1. Full-pipeline single-pixel causal inspection (`inspect_pixel_pipeline`)
 *   2. Bounded whole-engine 3D spatial snapshots (`spatial_snapshot`) for Rerun
 *
 * Strictly lazy-compiled and zero-cost when uncalled (0 passes, 0 resident VRAM).
 */
import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { Renderer } from "../render/pipeline/RendererCore.js";
import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "../shaders/transport/hdda_sparse_geometry.js";
import {
  TRANSPORT_PACKING_WGSL,
  WORLD_PROBE_FIELD_TYPES_WGSL,
  worldProbeFieldBindingsWgsl
} from "../shaders/transport/world_probe_field.js";
import { WORLD_PROBE_LIMIT, WORLD_PROBE_SPATIAL_WGSL } from "../shaders/transport/world_probe_spatial.js";
import { SCREEN_PROBE_OUTPUT_BYTES, SCREEN_PROBE_TILE } from "../shaders/transport/screen_probe_gather.js";

export type EcpDataProvenance =
  | "actual_captured"
  | "independent_replay"
  | "posthoc_recomputed"
  | "unavailable";

function roundNum(v: number, digits = 5): number {
  if (!Number.isFinite(v)) {
    return 0;
  }
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function halfBitsToF32(h: number): number {
  const s = (h & 0x8000) >>> 15;
  const e = (h & 0x7c00) >>> 10;
  const m = h & 0x03ff;
  if (e === 0) {
    if (m === 0) {
      return s ? -0 : 0;
    }
    return (s ? -1 : 1) * 2 ** -14 * (m / 1024);
  }
  if (e === 31) {
    return m === 0 ? (s ? -Infinity : Infinity) : NaN;
  }
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + m / 1024);
}

function unpackRgb9e5(packed: number): [number, number, number] {
  const e = (packed >>> 27) & 31;
  if (e === 0) {
    return [0, 0, 0];
  }
  const scale = 2 ** (e - 15 - 9);
  const r = (packed & 511) * scale;
  const g = ((packed >>> 9) & 511) * scale;
  const b = ((packed >>> 18) & 511) * scale;
  return [r, g, b];
}

function unpackOct8(packed: number): [number, number, number] {
  const ux = ((packed & 0xff) / 255) * 2 - 1;
  const uy = (((packed >>> 8) & 0xff) / 255) * 2 - 1;
  const nz = 1 - Math.abs(ux) - Math.abs(uy);
  let nx = ux;
  let ny = uy;
  if (nz < 0) {
    nx = (1 - Math.abs(uy)) * (ux >= 0 ? 1 : -1);
    ny = (1 - Math.abs(ux)) * (uy >= 0 ? 1 : -1);
  }
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

const PIXEL_SURFACE_LOOKUP_WGSL = /* wgsl */ `
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0, 2, 5)}

struct LookupParams {
  worldPos: vec4f,
  normal: vec4f,
  pixelMeta: vec4u, // x=px, y=py, z=hasOpticalMap, w=coarseCapacity
}

@group(0) @binding(0) var<uniform> params: LookupParams;
@group(0) @binding(1) var<uniform> domain: HddaDomain;
@group(0) @binding(6) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(7) var<storage, read> surfaceMaterials: array<vec4u>;
@group(0) @binding(8) var<storage, read> surfaceRadiance: array<u32>;
@group(0) @binding(9) var<storage, read_write> outWords: array<u32>;

@compute @workgroup_size(1)
fn main() {
  // Layout of outWords (64 u32 = 256 B):
  //   0..3  : coarseCoord.xyz, coarseSlot (0xffffffff if none)
  //   4..7  : faceMask, domainCellBits, regionCount, coarseCount
  //   8..55 : 6 faces * 8 u32 (flags, radRgb9e5, albedoRgb9e5, emitRgb9e5, normalOct, cand, 0, 0)
  for (var i = 0u; i < 64u; i++) {
    outWords[i] = 0u;
  }
  outWords[3] = HDDA_NONE;
  outWords[5] = bitcast<u32>(domain.originCell.w);
  outWords[6] = domain.control.z;
  outWords[7] = domain.control.y;

  let pos = params.worldPos.xyz;
  let cellW = domain.originCell.w;
  let dims = domain.regionDimensions.xyz;
  if (cellW > 0.0 && all(dims > vec3u(0u))) {
    let q = vec3i(floor((pos - domain.originCell.xyz) / cellW));
    let cDims = vec3i(dims * 8u);
    if (all(q >= vec3i(0)) && all(q < cDims)) {
      let coarse = vec3u(q);
      outWords[0] = coarse.x;
      outWords[1] = coarse.y;
      outWords[2] = coarse.z;
      let found = hdda_find_region(domain, hdda_region_key(coarse >> vec3u(3u), dims));
      if (found.y == 0u && found.x != HDDA_NONE) {
        let slot = hdda_coarse_slot(found.x, coarse & vec3u(7u));
        outWords[3] = slot;
        if (slot != HDDA_NONE && slot < arrayLength(&coarseFaces)) {
          outWords[4] = coarseFaces[slot];
          for (var f = 0u; f < 6u; f++) {
            let addr = slot * 6u + f;
            let base = 8u + f * 8u;
            if (addr < arrayLength(&surfaceMaterials) && addr < arrayLength(&surfaceRadiance)) {
              let mat = surfaceMaterials[addr];
              outWords[base + 0u] = mat.z & 15u;
              outWords[base + 1u] = surfaceRadiance[addr];
              outWords[base + 2u] = mat.x;
              outWords[base + 3u] = mat.y;
              outWords[base + 4u] = (mat.z >> 16u) & 0xffffu;
              outWords[base + 5u] = mat.w;
            }
          }
        }
      }
    }
  }
}
`;

const PIXEL_PROBE_OPTICAL_LOOKUP_WGSL = /* wgsl */ `
${worldProbeFieldBindingsWgsl(0, 1)}

struct LookupParams {
  worldPos: vec4f,
  normal: vec4f,
  pixelMeta: vec4u, // x=px, y=py, z=hasOpticalMap, w=coarseCapacity
}

@group(0) @binding(0) var<uniform> params: LookupParams;
@group(0) @binding(4) var opticalMap: texture_2d<u32>;
@group(0) @binding(5) var<storage, read> opticalRadiance: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> outWords: array<u32>;

@compute @workgroup_size(1)
fn main() {
  // Layout of outWords (72 u32 = 288 B):
  //   0..3  : worldProbeSampleIrradiance(pos, normal) as vec4f
  //   4..8  : opticalLane, opticalRad.rgba
  //   9..16 : wpCount, wpOrigin.xyz, wpSpacing, wpDims.xyz
  //   20..67: up to 8 surrounding world probe corners * 6 u32 (idx, px, py, pz, l1C0Lum, weightBits)
  for (var i = 0u; i < 72u; i++) {
    outWords[i] = 0u;
  }
  let pos = params.worldPos.xyz;
  let n = params.normal.xyz;

  let wpIrr = worldProbeSampleIrradiance(pos, n);
  outWords[0] = bitcast<u32>(wpIrr.x);
  outWords[1] = bitcast<u32>(wpIrr.y);
  outWords[2] = bitcast<u32>(wpIrr.z);
  outWords[3] = bitcast<u32>(wpIrr.w);

  outWords[4] = 0xffffffffu;
  if (params.pixelMeta.z != 0u) {
    let odims = textureDimensions(opticalMap);
    if (params.pixelMeta.x < odims.x && params.pixelMeta.y < odims.y) {
      let lane = textureLoad(opticalMap, vec2i(params.pixelMeta.xy), 0).x;
      outWords[4] = lane;
      if (lane < 0xfffffffeu && lane < arrayLength(&opticalRadiance)) {
        let r = opticalRadiance[lane];
        outWords[5] = bitcast<u32>(r.r);
        outWords[6] = bitcast<u32>(r.g);
        outWords[7] = bitcast<u32>(r.b);
        outWords[8] = bitcast<u32>(r.a);
      }
    }
  }

  let wpCount = wp_probe_count();
  outWords[9] = wpCount;
  outWords[10] = spatial[4];
  outWords[11] = spatial[5];
  outWords[12] = spatial[6];
  outWords[13] = spatial[7];
  outWords[14] = spatial[0];
  outWords[15] = spatial[1];
  outWords[16] = spatial[2];

  for (var k = 0u; k < 8u; k++) {
    outWords[20u + k * 6u] = 0xffffffffu;
  }
  let spacing = bitcast<f32>(spatial[7]);
  let wpDims = vec3u(spatial[0], spatial[1], spatial[2]);
  let origin = bitcast<vec3f>(vec3u(spatial[4], spatial[5], spatial[6]));
  if (wpCount > 0u && spacing > 0.0 && all(wpDims >= vec3u(2u))) {
    let biasedPos = pos + n * (spacing * 0.06);
    let q = (biasedPos - origin) / spacing;
    if (all(q >= vec3f(0.0)) && all(q < vec3f(wpDims - vec3u(1u)))) {
      let baseCell = vec3u(floor(q));
      let frac = fract(q);
      let activeEpoch = spatial[12];
      let layoutEpoch = spatial[13];
      for (var k = 0u; k < 8u; k++) {
        let corner = vec3u(k & 1u, (k >> 1u) & 1u, (k >> 2u) & 1u);
        let triV = select(vec3f(1.0) - frac, frac, corner != vec3u(0u));
        let tri = triV.x * triV.y * triV.z;
        let idx = wp_find_probe(1u + wp_index(baseCell + corner, wpDims));
        let o = 20u + k * 6u;
        if (idx < wpCount && spatial[WP_ACTIVE + idx] == activeEpoch) {
          let st = probeStates[idx];
          if (st.position.w > 0.0 && st.status.y == layoutEpoch) {
            let c0 = worldProbes[idx].l1C0;
            let w = wp_chebyshev_weight(idx, biasedPos, n, st.position.xyz, tri);
            outWords[o + 0u] = idx;
            outWords[o + 1u] = bitcast<u32>(st.position.x);
            outWords[o + 2u] = bitcast<u32>(st.position.y);
            outWords[o + 3u] = bitcast<u32>(st.position.z);
            outWords[o + 4u] = bitcast<u32>(dot(c0.rgb, vec3f(0.2126, 0.7152, 0.0722)));
            outWords[o + 5u] = bitcast<u32>(w);
          }
        }
      }
    }
  }
}
`;

const SPATIAL_PROBES_EXTRACT_WGSL = /* wgsl */ `
${WORLD_PROBE_SPATIAL_WGSL}
${WORLD_PROBE_FIELD_TYPES_WGSL}

struct ProbeExtractParams {
  maxProbes: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> params: ProbeExtractParams;
@group(0) @binding(1) var<storage, read> spatial: array<u32>;
@group(0) @binding(2) var<storage, read> probeStates: array<WorldProbeState>;
@group(0) @binding(3) var<storage, read> worldProbes: array<WorldProbeRecord>;
@group(0) @binding(4) var<storage, read_write> outCount: array<atomic<u32>, 4>;
@group(0) @binding(5) var<storage, read_write> outData: array<vec4f>; // 2 vec4f per probe: (pos.xyz, slotF32), (c0.rgb, validFlag)

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= ${WORLD_PROBE_LIMIT}u || slot >= arrayLength(&probeStates) || spatial[8] != 1u) {
    return;
  }
  if (spatial[WP_ACTIVE + slot] != spatial[12]) {
    return;
  }
  let st = probeStates[slot];
  if (!(st.position.w > 0.0) || st.status.y != spatial[13]) {
    return;
  }
  let dst = atomicAdd(&outCount[0], 1u);
  if (dst >= params.maxProbes || dst * 2u + 1u >= arrayLength(&outData)) {
    return;
  }
  let c0 = worldProbes[slot].l1C0;
  outData[dst * 2u + 0u] = vec4f(st.position.xyz, f32(slot));
  outData[dst * 2u + 1u] = vec4f(c0.rgb, select(0.0, 1.0, c0.w > 0.0) + f32(st.status.w & 2u));
}
`;

const SPATIAL_VOXELS_EXTRACT_WGSL = /* wgsl */ `
${HDDA_SPARSE_GEOMETRY_WGSL}
${TRANSPORT_PACKING_WGSL}

struct VoxelExtractParams {
  focusPosRadius: vec4f, // xyz=focus, w=radius
  limits: vec4u,         // x=coarseCap, y=maxCells, z=0, w=0
}

@group(0) @binding(0) var<uniform> params: VoxelExtractParams;
@group(0) @binding(1) var<uniform> domain: HddaDomain;
@group(0) @binding(2) var<storage, read> coarseCells: array<vec4u>;
@group(0) @binding(3) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(4) var<storage, read> surfaceRadiance: array<u32>;
@group(0) @binding(5) var<storage, read_write> outCount: array<atomic<u32>, 4>;
@group(0) @binding(6) var<storage, read_write> outData: array<vec4f>; // 2 vec4f per cell: (worldCenter.xyz, cellSize), (meanRad.rgb, validFaceCount)

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= params.limits.x || slot >= arrayLength(&coarseCells)) {
    return;
  }
  let cell = coarseCells[slot];
  if (cell.w == 0xffffffffu) {
    return;
  }
  let mask = coarseFaces[slot];
  if (mask == 0u) {
    return;
  }
  let cw = domain.originCell.w;
  let center = domain.originCell.xyz + (vec3f(cell.xyz) + vec3f(0.5)) * cw;
  let d = center - params.focusPosRadius.xyz;
  let r = params.focusPosRadius.w;
  if (dot(d, d) > r * r) {
    return;
  }
  let dst = atomicAdd(&outCount[0], 1u);
  if (dst >= params.limits.y || dst * 2u + 1u >= arrayLength(&outData)) {
    return;
  }
  var sumRad = vec3f(0.0);
  var validFaces = 0.0;
  for (var f = 0u; f < 6u; f++) {
    if ((mask & (1u << f)) == 0u) {
      continue;
    }
    let addr = slot * 6u + f;
    if (addr < arrayLength(&surfaceRadiance)) {
      let raw = surfaceRadiance[addr];
      if (raw != 0u) {
        sumRad += transport_unpack_rgb9e5(raw);
        validFaces += 1.0;
      }
    }
  }
  let avg = select(vec3f(0.0), sumRad / validFaces, validFaces > 0.0);
  outData[dst * 2u + 0u] = vec4f(center, cw);
  outData[dst * 2u + 1u] = vec4f(avg, validFaces);
}
`;

interface DiagnosticPipelines {
  pixelSurfaceLookup: GPUComputePipeline;
  pixelSurfaceBgl: GPUBindGroupLayout;
  pixelProbeOpticalLookup: GPUComputePipeline;
  pixelProbeOpticalBgl: GPUBindGroupLayout;
  spatialProbes: GPUComputePipeline;
  spatialVoxels: GPUComputePipeline;
  dummyUintTex: GPUTexture;
  dummyStorageBuf: GPUBuffer;
}

const pipelineCache = new WeakMap<GPUDevice, DiagnosticPipelines>();

function getPipelines(device: GPUDevice): DiagnosticPipelines {
  let cached = pipelineCache.get(device);
  if (cached) {
    return cached;
  }
  const C = GPUShaderStage.COMPUTE;
  const uBuf = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "uniform" } });
  const rBuf = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "read-only-storage" } });
  const wBuf = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "storage" } });

  const pixelSurfaceBgl = device.createBindGroupLayout({
    label: "ECP2/pixel-surface-bgl",
    entries: [uBuf(0), uBuf(1), rBuf(2), rBuf(3), rBuf(4), rBuf(5), rBuf(6), rBuf(7), rBuf(8), wBuf(9)]
  });
  const pixelSurfaceLookup = device.createComputePipeline({
    label: "ECP2/pixel-surface-lookup",
    layout: device.createPipelineLayout({ bindGroupLayouts: [pixelSurfaceBgl] }),
    compute: { module: device.createShaderModule({ label: "ECP2/pixel-surface-lookup", code: PIXEL_SURFACE_LOOKUP_WGSL }), entryPoint: "main" }
  });

  const pixelProbeOpticalBgl = device.createBindGroupLayout({
    label: "ECP2/pixel-probe-optical-bgl",
    entries: [
      uBuf(0),
      rBuf(1),
      rBuf(2),
      rBuf(3),
      { binding: 4, visibility: C, texture: { sampleType: "uint", viewDimension: "2d" } },
      rBuf(5),
      wBuf(6)
    ]
  });
  const pixelProbeOpticalLookup = device.createComputePipeline({
    label: "ECP2/pixel-probe-optical-lookup",
    layout: device.createPipelineLayout({ bindGroupLayouts: [pixelProbeOpticalBgl] }),
    compute: {
      module: device.createShaderModule({ label: "ECP2/pixel-probe-optical-lookup", code: PIXEL_PROBE_OPTICAL_LOOKUP_WGSL }),
      entryPoint: "main"
    }
  });

  const makeAuto = (label: string, code: string) =>
    device.createComputePipeline({
      label,
      layout: "auto",
      compute: { module: device.createShaderModule({ label, code }), entryPoint: "main" }
    });
  const dummyUintTex = device.createTexture({
    label: "ECP2/transport-diag-dummy-u32",
    size: [1, 1],
    format: "r32uint",
    usage: GPUTextureUsage.TEXTURE_BINDING
  });
  const dummyStorageBuf = device.createBuffer({
    label: "ECP2/transport-diag-dummy-storage",
    size: 256,
    usage: GPUBufferUsage.STORAGE
  });
  cached = {
    pixelSurfaceLookup,
    pixelSurfaceBgl,
    pixelProbeOpticalLookup,
    pixelProbeOpticalBgl,
    spatialProbes: makeAuto("ECP2/spatial-probes-extract", SPATIAL_PROBES_EXTRACT_WGSL),
    spatialVoxels: makeAuto("ECP2/spatial-voxels-extract", SPATIAL_VOXELS_EXTRACT_WGSL),
    dummyUintTex,
    dummyStorageBuf
  };
  pipelineCache.set(device, cached);
  return cached;
}

async function copyBufferSlice(device: GPUDevice, src: GPUBuffer, offset: number, size: number): Promise<ArrayBuffer> {
  const alignedSize = Math.max(4, Math.ceil(size / 4) * 4);
  const staging = device.createBuffer({
    label: "ECP2/slice-readback",
    size: alignedSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder({ label: "ECP2/slice-copy" });
    enc.copyBufferToBuffer(src, offset, staging, 0, alignedSize);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ, 0, alignedSize);
    const out = staging.getMappedRange(0, alignedSize).slice(0);
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

export async function readPixelTransportAndClosure(
  renderer: Renderer,
  px: number,
  py: number,
  worldPos: readonly number[] | null,
  geoNormal: readonly number[] | null,
  preExposure: number,
  preTaaRgb: readonly number[] | null
): Promise<Record<string, unknown>> {
  const audit = renderer.inspectAuditProducts();
  if (!audit) {
    return { provenance: "unavailable", reason: "No prepared audit products" };
  }
  const device = renderer.device;
  const pipes = getPipelines(device);
  const invExp = 1 / Math.max(preExposure, 1e-20);

  // 1. Exact single-pixel Lighting Terms (Stage A & Stage B Energy Closure)
  let lightingTerms: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "visual.set_lighting_terms not armed on last frame"
  };
  const lt = audit.surface.deferredLightingAudit.lightingTerms;
  let stageATotal: [number, number, number] | null = null;
  let stageAAttributed = false;
  let mediaRgb: [number, number, number] | null = null;
  let transRgb: [number, number, number] | null = null;
  if (lt && px < lt.width && py < lt.height) {
    const pIdx = py * lt.width + px;
    const rawBase = await copyBufferSlice(device, lt.buffer, pIdx * 56, 56);
    const wBase = new Uint32Array(rawBase);
    const halfAt = (j: number) => halfBitsToF32((j & 1) === 0 ? wBase[j >> 1]! & 0xffff : wBase[j >> 1]! >>> 16);
    const read3 = (slot: number): [number, number, number] => [
      roundNum(halfAt(slot) * invExp, 6),
      roundNum(halfAt(slot + 1) * invExp, 6),
      roundNum(halfAt(slot + 2) * invExp, 6)
    ];
    const emit = read3(0);
    const sun = read3(3);
    const local = read3(6);
    const diffInd = read3(9);
    const specInd = read3(12);
    stageAAttributed = halfAt(15) > 0.5;
    stageATotal = read3(16);
    const localDiff = read3(19);
    const localSpec = read3(24);
    let sunDiff: [number, number, number] | null = null;
    let sunSpec: [number, number, number] | null = null;
    if (lt.extBuffer) {
      const rawExt = await copyBufferSlice(device, lt.extBuffer, pIdx * 24, 24);
      const wExt = new Uint32Array(rawExt);
      const extHalf = (j: number) => halfBitsToF32((j & 1) === 0 ? wExt[j >> 1]! & 0xffff : wExt[j >> 1]! >>> 16);
      sunDiff = [roundNum(extHalf(0) * invExp, 6), roundNum(extHalf(1) * invExp, 6), roundNum(extHalf(2) * invExp, 6)];
      sunSpec = [roundNum(extHalf(3) * invExp, 6), roundNum(extHalf(4) * invExp, 6), roundNum(extHalf(5) * invExp, 6)];
    }
    const sum3: [number, number, number] = [0, 1, 2].map((c) =>
      roundNum(emit[c]! + sun[c]! + local[c]! + diffInd[c]! + specInd[c]!, 6)
    ) as [number, number, number];
    const maxAbsErr = Math.max(...[0, 1, 2].map((c) => Math.abs(sum3[c]! - stageATotal![c]!)));
    lightingTerms = {
      provenance: "actual_captured" as EcpDataProvenance,
      frameIndex: lt.frame,
      attributed: stageAAttributed,
      emit,
      sun,
      sunDiff,
      sunSpec,
      local,
      localDiff,
      localSpec,
      diffInd,
      specInd,
      total: stageATotal,
      stageAClosure: {
        sumOfTerms: sum3,
        maxAbsError: roundNum(maxAbsErr, 6),
        passed: maxAbsErr < 1e-3
      }
    };
  }

  // 2. Multi-domain terms (Media & Transmission) + Stage B Closure
  let multiDomain: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "multi-domain terms not armed or EnvironmentResolvePass did not run"
  };
  const md = audit.multiDomainTerms;
  if (md && px < md.width && py < md.height) {
    const pIdx = py * md.width + px;
    const rawM = new Uint32Array(await copyBufferSlice(device, md.mediaBuffer, pIdx * 8, 8));
    const rawT = new Uint32Array(await copyBufferSlice(device, md.transmissionBuffer, pIdx * 8, 8));
    const dec = (w: Uint32Array): [number, number, number, number] => [
      roundNum(halfBitsToF32(w[0]! & 0xffff) * invExp, 6),
      roundNum(halfBitsToF32(w[0]! >>> 16) * invExp, 6),
      roundNum(halfBitsToF32(w[1]! & 0xffff) * invExp, 6),
      roundNum(halfBitsToF32(w[1]! >>> 16), 3)
    ];
    const m4 = dec(rawM);
    const t4 = dec(rawT);
    mediaRgb = [m4[0], m4[1], m4[2]];
    transRgb = [t4[0], t4[1], t4[2]];
    multiDomain = {
      provenance: "actual_captured" as EcpDataProvenance,
      frameIndex: md.frame,
      mediaDelta: mediaRgb,
      mediaCovered: m4[3] > 0.5,
      transmissionDelta: transRgb,
      transmissionCovered: t4[3] > 0.5
    };
  }

  const stageBClosure =
    stageATotal && stageAAttributed && preTaaRgb
      ? (() => {
          const pred = [0, 1, 2].map(
            (c) => stageATotal![c]! + (mediaRgb?.[c] ?? 0) + (transRgb?.[c] ?? 0)
          );
          const maxAbs = Math.max(...[0, 1, 2].map((c) => Math.abs(pred[c]! - preTaaRgb[c]!)));
          return {
            provenance: (mediaRgb && transRgb ? "actual_captured" : "posthoc_recomputed") as EcpDataProvenance,
            predictedComposite: pred.map((n) => roundNum(n, 6)),
            actualPreTaaHdr: preTaaRgb.slice(0, 3).map((n) => roundNum(n, 6)),
            maxAbsError: roundNum(maxAbs, 6)
          };
        })()
      : { provenance: "unavailable" as EcpDataProvenance, reason: "requires armed lighting_terms + taa.input tap on an opaque pixel" };

  // 3. Screen Probe at tile = floor(pixel / 8)
  const sp = audit.transportDiagnostics?.screenProbes;
  let screenProbe: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "Screen Probe Gather not active"
  };
  if (sp) {
    const tx = Math.min(sp.gx - 1, Math.floor(px / SCREEN_PROBE_TILE));
    const ty = Math.min(sp.gy - 1, Math.floor(py / SCREEN_PROBE_TILE));
    const idx = ty * sp.gx + tx;
    const raw = await copyBufferSlice(device, sp.output, idx * SCREEN_PROBE_OUTPUT_BYTES, SCREEN_PROBE_OUTPUT_BYTES);
    const f = new Float32Array(raw);
    const u = new Uint32Array(raw);
    screenProbe = {
      provenance: "actual_captured" as EcpDataProvenance,
      frameIndex: audit.frameIndex,
      tile: [tx, ty],
      grid: [sp.gx, sp.gy],
      probeIndex: idx,
      position: [roundNum(f[0]!, 4), roundNum(f[1]!, 4), roundNum(f[2]!, 4)],
      viewDepth: roundNum(f[3]!, 4),
      valid: f[3]! > 0 && f[19]! > 0,
      geometricNormal: unpackOct8(u[4]!).map((n) => roundNum(n, 4)),
      temporalSupportFrames: u[6]!,
      exactIrradianceNg: [roundNum(f[11]!, 5), roundNum(f[15]!, 5), roundNum(f[19]!, 5)],
      l1C0: [roundNum(f[8]!, 5), roundNum(f[9]!, 5), roundNum(f[10]!, 5)]
    };
  }

  // 4. World Surface Cache, World Probes & Optical lookup at (worldPos, px, py)
  const wt = audit.transportDiagnostics?.world;
  const opt = audit.transportDiagnostics?.optical;
  let worldSurfaceCache: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "World geometry or surface cache not active"
  };
  let worldProbes: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "World probes not active"
  };
  let optical: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "Optical mirror/glass path not active in this scene",
    demandEvidence: opt?.demandEvidence ?? null,
    pathEvidence: opt?.pathEvidence ?? null
  };

  if (wt?.hdda && wt.surfaces && worldPos && geoNormal) {
    const paramRaw = new ArrayBuffer(48);
    const pf = new Float32Array(paramRaw);
    const pu = new Uint32Array(paramRaw);
    pf.set([worldPos[0]!, worldPos[1]!, worldPos[2]!, 1], 0);
    pf.set([geoNormal[0]!, geoNormal[1]!, geoNormal[2]!, 0], 4);
    pu.set([px, py, opt?.map ? 1 : 0, wt.hdda.coarseCapacity], 8);
    const paramBuf = device.createBuffer({
      label: "ECP2/pixel-world-params",
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const outSurfBuf = device.createBuffer({
      label: "ECP2/pixel-surface-out",
      size: 256,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const outProbeBuf = device.createBuffer({
      label: "ECP2/pixel-probe-out",
      size: 288,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const staging = device.createBuffer({
      label: "ECP2/pixel-world-staging",
      size: 544,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      device.queue.writeBuffer(paramBuf, 0, paramRaw);
      const bgSurf = device.createBindGroup({
        label: "ECP2/pixel-surface-bg",
        layout: pipes.pixelSurfaceBgl,
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 1, resource: { buffer: wt.hdda.domain } },
          { binding: 2, resource: { buffer: wt.hdda.keys } },
          { binding: 3, resource: { buffer: wt.hdda.regionData } },
          { binding: 4, resource: { buffer: wt.hdda.microRecords } },
          { binding: 5, resource: { buffer: pipes.dummyStorageBuf } },
          { binding: 6, resource: { buffer: wt.hdda.coarseFaces } },
          { binding: 7, resource: { buffer: wt.surfaces.materialCache } },
          { binding: 8, resource: { buffer: wt.surfaces.radiance } },
          { binding: 9, resource: { buffer: outSurfBuf } }
        ]
      });
      const bgProbe = device.createBindGroup({
        label: "ECP2/pixel-probe-optical-bg",
        layout: pipes.pixelProbeOpticalBgl,
        entries: [
          { binding: 0, resource: { buffer: paramBuf } },
          { binding: 1, resource: { buffer: wt.spatial } },
          { binding: 2, resource: { buffer: wt.states } },
          { binding: 3, resource: { buffer: wt.field } },
          { binding: 4, resource: (opt?.map ?? pipes.dummyUintTex).createView() },
          { binding: 5, resource: { buffer: opt?.radiance ?? pipes.dummyStorageBuf } },
          { binding: 6, resource: { buffer: outProbeBuf } }
        ]
      });
      const enc = device.createCommandEncoder({ label: "ECP2/pixel-world-lookup" });
      const pass = enc.beginComputePass({ label: "ECP2/pixel-world-lookup-pass" });
      pass.setPipeline(pipes.pixelSurfaceLookup);
      pass.setBindGroup(0, bgSurf);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(pipes.pixelProbeOpticalLookup);
      pass.setBindGroup(0, bgProbe);
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(outSurfBuf, 0, staging, 0, 256);
      enc.copyBufferToBuffer(outProbeBuf, 0, staging, 256, 288);
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ, 0, 544);
      const rawAll = staging.getMappedRange(0, 544).slice(0);
      staging.unmap();
      const uSurf = new Uint32Array(rawAll, 0, 64);
      const fSurf = new Float32Array(rawAll, 0, 64);
      const uProbe = new Uint32Array(rawAll, 256, 72);
      const fProbe = new Float32Array(rawAll, 256, 72);

      const slot = uSurf[3]!;
      const faceNames = ["+X", "-X", "+Y", "-Y", "+Z", "-Z"];
      const faces = [];
      if (slot !== 0xffffffff) {
        for (let fi = 0; fi < 6; fi++) {
          const base = 8 + fi * 8;
          const present = (uSurf[4]! & (1 << fi)) !== 0;
          if (!present) {
            continue;
          }
          faces.push({
            face: faceNames[fi],
            captured: (uSurf[base]! & 1) !== 0,
            radiance: unpackRgb9e5(uSurf[base + 1]!).map((n) => roundNum(n, 5)),
            albedo: unpackRgb9e5(uSurf[base + 2]!).map((n) => roundNum(n, 4)),
            emission: unpackRgb9e5(uSurf[base + 3]!).map((n) => roundNum(n, 5)),
            normal: unpackOct8(uSurf[base + 4]!).map((n) => roundNum(n, 4)),
            candidatePackedHex: `0x${(uSurf[base + 5]! >>> 0).toString(16)}`
          });
        }
      }
      worldSurfaceCache = {
        provenance: "posthoc_recomputed" as EcpDataProvenance,
        sourceProvenance: "actual_captured",
        frameIndex: audit.frameIndex,
        coarseCell: [uSurf[0]!, uSurf[1]!, uSurf[2]!],
        coarseSlot: slot === 0xffffffff ? null : slot,
        cellSizeMeters: roundNum(fSurf[5]!, 4),
        regionCount: uSurf[6]!,
        coarseCount: uSurf[7]!,
        faceMaskHex: `0x${(uSurf[4]! >>> 0).toString(16)}`,
        faces
      };

      const corners = [];
      for (let k = 0; k < 8; k++) {
        const o = 20 + k * 6;
        if (uProbe[o]! !== 0xffffffff) {
          corners.push({
            probeIndex: uProbe[o]!,
            position: [roundNum(fProbe[o + 1]!, 4), roundNum(fProbe[o + 2]!, 4), roundNum(fProbe[o + 3]!, 4)],
            l1C0Luma: roundNum(fProbe[o + 4]!, 5),
            chebyshevWeight: roundNum(fProbe[o + 5]!, 5)
          });
        }
      }
      worldProbes = {
        provenance: "posthoc_recomputed" as EcpDataProvenance,
        sourceProvenance: "actual_captured",
        frameIndex: audit.frameIndex,
        activeProbeCount: uProbe[9]!,
        gridOrigin: [roundNum(fProbe[10]!, 3), roundNum(fProbe[11]!, 3), roundNum(fProbe[12]!, 3)],
        gridSpacingMeters: roundNum(fProbe[13]!, 3),
        gridDims: [uProbe[14]!, uProbe[15]!, uProbe[16]!],
        sampledIrradiance: [roundNum(fProbe[0]!, 5), roundNum(fProbe[1]!, 5), roundNum(fProbe[2]!, 5)],
        sampleWeight: roundNum(fProbe[3]!, 4),
        surroundingCorners: corners
      };

      if (opt?.map) {
        const lane = uProbe[4]!;
        optical = {
          provenance: "actual_captured" as EcpDataProvenance,
          frameIndex: audit.frameIndex,
          lane: lane >= 0xfffffffe ? null : lane,
          radiance: lane < 0xfffffffe ? [roundNum(fProbe[5]!, 5), roundNum(fProbe[6]!, 5), roundNum(fProbe[7]!, 5)] : null,
          statusCode: lane < 0xfffffffe ? roundNum(fProbe[8]!, 2) : 0,
          demandEvidence: opt.demandEvidence,
          pathEvidence: opt.pathEvidence
        };
      }
    } finally {
      paramBuf.destroy();
      outSurfBuf.destroy();
      outProbeBuf.destroy();
      staging.destroy();
    }
  }

  return {
    lightingTerms,
    multiDomain,
    stageBClosure,
    screenProbe,
    worldSurfaceCache,
    worldProbes,
    optical
  };
}

export async function captureBoundedSpatialSnapshot(
  renderer: Renderer,
  camera: PerspectiveCamera,
  args: Record<string, unknown>,
  focusPixelInfo?: Record<string, unknown> | null
): Promise<Record<string, unknown>> {
  const audit = renderer.inspectAuditProducts();
  if (!audit) {
    throw new Error("ECP2: No prepared audit products yet");
  }
  const device = renderer.device;
  const pipes = getPipelines(device);
  const maxProbes = Math.max(16, Math.min(4096, Number(args.maxProbes ?? 2048)));
  const maxCells = Math.max(16, Math.min(8192, Number(args.maxCells ?? 4096)));
  const radius = Math.max(1, Math.min(200, Number(args.radius ?? 24)));

  camera.update();
  const camPos = [camera.position.x, camera.position.y, camera.position.z];
  const focusPos =
    Array.isArray(args.focusPos) && args.focusPos.length >= 3
      ? [Number(args.focusPos[0]), Number(args.focusPos[1]), Number(args.focusPos[2])]
      : Array.isArray((focusPixelInfo as { worldPos?: number[] } | null)?.worldPos)
        ? ((focusPixelInfo as { worldPos: number[] }).worldPos)
        : camPos;

  const wt = audit.transportDiagnostics?.world;
  let worldProbesOut: Array<Record<string, unknown>> = [];
  let totalProbesFound = 0;
  let voxelsOut: Array<Record<string, unknown>> = [];
  let totalVoxelsFound = 0;
  let hddaSummary: Record<string, unknown> | null = null;

  if (wt) {
    // 1. Bounded active World Probe extraction
    const pParam = device.createBuffer({ label: "ECP2/sp-probe-param", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const pCount = device.createBuffer({ label: "ECP2/sp-probe-cnt", size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const pBytes = maxProbes * 32;
    const pData = device.createBuffer({ label: "ECP2/sp-probe-data", size: pBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const pStageCnt = device.createBuffer({ label: "ECP2/sp-probe-scnt", size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const pStageData = device.createBuffer({ label: "ECP2/sp-probe-sdata", size: pBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      device.queue.writeBuffer(pParam, 0, new Uint32Array([maxProbes, 0, 0, 0]));
      device.queue.writeBuffer(pCount, 0, new Uint32Array([0, 0, 0, 0]));
      const bg = device.createBindGroup({
        label: "ECP2/sp-probe-bg",
        layout: pipes.spatialProbes.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: pParam } },
          { binding: 1, resource: { buffer: wt.spatial } },
          { binding: 2, resource: { buffer: wt.states } },
          { binding: 3, resource: { buffer: wt.field } },
          { binding: 4, resource: { buffer: pCount } },
          { binding: 5, resource: { buffer: pData } }
        ]
      });
      const enc = device.createCommandEncoder({ label: "ECP2/sp-probe-enc" });
      const pass = enc.beginComputePass({ label: "ECP2/sp-probe-pass" });
      pass.setPipeline(pipes.spatialProbes);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(WORLD_PROBE_LIMIT / 64));
      pass.end();
      enc.copyBufferToBuffer(pCount, 0, pStageCnt, 0, 16);
      enc.copyBufferToBuffer(pData, 0, pStageData, 0, pBytes);
      device.queue.submit([enc.finish()]);
      await Promise.all([pStageCnt.mapAsync(GPUMapMode.READ, 0, 16), pStageData.mapAsync(GPUMapMode.READ, 0, pBytes)]);
      totalProbesFound = new Uint32Array(pStageCnt.getMappedRange(0, 16))[0]!;
      const n = Math.min(totalProbesFound, maxProbes);
      const pf = new Float32Array(pStageData.getMappedRange(0, n * 32).slice(0));
      pStageCnt.unmap();
      pStageData.unmap();
      worldProbesOut = new Array(n);
      for (let i = 0; i < n; i++) {
        const o = i * 8;
        const flagBits = Math.round(pf[o + 7]!);
        worldProbesOut[i] = {
          slot: Math.round(pf[o + 3]!),
          pos: [roundNum(pf[o]!, 3), roundNum(pf[o + 1]!, 3), roundNum(pf[o + 2]!, 3)],
          l1C0: [roundNum(pf[o + 4]!, 4), roundNum(pf[o + 5]!, 4), roundNum(pf[o + 6]!, 4)],
          valid: (flagBits & 1) !== 0,
          dirty: (flagBits & 2) !== 0
        };
      }
    } finally {
      pParam.destroy();
      pCount.destroy();
      pData.destroy();
      pStageCnt.destroy();
      pStageData.destroy();
    }

    // 2. Bounded occupied HDDA Surface Cache cells around focusPos
    if (wt.hdda && wt.surfaces) {
      hddaSummary = {
        coarseCapacity: wt.hdda.coarseCapacity,
        hashCapacity: wt.hdda.hashCapacity,
        evidence: wt.hdda.evidence
      };
      const vParamBuf = new ArrayBuffer(32);
      new Float32Array(vParamBuf, 0, 4).set([focusPos[0]!, focusPos[1]!, focusPos[2]!, radius]);
      new Uint32Array(vParamBuf, 16, 4).set([wt.hdda.coarseCapacity, maxCells, 0, 0]);
      const vParam = device.createBuffer({ label: "ECP2/sp-vox-param", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const vCount = device.createBuffer({ label: "ECP2/sp-vox-cnt", size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
      const vBytes = maxCells * 32;
      const vData = device.createBuffer({ label: "ECP2/sp-vox-data", size: vBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const vStageCnt = device.createBuffer({ label: "ECP2/sp-vox-scnt", size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const vStageData = device.createBuffer({ label: "ECP2/sp-vox-sdata", size: vBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        device.queue.writeBuffer(vParam, 0, vParamBuf);
        device.queue.writeBuffer(vCount, 0, new Uint32Array([0, 0, 0, 0]));
        const bg = device.createBindGroup({
          label: "ECP2/sp-vox-bg",
          layout: pipes.spatialVoxels.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: vParam } },
            { binding: 1, resource: { buffer: wt.hdda.domain } },
            { binding: 2, resource: { buffer: wt.hdda.coarseCells } },
            { binding: 3, resource: { buffer: wt.hdda.coarseFaces } },
            { binding: 4, resource: { buffer: wt.surfaces.radiance } },
            { binding: 5, resource: { buffer: vCount } },
            { binding: 6, resource: { buffer: vData } }
          ]
        });
        const enc = device.createCommandEncoder({ label: "ECP2/sp-vox-enc" });
        const pass = enc.beginComputePass({ label: "ECP2/sp-vox-pass" });
        pass.setPipeline(pipes.spatialVoxels);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil(wt.hdda.coarseCapacity / 64));
        pass.end();
        enc.copyBufferToBuffer(vCount, 0, vStageCnt, 0, 16);
        enc.copyBufferToBuffer(vData, 0, vStageData, 0, vBytes);
        device.queue.submit([enc.finish()]);
        await Promise.all([vStageCnt.mapAsync(GPUMapMode.READ, 0, 16), vStageData.mapAsync(GPUMapMode.READ, 0, vBytes)]);
        totalVoxelsFound = new Uint32Array(vStageCnt.getMappedRange(0, 16))[0]!;
        const n = Math.min(totalVoxelsFound, maxCells);
        const vf = new Float32Array(vStageData.getMappedRange(0, n * 32).slice(0));
        vStageCnt.unmap();
        vStageData.unmap();
        voxelsOut = new Array(n);
        for (let i = 0; i < n; i++) {
          const o = i * 8;
          voxelsOut[i] = {
            center: [roundNum(vf[o]!, 3), roundNum(vf[o + 1]!, 3), roundNum(vf[o + 2]!, 3)],
            size: roundNum(vf[o + 3]!, 3),
            radiance: [roundNum(vf[o + 4]!, 4), roundNum(vf[o + 5]!, 4), roundNum(vf[o + 6]!, 4)],
            validFaces: Math.round(vf[o + 7]!)
          };
        }
      } finally {
        vParam.destroy();
        vCount.destroy();
        vData.destroy();
        vStageCnt.destroy();
        vStageData.destroy();
      }
    }
  }

  return {
    protocol: "eengine-spatial-snapshot-v1",
    provenance: "actual_captured" as EcpDataProvenance,
    coordinateSpace: "EEngine right-handed Y-up",
    frameIndex: audit.frameIndex,
    frameCount: renderer.frame_count,
    resolution: [audit.internalWidth, audit.internalHeight],
    camera: {
      position: camPos.map((n) => roundNum(n, 4)),
      fovDegrees: roundNum((camera.fovRadians * 180) / Math.PI, 4),
      near: camera.near,
      far: camera.far,
      viewMatrix: [...camera.viewMatrix],
      projectionMatrix: [...camera.projectionMatrix]
    },
    focusPos: focusPos.map((n) => roundNum(n, 4)),
    radiusMeters: radius,
    hddaSummary,
    worldProbes: {
      provenance: (wt ? "actual_captured" : "unavailable") as EcpDataProvenance,
      totalFound: totalProbesFound,
      returned: worldProbesOut.length,
      truncated: totalProbesFound > maxProbes,
      items: worldProbesOut
    },
    surfaceVoxels: {
      provenance: (wt?.hdda && wt.surfaces ? "actual_captured" : "unavailable") as EcpDataProvenance,
      totalFoundInRadius: totalVoxelsFound,
      returned: voxelsOut.length,
      truncated: totalVoxelsFound > maxCells,
      items: voxelsOut
    },
    optical: audit.transportDiagnostics?.optical
      ? {
          provenance: "actual_captured" as EcpDataProvenance,
          capacity: audit.transportDiagnostics.optical.capacity,
          demandEvidence: audit.transportDiagnostics.optical.demandEvidence,
          pathEvidence: audit.transportDiagnostics.optical.pathEvidence
        }
      : { provenance: "unavailable" as EcpDataProvenance, reason: "Optical transport not active" },
    focusPixel: focusPixelInfo ?? null
  };
}
