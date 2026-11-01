import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { ScgiRenderer } from "../../.test-dist/render/gi/ScgiRenderer.js";

const run = (prepareSteps) => ScgiRenderer.prototype.prepare.call({ prepareSteps }, {});

test("SCGI preparation is synchronous until a real asynchronous boundary", async () => {
  const frame = {};
  assert.equal(
    run(function* () {
      return frame;
    }),
    frame
  );
  const order = [];
  const result = run(function* () {
    order.push("begin");
    const first = yield Promise.resolve(17);
    order.push(first);
    const second = yield Promise.resolve(29);
    order.push(second);
    return frame;
  });
  assert(result instanceof Promise);
  assert.deepEqual(order, ["begin"]);
  assert.equal(await result, frame);
  assert.deepEqual(order, ["begin", 17, 29]);
});

test("SCGI preparation delivers rejected work to transaction cleanup without masking the cause", async () => {
  const cause = new Error("intentional pipeline failure");
  let cleaned = 0;
  const result = run(function* () {
    try {
      yield Promise.reject(cause);
    } finally {
      cleaned++;
    }
  });
  await assert.rejects(result, (error) => error === cause);
  assert.equal(cleaned, 1);
  const retry = run(function* () {
    try {
      yield Promise.reject(cause);
    } catch (error) {
      assert.equal(error, cause);
      return yield Promise.resolve("retried");
    }
  });
  assert.equal(await retry, "retried");
  assert.throws(
    () =>
      run(function* () {
        throw cause;
      }),
    (error) => error === cause
  );
});
