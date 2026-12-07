import type { GeometryHierarchyView } from "../geometry/GeometryHierarchy.js";
import { GEOMETRY_PAGE_DEMAND_DEFAULT_FLAGS_V1 } from "../gpu/GeometryPageDemandAbiV1.js";
const HIERARCHICAL_VIEW_UNIFORM_SIZE = 256;
export const HIERARCHICAL_VIEW_OFFSETS = Object.freeze({
  cameraPosition: 0,
  frustumPlanes: 16,
  sse: 112,
  orthographic: 128,
  scene: 144,
  limits: 160,
  worldToClip: 176,
  hzb: 240
});
interface HierarchicalWorkFeatures {
  readonly viewportWidth?: number;
  readonly requiredInstanceFlags?: number;
  readonly excludedInstanceFlags?: number;
  readonly pageDemandFlags?: number;
  readonly pageDemandMaskWordCount?: number;
  readonly coneEnabled?: boolean;
  /** Conservative radial periphery SSE boost packed into `camera_position.w` (0 disables; forced 0 for ortho). */
  readonly peripherySseBoost?: number;
  readonly previousHzb?: Readonly<{
    width: number;
    height: number;
    mipLevelCount: number;
    worldToClipMatrix: ArrayLike<number>;
  }> | null;
}
export function packHierarchyViewUniform(
  view: GeometryHierarchyView,
  sseThreshold: number,
  instanceCapacity: number,
  instanceCount: number,
  encodedRoundCount: number,
  countersEnabled = false,
  maxComputeWorkgroupsPerDimension = 65535,
  features: HierarchicalWorkFeatures = {}
): Uint8Array<ArrayBuffer> {
  validateGpuHierarchyView(view);
  if (!Number.isFinite(sseThreshold) || sseThreshold < 0) {
    throw new RangeError("R3-B sseThreshold must be non-negative and finite");
  }
  assertU32(instanceCapacity, "Hierarchy physical instance capacity");
  assertPositiveU32(instanceCount, "R3-B instance count");
  assertPositiveU32(encodedRoundCount, "R3-B encoded round count");
  assertPositiveU32(maxComputeWorkgroupsPerDimension, "R3-B maxComputeWorkgroupsPerDimension");
  if (instanceCount > instanceCapacity) {
    throw new RangeError("Hierarchy active count exceeds physical capacity");
  }
  const bytes = new Uint8Array(HIERARCHICAL_VIEW_UNIFORM_SIZE);
  const data = new DataView(bytes.buffer);
  for (let lane = 0; lane < 3; lane++) {
    data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.cameraPosition + lane * 4, view.cameraPosition[lane]!, true);
  }
  const rawPeripheryBoost = features.peripherySseBoost ?? 0;
  if (!Number.isFinite(rawPeripheryBoost) || rawPeripheryBoost < 0) {
    throw new RangeError("peripherySseBoost must be finite and non-negative");
  }
  data.setFloat32(
    HIERARCHICAL_VIEW_OFFSETS.cameraPosition + 12,
    view.kind === "perspective" ? rawPeripheryBoost : 0,
    true
  );
  for (let planeIndex = 0; planeIndex < 6; planeIndex++) {
    const plane = view.frustumPlanes[planeIndex]!;
    for (let lane = 0; lane < 4; lane++) {
      data.setFloat32(
        HIERARCHICAL_VIEW_OFFSETS.frustumPlanes + planeIndex * 16 + lane * 4,
        plane[lane]!,
        true
      );
    }
  }
  const projectionScaleY = view.kind === "perspective" ? 1 / Math.tan(view.verticalFovRadians * 0.5) : 0;
  const nearPlane = view.kind === "perspective" ? view.nearPlane : 1;
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse, sseThreshold, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 4, view.viewportHeight, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 8, projectionScaleY, true);
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.sse + 12, nearPlane, true);
  data.setFloat32(
    HIERARCHICAL_VIEW_OFFSETS.orthographic,
    view.kind === "orthographic" ? view.verticalWorldSize : 1,
    true
  );
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.orthographic + 4, view.kind === "orthographic" ? 1 : 0, true);
  const width = features.viewportWidth ?? view.viewportHeight;
  if (!Number.isFinite(width) || width < 1) throw new RangeError("Invalid hierarchy viewport width");
  data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.orthographic + 8, width, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene, instanceCapacity, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 4, instanceCount, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 8, encodedRoundCount, true);
  const requiredInstanceFlags = features.requiredInstanceFlags ?? 0;
  assertU32(requiredInstanceFlags, "R5 SecondaryRasterWork required instance flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.scene + 12, requiredInstanceFlags, true);
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits, maxComputeWorkgroupsPerDimension, true);
  const excludedInstanceFlags = features.excludedInstanceFlags ?? 0;
  assertU32(excludedInstanceFlags, "R5 SecondaryRasterWork excluded instance flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 4, excludedInstanceFlags, true);
  const pageDemandFlags = features.pageDemandFlags ?? GEOMETRY_PAGE_DEMAND_DEFAULT_FLAGS_V1;
  assertU32(pageDemandFlags, "R3-D Product page demand flags");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 8, pageDemandFlags, true);
  const pageDemandMaskWordCount = features.pageDemandMaskWordCount ?? 0;
  assertU32(pageDemandMaskWordCount, "R3-D Product page demand mask word count");
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.limits + 12, pageDemandMaskWordCount, true);
  const previousHzb = features.previousHzb ?? null;
  const worldToClip = previousHzb?.worldToClipMatrix;
  if (previousHzb !== null && (worldToClip === undefined || worldToClip.length < 16)) {
    throw new RangeError("R3-D previous HZB requires its 16-value previous worldToClipMatrix");
  }
  const matrix = worldToClip ?? IDENTITY_MATRIX;
  for (let index = 0; index < 16; index++) {
    const value = Number(matrix[index]);
    if (!Number.isFinite(value)) {
      throw new RangeError(`R3-D worldToClipMatrix[${index}] must be finite`);
    }
    data.setFloat32(HIERARCHICAL_VIEW_OFFSETS.worldToClip + index * 4, value, true);
  }
  let featureFlags = features.coneEnabled === true ? 1 : 0;
  if (previousHzb !== null) {
    assertPositiveU32(previousHzb.width, "R3-D previous HZB width");
    assertPositiveU32(previousHzb.height, "R3-D previous HZB height");
    assertPositiveU32(previousHzb.mipLevelCount, "R3-D previous HZB mip count");
    featureFlags |= 2;
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb, previousHzb.width, true);
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 4, previousHzb.height, true);
    data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 8, previousHzb.mipLevelCount, true);
  }
  if (countersEnabled) featureFlags |= 4;
  data.setUint32(HIERARCHICAL_VIEW_OFFSETS.hzb + 12, featureFlags, true);
  return bytes;
}

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const);

