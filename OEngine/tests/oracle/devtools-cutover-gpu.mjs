import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry, buildBoxSourceGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { cookGeometryAssetPackage } from "../../.test-dist/geometry/GeometryCooker.js";
import { createGeometryCookRecipe } from "../../.test-dist/assets/GeometryCookRecipe.js";
import { createPackedSceneSourceFromScene } from "../../.test-dist/gpu/GpuSceneAdapter.js";
import { StandardShadeMaterial } from "../../.test-dist/material/StandardShadeMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { ShadeGPUCommandContext } from "../../.test-dist/framegraph/ShadeGPUCommandContext.js";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";
import { readDevToolsFrames, nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
import { beginNativeComputePass } from "../../.test-dist/devtools/NativeScopes.js";
const check = (value, message) => {
  if (!value) {
    throw new Error(message);
  }
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Uses the real Renderer and command owner. Injection changes failure boundaries only. */
export async function runDevToolsCutoverGpu() {
  const renderer = new Renderer({
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1,
    requiredFeatures: ["timestamp-query"]
  });
  const canvas = new OffscreenCanvas(64, 64),
    errors = [];
  let scratch, replacement;
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(64, 64);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    const device = renderer.device,
      runtime = renderer.devtools,
      ledger = renderer.graphics.resource_accounting;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const scene = new Scene(),
      camera = new PerspectiveCamera();
    camera.aspect = 1;
    camera.transform.position.set(0, 0, 4);
    camera.transform.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const geometry = new BoxGeometry(1, 1, 1),
      material = new StandardShadeMaterial();
    material.is_unlit = true;
    scene.add(Mesh.from(geometry, material));
    const cooked = await cookGeometryAssetPackage(
      buildBoxSourceGeometry(1, 1, 1),
      createGeometryCookRecipe()
    );
    const adapted = createPackedSceneSourceFromScene(scene, [{ geometry, asset: cooked.asset }]);
    await renderer.uploadPackedScene(scene, adapted.source);
    const tick = async (world = scene) => {
      const before = renderer.frame_count;
      for (let attempt = 0; attempt < 300; attempt++) {
        renderer.render(camera, world);
        await device.queue.onSubmittedWorkDone();
        if (renderer.frame_count > before) {
          await delay(0);
          return;
        }
        await delay(5);
      }
      throw new Error("Actual Renderer readiness timed out");
    };
    await tick();
    check(
      runtime.cursor().keys.length === 0 && ledger.snapshot().categories.profiler?.bytes === undefined,
      "Off allocated diagnostics or history"
    );
    // Live uses the prepared profile; no second collector is introduced.
    runtime.selectProfile("live");
    runtime.setMode("live");
    for (let i = 0; i < 5; i++) {
      await tick();
    }
    let frames = readDevToolsFrames(runtime);
    const timed = frames.find((frame) => frame.timings.some((t) => t.rawStartNs !== null));
    check(
      timed && nativeScopeSummary(runtime, timed).complete,
      "Actual Renderer native queries did not settle"
    );
    check(
      frames.every((frame) => frame.context.topologyId === frames[0].context.topologyId),
      "Stable topology identity changed"
    );
    const surface = renderer._surface,
      encode = surface.encode;
    const index = renderer.frame_count;
    surface.encode = function () {
      throw new Error("injected-before-submit");
    };
    let rejected = false;
    try {
      renderer.render(camera, scene);
    } catch (error) {
      rejected = String(error).includes("injected-before-submit");
    } finally {
      surface.encode = encode;
    }
    check(rejected && renderer.frame_count === index, "Pre-submit failure advanced renderer index");
    const aborted = readDevToolsFrames(runtime).at(-1);
    check(
      aborted.outcome === "aborted" && aborted.context.submissionSerial === null,
      "Aborted attempt received an issued serial"
    );
    await tick();
    const retry = readDevToolsFrames(runtime).at(-1);
    check(
      retry.context.rendererFrameIndex === aborted.context.rendererFrameIndex &&
        retry.key.attemptSerial !== aborted.key.attemptSerial,
      "Retry aliased diagnostic identity"
    );
    const coordinator = renderer._frameCoordinator,
      submit = coordinator.submitFrame;
    let submittedCommand;
    coordinator.submitFrame = function (frame) {
      submittedCommand = frame.command;
      frame.command.onFinished.addOne(() => {
        throw new Error("injected-after-submit");
      });
      return submit.call(this, frame);
    };
    const serialBefore = gpuQueueFacts(device.queue).serial;
    rejected = false;
    try {
      renderer.render(camera, scene);
    } catch (error) {
      rejected = String(error).includes("injected-after-submit");
    } finally {
      coordinator.submitFrame = submit;
    }
    check(rejected && submittedCommand.wasSubmitted, "Submitted observer failure lost its real submission");
    const originalFence = submittedCommand.gpuDone;
    check(originalFence === submittedCommand.gpuDone, "Completion fence identity changed");
    await originalFence;
    await delay(0);
    const failed = readDevToolsFrames(runtime).at(-1);
    check(
      failed.outcome === "submitted-with-error" &&
        failed.context.submissionSerial === serialBefore + 1 &&
        gpuQueueFacts(device.queue).serial === serialBefore + 1,
      "Post-submit failure double-counted or lost issuance"
    );
    await tick(new Scene());
    check(
      readDevToolsFrames(runtime).at(-1).context.temporalFrameIndex === null,
      "Empty frame fabricated temporal identity"
    );
    renderer.resize(80, 64);
    camera.aspect = 80 / 64;
    camera.update();
    await tick();
    check(
      readDevToolsFrames(runtime).at(-1).context.outputRevision > retry.context.outputRevision,
      "Resize lost output revision"
    );
    const config = runtime.configuration(readDevToolsFrames(runtime).at(-1).context.configRevision);
    runtime.setMode("off");
    await delay(10);
    // Capture deliberately expires with a real encoder still open. Logical finalization must not release it.
    runtime.startCapture({
      profileId: "capture",
      limits: {
        maxFrames: 1,
        maxBytes: 128 * 1024 * 1024,
        maxSpansPerFrame: 512,
        maxMetricSamplesPerFrame: 32,
        maxJobs: 32,
        maxTopologyVersions: 128,
        prepareTimeoutMs: 1000,
        warmupTimeoutMs: 1000,
        maxRecordDurationMs: 1000,
        drainTimeoutMs: 10
      }
    });
    runtime.capturePrepared();
    const frame = runtime.beginAttempt({
      rendererFrameIndex: renderer.frame_count,
      submissionSerial: null,
      topologyId: null,
      configRevision: config.revision,
      outputRevision: config.outputRevision,
      temporalRevision: 0,
      temporalFrameIndex: null
    });
    const command = ShadeGPUCommandContext.create(renderer.graphics, "Renderer/visibility-frame");
    command.attachDiagnostics(frame);
    scratch = device.createBuffer({
      label: "Cutover oracle result",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const pipeline = device.createComputePipeline({
      label: "Cutover oracle kernel",
      layout: "auto",
      compute: {
        module: device.createShaderModule({
          label: "Cutover oracle WGSL",
          code: "@group(0) @binding(0) var<storage,read_write> result:u32; @compute @workgroup_size(1) fn main(){result=42u;}"
        }),
        entryPoint: "main"
      }
    });
    const pass = beginNativeComputePass(command, 1, { label: "open command through deadline" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        label: "Cutover oracle binding",
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: scratch } }]
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    runtime.stopCapture("fixture-stop");
    await delay(30);
    check(runtime.captureState === "partial", "Capture did not expire independently of rendering");
    const frozen = JSON.stringify(runtime.captureDocument());
    command.finish();
    command.diagnostics.end("submitted");
    let preparationRejected = false;
    try {
      runtime.setMode("live");
    } catch (error) {
      preparationRejected = error instanceof RangeError;
    }
    check(preparationRejected, "Off/On bypassed pending physical pool retirement");
    await command.gpuDone;
    await delay(20);
    check(JSON.stringify(runtime.captureDocument()) === frozen, "Late GPU completion mutated frozen capture");
    runtime.releaseCapture();
    check(
      (ledger.snapshot().categories.profiler?.bytes ?? 0) === 0,
      "Settled Off retained diagnostic GPU bytes"
    );
    runtime.setMode("live");
    await tick();
    runtime.setMode("off");
    await delay(20);
    check((ledger.snapshot().categories.profiler?.bytes ?? 0) === 0, "Re-enabled diagnostics did not retire");
    const oldSession = runtime.sessionId;
    device.destroy();
    await device.lost;
    await delay(0);
    replacement = await renderer.recoverAfterDeviceLoss();
    check(
      replacement.devtools.sessionId !== oldSession,
      "Replacement renderer reused the old diagnostics session"
    );
    check(replacement.devtools.cursor().keys.length === 0, "Replacement retained old frame history");
    replacement.devtools.setMode("live");
    for (let attempt = 0; replacement.frame_count === 0 && attempt < 300; attempt++) {
      replacement.render(camera, scene);
      await replacement.device.queue.onSubmittedWorkDone();
      await delay(5);
    }
    check(replacement.frame_count > 0, "Recovered renderer did not submit");
    check(
      replacement.devtools.snapshot(retry.key) === null,
      "Old session callback could address replacement store"
    );
    check(errors.length === 0, "GPU validation errors: " + errors.join("\n"));
    return {
      passed: true,
      normal: true,
      empty: true,
      abortRetry: true,
      submittedObserverFailure: true,
      topologyReuse: true,
      resize: true,
      deadlineWhileEncoding: true,
      frozenLateCallback: true,
      boundedRetirement: true,
      actualRendererRecovery: true,
      offBytes: 0,
      scope: "Actual Renderer/command lifecycle correctness; no whole-renderer performance claim"
    };
  } finally {
    if (renderer.device) {
      await renderer.device.queue.onSubmittedWorkDone();
    }
    if (replacement) {
      await replacement.device.queue.onSubmittedWorkDone();
      replacement.destroy();
    }
    scratch?.destroy();
    renderer.destroy();
  }
}
