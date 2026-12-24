// The engine's own SDR display transform, evaluated on the CPU so Cycles / EEVEE renders can be shown through
// exactly the same exposure, sharpening, grade and tone curve as the engine frame (SurfacePresentPass):
//   hdr709 (pre-exposure removed) -> * exposure -> Rec.2020 -> RCAS (present sharpening) -> LogC coord
//   -> 32^3 display LUT (buildSdrDisplayLut: grade + GT7 / AgX / ... + sRGB OETF, rgba8unorm) -> trilinear.
// Not implemented (all off in the comparison ranges; reported if active): chromatic aberration, local exposure,
// bloom / lens dirt, vignette, film grain. Dither is skipped (sub-LSB).
// The grading math is imported from the compiled engine (engine/.test-dist), never re-derived here.
import { existsSync, readFileSync } from "node:fs";
import { contentHash } from "../../../engine/tools/asset-compiler-store.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { unsupportedDisplayEffects } from "./display-guard.mjs";
import { verifyTestBuild } from "../../test-build.mjs";

const M709_TO_2020 = [
  [0.627404, 0.329282, 0.0433136],
  [0.069097, 0.91954, 0.0113612],
  [0.0163916, 0.0880132, 0.895595]
];
const LOGC_BLACK = 0.064037658;
const LOGC_INV_SPAN = 1 / (1 - LOGC_BLACK);
const linearToLogc = (x) => (0.244161 * Math.log2(5.555556 * Math.max(0, x) + 0.047996)) / Math.log2(10) + 0.386036;
const lutCoord = (x) => Math.min(1, Math.max(0, (linearToLogc(x) - LOGC_BLACK) * LOGC_INV_SPAN));

/** In-page: everything the present pass needs to know about the current frame's display transform. */
export async function captureDisplayState(session) {
  return session.page.evaluate(() => {
    const bridge = globalThis.__EENGINE_ECP__;
    const r = bridge?.renderer, s = bridge?.scene;
    if (!r || !s) throw new Error("bridge has no renderer / scene");
    const post = JSON.parse(JSON.stringify(s.postProcess.snapshot ?? {}));
    const revision = s.postProcess.revision ?? 0;
    const toneMapping = revision > 1 ? post.colorGrading?.toneMapping : r._displayToneMappingExplicit ? r._displayToneMapping : post.colorGrading?.toneMapping;
    if (post.colorGrading) post.colorGrading.toneMapping = toneMapping;
    return {
      viewFrame: r.inspectAuditProducts()?.frameIndex ?? null,
      autoExposure: r.autoExposureEnabled === true,
      fixedExposure: r.fixedExposure,
      displayExposure: r.displayExposure ?? 1,
      toneMapping,
      post,
      // Effective state, not the scene setting: the page may switch bloom off on the renderer (R0 guard fix).
      effective: {
        bloom: r.bloom_enabled === true,
        depthOfField: post.depthOfField?.enabled === true,
        motionBlur: post.motionBlur?.enabled === true,
        isUpscaling: r._defaultViewState?.temporalPolicy === "upscale",
        temporalBypass: r._defaultViewState?.temporalPolicy === "bypass"
      }
    };
  });
}

let modules = null;
async function engineModules(repoRoot) {
  if (modules) return modules;
  await verifyTestBuild(repoRoot);
  const dist = resolve(repoRoot, "engine/.test-dist");
  const grading = resolve(dist, "render/surface/DisplayColorGrading.js");
  if (!existsSync(grading)) throw new Error("engine/.test-dist missing: run `npm --prefix engine run build:test`");
  const g = await import(pathToFileURL(grading).href);
  let packRcas = null;
  try { packRcas = (await import(pathToFileURL(resolve(dist, "render/surface/SurfacePresentPass.js")).href)).packPresentRcasStrength; } catch { packRcas = null; }
  modules = { g, packRcas };
  return modules;
}

/**
 * Build the display transform for one captured frame. Returns { apply(hdr709, w, h) -> Uint8Array RGBA, info }.
 * `exposure` = engine adapted exposure for the frame (fixed-exposure ranges: renderer.fixedExposure).
 */
