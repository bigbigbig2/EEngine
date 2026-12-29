// Case adapters. Each diagnostic page exposes an automation hook on `window.<hook>` with:
//   report() -> { ready, failure, gpuErrors, ... }, setCamera(position, target, cut), frames(n, dt), views
// optional: setView, setLightPreset, setDynamics, setMotion, setSun(elevationDeg, azimuthDeg).
// Pages start paused with ?paused, so nothing renders unless the runner steps them.

function makeHookAdapter(id, hook, defaultPage) {
  const call = (session, fn, arg) => session.page.evaluate(fn, { hook, ...arg });
  return {
    id,
    hookName: hook,
    url(caseDef) {
      const q = new URLSearchParams({ ecp: "1", paused: "1", devtools: "0", ...(caseDef.query ?? {}) });
      return `${caseDef.page ?? defaultPage}?${q}`;
    },
    async ready(session, timeoutMs = 120_000) {
      const deadline = Date.now() + timeoutMs;
      let lastState = "no response";
      while (Date.now() < deadline) {
        // A wedged renderer (seen on lighting-parity loads, 2026-12-10: renderer and GPU process idle) never
        // answers page.evaluate; race each poll so the deadline is real and the caller can relaunch.
        const poll = call(session, ({ hook }) => {
          const lab = globalThis[hook];
          if (!lab) return { phase: `waiting for ${hook}` };
          const loading = document.querySelector(".engine-loading-screen");
          const phase = loading?.dataset.stage ?? document.getElementById("phase")?.textContent;
          const detail = loading?.querySelector(".els-detail")?.textContent;
          try {
            const report = lab.report();
            return { ready: report.ready, failure: report.failure, gpuErrors: report.gpuErrors, frame: report.frame, phase, detail };
          } catch (error) {
            return { phase, detail, reportError: error.message };
          }
        }).catch((error) => ({ evaluationError: error.message }));
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ phase: "page.evaluate timed out" }), Math.min(15_000, deadline - Date.now()));
        });
        const state = await Promise.race([poll, timeout]).finally(() => clearTimeout(timer));
        if (state?.failure) throw new Error(`${id} failed: ${state.failure}${state.gpuErrors?.length ? " :: " + state.gpuErrors.join(" | ") : ""}`);
        if (state?.ready) return state;
        lastState = JSON.stringify(state);
        if (session.page.isClosed()) throw new Error(`${id} page closed before ready: ${lastState}`);
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`${id} did not become ready: ${lastState}`);
    },
    async configure(session, caseDef) {
      await call(session, ({ hook, preset, dynamics }) => {
        const lab = globalThis[hook];
        if (preset) lab.setLightPreset(preset);
        if (dynamics) lab.setDynamics(dynamics);
      }, { preset: caseDef.lighting ?? null, dynamics: caseDef.dynamics ?? null });
    },
    /** Per-pose lighting preset (e.g. T1 poses need the authored constant environment). */
    async setLighting(session, preset) {
      await call(session, async ({ hook, preset }) => {
        const lab = globalThis[hook];
        if (!lab.setLightPreset) throw new Error("page hook has no setLightPreset");
        lab.setLightPreset(preset);
        const renderer = globalThis.__EENGINE_ECP__?.renderer;
        if (renderer?.waitForPendingPipelines) {
          if (typeof lab.frames === "function") lab.frames(1, 0);
          await renderer.waitForPendingPipelines();
        }
      }, { preset });
    },
    /** Per-pose scene animation switches (T1 poses render a static scene so the export equals the frame). */
    async setDynamics(session, dynamics) {
      await call(session, ({ hook, dynamics }) => {
        const lab = globalThis[hook];
        if (!lab.setDynamics) throw new Error("page hook has no setDynamics");
        lab.setDynamics(dynamics);
      }, { dynamics });
    },
    async setSun(session, sun) {
      await call(session, ({ hook, sun }) => {
        const lab = globalThis[hook];
        if (!lab.setSun) throw new Error("page hook has no setSun");
        lab.setSun(sun[0], sun[1]);
      }, { sun });
    },
    /**
     * Pose forms: { view } (named page view), { position, target }, or a derived close-up
     * { view, t, targetDy } = move t of the way from the view position towards its target and shift the target
     * vertically (negative looks down at receivers).
     */
    async setPose(session, pose) {
      return call(session, ({ hook, view, position, target, t, targetDy }) => {
        const lab = globalThis[hook];
        if (position) {
          lab.setCamera(position, target, true);
          return { position, target };
        }
        const base = lab.views[view];
        if (!base) throw new Error(`unknown view ${view}`);
        const k = t ?? 0, dy = targetDy ?? 0;
        const p = base.position.map((v, i) => v + (base.target[i] - v) * k);
        const tg = [base.target[0], base.target[1] + dy, base.target[2]];
        lab.setCamera(p, tg, true);
        return { position: p, target: tg };
      }, pose);
    },
    /**
     * Advance n frames at a fixed dt, awaiting GPU completion after each so async feedback resolves.
     * dt = 0 freezes sim time (dynamics, motion camera) for settle checks.
     */
    async step(session, frames, dt = 1 / 60) {
      await call(session, async ({ hook, n, dt }) => {
        const lab = globalThis[hook];
        for (let i = 0; i < n; i++) {
          lab.frames(1, dt);
          const device = globalThis.__EENGINE_ECP__?.renderer?.device;
          if (device) await device.queue.onSubmittedWorkDone();
          else await new Promise((r) => setTimeout(r, 0));
        }
      }, { n: frames, dt });
    },
    /**
     * Real-time-paced frames: no forced GPU sync between frames (async feedback has its natural 2-3 frame
     * latency, as in the interactive app), ~16 ms wall pacing. Optional camera driver per frame:
     *   { motion: "<page motion mode>" }  or  { sweep: { from:{position,target}, to:{position,target}, total, offset } }
     */
    async stepRealtime(session, frames, driver = {}, dt = 1 / 60) {
      await call(session, async ({ hook, n, dt, driver }) => {
        const lab = globalThis[hook];
        if (driver.motion) lab.setMotion(driver.motion);
        for (let i = 0; i < n; i++) {
          if (driver.sweep) {
            const { from, to, total, offset } = driver.sweep;
            const k = Math.min(1, (offset + i + 1) / total);
            const s = k * k * (3 - 2 * k);
            const lerp = (a, b) => a.map((v, j) => v + (b[j] - v) * s);
            lab.setCamera(lerp(from.position, to.position), lerp(from.target, to.target), false);
          }
          lab.frames(1, dt);
          await new Promise((r) => setTimeout(r, 16));
        }
      }, { n: frames, dt, driver });
    },
    async stopMotion(session) {
      await call(session, ({ hook }) => globalThis[hook].setMotion?.("off"));
    },
    /**
     * After a scene-level change (lighting preset, dynamics) the renderer republishes the scene and renders no
     * default view for a while (~200 frames for gi-lab's authored preset). Step until audit products exist
     * again, in chunks, so the following settle measures convergence rather than republication.
     */
    async waitForFrames(session, { maxFrames = 900, chunk = 16, timeoutMs = 45_000 } = {}) {
      let stepped = 0;
      const deadline = Date.now() + timeoutMs;
      const productsReady = () => session.page.evaluate(() => {
        const r = globalThis.__EENGINE_ECP__?.renderer;
        return !!r?.inspectAuditProducts?.() && (r._defaultViewState?.frameCount ?? 0) > 0;
      });
      const startCount = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
      while (Date.now() < deadline && (stepped < maxFrames || stepped < maxFrames * 4)) {
        const prev = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
        await this.step(session, prev === startCount ? 2 : chunk);
        stepped += prev === startCount ? 2 : chunk;
        const now = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
        if ((await productsReady()) && now > startCount) return { stepped, ready: true };
        if (now === prev) {
          await new Promise((r) => setTimeout(r, 150));
        } else if (stepped >= maxFrames) {
          break;
        }
      }
      return { stepped, ready: false };
    },
    async startMotion(session, mode) {
      await call(session, ({ hook, mode }) => globalThis[hook].setMotion(mode), { mode });
    },
    async report(session) {
      return call(session, ({ hook }) => globalThis[hook].report());
    },
    async waitWorldSdfQuiet(session, opts = {}) {
      return waitWorldSdfQuiet(session, this, opts);
    },
    async resetPoseState(session, opts = {}) {
      return resetPoseState(session, this, opts);
    }
  };
}

