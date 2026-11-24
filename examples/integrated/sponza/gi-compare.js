// GI source comparison (dev-only): screen-probe D vs world-clipmap irradiance, and
// probe confidence (accumulated traces / cap) static vs moving. Needs the DIAG-COMPARE
// mode of gi_screen reconstruct (GiScreen.diagMode).
//   const c = await (await import("/integrated/sponza/gi-compare.js")).createGiCompare(probe);
//   await c.compare(pose)       -> world / probe luminance ratio distribution
//   await c.confidence(path, ids)
function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

export async function createGiCompare(probe) {
  const renderer = probe.renderer;
  const screen = () => [...renderer.worldStates.values()].filter((s) => s?.gi)
    .flatMap((s) => [...s.gi.views.values()].map((v) => v.screen)).find(Boolean) ?? null;
  const readD = async () => {
    const texture = screen().diffuse;
    const device = renderer.device;
    const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const halves = new Uint16Array(buffer.getMappedRange().slice(0));
    buffer.unmap(); buffer.destroy();
    const n = texture.width * texture.height, Y = new Float32Array(n), depth = new Float32Array(n), rgb = new Float32Array(n * 3);
    for (let y = 0; y < texture.height; y++) for (let x = 0; x < texture.width; x++) {
      const at = y * (bytesPerRow / 2) + x * 4, k = y * texture.width + x;
      const r = decodeHalf(halves[at]), g = decodeHalf(halves[at + 1]), b = decodeHalf(halves[at + 2]);
      rgb[k * 3] = r; rgb[k * 3 + 1] = g; rgb[k * 3 + 2] = b;
      Y[k] = lum(r, g, b); depth[k] = decodeHalf(halves[at + 3]);
    }
    return { width: texture.width, height: texture.height, Y, rgb, depth };
  };
  const quant = (values, qs) => { const s = values.filter(Number.isFinite).sort((a, b) => a - b); return qs.map((q) => +(s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? NaN).toFixed(3)); };
  const withMode = async (mode, frames, fn) => {
    const s = screen(), old = s.diagMode;
    s.diagMode = mode;
    try { await probe.sync(frames); return await fn(); } finally { s.diagMode = old; }
  };
  /** Converged D with the probes (mode 0) vs world clipmap irradiance only (mode 1). */
  const compare = async (pose, settle = 90) => {
    probe.pose(...pose);
    const a = await withMode(0, settle, readD);
    const b = await withMode(1, settle, readD);
    const ratios = [], rr = [], bb = [];
    let sa = 0, sb = 0, n = 0, far = 0;
    for (let k = 0; k < a.Y.length; k++) {
      if (!(a.depth[k] > 0) || !(b.depth[k] > 0) || !(a.Y[k] > 1e-6)) continue;
      const r = b.Y[k] / a.Y[k];
      ratios.push(r); sa += a.Y[k]; sb += b.Y[k]; n++;
      if (r < 0.5 || r > 2) far++;
      const ra = a.rgb[k * 3] / Math.max(1e-9, a.rgb[k * 3 + 2]), rb = b.rgb[k * 3] / Math.max(1e-9, b.rgb[k * 3 + 2]);
      rr.push(rb / ra);
    }
    return { pixels: n, meanRatio: +(sb / sa).toFixed(3), ratioP10_50_90: quant(ratios, [0.1, 0.5, 0.9]),
      outside0_5to2Pct: +((far / n) * 100).toFixed(1), redBlueRatioP50: quant(rr, [0.5])[0] };
  };
  /** Mean probe confidence: static (converged) and along a path stepped frame by frame. */
  const confidence = async (path, ids) => {
    const s = screen(), oldMode = s.diagMode, oldPolicy = s.policy;
    s.diagMode = 2; s.policy = { ...oldPolicy, temporalAlpha: 1 };
    const mean = (d) => { let t = 0, n = 0, low = 0; for (let k = 0; k < d.Y.length; k++) if (d.depth[k] > 0) { t += d.Y[k]; n++; if (d.Y[k] < 0.5) low++; } return [+(t / n).toFixed(3), +((low / n) * 100).toFixed(1)]; };
    try {
      const out = { moving: {}, static: {} };
      probe.pose(...path(0)); await probe.sync(60);
      const last = Math.max(...ids);
      for (let i = 1; i <= last; i++) { probe.pose(...path(i)); await probe.sync(1); if (ids.includes(i)) out.moving[i] = mean(await readD()); }
      for (const i of ids) { probe.pose(...path(i)); await probe.sync(60); out.static[i] = mean(await readD()); }
      return out;
    } finally { s.diagMode = oldMode; s.policy = oldPolicy; }
  };
  /** Fraction of D texels from the world fallback (mode 3 marker = 1) and probe
   * confidence (mode 2), static vs stepped along a path. alpha 1 so D = this frame. */
  const fallback = async (path, ids, mode = 3) => {
    const s = screen(), oldMode = s.diagMode, oldPolicy = s.policy;
    s.diagMode = mode; s.policy = { ...oldPolicy, temporalAlpha: 1 };
    const stat = (d) => { let n = 0, hit = 0, sum = 0; for (let k = 0; k < d.Y.length; k++) if (d.depth[k] > 0) { n++; sum += d.Y[k]; if (d.Y[k] > 0.5) hit++; } return { fallbackOrHighPct: +((hit / n) * 100).toFixed(2), mean: +(sum / n).toFixed(3) }; };
    try {
      const out = { moving: {}, static: {} };
      probe.pose(...path(0)); await probe.sync(60);
      const last = Math.max(...ids);
      for (let i = 1; i <= last; i++) { probe.pose(...path(i)); await probe.sync(1); if (ids.includes(i)) out.moving[i] = stat(await readD()); }
      for (const i of ids) { probe.pose(...path(i)); await probe.sync(60); out.static[i] = stat(await readD()); }
      return out;
    } finally { s.diagMode = oldMode; s.policy = oldPolicy; }
  };
  return { screen, readD, compare, confidence, fallback };
}
