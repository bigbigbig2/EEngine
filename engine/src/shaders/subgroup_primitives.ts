/**
 * Wave 4 WebGPU 2026 geometry capability detection and arbitrary-width subgroup primitives.
 *
 * All subgroup operations execute in uniform workgroup control flow and support every hardware
 * width in `subgroupMinSize..subgroupMaxSize` (4..128) without `subgroup-size-control` or
 * hardcoded 32/64 lane assumptions. Devices without `subgroups` automatically specialize to
 * 2-barrier unordered workgroup compaction and 3-barrier 2-level ordered prefix scans (retiring
 * all 12-16 barrier Hillis-Steele loops).
 */
export interface WebGpuGeometryCapabilities {
  readonly subgroups: boolean;
  readonly subgroupId: boolean;
  readonly subgroupUniformity: boolean;
  readonly atomicVec2uMinMax: boolean;
  readonly primitiveIndex: boolean;
  readonly indirectFirstInstance: boolean;
  readonly fragmentDepth: boolean;
  readonly immediateData: boolean;
}

export function detectWebGpuGeometryCapabilities(
  device: GPUDevice,
  overrides?: Partial<WebGpuGeometryCapabilities>
): WebGpuGeometryCapabilities {
  const gpu = typeof navigator !== "undefined" ? navigator.gpu : undefined;
  const wgsl = gpu?.wgslLanguageFeatures;
  const hasFeature = (name: string): boolean => device.features.has(name as GPUFeatureName);
  const subgroupId = overrides?.subgroupId ?? (wgsl ? wgsl.has("subgroup_id") : true);
  const subgroupUniformity =
    overrides?.subgroupUniformity ?? (wgsl ? wgsl.has("subgroup_uniformity") : true);
  const subgroups =
    overrides?.subgroups ?? (hasFeature("subgroups") && subgroupId && subgroupUniformity);
  const atomicVec2uMinMax =
    overrides?.atomicVec2uMinMax ?? hasFeature("atomic-vec2u-min-max");
  const primitiveIndex = overrides?.primitiveIndex ?? hasFeature("primitive-index");
  const indirectFirstInstance =
    overrides?.indirectFirstInstance ?? hasFeature("indirect-first-instance");
  // Chrome 158 D3D12 DXC rejects Tint's emitted HLSL for `@builtin(frag_depth, greater)`
  // inside createRenderPipelineAsync (E_FAIL) when `--enable-unsafe-webgpu` exposes the
  // experimental `fragment_depth` WGSL feature. Keep disabled by default until Dawn fixes
  // D3D12 codegen; explicit override still exercises the specialized shader path.
  const fragmentDepth = overrides?.fragmentDepth ?? false;
  const maxImmediateSize = Number(
    (device.limits as GPUSupportedLimits & { maxImmediateSize?: number }).maxImmediateSize ?? 0
  );
  const hasSetImmediates =
    typeof GPURenderPassEncoder !== "undefined" &&
    "setImmediates" in GPURenderPassEncoder.prototype &&
    typeof GPUComputePassEncoder !== "undefined" &&
    "setImmediates" in GPUComputePassEncoder.prototype;
  const immediateData =
    overrides?.immediateData ??
    (maxImmediateSize >= 16 &&
      (wgsl ? wgsl.has("immediate_address_space") : false) &&
      hasSetImmediates);
  return Object.freeze({
    subgroups,
    subgroupId: subgroups && subgroupId,
    subgroupUniformity: subgroups && subgroupUniformity,
    atomicVec2uMinMax,
    primitiveIndex,
    indirectFirstInstance,
    fragmentDepth,
    immediateData
  });
}

export function geometryCapabilityKey(caps: WebGpuGeometryCapabilities): string {
  return [
    caps.subgroups ? "sg1" : "sg0",
    caps.atomicVec2uMinMax ? "a64" : "a32",
    caps.primitiveIndex ? "pi1" : "pi0",
    caps.indirectFirstInstance ? "fi1" : "fi0",
    caps.fragmentDepth ? "fd1" : "fd0",
    caps.immediateData ? "im1" : "im0"
  ].join("/");
}

/** Top-of-module WGSL enable/requires directives for arbitrary-width subgroups. */
export function subgroupDirectivesWgsl(caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity">): string {
  if (!caps.subgroups) {
    return "";
  }
  const lines = ["enable subgroups;"];
  if (caps.subgroupId) {
    lines.push("requires subgroup_id;");
  }
  if (caps.subgroupUniformity) {
    lines.push("requires subgroup_uniformity;");
  }
  return `${lines.join("\n")}\n`;
}

