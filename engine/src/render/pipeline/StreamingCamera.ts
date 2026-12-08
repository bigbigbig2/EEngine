// Streaming camera classification and packed hierarchy views, used by Renderer (RendererCore.ts).
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import type { HierarchicalZBuffer } from "../HierarchicalZBuffer.js";
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";

/** Camera world matrix (16) then projection (16), kept per view for streaming. */
export const STREAMING_CAMERA_WORDS = 32;
/**
 * A streaming camera cut withdraws every pending current-view page request.
 * Only a real discontinuity qualifies: a jump of more than this many world
 * units or this much rotation within one frame, or a projection change.
 * Ordinary walking/turning is "moving" and keeps its requests.
 */
export const STREAMING_CUT_TRANSLATION = 5;
export const STREAMING_CUT_ROTATION = (75 * Math.PI) / 180;
export const STREAMING_CUT_PROJECTION = 0.05;

/** Computes normalized camera motion intensity in [0, 1] for smooth dynamic SSE scaling.
 * Micro-nudges (< ~0.3 deg/frame and < 1 cm/frame) stay at 0 so small shakes never pop LOD. */
export function streamingCameraMotionIntensity(
  previous: Float32Array | undefined,
  camera: PerspectiveCamera
): number {
  if (previous === undefined) {
    return 0;
  }
  const world = camera.worldMatrix;
  const moved = Math.hypot(world[12]! - previous[12]!, world[13]! - previous[13]!, world[14]! - previous[14]!);
  const a = Math.hypot(world[8]!, world[9]!, world[10]!);
  const b = Math.hypot(previous[8]!, previous[9]!, previous[10]!);
  const cosine = (world[8]! * previous[8]! + world[9]! * previous[9]! + world[10]! * previous[10]!) / Math.max(1e-12, a * b);
  const turned = Math.acos(Math.max(-1, Math.min(1, cosine)));
  // Deadzone: 0.3 deg (~0.0052 rad) / 0.01 m; full scale at 4.0 deg (~0.070 rad) / 0.35 m.
  const rotNorm = Math.max(0, Math.min(1, (turned - 0.0052) / (0.07 - 0.0052)));
  const moveNorm = Math.max(0, Math.min(1, (moved - 0.01) / (0.35 - 0.01)));
  return Math.max(rotNorm, moveNorm);
}

/**
 * Classifies this frame's camera against `previous` and writes the current
 * world and projection matrices to `out` (which may alias `previous`).
 */
export function streamingCameraState(
  previous: Float32Array | undefined,
  camera: PerspectiveCamera,
  out: Float32Array
): "stable" | "moving" | "cut" {
  const world = camera.worldMatrix;
  const projection = camera.projectionMatrix;
  let state: "stable" | "moving" | "cut" = previous === undefined ? "cut" : "stable";
  if (previous !== undefined) {
    const moved = Math.hypot(world[12]! - previous[12]!, world[13]! - previous[13]!, world[14]! - previous[14]!);
    // Angle between the camera's local Z axes (scale removed).
    const a = Math.hypot(world[8]!, world[9]!, world[10]!);
    const b = Math.hypot(previous[8]!, previous[9]!, previous[10]!);
    const cosine = (world[8]! * previous[8]! + world[9]! * previous[9]! + world[10]! * previous[10]!) / Math.max(1e-12, a * b);
    const turned = Math.acos(Math.max(-1, Math.min(1, cosine)));
    let projected = 0;
    let changed = false;
    for (let i = 0; i < 16; i++) {
      const before = previous[16 + i]!;
      projected = Math.max(projected, Math.abs(projection[i]! - before) / Math.max(1, Math.abs(before)));
      changed ||= world[i]! !== previous[i]!;
    }
    if (moved > STREAMING_CUT_TRANSLATION || turned > STREAMING_CUT_ROTATION || projected > STREAMING_CUT_PROJECTION) {
      state = "cut";
    } else if (moved > 1e-4 || turned > 5e-4 || projected > 1e-5) {
      state = "moving";
    }
  }
  out.set(world, 0);
  out.set(projection, 16);
  return state;
}

/** Main-thread page staging budget per completed frame, by streaming phase. */
export const STARTUP_STAGING_BUDGET_MS = 6;
export const MOVING_STAGING_BUDGET_MS = 5;
export const STABLE_STAGING_BUDGET_MS = 8;

/** Coarse models admitted per streaming publication once the world draws. */
export const STREAMING_PUBLICATION_MODELS = 512;

export function createPackedHierarchyView(camera: PerspectiveCamera, viewportHeight: number): GeometryHierarchyView {
  const matrix = camera.worldMatrix;
  const planes: [number, number, number, number][] = [];
  for (let index = 0; index < 6; index++) {
    const offset = index * 4;
    planes.push([
      camera.frustum[offset]!,
      camera.frustum[offset + 1]!,
      camera.frustum[offset + 2]!,
      camera.frustum[offset + 3]!
    ]);
  }
  return {
    kind: "perspective",
    cameraPosition: [matrix[12]!, matrix[13]!, matrix[14]!],
    viewportHeight,
    verticalFovRadians: camera.fovRadians,
    nearPlane: camera.near,
    frustumPlanes: planes
  };
}

export function packedPreviousHzb(hzb: HierarchicalZBuffer, previousWorldToClip: ArrayLike<number>) {
  const view = hzb.obtainPreviousView();
  return view === null
    ? null
    : {
        view,
        width: hzb.width,
        height: hzb.height,
        mipLevelCount: hzb.mipLevelCount,
        worldToClipMatrix: previousWorldToClip
      };
}