/**
 * Wait until the GI World SDF build backlog has stayed at 0 for `consecutiveFrames` (or GI is absent/disabled).
 * Eliminates streaming/brick-build ordering drift so subsequent in-page cache resets converge deterministically.
 */
export async function waitWorldSdfQuiet(session, adapter, { consecutiveFrames = 30, maxFrames = 1500, stepBatch = 10 } = {}) {
  let quiet = 0, waited = 0;
  const deadline = Date.now() + 90_000;
  while (quiet < consecutiveFrames && waited < maxFrames && Date.now() < deadline) {
    const status = await session.page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      const streamEv = b?.scene && typeof r?.geometryStreamingEvidence === "function"
        ? r.geometryStreamingEvidence(b.scene)
        : null;
      const streamComplete =
        !streamEv ||
        (streamEv.feedback?.complete !== false &&
          (streamEv.scheduler?.inFlightReads ?? 0) === 0 &&
          (streamEv.scheduler?.queuedDemands ?? 0) === 0);
      if (!r?.globalIlluminationSettings?.enabled) {
        return { enabled: false, streamComplete };
      }
      const ev = r.globalIlluminationEvidence?.(b.scene);
      const state = r.globalIlluminationOracleWorldState?.(b.scene);
      const isPhysical = b.scene?.physical_environment?.source === "physical";
      const scReadyForEnv = state?.surfaceCache?.isReadyFor ? Boolean(state.surfaceCache.isReadyFor(isPhysical)) : true;
      const leaseTier = state?.lease?.generation?.tier ?? "fine";
      const leaseFineReady = leaseTier !== "coarse" || Boolean(state?.lease?.coarseSufficient);
      return {
        enabled: true,
        streamComplete,
        worldReady: Boolean(ev?.worldReady) && scReadyForEnv && (ev?.screens ?? 0) > 0 && leaseFineReady,
        tilesComposed: state?.worldSdf?.tilesComposed ?? null,
        backlog: state?.worldSdf?.pendingBacklog ?? null,
      };
    });
    if (!status.enabled) {
      if (status.streamComplete && waited >= 12) {
        return { waitedFrames: waited, backlogQuiet: true, hasGiWorld: false };
      }
      await adapter.step(session, 2, 0);
      await new Promise((r) => setTimeout(r, 25));
      waited += 2;
      continue;
    }
    if (status.streamComplete && status.worldReady && (status.tilesComposed===null||(status.tilesComposed>0&&status.backlog===0))) {
      quiet += stepBatch;
      if (quiet >= consecutiveFrames) break;
    } else {
      quiet = 0;
      if (!status.worldReady || !status.streamComplete) {
        // Yield briefly so background async WebGPU pipeline compilation & mapAsync page streaming finish.
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    const stepNow = status.streamComplete ? stepBatch : 2;
    await adapter.step(session, stepNow, 0);
    waited += stepNow;
  }
  return { waitedFrames: waited, backlogQuiet: quiet >= consecutiveFrames, hasGiWorld: true };
}

