import { prepareRendererProfile } from "../../../engine/src/devtools/RendererInstrumentation.ts";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";
import { GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE } from "../../../engine/src/assets/geometry-product/GeometryProductV1.ts";

export async function installGeometryReplay(renderer, frames, reference) {
  const streaming = renderer._modelResidency?.streaming;
  if (!streaming) throw Error("Bistro has no geometry streaming owner");
  const products = [];
  streaming.forEachResidency((residency) => {
    if (!residency.publicationActive) return;
    const { descriptor } = residency;
    const count = descriptor.pageRecords.byteLength / GEOMETRY_PRODUCT_PAGE_RECORD_STRIDE;
    products.push({ residency,
      id: `${Array.from(descriptor.productId).join(".")}/${descriptor.revision}`,
      count,
      pinned: Array.from({ length: count }, (_, id) => id).filter((id) => residency.pagePinned(id)),
    });
  });
  products.sort((left, right) => left.id.localeCompare(right.id));
  if (!products.length || new Set(products.map(({ id }) => id)).size !== products.length) {
    throw Error("Replay requires a complete, uniquely keyed active Product domain");
  }
  const changes = [];
  const originalPublish = streaming.preparePublication;
  const originalConsume = streaming.consumeAfterCompletion;
  const currentIds = ({ residency, count }) => Array.from({ length: count }, (_, id) => id)
    .filter((id) => residency.pageLocation(id) !== undefined);
  const activeIds = () => products.map((product) => ({ id: product.id, resident: currentIds(product) }));
  const validateIdentity = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(`Bistro replay diverged: ${label}`);
  };
  if (reference) validateIdentity(products.map(({ id, pinned }) => ({ id, pinned })), reference.pinned, "pinned root identities");
  let reset = true;
  let step = null;
  let resetFence;
  let submitted;
  let failure;
  streaming.consumeAfterCompletion = async (frame, fence) => {
    await fence;
    return { completedFrame: frame + 1, mappedSlots: 0, consumedReadbacks: 0, malformedReadbacks: 0,
      uploadedBytes: 0, stagedPages: 0, cancelled: false };
  };
  streaming.preparePublication = (command) => {
    if (!reset && step === null) return 0;
    const planned = step;
    try {
      const actual = [];
      let count = 0;
      for (const product of products) {
        const { residency } = product;
        const request = planned?.find(({ id }) => id === product.id);
        const evict = reset ? currentIds(product).reverse() : (request?.evict ?? []);
        for (const id of evict) if (!residency.pagePinned(id)) residency.beginRetirePage(id);
        const publish = residency.preparePublication(command, request?.publish ?? []);
        const retired = residency.candidateRetiringPageIds;
        if (!reset && request) {
          validateIdentity([...publish], request.publish, "published page identities");
          validateIdentity([...retired], request.evict, "retired page identities");
        }
        if (publish.length || retired.length) actual.push({ id: product.id, publish: [...publish], evict: [...retired] });
        count += publish.length;
      }
      command.onFinished.addOne(() => {
        if (reset) resetFence = command.gpuDone;
        else {
          changes.push(actual);
          submitted = command.gpuDone;
        }
      });
      return count;
    } catch (error) {
      failure = error;
      if (!command.closed) command.abort(error);
      throw error;
    }
  };
  const dispose = () => {
    streaming.preparePublication = originalPublish;
    streaming.consumeAfterCompletion = originalConsume;
  };
  try {
    for (let pass = 0; pass < 24; pass++) {
      for (const { residency } of products) residency.releaseStagedPages(residency.stagedPageIds);
      if (products.every((product) => currentIds(product).every((id) => product.residency.pagePinned(id)))) break;
      resetFence = undefined;
      const deadline = performance.now() + 20000;
      while (!resetFence && !failure && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      if (!resetFence) throw failure ?? Error("No submit during replay reset");
      await resetFence;
    }
    reset = false;
    const initial = activeIds();
    const pinned = products.map(({ id, pinned }) => ({ id, pinned }));
    validateIdentity(initial, pinned.map(({ id, pinned }) => ({ id, resident: pinned })), "reset to pinned content");
    if (reference) validateIdentity(initial, reference.initial, "initial residency");
    const chosen = products.flatMap((product) => Array.from({ length: product.count }, (_, page) => ({ product, page }))
      .filter(({ page }) => !product.residency.pagePinned(page))).slice(0, 96);
    if (chosen.length < 96) throw Error("Not enough authenticated fine pages for replay");
    const makeStep = (index, frame) => {
      if (reference) return reference.steps[index];
      const publishing = index < 8 ? chosen.slice(index * 12, (index + 1) * 12) : [];
      let remainingRetirements = index === 8 ? 12 : 0;
      return products.flatMap((product) => {
        const publish = publishing.filter((entry) => entry.product === product).map(({ page }) => page);
        const evict = remainingRetirements > 0
          ? [...product.residency.selectEvictionCandidates(frame, Number.MAX_SAFE_INTEGER, 0, remainingRetirements)] : [];
        remainingRetirements -= evict.length;
        return publish.length || evict.length ? [{ id: product.id, publish, evict }] : [];
      });
    };
    return { dispose, pinned, initial, steps: [], changes, activeIds,
      async prepare(index) {
        if (index >= frames) throw Error("Replay frame exceeded its bound");
        const planned = makeStep(index, renderer.frame_count);
        for (const { id, publish } of planned) {
          const { residency } = products.find((product) => product.id === id);
          const source = residency.sourceForStreaming();
          for (const pageId of publish) {
            const page = await source.readPage(pageId);
            await residency.preparePageForUpload(page);
            residency.stagePage(page);
          }
        }
        this.steps.push(planned);
        submitted = undefined;
        step = planned;
      },
      async complete() {
        if (!submitted) throw failure ?? Error("Replay frame did not submit its page publication");
        step = null;
        await submitted;
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function installLedger(sweepScene = null, vsmHeaders = false, vsmRepaint = false, roundTrip = false, traceShadowPages = false) {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  let active = null;
  let replay = null;
  let parked = false;
  let cameraBasis;
  let routeFrame = 0;
  const vt = roundTrip ? renderer.graphics.texture_residency.virtualTextures : null;
  if (roundTrip && !vt) throw Error("Bistro round trip requires production VT residency");
  const routeSamples = [];
  let shadowTrace;
  const render = renderer.render;
  const restores = [];
  function observe(owner, name, label) {
    if (!owner || typeof owner[name] !== "function") return;
    const original = owner[name];
    owner[name] = function (...args) {
      if (!active) return original.apply(this, args);
      const at = performance.now();
      try { return original.apply(this, args); }
      finally { active.cpuScopes.push({ label, at, ms: performance.now() - at, frame: renderer.frame_count }); }
    };
    restores.push(() => { owner[name] = original; });
  }
  observe(renderer._frameCoordinator, "beginFrame", "FrameCoordinator.beginFrame");
  observe(renderer._frameCoordinator, "submitFrame", "FrameCoordinator.submitFrame");
  observe(renderer._defaultViewState?.surface, "prepareFrameNow", "NativeSurface.prepareFrameNow");
  observe(renderer.graphics.render_world, "update", "GpuRenderWorld.update");
  const atlas = renderer._vsmAtlasRaster;
  if (roundTrip && traceShadowPages && atlas) {
    const originals = [];
    const slots = 3;
    const install = (owner) => {
      const original = owner.addToGraph;
      owner.addToGraph = function (graph, input) {
        const output = original.call(this, graph, input);
        const node = graph.add("Validation/VSM selected world pages", { allocation: input.allocation }, (data, resolved, context) => {
          if (!active || !shadowTrace) return;
          const allocation = resolved.get(data.allocation);
          const bytes = allocation.size;
          const axis = input.resources.capabilities.virtualPagesPerAxis;
          const entriesPerClip = axis * axis + (2 * (axis >> 5)) ** 2;
          const trace = shadowTrace;
          const slot = trace?.buffers.find((buffer) => buffer.slotState === "free");
          if (!slot) {
            if (trace) trace.dropped++;
            return;
          }
          const frame = renderer.frame_count;
          slot.slotState = "recorded";
          context.encoder.copyBufferToBuffer(allocation, 0, slot.buffer, 0, bytes);
          context.encoder.onAborted.addOne(() => { slot.slotState = "free"; });
          context.encoder.onFinished.addOne(() => {
            const task = (async () => {
              try {
                await context.encoder.gpuDone;
                await slot.buffer.mapAsync(GPUMapMode.READ);
                const words = new Uint32Array(slot.buffer.getMappedRange());
                const count = words[1];
                if (count > (words.length - 4) / 8 || words[2] !== 0) throw Error("Invalid real VSM allocation capture");
                const pages = [];
                const signed = new Int32Array(words.buffer);
                for (let index = 0; index < count; index++) {
                  const base = 4 + index * 8;
                  const entry = words[base];
                  const clip = Math.floor(entry / entriesPerClip);
                  const mip = entry % entriesPerClip < axis * axis ? 0 : 5;
                  pages.push(`${words[base + 3]}/${clip}/${mip}/${signed[base + 6]}/${signed[base + 7]}`);
                }
                trace.frames.push({ frame, pages });
              } catch (error) {
                trace.errors.push(String(error));
              } finally {
                if (slot.buffer.mapState === "mapped") slot.buffer.unmap();
                slot.slotState = "free";
              }
            })();
            trace.pending.add(task);
            void task.then(() => trace.pending.delete(task));
          });
        });
        node.read(input.allocation);
        node.read(output.contentVersion);
        node.make_side_effect();
        return output;
      };
      originals.push(() => { owner.addToGraph = original; });
    };
    install(atlas);
    renderer._graphCache.destroy();
    const allocation = renderer.vsmDiagnostics()?.dirtyPages?.buffer;
    if (!allocation) throw Error("No production VSM page allocation buffer");
    shadowTrace = { buffers: Array.from({ length: slots }, () => ({ slotState: "free",
      buffer: renderer.device.createBuffer({ size: allocation.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) })),
      frames: [], pending: new Set(), dropped: 0, errors: [] };
    restores.push(() => {
      for (const restore of originals) restore();
      for (const slot of shadowTrace.buffers) slot.buffer.destroy();
    });
  }
  renderer.render = function (...args) {
    if (parked) return;
    if (!active) return render.apply(this, args);
    const before = renderer.frame_count;
    if (vsmRepaint && active.kind === "timestamp" && active.repaintFrame !== before) {
      renderer.invalidateVsmPages();
      active.repaintFrame = before;
    }
    if (sweepScene || roundTrip) {
      const camera = args[1];
      cameraBasis ??= {
        origin: [camera.position.x, camera.position.y, camera.position.z],
        forward: [camera.forward.x, camera.forward.y, camera.forward.z]
      };
      const { origin, forward } = cameraBasis;
      if (roundTrip) {
        const center = [5, origin[1], 3];
        const angle = routeFrame < 512 ? 2 * Math.PI * routeFrame / 512 : 0;
        const cosine = Math.cos(angle), sine = Math.sin(angle);
        const offsetX = origin[0] - center[0], offsetZ = origin[2] - center[2];
        const position = [center[0] + offsetX * cosine - offsetZ * sine, origin[1], center[2] + offsetX * sine + offsetZ * cosine];
        const direction = [forward[0] * cosine - forward[2] * sine, forward[1], forward[0] * sine + forward[2] * cosine];
        const focus = position.map((value, axis) => value + 10 * direction[axis]);
        host.setCamera(position, focus, routeFrame === 0 && active.attempts.length === 0);
      } else {
        const step = before - active.startFrame;
        const angle = 2 * Math.PI * step / 192;
        const horizontal = Math.hypot(forward[0], forward[2]);
        const lateral = [forward[2] / horizontal, 0, -forward[0] / horizontal];
        const distance = (sweepScene === "bistro" ? 0.45 : 1.0) * Math.sin(angle);
        const yawOffset = 0.4 * Math.sin(angle);
        const position = origin.map((value, axis) => value + lateral[axis] * distance);
        const focus = position.map((value, axis) => value + 10 * forward[axis] + lateral[axis] * yawOffset);
        host.setCamera(position, focus, step === 0 && active.attempts.length === 0);
      }
    }
    const at = performance.now();
    try { return render.apply(this, args); }
    finally {
      const after = renderer.frame_count;
      if (replay && after > before) parked = true;
      if ((sweepScene || roundTrip) && after > before) {
        const { x, y, z } = args[1].position;
        const origin = cameraBasis.origin;
        active.motion.maxDisplacement = Math.max(active.motion.maxDisplacement,
          Math.hypot(x - origin[0], y - origin[1], z - origin[2]));
      }
      if (roundTrip && after > before) {
        let openReads = 0;
        for (const batch of vt.batches) {
          if (batch.receiving > 0) openReads++;
        }
        routeSamples.push({ step: routeFrame++, at, frame: before, position: [args[1].position.x, args[1].position.y, args[1].position.z],
          observedFrame: vt.observedFrame, publicationFrame: vt.lastPublication, uploadBytes: vt.uploadedBytes,
          ready: vt.readyPages.size, openReads, pendingBatches: vt.batches.size,
          queued: vt.unstartedLoads, evictions: vt.evictions, reloads: vt.reloads,
          missing: vt.lastDemand.missing, demand: vt.lastDemand.wanted, used: vt.lastDemand.used,
          targetMip: vt.lastDemand.targetMip, actualMip: vt.lastDemand.actualMip, stagingBytes: vt.stagingBytes,
          stagingPeakBytes: vt.stagingPeak });
        if (routeFrame === active.routeEnd) {
          parked = true;
        }
      }
      active.attempts.push({ at, before, after, cpuMs: performance.now() - at });
    }
  };
  const detail = () => ({ report: host.report(), resolution: renderer.resolutionEvidence(),
    resources: renderer.graphics.resource_accounting.snapshot(true),
    resourceDetails: renderer.graphics.resource_accounting.resourceDetails(),
    graph: renderer.mainFrameGraphEvidence(), admission: renderer.frameSubmissionEvidence(),
    pipelines: renderer.pipelinePreparationEvidence(), temporal: renderer.temporalHistoryEvidence(),
    profile: { ao: renderer.ambientOcclusionSettings, sssr: renderer.screenSpaceReflectionsSettings,
      gi: renderer.globalIlluminationSettings, fsr3: renderer.fsr3_enabled, bloom: renderer.bloom_enabled,
      shadows: renderer.shadowVisibilityEnabled, sse: renderer.packed_visibility_sse_threshold },
    heap: performance.memory ? { used: performance.memory.usedJSHeapSize,
      total: performance.memory.totalJSHeapSize, limit: performance.memory.jsHeapSizeLimit } : null });
  async function run(kind, frames, timeoutMs) {
    const runtime = renderer.devtools;
    if (roundTrip) parked = false;
    if (kind === "timestamp") {
      if (frames > runtime.capacities.captureFrameSlots) {
        throw Error("Timestamp window exceeds capture capacity; runner must split bounded chunks");
      }
      runtime.startCapture({ profileId: prepareRendererProfile(runtime, {
        mode: "capture", commandSpan: true, timestampEveryAttempts: 1, producerGroups: ["work"], vsmHeaders }),
        warmupSuccessfulFrames: 0, limits: { maxFrames: frames, maxBytes: 512 * 1024 * 1024,
          maxSpansPerFrame: runtime.capacities.spansPerFrame,
          maxMetricSamplesPerFrame: 128,
          maxJobs: runtime.capacities.maxJobs, maxTopologyVersions: runtime.capacities.maxTopologies,
          prepareTimeoutMs: timeoutMs, warmupTimeoutMs: timeoutMs, maxRecordDurationMs: timeoutMs,
          drainTimeoutMs: 10000 } });
      runtime.capturePrepared();
    } else runtime.setMode("off");
    const start = renderer.frame_count;
    const window = { kind, before: detail(), attempts: [], cpuScopes: [], intervals: [], started: performance.now(), startFrame: start,
      motion: sweepScene || roundTrip ? { maxDisplacement: 0 } : null };
    const routeStart = routeSamples.length;
    if (roundTrip) window.routeEnd = routeFrame + frames;
    const shadowStart = shadowTrace?.frames.length ?? 0;
    const shadowDropped = shadowTrace?.dropped ?? 0;
    renderer.graphics.resource_accounting.beginRecording();
    active = window;
    try {
      if (replay) {
        const rasterStatus = renderer.vsmDiagnostics()?.rasterWork?.buffer;
        const bytes = 56;
        if (!rasterStatus) throw Error("No production VSM raster status in replay");
        const read = renderer.device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        window.geometryReplay = { pinned: replay.pinned, initial: replay.initial, steps: replay.steps,
          changes: replay.changes, raster: [] };
        try {
          for (let index = 0; index < frames; index++) {
            await replay.prepare(index);
            const before = renderer.frame_count;
            parked = false;
            while (!parked) {
              if (performance.now() - window.started > timeoutMs || renderer.frame_count > before + 1) throw Error("Replay frame timeout or overshoot");
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            await replay.complete();
            const encoder = renderer.device.createCommandEncoder();
            encoder.copyBufferToBuffer(rasterStatus, 0, read, 0, bytes);
            renderer.device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(read.getMappedRange()).slice();
            read.unmap();
            if (words[0] || words[1] !== words[2]) throw Error(`Incomplete replay raster: ${[...words]}`);
            window.geometryReplay.raster.push({ selectedPages: words[5], sources: words[6], triangles: words[8],
              incidences: words[9] + words[11] * 0x100000000,
              candidates: words[12] + words[13] * 0x100000000 });
          }
          window.geometryReplay.final = replay.activeIds();
        } finally {
          read.destroy();
        }
      }
      while (kind === "timestamp" ? !["finalized", "partial"].includes(runtime.captureState)
        : renderer.frame_count - start < frames) {
        if (performance.now() - window.started > timeoutMs) throw Error("Window timeout");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      window.complete = kind !== "timestamp" || runtime.captureState === "finalized";
      if (kind === "timestamp") {
        window.capture = runtime.captureDocument();
        window.intervals = window.capture.frames.map((f) => ({ key: f.key,
          ...gpuFrameIntervals(runtime.catalog, f) }));
        runtime.releaseCapture();
      }
    } catch (error) {
      window.complete = false;
      window.failure = String(error.stack ?? error);
      if (!["finalized", "partial", null].includes(runtime.captureState)) {
        runtime.stopCapture("phase0-window-failed");
      }
    } finally {
      active = null;
      if (shadowTrace) {
        await Promise.all(shadowTrace.pending);
        window.shadowPageTrace = { frames: shadowTrace.frames.slice(shadowStart).sort((left, right) => left.frame - right.frame),
          dropped: shadowTrace.dropped - shadowDropped, errors: [...shadowTrace.errors] };
      }
      window.events = renderer.graphics.resource_accounting.endRecording();
      window.after = detail();
      if (roundTrip) window.route = routeSamples.slice(routeStart);
      window.ended = performance.now();
      runtime.setMode("off");
    }
    return window;
  }
  return { detail, run,
    async replayGeometry(frames, reference) {
      replay = await installGeometryReplay(renderer, frames, reference);
      parked = true;
    },
    dispose() {
    replay?.dispose();
    renderer.render = render;
    for (const restore of restores.reverse()) restore();
    renderer.devtools.setMode("off");
  } };
}
