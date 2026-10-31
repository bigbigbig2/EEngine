import assert from "node:assert/strict";
import test from "node:test";
import { mat4 } from "gl-matrix";
import { Node3D } from "../../.test-dist/scene/Node3D.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { OrbitControls } from "../../.test-dist/camera/OrbitControls.js";
import { FirstPersonControls } from "../../.test-dist/camera/FirstPersonControls.js";
import { canonicalizeSceneGeometryV1 } from "../../.test-dist/assets/geometry-product/SceneGeometryCanonicalizerV1.js";
import {
  createGltfGeometryBuildContext,
  primitiveToGeometry
} from "../../.test-dist/loaders/gltf/gltfGeometry.js";
import { buildUsdMeshNode } from "../../.test-dist/loaders/usd/usdMesh.js";

const mesh = () => new Mesh(new BoxGeometry(), new StandardMaterial());
const near = (actual, expected, tolerance = 2e-5) => {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < actual.length; index++) {
    assert.ok(
      Math.abs(actual[index] - expected[index]) <= tolerance,
      `${index}: ${actual[index]} != ${expected[index]}`
    );
  }
};

test("Scene is composition, not a reparentable node; hierarchy cannot be mutated through public arrays", () => {
  const scene = new Scene();
  const node = mesh();
  assert.equal(scene instanceof Node3D, false);
  scene.add(node);
  assert.equal(node.parent, scene.root);
  assert.throws(() => {
    node.parent = null;
  }, TypeError);
  assert.throws(() => {
    scene.root.children.push(new Node3D());
  }, TypeError);
  assert.throws(() => {
    node.position = { x: 2, y: 3, z: 4 };
  }, TypeError);
  assert.throws(() => {
    node.localTransform = {};
  }, TypeError);
  assert.equal(node.position.buffer, undefined);
  assert.equal(node.worldMatrix.buffer, undefined);
  assert.throws(() => {
    node.worldMatrix[12] = 7;
  }, TypeError);
  assert.throws(() => {
    node.position[0] = 7;
  }, TypeError);
  assert.equal(node.worldMatrix[12], 0);
  assert.throws(() => new Node3D().add(scene.root), /root cannot be parented/);
});

test("bulk hierarchy validation rejects the whole invalid add and failed reparent is unchanged", () => {
  const parent = new Node3D(),
    child = new Node3D(),
    detached = new Node3D();
  parent.add(child);
  assert.throws(() => child.add(detached, parent), /cycle/);
  assert.equal(detached.parent, null);
  assert.throws(() => parent.reparent(child), /cycle/);
  assert.equal(parent.parent, null);
  assert.equal(child.parent, parent);
  const singular = new Node3D();
  singular.scale.set(0, 1, 1);
  assert.throws(() => child.reparent(singular, { preserveWorldTransform: true }), /invertible/);
  assert.equal(child.parent, parent);
});

test("setter coalescing retains the first published world across reads, a reparent and independent readers", () => {
  const scene = new Scene(),
    a = new Node3D(),
    b = new Node3D(),
    object = mesh();
  b.position.set(10, 0, 0);
  a.add(object);
  scene.add(a, b);
  const revision = scene.changeRevision;
  object.position.x = 1;
  assert.equal(object.worldMatrix[12], 1);
  object.position.x = 2;
  object.reparent(b);
  object.position.x = 3;
  const first = scene.changesSince(revision),
    second = scene.changesSince(revision);
  assert.equal(first.instanceStructureChanged, false);
  assert.equal(first.transformedNodes.filter(({ node }) => node === object).length, 1);
  assert.equal(first.transformedNodes.find(({ node }) => node === object).previousGlobal[12], 0);
  assert.equal(second.transformedNodes.find(({ node }) => node === object).previousGlobal[12], 0);
  assert.equal(object.worldMatrix[12], 13);
  assert.equal(scene.changesSince(first.revision).transformedNodes.length, 0);
});

