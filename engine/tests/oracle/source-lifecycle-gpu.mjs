import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { loadModel } from "../../.test-dist/loaders/loadModel.js";
import { createDefaultWebCookWorker } from "../../.test-dist/assets/web-cook/WebCookWorkerFactory.js";
import { modelGlbFixture } from "../helpers/model-glb-fixture.mjs";

function check(value, message) {
  if (!value) throw new Error(message);
}
function contentRetired(evidence) {
  const products = evidence.products;
  return evidence.contents === 0 && evidence.leases === 0 &&
    evidence.sharedGeometryProducts === 0 && evidence.sharedGeometryMetadataBytes === 0 &&
    products?.active === 0 && products.loading === 0 && products.retiring === 0 && products.dormant === 0 &&
    Object.values(products.metadataSections).every((section) => section.usedRecords === 0);
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Real production faults, not a replacement renderer or fake GPU command. */
export async function runSourceLifecycleGpu() {
  const phase = (name) => {
    globalThis.__SOURCE_LIFECYCLE_STAGE__ = name;
    console.info(`source-lifecycle: ${name}`);
  };
  phase("initialize");
  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    ambientOcclusion: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  const scene = new Scene();
  const other = new Scene();
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new StandardMaterial();
  const first = new Mesh(geometry, material);
  const second = new Mesh(geometry, material);
  second.position.x = 2;
  scene.add(first);
  other.add(second);
  const camera = new PerspectiveCamera();
  camera.position.set(0, 1, 5);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  let replacementDevice;
  let snapshot;
  let modelAsset, modelInstance;
  const modelScene = new Scene();
  const errors = [];
  const observe = (device) =>
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  try {
    await renderer.initialize();
    observe(renderer.device);
    renderer.resize(48, 48);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    let latestExecution;
    const prepareGeometry = renderer._visibilityFeature.prepare.bind(renderer._visibilityFeature);
    renderer._visibilityFeature.prepare = (...args) => {
      const result = prepareGeometry(...args);
      latestExecution = result.execution;
      return result;
    };
    await renderer.prepare(scene);
    await renderer.prepare(other);
    phase("initial worlds ready");
    check(
      renderer.sourcePublicationEvidence().admissions === 1,
      "ordinary worlds must share content admission"
    );
    const draw = async (world = scene) => {
      const target = renderer.frame_count + 1;
      for (let attempt = 0; attempt < 1000 && renderer.frame_count < target; attempt++) {
        renderer.render(world, camera);
        await tick();
      }
      check(renderer.frame_count === target, "actual main/shadow production frame must submit");
      await renderer.device.queue.onSubmittedWorkDone();
    };
    await draw();
    phase("initial frame drawn");
    const initialPayload = latestExecution.payload;
    const old = renderer.graphics.render_world.runtime(scene);
    snapshot = new GeometryQueryInstanceSnapshot(
      renderer.device,
      renderer.graphics.gpu_scene,
      old.instanceHandle
    );
    const capture = GPUCommandContext.create(renderer.graphics, "GPUDatabase/read");
    snapshot.encode(capture);
    capture.finish();
    await capture.gpuDone;
    phase("snapshot captured");
    check(snapshot.count === 1, "query captures all and only its own world");

    const addition = new Mesh(geometry, material);
    addition.position.x = -2;
    scene.add(addition);
    const world = renderer.graphics.render_world;
    const stage = world.stagePublication.bind(world);
    world.stagePublication = (...args) => {
      const handle = stage(...args);
      args[5].onBeforeFinish.addOne(() => {
        throw new Error("forced publication abort");
      });
      return handle;
    };
    let rejected = false;
    try {
      phase("inject publication abort");
      await renderer.prepare(scene);
    } catch (error) {
      check(String(error).includes("forced publication abort"), String(error));
      rejected = true;
    } finally {
      world.stagePublication = stage;
    }
    check(rejected, "fault injection must execute");
    phase("publication abort");
    check(
      world.runtime(scene) === old && old.instanceCount === 1,
      "failed candidate must preserve the old complete world"
    );
    check(
      renderer.graphics.gpu_scene.evidence().pendingMutation === null,
      "abort must release mutation admission"
    );
    await draw();
    await renderer.prepare(scene);
    phase("publication retry");
    check(world.runtime(scene).instanceCount === 2, "retry must publish the complete structural transaction");
    await draw();
    check(latestExecution.payload === initialPayload,
      "a compatible structural publication must reuse its one View index allocation after old frame fences");

    await draw(); // Settle newborn motion before isolating one authored edit.
    const coordinator = renderer._frameCoordinator;
    const begin = coordinator.beginFrame.bind(coordinator);
    coordinator.beginFrame = (...args) => {
      const frame = begin(...args);
      frame.command.onBeforeFinish.addOne(() => {
        throw new Error("forced frame abort");
      });
      return frame;
    };
    first.position.x = 0.25;
    const before = renderer.frame_count;
    try {
      renderer.render(scene, camera);
      throw new Error("frame abort did not throw");
    } catch (error) {
      check(String(error).includes("forced frame abort"), String(error));
    } finally {
      coordinator.beginFrame = begin;
    }
    check(renderer.frame_count === before, "aborted frame cannot advance time/history");
    await draw();
    check(
      renderer.graphics.gpu_scene.evidence().lastPatch.transformCount === 1,
      "retry must retain exactly the dirty field"
    );

    // Withdraw during the real asynchronous native-program barrier. The late
    phase("frame abort retry");
    // candidate may finish preparation but must never resurrect its membership.
    const native = world.prepareNativeMaterials.bind(world);
    let enter, resume;
    const entered = new Promise((resolve) => {
      enter = resolve;
    });
    const delayed = new Promise((resolve) => {
      resume = resolve;
    });
    let wait = true;
    world.prepareNativeMaterials = async (...args) => {
      await native(...args);
      if (wait) {
        wait = false;
        enter();
        await delayed;
      }
    };
    const withdrawn = new Mesh(geometry, material);
    scene.add(withdrawn);
    const preparing = renderer.prepare(scene);
    await entered;
    phase("native barrier entered");
    const committed = world.runtime(scene);
    const framesBeforePreparation = renderer.frame_count;
    await draw();
    await draw();
    check(
      renderer.frame_count >= framesBeforePreparation + 2,
      "committed frames must continue while the new native publication is awaiting readiness"
    );
    check(
      world.runtime(scene) === committed && committed.instanceCount === 2,
      "in-flight candidate must not expose its third instance to old-world readers"
    );
    scene.remove(withdrawn);
    resume();
    await preparing;
    phase("late withdrawal completed");
    world.prepareNativeMaterials = native;
    check(world.runtime(scene).instanceCount === 2, "withdrawal must prevent late resurrection");
    await draw();
    snapshot.destroy();
    snapshot = undefined;

    let beginWithdrawal, resumeWithdrawal;
    const withdrawalEntered = new Promise((resolve) => {
      beginWithdrawal = resolve;
    });
    const withdrawalBarrier = new Promise((resolve) => {
      resumeWithdrawal = resolve;
    });
    world.prepareNativeMaterials = async (...args) => {
      await native(...args);
      beginWithdrawal();
      await withdrawalBarrier;
    };
    const pendingMesh = new Mesh(geometry, material);
    scene.add(pendingMesh);
    const pendingPublication = renderer.prepare(scene);
    await withdrawalEntered;
    phase("release barrier entered");
    const unloading = renderer.releaseScene(scene);
    resumeWithdrawal();
    let withdrawnError;
    try {
      await pendingPublication;
    } catch (error) {
      withdrawnError = error;
    }
    check(String(withdrawnError).includes("withdrawn"), "Scene release must reject its late candidate");
    await unloading;
    phase("release during preparation completed");
    check(
      world.runtime(scene) === null && renderer.scenePreparation(scene).status === "absent",
      "release during encoding cannot overlap mutations or resurrect a world"
    );
    scene.remove(pendingMesh);
    world.prepareNativeMaterials = native;
    await renderer.prepare(scene);
    await draw();

    const facade = renderer;
    const available = renderer.onFrameAvailable;
    const epoch = renderer.deviceEpoch;
    const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
    check(adapter, "replacement adapter");
    const oldDevice = renderer.device;
    const features = [...oldDevice.features];
    const limits = Object.fromEntries(
      [
        "maxStorageBuffersPerShaderStage",
        "maxStorageBufferBindingSize",
        "maxBufferSize",
        "maxStorageTexturesPerShaderStage",
        "maxSampledTexturesPerShaderStage"
      ].map((name) => [name, oldDevice.limits[name]])
    );
    oldDevice.destroy();
    await oldDevice.lost;
    phase("device lost");
    scene.remove(addition);
    replacementDevice = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: limits });
    observe(replacementDevice);
    const recovered = await renderer.recoverAfterDeviceLoss({ adapter, device: replacementDevice });
    phase("device recovered");
    check(
      recovered === facade && renderer.onFrameAvailable === available,
      "recovery must preserve the application facade and wake signal"
    );
    check(
      renderer.deviceEpoch === epoch + 1 && renderer.device === replacementDevice,
      "recovery must replace the device epoch"
    );
    check(
      renderer.graphics.render_world.runtime(scene).instanceCount === 1,
      "recovery replays current CPU membership, not a stale GPU checkpoint"
    );
    check(
      renderer.graphics.render_world.runtime(other).instanceCount === 1,
      "other worlds must recover independently"
    );
    check(
      renderer.sourcePublicationEvidence().admissions === 1,
      "device recovery must admit shared content once"
    );
    await draw();
    await draw(other);
    await renderer.releaseScene(scene);
    check(
      renderer.sourcePublicationEvidence().contents === 1,
      "one world's withdrawal cannot cancel another world's content"
    );
    await renderer.releaseScene(other);
    phase("shared worlds released");
    check(
      contentRetired(renderer.sourcePublicationEvidence()),
      "the last world lease must fence and retire all content ranges; reusable empty tables belong to the device"
    );
    modelAsset = await loadModel(modelGlbFixture().blob, {
      createWorker: () =>
        createDefaultWebCookWorker({
          maxCanonicalInputBytes: 4 * 1024 * 1024,
          maxDecodedProductBytes: 4 * 1024 * 1024,
          createWorker: () =>
            new Worker(
              new URL("../../.test-dist/assets/web-cook/WebCookWorkerEntrypoint.js", import.meta.url),
              { type: "module" }
            )
        })
    });
    modelInstance = modelAsset.instantiate();
    phase("GLB loaded");
    modelScene.add(modelInstance);
    await renderer.prepare(modelScene);
    await modelAsset.whenContentReady();
    await renderer.prepare(modelScene);
    check(
      renderer.graphics.render_world.runtime(modelScene).instanceCount === 2,
      "actual GLB Worker content must publish both authored instanced primitives"
    );
    check(
      modelInstance.children.length === 0 && modelInstance.nodeHandleCount === 0,
      "GPU publication must not expand the compact model into proxy Nodes"
    );
    camera.position.set(11.5, 1, 5);
    camera.lookAt({ x: 11.5, y: 1, z: 0 });
    await draw(modelScene);
    await draw(modelScene);
    await renderer.releaseScene(modelScene);
    modelScene.remove(modelInstance);
    modelInstance.dispose();
    modelInstance = undefined;
    modelAsset.release();
    await modelAsset.released;
    phase("GLB released");
    modelAsset = undefined;
    check(
      contentRetired(renderer.sourcePublicationEvidence()),
      "GLB model unload must retire all content references and metadata ranges"
    );
    check(errors.length === 0, errors.join("\n"));
    const finalDevice = renderer.device;
    renderer.destroy();
    const finalGeometryBudget = geometryProductGpuBudgetEvidence(finalDevice);
    check(finalGeometryBudget.totalBytes === 0 && finalGeometryBudget.allocations === 0 &&
      finalGeometryBudget.metadataAllocations === 0,
    "the last device owner must release payload/descriptor and metadata capacity after every scene/query reader retires");
    return {
      pass: true,
      forcedPublicationAbort: true,
      forcedFrameAbort: true,
      committedFramesDuringPreparation: true,
      lateWithdrawal: true,
      releaseDuringPreparation: true,
      worldQueryIsolation: true,
      sameFacadeRecovery: true,
      sharedRecoveryAdmissions: 1,
      compactGlbWorkerPublication: true,
      publicationScratchReused: true,
      finalDeviceGeometryBytes: finalGeometryBudget.totalBytes
    };
  } finally {
    phase("cleanup");
    snapshot?.destroy();
    renderer.destroy();
    if (modelInstance) {
      modelScene.remove(modelInstance);
      modelInstance.dispose();
    }
    modelAsset?.release();
    if (modelAsset) await modelAsset.released;
    replacementDevice?.destroy();
  }
}
