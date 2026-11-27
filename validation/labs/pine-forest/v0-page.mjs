import { Renderer, Scene, PerspectiveCamera } from "../../../engine/src/index.ts";
import { loadAssetRelease } from "../../../engine/src/assets.ts";
import { prepareRendererProfile, readDevToolsFrames } from "../../../engine/src/devtools.ts";
import { exampleImageKernels } from "../../../examples/shared/image-kernels.ts";
import { mat4TransformPoint } from "../../../engine/src/core/math/Mat4.ts";
import { radicalInverse } from "../../../engine/src/render/TemporalJitterController.ts";
import { viewGeometryControlSnapshot, VIEW_GEOMETRY_NODE_CAPACITY } from "../../../engine/src/gpu/ViewGeometryAbi.ts";
import { captureSpecimen, createSpecimenSummary } from "./v0-capture.mjs";

const MiB = 1024 ** 2;
const commandScope = 227;
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const abort = new AbortController();
const progress = { phase: "idle", releaseId: null, errors: [], submitted: 0 };
const check = (condition, message) => { if (!condition) throw new Error(message); };
window.__pineV0 = { run, report: () => progress, cancel: () => abort.abort() };

// 归因诊断：每 5 s 只读汇总已有 evidence（CPU 侧对象，不新增 GPU 回读或提交）。
const pick = (value, keys) => value ? Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]])) : null;
function attributionSnapshot(renderer, source, evidence) {
  const sourceEvidence = source?.evidence?.();
  const prep = sourceEvidence?.sharedPreparation;
  const textures = renderer._graphics?.texture_residency_if_created?.evidence?.();
  const publication = renderer.sourcePublicationEvidence();
  return {
    frameCount: renderer.frame_count,
    scenePublication: { contents: publication.contents, admissions: publication.admissions, leases: publication.leases,
      worlds: publication.worlds.map((w) => pick(w, ["models", "coarseModels", "pendingModels", "preparing", "dirty", "preparation", "error"])) },
    cells: pick(sourceEvidence, ["cells", "loading", "models", "instances", "retiringModels"]),
    prep: prep ? { ...pick(prep, ["activeWorkers", "peakActiveWorkers", "queuedTasks", "inFlightEstimatedBytes", "encodedBytes",
      "ioMs", "busyMs", "ranges", "geometryFetchedBytes", "geometryHttpRanges", "geometryStagedRanges", "geometryLogicalBytes",
      "sessions", "taskCapacityBytes"]), credit: prep.credit, io: prep.io } : null,
    scheduler: evidence.scheduler, residency: evidence.residency, geometryPublication: evidence.publication,
    replacement: evidence.replacement, feedback: evidence.feedback,
    textures: pick(textures, ["residentTextureCount", "pendingTextureCount", "retiringTextureCount", "committedUploadBytes"])
  };
}

function traceRefinement(renderer, scene, source) {
  const refinement = renderer._sceneRefinement.get(scene);
  const streaming = renderer._modelResidency.streaming;
  const trace = { epochs: [], checkpoints: [], lastSample: null };
  progress.trace = trace;
  const begin = refinement.begin.bind(refinement);
  const completed = refinement.completed.bind(refinement);
  refinement.begin = (key, quality, frame) => {
    const before = refinement.minimumFrame;
    const viewChanged = key !== refinement.key;
    begin(key, quality, frame);
    if (refinement.minimumFrame !== before && trace.epochs.length < 256) {
      trace.epochs.push({ frame, viewChanged, quality });
    }
  };
  refinement.completed = (sample, nowMs) => {
    trace.lastSample = { ...sample, minimumFrame: refinement.minimumFrame };
    completed(sample, nowMs);
  };
  let lastCheckpoint = -Infinity;
  return () => {
    const now = performance.now();
    if (now - lastCheckpoint < 5000) return;
    lastCheckpoint = now;
    const evidence = streaming.evidence();
    trace.checkpoints.push({ now, submission: renderer.frameSubmissionEvidence(),
      refinement: refinement.evidence(), readiness: streaming.refinementState(undefined, scene),
      poll: evidence.lastPoll, readback: evidence.readback, shadowReadback: evidence.shadowReadback,
      workStatus: evidence.workStatus, packetOverflow: evidence.packetOverflow,
      attribution: attributionSnapshot(renderer, source, evidence) });
  };
}