/** Optional entry-point parameters needed by ordered subgroup prefix scans (`subgroup_id` / `num_subgroups`). */
export function subgroupScanParamsWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId">
): string {
  if (!caps.subgroups || !caps.subgroupId) {
    return "";
  }
  return ",\n  @builtin(subgroup_id) sg_id: u32,\n  @builtin(num_subgroups) num_sg: u32";
}

/** Workgroup storage declarations for unordered compaction (0 B LDS when `subgroups` enabled). */
export function unorderedCompactLdsWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups">,
  prefix: string
): string {
  if (caps.subgroups) {
    return "";
  }
  return `var<workgroup> ${prefix}_wg_total: atomic<u32>;\nvar<workgroup> ${prefix}_wg_base: u32;\n`;
}

/**
 * Unordered boolean compaction in uniform workgroup control flow.
 * - `subgroups`: 0 barriers, 0 LDS (`subgroupBallot` + `subgroupExclusiveAdd` + `subgroupElect` single atomic).
 * - Core fallback: 2 explicit barriers + `workgroupUniformLoad` (1 global atomic per workgroup).
 */
export function unorderedCompactBoolWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups">,
  prefix: string,
  condExpr: string,
  globalAtomicPtr: string,
  outDstVar: string
): string {
  if (caps.subgroups) {
    return /* wgsl */ `
  let ${prefix}_active = (${condExpr});
  let ${prefix}_ballot = subgroupBallot(${prefix}_active);
  let ${prefix}_sg_count =
    countOneBits(${prefix}_ballot.x) +
    countOneBits(${prefix}_ballot.y) +
    countOneBits(${prefix}_ballot.z) +
    countOneBits(${prefix}_ballot.w);
  let ${prefix}_sg_rank = subgroupExclusiveAdd(select(0u, 1u, ${prefix}_active));
  var ${prefix}_sg_base = 0u;
  if (subgroupElect() && ${prefix}_sg_count != 0u) {
    ${prefix}_sg_base = atomicAdd(${globalAtomicPtr}, ${prefix}_sg_count);
  }
  let ${outDstVar} = subgroupBroadcastFirst(${prefix}_sg_base) + ${prefix}_sg_rank;`;
  }
  return /* wgsl */ `
  if (lane == 0u) {
    atomicStore(&${prefix}_wg_total, 0u);
  }
  workgroupBarrier();
  let ${prefix}_active = (${condExpr});
  var ${prefix}_rank = 0u;
  if (${prefix}_active) {
    ${prefix}_rank = atomicAdd(&${prefix}_wg_total, 1u);
  }
  workgroupBarrier();
  if (lane == 0u) {
    let ${prefix}_tot = atomicLoad(&${prefix}_wg_total);
    ${prefix}_wg_base = select(0u, atomicAdd(${globalAtomicPtr}, ${prefix}_tot), ${prefix}_tot != 0u);
  }
  let ${outDstVar} = workgroupUniformLoad(&${prefix}_wg_base) + ${prefix}_rank;`;
}

/**
 * Unordered variable-count compaction in uniform workgroup control flow.
 * - `subgroups`: 0 barriers, 0 LDS (`subgroupAdd` + `subgroupExclusiveAdd` + `subgroupElect`).
 * - Core fallback: 2 barriers + `workgroupUniformLoad`.
 */
