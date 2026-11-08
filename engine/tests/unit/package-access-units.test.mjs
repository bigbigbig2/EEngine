import assert from "node:assert/strict";
import test from "node:test";
import { packAssetAccessUnits } from "../../tools/package-access-units.mjs";

const MiB = 1024 ** 2;
const blob = (id, bytes, hints = {}) => ({ id, bytes, kind: "geometry-metadata", ...hints });

test("normal units retain the existing next-fit target; a larger unit is isolated", () => {
  const input = [blob("a", 5 * MiB), blob("b", 17 * MiB), blob("c", 7 * MiB), blob("d", 9 * MiB), blob("e", 1)];
  const batches = packAssetAccessUnits(input, 16 * MiB);
  assert.deepEqual(batches.map((batch) => batch.map((b) => b.id)), [["a"], ["b"], ["c", "d"], ["e"]]);
  assert.deepEqual(batches.flat(), input, "every input is emitted once without mutation or truncation");
  assert.ok(batches.every((batch) => batch.reduce((sum, b) => sum + b.bytes, 0) <= 16 * MiB || batch.length === 1));
});

test("G/Q are adjacent and ordered even when the complete unit exceeds the target", () => {
  const g = blob("g", 12 * MiB, { accessUnit: "page-0", order: 0, kind: "geometry" });
  const q = blob("q", 8 * MiB, { accessUnit: "page-0", order: 1, kind: "query" });
  const other = blob("other", 4);
  assert.deepEqual(packAssetAccessUnits([q, other, g], 16 * MiB), [[g, q], [other]]);
});

test("the 64MiB hard bound includes every member, with exact failing identity", () => {
  const boundary = blob("at-limit", 64 * MiB);
  assert.deepEqual(packAssetAccessUnits([boundary], 16 * MiB), [[boundary]]);
  const check = (items, unit, bytes) => assert.throws(() => packAssetAccessUnits(items, 16 * MiB), (error) => {
    assert.equal(error.accessUnit, unit);
    assert.equal(error.unitBytes, bytes);
    assert.equal(error.maxShardBytes, 64 * MiB);
    assert.match(error.message, /hard shard capacity.*producer must split/);
    for (const item of items) assert.ok(error.message.includes(item.id));
    return true;
  });
  check([blob("too-large", 64 * MiB + 1)], "too-large", 64 * MiB + 1);
  check([blob("g", 32 * MiB, { accessUnit: "pair" }), blob("q", 32 * MiB + 1, { accessUnit: "pair" })], "pair", 64 * MiB + 1);
});

test("all three real failed Zorah extents fit without changing their byte counts", () => {
  const input = [20255488, 18962688, 17807872].map((bytes, id) => blob(String(id), bytes));
  assert.deepEqual(packAssetAccessUnits(input, 16 * MiB), input.map((b) => [b]));
});
