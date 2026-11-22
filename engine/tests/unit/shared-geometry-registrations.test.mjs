import assert from "node:assert/strict";
import test from "node:test";
import { SharedGeometryRegistrations } from "../../.test-dist/assets/codec/SharedGeometryRegistrations.js";
import { isSharedView } from "../../.test-dist/assets/SharedColumns.js";

const value = (bytes) => ({
  url: "u",
  descriptor: { queryIndex: new Uint8Array(bytes) },
  derived: { control: { roots: new Uint32Array(2) } },
});

test("one shared copy per key, built once, with every typed column shared", () => {
  const cache = new SharedGeometryRegistrations(1024, true);
  const key = {};
  let builds = 0;
  const first = cache.get(key, () => (builds++, value(100)));
  const again = cache.get(key, () => (builds++, value(100)));
  assert.equal(first, again);
  assert.equal(builds, 1);
  assert.ok(isSharedView(first.descriptor.queryIndex));
  assert.ok(isSharedView(first.derived.control.roots));
  assert.equal(first.url, "u");
  assert.deepEqual(cache.evidence(), { entries: 1, bytes: 108, created: 1, evicted: 0, shared: true });
});

test("the byte budget evicts least recently used copies but never the one just built", () => {
  const cache = new SharedGeometryRegistrations(250, true);
  const [a, b, c] = [{}, {}, {}];
  cache.get(a, () => value(100));
  cache.get(b, () => value(100));
  cache.get(a, () => value(100));
  cache.get(c, () => value(100));
  const evidence = cache.evidence();
  assert.equal(evidence.entries, 2);
  assert.equal(evidence.evicted, 1);
  let rebuilt = 0;
  cache.get(a, () => (rebuilt++, value(100)));
  assert.equal(rebuilt, 0, "a was used more recently than b");
  cache.get(b, () => (rebuilt++, value(100)));
  assert.equal(rebuilt, 1, "b was evicted");
  const huge = new SharedGeometryRegistrations(10, true);
  const kept = huge.get({}, () => value(100));
  assert.ok(isSharedView(kept.descriptor.queryIndex), "an oversize value is still returned shared");
});

test("without shared memory the value is posted as built and nothing is retained", () => {
  const cache = new SharedGeometryRegistrations(1024, false);
  const built = value(8);
  assert.equal(
    cache.get({}, () => built),
    built,
  );
  assert.equal(isSharedView(built.descriptor.queryIndex), false);
  assert.equal(cache.evidence().entries, 0);
  assert.throws(() => new SharedGeometryRegistrations(-1, true), RangeError);
});
