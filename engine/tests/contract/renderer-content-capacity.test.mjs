import assert from "node:assert/strict";
import test from "node:test";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductBytePool } from "../../.test-dist/gpu/GeometryProductBytePool.js";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
const { Renderer } = await import("../../.test-dist/render/Renderer.js");

function fixture(t) {
  let resolve, reject;
  const gpuDone = new Promise((yes, no) => { resolve = yes; reject = no; });
  const command = {
    closed: false,
    gpuDone,
    submissions: 0,
    aborts: 0,
    finish() { this.submissions++; this.closed = true; },
    abort() { this.aborts++; this.closed = true; }
  };
  const renderer = Object.create(Renderer.prototype);
  renderer._graphics = { device: {} };
  renderer.deviceEpoch = 1;
  renderer.cancelSurfelGiPreparation = () => {};
  t.mock.method(GPUCommandContext, "create", () => command);
  t.mock.method(GeometryProductBytePool, "prepareDeviceFrame", () => {});
  return { renderer, command, resolve, reject };
}

test("explicit capacity preparation holds admission until GPU retirement credit is available", async (t) => {
  const f = fixture(t);
  let settled = false;
  const pending = f.renderer.prepareContentCapacity(1).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.command.submissions, 1);
  assert.equal(settled, false, "A submitted command alone does not release retired bank credit");
  f.resolve();
  await pending;
  assert.equal(settled, true);
  assert.equal(f.command.submissions, 1);
});

test("capacity fence failure rejects admission without aborting an already submitted command", async (t) => {
  const f = fixture(t);
  const pending = f.renderer.prepareContentCapacity(1);
  const rejected = assert.rejects(pending, /capacity fence failed/);
  f.reject(new Error("capacity fence failed"));
  await rejected;
  assert.equal(f.command.submissions, 1);
  assert.equal(f.command.aborts, 0);
});
