import assert from "node:assert/strict";
import test, { after } from "node:test";
import { GpuModelResidency } from "../../.test-dist/gpu/GpuModelResidency.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { CookedDedicatedWorker } from "../helpers/cooked-dedicated-worker.mjs";
import { cookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
globalThis.Worker = CookedDedicatedWorker;
after(() => cookedAssetPreparation().dispose());

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(replacement, activation) {
  const initialActive = deferred();
  let retains = 0,
    starts = 0,
    cancels = 0,
    destroyed = 0;
  const active = new Map(),
    released = [];
  const initial = triangleProductFixture().descriptor;
  initial.productId.fill(1);
  const next = {
    ...initial,
    productId: new Uint8Array(32).fill(2),
    revision: 1,
    replaces: { productId: initial.productId, revision: 0 }
  };
  const device = { queue: { onSubmittedWorkDone: () => Promise.resolve() } };
  const owner = new GpuModelResidency(device);
  owner.productsValue = {
    async load(source, options) {
      const slot = source.descriptor.productId[0];
      const shard = {
        productTableSlot: slot,
        productGeneration: 1,
        assetCount: 1,
        residency: { async retainAssets() { return () => {}; } },
        descriptor: source.descriptor
      };
      options.onMetadataReady(shard);
      if (activation) await activation(slot, options.signal);
      active.set(slot, shard);
      if (slot === 1) initialActive.resolve();
      return shard;
    },
    async release(slot) {
      active.delete(slot);
      released.push(slot);
    },
    activeResidencies: () => [...active.values()],
    evidence: () => ({ active: active.size }),
    destroy() {
      destroyed++;
    }
  };
  owner.streamingValue = { registerProduct() {}, withdrawProduct() {}, destroy() {} };
  const content = {
    identity: {},
    definition: { materials: [], primitives: [{ geometryIndex: 0 }] },
    retain() {
      retains++;
      return () => {
        retains--;
      };
    },
    mapProduct: async () => ({ materials: [], profiles: [{}] }),
    acquireGeometry() {
      starts++;
      return {
        release() {
          cancels++;
        },
        async *revisions() {
          yield { descriptor: initial, release() {} };
          if (replacement) {
            await replacement.promise;
            yield { descriptor: next, release() {} };
          }
        }
      };
    }
  };
  return {
    owner,
    content,
    released,
    active,
    initialActive: initialActive.promise,
    counts: () => ({ retains, starts, cancels, destroyed })
  };
}

test("metadata preparation cannot resolve activation; failed early parts release exactly once and retry", async () => {
  const gate = deferred();
  let fail = true;
  const f = fixture(undefined, async () => {
    if (fail) await gate.promise;
  });
  const lease = f.owner.acquire(f.content);
  const directory = f.owner.productsValue;
  await lease.metadataReady;
  assert.equal(lease.parts.length, 1);
  assert.equal(f.active.size, 0);
  let ready = false;
  void lease.ready.then(
    () => {
      ready = true;
    },
    () => {}
  );
  await Promise.resolve();
  assert.equal(ready, false);
  gate.reject(new Error("activation failed"));
  await assert.rejects(lease.ready, /activation failed/);
  await assert.rejects(lease.settled, /activation failed/);
  assert.equal(lease.parts.length, 0);
  await lease.release(Promise.resolve());
  assert.equal(f.owner.evidence().sharedGeometryProducts, 0);
  assert.equal(f.counts().retains, 0);
  fail = false;
  f.owner.productsValue = directory;
  f.owner.streamingValue = { registerProduct() {}, withdrawProduct() {}, destroy() {} };
  const retry = f.owner.acquire(f.content);
  await retry.ready;
  assert.equal(retry.parts.length, 1);
  await retry.release(Promise.resolve());
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});

test("replacement metadata keeps the old part usable until its activation succeeds", async () => {
  const replacement = deferred();
  const gate = deferred();
  const replacementStarted = deferred();
  const f = fixture(replacement, async (slot) => {
    if (slot === 2) {
      replacementStarted.resolve();
      await gate.promise;
    }
  });
  const lease = f.owner.acquire(f.content);
  await f.initialActive;
  await lease.metadataReady;
  assert.equal(lease.complete, false, "a live multi-Product provider has not declared the complete Model");
  replacement.resolve();
  await replacementStarted.promise;
  assert.equal(lease.revision, 1);
  assert.equal(lease.parts[0].shard.productTableSlot, 1);
  const failed = assert.rejects(lease.settled, /replacement activation failed/);
  gate.reject(new Error("replacement activation failed"));
  await failed;
  assert.equal(lease.parts[0].shard.productTableSlot, 1);
  await lease.release(Promise.resolve());
  assert.deepEqual(f.released, [1]);
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});

test("last reader can cancel after metadata without retaining a failed part or shared source", async () => {
  const f = fixture(
    undefined,
    async (_slot, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })
  );
  const lease = f.owner.acquire(f.content);
  await lease.metadataReady;
  await lease.release(Promise.resolve());
  await assert.rejects(lease.ready, /cache retired/);
  assert.equal(lease.parts.length, 0);
  assert.equal(f.owner.evidence().sharedGeometryProducts, 0);
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});

