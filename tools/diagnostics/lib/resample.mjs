// Resolution-alignment resampler for diagnostics under FSR3 / dynamic render scale (< 1.0x).
// Output HDR (linear_hdr) lives at display resolution (dstW x dstH), whereas internal G-buffer / deferred term_* /
// velocity / depth_linear channels live at render resolution (srcW x srcH). Resampling aligns internal products onto
// the output pixel grid and scales pixel-space motion vectors accordingly.

/**
 * Resample a packed planar TypedArray from (srcW x srcH) to (dstW x dstH).
 * - mode: "bilinear" (default for Float32Array) or "nearest" (default for integer arrays / IDs).
 * - scaleValues: optional per-component multiplier (e.g. [dstW / srcW, dstH / srcH] for pixel-space velocity).
 */
export function resamplePlane(src, srcW, srcH, dstW, dstH, components = 1, options = {}) {
  if (!src) return null;
  const isFloat = src instanceof Float32Array || src instanceof Float64Array;
  const mode = options.mode ?? (isFloat ? "bilinear" : "nearest");
  const scale = options.scaleValues ?? null;
  if (srcW === dstW && srcH === dstH) {
    if (!scale) return src;
    const out = new src.constructor(src.length);
    for (let i = 0; i < src.length; i += components) {
      for (let c = 0; c < components; c++) out[i + c] = src[i + c] * (scale[c] ?? 1);
    }
    return out;
  }
  const Ctor = isFloat ? Float32Array : src.constructor;
  const out = new Ctor(dstW * dstH * components);
  const rx = srcW / dstW;
  const ry = srcH / dstH;
  if (mode === "nearest" || !isFloat) {
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.max(0, Math.floor((y + 0.5) * ry)));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, Math.max(0, Math.floor((x + 0.5) * rx)));
        const si = (sy * srcW + sx) * components;
        const di = (y * dstW + x) * components;
        for (let c = 0; c < components; c++) {
          const v = src[si + c];
          out[di + c] = scale ? v * (scale[c] ?? 1) : v;
        }
      }
    }
    return out;
  }
  for (let y = 0; y < dstH; y++) {
    const fy = (y + 0.5) * ry - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < dstW; x++) {
      const fx = (x + 0.5) * rx - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const wx = Math.max(0, Math.min(1, fx - x0));
      const i00 = (y0 * srcW + x0) * components;
      const i10 = (y0 * srcW + x1) * components;
      const i01 = (y1 * srcW + x0) * components;
      const i11 = (y1 * srcW + x1) * components;
      const di = (y * dstW + x) * components;
      const w00 = (1 - wx) * (1 - wy);
      const w10 = wx * (1 - wy);
      const w01 = (1 - wx) * wy;
      const w11 = wx * wy;
      for (let c = 0; c < components; c++) {
        const v00 = src[i00 + c], v10 = src[i10 + c], v01 = src[i01 + c], v11 = src[i11 + c];
        let v;
        if (Number.isFinite(v00) && Number.isFinite(v10) && Number.isFinite(v01) && Number.isFinite(v11)) {
          v = v00 * w00 + v10 * w10 + v01 * w01 + v11 * w11;
        } else {
          const sx = wx < 0.5 ? x0 : x1, sy = wy < 0.5 ? y0 : y1;
          v = src[(sy * srcW + sx) * components + c];
        }
        out[di + c] = scale ? v * (scale[c] ?? 1) : v;
      }
    }
  }
  return out;
}

export function resampleUint32Nearest(src, srcW, srcH, dstW, dstH) {
  if (!src) return null;
  if (srcW === dstW && srcH === dstH) return Uint32Array.from(src);
  const out = new Uint32Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) * srcH) / dstH));
    const sRow = sy * srcW;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) * srcW) / dstW));
      out[dRow + x] = src[sRow + sx];
    }
  }
  return out;
}
