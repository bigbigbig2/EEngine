/**
 * Real Runtime Pipeline & WGSL Introspection Audit (Stage 2 / S4).
 *
 * Dynamically inspects ACTUAL compiled/registered production `GPUBindGroupLayoutDescriptor`s
 * and ACTUAL final fragment WGSL strings on a live `GPUDevice` to verify:
 *   1. WebGPU Core-8 storage buffer budget (`<= 8` `storage` + `read-only-storage` per stage).
 *   2. Hardware Early-Z compliance (`0` fragment `storage` / `var<storage, read_write>` UAVs on
 *      every depth-writing primary visibility raster pipeline).
 *
 * Zero hardcoded compliance booleans or constants: if 0 pipelines have been audited on a device,
 * compliance booleans report `false` and `maxObservedStorageBuffersPerStage` reports `0`.
 */

import { CORE8_MAX_STORAGE_BUFFERS_PER_STAGE } from "../world/Core8WorldAbi.js";

const STAGE_VERTEX = 1; // GPUShaderStage.VERTEX
const STAGE_FRAGMENT = 2; // GPUShaderStage.FRAGMENT
const STAGE_COMPUTE = 4; // GPUShaderStage.COMPUTE

export interface StageStorageCounts {
  readonly vertexStorage: number;
  readonly fragmentStorage: number;
  readonly computeStorage: number;
  readonly maxStageStorage: number;
  readonly fragmentWritableStorage: number;
}

export interface AuditedPipelineRecord {
  readonly label: string;
  readonly kind: "compute" | "render";
  readonly vertexStorage: number;
  readonly fragmentStorage: number;
  readonly computeStorage: number;
  readonly maxStageStorage: number;
  readonly compliantCore8: boolean;
  readonly isPrimaryVisibility: boolean;
  readonly fragmentWritableStorage: number;
  readonly fragmentWgslHasReadWriteStorage: boolean;
  readonly earlyZPreserved: boolean;
}

export interface RuntimePipelineAuditSnapshot {
  readonly pipelineCount: number;
  readonly primaryVisibilityPipelineCount: number;
  readonly maxObservedStorageBuffersPerStage: number;
  readonly deviceLimitStorageBuffersPerStage: number;
  readonly core8Compliant: boolean;
  readonly fragmentUavFree: boolean;
  readonly hardwareEarlyZPreserved: boolean;
  readonly violations: readonly string[];
  readonly pipelines: readonly AuditedPipelineRecord[];
}

export interface PipelineAuditRegistration {
  readonly label: string;
  readonly kind: "compute" | "render";
  readonly layoutDescriptors: readonly GPUBindGroupLayoutDescriptor[];
  readonly fragmentWgsl?: string;
  readonly isPrimaryVisibility?: boolean;
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments from WGSL source
 * so static UAV scans inspect actual executable declarations rather than comments.
 */
export function stripWgslComments(wgslSource: string): string {
  return wgslSource
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
}

/**
 * Inspect actual final WGSL fragment source for any `var<storage, read_write>` declaration.
 * Returns `true` if a writable storage UAV is declared in executable WGSL code.
 */
export function scanWgslForReadWriteStorageUav(wgslSource: string): boolean {
  const stripped = stripWgslComments(wgslSource);
  return /\bvar\s*<\s*storage\s*,\s*read_write\s*>/.test(stripped);
}

/**
 * Count actual `storage` + `read-only-storage` buffer bindings per shader stage
 * directly from the compiled `GPUBindGroupLayoutDescriptor` entries.
 */
export function countStorageBuffersPerStage(
  layoutDescriptors: readonly GPUBindGroupLayoutDescriptor[]
): StageStorageCounts {
  let vertexStorage = 0;
  let fragmentStorage = 0;
  let computeStorage = 0;
  let fragmentWritableStorage = 0;

  for (const group of layoutDescriptors) {
    for (const entry of group.entries) {
      const bufType = entry.buffer?.type;
      if (bufType !== "storage" && bufType !== "read-only-storage") {
        continue;
      }
      const vis = entry.visibility;
      if ((vis & STAGE_VERTEX) !== 0) {
        vertexStorage++;
      }
      if ((vis & STAGE_FRAGMENT) !== 0) {
        fragmentStorage++;
        if (bufType === "storage") {
          fragmentWritableStorage++;
        }
      }
      if ((vis & STAGE_COMPUTE) !== 0) {
        computeStorage++;
      }
    }
  }

  return Object.freeze({
    vertexStorage,
    fragmentStorage,
    computeStorage,
    maxStageStorage: Math.max(vertexStorage, fragmentStorage, computeStorage),
    fragmentWritableStorage
  });
}

class DevicePipelineAuditRegistry {
  readonly byKey = new Map<string, AuditedPipelineRecord>();

