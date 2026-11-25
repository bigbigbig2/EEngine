import assert from "node:assert/strict";
import test from "node:test";
import {
  composePlacement,
  matrixError,
  placementWithinTolerance,
  plantSeed,
  validateAssemblyManifest,
  invertAffine,
  mul4,
  sha256,
  PLANT_ROW_BYTES
} from "../../tools/vegetation/assembly-manifest.mjs";
import { deriveSceneAssemblyManifest, readAccessorVectors, trsMatrix } from "../../tools/vegetation/scene-assembly-input.mjs";

const box = (r) => ({ min: [-r, -r, -r], max: [r, r, r] });
const yaw = (angle) => [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];

/** Synthetic scene: 3 identical trees, 1 unique tree, 40 pebble nodes + 50 instanced pebbles, 40 big rocks. */
function syntheticScene() {
  const accessors = [box(0.3), box(0.2), box(0.1), box(5)].map((b, i) => ({ ...b, count: 3, type: "VEC3", componentType: 5126, i }));
  const gltf = {
    materials: [{ name: "bark" }, { name: "twig", alphaMode: "MASK" }, { name: "stone" }],
    accessors,
    meshes: [
      { name: "trunk", primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
      { name: "twig", primitives: [{ attributes: { POSITION: 1 }, material: 1 }] },
      { name: "pebble", primitives: [{ attributes: { POSITION: 2 }, material: 2 }, { attributes: { POSITION: 2 }, material: 0 }] },
      { name: "boulder", primitives: [{ attributes: { POSITION: 3 }, material: 2 }] }
    ],
    nodes: [],
    scenes: [{ nodes: [] }],
    scene: 0
  };
  const push = (node) => gltf.nodes.push(node) - 1;
  const tree = (name, translation, rotation, scale, twigCount = 2) => {
    const children = [push({ mesh: 0 })];
    for (let i = 0; i < twigCount; ++i) children.push(push({ mesh: 1, translation: [0.4, 1 + i, 0], rotation: yaw(i), scale: [0.5, 0.5, 0.5] }));
    return push({ name, translation, rotation, scale, children });
  };
  const roots = gltf.scenes[0].nodes;
  roots.push(tree("pine", [10, 0, 0], yaw(0.3), [1.2, 1.2, 1.2]));
  roots.push(tree("pine", [-7, 0.5, 3], yaw(2.1), [0.8, 0.8, 0.8]));
  // Nested under a grouping node: still an occurrence of the same template.
  const grove = push({ name: "grove", translation: [100, 0, 100], children: [tree("pine", [1, 0, 1], yaw(-1), [1, 1, 1])] });
  roots.push(grove);
  roots.push(tree("unique", [50, 0, 0], yaw(0), [1, 1, 1], 3));
  for (let i = 0; i < 40; ++i) roots.push(push({ mesh: 2, translation: [i, 0, -20], scale: [2, 2, 2] }));
  const instanced = push({ mesh: 2, translation: [0, 0, -40], extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } } });
  roots.push(instanced);
  for (let i = 0; i < 40; ++i) roots.push(push({ mesh: 3, translation: [i * 20, 0, 200] }));
  const instances = Array.from({ length: 50 }, (_, i) => trsMatrix([i * 0.5, 0, 0]));
  return { gltf, instanced, readInstanceTransforms: (node) => (node === instanced ? instances : null) };
}

