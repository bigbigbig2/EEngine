/**
 * Real Runtime Pipeline & WGSL Introspection Audit (Stage 2 / S4).
 *
 * Dynamically inspects ACTUAL compiled/registered production `GPUBindGroupLayoutDescriptor`s,
 * ACTUAL final fragment WGSL strings, and ACTUAL per-frame bound/executed pipeline instances
 * on a live `GPUDevice` to verify:
 *   1. WebGPU Core-8 storage buffer budget (`<= 8` `storage` + `read-only-storage` per stage).
 *   2. Static Structural Early-Z compliance (`0` fragment `storage` bindings and `0` WGSL
 *      `var<storage, read_write>` UAVs on every depth-writing primary visibility raster pipeline).
 *   3. Exact distinction between `preparedPipelineCount` (compiled/registered on device) and
 *      `executedInLastFrameCount` (actually bound & executed in the last completed render frame).
 *
 * Zero hardcoded compliance booleans or constants: if 0 pipelines have been audited on a device,
 * compliance booleans report `false` and storage counts report `0`.
 */

import { CORE8_MAX_STORAGE_BUFFERS_PER_STAGE } from "../world/Core8WorldAbi.js";

const STAGE_VERTEX = 1; // GPUShaderStage.VERTEX
const STAGE_FRAGMENT = 2; // GPUShaderStage.FRAGMENT
const STAGE_COMPUTE = 4; // GPUShaderStage.COMPUTE

export const EARLY_Z_STATIC_AUDIT_NOTE =
  "Static structural guarantee (0 fragment writable storage bindings and 0 WGSL var<storage, read_write> UAVs on depth-writing primary visibility shaders); hardware Early-Z counter verification requires an external GPU profiler (e.g. NVIDIA Nsight Graphics).";

export interface StageStorageCounts {
  readonly vertexStorage: number;
  readonly fragmentStorage: number;
  readonly computeStorage: number;
  readonly maxStageStorage: number;
  readonly fragmentWritableStorage: number;
}

export interface AuditedPipelineRecord {
  readonly auditKey: string;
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
  readonly executedInLastFrame: boolean;
  readonly totalExecutionCount: number;
}

export interface RuntimePipelineAuditSnapshot {
  /** Alias of `preparedPipelineCount` retained for diagnostic compatibility. */
  readonly pipelineCount: number;
  /** Total production pipelines compiled/registered on this GPUDevice. */
  readonly preparedPipelineCount: number;
  /** Production pipelines actually bound & executed during the last completed rendered frame. */
  readonly executedInLastFrameCount: number;
  readonly primaryVisibilityPipelineCount: number;
  readonly executedPrimaryVisibilityInLastFrameCount: number;
  readonly maxObservedStorageBuffersPerStage: number;
  readonly maxExecutedStorageBuffersPerStage: number;
  readonly deviceLimitStorageBuffersPerStage: number;
  readonly core8Compliant: boolean;
  readonly fragmentUavFree: boolean;
  readonly hardwareEarlyZPreserved: boolean;
  readonly earlyZVerificationMethod: "static_layout_and_wgsl_uav_audit";
  readonly earlyZNote: string;
  readonly lastAuditedFrameIndex: number;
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

interface StoredAuditEntry {
  readonly base: Omit<AuditedPipelineRecord, "executedInLastFrame" | "totalExecutionCount">;
  totalExecutionCount: number;
}

class DevicePipelineAuditRegistry {
  readonly byKey = new Map<string, StoredAuditEntry>();
  readonly objectToKey = new WeakMap<object, string>();
  activeFrameKeys: Set<string> | null = null;
  activeFrameIndex = -1;
  lastFrameKeys = new Set<string>();
  lastAuditedFrameIndex = -1;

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
    const auditKey = `${input.kind}:${label}:${counts.vertexStorage}:${counts.fragmentStorage}:${counts.computeStorage}:${Number(isPrimaryVisibility)}`;
    let existing = this.byKey.get(auditKey);
    if (existing === undefined) {
      existing = {
        base: {
          auditKey,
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
        },
        totalExecutionCount: 0
      };
      this.byKey.set(auditKey, existing);
    }
    return Object.freeze({
      ...existing.base,
      executedInLastFrame: this.lastFrameKeys.has(auditKey),
      totalExecutionCount: existing.totalExecutionCount
    });
  }

  bindObject(auditKey: string, pipelineObject: object): void {
    if (this.byKey.has(auditKey)) {
      this.objectToKey.set(pipelineObject, auditKey);
    }
  }

  beginFrame(frameIndex: number): void {
    this.activeFrameIndex = frameIndex;
    this.activeFrameKeys = new Set<string>();
  }

  endFrame(commit: boolean): void {
    if (this.activeFrameKeys !== null && commit) {
      this.lastFrameKeys = this.activeFrameKeys;
      this.lastAuditedFrameIndex = this.activeFrameIndex;
    }
    this.activeFrameKeys = null;
  }

