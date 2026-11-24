// Camera-motion artifact probe for the Sponza example (dev-only diagnostic).
//
//   const probe = await (await import("/integrated/sponza/motion-probe.js")).createMotionProbe();
//   await probe.walk();                       // upper corridor, 3 m/s, view swinging +-25 deg
//   await probe.walk({ speed: 7.5 });         // sprint
//   await probe.walk({ apply, revert });      // A/B a setting
//
// Method: a continuous camera path is rendered pipelined (like the live loop, no GPU
// waits). Each presented frame is captured inside the task that submitted it (the
// only moment a WebGPU canvas texture is readable). Sampled frames are compared with
// the same pose rendered static until converged. relPct = share of pixels with
// |moving - converged| > max(6/255, 30% of converged luma): temporal error the eye
// sees as shimmer / flashing while moving and settling when the camera stops.
export async function createMotionProbe({ exposureLog = -9.6 } = {}) {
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
  if (exposureLog !== null) {
    renderer.setExposureSettings({ minAdaptedLogLuminance: exposureLog, maxAdaptedLogLuminance: exposureLog + 0.01 });
  }
  // Capture hook: canvas texture acquired + queue submit in the same task.
  const context = canvas.getContext("webgpu");
  const queue = renderer.device.queue;
  const hook = (window.__motionProbeHook ??= { acquired: false, tag: -1, sink: null, keep: null });
  if (!context.__motionProbe) {
    const get = context.getCurrentTexture.bind(context);
    context.getCurrentTexture = () => { hook.acquired = true; return get(); };
    const submit = queue.submit.bind(queue);
    queue.submit = (buffers) => {
      const result = submit(buffers);
      if (hook.acquired) {
        hook.acquired = false;
        if (hook.sink) hook.sink.push({ tag: hook.tag, bitmap: !hook.keep || hook.keep.has(hook.tag) ? createImageBitmap(canvas) : null });
      }
      return result;
    };
    context.__motionProbe = true;
  }
  const g = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  g.canvas.width = W; g.canvas.height = H;
  const luma = (bitmap) => {
    g.drawImage(bitmap, 0, 0);
    const d = g.getImageData(0, 0, W, H).data, L = new Float32Array(W * H);
    for (let i = 0, j = 0; i < L.length; i++, j += 4) L[i] = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2];
    return L;
  };
  const pose = (p, t) => { camera.position.set(p[0], p[1], p[2]); camera.lookAt({ x: t[0], y: t[1], z: t[2] }); camera.update(); };
  const sync = async (n) => {
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 300; k++) {
        const fc = renderer.frame_count;
        renderer.render(scene, camera, 1 / 60);
        await queue.onSubmittedWorkDone();
        if (renderer.frame_count > fc) break;
      }
    }
  };
  /** Converged reference of a pose: static frames, keep the last presented image. */
  const reference = async (p, settle = 30) => {
    pose(...p);
    hook.sink = [];
    hook.keep = new Set([-2]);
    hook.tag = -1;
    await sync(settle - 1);
    hook.tag = -2;
    await sync(1);
    const last = hook.sink[hook.sink.length - 1];
    hook.sink = null; hook.keep = null;
    return last ? await last.bitmap : null;
  };
  /** Pipelined run over path(i); returns presented bitmaps keyed by path index. */
  const run = async (path, n, keep = null) => {
    hook.sink = [];
    hook.keep = keep ? new Set(keep) : null;
    let i = 0, guard = 0;
    while (i < n && guard < n * 400) {
      guard++;
      pose(...path(i));
      hook.tag = i;
      const before = hook.sink.length;
      renderer.render(scene, camera, 1 / 60);
      if (hook.sink.length > before) i++;
      await new Promise((r) => setTimeout(r, 0));
    }
    await queue.onSubmittedWorkDone();
    const frames = new Map();
    for (const f of hook.sink) if (f.bitmap) frames.set(f.tag, await f.bitmap);
    hook.sink = null; hook.keep = null;
    return frames;
  };
  let lastCounts = null, lastLuma = null;
  const score = (frames, refs) => {
    let bad = 0, total = 0;
    const per = [];
    lastCounts = new Uint16Array(W * H);
    for (const [i, ref] of refs) {
      if (!frames.has(i)) throw new Error(`moving frame ${i} missing`);
      const r = luma(ref), m = luma(frames.get(i));
      let e = 0, mean = 0, mm = 0;
      for (let k = 0; k < r.length; k++) {
        mean += r[k]; mm += m[k];
        if (Math.abs(m[k] - r[k]) > Math.max(6, 0.3 * r[k])) { e++; lastCounts[k]++; }
      }
      if (mean / r.length < 2 || mm / r.length < 2) throw new Error(`frame ${i} is black; capture failed`);
      per.push(+((e / r.length) * 100).toFixed(2));
      bad += e; total += r.length; lastLuma = r;
    }
    return { relPct: +((bad / total) * 100).toFixed(2), per };
  };
  /** Upper-floor corridor walk: forward at `speed` m/s, yaw swinging +-yawAmp deg. */
  const corridor = (speed = 3, yawAmp = 25) => (i) => {
    const t = i / 60;
    const yaw = ((yawAmp * Math.sin((2 * Math.PI * t) / 1.5)) * Math.PI) / 180;
    const pitch = -0.08 + 0.04 * Math.sin((2 * Math.PI * t) / 0.9);
    const P = [-9.5 + speed * t, 5 + 0.03 * Math.sin(2 * Math.PI * t * 2), 3.5];
    return [P, [P[0] + Math.cos(yaw) * Math.cos(pitch), P[1] + Math.sin(pitch), P[2] + Math.sin(yaw) * Math.cos(pitch)]];
  };
  const refCache = new Map();
  const walk = async ({ speed = 3, yawAmp = 25, samples = [40, 70, 100, 130, 160, 190, 220, 250], label = "base", apply, revert } = {}) => {
    // References are per configuration: pass a distinct label with apply/revert.
    const path = corridor(speed, yawAmp);
    const key = `${label}/${speed}/${yawAmp}/${samples.join(",")}`;
    apply?.();
    try {
      if (!refCache.has(key)) {
        const refs = new Map();
        for (const i of samples) refs.set(i, await reference(path(i)));
        refCache.set(key, refs);
      }
      pose(...path(0));
      await sync(40);
      const frames = await run(path, Math.max(...samples) + 1, samples);
      try { return score(frames, refCache.get(key)); }
      finally { for (const b of frames.values()) b.close(); }
    } finally { revert?.(); }
  };
  /** Build references in chunks (each call must stay under the 30 s tool limit). */
  const prepare = async ({ speed = 3, yawAmp = 25, samples = [40, 70, 100, 130, 160, 190, 220, 250], label = "base", from = 0, count = 4 } = {}) => {
    const path = corridor(speed, yawAmp);
    const key = `${label}/${speed}/${yawAmp}/${samples.join(",")}`;
    const refs = refCache.get(key) ?? new Map();
    for (const i of samples.slice(from, from + count)) refs.set(i, await reference(path(i)));
    refCache.set(key, refs);
    return refs.size;
  };
  const heat = (scale = 0.4) => {
    const w = Math.round(W * scale), h = Math.round(H * scale), s = 1 / scale;
    const o = document.createElement("canvas"); o.width = w; o.height = h;
    const og = o.getContext("2d"), img = og.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = 0;
      for (let dy = 0; dy < Math.ceil(s); dy++) for (let dx = 0; dx < Math.ceil(s); dx++)
        m = Math.max(m, lastCounts[Math.min(H - 1, Math.floor(y * s) + dy) * W + Math.min(W - 1, Math.floor(x * s) + dx)]);
      const base = lastLuma[Math.floor(y * s) * W + Math.floor(x * s)] * 0.5, t = Math.min(1, m / 3), k = (y * w + x) * 4;
      img.data[k] = base + (255 - base) * t; img.data[k + 1] = base * (1 - t); img.data[k + 2] = base * (1 - t); img.data[k + 3] = 255;
    }
    og.putImageData(img, 0, 0);
    return o.toDataURL("image/jpeg", 0.7);
  };
  const giScreen = () => {
    const seen = new WeakSet(), q = [[renderer, 0]];
    while (q.length) {
      const [o, d] = q.shift();
      if (!o || typeof o !== "object" || seen.has(o) || ArrayBuffer.isView(o)) continue;
      seen.add(o);
      if ("rawGridRegion" in o && "policy" in o) return o;
      if (d > 6) continue;
      for (const v of (o instanceof Map ? [...o.values()] : Object.values(o)).slice(0, 200)) if (v && typeof v === "object") q.push([v, d + 1]);
    }
    return null;
  };
  return { renderer, scene, camera, pose, sync, reference, run, score, corridor, walk, prepare, heat, giScreen, refCache, luma };
}
