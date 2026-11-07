import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  PhysicalEnvironmentInput,
  PhysicalEnvironmentState,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import {
  CLOUD_PARAMETERS_BYTES,
  packCloudParameters,
} from "../../.test-dist/render/environment/PhysicalWeather.js";

test("weather snapshots isolate authored bytes, profiles and abort/retry time", () => {
  const input = new PhysicalEnvironmentInput();
  const rgba = new Uint8Array([255, 128, 64, 255]);
  input.weather.setField({ width: 1, height: 1, rgba });
  input.weather.configure({ enabled: true, wind: [20, -3] });
  input.timeSeconds = 9.75;
  const first = input.snapshot();
  rgba[0] = 0;
  first.weather.field.rgba[1] = 0;
  const next = input.snapshot();
  assert.equal(next.weather.field.rgba[0], 255);
  assert.equal(next.weather.field.rgba[1], 128);
  assert.ok(Object.isFrozen(next.weather.layers[0].profile));
  const state = new PhysicalEnvironmentState();
  const generation = state.stage(next, true);
  state.abort(generation);
  assert.equal(state.stage(input.snapshot(), true), generation);
  const committed = state.commit(generation);
  assert.equal(committed.snapshot.timeSeconds, 9.75);
  input.weather.configure({ coverage: 0.9 });
  assert.notEqual(committed.snapshot.weather.revision, input.snapshot().weather.revision);
});

test("cloud admission rejects malformed layers and incomplete budgets without changing input", () => {
  const weather = new PhysicalEnvironmentInput().weather;
  const initial = weather.snapshot();
  for (const input of [
    { prefixBudgetBytes: 511 },
    { prefixBudgetBytes: 513 },
    { coverage: NaN },
    { layers: [] },
    { wind: [NaN, 0] },
    { scattering: -1 },
    { layers: initial.layers.map((layer, i) => (i === 0 ? { ...layer, thickness: 0 } : layer)) },
  ]) {
    assert.throws(() => weather.configure(input), RangeError);
    assert.equal(weather.snapshot(), initial);
  }
  assert.throws(() => weather.setField({ width: 2, height: 2, rgba: new Uint8Array(15) }), RangeError);
  const data = packCloudParameters(initial, 12.5, 0.002, [0, 1, 0], [1, 2, 3], [10, 20, 30]);
  assert.equal(data.byteLength, CLOUD_PARAMETERS_BYTES);
  assert.equal(data[2], 12.5);
  assert.deepEqual([...data.slice(52, 55)], [10, 20, 30]);
  assert.deepEqual([...data.slice(16, 19)], [1500, 4000, Math.fround(0.2)]);
});

test("pinned cloud donor kernels and runtime noise keep their recorded source hashes", async () => {
  const root = new URL("../oracle/reference/clouds/", import.meta.url);
  const receipt = JSON.parse(await readFile(new URL("sources.json", root), "utf8"));
  for (const [name, expected] of Object.entries(receipt.files)) {
    const file = new URL(name.split("/").at(-1), root);
    assert.equal(
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
      expected,
      name,
    );
  }
  const assets = new URL("../../src/render/assets/clouds/", import.meta.url);
  const noise = JSON.parse(await readFile(new URL("sources.json", assets), "utf8"));
  for (const name of ["shape.bin", "shape_detail.bin", "local_weather.rgba"]) {
    assert.equal(
      createHash("sha256")
        .update(await readFile(new URL(name, assets)))
        .digest("hex"),
      noise.assets[name],
      name,
    );
  }
});
