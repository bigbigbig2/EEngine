import assert from "node:assert/strict";
import test from "node:test";
import { GpuModelResidency } from "../../.test-dist/gpu/GpuModelResidency.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(replacement) {
  let retains = 0,
    starts = 0,
    cancels = 0,
    destroyed = 0;
  const active = new Map(),
    released = [];
  const initial = { productId: Uint8Array.of(1), revision: 0 };
  const next = { productId: Uint8Array.of(2), revision: 1, replaces: initial };
  const device = { queue: { onSubmittedWorkDone: () => Promise.resolve() } };
  const owner = new GpuModelResidency(device);
  owner.productsValue = {
    async load(source) {
      const slot = source.descriptor.productId[0];
      const shard = {
        productTableSlot: slot,
        productGeneration: 1,
        assetCount: 1,
        residency: {},
        descriptor: source.descriptor
      };
      active.set(slot, shard);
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
    definition: { materials: [], primitives: [{}] },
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
  return { owner, content, released, active, counts: () => ({ retains, starts, cancels, destroyed }) };
}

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
  assert.deepEqual(f.counts(), { retains: 0, starts: 1, cancels: 1, destroyed: 1 });
  await first.release(Promise.resolve());
  f.owner.destroy();
});

test("replacement retirement waits every published reader and its query/raster fence", async () => {
  const replacement = deferred();
  const f = fixture(replacement);
  const first = f.owner.acquire(f.content),
    second = f.owner.acquire(f.content);
  await first.ready;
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
  assert.equal(f.counts().destroyed, 1);
  assert.equal(f.owner.evidence().products, null);
  f.owner.destroy();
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
  await first.ready;
  replacement.resolve();
  await first.settled;
  first.publish(2, Promise.reject(new Error("old query fence failed")));
  second.publish(2, Promise.resolve());
  await first.release(Promise.resolve());
  await assert.rejects(second.release(Promise.resolve()), /old query fence failed/);
  assert.deepEqual(f.released, []);
  assert.equal(f.counts().retains, 1, "failed GPU retirement cannot drop its CPU source");
  f.owner.destroy();
  assert.equal(f.counts().retains, 0);
});

test("a provider that yields after epoch teardown releases its source without creating a GPU owner", async () => {
  const wait = deferred();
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
  owner.destroy();
  await assert.rejects(lease.settled, /destroyed/);
  assert.equal(releases, 1);
  assert.equal(retains, 0);
  assert.equal(owner.evidence().products, null);
});