test("cross-scene reparent unregisters the whole old subtree and notifications follow the new owner", () => {
  const a = new Scene(),
    b = new Scene(),
    root = new Node3D(),
    object = mesh(),
    light = new PointLight();
  root.add(object, light);
  a.add(root);
  const oldRevision = a.changeRevision,
    newRevision = b.changeRevision;
  root.reparent(b.root);
  assert.equal(a.instanceCount, 0);
  assert.equal(b.instanceCount, 1);
  assert.equal(a.lights.elements.length, 0);
  assert.equal(b.lights.elements.length, 1);
  assert.equal(a.nodeCount, 1);
  assert.equal(b.nodeCount, 4, "node count includes the root, groups, meshes and lights");
  assert.equal(a.changesSince(oldRevision).instanceStructureChanged, true);
  assert.equal(b.changesSince(newRevision).instanceStructureChanged, true);
  const detachedRevision = a.changeRevision;
  root.position.x = 9;
  light.intensity = 5;
  assert.equal(a.changeRevision, detachedRevision);
  assert.equal(b.changesSince(newRevision).changedLights.includes(light), true);
  assert.equal(object.worldMatrix[12], 9);
});

test("affine matrices preserve shear exactly and invalid component/matrix writes are atomic", () => {
  const node = new Node3D();
  const affine = [1, 0, 0, 0, 0.5, 2, 0, 0, 0, 0, -3, 0, 4, 5, 6, 1];
  node.setLocalMatrix(affine);
  affine[12] = 99;
  assert.equal(node.worldMatrix[12], 4);
  assert.equal(node.worldMatrix[4], 0.5);
  assert.equal(node.localTransform.isTrs, false);
  assert.throws(() => {
    node.position.x = 2;
  }, /not representable/);
  assert.equal(node.worldMatrix[12], 4);
  const before = [...node.worldMatrix];
  assert.throws(() => node.setLocalMatrix([...before.slice(0, 15), 2]), /affine/);
  assert.throws(() => node.setLocalMatrix(before.map((x, i) => (i === 2 ? Infinity : x))), /finite/);
  assert.deepEqual([...node.worldMatrix], before);
});

test("negative scale and nonuniform rotated parents retain exact affine products and world-preserving moves", () => {
  const a = new Node3D(),
    b = new Node3D(),
    child = mesh();
  a.scale.set(-2, 3, 4);
  a.position.set(3, 1, -2);
  b.position.set(-3, 2, 1);
  b.scale.set(2, 1, 3);
  child.quaternion.set(0, Math.sin(0.3), 0, Math.cos(0.3));
  child.position.set(2, 1, 3);
  a.add(child);
  const expected = mat4.multiply(
    mat4.create(),
    Float32Array.from(a.localMatrix),
    Float32Array.from(child.localMatrix)
  );
  near(child.worldMatrix, expected);
  const before = [...child.worldMatrix];
  child.reparent(b, { preserveWorldTransform: true });
  near(child.worldMatrix, before);
  child.reparent(null, { preserveWorldTransform: true });
  near(child.worldMatrix, before);
  assert.equal(child.localTransform.isTrs, false, "nonuniform rotated parent produces real shear");
  const reflected = new Node3D();
  reflected.setLocalMatrix([-2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1]);
  assert.equal(reflected.localTransform.isTrs, true);
  reflected.position.x = 2;
  assert.equal(reflected.worldMatrix[0], -2);
});

test("Camera hierarchy uses the complete affine inverse and preserves the +Z/reverse-Z convention", () => {
  const rig = new Node3D(),
    camera = new PerspectiveCamera({ fovDegrees: 60, near: 0.2 });
  rig.scale.set(2, 3, 4);
  rig.position.set(5, 2, -1);
  camera.position.set(1, 1, 2);
  rig.add(camera);
  camera.update();
  const inverse = mat4.invert(mat4.create(), Float32Array.from(camera.worldMatrix));
  const convention = mat4.fromScaling(mat4.create(), [-1, 1, -1]);
  near(camera.viewMatrix, mat4.multiply(mat4.create(), convention, inverse));
  const point = [camera.worldMatrix[12], camera.worldMatrix[13], camera.worldMatrix[14]];
  assert.deepEqual(point, [7, 5, 7]);
  rig.position.x = 9;
  camera.update();
  assert.equal(camera.worldMatrix[12], 11);
  assert.equal(camera.projectionMatrix[14], Math.fround(0.2));
  assert.equal(camera.projectionMatrix[11], -1);
  rig.scale.x = 0;
  assert.throws(() => camera.update(), /invertible/);
});

