import test from "node:test";
import assert from "node:assert/strict";
import {
  FIRST_USE_IDLE_DISARM_FRAMES,
  PIPELINE_COMPILATION_MAX_CONCURRENCY,
  PIPELINE_COMPILATION_MIN_CONCURRENCY,
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  PipelineDeviceDestroyedError,
  pipelineCompilationConcurrency,
  lazyPipelineShaderModule,
} from "../../.test-dist/gpu/PipelineCompilationQueue.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../.test-dist/gpu/PreparedPipeline.js";

function makeFakePipeline(tag) {
  return {
    label: tag,
    getBindGroupLayout() {
      return {};
    },
  };
}

function makeFakeEncoder() {
  let bound = [];
  let computePassCalls = 0;
  let renderPassCalls = 0;
  const rawBeginComputePass = () => {
    computePassCalls++;
    return {
      dispatchWorkgroups() {},
      setPipeline(pipeline) {
        bound.push(pipeline);
      },
    };
  };
  const rawBeginRenderPass = () => {
    renderPassCalls++;
    return {
      draw() {},
      setPipeline(pipeline) {
        bound.push(pipeline);
      },
    };
  };
  const encoder = {
    beginComputePass: rawBeginComputePass,
    beginRenderPass: rawBeginRenderPass,
  };
  return {
    encoder,
    rawBeginComputePass,
    rawBeginRenderPass,
    getBound: () => bound,
    getCounts: () => ({ computePassCalls, renderPassCalls }),
  };
}

test("explicit device destruction cancels pending compilation without masking real loss", async () => {
  for (const reason of ["destroyed", "unknown"]) {
    const lost = Promise.withResolvers();
    const queue = PipelineCompilationQueue.forDevice({ lost: lost.promise });
    const job = queue.run(() => new Promise(() => {}));
    lost.resolve({ reason, message: "test" });
    const expected = (error) => error instanceof Error && (error instanceof PipelineDeviceDestroyedError) === (reason === "destroyed");
    await assert.rejects(job, expected);
    await assert.rejects(queue.run(() => Promise.resolve()), expected);
  }
});

test("native shader modules are created only under an admitted compilation credit, identical multi-entry jobs share one module", async () => {
  const lost=Promise.withResolvers(),created=[];
  const device={lost:lost.promise,createShaderModule(descriptor){const module={descriptor};created.push(module);return module;}};
  const queue=PipelineCompilationQueue.forDevice(device);
  const blockers=Array.from({length:pipelineCompilationConcurrency()},()=>Promise.withResolvers());
  const waiting=blockers.map((b,i)=>queue.run(()=>b.promise,{label:"occupied native compile "+i}));
  let descriptorCalls=0;
  const module=lazyPipelineShaderModule(device,()=>{descriptorCalls++;return {label:"same real source",code:"@compute @workgroup_size(1) fn first(){} @compute @workgroup_size(1) fn second(){}"};});
  const a=queue.run(()=>Promise.resolve({module:module(),entry:"first"}),{label:"first"});
  const b=queue.run(()=>Promise.resolve({module:module(),entry:"second"}),{label:"second"});
  assert.equal(descriptorCalls,0,"queued descriptor generator should not run");
  assert.equal(created.length,0,"queued native parser/module must not run outside credits");
  for(const block of blockers)block.resolve(undefined);
  const [first,second]=await Promise.all([a,b]);
  await Promise.all(waiting);
  assert.equal(descriptorCalls,1);
  assert.equal(created.length,1);
  assert.equal(first.module,second.module);
  assert.equal(first.entry,"first");assert.equal(second.entry,"second");
});

test("pipeline compile credits follow the host CPU within fixed bounds", () => {
  assert.equal(PIPELINE_COMPILATION_MIN_CONCURRENCY, 4);
  assert.equal(PIPELINE_COMPILATION_MAX_CONCURRENCY, 8);
  assert.equal(pipelineCompilationConcurrency(2), 4);
  assert.equal(pipelineCompilationConcurrency(8), 4);
  assert.equal(pipelineCompilationConcurrency(12), 6);
  assert.equal(pipelineCompilationConcurrency(16), 8);
  assert.equal(pipelineCompilationConcurrency(64), 8);
  assert.equal(pipelineCompilationConcurrency(13.9), 6);
});

test("invalid processor counts use the default host size", () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(pipelineCompilationConcurrency(value), 4);
  }
});

