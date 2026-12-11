// Case adapters. Each diagnostic page exposes an automation hook on `window.<hook>` with:
//   report() -> { ready, failure, gpuErrors, ... }, setCamera(position, target, cut), frames(n, dt), views
// optional: setView, setLightPreset, setDynamics, setMotion, setSun(elevationDeg, azimuthDeg).
// Pages start paused with ?paused, so nothing renders unless the runner steps them.

function makeHookAdapter(id, hook, defaultPage) {
  const call = (session, fn, arg) => session.page.evaluate(fn, { hook, ...arg });
  return {
    id,
    url(caseDef) {
      const q = new URLSearchParams({ ecp: "1", paused: "1", devtools: "0", ...(caseDef.query ?? {}) });
      return `${caseDef.page ?? defaultPage}?${q}`;
    },
    async ready(session, timeoutMs = 120_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        // A wedged renderer (seen on lighting-parity loads, 2026-12-10: renderer and GPU process idle) never
        // answers page.evaluate; race each poll so the deadline is real and the caller can relaunch.
        const poll = call(session, ({ hook }) => {
          const lab = globalThis[hook];
          if (!lab) return null;
          const r = lab.report();
          return { ready: r.ready, failure: r.failure, gpuErrors: r.gpuErrors };
        }).catch(() => null);
        const state = await Promise.race([poll, new Promise((r) => setTimeout(() => r(null), 15_000))]);
        if (state?.failure) throw new Error(`${id} failed: ${state.failure}${state.gpuErrors?.length ? " :: " + state.gpuErrors.join(" | ") : ""}`);
        if (state?.ready) return state;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`${id} did not become ready`);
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
      await call(session, ({ hook, preset }) => {
        const lab = globalThis[hook];
        if (!lab.setLightPreset) throw new Error("page hook has no setLightPreset");
        lab.setLightPreset(preset);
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
    async waitForFrames(session, { maxFrames = 900, chunk = 16 } = {}) {
      let stepped = 0;
      const productsReady = () => session.page.evaluate(() => {
        const r = globalThis.__EENGINE_ECP__?.renderer;
        return !!r?.inspectAuditProducts?.() && (r._defaultViewState?.frameCount ?? 0) > 0;
      });
      const startCount = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
      while (stepped < maxFrames) {
        await this.step(session, chunk);
        stepped += chunk;
        const now = await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?._defaultViewState?.frameCount ?? 0);
        if ((await productsReady()) && now > startCount) return { stepped, ready: true };
      }
      return { stepped, ready: false };
    },
    async startMotion(session, mode) {
      await call(session, ({ hook, mode }) => globalThis[hook].setMotion(mode), { mode });
    },
    async report(session) {
      return call(session, ({ hook }) => globalThis[hook].report());
    }
  };
}

export const giLabAdapter = makeHookAdapter("gi-lab", "giLab", "/modules/gi-lab/index.html");
export const provingGroundAdapter = makeHookAdapter("proving-ground", "provingGround", "/modules/proving-ground/sun-shadow/index.html");

export const lightingParityAdapter = makeHookAdapter("lighting-parity", "parityLab", "/modules/lighting-parity/index.html");
export const ADAPTERS = { "gi-lab": giLabAdapter, "proving-ground": provingGroundAdapter, "lighting-parity": lightingParityAdapter };
