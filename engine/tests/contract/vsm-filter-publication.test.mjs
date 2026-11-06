import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import "../webgpu-test-globals.mjs";
import { FinalPixelLightingPublication } from "../../.test-dist/render/lighting/FinalPixelLightingPublication.js";
globalThis.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };

test("lighting publication survives abort and retires only after its consumer fence", async () => {
  const writes = [],
    buffers = [];
  let lose;
  const device = {
    lost: new Promise((resolve) => {
      lose = resolve;
    }),
    limits: {
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 1 << 28,
      maxStorageBufferBindingSize: 1 << 27,
    },
    queue: {
      writeBuffer(buffer, offset, data) {
        writes.push({ buffer, offset, bytes: data.byteLength });
      },
    },
    createBuffer(descriptor) {
      const buffer = {
        ...descriptor,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      buffers.push(buffer);
      return buffer;
    },
  };
  const command = () => {
    const finished = [],
      aborted = [],
      observers = [];
    let done;
    const gpuDone = new Promise((resolve) => {
      done = resolve;
    });
    return {
      device,
      closed: false,
      gpuDone,
      onFinished: {
        addOne(fn) {
          finished.push(fn);
        },
      },
      onAborted: {
        addOne(fn) {
          aborted.push(fn);
        },
      },
      observeSubmission(observer) {
        observers.push(observer);
      },
      finish() {
        this.closed = true;
        finished.forEach((fn) => fn());
        observers.forEach((o) => o.submitted?.(gpuDone));
      },
      abort() {
        this.closed = true;
        aborted.forEach((fn) => fn());
        observers.forEach((o) => o.aborted?.());
      },
      done() {
        done();
      },
    };
  };
  const owner = new FinalPixelLightingPublication(device);
  const first = command(),
    a = owner.prepare(24, 260, first);
  assert.equal(a.plan.bytes, a.plan.lookupOffset + a.plan.lookupBytes);
  first.abort();
  const retry = command(),
    b = owner.prepare(24, 260, retry);
  assert.equal(a.buffer, b.buffer);
  retry.finish();
  const second = command(),
    c = owner.prepare(24, 260, second);
  second.finish();
  assert.notEqual(a.buffer, c.buffer);
  assert.equal(writes.length, 2);
  retry.done();
  await retry.gpuDone;
  await Promise.resolve();
  const gather = command(),
    d = owner.prepare(48, 260, gather);
  assert.equal(d.plan.bytes, d.plan.lookupOffset + d.plan.lookupBytes);
  assert.ok(a.buffer.destroyed);
  assert.ok(!c.buffer.destroyed);
  gather.abort();
  owner.releaseFrameResources();
  assert.ok(d.buffer.destroyed);
  assert.ok(!c.buffer.destroyed);
  second.done();
  await second.gpuDone;
  await Promise.resolve();
  assert.equal(owner.allocatedBytes, 0);
  const pending = command();
  owner.prepare(48, 260, pending);
  lose({ reason: "destroyed" });
  await Promise.resolve();
  assert.ok(pending.closed);
  assert.ok(buffers.every((buffer) => buffer.destroyed));
});

test("lighting range upload failure rolls back every partially allocated resource", () => {
  const buffers = [];
  const device = {
    lost: new Promise(() => {}),
    limits: {
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 1 << 28,
      maxStorageBufferBindingSize: 1 << 27,
    },
    queue: {
      writeBuffer(_buffer, _offset, data) {
        throw new Error("upload failed");
      },
    },
    createBuffer(descriptor) {
      const buffer = {
        ...descriptor,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      buffers.push(buffer);
      return buffer;
    },
  };
  const owner = new FinalPixelLightingPublication(device);
  assert.throws(() => owner.prepare(1, 1, { device, closed: false }), /upload failed/);
  assert.ok(buffers.every((buffer) => buffer.destroyed));
  assert.equal(owner.allocatedBytes, 0);
});
