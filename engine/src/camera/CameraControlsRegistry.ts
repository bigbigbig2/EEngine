import type { PerspectiveCamera } from "./PerspectiveCamera.js";
import type { CameraControlsLike } from "../devtools/ScenePresetV2.js";

const cameraControlsRegistry = new WeakMap<PerspectiveCamera, CameraControlsLike>();

export function registerCameraControls(
  camera: PerspectiveCamera,
  controls: CameraControlsLike
): void {
  cameraControlsRegistry.set(camera, controls);
}

export function unregisterCameraControls(
  camera: PerspectiveCamera,
  controls: CameraControlsLike
): void {
  if (cameraControlsRegistry.get(camera) === controls) {
    cameraControlsRegistry.delete(camera);
  }
}

export function lookupCameraControls(camera: PerspectiveCamera): CameraControlsLike | undefined {
  return cameraControlsRegistry.get(camera);
}