test("Camera and ordinary node clone use controlled hierarchy edges and independent transforms", () => {
  const original = mesh(),
    camera = new PerspectiveCamera({ fovDegrees: 70 });
  const light = new PointLight(),
    spot = new SpotLight();
  light.color.set(0.1, 0.2, 0.3);
  light.intensity = 7;
  light.distance = 12;
  light.radius = 0.5;
  light._gpu_shadowmap_id = 42;
  spot.angle = 0.4;
  spot.penumbra = 0.2;
  spot.distance = 8;
  camera.position.set(1, 2, 3);
  original.add(camera, light, spot);
  const copy = original.clone();
  assert.equal(copy.geometry, original.geometry);
  assert.equal(copy.children[0].parent, copy);
  assert.equal(copy.children[0].fovDegrees, 70);
  copy.children[0].position.x = 9;
  assert.equal(camera.position.x, 1);
  assert.ok(copy.children[1] instanceof PointLight);
  near(copy.children[1].color, light.color);
  assert.notEqual(copy.children[1].color, light.color);
  assert.equal(copy.children[1].intensity, 7);
  assert.equal(copy.children[1].distance, 12);
  assert.equal(copy.children[1].radius, 0.5);
  assert.equal(copy.children[1]._gpu_shadowmap_id, -1);
  assert.equal(copy.children[2].angle, 0.4);
  assert.equal(copy.children[2].penumbra, 0.2);
  assert.equal(copy.children[2].distance, 8);
});

test("immutable Geometry owns inputs and snapshots; canonicalization reads source without meshlet round trips", () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const colors = new Uint8Array([255, 128, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0]);
  const geometry = new Geometry({
    sourceId: "owned triangle",
    indices: [0, 1, 2],
    attributes: [
      { semantic: "position", componentCount: 3, data: positions },
      { semantic: "color", componentCount: 4, normalized: true, data: colors }
    ]
  });
  positions.fill(99);
  colors.fill(0);
  const snapshot = geometry.snapshot();
  snapshot.indices[0] = 2;
  snapshot.attributes.get("position").data.fill(50);
  const object = new Mesh(geometry, new StandardMaterial()),
    scene = new Scene();
  scene.add(object);
  const canonical = canonicalizeSceneGeometryV1(scene),
    domain = canonical.domains[0];
  assert.equal(geometry.meshlets, undefined);
  assert.equal(domain.vertices[18], 1);
  assert.deepEqual([...domain.indices], [0, 1, 2]);
  assert.equal(domain.vertices[14], 1);
  assert.equal(domain.vertices[15], Math.fround(128 / 255));
  assert.equal(domain.vertices[18 + 17], Math.fround(128 / 255));
  assert.equal(domain.generateNormals, true);
  assert.throws(() => {
    geometry.bounds.box[0] = -99;
  }, TypeError);
  const normalized = new Geometry({
    sourceId: "normalized positions",
    indices: [0, 1, 2],
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        normalized: true,
        data: new Int8Array([-128, 0, 0, 127, 0, 0, 0, 127, 0])
      }
    ]
  });
  near(normalized.bounds.box, [-1, 0, 0, 1, 1, 0]);
  near(normalized.snapshot().bounds.box, normalized.bounds.box);
  const normalizedScene = new Scene();
  normalizedScene.add(new Mesh(normalized, new StandardMaterial()));
  const normalizedDomain = canonicalizeSceneGeometryV1(normalizedScene).domains[0];
  assert.equal(normalizedDomain.vertices[0], normalized.bounds.box[0]);
  assert.equal(normalizedDomain.vertices[18], normalized.bounds.box[3]);
});

