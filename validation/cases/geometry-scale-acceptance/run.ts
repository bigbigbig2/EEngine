import { validationImageKernels } from "../../harness/image-kernels.ts";
import {
  AUTHORED_SOURCE,
  loadAuthoredOfflineScene,
  type AuthoredOfflineScene
} from "../../src/authored-offline-scene.ts";
import { captureRendererFrames, VALIDATION_DEVTOOLS_BUDGET } from "../../src/devtools-capture.ts";
import { Renderer, Scene, PerspectiveCamera, PointLight, SpotLight } from "../../../engine/src/index.ts";
import { decodeFloat16 } from "../../../engine/src/core/Float16.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import type { NativeSurface, NativeSurfaceFrame } from "../../../engine/src/render/surface/NativeSurface.ts";
import type {
  LocalLightWorkGenerator,
  LocalLightWorkFrame
} from "../../../engine/src/render/lighting/LocalLightWorkGenerator.ts";
import type { GPULightCollection } from "../../../engine/src/gpu/LightDatabase.ts";
import { createValidationController, attachGpuErrorCollection } from "../../harness/browser.ts";

export async function runAuthoredScaleAcceptance(lighting = false) {
  const MiB = 1024 * 1024;
  const frozen = AUTHORED_SOURCE;
  const canvas = document.querySelector<HTMLCanvasElement>("#output")!;
  const status = document.querySelector<HTMLPreElement>("#status")!;
  let renderer: Renderer | undefined;
  let handles: AuthoredOfflineScene | undefined;
  let errors: ReturnType<typeof attachGpuErrorCollection> | undefined;
  let disposed = false;
  let intentionalLoss = false;
  let recovered = false;
  let releaseRecoveredScene: (() => Promise<void>) | undefined;
  const controller = createValidationController(
    {
      caseId: lighting ? "lighting-acceptance" : "geometry-scale-acceptance",
      workloadId: lighting ? "lighting-acceptance-v1" : "geometry-scale-acceptance-v1"
    },
    dispose
  );
  function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
  }
  function distribution(values: readonly number[]) {
    check(values.length > 0 && values.every(Number.isFinite), "Missing finite cost measurements");
    const sorted = [...values].sort((a, b) => a - b);
    return {
      count: sorted.length,
      p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
      p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
      max: sorted.at(-1)
    };
  }
  async function dispose() {
    if (!disposed) {
      if (recovered) {
        await releaseRecoveredScene?.();
        const released = geometryProductGpuBudgetEvidence(renderer!.device);
        check(
          released.totalBytes === 0 && released.allocations === 0 && released.metadataAllocations === 0,
          "Recovered Scene unload retained Product GPU ownership before Renderer destruction"
        );
        controller.addEvidence("releasedSceneProductCapacity", released);
        await releaseRecoveredScene?.(); // Repeat unload must be safe.
      } else await releaseRecoveredScene?.();
      errors?.remove();
      intentionalLoss = true;
      if (lighting && renderer) await renderer.device.queue.onSubmittedWorkDone();
      renderer?.destroy();
      if (lighting && renderer) {
        const ownerBytes =
          renderer.graphics.resource_accounting.snapshot().owners.LocalLightWork?.buffer ?? 0;
        check(ownerBytes === 0, "Lighting owner retained allocations after fenced teardown");
        controller.addEvidence("releasedLightingBytes", ownerBytes);
      }
      await handles?.dispose();
      disposed = true;
    }
    return { disposed, offline: handles?.manifest ?? null };
  }
  return run();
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
      releaseRecoveredScene = () => renderer!.releaseScene(scene);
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
      if (lighting) {
        const lights = [];
        for (let index = 0; index < 32; index++) {
          const light = index % 2 ? new SpotLight() : new PointLight();
          light.position.set(-6 + (index % 8) * (12 / 7), 1 + Math.floor(index / 8) * 2.5, 3);
          light.distance = 4;
          light.radius = 0.1;
          light.intensity = 2;
          if (light instanceof SpotLight) {
            light.angle = Math.PI / 3;
            light.penumbra = 0.25;
            light.setDirection([0, 0, -1]);
          }
          scene.add(light);
          lights.push({
            type: index % 2 ? "spot" : "point",
            position: [light.position.x, light.position.y, light.position.z],
            distance: light.distance,
            radius: light.radius,
            intensity: light.intensity
          });
        }
        controller.addEvidence("lightingWorkload", {
          seed: 3303,
          lights,
          threshold: "NONE/SPARSE; automatic nonzero DIRECT disabled"
        });
      }
      const productCount = renderer.sourcePublicationEvidence()!.products!.active;
      controller.addEvidence("publication", {
        route: "native-offline",
        settledMs: performance.now() - started,
        products: productCount,
        coveredPrimitives: handles.manifest.source.primitives,
        triangles: handles.manifest.sourceTriangles,
        instanceCount: renderer.graphics.render_world.runtime(scene)!.instanceCount,
        runtime: renderer.sourcePublicationEvidence()?.products,
        offline: handles.manifest,
        initialization: handles.initialization
      });
      controller.transition("ready");
      controller.transition("warming");
      let gpu = renderer.device;
      let currentCpu = { publication: 0, prepare: 0, encode: 0 };
      let localLightFrame: LocalLightWorkFrame | undefined;
      let lightHeaderCapture: GPUBuffer | undefined;
      const lightCpu = new Map<number, typeof currentCpu>();
      const hooked = new WeakSet<object>();
      const observeLightingCpu = () => {
        if (!lighting) return;
        const owner = Reflect.get(renderer!, "_localLightWork") as LocalLightWorkGenerator;
        if (!hooked.has(owner)) {
          hooked.add(owner);
          const prepare = owner.prepare.bind(owner);
          owner.prepare = (request) => {
            const begin = performance.now();
            try {
              localLightFrame = prepare(request);
              return localLightFrame;
            } finally {
              currentCpu.prepare += performance.now() - begin;
            }
          };
          const encode = owner.encode.bind(owner);
          owner.encode = (command, frame, inputs) => {
            const begin = performance.now();
            try {
              encode(command, frame, inputs);
            } finally {
              currentCpu.encode += performance.now() - begin;
            }
          };
        }
        const environments = Reflect.get(renderer!, "_environments") as Map<
          Scene,
          { lights: GPULightCollection }
        >;
        const lights = environments.get(scene)?.lights;
        if (lights && !hooked.has(lights)) {
          hooked.add(lights);
          const update = lights.update.bind(lights);
          lights.update = (command, sceneChanged) => {
            const begin = performance.now();
            try {
              return update(command, sceneChanged);
            } finally {
              currentCpu.publication += performance.now() - begin;
            }
          };
        }
      };
      const tick = async () => {
        const first = renderer!.frame_count;
        for (let retry = 0; retry < 300; ++retry) {
          observeLightingCpu();
          currentCpu = { publication: 0, prepare: 0, encode: 0 };
          const before = performance.now();
          renderer!.render(scene, camera, 1 / 60);
          const ms = performance.now() - before;
          await gpu.queue.onSubmittedWorkDone();
          if (renderer!.frame_count !== first) {
            if (lighting) lightCpu.set(first, currentCpu);
            if (first === 0 && !recovered) {
              controller.addEvidence("startup", {
                firstProductionFrameCompletedMs: performance.now() - started,
                policy: "Full authored settlement precedes the first frame; not progressive-load TTFMF"
              });
            }
            return ms;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Complete authored publication never became renderable");
      };
      // Observe the actual producer without replacing any shader/product or
      // consumer. Readback copies only run in separate untimed inspection frames.
      let prepared: NativeSurfaceFrame | undefined;
      let capture: GPUBuffer | undefined;
      let winnerCapture: GPUBuffer | undefined;
      let inspectNext = false;
      const instrumentSurface = () => {
        const surface = (Reflect.get(renderer!, "_defaultViewState") as { surface: NativeSurface }).surface;
        const prepare = surface.prepareFrameNow.bind(surface);
        surface.prepareFrameNow = (frame) => {
          prepared = frame;
          prepare(frame);
        };
        const encode = surface.encode.bind(surface);
        surface.encode = (encoder) => {
          encode(encoder);
          if (!inspectNext) return;
          if (lighting) {
            check(localLightFrame, "Missing real local-light frame");
            lightHeaderCapture = gpu.createBuffer({
              label: "Acceptance/local light admitted",
              size: 4,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
            });
            encoder.copyBufferToBuffer(localLightFrame.data, 24, lightHeaderCapture, 0, 4);
          }
          check(prepared?.output, "Missing actual production HDR");
          const row = Math.ceil((prepared.width * 8) / 256) * 256;
          capture = gpu.createBuffer({
            size: row * prepared.height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          encoder.copyTextureToBuffer({ texture: prepared.output }, { buffer: capture, bytesPerRow: row }, [
            prepared.width,
            prepared.height
          ]);
          const winnerRow = Math.ceil((prepared.width * 4) / 256) * 256;
          winnerCapture = gpu.createBuffer({
            size: winnerRow * prepared.height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          encoder.copyTextureToBuffer(
            { texture: prepared.visibility },
            { buffer: winnerCapture, bytesPerRow: winnerRow },
            [prepared.width, prepared.height]
          );
        };
      };
      instrumentSurface();
      const inspect = async () => {
        inspectNext = true;
        await tick();
        inspectNext = false;
        check(capture && winnerCapture && prepared, "Production HDR/winner capture not encoded");
        await Promise.all([capture.mapAsync(GPUMapMode.READ), winnerCapture.mapAsync(GPUMapMode.READ)]);
        const values = new Uint16Array(capture.getMappedRange());
        const keys = new Uint32Array(winnerCapture.getMappedRange());
        let visible = 0;
        const winnerStride = Math.ceil((prepared.width * 4) / 256) * 64;
        for (let y = 0; y < prepared.height; ++y)
          for (let x = 0; x < prepared.width; ++x) {
            if (keys[y * winnerStride + x] !== 0xffffffff) ++visible;
          }
        let nonzero = 0;
        for (let pixel = 0; pixel < values.length; pixel += 4) {
          const color = [0, 1, 2].map((c) => decodeFloat16(values[pixel + c]!));
          check(color.every(Number.isFinite), "Nonfinite HDR in complete authored scene");
          if (color.some((c) => c > 0)) ++nonzero;
        }
        capture.unmap();
        capture.destroy();
        capture = undefined;
        winnerCapture.unmap();
        winnerCapture.destroy();
        winnerCapture = undefined;
        if (lighting) {
          check(lightHeaderCapture, "Missing local-light header copy");
          await lightHeaderCapture.mapAsync(GPUMapMode.READ);
          check(
            new Uint32Array(lightHeaderCapture.getMappedRange())[0] === 32,
            "Production lighting lost authored local lights"
          );
          lightHeaderCapture.unmap();
          lightHeaderCapture.destroy();
          lightHeaderCapture = undefined;
        }
        check(nonzero > 0 && visible > 0, "Authored scene produced empty HDR/Geometry winners");
        return { nonzero, visible, width: prepared.width, height: prepared.height };
      };
      const records = [];
      controller.transition("sampling");
      for (const [name, distance] of [
        ["near", 10],
        ["far", 35]
      ] as const) {
        camera.position.set(0, 5, distance);
        camera.lookAt({ x: 0, y: 5, z: 0 });
        camera.update();
        const sampleFrames = lighting ? 120 : 48;
        const normalCpu: number[] = [];
        if (lighting) {
          renderer.devtools.setMode("off");
          for (let frame = 0; frame < 30; frame++) await tick();
          for (let frame = 0; frame < sampleFrames; frame++) normalCpu.push(await tick());
        }
        const sampled = await captureRendererFrames(renderer, {
          frames: sampleFrames,
          warmup: 30,
          tick,
          vsmHeaders: true
        });
        const profiles = sampled.capture.frames,
          cpu = sampled.hostSamples,
          costs = sampled.scopeSummaries;
        const scopes = new Map(sampled.capture.catalogs.scopes.map((scope) => [scope.id, scope]));
        check(
          profiles.every(
            (frame) =>
              frame.outcome === "submitted" &&
              frame.timings.some(
                (timing) =>
                  timing.status === "available" &&
                  scopes.get(timing.scopeId)?.owner === "FrameGeometryVertices"
              )
          ),
          "Missing real geometry reconstruction scope"
        );
        check(
          new Set(profiles.map((frame) => frame.context.submissionSerial)).size === sampleFrames,
          "Submitted frame identity repeated"
        );
        records.push({
          name,
          cpuEncodeMs: distribution(cpu),
          cpuRenderSamplesMs: cpu,
          normalCpuMs: lighting ? distribution(normalCpu) : null,
          normalCpuSamplesMs: normalCpu,
          lightingCpuMs: lighting
            ? Object.fromEntries(
                ["publication", "prepare", "encode"].map((key) => [
                  key,
                  distribution(
                    profiles.map(
                      (p) => lightCpu.get(p.context.rendererFrameIndex)![key as keyof typeof currentCpu]
                    )
                  )
                ])
              )
            : null,
          nativeScopeSumMs: distribution(
            costs.map((c) => {
              check(c.scopeSumMs !== null, "No native scope duration sum");
              return c.scopeSumMs;
            })
          ),
          capture: sampled.capture,
          output: await inspect(),
          memory: renderer.memoryEvidence(),
          productCapacity: geometryProductGpuBudgetEvidence(gpu),
          resourceLedger: renderer.graphics.resource_accounting.snapshot(),
          runtime: renderer.sourcePublicationEvidence()?.products,
          streaming: renderer.geometryStreamingEvidence(scene)
        });
        controller.addEvidence("scale", records);
      }
      // Fast motion/cut and extent changes use the same complete publication.
      for (let frame = 0; frame < 20; ++frame) {
        camera.position.set(Math.sin(frame * 0.3) * 8, 5, 12);
        camera.lookAt({ x: 0, y: 5, z: 0 });
        camera.update();
        await tick();
      }
      canvas.width = 1280;
      canvas.height = 720;
      renderer.resize(1280, 720);
      await inspect();
      canvas.width = 1920;
      canvas.height = 1080;
      renderer.resize(1920, 1080);
      await inspect();
      controller.addEvidence("finalMemory", renderer.memoryEvidence());
      controller.addEvidence("finalProductCapacity", geometryProductGpuBudgetEvidence(gpu));
      check(renderer.geometryStreamingError() === null, "Authored streaming failed");
      const beforeRecovery = renderer.geometryStreamingEvidence(scene);
      check(beforeRecovery?.products.length === productCount, "Incomplete pre-loss Product registration");
      await gpu.queue.onSubmittedWorkDone();
      intentionalLoss = true;
      const oldDevice = gpu;
      gpu.destroy();
      await errors.lost;
      errors.remove();
      renderer = await renderer.recoverAfterDeviceLoss();
      recovered = true;
      const oldCapacity = geometryProductGpuBudgetEvidence(oldDevice);
      check(
        oldCapacity.totalBytes === 0 &&
          oldCapacity.allocations === 0 &&
          oldCapacity.metadataAllocations === 0,
        "Lost device retained authored Product GPU ownership after recovery"
      );
      controller.addEvidence("releasedOldEpochProductCapacity", oldCapacity);
      gpu = renderer.device;
      intentionalLoss = false;
      errors = attachGpuErrorCollection(gpu, controller, () => intentionalLoss);
      instrumentSurface();
      for (let frame = 0; frame < 8; ++frame) await tick();
      const afterRecovery = renderer.geometryStreamingEvidence(scene);
      check(
        Reflect.get(renderer, "deviceEpoch") === 2 &&
          afterRecovery !== null &&
          afterRecovery.products.length === productCount,
        "Device recovery did not replay every authored Product"
      );
      check(
        new Set(afterRecovery.products.map((p) => p.productGeneration)).size === productCount,
        "Recovered Product identities alias generations"
      );
      check(renderer.geometryStreamingError() === null, "Recovered source replay/streaming failed");
      controller.addEvidence("recovery", {
        before: beforeRecovery,
        after: afterRecovery,
        output: await inspect(),
        memory: renderer.memoryEvidence(),
        productCapacity: geometryProductGpuBudgetEvidence(gpu),
        limitation: "Controlled device destruction; not a driver fault"
      });
      controller.transition("draining");
      await gpu.queue.onSubmittedWorkDone();
      controller.addEvidence("cleanup", await dispose());
      const released = geometryProductGpuBudgetEvidence(gpu);
      check(
        released.totalBytes === 0 && released.allocations === 0 && released.metadataAllocations === 0,
        "Authored Product GPU ownership retained after teardown"
      );
      controller.addEvidence("releasedProductCapacity", released);
      controller.pass();
      status.textContent = lighting
        ? "Complete authored Lighting runtime acceptance passed"
        : "Complete authored Geometry runtime acceptance passed";
    } catch (error) {
      controller.addEvidence("failureOwners", {
        runtime: renderer?.sourcePublicationEvidence()?.products ?? null,
        offline: handles?.manifest ?? null,
        memory: renderer?.memoryEvidence() ?? null,
        textures: renderer?.graphics.texture_residency_if_created?.evidence() ?? null,
        productCapacity: renderer ? geometryProductGpuBudgetEvidence(renderer.device) : null
      });
      controller.fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
    }
  }
}
