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

/** Enter T2 (all overrides armed + full-rate settings + required capture tap) or leave it (production). */
export async function setT2(session, set, on, { postTranslucency = false } = {}) {
  for (const s of set.settings) await applySetting(session, s.setter, on ? s.off : s.base).catch(() => {});
  const taps = postTranslucency ? ["taa.input", "present.input"] : ["taa.input"];
  const overrides = postTranslucency ? [...new Set([...set.overrides, "t2.taa-passthrough"])] : set.overrides;
  await session.ecp("visual", on ? "set_capture_taps" : "clear_capture_taps", on ? { taps } : {});
  return armOverrides(session, on ? overrides : []);
}

/**
 * Settle T2 before accumulating (A3 finding): setT2 switches GI to the quality profile and SSSR to full rate; the
 * variants compile asynchronously and go live frames later, each switch resetting GI convergence and TAA history.
 * Step in windows of `window` frames and read the tap; settled = no TAA history restart inside the last window and
 * the frame-mean luminance changed by <= `tol` (relative) over `stableWindows` consecutive windows. Returns
 * { settled, frames, windows: [{ mean, resets }] }; never settled within `maxFrames` -> settled: false.
 */
export async function settleT2(
  session,
  adapter,
  { window = 32, stableWindows = 2, tol = 0.0025, maxFrames = 640, postTranslucency = false } = {}
) {
  const taps = postTranslucency ? ["taa.input", "present.input"] : ["taa.input"];
  const st = await session.ecp("visual", "set_capture_taps", { taps });
  if (!st.armed) throw new Error(`settleT2: ${taps.join(",")} tap could not be armed`);
  const probeChannel = postTranslucency ? "post_translucency_hdr" : "pre_taa_hdr";
  // V3: align window to an integer multiple of Halton-8/16 period so consecutive windows compare the exact
  // same subpixel jitter phase, and evaluate bounded Reinhard luminance l/(1+l) so a 1-px 8192-nit HDR
  // highlight never masks genuine GI/SSSR/Fog convergence.
  const alignedWindow = Math.max(16, Math.round(window / 16) * 16);
  const windows = [];
  let frames = 0, lastTaa = null, stable = 0;
  while (frames < maxFrames) {
    let resets = 0, mean = null;
    await adapter.step(session, alignedWindow, 0);
    frames += alignedWindow;
    const c = await captureChannels(session, [probeChannel, "pre_taa_hdr"], { float32: false });
    const primary = c[probeChannel]?.available ? c[probeChannel] : c.pre_taa_hdr;
    if (primary?.available) {
      const taa = c.pre_taa_hdr?.probe?.taaFrame ?? primary.probe?.ownerFrame;
      if (lastTaa !== null && typeof taa === "number" && taa <= lastTaa) resets++;
      if (typeof taa === "number") lastTaa = taa;
      const v = pick(primary, [0, 1, 2]);
      let s = 0, n = 0;
      for (let k = 0; k < v.length; k += 3) {
        const l = 0.2126 * v[k] + 0.7152 * v[k + 1] + 0.0722 * v[k + 2];
        if (Number.isFinite(l) && l >= 0) {
          s += l / (1 + l);
          n++;
        }
      }
      mean = n ? s / n : null;
    }
    const prev = windows.at(-1)?.mean ?? null;
    windows.push({ mean, resets });
    stable = resets === 0 && prev !== null && mean !== null && Math.abs(mean / prev - 1) <= tol ? stable + 1 : 0;
    if (stable >= stableWindows) return { settled: true, frames, windows };
  }
  return { settled: false, frames, windows };
}

/**
 * Average `frames` jittered frames of the given float channels at frozen time (dt = 0; jitter keeps advancing).
 * V3 fix: optional `perFrameSettle` steps frozen dt=0 frames BEFORE starting the integer-Halton-cycle average so
 * upstream GI / SSSR / Fog fully converge at the new dynamic pose before sampling begins.
 * Returns { width, height, dims: { [name]: { width, height } }, mean: { [name]: Float32Array } }.
 */
export async function accumulate(
  session,
  adapter,
  channels,
  { frames = T2_DEFAULTS.frames, float32 = false, perFrameSettle = 0 } = {}
) {
  const sums = {}, dims = {};
  const names = Object.keys(channels);
  let width = 0, height = 0;
  const requiredTaps = [];
  if (names.includes("pre_taa_hdr")) requiredTaps.push("taa.input");
  if (names.includes("post_translucency_hdr")) requiredTaps.push("present.input");
  if (requiredTaps.length) {
    const st = await session.ecp("visual", "set_capture_taps", { taps: requiredTaps });
    if (!st.armed) throw new Error(`T2 accumulate: ${requiredTaps.join(",")} tap could not be armed`);
  }
  if (perFrameSettle > 0) {
    await adapter.step(session, perFrameSettle, 0);
  }
  const lastTapCommit = new Map();
  for (let f = 0; f < frames; f++) {
    await adapter.step(session, 1, 0);
    const c = await captureChannels(session, names, { float32 });
    for (const tapChannel of ["pre_taa_hdr", "post_translucency_hdr"]) {
      if (!c[tapChannel]?.available) continue;
      // Every sample must be a NEW committed frame, never a repeated/stale tap.
      const tf = c[tapChannel].probe?.commitSerial;
      const prev = lastTapCommit.get(tapChannel) ?? null;
      if (typeof tf !== "number" || (prev !== null && tf <= prev)) {
        throw new Error(`T2 accumulate: ${tapChannel} commit ${tf} does not advance past ${prev}`);
      }
      lastTapCommit.set(tapChannel, tf);
    }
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
  return { width, height, dims, mean, frames, perFrameSettle };
}
