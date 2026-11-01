import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { modelGlbFixture } from "./model-glb-fixture.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";

const root = resolve(".local/p2-research/all-attributes");
await mkdir(root, { recursive: true });
const { glb } = modelGlbFixture((document, accessor) => {
  delete document.animations;
  document.scene = 0;
  document.scenes = [{ nodes: [0] }];
  document.nodes = [{ mesh: 0 }];
  const size = 17,
    count = size * size;
  const positions = new Float32Array(count * 3),
    normals = new Float32Array(count * 3);
  const tangents = new Float32Array(count * 4),
    uv0 = new Float32Array(count * 2),
    uv1 = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4),
    indices = [];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const at = y * size + x;
      positions.set([(x - 8) * 0.125, (y - 8) * 1e-6, Math.sin(x) * 1e-8], at * 3);
      normals.set([0, 0, 1], at * 3);
      tangents.set([1, 0, 0, x % 2 ? -1 : 1], at * 4);
      uv0.set([x / 16, y / 16], at * 2);
      uv1.set([x / 32, y / 32], at * 2);
      colors.set([x / 16, y / 16, 0.5, x % 2], at * 4);
      if (x < 16 && y < 16) indices.push(at, at + 1, at + size, at + 1, at + size + 1, at + size);
    }
  const primitive = document.meshes[0].primitives[0];
  primitive.attributes = {
    POSITION: accessor(positions, "VEC3"),
    NORMAL: accessor(normals, "VEC3"),
    TANGENT: accessor(tangents, "VEC4"),
    TEXCOORD_0: accessor(uv0, "VEC2"),
    TEXCOORD_1: accessor(uv1, "VEC2"),
    COLOR_0: accessor(colors, "VEC4")
  };
  primitive.indices = accessor(new Uint32Array(indices), "SCALAR", 5125);
  document.materials[0].alphaMode = "MASK";
  document.materials[0].doubleSided = true;
});
const input = join(root, "source.glb");
await writeFile(input, glb);
const run = spawnSync(NATIVE_COOKER_PATH, [input, "--out", root, "--threads", "1", "--emit-mask", "63"], {
  encoding: "utf8",
  windowsHide: true
});
assert.equal(run.status, 0, run.stderr);
await writeFile(join(root, "native.json"), run.stdout);
console.log(run.stdout.trim());