test("generic scenes: repeated multi-mesh subtrees become assemblies, small mass placements scatter", () => {
  const { gltf, instanced, readInstanceTransforms } = syntheticScene();
  const { manifest, binaries } = deriveSceneAssemblyManifest(gltf, readInstanceTransforms);
  assert.equal(manifest.assemblies.length, 1);
  const [pine] = manifest.assemblies;
  assert.equal(pine.name, "pine");
  assert.equal(pine.class, "tree");
  assert.equal(pine.parts.length, 3);
  assert.equal(manifest.plants.count, 3);
  // Every plant x part reproduces the world matrix of the original component node.
  const plants = binaries.get("plants.bin");
  const view = new DataView(plants.buffer);
  const world = (index, parentWorld = null) => {
    const chain = [];
    for (let n = index; n !== undefined; n = gltf.nodes.findIndex((p) => p.children?.includes(n))) {
      if (n < 0) break;
      chain.unshift(n);
    }
    return chain.reduce((m, n) => {
      const node = gltf.nodes[n];
      return mul4(m, node.matrix ?? trsMatrix(node.translation, node.rotation, node.scale));
    }, parentWorld ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  };
  for (let p = 0; p < 3; ++p) {
    const plantNode = view.getUint32(p * PLANT_ROW_BYTES + 16, true);
    const transform = Array.from({ length: 16 }, (_, k) => view.getFloat32(p * PLANT_ROW_BYTES + 32 + k * 4, true));
    const componentNodes = [plantNode, ...gltf.nodes[plantNode].children].filter((n) => gltf.nodes[n].mesh !== undefined);
    for (const n of gltf.nodes[plantNode].children) {
      const reference = world(n).map(Math.fround);
      const best = Math.min(...pine.parts.map((part) => {
        const e = matrixError(composePlacement(transform, part.transform), reference);
        return placementWithinTolerance(e, reference) ? 0 : 1;
      }));
      assert.equal(best, 0, `plant ${p} component ${n} not reproduced`);
    }
    assert.ok(componentNodes.every((n) => manifest.replacedNodes.includes(n)));
  }
  // Pebbles: 40 nodes + 50 instances, two primitives, one scatter entry; boulders stay ordinary.
  assert.equal(manifest.scatter.length, 1);
  assert.equal(manifest.scatter[0].mesh, 2);
  assert.deepEqual(manifest.scatter[0].primitives, [0, 1]);
  assert.equal(manifest.scatter[0].placements.count, 90);
  assert.ok(manifest.replacedNodes.includes(instanced));
  assert.ok(!manifest.replacedNodes.some((n) => gltf.nodes[n].mesh === 3));
  // The unique tree stays ordinary.
  const unique = gltf.nodes.findIndex((n) => n.name === "unique");
  assert.ok(!gltf.nodes[unique].children.some((n) => manifest.replacedNodes.includes(n)));
});

test("manifest validation rejects corrupt binaries, classes, parts and node lists", () => {
  const { gltf, readInstanceTransforms } = syntheticScene();
  const { manifest, binaries } = deriveSceneAssemblyManifest(gltf, readInstanceTransforms);
  const clone = () => JSON.parse(JSON.stringify(manifest));
  const reject = (mutate, pattern, mutateBinaries, rehash = false) => {
    const m = clone();
    const b = new Map([...binaries].map(([k, v]) => [k, v.slice()]));
    mutateBinaries?.(b);
    if (rehash) m.plants.sha256 = sha256(b.get("plants.bin"));
    mutate(m);
    assert.throws(() => validateAssemblyManifest(m, b, gltf), pattern);
  };
  assert.doesNotThrow(() => validateAssemblyManifest(clone(), binaries, gltf));
  reject((m) => (m.schema = "v0"), /schema/);
  reject((m) => (m.assemblies[0].class = "bush"), /class/);
  reject((m) => (m.assemblies[0].parts[0].mesh = 99), /missing primitive/);
  reject((m) => m.assemblies[0].parts.push({ ...m.assemblies[0].parts[0] }), /duplicates part/);
  reject((m) => (m.assemblies[0].parts.length = 1), /at least 2 parts/);
  reject(() => {}, /hash/, (b) => (b.get("plants.bin")[40] ^= 1));
  reject(() => {}, /assembly out of range/, (b) => b.get("plants.bin").set([9, 0, 0, 0], 0), true);
  reject(() => {}, /reserved words/, (b) => b.get("plants.bin").set([1], 24), true);
  reject((m) => (m.plants.sha256 = "0".repeat(64)), /hash/);
  reject((m) => m.replacedNodes.reverse(), /sorted unique/);
  reject((m) => (m.scatter[0].primitives = [0, 0]), /primitives/);
  reject((m) => (m.assemblies[0].lodScale = -1), /lodScale/);
});

test("placement composition and tolerance", () => {
  const plant = trsMatrix([123.25, 4.5, -987.75], yaw(1.1), [1.3, 1.3, 1.3]).map(Math.fround);
  const part = trsMatrix([0.3, 5.2, -0.1], [0.1, 0.7, 0.1, 0.7], [0.4, 0.4, 0.4]).map(Math.fround);
  const world = mul4(plant, part).map(Math.fround);
  const recovered = mul4(invertAffine(plant), world).map(Math.fround);
  const error = matrixError(composePlacement(plant, recovered), world);
  assert.ok(placementWithinTolerance(error, world), JSON.stringify(error));
  const shifted = world.slice();
  shifted[12] += 0.01;
  assert.ok(!placementWithinTolerance(matrixError(composePlacement(plant, recovered), shifted), shifted));
  assert.equal(plantSeed(3, 77), plantSeed(3, 77));
  assert.notEqual(plantSeed(3, 77), plantSeed(3, 78));
  assert.notEqual(plantSeed(3, 77), plantSeed(77, 3));
});

test("S1: instanced mesh nodes inside a repeated subtree are not replaced (no geometry dropped)", () => {
  const { gltf, readInstanceTransforms } = syntheticScene();
  const inner = [];
  for (const root of gltf.scenes[0].nodes) {
    const node = gltf.nodes[root];
    if (node.name !== "pine") continue;
    const n = gltf.nodes.push({ mesh: 1, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } } }) - 1;
    node.children.push(n);
    inner.push(n);
  }
  const reads = (n) => (inner.includes(n) ? [trsMatrix([0, 1, 0]), trsMatrix([0, 2, 0])] : readInstanceTransforms(n));
  const { manifest } = deriveSceneAssemblyManifest(gltf, reads);
  assert.equal(manifest.assemblies.length, 1);
  assert.ok(inner.length >= 2);
  for (const n of inner) assert.ok(!manifest.assemblies[0].parts.some((p) => p.node === n), `instanced node ${n} became a part`);
  const kept = inner.filter((n) => !manifest.replacedNodes.includes(n) || manifest.scatter.some((s) => s.mesh === 1));
  assert.equal(kept.length, inner.length);
  assert.throws(() => deriveSceneAssemblyManifest(gltf, () => null), /no readable instance transforms/);
});