export function unorderedCompactCountWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups">,
  prefix: string,
  countExpr: string,
  globalAtomicPtr: string,
  outBaseVar: string,
  outTotalVar?: string
): string {
  if (caps.subgroups) {
    return /* wgsl */ `
  let ${prefix}_val = (${countExpr});
  let ${prefix}_sg_total = subgroupAdd(${prefix}_val);
  let ${prefix}_sg_rank = subgroupExclusiveAdd(${prefix}_val);
  var ${prefix}_sg_base = 0u;
  if (subgroupElect() && ${prefix}_sg_total != 0u) {
    ${prefix}_sg_base = atomicAdd(${globalAtomicPtr}, ${prefix}_sg_total);
  }
  let ${outBaseVar} = subgroupBroadcastFirst(${prefix}_sg_base) + ${prefix}_sg_rank;${
    outTotalVar ? `\n  let ${outTotalVar} = ${prefix}_sg_total;` : ""
  }`;
  }
  return /* wgsl */ `
  if (lane == 0u) {
    atomicStore(&${prefix}_wg_total, 0u);
  }
  workgroupBarrier();
  let ${prefix}_val = (${countExpr});
  var ${prefix}_rank = 0u;
  if (${prefix}_val != 0u) {
    ${prefix}_rank = atomicAdd(&${prefix}_wg_total, ${prefix}_val);
  }
  workgroupBarrier();
  if (lane == 0u) {
    let ${prefix}_tot = atomicLoad(&${prefix}_wg_total);
    ${prefix}_wg_base = select(0u, atomicAdd(${globalAtomicPtr}, ${prefix}_tot), ${prefix}_tot != 0u);
  }
  let ${outBaseVar} = workgroupUniformLoad(&${prefix}_wg_base) + ${prefix}_rank;${
    outTotalVar ? `\n  let ${outTotalVar} = atomicLoad(&${prefix}_wg_total);` : ""
  }`;
}

/** Workgroup storage declarations for an ordered 64-lane exclusive prefix scan. */
export function prefixScan64LdsWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId">,
  prefix: string
): string {
  if (caps.subgroups && caps.subgroupId) {
    // Supports any hardware subgroup width >= 4 (64 / 4 = 16 subgroups max).
    return `var<workgroup> ${prefix}_sg: array<u32, 16>;\nvar<workgroup> ${prefix}_total: u32;\n`;
  }
  return `var<workgroup> ${prefix}_vals: array<u32, 64>;\nvar<workgroup> ${prefix}_grp: array<u32, 8>;\nvar<workgroup> ${prefix}_total: u32;\n`;
}

/**
 * Ordered 64-lane exclusive prefix scan in uniform workgroup control flow.
 * - `subgroups + subgroup_id`: 2 barriers, arbitrary subgroup size 4..128.
 * - Core fallback: 3-barrier 8x8 two-level scan (replaces 12-barrier Hillis-Steele).
 */
export function prefixScan64ExclusiveWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId">,
  prefix: string,
  valExpr: string,
  outExclVar: string,
  outTotalVar: string
): string {
  if (caps.subgroups && caps.subgroupId) {
    return /* wgsl */ `
  let ${prefix}_v = (${valExpr});
  let ${prefix}_sg_excl = subgroupExclusiveAdd(${prefix}_v);
  let ${prefix}_sg_sum = subgroupAdd(${prefix}_v);
  if (subgroupElect()) {
    ${prefix}_sg[sg_id] = ${prefix}_sg_sum;
  }
  workgroupBarrier();
  if (lane == 0u) {
    var ${prefix}_acc = 0u;
    let ${prefix}_n = min(num_sg, 16u);
    for (var ${prefix}_s = 0u; ${prefix}_s < ${prefix}_n; ${prefix}_s++) {
      let ${prefix}_cur = ${prefix}_sg[${prefix}_s];
      ${prefix}_sg[${prefix}_s] = ${prefix}_acc;
      ${prefix}_acc += ${prefix}_cur;
    }
    ${prefix}_total = ${prefix}_acc;
  }
  workgroupBarrier();
  let ${outExclVar} = ${prefix}_sg[sg_id] + ${prefix}_sg_excl;
  let ${outTotalVar} = workgroupUniformLoad(&${prefix}_total);`;
  }
  return /* wgsl */ `
  ${prefix}_vals[lane] = (${valExpr});
  workgroupBarrier();
  if (lane < 8u) {
    let ${prefix}_base = lane * 8u;
    var ${prefix}_acc = 0u;
    for (var ${prefix}_k = 0u; ${prefix}_k < 8u; ${prefix}_k++) {
      let ${prefix}_cur = ${prefix}_vals[${prefix}_base + ${prefix}_k];
      ${prefix}_vals[${prefix}_base + ${prefix}_k] = ${prefix}_acc;
      ${prefix}_acc += ${prefix}_cur;
    }
    ${prefix}_grp[lane] = ${prefix}_acc;
  }
  workgroupBarrier();
  if (lane == 0u) {
    var ${prefix}_acc = 0u;
    for (var ${prefix}_g = 0u; ${prefix}_g < 8u; ${prefix}_g++) {
      let ${prefix}_cur = ${prefix}_grp[${prefix}_g];
      ${prefix}_grp[${prefix}_g] = ${prefix}_acc;
      ${prefix}_acc += ${prefix}_cur;
    }
    ${prefix}_total = ${prefix}_acc;
  }
  workgroupBarrier();
  let ${outExclVar} = ${prefix}_vals[lane] + ${prefix}_grp[lane >> 3u];
  let ${outTotalVar} = workgroupUniformLoad(&${prefix}_total);`;
}