// S 线工作证据：只读包装每个 View/光视图 context 已有的工作状态回读环，逐帧记录生产控制头（不新增回读或提交）。
function traceWork(renderer) {
  const streaming = renderer._modelResidency.streaming;
  const records = [];
  const consume = streaming.consumeWorkStatus;
  const wrapped = new WeakSet();
  streaming.consumeWorkStatus = function (context, completedFrame) {
    const ring = context.work;
    if (ring && !wrapped.has(ring)) {
      wrapped.add(ring);
      const poll = ring.poll.bind(ring);
      ring.poll = async (frame) => {
        const statuses = await poll(frame);
        for (const status of statuses) {
          const header = viewGeometryControlSnapshot(status.bytes);
          if (records.length < 16384) records.push({ frameIndex: status.frameIndex, shadow: context.shadow,
            visitedNodes: header.visitedNodes, selectedClusters: header.selectedClusters,
            emittedTriangles: header.emittedTriangles, traversalPeakWave: header.traversalPeakWave,
            traversalDropped: header.traversalDropped, packetDroppedTriangles: header.packetDroppedTriangles,
            status: header.status });
        }
        return statuses;
      };
    }
    return consume.call(this, context, completedFrame);
  };
  const summarizeWindow = (first, last) => {
    const rows = records.filter(({ frameIndex }) => frameIndex >= first && frameIndex <= last);
    const summarize = (shadow) => {
      const own = rows.filter((row) => row.shadow === shadow);
      const visited = own.map(({ visitedNodes }) => visitedNodes).toSorted((a, b) => a - b);
      return { frames: own.length, frameIndices: new Set(own.map(({ frameIndex }) => frameIndex)).size,
        visitedNodesMedian: visited.length ? visited[visited.length >> 1] : null, visitedNodesMax: visited.at(-1) ?? null,
        selectedClustersMedian: own.length ? own.map(({ selectedClusters }) => selectedClusters).toSorted((a, b) => a - b)[own.length >> 1] : null,
        emittedTrianglesMedian: own.length ? own.map(({ emittedTriangles }) => emittedTriangles).toSorted((a, b) => a - b)[own.length >> 1] : null,
        peakWave: Math.max(0, ...own.map(({ traversalPeakWave }) => traversalPeakWave)),
        traversalDropped: own.reduce((sum, { traversalDropped }) => sum + traversalDropped, 0),
        packetDroppedTriangles: own.reduce((sum, { packetDroppedTriangles }) => sum + packetDroppedTriangles, 0),
        failedStatus: own.filter(({ status }) => status !== 0).length };
    };
    const main = summarize(false), shadow = summarize(true);
    return { nodeCapacity: VIEW_GEOMETRY_NODE_CAPACITY, main, shadow,
      withinCapacity: main.frames > 0 && shadow.frames > 0 && main.peakWave < VIEW_GEOMETRY_NODE_CAPACITY &&
        shadow.peakWave < VIEW_GEOMETRY_NODE_CAPACITY && main.traversalDropped + shadow.traversalDropped === 0 &&
        main.packetDroppedTriangles + shadow.packetDroppedTriangles === 0 && main.failedStatus + shadow.failedStatus === 0 };
  };
  // 逐帧原始行（S1c 失效帧前后对照用）。
  summarizeWindow.rows = (first, last) => records.filter(({ frameIndex }) => frameIndex >= first && frameIndex <= last);
  return summarizeWindow;
}