test("shared admission cancellation is per reader and each reader's own GPU fence retains the lease", async () => {
  const f = fixture();
  const first = f.owner.acquire(f.content),
    second = f.owner.acquire(f.content);
  await Promise.all([first.ready, second.ready]);
  assert.equal(f.counts().starts, 1);
  const pending = deferred();
  const firstRelease = first.release(pending.promise);
  await second.release(Promise.resolve());
  assert.equal(f.owner.evidence().leases, 1);
  assert.deepEqual(f.released, []);
  assert.equal(f.counts().cancels, 0);
  pending.resolve();
  await firstRelease;
  assert.deepEqual(f.released, [1]);
  assert.deepEqual(f.counts(), { retains: 0, starts: 1, cancels: 1, destroyed: 0 });
  await first.release(Promise.resolve());
  f.owner.destroy();
  assert.equal(f.counts().destroyed, 1);
});

test("replacement retirement waits every published reader and its query/raster fence", async () => {
  const replacement = deferred();
  const f = fixture(replacement);
  const first = f.owner.acquire(f.content),
    second = f.owner.acquire(f.content);
  await f.initialActive;
  await first.metadataReady;
  first.publish(1, Promise.resolve());
  second.publish(1, Promise.resolve());
  replacement.resolve();
  await first.settled;
  assert.equal(first.revision, 2);
  const fence = deferred();
  first.publish(2, fence.promise);
  second.publish(2, Promise.resolve());
  await Promise.resolve();
  assert.deepEqual(f.released, []);
  fence.resolve();
  await Promise.all([first.release(Promise.resolve()), second.release(Promise.resolve())]);
  assert.deepEqual(f.released, [1, 2]);
  assert.equal(f.counts().destroyed, 0);
  assert.equal(f.owner.evidence().products.active, 0);
  f.owner.destroy();
  assert.equal(f.counts().destroyed, 1);
});

test("a rejected submitted fence cannot decrement a content reference or recycle its Product", async () => {
  const f = fixture();
  const lease = f.owner.acquire(f.content);
  await lease.ready;
  await assert.rejects(lease.release(Promise.reject(new Error("device fault"))), /device fault/);
  assert.equal(f.owner.evidence().leases, 1);
  assert.deepEqual(f.released, []);
  f.owner.destroy();
  assert.equal(f.counts().retains, 0);
});

test("a rejected old-revision reader fence quarantines CPU content until device teardown", async () => {
  const replacement = deferred();
  const f = fixture(replacement);
  const first = f.owner.acquire(f.content),
    second = f.owner.acquire(f.content);
  await f.initialActive;
  await first.metadataReady;
  replacement.resolve();
  await first.settled;
  first.publish(2, Promise.reject(new Error("old query fence failed")));
  second.publish(2, Promise.resolve());
  await first.release(Promise.resolve());
  await assert.rejects(second.release(Promise.resolve()), /old query fence failed/);
  assert.deepEqual(f.released, []);
  assert.equal(
    f.counts().retains,
    3,
    "entry and both shared source leases survive the failed GPU retirement"
  );
  f.owner.destroy();
  assert.equal(f.counts().retains, 0);
});

test("different material contents share geometry; first provider survives until the last sibling fence", async () => {
  const f = fixture();
  const secondContent = { ...f.content, identity: {} };
  const first = f.owner.acquire(f.content),
    second = f.owner.acquire(secondContent);
  await Promise.all([first.ready, second.ready]);
  assert.equal(f.owner.evidence().admissions, 1);
  assert.equal(f.counts().starts, 2);
  await first.release(Promise.resolve());
  assert.equal(f.counts().cancels, 0, "the first provider owns the shared Range source");
  assert.deepEqual(f.released, []);
  const fence = deferred(),
    retiring = second.release(fence.promise);
  await Promise.resolve();
  assert.deepEqual(f.released, []);
  fence.resolve();
  await retiring;
  assert.deepEqual(f.released, [1]);
  assert.deepEqual(f.counts(), { retains: 0, starts: 2, cancels: 2, destroyed: 0 });
  f.owner.destroy();
  assert.equal(f.counts().destroyed, 1);
});

