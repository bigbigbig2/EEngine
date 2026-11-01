import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { GPUTextureAllocator } from "../../.test-dist/gpu/GPUTextureAllocator.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

function fixture(kind) {
  const ledger = new ResourceAccounting();
  const native = [];
  const create = (descriptor) => {
    const resource = {
      ...descriptor,
      destroys: 0,
      createView() {
        return {};
      },
      destroy() {
        this.destroys++;
      }
    };
    native.push(resource);
    return resource;
  };
  const device = {
    limits: { maxBufferSize: 1 << 24 },
    createBuffer: create,
    createTexture: create
  };
  const allocator =
    kind === "buffer" ? new GPUBufferAllocator(device, ledger) : new GPUTextureAllocator(device, ledger);
  const get = (extent = 64) => {
    const resource = allocator.get(
      kind === "buffer"
        ? { size: extent * extent * 4, usage: 128 }
        : { width: extent, height: extent, format: "rgba8unorm", usage: 4 }
    );
    if (kind === "texture") void resource.gpu_texture;
    return resource;
  };
  return { allocator, get, native, ledger };
}

for (const kind of ["buffer", "texture"]) {
  test(`${kind} extent retirement discards completed cache, not active or pending leases`, async () => {
    const { allocator, get, native, ledger } = fixture(kind);
    const cached = get(),
      active = get(),
      pending = get();
    let complete;
    const fence = new Promise((resolve) => {
      complete = resolve;
    });
    allocator.release(cached);
    allocator.release(pending, fence);
    allocator.discardCompletedCache();
    assert.deepEqual(
      native.map((v) => v.destroys),
      [1, 0, 0]
    );
    assert.equal(allocator.evidence().cachedCount, 0);
    assert.equal(allocator.evidence().pendingCount, 1);
    assert.equal(allocator.evidence().activeCount, 1);
    const current = get(128);
    allocator.release(current);
    assert.equal(get(128), current, "same-epoch steady frames retain reuse");
    allocator.release(active); // Aborted/unsubmitted lease has no GPU fence.
    assert.equal(native[1].destroys, 1);
    complete();
    await fence;
    assert.equal(native[2].destroys, 1, "old pending epoch cannot repopulate the cache");
    assert.equal(allocator.evidence().pendingCount, 0);
    allocator.release(current);
    allocator.destroy();
    assert.equal(allocator.gpu_memory_usage, 0);
    assert.equal(ledger.snapshot().totalBytes, 0);
    assert(native.every((v) => v.destroys === 1));
  });

  test(`${kind} repeated extent transitions and device retirement preserve the last fence`, async () => {
    const { allocator, get, native, ledger } = fixture(kind);
    let finish;
    const fence = new Promise((resolve) => {
      finish = resolve;
    });
    const pending = get();
    allocator.release(pending, fence);
    allocator.discardCompletedCache();
    const second = get(128);
    allocator.release(second);
    allocator.discardCompletedCache();
    allocator.destroy();
    assert.deepEqual(
      native.map((v) => v.destroys),
      [0, 1]
    );
    finish();
    await fence;
    assert.deepEqual(
      native.map((v) => v.destroys),
      [1, 1]
    );
    assert.equal(allocator.gpu_memory_usage, 0);
    assert.equal(ledger.snapshot().totalBytes, 0);
  });
}