/**
 * Atomically clear GI surface cache, temporal histories (TAA / FSR3 / SSSR / ContactAO / GI screen probes),
 * and optional VSM pages / exposure metering in-place, then step `flushFrames` (dt = 0) so GPU clears execute
 * before the next pose begins settling. Replaces 15 s cold page reloads with < 1 frame of deterministic reset.
 */
export async function resetPoseState(session, adapter, { giCache = true, vsm = true, exposure = false, waitSdfQuiet = false, flushFrames = 2 } = {}) {
  const sdf = waitSdfQuiet ? await waitWorldSdfQuiet(session, adapter) : null;
  let reset;
  try {
    reset = await session.ecp("visual", "reset_temporal_and_caches", { giCache, vsm, exposure });
  } catch {
    reset = await session.page.evaluate(({ giCache, vsm, exposure }) => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r) return { giCacheCleared: false, vsmInvalidated: false, temporalInvalidated: false, exposureReset: false };
      let giCacheCleared = false;
      const state = r.globalIlluminationOracleWorldState?.(b.scene);
      if (giCache && state?.resetDiagnosticState) {
        state.resetDiagnosticState();
        giCacheCleared = true;
      } else if (giCache && state?.surfaceCache?.requestDiagnosticClear) {
        state.surfaceCache.requestDiagnosticClear();
        giCacheCleared = true;
      }
      if (vsm && typeof r.invalidateVsmPages === "function") r.invalidateVsmPages();
      else r.invalidateTemporalHistory?.();
      let exposureReset = false;
      if (exposure && typeof r.resetExposure === "function") {
        try { r.resetExposure(); exposureReset = true; } catch { /* ignore */ }
      }
      return { giCacheCleared, vsmInvalidated: !!vsm, temporalInvalidated: true, exposureReset };
    }, { giCache, vsm, exposure });
  }
  if (flushFrames > 0) await adapter.step(session, flushFrames, 0);
  // Drain any pose-specific lazy WebGPU PSO compilations triggered on the flush frames, then reset temporal
  // history once more so cold-PSO skipped frames never pollute the pose's temporal settle window.
  await session.page.evaluate(async () => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (typeof r?.waitForPendingPipelines === "function") {
      await r.waitForPendingPipelines();
      r.invalidateTemporalHistory?.();
    }
  });
  return { ...reset, sdf };
}

