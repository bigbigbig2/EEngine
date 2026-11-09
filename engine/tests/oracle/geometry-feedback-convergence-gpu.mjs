import { GeometryDemandSnapshot } from "../../.test-dist/gpu/GeometryDemandSnapshot.js";
import { GeometryPageStreamingRuntimeV1 } from "../../.test-dist/gpu/GeometryPageStreamingRuntime.js";
import { SceneRefinement } from "../../.test-dist/render/SceneRefinement.js";
import { ChangeSignal } from "../../.test-dist/core/Signal.js";
import { GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE } from "../../.test-dist/gpu/GeometryPageDemandAbiV1.js";

// Real compaction, asynchronous mapping and production convergence, with a
// deliberately one-record export window for three resident usage records.
export async function run(device) {
  const buffers = [];
  const allocate = d => {
    const b = device.createBuffer(d);
    buffers.push(b);
    return b;
  };
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const active = allocate({ size: 128, usage });
  const mask = allocate({ size: 20, usage });
  const snapshot = new GeometryDemandSnapshot(device, active, mask, 3, 1, allocate);
  const runtime = new GeometryPageStreamingRuntimeV1(device, { productGeneration: 1 }, {
    readback: { slotCount: 2, bytesPerSlot: 64 }
  });
  const state = new SceneRefinement();
  state.begin("fixed-view", "fixed-quality", 0);
  const observations = [];
  try {
    await snapshot.prepare();
    for (let frame = 1; frame <= 9; frame++) {
      const words = new Uint32Array(32);
      words[0] = frame >= 8 ? 1 : 0;
      for (let page = 0; page < 3; page++) {
        words.set([0, 1, page, GEOMETRY_PAGE_DEMAND_FLAG_RESIDENT_USAGE], 8 + page * 8 + 4);
      }
      device.queue.writeBuffer(active, 0, words);
      device.queue.writeBuffer(mask, 0, new Uint32Array([0, 0, 0, 0, 0b101010]));
      const encoder = device.createCommandEncoder({ label: "feedback convergence oracle" });
      snapshot.begin(encoder);
      snapshot.encode(encoder, frame);
      const observers = [];
      const command = {
        gpu_encoder: encoder,
        onFinished: new ChangeSignal(),
        onAborted: new ChangeSignal(),
        observeSubmission: o => observers.push(o)
      };
      runtime.encodeDemandReadback(command, snapshot.output, frame);
      device.queue.submit([encoder.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      for (const observer of observers) observer.submitted(done);
      command.onFinished.send1Checked(command);
      await done;
      await runtime.consumeCompleted(frame + 1);
      const r = runtime.refinementState();
      state.completed({ frame, ...r, pendingGeometry: 0, stagedGeometry: 0,
        limited: false, shadowRequired: false, texturesFull: true, error: null }, frame);
      observations.push({ frame, certificateFrame: r.mainFrame, complete: r.mainComplete, phase: state.evidence().phase });
    }
    const expectedFrames = [-1, -1, 1, 1, 1, 4, 4, 4, 7];
    const expectedComplete = [false, false, true, true, true, true, true, false, false];
    for (let i = 0; i < observations.length; i++) {
      const o = observations[i];
      if (o.certificateFrame !== expectedFrames[i] || o.complete !== expectedComplete[i]) {
        throw new Error("Invalid complete-snapshot certificate: " + JSON.stringify(observations));
      }
    }
    if (observations[4].phase === "view-settled" || observations[5].phase !== "view-settled" || observations[7].phase !== "refining") {
      throw new Error("Invalid settlement/miss transition: " + JSON.stringify(observations));
    }
    return { passed: true, observations };
  } finally {
    runtime.destroy();
    buffers.forEach(b => b.destroy());
  }
}