  record(device: GPUDevice, input: PipelineAuditRegistration): AuditedPipelineRecord {
    const counts = countStorageBuffersPerStage(input.layoutDescriptors);
    const effectiveLimit = Math.min(
      CORE8_MAX_STORAGE_BUFFERS_PER_STAGE,
      Number(device.limits?.maxStorageBuffersPerShaderStage ?? CORE8_MAX_STORAGE_BUFFERS_PER_STAGE)
    );
    const compliantCore8 = counts.maxStageStorage <= effectiveLimit;
    const isPrimaryVisibility = input.isPrimaryVisibility === true;
    const fragmentWgslHasReadWriteStorage =
      input.kind === "render" && typeof input.fragmentWgsl === "string"
        ? scanWgslForReadWriteStorageUav(input.fragmentWgsl)
        : false;
    const earlyZPreserved = isPrimaryVisibility
      ? counts.fragmentWritableStorage === 0 && !fragmentWgslHasReadWriteStorage
      : true;

    const label = input.label.trim().length > 0 ? input.label.trim() : `${input.kind}-unnamed`;
    const record: AuditedPipelineRecord = Object.freeze({
      label,
      kind: input.kind,
      vertexStorage: counts.vertexStorage,
      fragmentStorage: counts.fragmentStorage,
      computeStorage: counts.computeStorage,
      maxStageStorage: counts.maxStageStorage,
      compliantCore8,
      isPrimaryVisibility,
      fragmentWritableStorage: counts.fragmentWritableStorage,
      fragmentWgslHasReadWriteStorage,
      earlyZPreserved
    });

    const key = `${input.kind}:${label}:${counts.vertexStorage}:${counts.fragmentStorage}:${counts.computeStorage}:${Number(isPrimaryVisibility)}`;
    this.byKey.set(key, record);
    return record;
  }

  snapshot(device: GPUDevice): RuntimePipelineAuditSnapshot {
    const deviceLimit = Number(
      device.limits?.maxStorageBuffersPerShaderStage ?? CORE8_MAX_STORAGE_BUFFERS_PER_STAGE
    );
    const pipelines = Array.from(this.byKey.values()).sort((a, b) =>
      b.maxStageStorage - a.maxStageStorage || a.label.localeCompare(b.label)
    );
    let maxObserved = 0;
    let primaryCount = 0;
    const violations: string[] = [];
    let primaryViolationCount = 0;

    for (const p of pipelines) {
      if (p.maxStageStorage > maxObserved) {
        maxObserved = p.maxStageStorage;
      }
      if (!p.compliantCore8) {
        violations.push(
          `Core-8 storage limit exceeded in ${p.label}: maxStage=${p.maxStageStorage} (v=${p.vertexStorage}, f=${p.fragmentStorage}, c=${p.computeStorage}) > ${Math.min(CORE8_MAX_STORAGE_BUFFERS_PER_STAGE, deviceLimit)}`
        );
      }
      if (p.isPrimaryVisibility) {
        primaryCount++;
        if (!p.earlyZPreserved) {
          primaryViolationCount++;
          violations.push(
            `Early-Z UAV violation in primary visibility ${p.label}: fragWriteStorage=${p.fragmentWritableStorage}, wgslReadWrite=${String(p.fragmentWgslHasReadWriteStorage)}`
          );
        }
      }
    }

    return Object.freeze({
      pipelineCount: pipelines.length,
      primaryVisibilityPipelineCount: primaryCount,
      maxObservedStorageBuffersPerStage: maxObserved,
      deviceLimitStorageBuffersPerStage: deviceLimit,
      core8Compliant: pipelines.length > 0 && violations.length === 0,
      fragmentUavFree: primaryCount > 0 && primaryViolationCount === 0,
      hardwareEarlyZPreserved: primaryCount > 0 && primaryViolationCount === 0,
      violations: Object.freeze(violations),
      pipelines: Object.freeze(pipelines)
    });
  }
}

const deviceAuditRegistries = new WeakMap<GPUDevice, DevicePipelineAuditRegistry>();

function registryFor(device: GPUDevice): DevicePipelineAuditRegistry {
  let reg = deviceAuditRegistries.get(device);
  if (reg === undefined) {
    reg = new DevicePipelineAuditRegistry();
    deviceAuditRegistries.set(device, reg);
  }
  return reg;
}

/** Register an actual compiled/prepared production pipeline for live Core-8 & Early-Z introspection. */
export function recordProductionPipelineAudit(
  device: GPUDevice,
  input: PipelineAuditRegistration
): AuditedPipelineRecord {
  return registryFor(device).record(device, input);
}

/** Snapshot all actually audited production pipelines on `device` (never hardcoded). */
export function snapshotRuntimePipelineAudit(device: GPUDevice): RuntimePipelineAuditSnapshot {
  return registryFor(device).snapshot(device);
}

/** Reset audit state for a device (only used in isolated unit test teardown). */
export function resetRuntimePipelineAudit(device: GPUDevice): void {
  deviceAuditRegistries.get(device)?.byKey.clear();
}