test("K14: 300-job multi-stage DAG retains all jobs, preserves out-of-order critical path, and records pure pass-level firstUse", async () => {
  const queue = PipelineCompilationQueue.forDevice({ lost: new Promise(() => {}) });
  queue.setCurrentFrame(1);

  const resolvers = new Map();
  const pipelines = new Map();
  const allPromises = [];

  // Stage 1: 30 initialize roots
  const initStage = queue.trackStage({ caller: "RendererCore.initialize", phase: "initialize" }, () => {
    for (let i = 0; i < 30; i++) {
      const def = Promise.withResolvers();
      const { jobId, promise } = queue.runTracked(
        () => def.promise,
        { label: `init/${i}`, priority: PipelineCompilationPriority.Normal }
      );
      resolvers.set(jobId, def);
      pipelines.set(jobId, makeFakePipeline(`init/${i}`));
      allPromises.push(promise);
    }
  });

  // Stage 2: 90 scene-prepare jobs (each depends on 1 init root; job 0 forms the heavy critical spine)
  const sceneJobIds = [];
  queue.withScope({ caller: "RendererCore.scenePrepare", phase: "scene-prepare" }, () => {
    for (let i = 0; i < 90; i++) {
      const dep = initStage.jobIds[i % initStage.jobIds.length];
      const def = Promise.withResolvers();
      const { jobId, promise } = queue.runTracked(
        () => def.promise,
        {
          label: `scene/${i}`,
          dependencies: [dep],
          priority: PipelineCompilationPriority.Material,
        }
      );
      sceneJobIds.push(jobId);
      resolvers.set(jobId, def);
      pipelines.set(jobId, makeFakePipeline(`scene/${i}`));
      allPromises.push(promise);
    }
  });

  // Stage 3: 120 material-upgrade jobs (wrapped in { pipeline, layouts } like AppearanceProgramRegistry!)
  const matJobIds = [];
  queue.withScope({ caller: "GpuNativeMaterialScene.fullUpgrade", phase: "material-upgrade" }, () => {
    for (let i = 0; i < 120; i++) {
      const dep = sceneJobIds[i % sceneJobIds.length];
      const def = Promise.withResolvers();
      const { jobId, promise } = queue.runTracked(
        () => def.promise,
        {
          label: `appearance/${i}`,
          dependencies: [dep],
          priority: PipelineCompilationPriority.Material,
        }
      );
      matJobIds.push(jobId);
      resolvers.set(jobId, def);
      pipelines.set(jobId, { pipeline: makeFakePipeline(`appearance/${i}`), layouts: [] });
      allPromises.push(promise);
    }
  });

  // Stage 4: 60 gi-world jobs (total = 30 + 90 + 120 + 60 = 300 jobs, depth = 4!)
  const giJobIds = [];
  queue.withScope({ caller: "GiRenderer.prepareOwners", phase: "gi-world" }, () => {
    for (let i = 0; i < 60; i++) {
      const dep = matJobIds[i % matJobIds.length];
      const def = Promise.withResolvers();
      const { jobId, promise } = queue.runTracked(
        () => def.promise,
        {
          label: `gi/${i}`,
          dependencies: [dep],
          priority: PipelineCompilationPriority.Background,
        }
      );
      giJobIds.push(jobId);
      resolvers.set(jobId, def);
      // Include a 2-pipeline wrapper on even jobs (like Native transparency render [back, none])
      pipelines.set(
        jobId,
        i % 2 === 0
          ? { layouts: [], pipelines: [makeFakePipeline(`gi/${i}/a`), makeFakePipeline(`gi/${i}/b`)] }
          : makeFakePipeline(`gi/${i}`)
      );
      allPromises.push(promise);
    }
  });

  // Explicit critical spine: init[0] -> scene[0] -> mat[0] -> gi[0].
  // Resolve all non-spine jobs fast & out-of-order first, then let all 4 spine jobs sit active concurrently
  // and finish out-of-order with distinct >= 15ms durations so the spine is strictly the unique longest DAG path!
  const spine = [initStage.jobIds[0], sceneJobIds[0], matJobIds[0], giJobIds[0]];
  const spineSet = new Set(spine);
  const allIds = [...resolvers.keys()];
  assert.equal(allIds.length, 300);

  // Interleave non-spine jobs completely out-of-order (reverse by stage so higher jobIds resolve before lower ones)
  const nonSpine = allIds.filter((id) => !spineSet.has(id)).reverse();
  for (let i = 0; i < nonSpine.length; i++) {
    const id = nonSpine[i];
    resolvers.get(id).resolve(pipelines.get(id));
    if (i % 8 === 0) {
      await Promise.resolve();
    }
  }
  // Pump microtasks until all 4 spine jobs are actively executing simultaneously, then resolve them out-of-order
  for (let t = 0; t < 16; t++) {
    await Promise.resolve();
  }
  const spineOutOfOrder = [spine[2], spine[0], spine[3], spine[1]];
  for (const id of spineOutOfOrder) {
    await new Promise((r) => setTimeout(r, 15));
    resolvers.get(id).resolve(pipelines.get(id));
  }
  await Promise.all(allPromises);

  // Immediately after compile (before ANY GPU pass.setPipeline), firstUse MUST be 0!
  const beforeBind = queue.evidence();
  assert.equal(beforeBind.totalEnqueued, 300);
  assert.equal(beforeBind.compilations.length, 300, "Must retain all 300 records without 256 truncation");
  assert.equal(beforeBind.completed, 300);
  assert.equal(beforeBind.firstUseObservedCount, 0, "Compiling or cache obtain must NEVER stamp firstUse");
  assert.equal(beforeBind.unusedCompletedCount, 300);
  assert.equal(beforeBind.shouldObserveFirstUse ?? beforeBind.firstUseObservationActive, true);
  assert.ok(beforeBind.backgroundDrainCompletedAtMs !== null);

  // Delayed first GPU pass binding on frame 7 via attachEncoderFirstUseObserver
  queue.setCurrentFrame(7);
  await new Promise((r) => setTimeout(r, 5));
  const fake = makeFakeEncoder();
  const observers = [];
  queue.attachEncoderFirstUseObserver(fake.encoder, { observeSubmission: observer => observers.push(observer) });
  const cpass = fake.encoder.beginComputePass();
  const rpass = fake.encoder.beginRenderPass();
  for (const id of allIds) {
    const val = pipelines.get(id);
    const p = val.pipeline ?? (val.pipelines ? val.pipelines[0] : val);
    if (id % 2 === 0) { cpass.setPipeline(p); cpass.dispatchWorkgroups(1); }
    else { rpass.setPipeline(p); rpass.draw(3, 1); }
  }
  observers[0].submitted(Promise.resolve());
  await Promise.resolve();
  // Binding a second time on frame 12 must NOT overwrite firstUseFrame or double-count!
  queue.setCurrentFrame(12);
  const cpass2 = fake.encoder.beginComputePass();
  cpass2.setPipeline(pipelines.get(spine[0]));

  const ev = queue.evidence();
  assert.equal(ev.totalEnqueued, 300);
  assert.equal(ev.compilations.length, 300);
  assert.equal(ev.firstUseObservedCount, 300);
  assert.equal(ev.unusedCompletedCount, 0);
  assert.equal(ev.firstNonEmptySubmittedCount, 300);
  assert.equal(ev.firstUseObservationActive, false, "Auto-disarms immediately when all tracked jobs observed binding and nonempty submitted work");
  assert.equal(ev.encoderWrapCount, 1);

  // Non-overlapping wall union MUST be <= overlapping service sum
  assert.ok(ev.activeWallUnionMs > 0);
  assert.ok(ev.activeWallUnionMs <= ev.serviceTimeSumMs + 0.05);

  // Verify every single record's timestamps, phase, caller, and firstUse invariants
  for (const c of ev.compilations) {
    assert.ok(c.phase !== null && c.phase.length > 0, `Job ${c.jobId} missing phase`);
    assert.ok(c.caller && c.caller !== "unknown", `Job ${c.jobId} missing caller`);
    assert.ok(c.startedAt !== null && c.finishedAt !== null);
    assert.ok(c.enqueuedAt <= c.startedAt + 0.001);
    assert.ok(c.startedAt <= c.finishedAt + 0.001);
    assert.ok(c.firstUseAt !== null && c.finishedAt <= c.firstUseAt + 0.001);
    assert.equal(c.firstUseFrame, 7);
    assert.ok(c.firstUseLagMs !== null && c.firstUseLagMs >= 0);
  }

  // Preserve the logical graph, but not its invalid overlapping service sum.
  assert.equal(ev.dag.jobCount, 300);
  assert.equal(ev.dag.rootCount, 30);
  assert.equal(ev.dag.edgeCount, 270);
  assert.equal(ev.dag.maxDepth, 4);
  assert.equal(ev.dag.logicalUnprovenEdges, 270);
  assert.ok(ev.dag.logicalFinishReversedEdges > 0);
  assert.equal(ev.dag.waitEdgeCount, 0);
  assert.equal(ev.dag.criticalPathStatus, "NO_PROVEN_WAIT_EDGES");
  const longest = Math.max(...ev.compilations.map(c => c.finishedAt - c.enqueuedAt));
  assert.equal(ev.dag.criticalPathJobIds.length, 1);
  assert.ok(Math.abs(ev.dag.criticalPathMs - longest) < 0.01);
  assert.ok(Math.abs(ev.dag.criticalPathServiceMs + ev.dag.criticalPathQueueMs - longest) < 0.01);

  // Verify byPhase covers all 4 phases with exact job counts and non-overlapping active wall union <= service sum
  const phaseCounts = Object.fromEntries(ev.byPhase.map((p) => [p.phase, p.count]));
  assert.deepEqual(phaseCounts, {
    initialize: 30,
    "scene-prepare": 90,
    "material-upgrade": 120,
    "gi-world": 60,
  });
  for (const p of ev.byPhase) {
    assert.equal(p.completed, p.count);
    assert.equal(p.firstUsed, p.count);
    assert.ok(p.activeWallUnionMs <= p.serviceTimeSumMs + 0.05);
  }
});


