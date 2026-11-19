import { captureRendererFrames, VALIDATION_DEVTOOLS_BUDGET } from "../../src/devtools-capture.ts";
import { Renderer, Scene, PerspectiveCamera } from "../../../engine/src/index.ts";
import { loadAssetRelease, type AssetReleaseScene } from "../../../engine/src/assets.ts";
import { Texture } from "../../../engine/src/texture/Texture.ts";
import { ImageTextureSource } from "../../../engine/src/assets/ImageTextureSource.ts";
import { imageTextureHash } from "../../../engine/src/assets/ImageTextureProduct.ts";
import { cookedAssetPreparation } from "../../../engine/src/assets/codec/CookedAssetPreparation.ts";
import { validationImageKernels } from "../../harness/image-kernels.ts";
import { materialTextureLeaves } from "../../../engine/src/assets/PcMaterialTextures.ts";
import { decodeFloat16 } from "../../../engine/src/core/Float16.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import type { TextureResidencyEvidence } from "../../../engine/src/gpu/TextureResidency.ts";
import { GPU_MATERIAL_VISIBILITY_SAMPLER as S } from "../../../engine/src/gpu/GpuMaterialVisibilityAbi.ts";
import type { NativeSurface, NativeSurfaceFrame } from "../../../engine/src/render/surface/NativeSurface.ts";
import { createValidationController, attachGpuErrorCollection } from "../../harness/browser.ts";

