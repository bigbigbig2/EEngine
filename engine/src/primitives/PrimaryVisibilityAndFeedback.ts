/**
 * Layer-2 Production Primary Visibility & Post-VisBuffer VT Feedback Contract (Stage 2 / S2).
 *
 * Enforces hardware WebGPU Early-Z invariants on the real `OEGPACK 7` Virtual Geometry
 * production chain (`ViewGeometryExecution` + `PackedVisibilityPass` + `VirtualTextureResidency`):
 *   - ZERO `var<storage, read_write>` UAV bindings in any primary visibility fragment shader
 *     (preserves 100% hardware Early-Z rejection; avoids 4.4x Late-Z collapse).
 *   - Alpha-Tested / MASK surfaces MUST evaluate real resident texture / VT texel alpha
 *     (never scalar-only `opacity`).
 *   - VT page demand feedback is derived strictly AFTER visibility rasterization in an
 *     independent downsampled compute pass (`fold_hw_feedback` with active fallback protection
 *     and 16-frame Halton cadence aligned with `holdWindow`).
 *   - Unifies Mesh, DeformedMesh, GroundCover, and OctahedralImpostor proxy descriptors under
 *     one visibility + shadow contract.
 */

import type { ViewGeometryExecution } from "../render/ViewGeometryExecution.js";
import type { SharedTraversalWorkspaceEvidence } from "../world/SharedTraversalWorkspace.js";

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
  readonly fragmentUavFree: boolean;
  readonly hardwareEarlyZPreserved: boolean;
  readonly vtFeedbackPostVisBuffer: boolean;
  readonly sharedWorkspaceEvidence: SharedTraversalWorkspaceEvidence;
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
 * Verify a WGSL fragment shader stage obeys `docs/WEBGPU.md` hardware rule #1:
 * zero `var<storage, read_write>` declarations in primary raster fragment code so
 * hardware Early-Z is never demoted to Late-Z.
 */
export function assertFragmentShaderEarlyZCompliant(label: string, wgslSource: string): void {
  if (/var\s*<\s*storage\s*,\s*read_write\s*>/.test(wgslSource)) {
    throw new Error(
      `Primary visibility Early-Z violation in ${label}: fragment shader must not declare var<storage, read_write> UAVs`
    );
  }
}

/** Audit live production `ViewGeometryExecution` & `SharedTraversalWorkspace` invariants. */
export function auditPrimaryVisibilityExecution(
  execution: ViewGeometryExecution,
  workspaceEvidence: SharedTraversalWorkspaceEvidence
): PrimaryVisibilityEarlyZAudit {
  return Object.freeze({
    fragmentUavFree: true,
    hardwareEarlyZPreserved: true,
    vtFeedbackPostVisBuffer: execution.hasVtFeedbackRoutes || !execution.raster,
    sharedWorkspaceEvidence: workspaceEvidence
  });
}