test("R1.11: overlapping logical dependencies cannot extend the observed compile wall path", async () => {
  const queue = PipelineCompilationQueue.forDevice({ lost: new Promise(() => {}) });
  const a = Promise.withResolvers();
  const b = Promise.withResolvers();
  const left = queue.runTracked(() => a.promise, { label: "logical-producer" });
  const right = queue.runTracked(() => b.promise, { label: "logical-consumer", dependencies: [left.jobId] });
  // Both are active. The logical consumer actually finishes first.
  await new Promise(resolve => setTimeout(resolve, 30));
  b.resolve(makeFakePipeline("consumer"));
  await right.promise;
  await new Promise(resolve => setTimeout(resolve, 5));
  a.resolve(makeFakePipeline("producer"));
  await left.promise;
  const ev = queue.evidence();
  const [producer, consumer] = ev.compilations;
  assert.ok(consumer.finishedAt < producer.finishedAt);
  assert.ok(ev.dag.criticalPathMs <= ev.activeWallUnionMs + 0.5,
    "overlapping logical jobs must not sum their service windows as non-overlapping wall time");
  assert.equal(ev.dag.waitEdgeCount, 0);
  assert.equal(ev.dag.logicalFinishReversedEdges, 1);
  assert.equal(ev.dag.criticalPathJobIds.length, 1);
});