test("material numeric changes leave geometry cook input stable; actual UV profile changes do not", () => {
  const scene = new Scene(),
    object = mesh();
  scene.add(object);
  const before = canonicalizeSceneGeometryV1(scene);
  object.material.roughness_factor = 0.2;
  const numeric = canonicalizeSceneGeometryV1(scene);
  assert.deepEqual(new Uint8Array(numeric.canonicalInput), new Uint8Array(before.canonicalInput));
  object.material.texture_normal = {};
  object.material.normal_uv_scale = [2, 3];
  const variant = canonicalizeSceneGeometryV1(scene);
  assert.notDeepEqual(new Uint8Array(variant.canonicalInput), new Uint8Array(before.canonicalInput));
  assert.deepEqual(variant.domains[0].appearance.uvWeights.slice(0, 2), [Math.fround(0.2), Math.fround(0.3)]);
});

test("ordinary glTF and USD authoring paths produce owned logical Geometry without a meshlet packer", () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const doc = {
    buffers: [positions.buffer],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
    accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, type: "VEC3", count: 3 }]
  };
  const primitive = { attributes: { POSITION: 0 } },
    context = createGltfGeometryBuildContext();
  const geometry = primitiveToGeometry(doc, primitive, "triangle", context);
  assert.ok(geometry instanceof Geometry);
  assert.equal(geometry.name, "triangle");
  assert.equal(
    primitiveToGeometry(doc, primitive, "triangle", context),
    geometry,
    "shared primitive retains one version"
  );
  positions.fill(99);
  near(geometry.bounds.box, [0, 0, 0, 1, 1, 0]);
  const usd = buildUsdMeshNode(
    "/triangle",
    "triangle",
    {
      "/triangle.faceVertexCounts": { fields: { default: [3] } },
      "/triangle.faceVertexIndices": { fields: { default: [0, 1, 2] } },
      "/triangle.points": { fields: { default: [0, 0, 0, 1, 0, 0, 0, 1, 0] } }
    },
    new Map(),
    mat4.fromTranslation(mat4.create(), [3, 0, 0])
  );
  assert.ok(usd.geometry instanceof Geometry);
  assert.equal(usd.geometry.meshlets, undefined);
  assert.equal(usd.worldMatrix[12], 3);
  assert.equal(usd.geometry.snapshot().attributes.has("normal"), true);
  const scene = new Scene();
  scene.add(new Mesh(geometry, new StandardMaterial()), usd);
  const canonical = canonicalizeSceneGeometryV1(scene);
  assert.equal(canonical.domains.length, 2);
  assert.equal(canonical.domains[0].generateNormals, true);
  assert.equal(canonical.domains[1].generateNormals, false);
});

test("dirty evaluation does not revisit an unrelated branch and Camera membership is not Mesh structure", () => {
  class CountedNode extends Node3D {
    updates = 0;
    visits = 0;
    updateMatrices() {
      this.visits++;
      super.updateMatrices();
    }
    onWorldMatrixUpdated() {
      this.updates++;
    }
  }
  const scene = new Scene(),
    a = new CountedNode(),
    b = new CountedNode(),
    camera = new PerspectiveCamera();
  scene.add(a, b);
  scene.updateMatrices();
  const revision = scene.changeRevision,
    previousB = b.updates;
  scene.add(camera);
  assert.equal(scene.changesSince(revision).instanceStructureChanged, false);
  const previousVisits = b.visits;
  a.position.x = 2;
  a.position.y = 3;
  scene.changesSince(revision);
  assert.equal(b.updates, previousB);
  assert.equal(b.visits, previousVisits, "unchanged sibling is not even traversed");
  assert.equal(a.worldMatrix[12], 2);
});

test("early world reads still propagate ancestor changes to descendants and bound queries are current", () => {
  const scene = new Scene(),
    group = new Node3D(),
    object = mesh();
  group.add(object);
  scene.add(group);
  scene.updateMatrices();
  const initialBox = [...object.bounding_box];
  const revision = scene.changeRevision;
  group.position.x = 4;
  assert.equal(group.worldMatrix[12], 4, "evaluate the ancestor before the traversal");
  scene.updateMatrices();
  assert.equal(object.worldMatrix[12], 4);
  object.position.x = 2;
  assert.equal(object.bounding_box[0], initialBox[0] + 6, "no explicit update required");
  assert.equal(object.bounding_sphere[0], 6);
  assert.equal(scene.instances.bounding_box.x0, initialBox[0] + 6);
  const clone = object.clone();
  assert.equal(clone.bounding_box[0], initialBox[0] + 2, "a detached clone has local, not old world bounds");
  assert.equal(
    scene.changesSince(revision).transformedNodes.find(({ node }) => node === object).previousGlobal[12],
    0
  );
});