export const giLabAdapter = makeHookAdapter("gi-lab", "giLab", "/modules/gi-lab/index.html");
export const provingGroundAdapter = makeHookAdapter("proving-ground", "provingGround", "/modules/proving-ground/sun-shadow/index.html");

export const lightingParityAdapter = makeHookAdapter("lighting-parity", "parityLab", "/modules/lighting-parity/index.html");
export const m0CalibrationAdapter = makeHookAdapter("m0-calibration", "m0CalibrationLab", "/modules/range-m0-calibration/index.html");
export const surfaceVtAdapter = makeHookAdapter("range-surface-vt", "surfaceVtLab", "/modules/range-surface-vt/index.html");
export const directShadowsAdapter = makeHookAdapter("range-direct-shadows", "directShadowsLab", "/modules/range-direct-shadows/index.html");
export const giAoAdapter = makeHookAdapter("range-gi-ao", "giAoLab", "/modules/range-gi-ao/index.html");
export const reflectionsAdapter = makeHookAdapter("range-reflections", "reflectionsLab", "/modules/range-reflections/index.html");
export const weatherGlassAdapter = makeHookAdapter("range-weather-glass", "weatherGlassLab", "/modules/range-weather-glass/index.html");
export const temporalTsrAdapter = makeHookAdapter("range-temporal-tsr", "temporalTsrLab", "/modules/range-temporal-tsr/index.html");
export const m1m4ShowcaseAdapter = makeHookAdapter("range-m1-m4-showcase", "m1m4ShowcaseLab", "/modules/range-m1-m4-showcase/index.html");
export const ADAPTERS = {
  "gi-lab": giLabAdapter,
  "proving-ground": provingGroundAdapter,
  "lighting-parity": lightingParityAdapter,
  "m0-calibration": m0CalibrationAdapter,
  "range-surface-vt": surfaceVtAdapter,
  "range-direct-shadows": directShadowsAdapter,
  "range-gi-ao": giAoAdapter,
  "range-reflections": reflectionsAdapter,
  "range-weather-glass": weatherGlassAdapter,
  "range-temporal-tsr": temporalTsrAdapter,
  "range-m1-m4-showcase": m1m4ShowcaseAdapter
};