  noteExecuted(target: object | string | null | undefined): void {
    if (!target) {
      return;
    }
    let key: string | undefined;
    if (typeof target === "string") {
      key = target;
    } else if ("auditKey" in target && typeof (target as { auditKey?: unknown }).auditKey === "string") {
      key = (target as { auditKey: string }).auditKey;
    } else {
      key = this.objectToKey.get(target);
    }
    if (key === undefined) {
      return;
    }
    const entry = this.byKey.get(key);
    if (entry === undefined) {
      return;
    }
    entry.totalExecutionCount++;
    if (this.activeFrameKeys !== null) {
      this.activeFrameKeys.add(key);
    } else {
      this.lastFrameKeys.add(key);
    }
  }

  snapshot(device: GPUDevice): RuntimePipelineAuditSnapshot {
    const deviceLimit = Number(
      device.limits?.maxStorageBuffersPerShaderStage ?? CORE8_MAX_STORAGE_BUFFERS_PER_STAGE
    );
    const activeSet = this.activeFrameKeys ?? this.lastFrameKeys;
    const pipelines: AuditedPipelineRecord[] = Array.from(this.byKey.values())
      .map((entry) =>
        Object.freeze({
          ...entry.base,
          executedInLastFrame: activeSet.has(entry.base.auditKey),
          totalExecutionCount: entry.totalExecutionCount
        })
      )
      .sort((a, b) => b.maxStageStorage - a.maxStageStorage || a.label.localeCompare(b.label));

    let maxObserved = 0;
    let maxExecuted = 0;
    let primaryCount = 0;
    let executedCount = 0;
    let executedPrimaryCount = 0;
    const violations: string[] = [];
    let primaryViolationCount = 0;

    for (const p of pipelines) {
      if (p.maxStageStorage > maxObserved) {
        maxObserved = p.maxStageStorage;
      }
      if (p.executedInLastFrame) {
        executedCount++;
        if (p.maxStageStorage > maxExecuted) {
          maxExecuted = p.maxStageStorage;
        }
        if (p.isPrimaryVisibility) {
          executedPrimaryCount++;
        }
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
      preparedPipelineCount: pipelines.length,
      executedInLastFrameCount: executedCount,
      primaryVisibilityPipelineCount: primaryCount,
      executedPrimaryVisibilityInLastFrameCount: executedPrimaryCount,
      maxObservedStorageBuffersPerStage: maxObserved,
      maxExecutedStorageBuffersPerStage: maxExecuted,
      deviceLimitStorageBuffersPerStage: deviceLimit,
      core8Compliant: pipelines.length > 0 && violations.length === 0,
      fragmentUavFree: primaryCount > 0 && primaryViolationCount === 0,
      hardwareEarlyZPreserved: primaryCount > 0 && primaryViolationCount === 0,
      earlyZVerificationMethod: "static_layout_and_wgsl_uav_audit",
      earlyZNote: EARLY_Z_STATIC_AUDIT_NOTE,
      lastAuditedFrameIndex: this.lastAuditedFrameIndex,
      violations: Object.freeze(violations),
      pipelines: Object.freeze(pipelines)
    });
  }

  reset(): void {
    this.byKey.clear();
    this.activeFrameKeys = null;
    this.activeFrameIndex = -1;
    this.lastFrameKeys.clear();
    this.lastAuditedFrameIndex = -1;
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

/** Associate a compiled `GPURenderPipeline` or `GPUComputePipeline` handle with its audit record. */
export function bindProductionPipelineObject(
  device: GPUDevice,
  recordOrKey: AuditedPipelineRecord | string,
  pipelineObject: GPURenderPipeline | GPUComputePipeline
): void {
  const key = typeof recordOrKey === "string" ? recordOrKey : recordOrKey.auditKey;
  registryFor(device).bindObject(key, pipelineObject);
}

/** Record that a registered production pipeline was actually bound & executed in the active frame. */
export function noteProductionPipelineExecuted(
  device: GPUDevice,
  pipelineOrRecord: GPURenderPipeline | GPUComputePipeline | AuditedPipelineRecord | string | null | undefined
): void {
  registryFor(device).noteExecuted(pipelineOrRecord ?? undefined);
}

/** Open per-frame executed-pipeline tracking for a production render frame. */
export function beginProductionPipelineAuditFrame(device: GPUDevice, frameIndex: number): void {
  registryFor(device).beginFrame(frameIndex);
}

/** Commit or discard per-frame executed-pipeline tracking when the render frame finishes encoding. */
export function endProductionPipelineAuditFrame(device: GPUDevice, commit = true): void {
  registryFor(device).endFrame(commit);
}

/** Snapshot all actually audited production pipelines on `device` (never hardcoded). */
export function snapshotRuntimePipelineAudit(device: GPUDevice): RuntimePipelineAuditSnapshot {
  return registryFor(device).snapshot(device);
}

/** Reset audit state for a device (only used in isolated unit test teardown). */
export function resetRuntimePipelineAudit(device: GPUDevice): void {
  deviceAuditRegistries.get(device)?.reset();
}
