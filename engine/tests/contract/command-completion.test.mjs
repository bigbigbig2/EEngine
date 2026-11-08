import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { GPUTextureAllocator } from "../../.test-dist/gpu/GPUTextureAllocator.js";
import { GPUStagingBufferAllocator } from "../../.test-dist/gpu/GPUStagingBufferAllocator.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";

function fixture() {
  const fences = [];
  const submissions = [];
  let fenceFailure;
  const device = {
    createCommandEncoder: () => ({ finish: () => ({}) }),
    queue: {
      submit(buffers) {
        submissions.push(buffers);
      },
      onSubmittedWorkDone() {
        if (fenceFailure !== undefined) throw fenceFailure;
        let resolve;
        const promise = new Promise((done) => {
          resolve = done;
        });
        fences.push({ promise, resolve });
        return promise;
      }
    }
  };
  const graphics = {
    device,
    buffer_allocator_main: {},
    buffer_allocator_staging: {}
  };
  const create = () => GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  return {
    create,
    fences,
    submissions,
    failFence(cause) {
      fenceFailure = cause;
    }
  };
}

test("frame and world transaction share one ordered submission and exact retirement fence", async () => {
  const f = fixture(),
    frame = f.create(),
    publication = f.create();
  const events = [];
  const frameDone = frame.gpuDone,
    publicationDone = publication.gpuDone;
  for (const [command, name] of [
    [frame, "frame"],
    [publication, "publication"]
  ]) {
    command.onBeforeFinish.addOne(() => events.push(`encode:${name}`));
    command.observeSubmission({
      submitted: (fence) => {
        events.push(`commit:${name}`);
        assert.equal(fence, f.fences[0].promise);
      },
      aborted() {
        assert.fail("submitted batch cannot abort");
      },
      failed() {}
    });
  }
  frame.finish([publication]);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].length, 2);
  assert.equal(f.fences.length, 1);
  assert.deepEqual(events, ["encode:frame", "encode:publication", "commit:frame", "commit:publication"]);
  assert.equal(publication.wasSubmitted, true);
  f.fences[0].resolve();
  await Promise.all([frameDone, publicationDone]);
});

test("a trailer encoding failure aborts every unsubmitted owner without publishing a prefix", async () => {
  const f = fixture(),
    frame = f.create(),
    publication = f.create();
  const error = new Error("candidate encoding failed"),
    aborted = [];
  const completions = [frame.gpuDone, publication.gpuDone];
  for (const [command, name] of [
    [frame, "frame"],
    [publication, "publication"]
  ]) {
    command.observeSubmission({
      submitted() {
        assert.fail("failed encoding cannot commit");
      },
      aborted: (cause) => {
        assert.equal(cause, error);
        aborted.push(name);
      },
      failed() {}
    });
  }
  publication.onBeforeFinish.addOne(() => {
    throw error;
  });
  assert.throws(
    () => frame.finish([publication]),
    (cause) => cause === error
  );
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(aborted.sort(), ["frame", "publication"]);
  assert.equal(frame.isAborted, true);
  assert.equal(publication.isAborted, true);
  const results = await Promise.allSettled(completions);
  assert(results.every((result) => result.status === "rejected" && result.reason === error));
});

test("submission captures one exact queue-prefix fence shared by all owners", async () => {
  const f = fixture();
  const first = f.create();
  const early = first.gpuDone;
  let destroyed = 0,
    completed = false;
  first.destroyAfterGpuDone({
    destroy() {
      destroyed++;
    }
  });
  first.destroyAfterGpuDone({
    destroy() {
      destroyed++;
    }
  });
  void early.then(() => {
    completed = true;
  });
  first.finish();
  assert.equal(f.fences.length, 1);
  assert.equal(first.gpuDone, early, "pre/post-submit owners must observe the same future");
  assert.equal(first.onBeforeFinish.hasHandlers(), false);
  assert.equal(first.onFinished.hasHandlers(), false);
  assert.equal(first.onAborted.hasHandlers(), false);
  const second = f.create();
  second.finish();
  // Submit again in the same JS turn, before early observers' microtasks run.
  await Promise.resolve();
  assert.equal(f.fences.length, 2, "lazy observers must not register another queue drain");
  assert.equal(destroyed, 0);
  f.fences[0].resolve();
  await early;
  assert.equal(completed, true);
  assert.equal(destroyed, 2, "later pending submission must not extend first resource lifetime");
  f.fences[1].resolve();
  await second.gpuDone;
});

test("submitted owner failure still commits all legacy publications before reporting failure", async () => {
  const f = fixture();
  const command = f.create();
  const cause = new Error("owner settlement failed");
  const events = [];
  command.onFinished.add(() => events.push("persistent-commit"));
  command.observeSubmission({
    submitted() {
      events.push("first");
      throw cause;
    },
    failed(error) {
      assert.equal(error, cause);
      events.push("poison-first");
    },
    aborted() {
      assert.fail("submitted work cannot abort");
    }
  });
  command.observeSubmission({
    submitted() {
      events.push("second");
    },
    failed() {
      events.push("poison-second");
    },
    aborted() {
      assert.fail("submitted work cannot abort");
    }
  });
  command.onFinished.addOne(() => events.push("legacy-commit"));
  assert.throws(
    () => command.finish(),
    (error) => error === cause
  );
  assert.deepEqual(events, [
    "first",
    "second",
    "persistent-commit",
    "legacy-commit",
    "poison-first",
    "poison-second"
  ]);
  assert.equal(
    command.onFinished.hasHandlers(),
    false,
    "closed commands cannot keep persistent callback captures alive"
  );
  assert.equal(command.wasSubmitted, true);
  f.fences[0].resolve();
  await command.gpuDone;
});

