// T2 engine reference mode (render diagnostics v3, D4 merged card part B; design §2 "T2 引擎参考模式").
// Same build, Capture-only altered workload: every registered amortization / throttle / checkerboard is switched
// off (Capture-only owner switches armed through ECP visual.set_capture_overrides, typed settings at their
// full-rate level), and 64 jittered frames are averaged at a frozen sim time instead of trusting TAA. The image
// is a reference only after it passed its own calibration against T0 (sweep.mjs --calibrate).
import { captureChannels, pick } from "../browser/session.mjs";

export const T2_DEFAULTS = Object.freeze({ frames: 64, settleFrames: 120 });

/** Override ids and setting patches of the T2 set, from the knob registry. */
export function t2Set(registry) {
  const overrides = [], settings = [];
  for (const k of registry.knobs) {
    if (k.switch.kind === "capture-override" && k.switch.t2 !== false) overrides.push(k.switch.override);
    if (k.switch.kind === "setting" && k.switch.off && !String(k.switch.setter).includes(" ")) settings.push({ id: k.id, setter: k.switch.setter, base: k.switch.base, off: k.switch.off });
  }
  return { overrides, settings };
}

export async function armOverrides(session, ids) {
  return ids.length ? session.ecp("visual", "set_capture_overrides", { off: ids }) : session.ecp("visual", "clear_capture_overrides", {});
}

export async function applySetting(session, setter, patch) {
  return session.page.evaluate(({ setter, patch }) => {
    const r = globalThis.__EENGINE_ECP__.renderer;
    if (typeof r[setter] !== "function") throw new Error(`renderer has no ${setter}`);
    r[setter](patch);
    return true;
  }, { setter, patch });
}

/** Enter T2 (all overrides armed + full-rate settings) or leave it (production). */
export async function setT2(session, set, on) {
  for (const s of set.settings) await applySetting(session, s.setter, on ? s.off : s.base).catch(() => {});
  return armOverrides(session, on ? set.overrides : []);
}

/**
 * Average `frames` jittered frames of the given float channels at frozen time (dt = 0; jitter keeps advancing).
 * Returns { width, height, dims: { [name]: { width, height } }, mean: { [name]: Float32Array } }.
 * Primary `width`/`height` report the first requested channel so mixed display/internal channel lists stay unambiguous.
 */
export async function accumulate(session, adapter, channels, { frames = T2_DEFAULTS.frames, float32 = false } = {}) {
  const sums = {}, dims = {};
  const names = Object.keys(channels);
  let width = 0, height = 0;
  for (let f = 0; f < frames; f++) {
    await adapter.step(session, 1, 0);
    const c = await captureChannels(session, names, { float32 });
    for (const [name, comps] of Object.entries(channels)) {
      if (!c[name]?.available) throw new Error(`T2 accumulate: ${name} unavailable (${c[name]?.reason})`);
      const cw = c[name].width, ch = c[name].height;
      if (!dims[name]) dims[name] = { width: cw, height: ch };
      else if (dims[name].width !== cw || dims[name].height !== ch) {
        throw new Error(`T2 accumulate: ${name} changed resolution mid-accumulate (${dims[name].width}x${dims[name].height} -> ${cw}x${ch})`);
      }
      if (name === names[0]) { width = cw; height = ch; }
      const v = pick(c[name], comps);
      const s = (sums[name] ??= new Float64Array(v.length));
      for (let i = 0; i < v.length; i++) s[i] += v[i];
    }
  }
  const mean = {};
  for (const [name, s] of Object.entries(sums)) { const m = new Float32Array(s.length); for (let i = 0; i < s.length; i++) m[i] = s[i] / frames; mean[name] = m; }
  return { width, height, dims, mean, frames };
}