test("equal product IDs with conflicting metadata reject without revoking the admitted sibling", async () => {
  const f = fixture(),
    first = f.owner.acquire(f.content);
  await first.ready;
  const content = {
    ...f.content,
    identity: {},
    acquireGeometry() {
      const descriptor = triangleProductFixture().descriptor;
      descriptor.productId.fill(1);
      descriptor.producerVersion = "conflict";
      return {
        async *revisions() {
          yield { descriptor, release() {} };
        },
        release() {}
      };
    }
  };
  const sibling = f.owner.acquire(content);
  await assert.rejects(sibling.ready, /conflicting metadata/);
  assert.deepEqual(f.released, []);
  await sibling.release(Promise.resolve());
  await first.release(Promise.resolve());
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});

test("a provider that yields after epoch teardown releases its source without creating a GPU owner", async () => {
  const wait = deferred();
  const started = deferred();
  let releases = 0,
    retains = 0;
  const owner = new GpuModelResidency({});
  const content = {
    identity: {},
    definition: { materials: [], primitives: [] },
    retain() {
      retains++;
      return () => {
        retains--;
      };
    },
    mapProduct() {
      assert.fail("late content cannot map or allocate after teardown");
    },
    acquireGeometry() {
      started.resolve();
      return {
        release() {
          wait.resolve();
        },
        async *revisions() {
          await wait.promise;
          yield {
            release() {
              releases++;
            }
          };
        }
      };
    }
  };
  const lease = owner.acquire(content);
  await started.promise;
  owner.destroy();
  await assert.rejects(lease.settled, /destroyed/);
  assert.equal(releases, 1);
  assert.equal(retains, 0);
  assert.equal(owner.evidence().products, null);
});


test("view release keeps member Product metadata and repins roots on return; final membership retirement releases everything", async () => {
  const f = fixture();
  const world = {};
  f.owner.registerWorld(world, (identity) => identity === f.content.identity);
  const first = f.owner.acquire(f.content);
  await first.ready;
  await first.release(Promise.resolve());
  assert.equal(f.owner.evidence().cachedContents, 1);
  assert.deepEqual(f.released, [], "view withdrawal must not revoke Product");
  const admissions = f.owner.evidence().admissions;
  const second = f.owner.acquire(f.content);
  await second.ready;
  assert.equal(f.owner.evidence().cachedContents, 0);
  assert.equal(f.owner.evidence().admissions, admissions);
  assert.equal(f.counts().starts, 1, "return must not reopen source provider");
  await second.release(Promise.resolve());
  const fence = deferred();
  let done = false;
  const retired = f.owner.releaseWorld(world, fence.promise).then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  assert.deepEqual(f.released, []);
  fence.resolve();
  await retired;
  assert.deepEqual(f.released, [1]);
  assert.equal(f.owner.evidence().contents, 0);
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});

test("cached Product membership is shared across worlds and removed members cannot keep content alive", async () => {
  const f = fixture();
  let member = true;
  const a = {}, b = {};
  f.owner.registerWorld(a, () => true);
  f.owner.registerWorld(b, () => member);
  const lease = f.owner.acquire(f.content);
  await lease.ready;
  await lease.release(Promise.resolve());
  await f.owner.releaseWorld(a, Promise.resolve());
  assert.deepEqual(f.released, []);
  member = false;
  await f.owner.pruneCache();
  assert.deepEqual(f.released, [1]);
  assert.equal(f.counts().retains, 0);
  await f.owner.releaseWorld(b, Promise.resolve());
  f.owner.destroy();
});


test("metadata pressure evicts an idle member before admitting a different Product", async () => {
  const f = fixture();
  const world = {};
  f.owner.registerWorld(world, () => true);
  const first = f.owner.acquire(f.content);
  await first.ready;
  const bytes = f.owner.evidence().sharedGeometryMetadataBytes;
  await first.release(Promise.resolve());
  f.owner.options = { cpuMetadataBytes: bytes };
  const descriptor = triangleProductFixture().descriptor;
  descriptor.productId.fill(3);
  const other = {
    ...f.content,
    identity: {},
    acquireGeometry() {
      return { release() {}, async *revisions() { yield { descriptor, release() {} }; } };
    }
  };
  const second = f.owner.acquire(other);
  await second.ready;
  assert.deepEqual(f.released, [1], "only an idle Product may be pressure-evicted");
  assert.ok(f.owner.evidence().sharedGeometryMetadataBytes <= bytes);
  await second.release(Promise.resolve());
  await f.owner.releaseWorld(world, Promise.resolve());
  assert.deepEqual(f.released, [1, 3]);
  assert.equal(f.counts().retains, 0);
  f.owner.destroy();
});
