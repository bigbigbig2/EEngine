import assert from "node:assert/strict";
import test from "node:test";

const { PerspectiveCamera } = await import("../../.test-dist/camera/PerspectiveCamera.js");
const {
  GEOMETRY_INSTANCE_BOX_WORDS,
  GeometryTraversalViewEnvelope,
  GeometryViewMotion,
  VIEW_ENVELOPE_HORIZON_SECONDS,
  VIEW_ENVELOPE_MAX_ROTATION,
  VIEW_ENVELOPE_ROTATION,
  VIEW_ENVELOPE_TRANSLATION,
  geometryInstanceBoxOutside,
  writeGeometryInstanceBoxFrom
} = await import("../../.test-dist/render/GeometryTraversalViewEnvelope.js");
const { GeometryTraversalCertificateBuilder, GeometryTraversalCertificateView } = await import(
  "../../.test-dist/render/GeometryTraversalFrustum.js"
);
const { GeometryGroupReadiness } = await import("../../.test-dist/gpu/GeometryGroupReadiness.js");
const { GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_RECORD_OFFSETS } = await import("../../.test-dist/gpu/GpuInstanceAbi.js");
const { triangleProductFixture } = await import("../helpers/geometry-product-fixture.mjs");

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Same construction as RendererCore.createPackedHierarchyView.
function cameraView(position, target, fovDegrees = 45, aspect = 16 / 9) {
  const camera = new PerspectiveCamera({ fovDegrees, aspect, near: 0.02 });
  camera.position.x = position[0];
  camera.position.y = position[1];
  camera.position.z = position[2];
  camera.lookAt({ x: target[0], y: target[1], z: target[2] });
  camera.update();
  const planes = [];
  for (let index = 0; index < 6; index++) {
    planes.push(Array.from(camera.frustum.subarray(index * 4, index * 4 + 4)));
  }
  const matrix = camera.worldMatrix;
  return {
    kind: "perspective",
    cameraPosition: [matrix[12], matrix[13], matrix[14]],
    viewportHeight: 1080,
    verticalFovRadians: camera.fovRadians,
    nearPlane: camera.near,
    frustumPlanes: planes
  };
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const signed = (plane, point) => dot3(plane, point) + plane[3];

/** Corner rays of a view from its side planes, oriented along the near normal. */
function cornerRays(view) {
  const [left, right, bottom, top, near] = view.frustumPlanes;
  return [
    [left, bottom],
    [left, top],
    [right, bottom],
    [right, top]
  ].map(([a, b]) => {
    const ray = cross(a, b);
    const length = Math.hypot(...ray);
    const sign = dot3(ray, near) < 0 ? -1 : 1;
    return ray.map((value) => (value * sign) / length);
  });
}

function insideView(view, point) {
  for (let index = 0; index < 5; index++) {
    if (signed(view.frustumPlanes[index], point) < -1e-4 * (1 + Math.hypot(...point))) {
      return false;
    }
  }
  return true;
}

test("the envelope contains every frustum within its translation and rotation margins", () => {
  const next = random(0x5eed);
  let containedViews = 0;
  let checkedPoints = 0;
  for (let trial = 0; trial < 400; trial++) {
    const eye = [(next() - 0.5) * 200, next() * 20, (next() - 0.5) * 200];
    const target = [eye[0] + (next() - 0.5) * 40, eye[1] + (next() - 0.5) * 10, eye[2] + (next() - 0.5) * 40];
    const fov = 30 + next() * 50;
    const base = cameraView(eye, target, fov);
    const envelope = GeometryTraversalViewEnvelope.create(base);
    assert.ok(envelope, "an ordinary perspective view has an envelope");
    for (let move = 0; move < 12; move++) {
      // Sample slightly beyond the margins so `contains` is also exercised.
      const step = VIEW_ENVELOPE_TRANSLATION * 1.2 * next();
      const direction = [next() - 0.5, next() - 0.5, next() - 0.5];
      const length = Math.hypot(...direction) || 1;
      const movedEye = eye.map((value, axis) => value + (direction[axis] / length) * step);
      const turn =
        Math.hypot(...target.map((value, axis) => value - eye[axis])) * VIEW_ENVELOPE_ROTATION * 1.3;
      const movedTarget = target.map(
        (value, axis) => value + (direction[axis] / length) * step + (next() - 0.5) * turn
      );
      const view = cameraView(movedEye, movedTarget, fov);
      if (!envelope.contains(view)) {
        continue;
      }
      containedViews++;
      const rays = cornerRays(view);
      for (let sample = 0; sample < 32; sample++) {
        const weights = rays.map(() => next());
        const sum = weights.reduce((total, value) => total + value, 0);
        const distance = 0.02 + next() ** 2 * 2000;
        const point = [0, 1, 2].map(
          (axis) =>
            view.cameraPosition[axis] +
            (distance * rays.reduce((total, ray, index) => total + ray[axis] * weights[index], 0)) / sum
        );
        if (!insideView(view, point)) {
          continue;
        }
        checkedPoints++;
        for (const plane of envelope.view.frustumPlanes) {
          const tolerance = 1e-4 * (1 + Math.hypot(...point.map((value, axis) => value - eye[axis])));
          assert.ok(
            signed(plane, point) >= -tolerance,
            `trial ${trial}: a point of a contained view left the envelope`
          );
        }
      }
    }
  }
  assert.ok(containedViews > 1500, `contained views ${containedViews}`);
  assert.ok(checkedPoints > 40000, `checked points ${checkedPoints}`);
});

test("views beyond the margins or with another projection shape are rejected", () => {
  const eye = [10, 2, -5];
  const target = [30, 2, 0];
  const base = cameraView(eye, target);
  const envelope = GeometryTraversalViewEnvelope.create(base);
  assert.ok(envelope.contains(base));
  const far = cameraView(
    [eye[0] + VIEW_ENVELOPE_TRANSLATION * 1.05, eye[1], eye[2]],
    [target[0] + 3, target[1], target[2]]
  );
  assert.equal(envelope.contains(far), false, "translation beyond the margin");
  const yaw = 2 * VIEW_ENVELOPE_ROTATION;
  const forward = [target[0] - eye[0], target[2] - eye[2]];
  const turned = [
    eye[0] + forward[0] * Math.cos(yaw) - forward[1] * Math.sin(yaw),
    target[1],
    eye[2] + forward[0] * Math.sin(yaw) + forward[1] * Math.cos(yaw)
  ];
  assert.equal(envelope.contains(cameraView(eye, turned)), false, "rotation beyond the margin");
  assert.equal(envelope.contains(cameraView(eye, target, 50)), false, "different field of view");
  assert.equal(envelope.contains(cameraView(eye, target, 45, 4 / 3)), false, "different aspect");
  assert.equal(envelope.contains({ ...base, kind: "orthographic", verticalWorldSize: 10 }), false);
  assert.equal(
    GeometryTraversalViewEnvelope.create({ ...base, kind: "orthographic", verticalWorldSize: 10 }),
    undefined
  );
});

test("cached instance boxes reject a plane only when all eight transformed corners are outside it", () => {
  const next = random(0xb0c5);
  const boxes = new Float64Array(GEOMETRY_INSTANCE_BOX_WORDS);
  let rejected = 0;
  let inside = 0;
  for (let trial = 0; trial < 20000; trial++) {
    // Record layout: per local axis a, world column (m[4a..4a+2]) and t[a] = m[4a+3].
    const affine = Array.from({ length: 12 }, (_, word) =>
      word % 4 === 3 ? (next() - 0.5) * 400 : (next() - 0.5) * 4
    );
    const low = [0, 1, 2].map(() => (next() - 0.5) * 20);
    const box = [...low, ...low.map((value) => value + next() * 10)];
    writeGeometryInstanceBoxFrom(boxes, 0, affine, box);
    const normal = [next() - 0.5, next() - 0.5, next() - 0.5];
    const length = Math.hypot(...normal);
    const plane = [normal[0] / length, normal[1] / length, normal[2] / length, (next() - 0.5) * 400];
    let maximum = -Infinity;
    for (let corner = 0; corner < 8; corner++) {
      const local = [0, 1, 2].map((axis) => box[axis + ((corner >> axis) & 1) * 3]);
      const world = [0, 1, 2].map(
        (axis) =>
          affine[axis] * local[0] +
          affine[4 + axis] * local[1] +
          affine[8 + axis] * local[2] +
          affine[axis * 4 + 3]
      );
      maximum = Math.max(maximum, plane[0] * world[0] + plane[1] * world[1] + plane[2] * world[2] + plane[3]);
    }
    const outside = geometryInstanceBoxOutside(boxes, 0, [plane]);
    if (outside) {
      rejected++;
      assert.ok(maximum < 0, `trial ${trial}: rejected a box with a corner on the inside (${maximum})`);
    } else if (maximum < -1e-3 * (1 + Math.abs(plane[3]))) {
      assert.fail(`trial ${trial}: kept a box that is clearly outside (${maximum})`);
    } else {
      inside++;
    }
  }
  assert.ok(rejected > 5000 && inside > 5000, `rejected ${rejected}, kept ${inside}`);
});

test("a frustum proof against the envelope view never rejects what a view inside the envelope can see", () => {
  // One unit-box asset placed at many positions around a moving camera. For
  // every placement the envelope proof may keep it (refs > 0) or reject it
  // (refs 0); a rejection is only allowed when every sampled view inside the
  // envelope rejects it too (ViewGeometryExecution keeps these proofs while
  // the camera moves inside the envelope).
  const { descriptor } = triangleProductFixture();
  const node = new DataView(descriptor.hierarchyNodes.buffer);
  for (let axis = 0; axis < 3; axis++) {
    node.setFloat32(16 + axis * 4, -0.5, true);
    node.setFloat32(28 + axis * 4, 0.5, true);
  }
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  const record = (x, y, z) => {
    const bytes = new DataView(new ArrayBuffer(GPU_INSTANCE_RECORD_STRIDE));
    const affine = [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
    for (let i = 0; i < 12; i++) bytes.setFloat32(GPU_INSTANCE_RECORD_OFFSETS.current_affine + i * 4, affine[i], true);
    return bytes;
  };
  const rejectedBy = (view, records) => {
    const builder = new GeometryTraversalCertificateBuilder(asset);
    builder.prepare(records, 0, new GeometryTraversalCertificateView(view));
    return builder.outside();
  };
  const next = random(7);
  const base = cameraView([0, 2, 0], [10, 2, 0]);
  const envelope = GeometryTraversalViewEnvelope.create(base);
  assert.ok(envelope);
  let envelopeRejects = 0;
  for (let placement = 0; placement < 400; placement++) {
    const records = record((next() - 0.3) * 60, (next() - 0.5) * 30, (next() - 0.5) * 60);
    if (!rejectedBy(envelope.view, records)) continue;
    envelopeRejects++;
    for (let sample = 0; sample < 40; sample++) {
      const offset = [next() - 0.5, next() - 0.5, next() - 0.5];
      const length = Math.hypot(...offset) || 1;
      const distance = next() * VIEW_ENVELOPE_TRANSLATION * 0.99;
      const eye = [offset[0] / length * distance, 2 + offset[1] / length * distance, offset[2] / length * distance];
      const yaw = (next() - 0.5) * 2 * VIEW_ENVELOPE_ROTATION * 0.7;
      const target = [eye[0] + Math.cos(yaw) * 10, eye[1], eye[2] + Math.sin(yaw) * 10];
      const moved = cameraView(eye, target);
      if (!envelope.contains(moved)) continue;
      assert.ok(rejectedBy(moved, records), "envelope rejected a box visible from a view inside it");
    }
  }
  assert.ok(envelopeRejects > 50, "fixture must exercise rejections");
});

test("a motion-sized envelope follows the observed path and stays sound for every view it contains", () => {
  const next = random(0x30f1);
  let containedAlongPath = 0;
  let pathViews = 0;
  let checkedPoints = 0;
  for (let trial = 0; trial < 60; trial++) {
    const speed = 1 + next() * 7; // m/s
    // Up to ±24°/s: within VIEW_ENVELOPE_MAX_ROTATION over the horizon.
    const turnRate = ((next() - 0.5) * 2 * 24 * Math.PI) / 180;
    const heading = next() * Math.PI * 2;
    const start = [(next() - 0.5) * 100, 2 + next() * 10, (next() - 0.5) * 100];
    const at = (t) => {
      const yaw = heading + turnRate * t;
      const eye = [start[0] + Math.cos(heading) * speed * t, start[1], start[2] + Math.sin(heading) * speed * t];
      return cameraView(eye, [eye[0] + Math.cos(yaw) * 10, eye[1] - 0.5, eye[2] + Math.sin(yaw) * 10]);
    };
    const motion = new GeometryViewMotion();
    let view;
    for (let frame = 0; frame <= 12; frame++) {
      view = at(frame / 30);
      motion.observe(view, (frame / 30) * 1000);
    }
    const envelope = GeometryTraversalViewEnvelope.createForMotion(view, motion);
    assert.ok(envelope, "a moving perspective view has an envelope");
    assert.ok(envelope.contains(view), "the current view is inside its own envelope");
    assert.ok(envelope.translation >= VIEW_ENVELOPE_TRANSLATION);
    assert.ok(envelope.rotation >= VIEW_ENVELOPE_ROTATION && envelope.rotation <= VIEW_ENVELOPE_MAX_ROTATION + 1e-12);
    for (let step = 1; step <= 18; step++) {
      const future = at(12 / 30 + (step / 30) * (VIEW_ENVELOPE_HORIZON_SECONDS * 30) / 18);
      pathViews++;
      if (!envelope.contains(future)) continue;
      containedAlongPath++;
      const rays = cornerRays(future);
      for (let sample = 0; sample < 12; sample++) {
        const weights = rays.map(() => next());
        const sum = weights.reduce((total, value) => total + value, 0);
        const distance = 0.02 + next() ** 2 * 1500;
        const point = [0, 1, 2].map(
          (axis) =>
            future.cameraPosition[axis] +
            (distance * rays.reduce((total, ray, index) => total + ray[axis] * weights[index], 0)) / sum
        );
        if (!insideView(future, point)) continue;
        checkedPoints++;
        for (const plane of envelope.view.frustumPlanes) {
          const tolerance = 1e-4 * (1 + Math.hypot(...point.map((value, axis) => value - view.cameraPosition[axis])));
          assert.ok(signed(plane, point) >= -tolerance, `trial ${trial}: a point of a contained future view left the envelope`);
        }
      }
    }
  }
  // The fixed 2 m / 6° envelope covers well under half of these paths.
  assert.ok(containedAlongPath / pathViews > 0.85, `future views inside ${containedAlongPath}/${pathViews}`);
  assert.ok(checkedPoints > 5000, `checked points ${checkedPoints}`);
});

test("a still camera keeps the fixed envelope margins; a pause resets the motion estimate", () => {
  const view = cameraView([0, 2, 0], [10, 2, 0]);
  const motion = new GeometryViewMotion();
  for (let frame = 0; frame < 8; frame++) motion.observe(view, frame * 16);
  const envelope = GeometryTraversalViewEnvelope.createForMotion(view, motion);
  assert.equal(envelope.translation, VIEW_ENVELOPE_TRANSLATION);
  assert.equal(envelope.rotation, VIEW_ENVELOPE_ROTATION);
  motion.observe(cameraView([5, 2, 0], [15, 2, 0]), 200);
  assert.ok(Math.hypot(...motion.velocity) > 0);
  motion.observe(cameraView([6, 2, 0], [16, 2, 0]), 2000);
  assert.equal(Math.hypot(...motion.velocity), 0, "a gap longer than 0.5 s does not extrapolate");
});
