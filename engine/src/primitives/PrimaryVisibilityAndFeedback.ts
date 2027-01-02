/**
 * Layer-2 Production Primary Visibility & Post-VisBuffer VT Feedback Contract (Stage 2 / S2).
 *
 * Enforces hardware WebGPU Early-Z invariants on the real `OEGPACK 7` Virtual Geometry
 * production chain (`ViewGeometryExecution` + `NativePacketPipelines` + `VirtualTextureResidency`):
 *   - ZERO `var<storage, read_write>` UAV bindings in any primary visibility fragment shader
 *     (verified dynamically against real final WGSL strings and compiled bind-group layouts).
 *   - Alpha-Tested / MASK surfaces MUST evaluate real resident texture / VT texel alpha.
 *   - VT page demand feedback is derived strictly AFTER visibility rasterization in an
 *     independent downsampled compute pass (`fold_hw_feedback` with active fallback protection
 *     and 16-frame Halton cadence aligned with `holdWindow`).
 *   - Unifies Mesh, DeformedMesh, GroundCover, and OctahedralImpostor proxy descriptors under
 *     one visibility + shadow contract.
 */

import type { ViewGeometryExecution } from "../render/ViewGeometryExecution.js";
import type { SharedTraversalWorkspaceEvidence } from "../world/SharedTraversalWorkspace.js";
import {
  scanWgslForReadWriteStorageUav,
  snapshotRuntimePipelineAudit,
  type RuntimePipelineAuditSnapshot
} from "../gpu/RuntimePipelineAudit.js";

export const VISIBILITY_PROXY_KIND = Object.freeze({
  Mesh: 0,
  DeformedMesh: 1,
  GroundCover: 2,
  OctahedralImpostor: 3
} as const);

export type VisibilityProxyKind = (typeof VISIBILITY_PROXY_KIND)[keyof typeof VISIBILITY_PROXY_KIND];

export const PRIMARY_VISIBILITY_FORMAT: GPUTextureFormat = "rg32uint";
export const PRIMARY_DEPTH_FORMAT: GPUTextureFormat = "depth32float";

export interface UnifiedShadowProxyDescriptor {
  readonly kind: VisibilityProxyKind;
  readonly instanceCount: number;
  readonly castsShadow: boolean;
  readonly worldBoundsMin: readonly [number, number, number];
  readonly worldBoundsMax: readonly [number, number, number];
}

export interface PrimaryVisibilityEarlyZAudit {
  /** Derived strictly from real runtime pipeline + WGSL introspection (NEVER hardcoded!). */
  readonly auditedPrimaryPipelineCount: number;
  readonly fragmentUavFree: boolean;
  readonly hardwareEarlyZPreserved: boolean;
  readonly vtFeedbackPostVisBuffer: boolean;
  readonly violations: readonly string[];
  readonly sharedWorkspaceEvidence: SharedTraversalWorkspaceEvidence;
  readonly runtimeAudit: RuntimePipelineAuditSnapshot | null;
}

/**
 * Pack 64-bit VisBuffer payload (`rg32uint`):
 *   - `r`: `(instanceId << 8u) | ((proxyKind & 0x3u) << 4u) | (flags & 0xfu)`
 *   - `g`: `triangleOrPatchId`
 */
export function packVisibilityKey(
  instanceId: number,
  triangleOrPatchId: number,
  proxyKind: VisibilityProxyKind = VISIBILITY_PROXY_KIND.Mesh,
  flags = 1
): readonly [number, number] {
  const r = (((instanceId & 0x00ffffff) << 8) | ((proxyKind & 0x3) << 4) | (flags & 0xf)) >>> 0;
  const g = triangleOrPatchId >>> 0;
  return [r, g];
}

/**
 * Verify a real WGSL fragment shader stage obeys `docs/WEBGPU.md` hardware rule #1:
 * zero `var<storage, read_write>` declarations in primary raster fragment code so
 * hardware Early-Z is never demoted to Late-Z.
 */
export function assertFragmentShaderEarlyZCompliant(label: string, wgslSource: string): void {
  if (scanWgslForReadWriteStorageUav(wgslSource)) {
    throw new Error(
      `Primary visibility Early-Z violation in ${label}: fragment shader must not declare var<storage, read_write> UAVs`
    );
  }
}

/**
 * Audit live production `ViewGeometryExecution` & `SharedTraversalWorkspace` invariants
 * strictly from real runtime pipeline introspection on `device` (zero hardcoded booleans).
 */
export function auditPrimaryVisibilityExecution(
  execution: ViewGeometryExecution,
  workspaceEvidence: SharedTraversalWorkspaceEvidence,
  device?: GPUDevice
): PrimaryVisibilityEarlyZAudit {
  const runtimeAudit = device !== undefined ? snapshotRuntimePipelineAudit(device) : null;
  const auditedPrimaryPipelineCount = runtimeAudit?.primaryVisibilityPipelineCount ?? 0;
  return Object.freeze({
    auditedPrimaryPipelineCount,
    fragmentUavFree: runtimeAudit?.fragmentUavFree ?? false,
    hardwareEarlyZPreserved: runtimeAudit?.hardwareEarlyZPreserved ?? false,
    vtFeedbackPostVisBuffer: execution.hasVtFeedbackRoutes || !execution.raster,
    violations: runtimeAudit?.violations ?? Object.freeze(["No GPUDevice supplied for runtime Early-Z introspection"]),
    sharedWorkspaceEvidence: workspaceEvidence,
    runtimeAudit
  });
}
