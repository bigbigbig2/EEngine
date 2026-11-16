import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { SceneViewAdmission } from "../gpu/SceneViewAdmission.js";

/** Immutable startup-only frustum admission. It never reads GPU visibility. */
export class StartupViewAdmission implements SceneViewAdmission {
  private readonly planes: Float32Array;
  readonly marginMeters: number;

  constructor(camera: PerspectiveCamera, marginMeters = 2) {
    camera.update();
    if (!Number.isFinite(marginMeters) || marginMeters < 0) {
      throw new RangeError("Startup view admission margin must be finite and non-negative");
    }
    this.planes = Float32Array.from(camera.frustum);
    this.marginMeters = marginMeters;
  }

  intersectsBounds(
    transform: ArrayLike<number>,
    boundsSphere: readonly [number, number, number, number]
  ): boolean {
    const centerX = boundsSphere[0]!;
    const centerY = boundsSphere[1]!;
    const centerZ = boundsSphere[2]!;
    const localRadius = boundsSphere[3]!;
    const worldX =
      transform[0]! * centerX + transform[4]! * centerY + transform[8]! * centerZ + transform[12]!;
    const worldY =
      transform[1]! * centerX + transform[5]! * centerY + transform[9]! * centerZ + transform[13]!;
    const worldZ =
      transform[2]! * centerX + transform[6]! * centerY + transform[10]! * centerZ + transform[14]!;
    for (let plane = 0; plane < 24; plane += 4) {
      const normalX = this.planes[plane]!;
      const normalY = this.planes[plane + 1]!;
      const normalZ = this.planes[plane + 2]!;
      const distance = normalX * worldX + normalY * worldY + normalZ * worldZ + this.planes[plane + 3]!;
      const radius = localRadius * Math.hypot(
        normalX * transform[0]! + normalY * transform[1]! + normalZ * transform[2]!,
        normalX * transform[4]! + normalY * transform[5]! + normalZ * transform[6]!,
        normalX * transform[8]! + normalY * transform[9]! + normalZ * transform[10]!,
      );
      if (distance + radius < -this.marginMeters) {
        return false;
      }
    }
    return true;
  }
}
