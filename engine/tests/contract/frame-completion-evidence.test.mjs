import assert from "node:assert/strict";
import test from "node:test";
import { FrameCoordinator } from "../../.test-dist/render/FrameCoordinator.js";

function harness(reusableBytes = 0, exclusiveBytes = 0) {
  const pending = [];
  const coordinator = new FrameCoordinator(
    {
      buffer_allocator_main: {
        evidence: () => ({ cachedBytes: reusableBytes, activeBytes: 0, pendingBytes: exclusiveBytes })
      }
    },
    (_, label) => {
      let resolve, reject;
      const gpuDone = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const command = {
        label,
        gpuDone,
        closed: false,
        submittedAtMs: null,
        finish() {
          this.submittedAtMs = performance.now();
          this.closed = true;
        },
        abort() {
          this.closed = true;
        }
      };
      pending.push({ resolve, reject });
      return command;
    }
  );
  return { coordinator, pending };
}

test("cancelling an unsubmitted publication drains its receipt without another render tick", async () => {
  const { coordinator } = harness();
  const cancel = new AbortController();
  let prepared = false;
  const receipt = coordinator.enqueueDeferredTransaction(() => { prepared = true; }, () => true, cancel.signal);
  assert.equal(coordinator.evidence().pendingTransactions, 1);
  const failure = new Error("world withdrawn");
  cancel.abort(failure);
  await assert.rejects(receipt, (error) => error === failure);
  assert.equal(coordinator.evidence().pendingTransactions, 0);
  assert.equal(coordinator.evidence().submittedCount, 0);
  assert.equal(prepared, false);
  coordinator.destroy();
});

test("only actual scene-mutating trailers block a current geometry source",async()=>{
  const {coordinator}=harness(),capacity=new AbortController(),scene=new AbortController();
  const neutral=coordinator.enqueueDeferredTransaction(()=>undefined,()=>true,capacity.signal,false);
  const neutralDone=assert.rejects(neutral);
  assert.equal(coordinator.hasPendingTransactions,true);assert.equal(coordinator.hasPendingSceneTransactions,false);
  const mutation=coordinator.enqueueDeferredTransaction(()=>undefined,()=>true,scene.signal,true);
  const mutationDone=assert.rejects(mutation);assert.equal(coordinator.hasPendingSceneTransactions,true);
  scene.abort(Error("scene withdrawn"));await mutationDone;
  assert.equal(coordinator.hasPendingTransactions,true);assert.equal(coordinator.hasPendingSceneTransactions,false);
  capacity.abort(Error("capacity withdrawn"));await neutralDone;assert.equal(coordinator.hasPendingTransactions,false);coordinator.destroy();
});

test("large reusable physical scratch admits overlap without duplicating frame lease charges", async () => {
  for (const bytes of [100, 225, 800].map((mib) => mib * 1024 ** 2)) {
    const { coordinator, pending } = harness(bytes);
    coordinator.submitFrame(coordinator.beginFrame(0, "complete frame"));
    assert.equal(coordinator.evidence().transientPhysical.allocatedBytes, bytes);
    assert.equal(coordinator.canBeginFrame, true);
    coordinator.submitFrame(coordinator.beginFrame(1, "same physical scratch"));
    assert.equal(coordinator.evidence().transientPhysical.allocatedBytes, bytes);
    assert.equal(coordinator.canBeginFrame, false, "bounded slots still apply");
    pending[0].resolve();
    pending[1].resolve();
    await Promise.resolve();
    assert.equal(
      coordinator.evidence().transientPhysical.allocatedBytes,
      bytes,
      "cache remains physically allocated after completion"
    );
    coordinator.destroy();
  }
});

test("exclusive physical overlap still applies backpressure but permits one full frame", async () => {
  const { coordinator, pending } = harness(800 * 1024 ** 2, 257 * 1024 ** 2);
  coordinator.submitFrame(coordinator.beginFrame(0, "complete frame"));
  assert.equal(coordinator.canBeginFrame, false);
  assert.equal(coordinator.evidence().transientPhysical.exclusiveBytes, 257 * 1024 ** 2);
  pending[0].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, true);
  coordinator.destroy();
});