const frozen = {
  url: "/assets/texture-dungeon/dungeon.glb",
  bytes: 7990584,
  sha256: "cac0fc8c16d107e7ac4e69efde89c2cb6ef4bc66c34456a4dd0923218e5aafb1",
  primitives: 798,
  triangles: 72137,
  images: 25
};
const canvas = document.querySelector<HTMLCanvasElement>("#output")!;
const status = document.querySelector<HTMLPreElement>("#status")!;
let renderer: Renderer | undefined;
let scene: Scene | undefined;
let asset: AssetReleaseScene | undefined;
const sources = new Set<ImageTextureSource>();
let errors: ReturnType<typeof attachGpuErrorCollection> | undefined;
const intentionallyDestroyedDevices = new WeakSet<GPUDevice>();
let disposed = false;
const controller = createValidationController(
  {
    caseId: "texture-compression-acceptance",
    workloadId: "texture-compression-acceptance-v1"
  },
  dispose
);
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function distribution(values: number[]) {
  check(values.length > 0 && values.every(Number.isFinite), "Missing finite samples");
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1)
  };
}
async function drained() {
  await renderer!.device.queue.onSubmittedWorkDone();
  await Promise.resolve();
  await Promise.resolve();
}
async function releasePublishedScene() {
  if (asset) for await (const cell of asset.cells()) asset.deactivateCell(cell.key);
  await renderer!.releaseScene(scene!);
  await drained();
}
function zeroTextureOwner(ledger: TextureResidencyEvidence) {
  check(
    ledger.allocatedBytes === 0 &&
      ledger.residentTextureCount === 0 &&
      ledger.retiringTextureCount === 0 &&
      ledger.pendingTextureCount === 0 &&
      ledger.quarantinedTextureCount === 0,
    "Texture owner did not clear after fence"
  );
}
async function dispose() {
  if (!disposed) {
    capture?.destroy();
    winners?.destroy();
    capture = undefined;
    winners = undefined;
    if (renderer && scene) {
      await releasePublishedScene();
      const texture = renderer.graphics.texture_residency.evidence();
      zeroTextureOwner(texture);
      const geometry = geometryProductGpuBudgetEvidence(renderer.device);
      check(
        geometry.totalBytes === 0 && geometry.allocations === 0 && geometry.metadataAllocations === 0,
        "Geometry owner did not clear"
      );
      controller.addEvidence("teardown", { texture, geometry });
      await renderer.releaseScene(scene);
    }
    await asset?.close();
    for (const source of sources) source.close();
    sources.clear();
    errors?.remove();
    if (renderer) intentionallyDestroyedDevices.add(renderer.device);
    renderer?.destroy();
    disposed = true;
  }
  return { disposed, producer: asset?.evidence() ?? null };
}
function observeDeviceErrors() {
  const device = renderer!.device;
  errors = attachGpuErrorCollection(device, controller, () => intentionallyDestroyedDevices.has(device));
}
const camera = new PerspectiveCamera();
function resetCamera() {
  camera.aspect = 1920 / 1080;
  camera.fovDegrees = 60;
  camera.near = 0.05;
  camera.position.set(10, 7, 12);
  camera.lookAt({ x: 0, y: 3, z: 0 });
  camera.update();
}
async function tick() {
  const first = renderer!.frame_count;
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    const start = performance.now();
    renderer!.render(scene!, camera, 1 / 60);
    const cpuMs = performance.now() - start;
    const wait = performance.now();
    await renderer!.device.queue.onSubmittedWorkDone();
    const completionWaitMs = performance.now() - wait;
    if (renderer!.frame_count !== first) return { cpuMs, completionWaitMs };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Published authored scene never became renderable");
}
let prepared: NativeSurfaceFrame | undefined;
let inspection = false;
let capture: GPUBuffer | undefined;
let winners: GPUBuffer | undefined;
function observeSurface() {
  const surface = (Reflect.get(renderer!, "_defaultViewState") as { surface: NativeSurface }).surface;
  const prepare = surface.prepareFrameNow.bind(surface);
  surface.prepareFrameNow = (frame) => {
    prepared = frame;
    prepare(frame);
  };
  const encode = surface.encode.bind(surface);
  surface.encode = (encoder) => {
    encode(encoder);
    if (!inspection) return;
    check(prepared?.output, "Missing production HDR");
    capture = renderer!.device.createBuffer({
      size: Math.ceil((prepared.width * 8) / 256) * 256 * prepared.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    winners = renderer!.device.createBuffer({
      size: Math.ceil((prepared.width * 4) / 256) * 256 * prepared.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    encoder.copyTextureToBuffer(
      { texture: prepared.output },
      { buffer: capture, bytesPerRow: Math.ceil((prepared.width * 8) / 256) * 256 },
      [prepared.width, prepared.height]
    );
    encoder.copyTextureToBuffer(
      { texture: prepared.visibility },
      { buffer: winners, bytesPerRow: Math.ceil((prepared.width * 4) / 256) * 256 },
      [prepared.width, prepared.height]
    );
  };
}
async function inspect(alignSamplingPhase = false) {
  if (alignSamplingPhase) {
    // XeGTAO and VSM rotate over 64 submitted frames; native temporal jitter
    // divides that period. Cold/warm equality needs the same sampling phase.
    while (renderer!.frame_count % 64 !== 0) await tick();
    renderer!.invalidateTemporalHistory();
    for (let frame = 0; frame < 64; frame++) await tick();
  }
  inspection = true;
  await tick();
  inspection = false;
  check(capture && winners && prepared, "No production capture");
  await Promise.all([capture.mapAsync(GPUMapMode.READ), winners.mapAsync(GPUMapMode.READ)]);
  const colors = new Uint16Array(capture.getMappedRange());
  const keys = new Uint32Array(winners.getMappedRange());
  const colorStride = Math.ceil((prepared.width * 8) / 256) * 128;
  const keyStride = Math.ceil((prepared.width * 4) / 256) * 64;
  let visible = 0,
    nonzero = 0;
  let sum = 0;
  for (let y = 0; y < prepared.height; y++) {
    for (let x = 0; x < prepared.width; x++) {
      if (keys[y * keyStride + x] !== 0xffffffff) visible++;
      for (let c = 0; c < 3; c++) {
        const value = decodeFloat16(colors[y * colorStride + x * 4 + c]!);
        check(Number.isFinite(value), "Nonfinite authored HDR");
        if (value > 0) nonzero++;
        sum += value;
      }
    }
  }
  capture.unmap();
  capture.destroy();
  capture = undefined;
  winners.unmap();
  winners.destroy();
  winners = undefined;
  check(visible > 0 && nonzero > 0, "Empty authored surface");
  return {
    width: prepared.width,
    height: prepared.height,
    visible,
    nonzero,
    hdrSum: sum,
    frameIndex: prepared.frameIndex
  };
}
async function costs() {
  renderer!.devtools.setMode("off");
  for (let i = 0; i < 30; i++) {
    await tick();
  }
  const normal = [];
  for (let i = 0; i < 120; i++) {
    normal.push(await tick());
  }
  const measured = await captureRendererFrames(renderer!, {
    frames: 120,
    warmup: 30,
    tick,
    vsmHeaders: true
  });
  const profiles = measured.capture.frames,
    full = measured.hostSamples;
  check(
    profiles.every((frame) => frame.outcome === "submitted" && frame.context.submissionSerial !== null),
    "Incomplete submitted frame identity"
  );
  check(
    new Set(profiles.map((frame) => frame.context.submissionSerial)).size === 120,
    "Submission identities reused"
  );
  const measuredScopes = measured.scopeSummaries;
  check(
    measuredScopes.every((scope) => scope.scopeSumMs !== null && scope.stageScopeSumMs.surface !== undefined),
    "No native scope/Surface evidence"
  );
  const stages = Object.keys(measuredScopes[0]!.stageScopeSumMs);
  return {
    normalCpuMs: distribution(normal.map((sample) => sample.cpuMs)),
    profilingCpuMs: distribution(full.map((sample) => sample.cpuMs)),
    completionWaitMs: distribution(normal.map((sample) => sample.completionWaitMs)),
    nativeScopeSumMs: distribution(measuredScopes.map((scope) => scope.scopeSumMs!)),
    surfaceScopeSumMs: distribution(measuredScopes.map((scope) => scope.stageScopeSumMs.surface!)),
    stageScopeSumMs: Object.fromEntries(
      stages.map((stage) => [
        stage,
        distribution(measuredScopes.map((scope) => scope.stageScopeSumMs[stage]!))
      ])
    ),
    normalSamples: normal,
    profilingSamples: full,
    capture: measured.capture,
    output: await inspect(true)
  };
}
async function initialize() {
  renderer = new Renderer({
    devtoolsBudget: VALIDATION_DEVTOOLS_BUDGET,
    imageTextureKernels: await validationImageKernels(),
    autoExposure: false,
    fixedExposure: 1,
    requiredFeatures: ["timestamp-query"]
  });
  await renderer.initialize({ context: canvas.getContext("webgpu")! });
  renderer.resize(1920, 1080);
  observeDeviceErrors();
  controller.addEvidence("capability", renderer.capabilities);
  scene = new Scene();
  resetCamera();
  observeSurface();
}
async function load() {
  const start = performance.now();
  const base = new URL("/assets/texture-dungeon/cooked/", location.href);
  asset = await loadAssetRelease(new URL("release.json", base).href);
  const manifest = asset.product;
  check(
    manifest.source.sha256 === frozen.sha256 &&
      manifest.source.images === frozen.images &&
      manifest.source.primitives === frozen.primitives &&
      manifest.sourceTriangles === frozen.triangles,
    "Complete frozen authored scene missing"
  );
  for await (const cell of asset.cells()) await asset.activateCell(cell, scene!);
  const sourceTriangles = manifest.sourceTriangles;
  await renderer!.prepare(scene!);
  const settledMs = performance.now() - start;
  const runtime = renderer!.graphics.render_world.runtime(scene!)!;
  check(
    runtime.instanceCount === frozen.primitives && runtime.materials.length === frozen.images,
    "Incomplete authored material/instance publication"
  );
  const leaves = [...new Set(runtime.materials.flatMap((material) => [...materialTextureLeaves(material)]))];
  const uniqueTextureProducts = new Set(leaves.map((texture) => texture.image_source?.identity)).size;
  check(
    leaves.length === frozen.images &&
      leaves.every(
        (texture) =>
          texture.image_source &&
          texture.image_source.directory.width === 2048 &&
          texture.image_source.directory.height === 2048
      ),
    "Authored texture domain/resolution changed"
  );
  await tick();
  const firstUsefulFrameMs = performance.now() - start;
  const virtual = renderer!.graphics.texture_residency.virtualTextures;
  const qualityDeadline = performance.now() + 180_000;
  let completeFrames = 0;
  while (completeFrames < 3) {
    await tick();
    const state = virtual?.state();
    const refinement = renderer!.sceneRefinementEvidence(scene!);
    controller.addEvidence("qualityProgress", {
      virtual: state ?? null,
      refinement,
      geometry: renderer!.geometryStreamingEvidence(scene!) ?? null
    });
    check(!state?.error, `VT preparation failed: ${state?.error}`);
    check(!refinement?.error, `Geometry refinement failed: ${refinement?.error}`);
    completeFrames =
      (!state || (state.complete && !state.limited)) && refinement?.phase === "view-settled"
        ? completeFrames + 1
        : 0;
    check(performance.now() < qualityDeadline, "Visible VG and VT fine/tail demand did not converge");
  }
  const fullQualityMs = performance.now() - start;
  const full = renderer!.graphics.texture_residency.evidence();
  const uploaded = full.virtual
    ? full.virtual.sources === uniqueTextureProducts &&
      full.virtual.complete &&
      !full.virtual.limited &&
      full.virtual.pinned > 0 &&
      full.virtual.resident >= full.virtual.pinned &&
      full.virtual.uploadBytes > 0 &&
      full.virtual.physicalCopyBytes > 0
    : full.mipUploadCount > 0;
  check(
    full.residentTextureCount === uniqueTextureProducts && full.pendingTextureCount === 0 && uploaded,
    "Complete image publication absent"
  );
  const samplers = runtime.nativeMaterials!.bindings.flatMap((binding) =>
    [
      ...binding.program.source.matchAll(
        /reference, u32\(native_material_constant\(material_base, (\d+)u\)\)/gu
      )
    ].map((match) => binding.program.constants[Number(match[1])]!)
  );
  const virtualRanges = runtime.nativeMaterials!.bindings.flatMap((binding) =>
    [
      ...binding.program.source.matchAll(
        /native_vt_sample\([^;]+?u32\(native_material_constant\(material_base, (\d+)u\)\), u32\(native_material_constant\(material_base, (\d+)u\)\)/gu
      )
    ].map((match) => [
      binding.program.constants[Number(match[1])]!,
      binding.program.constants[Number(match[2])]!
    ])
  );
  check(
    samplers.length + virtualRanges.length >= frozen.images &&
      samplers.every((value) => (value & S.MipMask) >>> S.MipShift === S.FullMipCode),
    "Native full logical mip publication missing"
  );
  check(
    virtualRanges.every(([levels, tail]) => levels === 12 && tail >= 0 && tail < levels),
    "Native VT route omitted authored mip levels or its resident tail"
  );
  return {
    settledMs,
    firstUsefulFrameMs,
    fullQualityMs,
    qualityCompletion: virtual?.evidence() ?? null,
    refinement: renderer!.sceneRefinementEvidence(scene!),
    uniqueTextureProducts,
    products: renderer!.sourcePublicationEvidence()?.products?.active,
    instances: runtime.instanceCount,
    triangles: sourceTriangles,
    authoredTextureCount: leaves.length,
    quality: manifest.evidence,
    full,
    memory: renderer!.memoryEvidence(),
    resourceLedger: renderer!.graphics.resource_accounting.snapshot(),
    geometry: geometryProductGpuBudgetEvidence(renderer!.device),
    preparation: cookedAssetPreparation().evidence(),
    streaming: renderer!.geometryStreamingEvidence(scene!),
    producer: asset.evidence(),
    frames: await costs()
  };
}
async function releaseRun() {
  await releasePublishedScene();
  zeroTextureOwner(renderer!.graphics.texture_residency.evidence());
  const geometry = geometryProductGpuBudgetEvidence(renderer!.device);
  check(
    geometry.totalBytes === 0 && geometry.allocations === 0 && geometry.metadataAllocations === 0,
    "Run retained Geometry allocations"
  );
  await asset!.close();
  for (const source of sources) source.close();
  sources.clear();
  check(
    cookedAssetPreparation().evidence().credit.used.total === 0,
    "Released scene retained preparation credit"
  );
  errors!.remove();
  intentionallyDestroyedDevices.add(renderer!.device);
  renderer!.destroy();
  renderer = undefined;
  scene = undefined;
  asset = undefined;
}
async function run() {
  try {
    controller.transition("negotiating");
    const response = await fetch(frozen.url);
    const source = await response.arrayBuffer();
    check(
      response.ok &&
        source.byteLength === frozen.bytes &&
        (await imageTextureHash(new Uint8Array(source))) === frozen.sha256,
      "Frozen dungeon source unavailable"
    );
    controller.addEvidence("source", frozen);
    controller.transition("ready");
    controller.transition("warming");
    controller.transition("sampling");
    await initialize();
    const cold = await load();
    controller.addEvidence("cold", cold);
    await releaseRun();
    await initialize();
    const cooked = await load();
    controller.addEvidence("warm", cooked);
    const hdrSumDelta = Math.abs(cooked.frames.output.hdrSum - cold.frames.output.hdrSum);
    const hdrSumTolerance = Math.max(1e-5, Math.abs(cold.frames.output.hdrSum) * 1e-8);
    controller.addEvidence("coldWarmComparison", { hdrSumDelta, hdrSumTolerance });
    check(
      cooked.frames.output.visible === cold.frames.output.visible && hdrSumDelta <= hdrSumTolerance,
      "Cold/warm image publication changed Geometry coverage or HDR"
    );
    for (let i = 0; i < 20; i++) {
      camera.position.set(10 + Math.sin(i * 0.3) * 3, 7, 12);
      camera.lookAt({ x: 0, y: 3, z: 0 });
      camera.update();
      await tick();
    }
    renderer!.resize(1280, 720);
    camera.aspect = 1280 / 720;
    camera.update();
    const resized = await inspect();
    renderer!.resize(1920, 1080);
    resetCamera();
    const restored = await inspect();
    controller.addEvidence("resizeMotion", { motionFrames: 20, resized, restored });
    const oldOwner = renderer!.graphics.texture_residency;
    const oldDevice = renderer!.device;
    await drained();
    intentionallyDestroyedDevices.add(oldDevice);
    oldDevice.destroy();
    check((await errors!.lost).reason === "destroyed", "Unexpected device loss reason");
    errors!.remove();
    renderer = await renderer!.recoverAfterDeviceLoss();
    zeroTextureOwner(oldOwner.evidence());
    const oldGeometry = geometryProductGpuBudgetEvidence(oldDevice);
    check(
      oldGeometry.totalBytes === 0 && oldGeometry.allocations === 0 && oldGeometry.metadataAllocations === 0,
      "Lost epoch retained Geometry"
    );
    observeDeviceErrors();
    observeSurface();
    for (let i = 0; i < 8; i++) await tick();
    check(
      renderer.graphics.texture_residency.evidence().residentTextureCount === cooked.uniqueTextureProducts &&
        renderer.geometryStreamingError() === null &&
        renderer.geometryStreamingEvidence(scene!)?.products.length === cooked.products,
      "Recovery lost authored Products or recooked textures"
    );
    controller.addEvidence("recovery", {
      output: await inspect(),
      texture: renderer.graphics.texture_residency.evidence(),
      oldTexture: oldOwner.evidence(),
      oldGeometry,
      epoch: Reflect.get(renderer, "deviceEpoch"),
      limitation: "Controlled device destruction, not native driver fault"
    });
    controller.addEvidence("readback", {
      matches: true,
      cold: cold.frames.output,
      cooked: cooked.frames.output,
      recovery: "finite/nonempty HDR and Geometry winners"
    });
    controller.transition("draining");
    // Runner screenshots the live recovered output, then calls the real fenced teardown.
    controller.pass();
    status.textContent = "Complete Dungeon image GPU encoding acceptance passed";
  } catch (error) {
    controller.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
}
void run();
