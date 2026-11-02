import { validationImageKernels } from "../../harness/image-kernels.ts";
import {
  AUTHORED_SOURCE,
  loadAuthoredOfflineScene,
  type AuthoredOfflineScene
} from "../../src/authored-offline-scene.ts";
import { VALIDATION_DEVTOOLS_BUDGET } from "../../src/devtools-capture.ts";
import { Renderer, Scene, PerspectiveCamera } from "../../../engine/src/index.ts";
import { runCpuHostMeasurement } from "./measure.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { createValidationController, attachGpuErrorCollection } from "../../harness/browser.ts";

const MiB = 1024 * 1024;
const frozen = AUTHORED_SOURCE;
const canvas = document.querySelector<HTMLCanvasElement>("#output")!;
const status = document.querySelector<HTMLPreElement>("#status")!;
let renderer: Renderer | undefined;
let handles: AuthoredOfflineScene | undefined;
let releaseScene: (() => Promise<void>) | undefined;
let errors: ReturnType<typeof attachGpuErrorCollection> | undefined;
let disposed = false;
let intentionalLoss = false;
const controller = createValidationController(
  { caseId: "renderer-cpu-host", workloadId: "renderer-cpu-host-v1" },
  dispose
);
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function dispose() {
  if (!disposed) {
    await releaseScene?.();
    await handles?.dispose();
    errors?.remove();
    intentionalLoss = true;
    renderer?.destroy();
    disposed = true;
  }
  return { disposed, offline: handles?.manifest ?? null };
}
void run();
async function run() {
  try {
    controller.transition("negotiating");
    const mounted = await fetch(frozen.url, { headers: { Range: "bytes=0-11" }, cache: "no-store" });
    check(
      mounted.status === 206 &&
        mounted.headers.get("x-source-sha256") === frozen.sha256 &&
        mounted.headers.get("content-range") === `bytes 0-11/${frozen.bytes}`,
      "Frozen source unavailable"
    );
    controller.addEvidence("source", frozen);
    // Historical RGBA capacity/512px policy retired by T4.2; original artifacts retain their identity.
    const geometryCapacityBytes = 384 * MiB;
    controller.addEvidence("geometryCapacityPlan", {
      activationPages: 655,
      activationSlots: 1332,
      activationPhysicalBytes: 349175808,
      activationUploadBytes: 194076588,
      configuredCapacityBytes: geometryCapacityBytes,
      refinementHeadroomBytes: 51 * MiB,
      metadataBytes: 64 * MiB,
      policy:
        "Measured complete activation footprint; existing application configuration, unchanged 512MiB bank ceiling"
    });
    const started = performance.now();
    renderer = new Renderer({
      imageTextureKernels: await validationImageKernels(),
      devtoolsBudget: VALIDATION_DEVTOOLS_BUDGET,
      autoExposure: false,
      fixedExposure: 1,
      requiredFeatures: ["timestamp-query"],
      geometryProducts: {
        residency: {
          requestedProfile: "HighEnd",
          configuredCapacityBytes: geometryCapacityBytes,
          configuredBankBytes: geometryCapacityBytes / 4
        },
        metadataBytes: 64 * MiB
      }
    });
    const context = canvas.getContext("webgpu");
    check(context, "WebGPU canvas unavailable");
    await renderer.initialize({ context });
    renderer.resize(1920, 1080);
    errors = attachGpuErrorCollection(renderer.device, controller, () => intentionalLoss);
    controller.addEvidence("capability", renderer.capabilities);
    const scene = new Scene();
    releaseScene = () => renderer!.releaseScene(scene);
    const camera = new PerspectiveCamera();
    camera.aspect = 1920 / 1080;
    camera.fovDegrees = 60;
    handles = await loadAuthoredOfflineScene(
      renderer,
      scene,
      (phase) => {
        status.textContent = phase;
      },
      geometryCapacityBytes
    );
    controller.addEvidence("publication", {
      route: "native-offline",
      settledMs: performance.now() - started,
      products: renderer.sourcePublicationEvidence()!.products!.active,
      coveredPrimitives: handles.manifest.source.primitives,
      triangles: handles.manifest.sourceTriangles,
      instanceCount: renderer.graphics.render_world.runtime(scene)!.instanceCount,
      runtime: renderer.sourcePublicationEvidence()?.products,
      offline: handles.manifest,
      initialization: handles.initialization
    });
    controller.transition("ready");
    controller.transition("warming");
    const gpu = renderer.device;
    const results = await runCpuHostMeasurement(renderer, camera, scene, controller);
    controller.addEvidence("cpuHost", results);
    controller.transition("draining");
    await gpu.queue.onSubmittedWorkDone();
    controller.addEvidence("cleanup", await dispose());
    const released = geometryProductGpuBudgetEvidence(gpu);
    check(
      released.totalBytes === 0 && released.allocations === 0 && released.metadataAllocations === 0,
      "CPU attribution retained authored Product ownership"
    );
    controller.addEvidence("releasedProductCapacity", released);
    controller.pass();
    status.textContent = "Authored Renderer CPU host attribution passed";
  } catch (error) {
    controller.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
}
