/**
 * Stage 2 on-demand, strictly bounded GPU readback helpers for:
 *   1. Single-pixel lighting-term closure and UnifiedTransportPass CWBVH-8 3-state inspection
 *   2. Bounded spatial snapshots (`spatial_snapshot`) for Rerun
 *
 * Strictly lazy-compiled and zero-cost when uncalled (0 passes, 0 resident VRAM).
 */
import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { Renderer } from "../render/pipeline/RendererCore.js";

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

const TRANSPORT_PIXEL_READ_WGSL = /* wgsl */ `
struct TransportReadParams {
  coord: vec2u,
  pad: vec2u,
}

@group(0) @binding(0) var diffuseTex: texture_2d<f32>;
@group(0) @binding(1) var specularTex: texture_2d<f32>;
@group(0) @binding(2) var statusTex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> params: TransportReadParams;
@group(0) @binding(4) var<storage, read_write> outValues: array<vec4f, 3>;

@compute @workgroup_size(1)
fn main() {
  let diffDims = textureDimensions(diffuseTex);
  let specDims = textureDimensions(specularTex);
  let statusDims = textureDimensions(statusTex);
  let dc = min(params.coord, max(diffDims, vec2u(1u)) - vec2u(1u));
  let spc = min(params.coord, max(specDims, vec2u(1u)) - vec2u(1u));
  let stc = min(params.coord, max(statusDims, vec2u(1u)) - vec2u(1u));
  outValues[0] = textureLoad(diffuseTex, vec2i(dc), 0);
  outValues[1] = textureLoad(specularTex, vec2i(spc), 0);
  outValues[2] = textureLoad(statusTex, vec2i(stc), 0);
}
`;

interface TransportReadPipelines {
  readonly readPixel: GPUComputePipeline;
  readonly bgl: GPUBindGroupLayout;
}

const pipelineCache = new WeakMap<GPUDevice, TransportReadPipelines>();

