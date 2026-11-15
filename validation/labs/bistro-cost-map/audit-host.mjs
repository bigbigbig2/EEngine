import { roadTrajectory } from "./road-trajectory.mjs";
import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";
import { FirstPersonControls } from "../../../engine/src/camera/FirstPersonControls.ts";
import { prepareSurfaceAudit } from "./surface-audit.mjs";
import { SssrRuntime } from "../../../engine/src/render/reflections/SssrRuntime.ts";
import { geometryProductGpuBudgetEvidence } from "../../../engine/src/gpu/GeometryProductGpuBudget.ts";
import { DEMO_CAPTURE_BUDGET } from "../../../examples/shared/devtools-host.ts";
import { BPP_CENSUS_PROFILE } from "./bpp-census.mjs";

const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
export async function installAudit() {
  const host = window.rendererDevTools,
    renderer = host.inspectRenderer(),
    runtime = renderer.devtools;
  const scene = renderer.defaultView.scene,
    camera = renderer.defaultView.camera;
  let active = null,
    command = null,
    input = null,
    census = null,
    trajectory = null,
    paused = false;
  const restores = [],
    pending = new Set();
  let disposed = false;
  let savedTrajectory = null;
  let trajectoryStep = 0;
  let sssrLobe = 0,
    sssrOccurrences = {};
  function hook(owner, name, wrap) {
    const original = owner[name];
    owner[name] = wrap(original);
    restores.push(() => (owner[name] = original));
  }
  if (new URLSearchParams(location.search).has("bppCensus")) {
    const gpuError = (event) => console.error("B++ uncaptured validation: " + event.error.message);
    renderer.device.addEventListener("uncapturederror", gpuError);
    restores.push(() => renderer.device.removeEventListener("uncapturederror", gpuError));
    hook(
      renderer.device.queue,
      "submit",
      (original) =>
        function (...args) {
          renderer.device.pushErrorScope("validation");
          const result = original.apply(this, args);
          void renderer.device.popErrorScope().then((error) => {
            if (error) console.error("B++ submit validation: " + error.message);
          });
          return result;
        }
    );
    hook(
      renderer.device,
      "createCommandEncoder",
      (original) =>
        function (...args) {
          const encoder = original.apply(this, args);
          const finish = encoder.finish.bind(encoder);
          encoder.finish = (...finishArgs) => {
            renderer.device.pushErrorScope("validation");
            const buffer = finish(...finishArgs);
            void renderer.device.popErrorScope().then((error) => {
              if (error) console.error("B++ command finish validation: " + error.message);
            });
            return buffer;
          };
          return encoder;
        }
    );
  }
  const stamp = () => ({
    frame: renderer.frame_count,
    cameraRevision: renderer._defaultViewState.cameraRevision,
    key: command?.diagnostics?.frame ? { ...command.diagnostics.frame } : null
  });
  let controlsMs = 0;
  hook(
    FirstPersonControls.prototype,
    "update",
    (original) =>
      function (...args) {
        if (!active) return original.apply(this, args);
        const start = performance.now();
        try {
          return original.apply(this, args);
        } finally {
          controlsMs += performance.now() - start;
        }
      }
  );
  hook(
    renderer,
    "render",
    (original) =>
      function (...args) {
        if (paused) return false;
        const trajectoryAt = performance.now();
        const trajectoryPose = trajectory?.(trajectoryStep);
        if (trajectoryPose) host.setCamera(trajectoryPose.position, trajectoryPose.target, false);
        const trajectoryCpuMs = trajectoryPose ? performance.now() - trajectoryAt : 0;
        if (!active) return original.apply(this, args);
        if (active.attempts.length >= 200000) throw Error("Host attempt capacity exceeded");
        command = null;
        const start = performance.now(),
          before = renderer.frame_count;
        const pose = {
          position: [camera.position.x, camera.position.y, camera.position.z],
          forward: [camera.forward.x, camera.forward.y, camera.forward.z]
        };
        try {
          return original.apply(this, args);
        } finally {
          if (trajectory && renderer.frame_count > before) trajectoryStep++;
          active.attempts.push({
            at: start,
            end: performance.now(),
            controlsMs,
            trajectoryCpuMs,
            trajectorySample: trajectoryPose
              ? {
                  step: trajectoryPose.step ?? trajectoryStep,
                  phase: trajectoryPose.phase ?? null,
                  distance: trajectoryPose.distance ?? null,
                  cycle: trajectoryPose.cycle ?? null
                }
              : null,
            before,
            after: renderer.frame_count,
            ...stamp(),
            deferral: renderer.frame_count === before ? renderer._lastFrameDeferral : null,
            pose
          });
          controlsMs = 0;
        }
      }
  );
  hook(
    renderer._frameCoordinator,
    "beginFrame",
    (original) =>
      function (...args) {
        const f = original.apply(this, args);
        command = f.command;
        return f;
      }
  );
  hook(
    renderer._frameCoordinator,
    "submitFrame",
    (original) =>
      function (frame) {
        if (!active) return original.call(this, frame);
        const window = active,
          start = performance.now(),
          key = frame.command.diagnostics?.frame;
        const result = original.call(this, frame),
          c = frame.command;
        const row = {
          at: c.submittedAtMs,
          callBegin: start,
          returned: performance.now(),
          frame: frame.frameIndex,
          key: key ? { ...key } : null,
          finishCpuMs: c.finishCpuMs,
          submitCpuMs: c.submitCpuMs,
          completionAt: null
        };
        window.submits.push(row);
        const completion = c.gpuDone.then(
          () => {
            row.completionAt = performance.now();
          },
          (e) => window.errors.push(String(e))
        );
        pending.add(completion);
        void completion.finally(() => pending.delete(completion));
        return result;
      }
  );
  const surface = renderer._defaultViewState.surface;
  hook(
    surface,
    "prepareFrameNow",
    (original) =>
      function (frame, ...args) {
        input = frame;
        if (!active) return original.call(this, frame, ...args);
        const start = performance.now();
        try {
          return original.call(this, frame, ...args);
        } finally {
          active.preparations.push({ at: start, ms: performance.now() - start, ...stamp() });
        }
      }
  );
  hook(
    surface,
    "encode",
    (original) =>
      function (...args) {
        const result = original.apply(this, args);
        if (active?.kind === "workload" && command && input) census.encode(command, input);
        return result;
      }
  );
  for (const name of ["dispatch", "dispatchCommon"]) {
    hook(
      SssrRuntime.prototype,
      name,
      (original) =>
        function (...args) {
          const result = original.apply(this, args);
          if (active && (active.kind === "capture" || active.kind === "workload")) {
            const stage = args[1],
              scopeId = name === "dispatch" ? 184 : 185;
            // mip0 now borrows final depth; the retired depthCopy entry is
            // never dispatched. Reset at the real once-per-frame producer.
            if (stage === "workPrepare") {
              sssrLobe = 0;
              sssrOccurrences = { 184: 0, 185: 0 };
            }
            const occurrence = sssrOccurrences[scopeId]++;
            active.dispatches.push({
              frame: renderer.frame_count,
              key: command?.diagnostics?.frame ? { ...command.diagnostics.frame } : null,
              scopeId,
              occurrence,
              stage,
              lobe: sssrLobe,
              groups:
                name === "dispatch"
                  ? [Math.ceil(args[3] / (args[5] ?? 8)), Math.ceil(args[4] / (args[5] ?? 8)), 1]
                  : args[6]
                    ? null
                    : [args[4], args[5], 1]
            });
            if (stage === "intersect" || stage === "intersectAir" || stage === "intersectCloud") {
              if (active.kind === "workload" && census)
                census.copySssr(
                  args[0],
                  args[3].find(([binding]) => binding === 1)[1].buffer,
                  args[6],
                  sssrLobe
                );
            }
            if (stage === "spatial") sssrLobe++;
          }
          return result;
        }
    );
  }
  const observer = new PerformanceObserver((list) => {
    if (active) for (const item of list.getEntries()) active.longtasks.push(item.toJSON());
  });
  observer.observe({ type: "longtask", buffered: false });
  let rafId;
  function tick(now) {
    if (active) active.raf.push(now);
    rafId = requestAnimationFrame(tick);
  }
  rafId = requestAnimationFrame(tick);
  const detail = () => ({
    report: host.report(),
    temporal: host.temporal(),
    admission: renderer.frameSubmissionEvidence(),
    pipelines: renderer.pipelinePreparationEvidence(),
    resources: host.resources(),
    retention: host.retention()
  });
  function conditions() {
    const report = host.report();
    return {
      url: location.href,
      report,
      admission: renderer.frameSubmissionEvidence(),
      resolution: renderer.resolutionEvidence(),
      cone: {
        enabled: false,
        source: "ViewGeometryExecution.beginFrame omits coneEnabled; GeometryViewUniform defaults false"
      },
      hzbRecovery: renderer.packed_visibility_current_hzb_late_recheck_enabled,
      screen: {
        width: screen.width,
        height: screen.height,
        dpr: devicePixelRatio,
        visibility: document.visibilityState
      },
      features: [...renderer.device.features],
      limits: Object.fromEntries(
        Object.keys(Object.getPrototypeOf(renderer.device.limits))
          .filter((k) => typeof renderer.device.limits[k] === "number")
          .map((k) => [k, renderer.device.limits[k]])
      ),
      graph: renderer.mainFrameGraphEvidence(),
      pipeline: renderer.pipelinePreparationEvidence(),
      bppCensusProfile: BPP_CENSUS_PROFILE,
      materialQuality: renderer.graphics.materialQuality
    };
  }
  async function settle(minimum = 120) {
    runtime.setMode("off");
    paused = false;
    const start = renderer.frame_count,
      deadline = performance.now() + 180000;
    let prior = "",
      stable = 0;
    while (stable < 8 || renderer.frame_count - start < minimum) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const s = host.report();
      if (s.failure) throw Error(JSON.stringify(s.failure));
      const key = JSON.stringify([
        s.geometryPages,
        s.texture?.uploadBytes,
        s.texture?.virtual?.uploadBytes,
        s.streaming?.scheduler.pending,
        s.streaming?.scheduler.inFlightBytes
      ]);
      const ready =
        s.load.fullGeometrySettled &&
        !s.texture.pendingTextureCount &&
        (!s.texture.virtual?.sources || s.texture.virtual.complete) &&
        renderer.pipelinePreparationEvidence().active === 0;
      stable = ready && key === prior ? stable + 1 : 0;
      prior = key;
      if (performance.now() > deadline)
        throw Error("Default view failed to settle: " + JSON.stringify({ ready, stable, report: s }));
    }
    return { submitted: renderer.frame_count - start, conditions: conditions() };
  }
  async function run({
    name,
    kind = "normal",
    duration = 12000,
    frames = 128,
    motion = null,
    continueMotion = false,
    cameraLabel = "original frameScene"
  }) {
    if (active) throw Error("An audit window is already open");
    if (kind === "workload" && !census) census = await prepareSurfaceAudit(renderer);
    trajectory = continueMotion ? savedTrajectory : motion ? makeTrajectory(motion, 0, camera) : null;
    if (!continueMotion) trajectoryStep = 0;
    savedTrajectory = trajectory;
    if (kind === "live") host.select({ enabled: true, timestampEveryAttempts: 1 });
    else if (kind === "capture" || kind === "workload") {
      let profileId = prepareRendererProfile(runtime, {
        mode: "capture",
        commandSpan: true,
        timestampEveryAttempts: 1,
        geometryHeaders: kind === "workload",
        vsmHeaders: kind === "workload",
        visibilityCounters: kind === "workload",
        producerGroups:
          kind === "workload"
            ? [
                "work",
                "surface-audit",
                ...(new URLSearchParams(location.search).has("bppCensus") ? ["bpp-census"] : [])
              ]
            : []
      });
      if (kind === "workload") {
        const base = runtime.profile(profileId),
          id = profileId + "-census";
        if (!runtime.profile(id))
          runtime.registerProfile(
            { ...base, id, maxReadbackBytesPerSample: base.maxReadbackBytesPerSample + census.bytes },
            runtime.catalog.metrics
              .map((metric, index) => ({
                metric: index,
                capability: "supported",
                everyAttempts: 1,
                reason: null
              }))
              .filter((s) => base.groups.includes(runtime.catalog.metrics[s.metric].group))
          );
        profileId = id;
      }
      const capacity = runtime.capacities;
      runtime.startCapture({
        profileId,
        warmupSuccessfulFrames: 0,
        conditions: {
          scene: "Full cooked Bistro release",
          camera: motion ? (typeof motion === "string" ? motion : JSON.stringify(motion)) : cameraLabel,
          residency: "settled before static windows; see before/after",
          thermal: "external nvidia-smi"
        },
        limits: {
          maxFrames: frames,
          // capacities.budgetBytes describes resident Store allocation, not the
          // configured serialization ceiling. Keep the existing 512 MiB cap.
          maxBytes: DEMO_CAPTURE_BUDGET.maxBytes,
          maxSpansPerFrame: capacity.spansPerFrame,
          maxMetricSamplesPerFrame: kind === "workload" ? capacity.metricsPerFrame : 128,
          maxJobs: capacity.maxJobs,
          maxTopologyVersions: capacity.maxTopologies,
          prepareTimeoutMs: 120000,
          warmupTimeoutMs: 120000,
          maxRecordDurationMs: 120000,
          drainTimeoutMs: 10000
        }
      });
      runtime.capturePrepared();
    } else runtime.setMode("off");
    const before = detail();
    active = {
      name,
      kind,
      started: performance.now(),
      attempts: [],
      submits: [],
      preparations: [],
      dispatches: [],
      raf: [],
      longtasks: [],
      samples: [],
      errors: []
    };
    const window = active;
    let nextSample = window.started;
    while (
      kind === "capture" || kind === "workload"
        ? !["finalized", "partial"].includes(runtime.captureState)
        : performance.now() - window.started < duration
    ) {
      await raf();
      if (performance.now() > nextSample) {
        nextSample = performance.now() + 1000;
        window.samples.push({
          at: performance.now(),
          admission: renderer.frameSubmissionEvidence(),
          geometry: renderer.geometryStreamingEvidence(scene),
          texture: renderer.graphics.texture_residency_if_created?.evidence(),
          temporal: renderer.temporalHistoryEvidence(),
          pipelines: renderer.pipelinePreparationEvidence()
        });
      }
      if (performance.now() - window.started > 150000) throw Error("Audit window timed out");
    }
    window.ended = performance.now();
    active = null;
    trajectory = null;
    await Promise.all([...pending]);
    let canonical = null,
      intervals = null;
    if (kind === "capture" || kind === "workload") {
      canonical = runtime.captureDocument();
      intervals = canonical.frames.map((frame) => {
        const result = gpuFrameIntervals(runtime.catalog, frame);
        return { key: frame.key, ...result, intervals: undefined };
      });
      runtime.releaseCapture();
    } else if (kind === "live") canonical = { frames: host.frames(), retainedOnly: true };
    runtime.setMode("off");
    return { ...window, before, after: detail(), canonical, intervals, conditions: conditions(), motion };
  }
  return {
    conditions,
    settle,
    run,
    setPose(name) {
      const pose = makeTrajectory(name, renderer.frame_count, camera)(renderer.frame_count);
      host.setCamera(pose.position, pose.target, true);
    },
    async control(duration = 12000) {
      runtime.setMode("off");
      const started = performance.now(),
        first = renderer.frame_count,
        before = detail();
      await new Promise((r) => setTimeout(r, duration));
      return {
        kind: "control",
        started,
        ended: performance.now(),
        submitted: renderer.frame_count - first,
        before,
        after: detail(),
        conditions: conditions()
      };
    },
    postRelease() {
      return {
        geometry: geometryProductGpuBudgetEvidence(renderer.device),
        resources: renderer.graphics.resource_accounting.snapshot()
      };
    },
    resize(width, height) {
      renderer.resize(width, height, true);
      camera.aspect = width / height;
      camera.update();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      active = null;
      trajectory = null;
      observer.disconnect();
      cancelAnimationFrame(rafId);
      try {
        await Promise.all([...pending]);
        await census?.destroy();
      } finally {
        for (const restore of restores.reverse()) restore();
      }
    },
    async executionWork() {
      // Cold diagnostic only: pause future frames, await already submitted work,
      // then inspect the last published queue. Never controls current GPU work.
      const wasPaused = paused;
      paused = true;
      let staging;
      try {
        await renderer.device.queue.onSubmittedWorkDone();
        const bins = surface.state?.bins;
        if (!bins?.queue || !input) return { mode: bins?.plan.mode ?? "absent", routes: [] };
        staging = renderer.device.createBuffer({
          size: bins.queue.size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        const encoder = renderer.device.createCommandEncoder({ label: "B++ cold execution inspection" });
        encoder.copyBufferToBuffer(bins.queue, 0, staging, 0, staging.size);
        renderer.device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(staging.getMappedRange());
        const popcount = (value) => {
          let count = 0;
          for (let remaining = value >>> 0; remaining !== 0; remaining = (remaining & (remaining - 1)) >>> 0) count++;
          return count;
        };
        const routes = input.publication.bins.map((bin, index) => {
          const record = index * 8;
          let exactSamples = 0, lowSamples = 0;
          for (let tile = 0; tile < words[record + 1]; tile++) {
            const address = words[record] + tile * 3;
            exactSamples += popcount(words[address + 1]) + popcount(words[address + 2]);
          }
          const low = words[record + 7];
          if (bins.plan.lowRate) {
            for (let tile = 0; tile < words[low + 1]; tile++) {
              lowSamples += popcount(words[words[low] + tile * 2 + 1]);
            }
          }
          return { ...bin, exactSamples, lowSamples,
            exactGroups: words[record + 2] * words[record + 3],
            lowGroups: bins.plan.lowRate ? words[low + 2] * words[low + 3] : 0 };
        });
        staging.unmap();
        return { mode: bins.plan.mode, plan: bins.plan, routes,
          exactSamples: routes.reduce((sum, route) => sum + route.exactSamples, 0),
          lowSamples: routes.reduce((sum, route) => sum + route.lowSamples, 0),
          frame: renderer.frame_count, diagnosticOnly: true };
      } finally {
        staging?.destroy();
        paused = wasPaused;
      }
    },
    surface() {
      return input
        ? {
            bins: input.publication.bins,
            entries: input.publication.entries.map((entry) => ({
              slot: entry.materialSlot,
              program: entry.programIndex,
              bin: entry.executionBin,
              bindingSet: entry.bindingSet,
              inputs: entry.program.inputs,
              textureQueries: entry.program.textureQueries,
              productQueries: entry.program.productQueries,
              inputPointCounts: entry.program.inputPointCounts,
              frequencies: entry.program.frequencies,
              outputs: entry.program.outputs,
              sourceLines: entry.program.source.split("\n").length,
              valueRevision: entry.valueRevision,
              virtualTextures: entry.program.virtualTextures ?? false,
              constants: entry.program.constants,
              recipe: entry.program.recipe
            })),
            plan: surface.state?.bins.plan,
            routes: input.routes.map(({ programIndex, bindingSet, unlit }) => ({
              programIndex,
              bindingSet,
              unlit
            })),
            reflection: renderer._defaultViewState.reflection?.active?.capacity ?? null,
            gi: renderer.surfelGiEvidence(scene)
          }
        : null;
    }
  };
}

function makeTrajectory(name, start, camera) {
  if (typeof name === "object" && name.kind === "road") return roadTrajectory(name, camera);
  const p = [camera.position.x, camera.position.y, camera.position.z],
    f = [camera.forward.x, camera.forward.y, camera.forward.z];
  const distance = Math.hypot(...p),
    target = p.map((v, i) => v + f[i] * distance),
    length = 96;
  return (frame) => {
    const u = Math.min(1, (frame - start) / length),
      angle =
        name === "fast-stop"
          ? Math.PI * Math.min(1, u * 2)
          : name === "rotate"
            ? 0.3 * Math.sin(u * 2 * Math.PI)
            : name === "leave-return"
              ? Math.PI * 2 * u
              : 0;
    const position = p.slice();
    if (name === "near" || name === "far") {
      const scale = name === "near" ? 0.35 : 1.5;
      for (let i = 0; i < 3; i++) position[i] = target[i] + (p[i] - target[i]) * scale;
    }
    if (name === "pan") position[0] += distance * 0.12 * Math.sin(u * 2 * Math.PI);
    const direction = [
      f[0] * Math.cos(angle) - f[2] * Math.sin(angle),
      f[1],
      f[0] * Math.sin(angle) + f[2] * Math.cos(angle)
    ];
    return { position, target: position.map((v, i) => v + direction[i] * distance) };
  };
}
