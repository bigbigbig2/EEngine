import type { GeometryTraversalAsset } from "../assets/geometry-product/GeometryControlIndex.js";
import { GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_RECORD_STRIDE } from "../gpu/GpuInstanceAbi.js";
import type {
  GeometryHierarchyFrustumPlane,
  GeometryHierarchyPerspectiveView,
  GeometryHierarchyView
} from "../geometry/GeometryHierarchy.js";
import { geometryTraversalRenderEnvelope } from "./GeometryTraversalFrustum.js";

/**
 * Translation margin of a moving-view envelope, in world units. A camera that
 * moves less than this from the envelope origin keeps the envelope valid.
 */
export const VIEW_ENVELOPE_TRANSLATION = 2;
/** Rotation margin of a moving-view envelope, in radians (6 degrees). */
export const VIEW_ENVELOPE_ROTATION = (6 * Math.PI) / 180;
/**
 * Seconds of predicted camera motion one envelope covers (review 10.17 P1).
 * A fixed 2 m / 6° envelope lasted about 0.4 s while walking at 5 m/s and
 * about 0.1 s while turning at 50°/s, so capacity proofs never completed.
 */
export const VIEW_ENVELOPE_HORIZON_SECONDS = 0.6;
/**
 * Upper rotation margin. A wider envelope keeps more instances in its frustum,
 * which raises the uncertified bound; at 30° turning frames measured 120
 * packet windows instead of 88, so the margin stays modest.
 */
export const VIEW_ENVELOPE_MAX_ROTATION = (15 * Math.PI) / 180;
/** Upper look-ahead shift of the envelope origin, in world units. */
export const VIEW_ENVELOPE_MAX_SHIFT = 12;

/** Diagnostic counters shared by every View (read by validation labs). */
export const geometryViewEnvelopeCounters = {
  /** Envelope rebuilds, by reason. */
  rebuilds: 0,
  rebuildsFlags: 0,
  rebuildsOutside: 0,
  rebuildsMissing: 0,
  created: 0,
  /** Motion-sized envelope rejected by the shape checks; fell back to the fixed margins. */
  motionFallbacks: 0,
  failed: 0,
  /** Envelope (frustum-only) proofs that covered every plan input. */
  envelopeProofsCompleted: 0,
  exactProofsCompleted: 0,
  lastTranslation: 0,
  lastRotationDegrees: 0,
  lastShift: 0
};

/**
 * Smoothed eye velocity and angular speed of one View, observed once per
 * prepared frame. Pauses longer than 0.5 s reset it instead of extrapolating.
 */
export class GeometryViewMotion {
  readonly velocity = new Float64Array(3);
  angularSpeed = 0;
  readonly #eye = new Float64Array(3);
  readonly #forward = new Float64Array(3);
  readonly #frame = newFrame();
  #at = -1;

