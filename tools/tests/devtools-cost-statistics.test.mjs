import assert from "node:assert/strict";
import test from "node:test";
import { MODE_ORDERS, distribution, pairedDeltas } from "../../validation/labs/devtools-integration/cost-statistics.mjs";

test("balanced order covers every position and directed carryover once", () => {
  const edges = [];
  for (let column = 0; column < 4; column++) assert.equal(new Set(MODE_ORDERS.map((r) => r[column])).size, 4);
  for (const row of MODE_ORDERS) for (let i = 1; i < row.length; i++) edges.push(`${row[i - 1]}:${row[i]}`);
  assert.equal(new Set(edges).size, 12);
});

test("nearest rank preserves empty status and rejects invalid samples", () => {
  assert.deepEqual(distribution([]), { count: 0, p50: null, p95: null, p99: null });
  assert.deepEqual(distribution([4, 1, 3, 2]), { count: 4, p50: 2, p95: 4, p99: 4 });
  assert.throws(() => distribution([NaN]));
});

test("unknown conditions, changed work and thermal drift cannot produce paired deltas", () => {
  const sensor = { name: "device", driver: "driver", uuid: "uuid", temperature: 60, graphicsClock: 1000 };
  const window = { round: 0, invalidReasons: [], conditions: { camera: 1 }, cpu: { p50: 2, p95: 3 }, interval: { p50: 4, p95: 5 }, sensors: [sensor, sensor] };
  assert.equal(pairedDeltas([{ ...window, name: "off" }, { ...window, name: "capture" }])[0].cpuP50DeltaMs, 0);
  for (const change of [
    { sensors: [null, sensor] },
    { sensors: [sensor, { ...sensor, temperature: 64 }] },
    { conditions: { camera: 2 } },
    { invalidReasons: ["residency-not-settled"] }
  ]) {
    const pair = pairedDeltas([{ ...window, name: "off" }, { ...window, ...change, name: "capture" }])[0];
    assert.equal(pair.valid, false);
    assert.equal(pair.cpuP50DeltaMs, null);
  }
});
