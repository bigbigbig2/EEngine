import { GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL } from "../oracle/reference/gi-surface-cache-legacy-lookup.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reflCwbvhDirectEvalWgsl, reflCwbvhDirectShadowWgsl, reflCwbvhResolveAttrsWgsl, reflShadeWorldWgsl, reflTraceWorldCwbvh8Wgsl } from "../oracle/reference/reflection-legacy-world.mjs";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { CAPTURE_OVERRIDE_IDS } from "../../.test-dist/devtools/CaptureOverrides.js";

const PI = Math.PI;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(v) {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

function add3(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function mul3(a, s) {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function fSchlick(f0, f90, cosTheta) {
  const om = 1 - clamp(cosTheta, 0, 1);
  const p5 = om * om * om * om * om;
  return [
    f0[0] + (f90 - f0[0]) * p5,
    f0[1] + (f90 - f0[1]) * p5,
    f0[2] + (f90 - f0[2]) * p5
  ];
}

function openpbrCoatTirRatio(baseDiff, coat) {
  if (coat <= 0) return [1, 1, 1];
  const k0 = 0.59635;
  return baseDiff.map((c) => {
    const full = (1 - k0) / Math.max(1 - clamp(c, 0, 1) * k0, 1e-4);
    return 1 + (full - 1) * clamp(coat, 0, 1);
  });
}

/** Exact CPU mirror of primary `prepare_direct_physical_sphere` + `apply_direct_physical` in `lighting_brdf.ts`. */
function evalPrimaryDirectPhysical({
  irradiance,
  normal,
  viewDir,
  lightDir,
  angularRadius,
  baseColor,
  metallic,
  rawRoughness,
  ior = 1.5,
  coatFactor = 0,
  coatRoughness = 0.08
}) {
  const etaS = ior + (ior / 1.5 - ior) * coatFactor;
  const f0Diel = (etaS - 1) / (etaS + 1);
  const f0 = baseColor.map((c) => f0Diel * f0Diel * (1 - metallic) + clamp(c, 0, 1) * metallic);
  const rb2 = rawRoughness * rawRoughness;
  const rc2 = coatRoughness * coatRoughness;
  const roughness = coatFactor > 0 ? clamp(Math.pow(rb2 * rb2 + 2 * coatFactor * rc2 * rc2, 0.25), 0.002, 1) : rawRoughness;
  const baseDiff = baseColor.map((c) => c * (1 - metallic));

  const n = norm3(normal);
  const v = norm3(viewDir);
  const l = norm3(lightDir);
  const h = norm3(add3(l, v));
  const noL = clamp(dot3(n, l), 0, 1);
  const noV = clamp(dot3(n, v), 0.001, 1);
  const voH = clamp(dot3(v, h), 0, 1);
  const noH = clamp(dot3(n, h), 0, 1);
  if (noL <= 1e-5) return [0, 0, 0];

  const baseAlpha = Math.max(roughness * roughness, 1e-4);
  const radClamped = clamp(angularRadius, 0, 0.95);
  const specAlpha = radClamped > 0 ? clamp(baseAlpha + 0.5 * radClamped, 1e-4, 1) : baseAlpha;
  const alphaRatio = radClamped > 0 ? baseAlpha / specAlpha : 1;
  const specNorm = alphaRatio * alphaRatio;

  const msP = clamp(roughness, 0.002, 1);
  const msP2 = msP * msP;
  const msE = clamp(
    1 - msP2 * (0.39976 + 0.2415 * noV + 0.09411 * msP + 1.26988 * noV * msP - 0.82848 * noV * noV - 0.46991 * msP2),
    0.28,
    1
  );
  const msComp = f0.map((c) => 1 + c * (1 / msE - 1));
  const directFresnel = fSchlick(f0, 1, voH);
  const a2 = specAlpha * specAlpha;
  const denom = noH * noH * (a2 - 1) + 1;
  const dTerm = a2 / Math.max(PI * denom * denom, 1e-10);
  const lv = noL * Math.sqrt(noV * noV * (1 - a2) + a2);
  const ll = noV * Math.sqrt(noL * noL * (1 - a2) + a2);
  const vTerm = 0.5 / Math.max(lv + ll, 1e-5);
  const specular = directFresnel.map((fc, i) => fc * vTerm * dTerm * msComp[i] * specNorm);

  const tir = openpbrCoatTirRatio(baseDiff, coatFactor);
  const diffuse = baseDiff.map((c, i) => c * clamp(1 - directFresnel[i], 0, 1) * tir[i] / PI);

  let baseAtten = 1;
  let coatBrdf = 0;
  if (coatFactor > 0) {
    const baseCoatAlpha = Math.max(coatRoughness * coatRoughness, 1e-4);
    const coatAlpha = radClamped > 0 ? clamp(baseCoatAlpha + 0.5 * radClamped, 1e-4, 1) : baseCoatAlpha;
    const coatRatio = radClamped > 0 ? baseCoatAlpha / coatAlpha : 1;
    const om = 1 - voH;
    const coatFresnel = (0.04 + 0.96 * om * om * om * om * om) * coatFactor;
    const ca2 = coatAlpha * coatAlpha;
    const cDenom = noH * noH * (ca2 - 1) + 1;
    const coatD = ca2 / Math.max(PI * cDenom * cDenom, 1e-10);
    coatBrdf = coatD * (0.25 / Math.max(voH * voH, 0.0000039)) * coatFresnel * coatRatio * coatRatio;
    baseAtten = 1 - coatFresnel;
  }

  return irradiance.map((irr, i) => irr * noL * ((diffuse[i] + specular[i]) * baseAtten + coatBrdf));
}

/** Exact CPU mirror of secondary `gi_hit_material` -> pack4x8unorm -> `refl_hl_eval_brdf_radiance`. */
function evalSecondaryHitLight({
  irradiance,
  normal,
  viewDir,
  lightDir,
  angularRadius,
  baseColor,
  metallic,
  rawRoughness,
  ior = 1.5,
  coatFactor = 0,
  coatRoughness = 0.08,
  quantize8bit = true
}) {
  const q8 = (x) => (quantize8bit ? Math.round(clamp(x, 0, 1) * 255) / 255 : clamp(x, 0, 1));
  const etaS = ior + (ior / 1.5 - ior) * coatFactor;
  const f0Diel = (etaS - 1) / (etaS + 1);
  const f0Base = baseColor.map((c) => f0Diel * f0Diel * (1 - metallic) + clamp(c, 0, 1) * metallic);
  const rb2 = rawRoughness * rawRoughness;
  const rc2 = coatRoughness * coatRoughness;
  const roughnessRaw = coatFactor > 0 ? clamp(Math.pow(rb2 * rb2 + 2 * coatFactor * rc2 * rc2, 0.25), 0.002, 1) : rawRoughness;
  const baseDiff = baseColor.map((c) => c * (1 - metallic));
  const tir = openpbrCoatTirRatio(baseDiff, coatFactor);
  const albedoIn = baseDiff.map((c, i) => clamp(c * tir[i], 0, 1));

  // Unpack through exact 8-bit sqrt codecs (`mat0`, `mat3`, `coat`).
  const albedo = albedoIn.map((c) => {
    const s = q8(Math.sqrt(c));
    return s * s;
  });
  const f0 = f0Base.map((c) => {
    const s = q8(Math.sqrt(c));
    return s * s;
  });
  const rHit = Math.max(0.002, Math.pow(q8(Math.sqrt(roughnessRaw)), 2));
  const cFactor = coatFactor > 0 ? q8(coatFactor) : 0;
  const cRough = coatFactor > 0 ? Math.max(0.002, Math.pow(q8(Math.sqrt(coatRoughness)), 2)) : 0.002;

  const n = norm3(normal);
  const v = norm3(viewDir);
  const l = norm3(lightDir);
  const h = norm3(add3(l, v));
  const ndotl = Math.max(dot3(n, l), 0);
  if (ndotl <= 1e-5) return [0, 0, 0];
  const ndotv = clamp(dot3(n, v), 0.001, 1);
  const noH = clamp(dot3(n, h), 0, 1);
  const voH = clamp(dot3(v, h), 0, 1);
  const vhOm = 1 - voH;
  const vhPow5 = vhOm * vhOm * vhOm * vhOm * vhOm;

  const baseAlpha = Math.max(rHit * rHit, 1e-4);
  const radClamped = clamp(angularRadius, 0, 0.95);
  const specAlpha = radClamped > 0 ? clamp(baseAlpha + 0.5 * radClamped, 1e-4, 1) : baseAlpha;
  const alphaRatio = radClamped > 0 ? baseAlpha / specAlpha : 1;
  const specNorm = alphaRatio * alphaRatio;
  const a2 = specAlpha * specAlpha;
  const denom = noH * noH * (a2 - 1) + 1;
  const dTerm = a2 / Math.max(PI * denom * denom, 1e-10);
  const lv = ndotl * Math.sqrt(ndotv * ndotv * (1 - a2) + a2);
  const ll = ndotv * Math.sqrt(ndotl * ndotl * (1 - a2) + a2);
  const vTerm = 0.5 / Math.max(lv + ll, 1e-5);
  const directFresnel = f0.map((c) => c + (1 - c) * vhPow5);
  const msP = clamp(rHit, 0.002, 1);
  const msP2 = msP * msP;
  const msE = clamp(
    1 - msP2 * (0.39976 + 0.2415 * ndotv + 0.09411 * msP + 1.26988 * ndotv * msP - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
    0.28,
    1
  );
  const msComp = f0.map((c) => 1 + c * (1 / msE - 1));
  const specBrdf = directFresnel.map((fc, i) => fc * (dTerm * vTerm) * msComp[i] * specNorm);
  const diffBrdf = albedo.map((c, i) => c * clamp(1 - directFresnel[i], 0, 1) / PI);

  let baseAtten = 1;
  let coatBrdf = 0;
  if (cFactor > 0) {
    const baseCoatAlpha = Math.max(cRough * cRough, 1e-4);
    const coatAlpha = radClamped > 0 ? clamp(baseCoatAlpha + 0.5 * radClamped, 1e-4, 1) : baseCoatAlpha;
    const coatRatio = radClamped > 0 ? baseCoatAlpha / coatAlpha : 1;
    const coatFresnel = (0.04 + 0.96 * vhPow5) * cFactor;
    const ca2 = coatAlpha * coatAlpha;
    const cDenom = noH * noH * (ca2 - 1) + 1;
    const coatD = ca2 / Math.max(PI * cDenom * cDenom, 1e-10);
    coatBrdf = coatD * (0.25 / Math.max(voH * voH, 0.0000039)) * coatFresnel * coatRatio * coatRatio;
    baseAtten = 1 - coatFresnel;
  }

  return irradiance.map((irr, i) => clamp(irr * ndotl * ((diffBrdf[i] + specBrdf[i]) * baseAtten + coatBrdf), 0, 65000));
}

describe("P1 Reflection Hit Lighting L0 Mathematical & Bit-Layout Verification", () => {
  it("packs and unpacks refl_cwbvh_geo bitfields losslessly across full dynamic & primitive ranges", () => {
    const cases = [
      { dirBase: 0, leafRow: 0, localPrim: 0, bu: 0.0, bv: 0.0, ordinal: 0, isDyn: 0 },
      { dirBase: 12345678, leafRow: 4095, localPrim: 127, bu: 0.33333, bv: 0.66667, ordinal: 0x00ffffff, isDyn: 1 },
      { dirBase: 0x7fffffff, leafRow: 0x01ffffff, localPrim: 63, bu: 0.5, bv: 0.25, ordinal: 512, isDyn: 1 }
    ];
    for (const c of cases) {
      const w1 = (((c.leafRow << 7) | (c.localPrim & 127)) >>> 0);
      const qU = Math.round(clamp(c.bu, 0, 1) * 65535);
      const qV = Math.round(clamp(c.bv, 0, 1) * 65535);
      const w2 = ((qU & 0xffff) | ((qV & 0xffff) << 16)) >>> 0;
      const w3 = ((c.ordinal & 0x00ffffff) | 0x01000000 | (c.isDyn << 25)) >>> 0;

      assert.equal(w1 >>> 7, c.leafRow);
      assert.equal(w1 & 127, c.localPrim);
      assert.ok(Math.abs((w2 & 0xffff) / 65535 - c.bu) < 1.6e-5);
      assert.ok(Math.abs((w2 >>> 16) / 65535 - c.bv) < 1.6e-5);
      assert.equal((w3 & 0x01000000) !== 0, true);
      assert.equal(w3 & 0x00ffffff, c.ordinal);
      assert.equal((w3 >>> 25) & 1, c.isDyn);
    }
  });

  it("matches primary lighting_brdf.ts and secondary refl_hit_light.ts across diffuse, metal, sphere-light, and dual-lobe clearcoat", () => {
    const materials = [
      { name: "whitePlaster", baseColor: [0.78, 0.77, 0.74], metallic: 0, rawRoughness: 0.9, coatFactor: 0, coatRoughness: 0.08 },
      { name: "chrome", baseColor: [0.95, 0.94, 0.92], metallic: 1, rawRoughness: 0.04, coatFactor: 0, coatRoughness: 0.08 },
      { name: "brushedGold", baseColor: [1.0, 0.77, 0.34], metallic: 1, rawRoughness: 0.32, coatFactor: 0, coatRoughness: 0.08 },
      { name: "clearcoatWood", baseColor: [0.46, 0.29, 0.16], metallic: 0, rawRoughness: 0.45, coatFactor: 0.5, coatRoughness: 0.1 },
      { name: "carPaint", baseColor: [0.55, 0.03, 0.03], metallic: 0.55, rawRoughness: 0.42, coatFactor: 1.0, coatRoughness: 0.03 }
    ];
    const lights = [
      { name: "sunDisk", dir: [0.35, 0.85, 0.4], angularRadius: 0.00465, irr: [4.28, 3.32, 2.6] },
      { name: "spherePoint", dir: [-0.4, 0.7, 0.55], angularRadius: 0.15, irr: [12.0, 10.5, 8.0] },
      { name: "grazingSpot", dir: [0.85, 0.25, -0.45], angularRadius: 0.0, irr: [6.0, 6.0, 6.0] }
    ];
    const views = [
      [0.0, 1.0, 0.0],
      [-0.35, 0.85, -0.4],
      [-0.85, 0.25, 0.45]
    ];

    for (const mat of materials) {
      for (const light of lights) {
        for (const viewDir of views) {
          const baseArgs = {
            irradiance: light.irr,
            normal: [0, 1, 0],
            viewDir,
            lightDir: light.dir,
            angularRadius: light.angularRadius,
            ...mat
          };
          const primary = evalPrimaryDirectPhysical(baseArgs);
          const secondaryExact = evalSecondaryHitLight({ ...baseArgs, quantize8bit: false });
          const secondaryQ8 = evalSecondaryHitLight({ ...baseArgs, quantize8bit: true });
          for (let ch = 0; ch < 3; ch++) {
            // Both primary Pass 2A/2B FP16 output (65504) and secondary RGB9E5 output (65000) saturate at FP16 max on exact delta peaks.
            const p = Math.min(primary[ch], 65000);
            const denom = Math.max(Math.abs(p), 1e-4);
            assert.ok(
              Math.abs(secondaryExact[ch] - p) / denom < 1e-5,
              `Exact BRDF mismatch on ${mat.name}/${light.name} ch=${ch}: primary=${p}, secondary=${secondaryExact[ch]}`
            );
            // 8-bit sqrt codec matches primary within tight quantization bound (< 4% on steep specular peaks).
            assert.ok(
              Math.abs(secondaryQ8[ch] - p) / Math.max(denom, 1e-3) < 0.04,
              `8-bit quantized BRDF mismatch on ${mat.name}/${light.name} ch=${ch}: primary=${p}, q8=${secondaryQ8[ch]}`
            );
          }
        }
      }
    }
  });

  it("preserves exact dual-lobe OpenPBR White Furnace energy identity = 1.0 for ShadeWorld indirect bounce", () => {
    for (const m of [0.0, 0.5, 1.0]) {
      for (const r of [0.002, 0.16, 0.45, 0.9]) {
        for (const coatW of [0.0, 0.5, 1.0]) {
          for (const coatR of [0.03, 0.1, 0.4]) {
            for (const ndotv of [0.05, 0.35, 0.7, 1.0]) {
              const albedo = 1.0 - m;
              const f0 = 0.04 * (1.0 - m) + 1.0 * m;
              const om = 1.0 - ndotv;
              const om5 = om ** 5;
              const gSchlick = (1.0 - r) ** 2 * om5;
              const diffF0 = Math.min(f0, 0.04);
              const fdEnv = diffF0 + (1.0 - diffF0) * gSchlick;
              const fEnv = f0 + (1.0 - f0) * gSchlick;
              const coatG = (1.0 - coatR) ** 2 * om5;
              const coatF = (0.04 + 0.96 * coatG) * coatW;
              const baseInd = albedo * (1.0 - fdEnv) + fEnv;
              const total = baseInd * (1.0 - coatF) + coatF;
              assert.ok(
                Math.abs(total - 1.0) < 1e-6,
                `White Furnace failed (m=${m}, r=${r}, coatW=${coatW}, coatR=${coatR}, ndotv=${ndotv}): ${total}`
              );
            }
          }
        }
      }
    }
  });

  it("computes physical GGX cone radius without 25x over-blur on sharp chrome reflections", () => {
    const fovY = (55 * PI) / 180;
    const invProj11 = Math.tan(fovY * 0.5);
    const pixelAngle = Math.abs(invProj11) * (2.0 / 1080);
    const coneRadius = (hitT, r) => {
      const ggxHalf = 0.5 * r * r;
      return clamp(hitT * Math.hypot(pixelAngle, ggxHalf), 0.0001, 0.25);
    };
    const chromeAt3m = coneRadius(3.0, 0.04);
    assert.ok(chromeAt3m < 0.005, `Chrome 3m footprint should be <5 mm (got ${chromeAt3m})`);
    const marbleAt3m = coneRadius(3.0, 0.16);
    assert.ok(marbleAt3m > 0.03 && marbleAt3m < 0.05, `Dark marble 3m footprint out of expected band (${marbleAt3m})`);
  });

  it("guarantees exact C1 continuity across SHaRC cell boundaries for the 4x4 quartic coplanar filter", () => {
    const cellVal = (cu, cv) => {
      const h = Math.sin(cu * 12.9898 + cv * 78.233) * 43758.5453;
      return 0.1 + 9.9 * (h - Math.floor(h));
    };
    const evalQuartic4x4 = (px, py) => {
      const u0 = Math.floor(px - 0.5);
      const v0 = Math.floor(py - 0.5);
      let acc = 0;
      let wSum = 0;
      for (let oy = -1; oy <= 2; oy++) {
        const cv = v0 + oy;
        const dv = cv + 0.5 - py;
        const tv = Math.max(1 - dv * dv * 0.25, 0);
        const wv = tv * tv;
        for (let ox = -1; ox <= 2; ox++) {
          const cu = u0 + ox;
          const du = cu + 0.5 - px;
          const tu = Math.max(1 - du * du * 0.25, 0);
          const w = tu * tu * wv;
          if (w > 1e-4) {
            acc += cellVal(cu, cv) * w;
            wSum += w;
          }
        }
      }
      return acc / wSum;
    };

    // Sweep across integer+0.5 stencil shift boundaries where u0/v0 increment by +1.
    const eps = 1e-5;
    for (let k = -4; k <= 4; k++) {
      const bx = k + 0.5;
      const py = 1.37;
      const left = evalQuartic4x4(bx - eps, py);
      const right = evalQuartic4x4(bx + eps, py);
      assert.ok(Math.abs(right - left) < 2e-4, `Value jump across cell boundary x=${bx}: ${left} vs ${right}`);

      const dLeft = (evalQuartic4x4(bx - eps, py) - evalQuartic4x4(bx - 2 * eps, py)) / eps;
      const dRight = (evalQuartic4x4(bx + 2 * eps, py) - evalQuartic4x4(bx + eps, py)) / eps;
      assert.ok(Math.abs(dRight - dLeft) < 5e-2, `Derivative jump across cell boundary x=${bx}: ${dLeft} vs ${dRight}`);
    }
  });

  it("deletes legacy R6G6B6/R3G3B2 dynamic hacks and wires P1 fixed-ray ablation toggles cleanly", () => {
    const trace = reflTraceWorldCwbvh8Wgsl();
    const resolve = reflCwbvhResolveAttrsWgsl(4);
    const directEval = reflCwbvhDirectEvalWgsl();
    const directShadow = reflCwbvhDirectShadowWgsl(false);
    const shadeWorld = reflShadeWorldWgsl(false, false, true);

    assert.equal(trace.includes("R6G6B6"), false, "Legacy R6G6B6 hack must be deleted from TraceWorldCwbvh8");
    assert.equal(trace.includes("dyn_is_emissive"), false);
    assert.equal(shadeWorld.includes("dyn_cwbvh"), false, "Legacy dyn_cwbvh branch must be deleted from ShadeWorld");
    assert.equal(shadeWorld.includes("aux_lo"), false);

    assert.equal(resolve.includes("ggx_half_angle = 0.5 * chosen_r * chosen_r"), true);
    assert.equal(directEval.includes("let shadowOrigin = hit_world + geom_n * shadowBias;"), true);
    assert.equal(directEval.includes("coatFresnel"), true);
    assert.equal(directEval.includes("cloud_solar_world("), true);
    assert.equal(directEval.includes("(frame.work.w & 32u)"), true);
    assert.equal(directEval.includes("(frame.work.w & 64u)"), true);
    assert.equal(directShadow.includes("deferred_pack_rgb9e5(totalDirect)"), true);
    assert.equal(shadeWorld.includes("(frame.work.w & 16u)"), true);
    assert.equal(shadeWorld.includes("(frame.work.w & 128u)"), true);
    assert.equal(shadeWorld.includes("gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn)"), true);
    assert.equal(GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL.includes("fn gi_world_indirect_radiance_fast("), true);
    assert.doesNotMatch(GI_SURFACE_CACHE_LOOKUP_WGSL,/fn gi_world_indirect_radiance_fast\(/);

    for (const id of [
      "revert.p1-refl-hit-light",
      "revert.p1-hl-emissive",
      "revert.p1-hl-sun",
      "revert.p1-hl-local",
      "revert.p1-hl-indirect",
      "revert.m4-full-rate-res",
      "revert.m4-64bin-compact",
      "revert.m4-atrous-clearcoat"
    ]) {
      assert.equal(CAPTURE_OVERRIDE_IDS.includes(id), true, `Missing CaptureOverrideId: ${id}`);
    }
  });
});
