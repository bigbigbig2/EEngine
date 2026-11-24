// Camera-motion flicker probe for the Sponza example (dev-only diagnostic).
// Usage in the browser console after the scene is ready:
//   const probe = await (await import("/integrated/sponza/flicker-probe.js")).createFlickerProbe();
//   await probe.flip();                       // strafe 2.5 cm/frame, default view
//   await probe.flip({ apply: () => ..., revert: () => ... });
// Metric: render a continuous camera move, capture frames N..N+5, then let each
// pose converge while static and capture a reference. Per-pixel signed error
// (moving - converged). "flipPct" = pixels whose error exceeds the threshold
// with opposite sign on consecutive frames, i.e. real temporal flicker, not
// texture sliding or lag. "samesignPct" = consistent bias (smear/lag).
export async function createFlickerProbe(options = {}) {
  const demo = window.sponzaDemo;
  const renderer = window.rendererDevTools.inspectRenderer();
  const original = renderer.render;
  let args = null;
  renderer.render = function (...a) { args = a; return original.apply(this, a); };
  for (let i = 0; i < 50 && !args; i++) await new Promise((r) => setTimeout(r, 100));
  renderer.render = original;
  if (!args) throw new Error("No render call observed; is the demo running?");
  demo.setPaused(true);
  const [scene, camera] = args;
  const canvas = document.querySelector("canvas");
  const W = canvas.width, H = canvas.height;
  const copy = document.createElement("canvas");
  copy.width = W; copy.height = H;
  const g = copy.getContext("2d", { willReadFrequently: true });
  let want = false, got = false;
  renderer.onFrameFinished.add(() => { if (want) { g.drawImage(canvas, 0, 0); want = false; got = true; } });
  const luma = () => {
    const d = g.getImageData(0, 0, W, H).data, L = new Float32Array(W * H);
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
    return L;
  };
  const pose = (p, t) => { camera.position.set(p[0], p[1], p[2]); camera.lookAt({ x: t[0], y: t[1], z: t[2] }); camera.update(); };
  const frame = async (capture) => {
    want = !!capture; got = false;
    for (let k = 0; k < 300; k++) {
      const ok = renderer.render(scene, camera, 1 / 60);
      await renderer.device.queue.onSubmittedWorkDone();
      if (ok && (!capture || got)) return;
    }
    throw new Error("render never completed");
  };
  if (options.lockExposure !== false) {
    renderer.setExposureSettings({ minAdaptedLogLuminance: -4.4, maxAdaptedLogLuminance: -4.39 });
  }
  let lastCounts = null, lastLuma = null;
  const state = { errors: null, moving: null, refs: null };
  const heat = (scale = 0.2) => {
    const w = Math.round(W * scale), h = Math.round(H * scale), s = Math.round(1 / scale);
    const o = document.createElement("canvas"); o.width = w; o.height = h;
    const og = o.getContext("2d"), img = og.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = 0;
      for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) m = Math.max(m, lastCounts[Math.min(H - 1, y * s + dy) * W + Math.min(W - 1, x * s + dx)]);
      const base = lastLuma[y * s * W + x * s] * 0.4, t = Math.min(1, m / 2), k = (y * w + x) * 4;
      img.data[k] = base + (255 - base) * t; img.data[k + 1] = base * (1 - t) + (m > 0 ? 60 * t : 0); img.data[k + 2] = base * (1 - t); img.data[k + 3] = 255;
    }
    og.putImageData(img, 0, 0);
    return o.toDataURL("image/jpeg", 0.7);
  };
  /** Continuous camera move; measures flicker against per-pose converged references. */
  const flip = async ({
    from = [-10.25, 4.99, 0.4], to = [-9.25, 5.06, 0.4], move = [0, 0, 0.025], yawDegrees = 0,
    first = 20, count = 6, settle = 30, threshold = 8, apply, revert
  } = {}) => {
    const at = (i) => {
      const p = [from[0] + move[0] * i, from[1] + move[1] * i, from[2] + move[2] * i];
      const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]], a = (yawDegrees * i * Math.PI) / 180;
      const r = [d[0] * Math.cos(a) - d[2] * Math.sin(a), d[1], d[0] * Math.sin(a) + d[2] * Math.cos(a)];
      return [p, [p[0] + r[0], p[1] + r[1], p[2] + r[2]]];
    };
    apply?.();
    try {
      pose(...at(0));
      for (let i = 0; i < settle; i++) await frame(false);
      const moving = [];
      for (let i = 1; i < first + count; i++) { pose(...at(i)); await frame(i >= first); if (i >= first) moving.push(luma()); }
      const errors = [];
      for (let n = 0; n < count; n++) {
        pose(...at(first + n));
        for (let k = 0; k < settle; k++) await frame(false);
        await frame(true);
        const ref = luma(), e = new Float32Array(ref.length);
        for (let k = 0; k < ref.length; k++) e[k] = moving[n][k] - ref[k];
        errors.push(e); lastLuma = ref;
      }
      state.errors = errors;
      let flips = 0, same = 0;
      lastCounts = new Uint16Array(W * H);
      for (let j = 0; j + 1 < errors.length; j++) {
        const a = errors[j], b = errors[j + 1];
        for (let k = 0; k < a.length; k++) {
          if (Math.abs(a[k]) > threshold && Math.abs(b[k]) > threshold) {
            if (a[k] * b[k] < 0) { flips++; lastCounts[k]++; } else same++;
          }
        }
      }
      const n = W * H * (errors.length - 1);
      return { flipPct: +((flips / n) * 100).toFixed(3), samesignPct: +((same / n) * 100).toFixed(3) };
    } finally { revert?.(); }
  };
  /** Static converged sharpness: mean |gradient| of luma (higher = sharper). */
  const sharpness = async ({ settle = 40 } = {}) => {
    for (let i = 0; i < settle; i++) await frame(false);
    await frame(true);
    const L = luma(); let s = 0;
    for (let y = 1; y < H; y++) for (let x = 1; x < W; x++) { const i = y * W + x; s += Math.abs(L[i] - L[i - 1]) + Math.abs(L[i] - L[i - W]); }
    return +(s / (W * H)).toFixed(3);
  };
  /** Bitmap-based luma (works with pipelined frames). */
  const bmpLuma = (bmp) => {
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, W, H).data, L = new Float32Array(W * H);
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
    return L;
  };
  /** Pipelined (non-blocking) run: one presented frame per pose, like the live loop. */
  const pipelined = async (at, n) => {
    const out = [];
    let i = 0, guard = 0;
    while (i < n && guard < n * 400) {
      guard++;
      pose(...at(i));
      const fc = renderer.frame_count;
      renderer.render(scene, camera, 1 / 60);
      if (renderer.frame_count > fc) { out.push({ i, bmp: createImageBitmap(canvas) }); i++; }
      await new Promise((r) => setTimeout(r, 0));
    }
    await renderer.device.queue.onSubmittedWorkDone();
    for (const f of out) f.bmp = await f.bmp;
    return out;
  };
  /**
   * Fast-motion test. Default: yaw 4 deg/frame (fast mouse flick) from the atrium.
   * Each sampled moving frame is compared with the same pose converged while static.
   * relPct = pixels with |moving - converged| > max(6/255, 30%) of the converged luma.
   * Pass {move:[0,0,0.125], yaw:0} for a 7.5 m/s sprint strafe.
   */
  const fast = async ({
    from = [-10.25, 4.99, 0.4], yaw = 4, move = [0, 0, 0], frames = 13, samples = [10, 12],
    warm = 80, settle = 30, apply, revert
  } = {}) => {
    const at = (i) => {
      const a = (i * yaw * Math.PI) / 180 - 0.5;
      const p = [from[0] + move[0] * i, from[1] + move[1] * i, from[2] + move[2] * i];
      return [p, [p[0] + Math.cos(a), p[1] + 0.07, p[2] + Math.sin(a)]];
    };
    apply?.();
    try {
      pose(...at(0));
      for (let i = 0; i < warm; i++) await frame(false);
      const run = await pipelined(at, frames);
      let rel = 0, abs8 = 0, total = 0;
      lastCounts = new Uint16Array(W * H);
      for (const i of samples) {
        pose(...at(i));
        for (let k = 0; k < settle; k++) await frame(false);
        const ref = bmpLuma(await createImageBitmap(canvas));
        const mov = bmpLuma(run.find((f) => f.i === i).bmp);
        for (let k = 0; k < ref.length; k++) {
          const a = Math.abs(mov[k] - ref[k]);
          if (a > 8) abs8++;
          if (a > Math.max(6, 0.3 * ref[k])) { rel++; lastCounts[k]++; }
        }
        total += ref.length; lastLuma = ref;
      }
      return { relPct: +((rel / total) * 100).toFixed(2), over8Pct: +((abs8 / total) * 100).toFixed(2) };
    } finally { revert?.(); }
  };
  /** Live GI screen-pass owner (policy: screenDistance / temporalAlpha / ...), if any. */
  const giScreen = () => {
    const seen = new WeakSet(), q = [[renderer, 0]];
    while (q.length) {
      const [o, d] = q.shift();
      if (!o || typeof o !== "object" || seen.has(o) || ArrayBuffer.isView(o)) continue;
      seen.add(o);
      if ("rawGridRegion" in o && "policy" in o) return o;
      if (d > 6) continue;
      const entries = o instanceof Map ? [...o.values()] : Object.values(o);
      for (const v of entries.slice(0, 200)) if (v && typeof v === "object") q.push([v, d + 1]);
    }
    return null;
  };
  return { renderer, scene, camera, pose, frame, flip, fast, giScreen, heat, sharpness, state, fsr3: renderer._defaultViewState?.fsr3 };
}