test("abort observer failure cannot strand later rollback callbacks", async () => {
  const f = fixture();
  const command = f.create();
  const completion = command.gpuDone;
  const cause = new Error("encoding failed");
  const observerFailure = new Error("abort observer failed");
  const events = [];
  command.observeSubmission({
    submitted() {
      assert.fail("aborted work cannot submit");
    },
    failed() {},
    aborted() {
      events.push("first");
      throw observerFailure;
    }
  });
  command.observeSubmission({
    submitted() {
      assert.fail("aborted work cannot submit");
    },
    failed() {},
    aborted() {
      events.push("second");
    }
  });
  command.onAborted.addOne(() => {
    events.push("legacy-first");
    throw new Error("rollback failure");
  });
  command.onAborted.addOne(() => events.push("legacy-second"));
  assert.throws(
    () => command.abort(cause),
    (error) => error === observerFailure
  );
  assert.deepEqual(events, ["first", "second", "legacy-first", "legacy-second"]);
  await assert.rejects(completion, (error) => error === cause);
  assert.equal(command.wasSubmitted, false);
});

test("fence acquisition failure poisons owners after every submitted publication settles", async () => {
  const f = fixture();
  const command = f.create();
  const completion = command.gpuDone;
  const cause = new Error("queue fence unavailable");
  const events = [];
  f.failFence(cause);
  command.observeSubmission({
    submitted() {
      events.push("commit");
    },
    failed(error) {
      assert.equal(error, cause);
      events.push("poison");
    },
    aborted() {
      assert.fail("submitted work cannot abort");
    }
  });
  command.onFinished.addOne(() => events.push("legacy-commit"));
  assert.throws(
    () => command.finish(),
    (error) => error === cause
  );
  assert.deepEqual(events, ["commit", "legacy-commit", "poison"]);
  await assert.rejects(completion, (error) => error === cause);
});

test("unsubmitted abort rejects completion and protects resources used by prior work", async () => {
  const f = fixture();
  const command = f.create();
  const done = command.gpuDone;
  const cause = new Error("discard encoder");
  let destroyed = false;
  command.destroyAfterGpuDone({
    destroy() {
      destroyed = true;
    }
  });
  command.abort(cause);
  await assert.rejects(done, (error) => error === cause);
  assert.equal(command.submittedAtMs, null);
  assert.equal(destroyed, false);
  assert.equal(f.fences.length, 1, "abort retirement still fences earlier submitted users");
  f.fences[0].resolve();
  await Promise.resolve();
  assert.equal(destroyed, true);
});

test("commands retain unsubmitted graph and early-release leases, then reuse only after submit", async () => {
  globalThis.GPUBufferUsage = {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    UNIFORM: 64,
    STORAGE: 128
  };
  const fences = [],
    native = [];
  let submitFailure;
  const device = {
    limits: { maxBufferSize: 1024 },
    createBuffer(d) {
      const b = {
        ...d,
        destroys: 0,
        destroy() {
          this.destroys++;
        }
      };
      native.push(b);
      return b;
    },
    createCommandEncoder: () => ({ clearBuffer() {}, finish: () => ({}) }),
    queue: {
      submit() {
        if (submitFailure) throw submitFailure;
      },
      onSubmittedWorkDone() {
        return new Promise((resolve) => fences.push(resolve));
      }
    }
  };
  const graphics = {
    device,
    buffer_allocator_main: new GPUBufferAllocator(device),
    allocator_textures: new GPUTextureAllocator(device),
    buffer_allocator_staging: new GPUStagingBufferAllocator(device)
  };
  const create = () => GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const graph = new FrameGraph("unsubmitted isolation");
  let work;
  const seen = [];
  const p = graph.add("producer", {}, (_, r) => seen.push(r.get(work)));
  work = p.create("work", { kind: "transient_buffer", size: 64, usage: GPUBufferUsage.STORAGE });
  p.make_side_effect();
  const first = create(),
    second = create();
  first.encodeGraph(graph);
  second.encodeGraph(graph);
  assert.notEqual(seen[0], seen[1]);
  second.abort();
  first.finish();
  assert.equal(graphics.buffer_allocator_main.evidence().pendingCount, 0);
  const third = create();
  third.encodeGraph(graph);
  assert(seen[2] === seen[0] || seen[2] === seen[1]);
  const buffer = third.allocateTransientBuffer(GPUBufferUsage.UNIFORM, 4);
  assert.equal(third.releaseTransientBuffer(buffer), true);
  assert.equal(third.releaseTransientBuffer(buffer), false);
  const fourth = create();
  assert.notEqual(fourth.allocateTransientBuffer(GPUBufferUsage.UNIFORM, 4), buffer);
  fourth.abort();
  third.onFinished.addOne(() => {
    throw new Error("publication failed");
  });
  assert.throws(() => third.finish(), /publication failed/);
  assert.equal(third.wasSubmitted, true);
  const failed = create();
  failed.encodeGraph(graph);
  submitFailure = new Error("queue submit failed");
  assert.throws(() => failed.finish(), /queue submit failed/);
  assert.equal(failed.wasSubmitted, false);
  graphics.buffer_allocator_main.destroy();
  fences.forEach((resolve) => resolve());
  await first.gpuDone;
  await third.gpuDone;
  await Promise.resolve();
  assert(native.every((b) => b.destroys === 1));
});