  observe(view: GeometryHierarchyView, nowMs: number): void {
    if (view.kind !== "perspective" || !readViewFrame(view, this.#frame)) {
      this.reset();
      return;
    }
    const eye = view.cameraPosition;
    const forward = this.#frame.basis;
    const seconds = (nowMs - this.#at) / 1000;
    if (this.#at >= 0 && seconds > 0 && seconds <= 0.5) {
      const alpha = 0.35;
      for (let axis = 0; axis < 3; axis++) {
        const instant = (eye[axis]! - this.#eye[axis]!) / seconds;
        this.velocity[axis] = this.velocity[axis]! + (instant - this.velocity[axis]!) * alpha;
      }
      const cosine = Math.max(-1, Math.min(1, dot(forward, this.#forward)));
      this.angularSpeed += (Math.acos(cosine) / seconds - this.angularSpeed) * alpha;
    } else if (this.#at < 0 || seconds > 0.5) {
      this.velocity.fill(0);
      this.angularSpeed = 0;
    } else {
      // Same frame observed twice (seconds == 0): keep the estimate.
      return;
    }
    this.#eye.set(eye);
    this.#forward.set(forward.subarray(0, 3));
    this.#at = nowMs;
  }

  reset(): void {
    this.velocity.fill(0);
    this.angularSpeed = 0;
    this.#at = -1;
  }
}

/**
 * World oriented box of one instance: centre (3), then the three world half
 * axes (9), then the affine magnitude bound |A|(|c| + e) + |t| per axis (3).
 */
export const GEOMETRY_INSTANCE_BOX_WORDS = 15;

/**
 * Caches the world box of an instance's all-LOD render envelope from its
 * current affine. The record stores, per local axis a, the world column
 * (m[4a], m[4a + 1], m[4a + 2]) and world translation component t[a] = m[4a + 3],
 * exactly as GeometryTraversalCertificateBuilder.prepare reads it.
 * Valid until the instance record changes.
 */
export function writeGeometryInstanceBox(
  out: Float64Array,
  index: number,
  records: DataView,
  ordinal: number,
  asset: GeometryTraversalAsset
): void {
  const at = ordinal * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine;
  for (let word = 0; word < 12; word++) {
    affineScratch[word] = records.getFloat32(at + word * 4, true);
  }
  writeGeometryInstanceBoxFrom(out, index, affineScratch, geometryTraversalRenderEnvelope(asset));
}
const affineScratch = new Float64Array(12);

/** Pure form of writeGeometryInstanceBox: `affine` in record layout, `box` as local min xyz, max xyz. */
export function writeGeometryInstanceBoxFrom(
  out: Float64Array,
  index: number,
  affine: ArrayLike<number>,
  box: ArrayLike<number>
): void {
  const base = index * GEOMETRY_INSTANCE_BOX_WORDS;
  for (let world = 0; world < 3; world++) {
    out[base + world] = affine[world * 4 + 3]!;
    out[base + 12 + world] = Math.abs(out[base + world]!);
  }
  for (let local = 0; local < 3; local++) {
    const centre = (box[local]! + box[local + 3]!) * 0.5;
    const extent = (box[local + 3]! - box[local]!) * 0.5;
    for (let world = 0; world < 3; world++) {
      const column = affine[local * 4 + world]!;
      // World centre, world half axis `local`, and |A|(|c| + e) + |t|.
      out[base + world] = out[base + world]! + column * centre;
      out[base + 3 + local * 3 + world] = column * extent;
      out[base + 12 + world] = out[base + 12 + world]! + Math.abs(column) * (Math.abs(centre) + extent);
    }
  }
}

/**
 * True when the cached instance box lies strictly outside one plane. Same
 * rounding guard as GeometryTraversalCertificateBuilder.outside(): four epsilon
 * of the worst magnitude covers the production world-AABB transform.
 */
export function geometryInstanceBoxOutside(
  boxes: Float64Array,
  index: number,
  planes: readonly GeometryHierarchyFrustumPlane[]
): boolean {
  const base = index * GEOMETRY_INSTANCE_BOX_WORDS;
  for (const plane of planes) {
    const nx = plane[0];
    const ny = plane[1];
    const nz = plane[2];
    const distance = nx * boxes[base]! + ny * boxes[base + 1]! + nz * boxes[base + 2]! + plane[3];
    const extent =
      Math.abs(nx * boxes[base + 3]! + ny * boxes[base + 4]! + nz * boxes[base + 5]!) +
      Math.abs(nx * boxes[base + 6]! + ny * boxes[base + 7]! + nz * boxes[base + 8]!) +
      Math.abs(nx * boxes[base + 9]! + ny * boxes[base + 10]! + nz * boxes[base + 11]!);
    const magnitude =
      Math.abs(nx) * boxes[base + 12]! +
      Math.abs(ny) * boxes[base + 13]! +
      Math.abs(nz) * boxes[base + 14]! +
      Math.abs(plane[3]);
    const guard = magnitude * 0.00006103515625;
    if (Number.isFinite(distance + extent + guard) && distance + extent < -guard) {
      return true;
    }
  }
  return false;
}

// Frustum plane order from mat4ExtractFrustumPlanes: left, right, bottom, top,
// then the two depth planes. With reverse-Z the near plane is index 4 and the
// infinite far plane is degenerate; the near plane is found by sign, not index.
const LEFT = 0;
const RIGHT = 1;
const BOTTOM = 2;
const TOP = 3;
/** Relative tolerance for "same projection shape" between two views. */
const SHAPE_TOLERANCE = 1e-5;

/** Camera frame recovered from unit frustum planes. */
interface ViewFrame {
  /** forward(3), right(3), up(3); orthonormal. */
  readonly basis: Float64Array;
  /** left·right, bottom·top, near distance, vertical FOV. */
  readonly shape: Float64Array;
  /** Index of the near plane in frustumPlanes. */
  near: number;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}

function finitePlane(plane: GeometryHierarchyFrustumPlane | undefined): boolean {
  if (!plane) {
    return false;
  }
  const length = Math.hypot(plane[0], plane[1], plane[2]);
  return Number.isFinite(length) && Number.isFinite(plane[3]) && Math.abs(length - 1) < 1e-3;
}

/** Fills `frame` from a perspective view. False when the planes are unusable. */
function readViewFrame(view: GeometryHierarchyPerspectiveView, frame: ViewFrame): boolean {
  const planes = view.frustumPlanes;
  for (let side = 0; side < 4; side++) {
    if (!finitePlane(planes[side])) {
      return false;
    }
  }
  const eye = view.cameraPosition;
  let near = -1;
  for (const candidate of [4, 5]) {
    const plane = planes[candidate];
    if (finitePlane(plane) && dot(plane!, eye) + plane![3] <= 0) {
      near = candidate;
      break;
    }
  }
  if (near < 0) {
    return false;
  }
  const basis = frame.basis;
  const forward = planes[near]!;
  basis[0] = forward[0];
  basis[1] = forward[1];
  basis[2] = forward[2];
  // Left's inward normal points right of the view axis, right's points left.
  let rx = planes[LEFT]![0] - planes[RIGHT]![0];
  let ry = planes[LEFT]![1] - planes[RIGHT]![1];
  let rz = planes[LEFT]![2] - planes[RIGHT]![2];
  const along = rx * basis[0] + ry * basis[1] + rz * basis[2];
  rx -= along * basis[0];
  ry -= along * basis[1];
  rz -= along * basis[2];
  const rightLength = Math.hypot(rx, ry, rz);
  if (!(rightLength > 1e-6)) {
    return false;
  }
  basis[3] = rx / rightLength;
  basis[4] = ry / rightLength;
  basis[5] = rz / rightLength;
  // up = forward x right; only used consistently between two frames.
  basis[6] = basis[1] * basis[5] - basis[2] * basis[4];
  basis[7] = basis[2] * basis[3] - basis[0] * basis[5];
  basis[8] = basis[0] * basis[4] - basis[1] * basis[3];
  const shape = frame.shape;
  shape[0] = dot(planes[LEFT]!, planes[RIGHT]!);
  shape[1] = dot(planes[BOTTOM]!, planes[TOP]!);
  shape[2] = -(dot(forward, eye) + forward[3]);
  shape[3] = view.verticalFovRadians;
  frame.near = near;
  return true;
}

function newFrame(): ViewFrame {
  return { basis: new Float64Array(9), shape: new Float64Array(4), near: -1 };
}

/**
 * A conservative frustum that contains the frustum of every perspective view
 * with the same projection shape, whose eye is within `translation` of the
 * origin and whose orientation differs by at most `rotation`.
 *
 * Containment, for a point p inside such a view (eye e', rotation angle <= θ).
 * Let d be the unit direction of p - e'. It is R·d0 for a unit d0 inside the
 * original cone, so |d - d0| <= c with the chord c = 2 sin(θ / 2).
 * - Side planes. Each unit normal n is rotated outward about the eye toward the
 *   face centre t, to n'. n'·x is linear and the cone is spanned by its four
 *   corner rays, so min over the cone of n'·d0 is attained at a corner. The
 *   widening is chosen from the face corners (sin θw = c / cos φ) and then
 *   verified at all four corners to be >= c. Hence n'·d >= n'·d0 - c >= 0, and
 *   n'·(p - e) = |p - e'| n'·d + n'·(e' - e) >= -r.
 * - Near plane. The same argument with the view axis f: every corner has
 *   f·corner > c, so f·d > 0 and f·(p - e) >= -r.
 * - Far plane. Dropped (always inside): the envelope never rejects by depth.
 * The envelope planes are therefore n'·x - n'·e + r >= 0 and f·x - f·e + r >= 0.
 */
export class GeometryTraversalViewEnvelope {
  /** Synthetic view whose frustumPlanes are the envelope planes. */
  readonly view: GeometryHierarchyPerspectiveView;
  readonly #origin: Float64Array;
  readonly #frame: ViewFrame;
  readonly #scratch = newFrame();

  private constructor(
    view: GeometryHierarchyPerspectiveView,
    planes: GeometryHierarchyFrustumPlane[],
    frame: ViewFrame,
    readonly translation: number,
    readonly rotation: number
  ) {
    this.view = { ...view, frustumPlanes: planes };
    this.#origin = Float64Array.from(view.cameraPosition);
    this.#frame = frame;
  }

  /** Undefined when the view is orthographic, degenerate or too wide. */
  static create(
    view: GeometryHierarchyView,
    translation = VIEW_ENVELOPE_TRANSLATION,
    rotation = VIEW_ENVELOPE_ROTATION
  ): GeometryTraversalViewEnvelope | undefined {
    if (view.kind !== "perspective" || !(translation >= 0) || !(rotation >= 0) || rotation >= Math.PI / 4) {
      return undefined;
    }
    const frame = newFrame();
    if (!readViewFrame(view, frame)) {
      return undefined;
    }
    const planes = view.frustumPlanes;
    const eye = view.cameraPosition;
    const forward = frame.basis.subarray(0, 3);
    // Slack covers Float32 planes and frame recovery between two views.
    const chord = 2 * Math.sin(rotation / 2) * 1.001 + 1e-6;
    const cornerDirection = (
      corner: Float64Array,
      a: GeometryHierarchyFrustumPlane,
      b: GeometryHierarchyFrustumPlane
    ): boolean => {
      corner[0] = a[1] * b[2] - a[2] * b[1];
      corner[1] = a[2] * b[0] - a[0] * b[2];
      corner[2] = a[0] * b[1] - a[1] * b[0];
      const length = Math.hypot(corner[0], corner[1], corner[2]);
      if (!(length > 1e-9)) {
        return false;
      }
      const sign = dot(corner, forward) < 0 ? -1 : 1;
      corner[0] *= sign / length;
      corner[1] *= sign / length;
      corner[2] *= sign / length;
      return true;
    };
    // Corner rays: left-bottom, left-top, right-bottom, right-top.
    const corners = [new Float64Array(3), new Float64Array(3), new Float64Array(3), new Float64Array(3)];
    const cornerPlanes: readonly (readonly [number, number])[] = [
      [LEFT, BOTTOM],
      [LEFT, TOP],
      [RIGHT, BOTTOM],
      [RIGHT, TOP]
    ];
    for (let index = 0; index < 4; index++) {
      const [a, b] = cornerPlanes[index]!;
      if (!cornerDirection(corners[index]!, planes[a]!, planes[b]!)) {
        return undefined;
      }
      if (!(dot(corners[index]!, forward) > chord * 1.01)) {
        return undefined;
      }
    }
    const widened: GeometryHierarchyFrustumPlane[] = [];
    for (let side = 0; side < 4; side++) {
      const normal = planes[side]!;
      const along = dot(forward, normal);
      let tx = forward[0]! - along * normal[0];
      let ty = forward[1]! - along * normal[1];
      let tz = forward[2]! - along * normal[2];
      const tangentLength = Math.hypot(tx, ty, tz);
      if (!(tangentLength > 1e-6)) {
        return undefined;
      }
      tx /= tangentLength;
      ty /= tangentLength;
      tz /= tangentLength;
      // Face corners are the two corners shared with the neighbouring planes.
      let minimumCos = 1;
      for (let index = 0; index < 4; index++) {
        const [a, b] = cornerPlanes[index]!;
        if (a !== side && b !== side) {
          continue;
        }
        const corner = corners[index]!;
        minimumCos = Math.min(minimumCos, corner[0]! * tx + corner[1]! * ty + corner[2]! * tz);
      }
      if (!(minimumCos > chord * 1.01)) {
        return undefined;
      }
      // The binding face corner meets the margin with equality; keep it strict.
      const sinWidening = Math.min(1, (chord / minimumCos) * 1.0001);
      const cosWidening = Math.sqrt(1 - sinWidening * sinWidening);
      const nx = normal[0] * cosWidening + tx * sinWidening;
      const ny = normal[1] * cosWidening + ty * sinWidening;
      const nz = normal[2] * cosWidening + tz * sinWidening;
      // Verify the margin at every corner of the original cone.
      for (const corner of corners) {
        if (!(nx * corner[0]! + ny * corner[1]! + nz * corner[2]! >= chord)) {
          return undefined;
        }
      }
      widened.push([nx, ny, nz, -(nx * eye[0] + ny * eye[1] + nz * eye[2]) + translation]);
    }
    widened.push([forward[0]!, forward[1]!, forward[2]!, -dot(forward, eye) + translation]);
    widened.push([0, 0, 0, 1]);
    return new GeometryTraversalViewEnvelope(view, widened, frame, translation, rotation);
  }

  /**
   * Envelope sized for the observed motion over VIEW_ENVELOPE_HORIZON_SECONDS:
   * its origin moves half the predicted path ahead, the translation margin
   * covers the path around it and the rotation margin covers the predicted
   * turn. Falls back to the fixed margins when the shape checks reject it.
   * The containment contract is unchanged: proofs hold for every view inside.
   */
  static createForMotion(
    view: GeometryHierarchyView,
    motion: GeometryViewMotion,
    horizon = VIEW_ENVELOPE_HORIZON_SECONDS
  ): GeometryTraversalViewEnvelope | undefined {
    if (view.kind !== "perspective") {
      return undefined;
    }
    const velocity = motion.velocity;
    const half = horizon / 2;
    const path = Math.hypot(velocity[0]!, velocity[1]!, velocity[2]!) * half;
    const scale = path > VIEW_ENVELOPE_MAX_SHIFT ? VIEW_ENVELOPE_MAX_SHIFT / path : 1;
    const shiftLength = path * scale;
    const shift = [velocity[0]! * half * scale, velocity[1]! * half * scale, velocity[2]! * half * scale];
    // The eye is shiftLength from the shifted origin now and again at the
    // horizon; half the fixed margin absorbs acceleration in between.
    const translation = Math.max(VIEW_ENVELOPE_TRANSLATION, shiftLength + VIEW_ENVELOPE_TRANSLATION * 0.5);
    const rotation = Math.min(
      VIEW_ENVELOPE_MAX_ROTATION,
      Math.max(VIEW_ENVELOPE_ROTATION, motion.angularSpeed * horizon)
    );
    if (shiftLength === 0 && rotation === VIEW_ENVELOPE_ROTATION) {
      return GeometryTraversalViewEnvelope.create(view);
    }
    const shifted: GeometryHierarchyPerspectiveView =
      shiftLength === 0
        ? view
        : {
            ...view,
            cameraPosition: [
              view.cameraPosition[0] + shift[0]!,
              view.cameraPosition[1] + shift[1]!,
              view.cameraPosition[2] + shift[2]!
            ],
            frustumPlanes: view.frustumPlanes.map(
              (plane) =>
                [
                  plane[0],
                  plane[1],
                  plane[2],
                  plane[3] - (plane[0] * shift[0]! + plane[1] * shift[1]! + plane[2] * shift[2]!)
                ] as GeometryHierarchyFrustumPlane
            )
          };
    const envelope = GeometryTraversalViewEnvelope.create(shifted, translation, rotation);
    if (envelope && envelope.contains(view)) {
      return envelope;
    }
    geometryViewEnvelopeCounters.motionFallbacks++;
    return GeometryTraversalViewEnvelope.create(view);
  }

  /** Distance of the envelope origin from `position`. */
  originDistance(position: readonly [number, number, number]): number {
    const origin = this.#origin;
    return Math.hypot(position[0] - origin[0]!, position[1] - origin[1]!, position[2] - origin[2]!);
  }

  /** True when `view` lies inside the translation/rotation margins. */
  contains(view: GeometryHierarchyView): boolean {
    if (view.kind !== "perspective") {
      return false;
    }
    const frame = this.#scratch;
    if (!readViewFrame(view, frame)) {
      return false;
    }
    const shape = this.#frame.shape;
    for (let index = 0; index < 4; index++) {
      const reference = shape[index]!;
      if (Math.abs(frame.shape[index]! - reference) > SHAPE_TOLERANCE * Math.max(1, Math.abs(reference))) {
        return false;
      }
    }
    const eye = view.cameraPosition;
    const origin = this.#origin;
    if (Math.hypot(eye[0] - origin[0]!, eye[1] - origin[1]!, eye[2] - origin[2]!) > this.translation) {
      return false;
    }
    // Rotation angle of B' * B^T from its trace.
    const a = this.#frame.basis;
    const b = frame.basis;
    const trace =
      dot(a.subarray(0, 3), b.subarray(0, 3)) +
      dot(a.subarray(3, 6), b.subarray(3, 6)) +
      dot(a.subarray(6, 9), b.subarray(6, 9));
    const angle = Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2)));
    return angle <= this.rotation;
  }
}