export async function engineDisplayTransform(repoRoot, state, mode = "standard") {
  if (mode === "source") throw new Error("Source OCIO unavailable; use the offline source image only");
  if (mode === "linear") return {
    info: { mode, units: "linear-rec709" },
    apply(hdr, width, height) {
      if (hdr.length !== width * height * 3) throw new Error("display input grid mismatch");
      return Float32Array.from(hdr);
    }
  };
  if (mode !== "standard") throw new Error("Unknown display mode: " + mode);
  const { g, packRcas } = await engineModules(repoRoot);
  if (state.autoExposure) throw new Error("engine display transform needs a fixed-exposure frame (auto exposure is GPU-adapted)");
  const post = state.post ?? {};
  const cg = post.colorGrading ?? {};
  const options = g.colorGradingOptionsFromSettings(cg);
  const N = 32;
  const lut = g.buildSdrDisplayLut(N, options);
  const exposure = state.fixedExposure * (state.displayExposure ?? 1);
  const ff = post.filmFinish ?? {};
  // Mirror FrameProgramLowering.ts: rcasSharpness & rcasAtNative live on post.filmFinish (legacy fallback: cg).
  const rcasAtNative = ff.rcasAtNative ?? cg.rcasAtNative ?? false;
  const rcasAllowed =
    state.effective?.temporalBypass !== true &&
    state.effective?.isUpscaling !== true && rcasAtNative === true;
  const rawRcas = rcasAllowed ? (ff.rcasSharpness ?? cg.rcasSharpness ?? post.rcasSharpness ?? 0.55) : 0;
  const rcas = rawRcas > 0 && packRcas ? packRcas(rawRcas) : 0;
  const unsupported = unsupportedDisplayEffects(state);
  // An effect the CPU transform does not reproduce would be applied to the engine frame only: the comparison would be
  // silently invalid. Reporting is not enough (plan V2 §2.9 R0 guard fix).
  if (unsupported.length) throw new Error(`INVALID display state: unsupported effects active: ${unsupported.join(", ")}`);
  const info = { exposure, toneMapping: state.toneMapping ?? "engine", rcasStrength: rcas, lutSize: N, unsupported,
    lutHash: contentHash(lut), implementationHash: contentHash(readFileSync(import.meta.filename)) };

  const sample = (r, gg, b, out, o) => {
    const fx = r * (N - 1), fy = gg * (N - 1), fz = b * (N - 1);
    const x0 = Math.min(N - 2, Math.floor(fx)), y0 = Math.min(N - 2, Math.floor(fy)), z0 = Math.min(N - 2, Math.floor(fz));
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    for (let c = 0; c < 3; c++) {
      const at = (x, y, z) => lut[((z * N + y) * N + x) * 4 + c];
      const c00 = at(x0, y0, z0) * (1 - tx) + at(x0 + 1, y0, z0) * tx;
      const c10 = at(x0, y0 + 1, z0) * (1 - tx) + at(x0 + 1, y0 + 1, z0) * tx;
      const c01 = at(x0, y0, z0 + 1) * (1 - tx) + at(x0 + 1, y0, z0 + 1) * tx;
      const c11 = at(x0, y0 + 1, z0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1, z0 + 1) * tx;
      const v = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
      out[o + c] = Math.max(0, Math.min(255, Math.round(v)));
    }
    out[o + 3] = 255;
  };

  function apply(hdr709, w, h) {
    const n = w * h;
    if (hdr709.length !== n * 3) throw new Error("display input grid mismatch");
    const x2020 = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const r = hdr709[i * 3] * exposure, gg = hdr709[i * 3 + 1] * exposure, b = hdr709[i * 3 + 2] * exposure;
      const fin = Number.isFinite(r) && Number.isFinite(gg) && Number.isFinite(b);
      for (let k = 0; k < 3; k++) {
        const m = M709_TO_2020[k];
        x2020[i * 3 + k] = fin ? Math.max(0, m[0] * r + m[1] * gg + m[2] * b) : 0;
      }
    }
    const out = new Uint8Array(n * 4);
    const px = new Float32Array(3);
    const luma2 = (v) => v[2] * 0.5 + (v[0] * 0.5 + v[1]);
    const get = (x, y) => { const i = (Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 3; return [x2020[i], x2020[i + 1], x2020[i + 2]]; };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let e = [x2020[i * 3], x2020[i * 3 + 1], x2020[i * 3 + 2]];
        if (rcas > 0) {
          // Port of SurfacePresentPass RCAS (tone-mapped domain, inverse-mapped back).
          const b = get(x, y - 1), d = get(x - 1, y), f = get(x + 1, y), hh = get(x, y + 1);
          const bl = luma2(b), dl = luma2(d), el = luma2(e), fl = luma2(f), hl = luma2(hh);
          const range = Math.max(bl, dl, el, fl, hl) - Math.min(bl, dl, el, fl, hl);
          const rawNoise = 0.25 * (bl + dl + fl + hl) - el;
          const noiseNorm = range > 1e-6 ? Math.min(1, Math.max(0, Math.abs(rawNoise) / range)) : 0;
          const noise = -0.5 * noiseNorm + 1;
          const tm = (v) => v.map((c) => c / (1 + c));
          const bn = tm(b), dn = tm(d), en = tm(e), fn = tm(f), hn = tm(hh);
          let lobeMax = -Infinity;
          for (let c = 0; c < 3; c++) {
            const rmin = Math.min(bn[c], dn[c], fn[c], hn[c], en[c]);
            const rmax = Math.max(bn[c], dn[c], fn[c], hn[c], en[c]);
            const hitMin = rmin / Math.max(4 * rmax, 1e-6);
            const hitMax = (1 - rmax) / Math.min(4 * rmin - 4, -1e-6);
            lobeMax = Math.max(lobeMax, Math.max(-hitMin, hitMax));
          }
          let lobe = Math.max(-0.1875, Math.min(lobeMax, 0)) * rcas * noise;
          const den = Math.max(4 * lobe + 1, 0.25);
          e = [0, 1, 2].map((c) => {
            const s = Math.min(0.999985, Math.max(0, (lobe * (bn[c] + dn[c] + fn[c] + hn[c]) + en[c]) / den));
            return s / Math.max(1 - s, 1.5e-5);
          });
        }
        sample(lutCoord(e[0]), lutCoord(e[1]), lutCoord(e[2]), out, i * 4);
      }
    }
    void px;
    return out;
  }
  return { apply, info };
}
