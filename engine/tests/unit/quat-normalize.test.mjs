import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { quat } from "gl-matrix";
import { Quat } from "../../.test-dist/core/math/Quat.js";
import { readInstanceProduct, writeInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";

test("quaternion normalization survives TypedArray JIT warmup and matches gl-matrix", () => {
  const moduleUrl = new URL("../../.test-dist/core/math/Quat.js", import.meta.url).href;
  const warmup = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { Quat } from ${JSON.stringify(moduleUrl)};
    for (let index = 0; index < 100000; index++) {
      try {
        new Quat(0, 0, 0, 1).normalize();
      } catch (error) {
        console.error(index, error);
        process.exit(1);
      }
    }
  `
    ],
    { encoding: "utf8", windowsHide: true, timeout: 10000 }
  );
  assert.equal(warmup.status, 0, warmup.stderr || warmup.error?.message);
  const expected = new Float64Array(4);
  for (let index = 0; index < 20000; index++) {
    const input = [(index % 7) - 3, (index % 11) - 5, (index % 13) - 6, 2];
    quat.normalize(expected, input);
    const value = new Quat(...input);
    assert.equal(value.normalize(), value);
    for (let component = 0; component < 4; component++) {
      assert.ok(Math.abs(value[component] - expected[component]) < 1e-12);
    }
  }
  assert.deepEqual(new Quat(0, 0, 0, 0).normalize().toArray(), [0, 0, 0, 1]);
  assert.deepEqual(new Quat(1e-10, 0, 0, 0).normalize().toArray(), [0, 0, 0, 1]);
});

test("warm instance-product composition preserves all matrix bits, identities and flags", () => {
  const count = 4096;
  const ids = Uint32Array.from({ length: count }, (_, index) => index);
  const flags = Uint32Array.from(ids, (index) => index % 8);
  const matrices = new Float32Array(count * 16);
  for (let index = 0; index < count; index++) {
    matrices.set(
      [
        index % 2 ? -1 : 1,
        0,
        0,
        0,
        index % 3 ? 0 : 0.125,
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        index * 0.25,
        -index * 0.125,
        index % 17,
        1
      ],
      index * 16
    );
  }
  const decoded = readInstanceProduct(writeInstanceProduct({ ids, flags, matrices }));
  assert.deepEqual(decoded.ids, ids);
  assert.deepEqual(decoded.flags, flags);
  assert.deepEqual(new Uint32Array(decoded.matrices.buffer), new Uint32Array(matrices.buffer));
});
