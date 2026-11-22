import assert from "node:assert/strict";
import test from "node:test";
import {
  isSharedView,
  privateColumnBytes,
  shareColumns,
  shareView,
} from "../../.test-dist/assets/SharedColumns.js";

test("shared views copy exactly the view bytes and keep their element type", () => {
  const backing = new Uint8Array(64).map((_, i) => i);
  const view = new Uint32Array(backing.buffer, 8, 4);
  const shared = shareView(view);
  assert.ok(isSharedView(shared));
  assert.ok(shared instanceof Uint32Array);
  assert.equal(shared.byteLength, 16);
  assert.deepEqual([...shared], [...view]);
  assert.equal(shareView(shared), shared, "already shared views are returned as is");
  const data = shareView(new DataView(backing.buffer, 4, 8));
  assert.ok(data instanceof DataView && isSharedView(data));
  assert.equal(data.getUint8(0), 4);
});

test("shareColumns replaces typed columns of plain records and arrays only", () => {
  class Opaque {
    bytes = new Uint8Array(4);
  }
  const opaque = new Opaque();
  const record = Object.freeze({
    count: 3,
    name: "product",
    queryIndex: new Uint8Array([1, 2, 3]),
    nested: { incoming: new Uint32Array([7, 8]) },
    list: [new Uint16Array([5]), 9],
    opaque,
  });
  const shared = shareColumns(record);
  assert.notEqual(shared, record);
  assert.ok(Object.isFrozen(shared), "frozen records stay frozen");
  assert.equal(shared.count, 3);
  assert.equal(shared.name, "product");
  assert.ok(isSharedView(shared.queryIndex));
  assert.deepEqual([...shared.queryIndex], [1, 2, 3]);
  assert.ok(isSharedView(shared.nested.incoming));
  assert.ok(isSharedView(shared.list[0]));
  assert.equal(shared.list[1], 9);
  assert.equal(shared.opaque, opaque, "class instances are not rewritten");
  assert.equal(isSharedView(record.queryIndex), false, "the input is not mutated");
});

test("privateColumnBytes counts only non-shared direct columns", () => {
  const record = { a: new Uint8Array(10), b: shareView(new Uint8Array(20)), c: 5 };
  assert.equal(privateColumnBytes(record), 10);
  assert.equal(privateColumnBytes(shareColumns(record)), 0);
});

test("shared columns survive a structured clone as shared memory", () => {
  const shared = shareColumns({ queryIndex: new Uint8Array([4, 5, 6]) });
  const clone = structuredClone(shared);
  assert.ok(isSharedView(clone.queryIndex));
  clone.queryIndex[0] = 40;
  assert.equal(shared.queryIndex[0], 40, "a clone maps the same memory instead of copying it");
});
