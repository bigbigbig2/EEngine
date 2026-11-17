import assert from "node:assert/strict";
import { test } from "node:test";
import { GiWorldDemand } from "../../.test-dist/render/gi/v3/GiWorldDemand.js";
import { giV3Settings } from "../../.test-dist/render/gi/v3/GiV3Settings.js";

test("M1 View union retains full keys, rolls only across brick boundaries and rejects whole excess", () => {
  const demand = new GiWorldDemand(giV3Settings({ levels: 1, logicalBricksPerAxis: 2 }));
  const first = {}, second = {};
  demand.setView(first, [-0.01, 0, 0]);
  const a = demand.capture(16), revision = demand.version;
  assert.equal(a.length, 8);
  demand.setView(first, [-0.02, 0, 0]);
  assert.equal(demand.version, revision);
  assert.equal(demand.capture(16), a);
  demand.setView(second, [100, 0, 0]);
  assert.equal(demand.capture(16).length, 16);
  assert.throws(() => { demand.setView(second, [101.6, 0, 0]); demand.capture(8); }, /union/);
  demand.releaseView(second);
  assert.equal(demand.capture(16).length, 8);
  assert.throws(() => demand.setView(first, [1, NaN, 0]), RangeError);
  assert.equal(demand.capture(16).length, 8);
  demand.releaseView(first);
  assert.equal(demand.capture(16).length, 0);
});