function getTransportReadPipelines(device: GPUDevice): TransportReadPipelines {
  const existing = pipelineCache.get(device);
  if (existing) {
    return existing;
  }
  const bgl = device.createBindGroupLayout({
    label: "ECP2/unified-transport-pixel-bgl",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const readPixel = device.createComputePipeline({
    label: "ECP2/unified-transport-pixel-read",
    layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    compute: {
      module: device.createShaderModule({ label: "ECP2/unified-transport-pixel-wgsl", code: TRANSPORT_PIXEL_READ_WGSL }),
      entryPoint: "main"
    }
  });
  const created = { readPixel, bgl };
  pipelineCache.set(device, created);
  return created;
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
  _worldPos: readonly number[] | null,
  _geoNormal: readonly number[] | null,
  preExposure: number,
  preTaaRgb: readonly number[] | null
): Promise<Record<string, unknown>> {
  const audit = renderer.inspectAuditProducts();
  if (!audit) {
    return { provenance: "unavailable", reason: "No prepared audit products" };
  }
  const device = renderer.device;
  const invExp = 1 / Math.max(preExposure, 1e-20);

  // 1. Exact single-pixel Lighting Terms (Stage A Energy Closure)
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
      : {
          provenance: "unavailable" as EcpDataProvenance,
          reason: "requires armed lighting_terms + taa.input tap on an opaque pixel"
        };

  // 3. Stage 2/3 UnifiedTransportPass CWBVH-8 permanent contract (diffuse irradiance, specular radiance+dist, 3-state status)
  const td = audit.transportDiagnostics;
  let unifiedTransport: Record<string, unknown> = {
    provenance: "unavailable" as EcpDataProvenance,
    reason: "UnifiedTransportPass inactive on this frame"
  };
  if (td?.diffuseIncidentTexture && td.specularIncidentTexture && td.statusTexture) {
    const pipes = getTransportReadPipelines(device);
    const traceX = Math.min(
      td.diffuseIncidentTexture.width - 1,
      Math.floor((px * td.diffuseIncidentTexture.width) / Math.max(1, audit.internalWidth))
    );
    const traceY = Math.min(
      td.diffuseIncidentTexture.height - 1,
      Math.floor((py * td.diffuseIncidentTexture.height) / Math.max(1, audit.internalHeight))
    );
    const paramBuf = device.createBuffer({
      label: "ECP2/unified-transport-param",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const outBuf = device.createBuffer({
      label: "ECP2/unified-transport-out",
      size: 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const staging = device.createBuffer({
      label: "ECP2/unified-transport-staging",
      size: 48,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      device.queue.writeBuffer(paramBuf, 0, new Uint32Array([traceX, traceY, 0, 0]));
      const bg = device.createBindGroup({
        label: "ECP2/unified-transport-bg",
        layout: pipes.bgl,
        entries: [
          { binding: 0, resource: td.diffuseIncidentTexture.createView() },
          { binding: 1, resource: td.specularIncidentTexture.createView() },
          { binding: 2, resource: td.statusTexture.createView() },
          { binding: 3, resource: { buffer: paramBuf } },
          { binding: 4, resource: { buffer: outBuf } }
        ]
      });
      const enc = device.createCommandEncoder({ label: "ECP2/unified-transport-enc" });
      const pass = enc.beginComputePass({ label: "ECP2/unified-transport-pass" });
      pass.setPipeline(pipes.readPixel);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(outBuf, 0, staging, 0, 48);
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ, 0, 48);
      const vals = new Float32Array(staging.getMappedRange(0, 48).slice(0));
      staging.unmap();
      unifiedTransport = {
        provenance: "actual_captured" as EcpDataProvenance,
        frameIndex: audit.frameIndex,
        traceCoord: [traceX, traceY],
        traceExtent: [td.diffuseIncidentTexture.width, td.diffuseIncidentTexture.height],
        traceScale: td.traceScale ?? 4,
        diffuseIncidentIrradiance: [roundNum(vals[0]!, 5), roundNum(vals[1]!, 5), roundNum(vals[2]!, 5)],
        skyVisibility: roundNum(vals[3]!, 5),
        specularIncidentRadiance: [roundNum(vals[4]!, 5), roundNum(vals[5]!, 5), roundNum(vals[6]!, 5)],
        specularHitDistanceMeters: vals[7]! >= 0 ? roundNum(vals[7]!, 4) : null,
        hasFiniteSpecularHit: vals[7]! >= 0,
        statusResolved: roundNum(vals[8]!, 5),
        statusTransparent: roundNum(vals[9]!, 5),
        statusUnresolved: roundNum(vals[10]!, 5),
        specularVisibility: roundNum(vals[11]!, 5)
      };
    } finally {
      paramBuf.destroy();
      outBuf.destroy();
      staging.destroy();
    }
  }

  return {
    lightingTerms,
    multiDomain,
    stageBClosure,
    unifiedTransport,
    screenProbe: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Retired in Stage 2: ScreenProbeGather excised; replaced by UnifiedTransportPass"
    },
    worldSurfaceCache: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Retired in Stage 2: HddaSurfaceCache excised; Stage 3 multi-bounce slot open"
    },
    worldProbes: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Retired in Stage 2: WorldProbeField excised; Stage 3 multi-bounce slot open"
    },
    optical: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Stage 2 specular baseline reported under unifiedTransport; Stage 3 multi-bounce optics pending"
    }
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
  const radius = Math.max(1, Math.min(200, Number(args.radius ?? 24)));
  camera.update();
  const camPos = [camera.position.x, camera.position.y, camera.position.z];
  const focusPos =
    Array.isArray(args.focusPos) && args.focusPos.length >= 3
      ? [Number(args.focusPos[0]), Number(args.focusPos[1]), Number(args.focusPos[2])]
      : Array.isArray((focusPixelInfo as { worldPos?: number[] } | null)?.worldPos)
        ? (focusPixelInfo as { worldPos: number[] }).worldPos
        : camPos;

  const td = audit.transportDiagnostics;
  return {
    protocol: "eengine-spatial-snapshot-v2",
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
    unifiedTransport: td?.diffuseIncidentTexture
      ? {
          provenance: "actual_captured" as EcpDataProvenance,
          traceExtent: [td.diffuseIncidentTexture.width, td.diffuseIncidentTexture.height],
          traceScale: td.traceScale ?? 4,
          contract: "Stage-3 UnifiedTransportProduct (diffuseIrradiance+V_diff, specularRadiance+finiteHitDistM, 3-state status+V_spec)"
        }
      : { provenance: "unavailable" as EcpDataProvenance, reason: "UnifiedTransportPass inactive" },
    worldProbes: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Retired in Stage 2 (WorldProbeField excised)",
      totalFound: 0,
      returned: 0,
      truncated: false,
      items: []
    },
    surfaceVoxels: {
      provenance: "unavailable" as EcpDataProvenance,
      reason: "Retired in Stage 2 (HddaSurfaceCache excised)",
      totalFoundInRadius: 0,
      returned: 0,
      truncated: false,
      items: []
    },
    focusPixel: focusPixelInfo ?? null
  };
}