test("S2: instance accessors decode componentType and normalized", () => {
  const buf = Buffer.alloc(32);
  buf.writeInt16LE(32767, 0); buf.writeInt16LE(-32768, 2); buf.writeInt16LE(0, 4); buf.writeInt16LE(16384, 6);
  buf.writeUInt8(255, 8); buf.writeUInt8(0, 9); buf.writeUInt8(51, 10);
  buf.writeFloatLE(-0, 12); buf.writeFloatLE(2.5, 16); buf.writeFloatLE(3, 20);
  const gltf = {
    bufferViews: [{ buffer: 0, byteOffset: 0 }, { buffer: 0, byteOffset: 8 }, { buffer: 0, byteOffset: 12 }],
    accessors: [
      { bufferView: 0, componentType: 5122, normalized: true, count: 1, type: "VEC4" },
      { bufferView: 1, componentType: 5121, normalized: true, count: 1, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 1, type: "VEC3" },
      { bufferView: 0, componentType: 5122, count: 1, type: "VEC4" },
      { bufferView: 0, componentType: 5125, count: 1, type: "VEC4" }
    ]
  };
  const [r] = readAccessorVectors(gltf, [buf], 0, 4);
  assert.deepEqual(r.slice(0, 3), [1, -1, 0]);
  assert.ok(Math.abs(r[3] - 16384 / 32767) < 1e-12);
  assert.deepEqual(readAccessorVectors(gltf, [buf], 1, 3)[0], [1, 0, 0.2]);
  const [f] = readAccessorVectors(gltf, [buf], 2, 3);
  assert.ok(Object.is(f[0], -0));
  assert.deepEqual(f.slice(1), [2.5, 3]);
  assert.throws(() => readAccessorVectors(gltf, [buf], 3, 4), /must be normalized/);
  assert.throws(() => readAccessorVectors(gltf, [buf], 4, 4), /unsupported componentType/);
});