test("hierarchy membership completes before lazy world validation and can be repaired or removed", () => {
  const scene = new Scene(),
    parent = new Node3D(),
    child = mesh();
  parent.scale.setScalar(1e30);
  child.scale.setScalar(1e30);
  scene.add(parent);
  parent.add(child);
  assert.equal(scene.instanceCount, 1);
  assert.equal(child.parent, parent);
  assert.throws(() => child.worldMatrix, /finite float32/);
  assert.equal(scene.remove(child), true, "detach must not leave a half-registered subtree");
  assert.equal(scene.instanceCount, 0);
  assert.equal(child.parent, null);
  assert.ok([...child.worldMatrix].every(Number.isFinite));
  parent.scale.setScalar(1);
  parent.add(child);
  assert.equal(scene.instanceCount, 1);
  assert.ok([...child.worldMatrix].every(Number.isFinite));
});

test("overflowing component writes do not change the affine truth or publish a dirty event", () => {
  const scene = new Scene(),
    node = mesh();
  scene.add(node);
  const revision = scene.changeRevision,
    before = [...node.localMatrix];
  assert.throws(() => node.quaternion.set(1e38, 1e38, 1e38, 1e38), /finite/);
  assert.deepEqual([...node.localMatrix], before);
  assert.equal(scene.changeRevision, revision);
  node.position.set(0.123456789, 2, 3);
  assert.equal(node.clone().position.x, node.position.x, "clone preserves authored double precision");
});

test("small invertible rigs remain valid; world overflow is explicit and can be repaired", () => {
  const rig = new Node3D(),
    camera = new PerspectiveCamera();
  rig.scale.set(1e-5, 1e-5, 1e-5);
  rig.add(camera);
  camera.update();
  const inverse = mat4.invert(mat4.create(), Float32Array.from(camera.worldMatrix));
  const convention = mat4.fromScaling(mat4.create(), [-1, 1, -1]);
  near(camera.viewMatrix, mat4.multiply(mat4.create(), convention, inverse));
  const parent = new Node3D(),
    child = new Node3D();
  parent.add(child);
  parent.scale.setScalar(1e30);
  child.scale.setScalar(1e30);
  assert.throws(() => child.worldMatrix, /finite float32/);
  parent.scale.setScalar(1);
  assert.ok([...child.worldMatrix].every(Number.isFinite));
});

test("Orbit and FirstPerson controls read/write world pose through a translated, scaled camera rig", () => {
  const listeners = new Map();
  const windowBefore = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const element = {
    style: {},
    clientHeight: 600,
    clientWidth: 800,
    ownerDocument: { addEventListener() {}, removeEventListener() {} },
    addEventListener(name, callback) {
      listeners.set(name, callback);
    },
    removeEventListener() {},
    getBoundingClientRect() {
      return { width: 800, height: 600, left: 0, top: 0 };
    }
  };
  try {
    const rig = new Node3D(),
      camera = new PerspectiveCamera();
    rig.position.set(5, 2, -1);
    rig.scale.set(2, 3, 4);
    rig.add(camera);
    camera.setWorldPosition({ x: 0, y: 2, z: 10 });
    camera.lookAt({ x: 0, y: 2, z: 0 });
    const orbit = new OrbitControls(camera, element);
    orbit.target.set(0, 2, 0);
    orbit.reset();
    near(camera.getWorldPosition().toArray(), [0, 2, 10]);
    rig.position.x += 3;
    const moved = camera.getWorldPosition().toArray();
    orbit.update(0);
    near(camera.getWorldPosition().toArray(), moved);
    orbit.dispose();
    const first = new FirstPersonControls(camera, element);
    first.saveState();
    camera.setWorldPosition({ x: 3, y: 4, z: 5 });
    first.reset();
    near(camera.getWorldPosition().toArray(), moved);
    first.update(0);
    near(camera.getWorldPosition().toArray(), moved);
    first.dispose();
  } finally {
    if (windowBefore === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = windowBefore;
    }
  }
});
