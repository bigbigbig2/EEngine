import assert from "node:assert/strict";
import test from "node:test";
import { streamExport } from "../../.test-dist/devtools-ui/ExportDownload.js";

test("stream export awaits writes in order and counts exact UTF-8 bytes", async () => {
  const calls = [];
  const sink = {
    async write(chunk) {
      calls.push(chunk);
      await new Promise((resolve) => setImmediate(resolve));
    },
    async close() {
      calls.push("close");
    },
    async abort() {
      calls.push("abort");
    }
  };
  const stats = await streamExport(
    ["a", "\u4e2d"],
    sink,
    () => false,
    () => {}
  );
  assert.deepEqual(calls, ["a", "\u4e2d", "close"]);
  assert.equal(stats.bytes, 4);
  assert.equal(stats.chunks, 2);
});

test("writer failure closes producer and aborts without closing sink", async () => {
  const error = new Error("write failed");
  let returned = false,
    aborted = null;
  function* chunks() {
    try {
      yield "a";
      yield "b";
    } finally {
      returned = true;
    }
  }
  await assert.rejects(
    streamExport(
      chunks(),
      {
        async write() {
          throw error;
        },
        async close() {
          assert.fail("close after failure");
        },
        async abort(reason) {
          aborted = reason;
        }
      },
      () => false,
      () => {}
    ),
    (result) => result === error
  );
  assert.equal(returned, true);
  assert.equal(aborted, error);
});

test("dispose after last write aborts rather than publishing the file", async () => {
  let disposed = false,
    aborted = false;
  await assert.rejects(
    streamExport(
      ["a"],
      {
        async write() {
          disposed = true;
        },
        async close() {
          assert.fail("close after dispose");
        },
        async abort() {
          aborted = true;
        }
      },
      () => disposed,
      () => {}
    ),
    /disposed/
  );
  assert.equal(aborted, true);
});

test("serialization and abort failures retain both errors", async () => {
  const sourceError = new Error("producer failed"),
    abortError = new Error("abort failed");
  function* chunks() {
    throw sourceError;
  }
  await assert.rejects(
    streamExport(
      chunks(),
      {
        async write() {
          assert.fail();
        },
        async close() {
          assert.fail();
        },
        async abort() {
          throw abortError;
        }
      },
      () => false,
      () => {}
    ),
    (error) =>
      error instanceof AggregateError && error.errors[0] === sourceError && error.errors[1] === abortError
  );
});

test("iterator acquisition failure still aborts an already opened file", async () => {
  const error = new Error("iterator unavailable");
  let aborted = false;
  await assert.rejects(
    streamExport(
      {
        [Symbol.iterator]() {
          throw error;
        }
      },
      {
        async write() {
          assert.fail();
        },
        async close() {
          assert.fail();
        },
        async abort(reason) {
          assert.equal(reason, error);
          aborted = true;
        }
      },
      () => false,
      () => {}
    ),
    (result) => result === error
  );
  assert.equal(aborted, true);
});

test("producer-triggered disposal does not write its next chunk", async () => {
  let disposed = false;
  const writes = [];
  function* chunks() {
    yield "first";
    disposed = true;
    yield "not-written";
  }
  await assert.rejects(
    streamExport(
      chunks(),
      {
        async write(chunk) {
          writes.push(chunk);
        },
        async close() {
          assert.fail();
        },
        async abort() {}
      },
      () => disposed,
      () => {}
    ),
    /disposed/
  );
  assert.deepEqual(writes, ["first"]);
});