/** Workgroup storage declarations for an ordered 256-lane `vec2u` inclusive prefix scan (VSM `build_bins`). */
export function prefixScan256Vec2LdsWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId">,
  prefix: string
): string {
  if (caps.subgroups && caps.subgroupId) {
    // Supports any hardware subgroup width >= 4 (256 / 4 = 64 subgroups max).
    return `var<workgroup> ${prefix}_sg: array<vec2u, 64>;\nvar<workgroup> ${prefix}_total: vec2u;\n`;
  }
  return `var<workgroup> ${prefix}_vals: array<vec2u, 256>;\nvar<workgroup> ${prefix}_grp: array<vec2u, 16>;\nvar<workgroup> ${prefix}_total: vec2u;\n`;
}

/**
 * Ordered 256-lane `vec2u` inclusive prefix scan in uniform workgroup control flow.
 * - `subgroups + subgroup_id`: 2 barriers (replaces 16-barrier Hillis-Steele in `vsm_geometry.ts::build_bins`).
 * - Core fallback: 3-barrier 16x16 two-level scan.
 */
export function prefixScan256Vec2InclusiveWgsl(
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId">,
  prefix: string,
  valExpr: string,
  outInclVar: string,
  outTotalVar: string
): string {
  if (caps.subgroups && caps.subgroupId) {
    return /* wgsl */ `
    let ${prefix}_v = (${valExpr});
    let ${prefix}_sg_incl = vec2u(
      subgroupInclusiveAdd(${prefix}_v.x),
      subgroupInclusiveAdd(${prefix}_v.y)
    );
    let ${prefix}_sg_sum = vec2u(
      subgroupAdd(${prefix}_v.x),
      subgroupAdd(${prefix}_v.y)
    );
    if (subgroupElect()) {
      ${prefix}_sg[sg_id] = ${prefix}_sg_sum;
    }
    workgroupBarrier();
    if (lane == 0u) {
      var ${prefix}_acc = vec2u(0u);
      let ${prefix}_n = min(num_sg, 64u);
      for (var ${prefix}_s = 0u; ${prefix}_s < ${prefix}_n; ${prefix}_s++) {
        let ${prefix}_cur = ${prefix}_sg[${prefix}_s];
        ${prefix}_sg[${prefix}_s] = ${prefix}_acc;
        ${prefix}_acc += ${prefix}_cur;
      }
      ${prefix}_total = ${prefix}_acc;
    }
    workgroupBarrier();
    let ${outInclVar} = ${prefix}_sg[sg_id] + ${prefix}_sg_incl;
    let ${outTotalVar} = workgroupUniformLoad(&${prefix}_total);`;
  }
  return /* wgsl */ `
    ${prefix}_vals[lane] = (${valExpr});
    workgroupBarrier();
    if (lane < 16u) {
      let ${prefix}_base = lane * 16u;
      var ${prefix}_acc = vec2u(0u);
      for (var ${prefix}_k = 0u; ${prefix}_k < 16u; ${prefix}_k++) {
        ${prefix}_acc += ${prefix}_vals[${prefix}_base + ${prefix}_k];
        ${prefix}_vals[${prefix}_base + ${prefix}_k] = ${prefix}_acc;
      }
      ${prefix}_grp[lane] = ${prefix}_acc;
    }
    workgroupBarrier();
    if (lane == 0u) {
      var ${prefix}_acc = vec2u(0u);
      for (var ${prefix}_g = 0u; ${prefix}_g < 16u; ${prefix}_g++) {
        let ${prefix}_cur = ${prefix}_grp[${prefix}_g];
        ${prefix}_grp[${prefix}_g] = ${prefix}_acc;
        ${prefix}_acc += ${prefix}_cur;
      }
      ${prefix}_total = ${prefix}_acc;
    }
    workgroupBarrier();
    let ${outInclVar} = ${prefix}_vals[lane] + ${prefix}_grp[lane >> 4u];
    let ${outTotalVar} = workgroupUniformLoad(&${prefix}_total);`;
}