async function run({ protocol, shotId, releaseId, mode }) {
  check(progress.phase === "idle", "Each document accepts only one run");
  const footprint = mode === "footprint-diagnostic";
  const supersample = mode === "footprint-supersample";
  const sseDiagnostic = mode === "sse-diagnostic";
  const shifted = mode === "phase-diagnostic";
  const integratedReference = mode === "integrated-reference";
  // integrated-repeat：Q 线同分辨率 A/A 的第二独立种子，1× 但相位序列与 integrated-control 不重叠。
  const integratedRepeat = mode === "integrated-repeat";
  const integrated = mode === "integrated-control" || integratedRepeat || integratedReference;
  const nativeReference = mode === "native-footprint-reference" || mode === "native-footprint-repeat";
  const matchFootprint = footprint || supersample || integratedReference;
  const shot = protocol.shots[shotId];
  const independentCycles = integrated || nativeReference ? (shot.capture?.integrationCycles ?? 8) : shifted ? 4 : 0;
  check(!(integrated || nativeReference) || [8, 32].includes(independentCycles),
    "Integrated diagnostic requires 8 or 32 complete phase cycles");
  const capacity = mode === "capacity-diagnostic";
  const aligned = mode === "aligned-reference" || footprint || sseDiagnostic;
  const factor = mode === "reference" || aligned || supersample || integratedReference ? 2 : 1;
  const config = { ...protocol.render, width: protocol.render.width * factor, height: protocol.render.height * factor,
    sse: protocol.render.sse * (matchFootprint || sseDiagnostic ? 2 : 1) };
  const quality = mode === "quality" || shifted || integrated || nativeReference || factor === 2 || mode === "composite";
  const packetBudgetBytes = (capacity ? 128 : 64) * MiB;
  progress.sampling = { packetBudgetBytes, sse: config.sse, coverageGradientScale: matchFootprint ? 2 : 1,
    aligned, independentJitterCycles: independentCycles };
  const canvas = document.querySelector("#viewport");
  const scene = new Scene();
  const camera = new PerspectiveCamera({ near: config.near, far: config.far, aspect: config.width / config.height });
  let renderer, source, attachment;
  let checkpoint;
  let finished = false;
  const poseCamera = (pose) => {
    camera.position.set(...pose.eye);
    const [targetX, targetY, targetZ] = pose.target;
    camera.lookAt({ x: targetX, y: targetY, z: targetZ });
    camera.fovDegrees = pose.fov;
    camera.update();
  };
  const ensureHealthy = () => {
    abort.signal.throwIfAborted();
    check(progress.errors.length === 0, progress.errors.join("\n"));
  };
  const submit = async (pose, deadline) => {
    poseCamera(pose);
    const frameIndex = renderer.frame_count;
    for (;;) {
      ensureHealthy();
      check(performance.now() < deadline, `Pose ${pose.index} reached the ${progress.phase} deadline after ${progress.submitted} total submissions`);
      const now = await nextFrame();
      const started = performance.now();
      renderer.render(scene, camera, config.stepSeconds);
      if (renderer.frame_count > frameIndex) {
        progress.submitted = renderer.frame_count;
        return { frameIndex, now, cpuMs: performance.now() - started };
      }
    }
  };
  const settle = async (predicate, timeMs, pose = shot.frames[0]) => {
    const end = performance.now() + timeMs;
    do {
      await submit(pose, end);
      checkpoint?.();
      const refinement = renderer.sceneRefinementEvidence(scene);
      progress.refinement = refinement;
      check(refinement?.phase !== "failed", JSON.stringify(refinement));
      if (predicate(refinement)) return refinement;
    } while (performance.now() < end);
    throw new Error(`Scene not ready: ${progress.phase}`);
  };

  try {
    check(navigator.gpu, "WebGPU is not available on this browser");
    check(devicePixelRatio === config.pixelRatio, `Unexpected browser DPR ${devicePixelRatio}`);
    progress.phase = "initialize";
    const context = canvas.getContext("webgpu");
    check(context, "WebGPU canvas context unavailable");
    renderer = new Renderer({
      imageTextureKernels: await exampleImageKernels(),
      autoExposure: false, fixedExposure: config.exposure, renderScale: config.scale,
      enablePhysicalEnvironment: true, enableVsm: config.vsm,
      ambientOcclusion: { enabled: config.ao }, screenSpaceReflections: { enabled: config.ssr },
      globalIllumination: { enabled: config.gi },
      frameGeometry: { maxBytes: packetBudgetBytes, ownerMaxBytes: 2048 * MiB },
      geometryProducts: { metadataBytes: 256 * MiB, cpuMetadataBytes: 1024 * MiB,
        residency: { requestedProfile: "HighEnd", configuredCapacityBytes: 1024 * MiB,
          configuredBankBytes: 256 * MiB, configuredResidentDescriptorBytes: 128 * MiB,
          initialBankBytes: 128 * MiB, queryCpuBytes: 256 * MiB } }
    });
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (event) => progress.errors.push(event.error.message));
    void renderer.device.lost.then((event) => { if (!finished) progress.errors.push(`Device lost: ${event.message}`); });
    renderer.pixel_ratio = config.pixelRatio;
    renderer.resize(config.width, config.height);
    renderer.fsr3_enabled = config.taa;
    renderer.temporal_jitter_enabled = config.jitter;
    renderer.shadowVisibilityEnabled = config.vsm;
    renderer.bloom_enabled = config.bloom;
    renderer.packed_visibility_sse_threshold = config.sse;
    renderer.packed_visibility_motion_sse_scale = 1;
    const environment = scene.physical_environment;
    environment.setSource("physical");
    environment.setSolarEnabled(true);
    environment.setSun(shot.lightDirection, [1.474, 1.8504, 1.91198]);
    environment.setSkyLuminanceScale(1);
    environment.weather.configure({ enabled: false });
    scene.volumetrics.configureHeight({ enabled: false });

    progress.phase = "load";
    progress.adapter = renderer.adapter_info;
    progress.deviceFeatures = [...renderer.device.features].sort();
    source = await loadAssetRelease(new URL("/__pine-v0/release.json", location.href).href, abort.signal, undefined,
      { geometryMetadataBytes: 1024 * MiB, locatorCacheBytes: 16 * MiB, activePlacementCapacity: 2_097_152 });
    progress.releaseId = source.release.root.releaseId;
    check(progress.releaseId === releaseId, "Wrong Release loaded");
    attachment = await source.attach(scene, abort.signal);
    check(attachment.placements === source.product.placements && attachment.placements > 0, "Incomplete placement attachment");
    progress.placements = attachment.placements;
    progress.phase = "prepare";
    await renderer.prepare(scene);
    if (mode === "diagnose" || capacity) checkpoint = traceRefinement(renderer, scene, source);
    const workTrace = mode === "timing" || integrated ? traceWork(renderer) : undefined;
    progress.phase = "first-completed-frame";
    await settle((refinement) => refinement?.firstCompletedAtMs != null && !renderer.sceneUsesBootstrapShading(scene), 180_000);
    progress.publication = renderer.sourcePublicationEvidence();
    check(progress.publication.worlds.length > 0 && progress.publication.worlds.every(
      (world) => world.pendingModels === 0 && world.error === null), "Incomplete Scene publication");
    progress.resolution = renderer.resolutionEvidence();
    progress.temporal = renderer.temporalHistoryEvidence();
    progress.vsm = renderer.vsmCapabilities;
    check(progress.resolution.pixelRatio === config.pixelRatio && progress.resolution.renderScale === config.scale &&
      [progress.resolution.internal, progress.resolution.output].every(([width, height]) =>
        width === config.width && height === config.height), "Unexpected production render resolution");
    check(progress.temporal.reconstruction === "native-taa" && progress.temporal.jitter !== null,
      "Native TAA/jitter not active");
    check(progress.vsm && progress.vsm.profile !== "shadow-disabled", "VSM capability unavailable");

    if (mode === "smoke") return { ...progress, status: "loaded-not-measured" };
    if (mode === "settled" || mode === "diagnose" || capacity) {
      progress.phase = "wait-view-settled";
      // 归因诊断可由协议 diagnoseSettleMs 延长等待（只用于归因，不作验收）。
      const settleMs = mode === "diagnose" ? (protocol.diagnoseSettleMs ?? 180_000) : 180_000;
      await settle((refinement) => refinement?.phase === "view-settled" && refinement.vsmValid, settleMs);
      return { ...progress, status: "settled-not-measured", temporal: renderer.temporalHistoryEvidence() };
    }
    if (quality) {
      progress.phase = "quality-capture";
      const images = [], workSizes = [];
      check(shot.capture && (mode === "composite") === Boolean(shot.capture.kind), "Capture mode must match the shot protocol");
      let independentCycle = 0;
      if (aligned || shifted || integrated || nativeReference) {
        const fabric = renderer._defaultViewState.temporal;
        const begin = fabric.begin.bind(fabric);
        const first = mode === "native-footprint-repeat" ? 8 + 8 * independentCycles : nativeReference || shifted ? 8 :
          integratedReference ? 8 * independentCycles : integratedRepeat ? 16 * independentCycles : 0;
        fabric.begin = (frame) => {
          const phase = frame.frameIndex % 8;
          const offset = phase + 1 + first + 8 * independentCycle;
          const jitter = [radicalInverse(2, offset) - .5, radicalInverse(3, offset) - .5];
          return begin({ ...frame, taaJitter: aligned ? jitter.map((value) => 2 * value + .5) : jitter });
        };
        check(renderer.temporalHistoryEvidence().jitter.phaseCount === 8, "Alignment expects eight native phases");
      }
      const moving = shot.capture.kind === "motion";
      const poses = shot.frames.filter((pose, index) => moving || index === 0 ||
        pose.diameterPixels !== shot.frames[index - 1].diameterPixels);
      for (const pose of poses) {
        if (!moving || pose === poses[0]) {
          renderer.invalidateTemporalHistory();
          const warmStart = renderer.frame_count;
          await settle((refinement) => refinement?.phase === "view-settled" && refinement.vsmValid &&
            renderer.frame_count >= warmStart + 8 && renderer.temporalHistoryEvidence().phaseIndex === 0, 90_000, pose);
        }
        if (shot.capture.kind === "offscreen") {
          check(shot.capture.casterBounds?.length === 2, "Offscreen shot needs the frozen caster bounds");
          const [, max] = shot.capture.casterBounds;
          const [min] = shot.capture.casterBounds;
          const clip = { x: 0, y: 0, z: 0 };
          for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
            mat4TransformPoint(clip, camera.viewProjectionMatrix, { x, y, z });
            check(clip.x > 1 + 2 / config.width && clip.z > 0 && clip.z < 1,
              "Frozen caster bounds cross the right edge of the full view");
          }
        }
        const sampleCount = moving ? 1 : 8 * Math.max(1, independentCycles);
        const summary = createSpecimenSummary(sampleCount);
        for (let attempt = 0; attempt < sampleCount; attempt++) {
          independentCycle = Math.floor(attempt / 8);
          const sample = await captureSpecimen(renderer, () => submit(pose, performance.now() + 30_000),
            shot.capture.roiPixels, factor, aligned, mode === "composite" ? shot.capture : undefined);
          const temporal = renderer.temporalHistoryEvidence();
          summary.add({ ...sample, phaseIndex: temporal.phaseIndex, jitter: temporal.jitter,
            historyValid: temporal.inputHistoryValid });
        }
        const image = await summary.finish();
        if (!moving) {
          for (let start = 0; start < image.frames.length; start += 8) {
            check(new Set(image.frames.slice(start, start + 8).map(({ phaseIndex }) => phaseIndex)).size === 8,
              "Capture did not cover all eight distinct TAA phases");
          }
        }
        images.push({ ...image, diameterPixels: pose.diameterPixels, pose: pose.index,
          refinement: renderer.sceneRefinementEvidence(scene) });
        // S1a：按尺寸记录该尺寸采样帧窗口，用于核对 LOD 是否切换。
        if (workTrace) {
          workSizes.push({ diameterPixels: pose.diameterPixels, first: image.frames[0].frameIndex, last: image.frames.at(-1).frameIndex });
        }
      }
      // 参考是否完整：采集期间已回读的生产工作头（节点队列/packet 截断即参考不完整）。
      return { ...progress, status: "quality-captured", capture: shot.capture, factor, images,
        work: workTrace?.(0, Number.MAX_SAFE_INTEGER),
        workBySize: workTrace ? workSizes.map((size) => ({ ...size, ...workTrace(size.first, size.last) })) : undefined };
    }
    check(progress.deviceFeatures.includes("timestamp-query"), "timestamp-query unavailable; GPU performance not measured");
    progress.phase = "warm-command-span";
    renderer.devtoolsPort.control.mode("live");
    const profile = prepareRendererProfile(renderer.devtools, {
      mode: "live", timestampEveryAttempts: 1, commandSpan: true, producerGroups: []
    });
    renderer.devtools.registerProfile({
      ...renderer.devtools.profile(profile), id: "pine-v0-command-span", timestampScopes: [commandScope]
    }, []);
    renderer.devtools.selectProfile("pine-v0-command-span");
    const warmStart = renderer.frame_count;
    await settle((refinement) => refinement?.phase === "view-settled" &&
      renderer.frame_count >= warmStart + 8 && renderer.temporalHistoryEvidence().phaseIndex === 0, 180_000);
    renderer.invalidateTemporalHistory();
    progress.phase = "fixed-frame-sampling";
    const samples = [];
    const deadline = performance.now() + 180_000;
    // S1c：协议可指定在采样窗口中途经 Renderer 已有入口 invalidateVsmPages() 触发一次 VSM 全失效。
    const invalidatePose = shot.diagnostic?.vsmInvalidatePose;
    let vsmInvalidation;
    for (const pose of shot.frames) {
      if (shotId === "dense-cut" && pose.index === 36) renderer.invalidateTemporalHistory();
      if (pose.index === invalidatePose) {
        renderer.invalidateVsmPages();
        vsmInvalidation = { pose: pose.index, frameIndex: renderer.frame_count, method: "renderer.invalidateVsmPages()" };
      }
      const submitted = await submit(pose, deadline);
      const temporal = renderer.temporalHistoryEvidence();
      samples.push({ ...submitted, pose: pose.index, seconds: pose.seconds,
        view: [...camera.viewMatrix], projection: [...camera.projectionMatrix],
        jitter: temporal.jitter, phaseIndex: temporal.phaseIndex, historyValid: temporal.inputHistoryValid });
    }
    await renderer.device.queue.onSubmittedWorkDone();
    const first = samples[0].frameIndex;
    const last = samples.at(-1).frameIndex;
    const timestamps = () => readDevToolsFrames(renderer.devtools, 120).filter((row) =>
      row.context.rendererFrameIndex >= first && row.context.rendererFrameIndex <= last);
    const drainDeadline = performance.now() + 10000;
    let rows;
    do {
      ensureHealthy();
      rows = timestamps();
      if (rows.length === samples.length && !rows.some((row) => row.timings.some((entry) => entry.status === "pending"))) break;
      await sleep(30);
    } while (performance.now() < drainDeadline);
    const spans = new Map(rows.filter((row) => row.outcome === "submitted").map((row) => [
      row.context.rendererFrameIndex, row.timings.find((entry) => entry.scopeId === commandScope && entry.status === "available")?.durationMs
    ]));
    // 工作状态回读延迟数帧完成：继续提交同一位姿直到窗口内主/光帧都已回读（不计入 GPU 样本）。
    const workDeadline = performance.now() + 10000;
    let work = workTrace(first, last);
    while ((work.main.frameIndices < samples.length || work.shadow.frameIndices < samples.length) &&
        performance.now() < workDeadline) {
      await submit(shot.frames.at(-1), workDeadline);
      await renderer.device.queue.onSubmittedWorkDone();
      work = workTrace(first, last);
    }
    progress.work = work;
    const timed = samples.map((sample) => ({ ...sample, gpuMs: spans.get(sample.frameIndex) ?? null }));
    const gpuTimes = timed.map((sample) => sample.gpuMs);
    const complete = gpuTimes.every((ms) => Number.isFinite(ms) && ms > 0);
    const sorted = complete ? gpuTimes.toSorted((left, right) => left - right) : [];
    return { ...progress, status: complete ? "timed-not-qualified" : "not-measured",
      gpuP95Ms: complete ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null, samples: timed, timestamps: rows,
      ...(vsmInvalidation ? { vsmInvalidation, workRows: workTrace.rows(first, last) } : {}) };
  } catch (error) {
    if (renderer && attachment) {
      progress.submission = renderer.frameSubmissionEvidence();
      progress.streaming = renderer.geometryStreamingEvidence(scene);
      progress.refinement = renderer.sceneRefinementEvidence(scene);
    }
    throw error;
  } finally {
    abort.abort();
    finished = true;
    attachment?.detach();
    try {
      if (attachment) await renderer.releaseScene(scene);
    } finally {
      try { await source?.close(); } finally { renderer?.destroy(); }
    }
  }
}
