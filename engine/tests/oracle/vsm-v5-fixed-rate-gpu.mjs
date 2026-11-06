import { reconstructionOracle } from "./vsm-v5-reconstruction.mjs";
import { queryStateOracle } from "./vsm-v5-query-state.mjs";
import { hardwareCompareOracle } from "./vsm-v5-hardware-compare.mjs";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { VsmReceiverDemandPass } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { VsmLowRateShadowPass } from "../../.test-dist/render/vsm/VsmLowRateShadowPass.js";
const check = (v, m) => {
  if (!v) throw new Error(m);
};
export async function runVsmV5GpuOracle(device) {
  const receiver = new VsmReceiverDemandPass(device),
    resolve = new VsmLowRateShadowPass(device);
  try {
    await receiver.preparePipelines();
    await resolve.preparePipelines();
  } finally {
    receiver.destroy();
    resolve.destroy();
  }
  const numeric = await hardwareCompareOracle(device);
  const queryStates = await queryStateOracle(device);
  const reconstruction = await reconstructionOracle(device);
  let renderer = new Renderer({ autoExposure: false, fixedExposure: 1 });
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  // Renderer needs its full admitted capability closure; this independent
  // device owns the real integration frame, not the narrow numeric fixture.
  const features = [
    "core-features-and-limits",
    "indirect-first-instance",
    "texture-formats-tier1",
    "texture-compression-bc",
  ];
  for (const f of ["timestamp-query", "subgroups", "primitive-index"])
    if (adapter.features.has(f)) features.push(f);
  const actual = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: {
      maxStorageBuffersPerShaderStage: 16,
      maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage),
    },
  });
  const errors = [];
  actual.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
  const context = new OffscreenCanvas(65, 49).getContext("webgpu");
  const cases = [];
  try {
    await renderer.initialize({ adapter, device: actual, context });
    renderer.pixel_ratio = 1;
    renderer.resize(65, 49);
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.setAmbientOcclusionSettings({ enabled: false });
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    const scene = new Scene(),
      geometry = new BoxGeometry(),
      material = new StandardMaterial();
    const box = Mesh.from(geometry, material);
    scene.add(box);
    const floor = Mesh.from(geometry, material);
    floor.position.set(0, -1.2, 0);
    floor.scale.set(8, 0.2, 8);
    scene.add(floor);
    const camera = new PerspectiveCamera();
    camera.aspect = 65 / 49;
    camera.near = 0.1;
    camera.far = 100;
    camera.position.set(3, 2, 5);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const mirror = Mesh.from(geometry, material);
    mirror.position.set(-1.4, 0, 0);
    mirror.scale.set(-0.2, 1.5, 0.02);
    scene.add(mirror);
    await renderer.prepare(scene);
    const tick = async () => {
      const start = renderer.frame_count,
        deadline = performance.now() + 60000;
      while (renderer.frame_count === start && performance.now() < deadline) {
        renderer.render(scene, camera);
        await renderer.device.queue.onSubmittedWorkDone();
        if (renderer.frame_count === start) await new Promise((r) => setTimeout(r, 5));
      }
      check(renderer.frame_count > start, "Frame deferred: " + renderer._lastFrameDeferral);
      check(errors.length === 0, errors.join("\n"));
    };
    for (const quality of ["fast", "quality", "fast"]) {
      renderer.setVsmSettings({ quality });
      await tick();
      await tick();
      const dump = renderer._lastFrameGraph.compiled.dump();
      const resolvePass = dump.passes.find(
        (p) => p.name === "VSM/fixed low-rate shadow resolve" && !p.culled,
      );
      check(!!resolvePass === (quality === "fast"), "Wrong fixed profile graph");
      cases.push({ quality, frame: renderer.frame_count, passCount: dump.executablePassOrder.length });
    }
    const surface = renderer._defaultViewState.surface;
    const encode = surface.encode.bind(surface);
    let abortOnce = true;
    surface.encode = (encoder) => {
      encode(encoder);
      if (abortOnce) {
        abortOnce = false;
        throw new Error("VSM V5 deliberate after-consumer abort");
      }
    };
    const beforeAbort = renderer.frame_count;
    const generation = renderer.worldStates.get(scene).generation.currentProjectionEpoch;
    try {
      renderer.render(scene, camera);
      throw new Error("Expected abort");
    } catch (error) {
      check(error.message.includes("VSM V5 deliberate"), error.message);
    }
    check(renderer.frame_count === beforeAbort, "Abort advanced submitted frame");
    check(
      renderer.worldStates.get(scene).generation.currentProjectionEpoch === generation,
      "Abort advanced VSM epoch",
    );
    await tick();
    box.position.x += 0.2;
    await tick();
    await tick();
    renderer.resize(67, 51);
    camera.aspect = 67 / 51;
    camera.update();
    await tick();
    const resized = renderer._lastFrameGraph.compiled.dump();
    check(
      resized.resources.some((r) => r.name === "VSM/low-rate visibility"),
      "Resize lost low-rate product",
    );
    const alternate = new Scene();
    alternate.add(Mesh.from(geometry, material));
    await renderer.prepare(alternate);
    renderer.render(alternate, camera);
    await renderer.device.queue.onSubmittedWorkDone();
    await tick();
    await renderer.releaseScene(alternate);
    const oldDevice = renderer.device;
    oldDevice.destroy();
    await oldDevice.lost;
    const replacementAdapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
    const replacement = await replacementAdapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: {
        maxStorageBuffersPerShaderStage: 16,
        maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage),
      },
    });
    renderer = await renderer.recoverAfterDeviceLoss({ device: replacement, adapter: replacementAdapter });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    await renderer.prepare(scene);
    await tick();
    check(renderer.deviceEpoch === 2, "Device recovery did not rebuild epoch");
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "fast" });
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    renderer.setVsmSettings({ debugView: "low-rate-visibility" });
    await tick();
    await tick();
    renderer.setVsmSettings({ debugView: "none" });
    await tick();
    check(errors.length === 0, "Combined AO/SSR/VSM errors");
    return {
      passed: true,
      assertions: 17,
      cases,
      numeric,
      reconstruction,
      queryStates,
      lifecycle: [
        "after-consumer abort/retry",
        "moving caster",
        "mirrored thin geometry",
        "odd resize",
        "scene replacement",
        "device recovery",
      ],
      errors,
    };
  } finally {
    renderer.destroy();
    if (renderer.device !== actual) renderer.device.destroy();
    actual.destroy();
  }
}