function validateGpuHierarchyView(view: GeometryHierarchyView): void {
  if (view.cameraPosition.length !== 3 || !view.cameraPosition.every(Number.isFinite)) {
    throw new RangeError("R3-B cameraPosition must contain three finite values");
  }
  if (!Number.isFinite(view.viewportHeight) || view.viewportHeight <= 0) {
    throw new RangeError("R3-B viewportHeight must be positive and finite");
  }
  if (view.frustumPlanes.length !== 6) {
    throw new RangeError("R3-B GPU view requires exactly six Frustum planes");
  }
  for (let index = 0; index < 6; index++) {
    const plane = view.frustumPlanes[index]!;
    if (plane.length !== 4 || !plane.every(Number.isFinite)) {
      throw new RangeError(`R3-B frustumPlanes[${index}] is invalid`);
    }
    if (Math.hypot(plane[0], plane[1], plane[2]) === 0 && plane[3] < 0) {
      throw new RangeError(`R3-B frustumPlanes[${index}] disabled plane must have non-negative W`);
    }
  }
  if (view.kind === "perspective") {
    if (
      !Number.isFinite(view.verticalFovRadians) ||
      view.verticalFovRadians <= 0 ||
      view.verticalFovRadians >= Math.PI
    ) {
      throw new RangeError("R3-B verticalFovRadians must be in (0, PI)");
    }
    if (!Number.isFinite(view.nearPlane) || view.nearPlane <= 0) {
      throw new RangeError("R3-B nearPlane must be positive and finite");
    }
  } else if (!Number.isFinite(view.verticalWorldSize) || view.verticalWorldSize <= 0) {
    throw new RangeError("R3-B verticalWorldSize must be positive and finite");
  }
}

function assertPositiveU32(value: number, label: string): void {
  assertU32(value, label);
  if (value === 0) throw new RangeError(`${label} must be positive`);
}

function assertU32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} ${value} is outside u32`);
  }
}