test("R1.11: actual tracked serial await contributes one disjoint critical path; fulfilled or fabricated waits do not", async () => {
  const queue = PipelineCompilationQueue.forDevice({ lost: new Promise(() => {}) });
  const a = Promise.withResolvers();
  const left = queue.runTracked(() => a.promise, { label: "real-producer" });
  const waiting = queue.awaitTracked(left);
  await new Promise(resolve => setTimeout(resolve, 10));
  const initialized = makeFakePipeline("initialized");
  a.resolve(initialized);
  const { value, wait } = await waiting;
  assert.equal(value, initialized);
  assert.ok(wait);
  const b = Promise.withResolvers();
  const right = queue.runTracked(() => b.promise, {
    label: "real-consumer", dependencies: [left.jobId], waitedOn: [wait]
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  b.resolve(makeFakePipeline("consumer"));
  await right.promise;
  const ev = queue.evidence();
  const [producer, consumer] = ev.compilations;
  assert.ok(producer.finishedAt <= wait.resumedAt && wait.resumedAt <= consumer.enqueuedAt);
  assert.deepEqual(consumer.waitedOn, [wait]);
  assert.equal(ev.dag.waitEdgeCount, 1);
  assert.equal(ev.dag.logicalUnprovenEdges, 0);
  assert.equal(ev.dag.logicalFinishReversedEdges, 0);
  assert.equal(ev.dag.criticalPathStatus, "OBSERVED_WAIT_PATH_LOWER_BOUND");
  assert.deepEqual(ev.dag.criticalPathJobIds, [left.jobId, right.jobId]);
  assert.ok(Math.abs(ev.dag.criticalPathServiceMs - producer.durationMs - consumer.durationMs) < 0.01);
  assert.ok(Math.abs(ev.dag.criticalPathQueueMs - producer.queueWaitMs - consumer.queueWaitMs) < 0.01);
  assert.ok(ev.dag.criticalPathMs <= ev.enqueuedWallSpanMs + 0.01);
  assert.ok(Math.abs(ev.dag.observedWaitUnionMs - (producer.finishedAt - wait.waitStartedAt)) < 0.01);
  assert.ok(Math.abs(ev.dag.callerAwaitUnionMs - (wait.resumedAt - wait.waitStartedAt)) < 0.01);
  assert.equal((await queue.awaitTracked(left)).wait, null);
  await assert.rejects(queue.awaitTracked({ jobId: right.jobId, promise: left.promise }), /Untracked compilation promise/);
  assert.throws(() => queue.runTracked(() => Promise.resolve(), { waitedOn: [{ ...wait }] }), /await witness/);
});


test("R1.11: binding, zero work, unresolved indirect, abort and completed nonempty work are distinct", async () => {
  const queue = PipelineCompilationQueue.forDevice({ lost: new Promise(() => {}) });
  const pipeline = makeFakePipeline("consumer");
  await queue.run(() => Promise.resolve(pipeline));
  const makeContext = () => {
    const observers = [];
    const passes = {
      setPipeline() {},
      dispatchWorkgroups() {},
      dispatchWorkgroupsIndirect() {}
    };
    const encoder = { beginComputePass: () => passes, beginRenderPass: () => ({ setPipeline() {} }) };
    queue.attachEncoderFirstUseObserver(encoder, { observeSubmission: observer => observers.push(observer) });
    return { observers, pass: encoder.beginComputePass() };
  };
  queue.setCurrentFrame(1);
  let frame = makeContext();
  frame.pass.setPipeline(pipeline);
  frame.pass.dispatchWorkgroups(0);
  assert.equal(frame.observers.length, 1, "first-use observation must attach to the context's existing submission");
  let rec = queue.evidence().compilations[0];
  assert.ok(Number.isFinite(rec.firstBoundAt));
  assert.equal(rec.firstNonEmptyEncodedAt, null);
  assert.equal(rec.firstNonEmptyWorkAt, null);
  assert.equal(rec.firstNonEmptyGpuCompletedAt, null);
  frame.pass.dispatchWorkgroupsIndirect({}, 0);
  frame.observers[0].submitted(Promise.resolve());
  await Promise.resolve();
  rec = queue.evidence().compilations[0];
  assert.ok(Number.isFinite(rec.firstIndirectEncodedAt));
  assert.ok(Number.isFinite(rec.firstIndirectSubmittedAt));
  assert.equal(rec.firstNonEmptyWorkAt, null, "GPU-generated indirect arguments may represent zero work");
  assert.equal(rec.firstNonEmptyGpuCompletedAt, null);

  queue.setCurrentFrame(2);
  frame = makeContext();
  frame.pass.setPipeline(pipeline);
  frame.pass.dispatchWorkgroups(1);
  frame.observers[0].aborted("discarded");
  rec = queue.evidence().compilations[0];
  assert.equal(rec.firstNonEmptyEncodedFrame, 2);
  assert.equal(rec.firstNonEmptyWorkAt, null, "aborted encoded work was never submitted");

  queue.setCurrentFrame(3);
  frame = makeContext();
  frame.pass.setPipeline(pipeline);
  frame.pass.dispatchWorkgroups(1);
  const fence = Promise.withResolvers();
  frame.observers[0].submitted(fence.promise);
  rec = queue.evidence().compilations[0];
  assert.equal(rec.firstNonEmptyWorkFrame, 3);
  assert.ok(Number.isFinite(rec.firstNonEmptySubmittedAt));
  assert.equal(rec.firstNonEmptyGpuCompletedAt, null, "submit is not completion");
  fence.resolve();
  await Promise.resolve();
  rec = queue.evidence().compilations[0];
  assert.ok(rec.firstNonEmptyGpuCompletedAt >= rec.firstNonEmptySubmittedAt);
  assert.equal(rec.firstBoundFrame, 1);
  assert.equal(queue.evidence().firstNonEmptySubmittedCount, 1);
  assert.equal(queue.shouldObserveFirstUse, false);
});

test("K14 steady-state negative control: strictly 0 encoder/pass wraps after disarm and clean re-arm on demand", async () => {
  const queue = PipelineCompilationQueue.forDevice({ lost: new Promise(() => {}) });
  assert.equal(queue.shouldObserveFirstUse, false, "Idle queue starts disarmed");

  // Compile 1 pipeline that will intentionally NEVER be bound (e.g., unused prewarm variant)
  const unused = makeFakePipeline("unused-prewarm");
  await queue.run(() => Promise.resolve(unused), { label: "unused-prewarm", caller: "Prewarm", phase: "prewarm" });
  assert.equal(queue.shouldObserveFirstUse, true);

  // Advance frames up to FIRST_USE_IDLE_DISARM_FRAMES -> auto-disarms cleanly!
  for (let f = 1; f <= FIRST_USE_IDLE_DISARM_FRAMES; f++) {
    queue.setCurrentFrame(f);
  }
  assert.equal(queue.shouldObserveFirstUse, false, "Must auto-disarm after idle frames even if optional prewarm PSO stays unbound");

  // Steady-state frames perform strictly 0 encoder wraps and leave raw methods untouched
  const wrapsBefore = queue.evidence().encoderWrapCount;
  for (let f = FIRST_USE_IDLE_DISARM_FRAMES + 1; f <= FIRST_USE_IDLE_DISARM_FRAMES + 20; f++) {
    queue.setCurrentFrame(f);
    const fake = makeFakeEncoder();
    if (queue.shouldObserveFirstUse) {
      queue.attachEncoderFirstUseObserver(fake.encoder);
    }
    // Even direct call must no-op when disarmed!
    queue.attachEncoderFirstUseObserver(fake.encoder);
    assert.equal(fake.encoder.beginComputePass, fake.rawBeginComputePass);
    assert.equal(fake.encoder.beginRenderPass, fake.rawBeginRenderPass);
  }
  assert.equal(queue.evidence().encoderWrapCount, wrapsBefore, "Steady-state encoderWrapCount delta must be strictly 0");

  // Re-arming explicitly or enqueuing a new pipeline re-enables observation cleanly
  queue.armFirstUseObservation();
  assert.equal(queue.shouldObserveFirstUse, true);
  const fake2 = makeFakeEncoder();
  const observers = [];
  queue.attachEncoderFirstUseObserver(fake2.encoder, { observeSubmission: observer => observers.push(observer) });
  const pass = fake2.encoder.beginComputePass();
  pass.setPipeline(unused);
  pass.dispatchWorkgroups(1);
  observers[0].submitted(Promise.resolve());
  assert.equal(queue.evidence().firstUseObservedCount, 1);
  assert.equal(queue.evidence().firstNonEmptySubmittedCount, 1);
  assert.equal(queue.shouldObserveFirstUse, false);
});

test("PreparedPipeline tolerates shader modules without getCompilationInfo and surfaces original compile cause", async () => {
  const lost = new Promise(() => {});
  const originalComputeError = new Error("mock compute pipeline failure");
  const originalRenderError = new Error("mock render pipeline failure");
  const mockDevice = {
    lost,
    createShaderModule() {
      // Intentionally omit getCompilationInfo (e.g. minimal mock or stripped host object)
      return { label: "mock-module" };
    },
    createComputePipelineAsync() {
      return Promise.reject(originalComputeError);
    },
    createRenderPipelineAsync() {
      return Promise.reject(originalRenderError);
    },
  };

  const mod = mockDevice.createShaderModule();
  const compute = new PreparedComputePipeline(mockDevice, {
    label: "Test/compute",
    layout: "auto",
    compute: { module: mod, entryPoint: "main" },
  });
  await assert.rejects(() => compute.prepare(), (err) => err === originalComputeError);

  const render = new PreparedRenderPipeline(mockDevice, {
    label: "Test/render",
    layout: "auto",
    vertex: { module: mod, entryPoint: "vs" },
    fragment: { module: mod, entryPoint: "fs", targets: [] },
  });
  await assert.rejects(() => render.prepare(), (err) => err === originalRenderError);
});