test("completion evidence observes the existing two-frame fence and separates failures", async () => {
  const { coordinator, pending } = harness();
  coordinator.submitFrame(coordinator.beginFrame(0, "frame"));
  coordinator.submitFrame(coordinator.beginFrame(1, "frame"));
  assert.equal(coordinator.canBeginFrame, false);
  assert.equal(coordinator.evidence().inFlight, 2);
  assert.equal("completionSamples" in coordinator.evidence(), false);
  pending[0].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, true);
  const evidence = coordinator.evidence();
  assert.equal(evidence.submittedCount, 2);
  assert.equal(evidence.completedCount, 1);
  assert.equal("completionSamples" in evidence, false);
  pending[1].reject(new Error("device lost"));
  await Promise.resolve();
  assert.equal(coordinator.evidence().inFlight, 0);
  assert.equal(coordinator.evidence().completedCount, 1);
  assert.equal(coordinator.evidence().failedCompletionCount, 1);
});

test("abort and destruction do not publish successful completion samples", async () => {
  const { coordinator, pending } = harness();
  coordinator.abortFrame(coordinator.beginFrame(0, "abort"), new Error("abort"));
  assert.equal(coordinator.evidence().submittedCount, 0);
  coordinator.submitFrame(coordinator.beginFrame(1, "frame"));
  coordinator.destroy();
  pending[1].resolve();
  await Promise.resolve();
  assert.equal(coordinator.evidence().inFlight, 0);
  assert.equal("completionSamples" in coordinator.evidence(), false);
  assert.equal(coordinator.canBeginFrame, false);
});

test("coordinator retains admission facts without a second diagnostic history", async () => {
  const { coordinator, pending } = harness();
  for (let frame = 0; frame < 650; frame++) {
    coordinator.submitFrame(coordinator.beginFrame(frame, "frame"));
    pending[frame].resolve();
    await Promise.resolve();
  }
  const evidence = coordinator.evidence();
  assert.equal(evidence.completedCount, 650);
  assert.equal(evidence.inFlight, 0);
  assert.equal("completionSamples" in evidence, false);
});

test("bounded two/three policy retains pending frames and rejects unbounded admission", async () => {
  const { coordinator, pending } = harness();
  coordinator.submitFrame(coordinator.beginFrame(0, "frame"));
  coordinator.submitFrame(coordinator.beginFrame(1, "frame"));
  assert.equal(coordinator.canBeginFrame, false);
  coordinator.maxFramesInFlight = 3;
  coordinator.submitFrame(coordinator.beginFrame(2, "frame"));
  assert.equal(coordinator.canBeginFrame, false);
  assert.throws(() => {
    coordinator.maxFramesInFlight = 4;
  }, /2 or 3/);
  coordinator.maxFramesInFlight = 2;
  pending[0].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, false);
  pending[1].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, true);
  const evidence = coordinator.evidence();
  assert.equal(evidence.peakInFlight, 3);
  assert.equal("submissionSamples" in evidence, false);
  assert.equal("completionSamples" in evidence, false);
  pending[2].resolve();
  coordinator.destroy();
});

test("deferred host wakes once after reuse observers and never creates its own frame", async () => {
  const { coordinator, pending } = harness();
  const events = [];
  coordinator.onFrameAvailable.add(() => events.push("ready"));
  const first = coordinator.beginFrame(0, "frame");
  coordinator.submitFrame(first);
  coordinator.submitFrame(coordinator.beginFrame(1, "frame"));
  first.command.gpuDone.then(() => events.push("reuse"));
  coordinator.deferFrame();
  coordinator.deferFrame();
  pending[0].resolve();
  pending[1].resolve();
  await Promise.resolve();
  assert.deepEqual(events, ["reuse"]);
  await Promise.resolve();
  assert.deepEqual(events, ["reuse", "ready"]);
  assert.equal(coordinator.evidence().submittedCount, 2);
  coordinator.destroy();
});

test("intervening RAF or teardown cancels a completion wakeup", async () => {
  for (const destroy of [false, true]) {
    const { coordinator, pending } = harness();
    let wakes = 0;
    coordinator.onFrameAvailable.add(() => {
      wakes++;
    });
    coordinator.submitFrame(coordinator.beginFrame(0, "frame"));
    coordinator.deferFrame();
    pending[0].resolve();
    await Promise.resolve();
    if (destroy) coordinator.destroy();
    else coordinator.abortFrame(coordinator.beginFrame(1, "RAF"));
    await Promise.resolve();
    assert.equal(wakes, 0);
    coordinator.destroy();
  }
});

test("three bounded contexts honor profile changes, abort and rejected completion", async () => {
  const { coordinator, pending } = harness();
  coordinator.admissionProfile = "throughput";
  const frames = [];
  for (let i = 0; i < 3; i++) {
    const frame = coordinator.beginFrame(i, "frame");
    frames.push(frame);
    coordinator.submitFrame(frame);
  }
  assert.equal(new Set(frames.map((frame) => frame.slotIndex)).size, 3);
  assert.equal(coordinator.canBeginFrame, false);
  assert.throws(() => coordinator.beginFrame(3, "overflow"), /completion/);
  coordinator.admissionProfile = "latency";
  pending[0].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, false, "lower limit must drain existing submissions");
  pending[1].reject(new Error("loss"));
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, true);
  const retry = coordinator.beginFrame(3, "retry");
  assert.equal(retry.slotIndex, frames[0].slotIndex);
  coordinator.abortFrame(retry, new Error("abort"));
  assert.equal(coordinator.evidence().inFlight, 1);
  assert.equal(coordinator.evidence().inFlightLimit, 2);
  assert.equal(coordinator.evidence().frameContextCapacity, 3);
  assert.throws(() => {
    coordinator.admissionProfile = "unbounded";
  }, /Unknown/);
  coordinator.destroy();
  pending[2].resolve();
  await Promise.resolve();
  assert.equal(coordinator.canBeginFrame, false);
});

test("scene-mutating trailer defers cleanly when frame holds a pending GpuScene patch mutation", async () => {
  let pendingMutation = false;
  let trailerEncoded = 0;
  let wakes = 0;
  const gpuDevice = {};
  const pending = [];
  const coordinator = new FrameCoordinator(
    {
      device: gpuDevice,
      buffer_allocator_main: { evidence: () => ({ cachedBytes: 0, activeBytes: 0, pendingBytes: 0 }) },
      gpu_scene_if_created: {
        get hasPendingMutation() {
          return pendingMutation;
        }
      }
    },
    (_, label) => {
      let resolve;
      const gpuDone = new Promise((yes) => {
        resolve = yes;
      });
      const command = {
        label,
        device: gpuDevice,
        gpuDone,
        closed: false,
        submittedAtMs: null,
        finish(trailers = []) {
          this.submittedAtMs = performance.now();
          this.closed = true;
          for (const trailer of trailers) trailer.closed = true;
          pendingMutation = false;
        },
        abort() {
          this.closed = true;
          pendingMutation = false;
        }
      };
      pending.push({ resolve });
      return command;
    }
  );
  coordinator.onFrameAvailable.add(() => {
    wakes++;
  });
  const trailerCommand = {
    device: gpuDevice,
    closed: false,
    onBeforeFinish: {
      send1Checked() {
        if (pendingMutation) throw new Error("GpuScene already has a pending patch mutation");
        pendingMutation = true;
        trailerEncoded++;
      }
    },
    abort() {
      this.closed = true;
    }
  };
  const receipt = coordinator.enqueueTransaction(trailerCommand, () => true);
  let resolved = false;
  void receipt.then(() => {
    resolved = true;
  });

  // Frame 0 holds a pending GpuScene patch mutation; trailer must defer rather than throw.
  const frame0 = coordinator.beginFrame(0, "frame-with-patch");
  pendingMutation = true;
  assert.equal(coordinator.hasTrailingSceneMutation, false, "an actual current patch obliges the trailer to defer");
  wakes = 0;
  coordinator.submitFrame(frame0);
  assert.equal(trailerEncoded, 0);
  assert.equal(resolved, false);
  assert.equal(coordinator.hasDeferredSceneTransaction, true);
  assert.equal(coordinator.evidence().pendingTransactions, 1);
  await Promise.resolve();
  assert.equal(wakes, 1, "deferred trailer schedules a host wakeup when another frame slot is open");

  // A natural continuously moving scene wants to issue a patch each frame.
  // Deferral MUST survive both the completion wake and beginFrame. The
  // RendererCore predicate owns exactly one tick in which to yield mutation
  // priority to the trailer, otherwise this creates an infinite loop.
  coordinator.deferFrame();
  pending[0].resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(coordinator.hasDeferredSceneTransaction, true);
  const frame1 = coordinator.beginFrame(1, "frame-continuous-motion");
  assert.equal(coordinator.hasDeferredSceneTransaction, true);
  if (!coordinator.hasDeferredSceneTransaction) pendingMutation = true;
  assert.equal(coordinator.hasTrailingSceneMutation,true);
  coordinator.submitFrame(frame1);
  await receipt;
  assert.equal(trailerEncoded, 1);
  assert.equal(resolved, true);
  assert.equal(coordinator.hasDeferredSceneTransaction, false);
  assert.equal(coordinator.evidence().pendingTransactions, 0);
  coordinator.destroy();
  for (const item of pending) item.resolve();
});
