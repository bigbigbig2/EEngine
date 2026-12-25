import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { localLightId } from "../../.test-dist/gpu/GpuLocalLightWorkAbi.js";
import {
  LIGHT_FLAG_CASTS_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  LIGHT_FLAG_SOURCE_SHADOW,
  RECT_AREA_LIGHT_DESCRIPTOR,
  packRectAreaLightRecord,
} from "../../.test-dist/gpu/LightDatabase.js";
import {
  GI_LIGHT_TYPE_RECT_AREA,
  giBuildLightGridCpu,
  giDiffLightSnapshots,
  giExtractLightRecords,
} from "../../.test-dist/render/gi/GiLightGrid.js";
import { volumetricFogInjectScatterWgsl } from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import {
  createLtcGgxLutData,
  LTC_GGX_LUT_BYTES,
  LTC_GGX_TEX_DIM,
  LTC_GGX_TEX_LAYERS,
  LTC_GGX_WGSL,
  NATIVE_LTC_LUT_BINDING,
  NATIVE_LTC_LUT_SAMPLER_BINDING
} from "../../.test-dist/shaders/ltc_ggx.js";

test("RectAreaLight photometry, copy, and typed localLightId", () => {
  const light = new RectAreaLight();
  light.width = 6;
  light.height = 4;
  light.intensity = 6500;
  light.distance = 48;
  light.twoSided = false;

  assert.equal(light.isRectAreaLight, true);
  assert.equal(light.type, "RectAreaLight");
  assert.equal(light.area, 24);
  assert.ok(Math.abs(light.radiance - 6500 / (Math.PI * 24)) < 1e-6);

  light.radiance = 100;
  assert.ok(Math.abs(light.intensity - 100 * Math.PI * 24) < 1e-4);

  const clone = new RectAreaLight();
  clone.copy(light);
  assert.equal(clone.width, 6);
  assert.equal(clone.height, 4);
  assert.equal(clone.distance, 48);
  assert.equal(clone.twoSided, false);

  assert.equal(localLightId(11, 2), ((2 << 24) | 11) >>> 0);
  assert.throws(() => localLightId(0, 3), RangeError);
  assert.ok(RECT_AREA_LIGHT_DESCRIPTOR.elements_per_page > 0);
});

test("packRectAreaLightRecord produces orthonormal axes and exact Lambertian radiance", () => {
  const light = new RectAreaLight();
  light.position.set(-14.47, 7.3, 70.0);
  light.quaternion.set(Math.SQRT1_2, 0, 0, Math.SQRT1_2);
  light.updateMatrices();
  if (light.forward.y > -0.9) {
    light.quaternion.set(-Math.SQRT1_2, 0, 0, Math.SQRT1_2);
    light.updateMatrices();
  }
  light.width = 6.0;
  light.height = 6.0;
  light.intensity = 6500;
  light.color.setRGB(1, 1, 1);
  light.distance = 48;
  light.twoSided = true;
  light.casts_shadow = true;
  light._gpu_shadowmap_id = 3;

  const rec = packRectAreaLightRecord(light);
  assert.ok(Math.abs(rec.position[1] - 7.3) < 1e-5);
  assert.ok(Math.abs(rec.direction[1] + 1.0) < 1e-5);
  const rLen = Math.hypot(rec.right_half[0], rec.right_half[1], rec.right_half[2]);
  const uLen = Math.hypot(rec.up_half[0], rec.up_half[1], rec.up_half[2]);
  assert.ok(Math.abs(rLen - 3.0) < 1e-5);
  assert.ok(Math.abs(uLen - 3.0) < 1e-5);
  const dotRU =
    rec.right_half[0] * rec.up_half[0] +
    rec.right_half[1] * rec.up_half[1] +
    rec.right_half[2] * rec.up_half[2];
  assert.ok(Math.abs(dotRU) < 1e-5);
  // Two-sided surface radiance = Phi / (2 * pi * 36)
  const expectedRadiance = 6500 / (2 * Math.PI * 36);
  assert.ok(Math.abs(rec.color[0] - expectedRadiance) < 1e-3);
  assert.equal(rec.flags, LIGHT_FLAG_CASTS_SHADOW | LIGHT_FLAG_TWO_SIDED | LIGHT_FLAG_SOURCE_SHADOW);
  assert.equal(rec.shadow_id, 3);
});

test("GiLightGrid extracts, packs, bins, and diffs RectAreaLight records", () => {
  const rect = new RectAreaLight();
  rect.position.set(4, 7.3, 4);
  rect.quaternion.set(Math.SQRT1_2, 0, 0, Math.SQRT1_2);
  rect.updateMatrices();
  if (rect.forward.y > -0.9) {
    rect.quaternion.set(-Math.SQRT1_2, 0, 0, Math.SQRT1_2);
    rect.updateMatrices();
  }
  rect.width = 6;
  rect.height = 4;
  rect.intensity = 6500;
  rect.distance = 20;
  rect.twoSided = false;

  const extracted = giExtractLightRecords({ source: { elements: [rect] } });
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].type, GI_LIGHT_TYPE_RECT_AREA);
  assert.equal(extracted[0].rectHalfW, 3);
  assert.equal(extracted[0].rectHalfH, 2);

  const built = giBuildLightGridCpu(extracted, [1, 2, 1]);
  assert.equal(built.lightCount, 1);
  assert.equal(built.globalCount, 0);
  // Record layout: [cx, cy, cz, 3, fluxR, fluxG, fluxB, range, dirX, dirY, dirZ, +halfW, rightX, rightY, rightZ, halfH]
  assert.equal(built.recordData[3], GI_LIGHT_TYPE_RECT_AREA);
  assert.ok(Math.abs(built.recordData[11] - 3) < 1e-5);
  assert.ok(Math.abs(built.recordData[15] - 2) < 1e-5);

  let nonEmptyPages = 0;
  for (let i = 0; i < built.pageCounts.length; i++) {
    if (built.pageCounts[i] > 0) nonEmptyPages++;
  }
  assert.ok(nonEmptyPages > 0, "finite-range RectAreaLight must bin into coarse GI pages");

  // Mutating width must trigger dirty box invalidation (not full reset)
  rect.width = 8;
  const nextExtracted = giExtractLightRecords({ source: { elements: [rect] } });
  const diff = giDiffLightSnapshots(extracted, nextExtracted);
  assert.equal(diff.fullReset, false);
  assert.ok(diff.dirtyBoxes.length > 0);
});

test("volumetric fog local-light kernel fuses RectAreaLight area floor with finite-froxel kernel", () => {
  const wgsl = volumetricFogInjectScatterWgsl(false, true);
  assert.match(wgsl, /froxel_dz:\s*f32/);
  assert.match(wgsl, /l_min_dist2\s*=\s*max\(0\.04,\s*area\s*\*\s*0\.25\)/);
  assert.match(wgsl, /dist2\s*\+\s*max\(cell_r\s*\*\s*cell_r,\s*l_min_dist2\)/);
  assert.match(wgsl, /l_cutoff\s*<\s*1e18/);
  assert.match(wgsl, /let phase = fog_hg_phase\(local_g, dot\(view_dir, l_dir_to\)\)/);
  assert.match(wgsl, /authored_rect_sample_incident/);
  assert.match(wgsl, /if\(!casts_shadow\)\{return unshadowed;\}/);
});

test("LTC GGX LUT uses 16 KiB 32x32x2 rgba16float pre-inverted texture_2d_array with hardware filtering", () => {
  assert.equal(NATIVE_LTC_LUT_BINDING, 29);
  assert.equal(NATIVE_LTC_LUT_SAMPLER_BINDING, 30);
  assert.equal(LTC_GGX_TEX_DIM, 32);
  assert.equal(LTC_GGX_TEX_LAYERS, 2);
  assert.equal(LTC_GGX_LUT_BYTES, 16384);
  const data = createLtcGgxLutData();
  assert.equal(data.byteLength, LTC_GGX_LUT_BYTES);
  assert.equal(data.length, 32 * 32 * 2 * 4);
  for (let i = 0; i < data.length; i++) {
    const val = decodeFloat16(data[i]);
    assert.ok(Number.isFinite(val), `non-finite float16 at index ${i}`);
  }
  // Sanity check (r=0.04, NoV=1): layer 0 inv_m = (1.0, 0, 0, 0.0032), layer 1 norm = (1.0, 0.0)
  assert.ok(Math.abs(decodeFloat16(data[0]) - 1.0) < 1e-3);
  assert.ok(Math.abs(decodeFloat16(data[1])) < 1e-3);
  assert.ok(Math.abs(decodeFloat16(data[3]) - 0.0032) < 5e-4);
  const layer1 = 32 * 32 * 4;
  assert.ok(Math.abs(decodeFloat16(data[layer1]) - 1.0) < 1e-3);
  assert.ok(Math.abs(decodeFloat16(data[layer1 + 1])) < 1e-3);
  assert.match(LTC_GGX_WGSL, /@group\(1\)\s+@binding\(29\)\s+var\s+ltc_ggx_lut:\s*texture_2d_array<f32>;/);
  assert.match(LTC_GGX_WGSL, /@group\(1\)\s+@binding\(30\)\s+var\s+ltc_ggx_sampler:\s*sampler;/);
  assert.match(LTC_GGX_WGSL, /textureSampleLevel\(ltc_ggx_lut,\s*ltc_ggx_sampler,/);
  assert.doesNotMatch(LTC_GGX_WGSL, /const\s+LTC_GGX_PARAMS/);
  assert.doesNotMatch(LTC_GGX_WGSL, /const\s+LTC_GGX_NORM/);
  assert.match(LTC_GGX_WGSL, /fn\s+ltc_sphere_cap_form_factor\(/);
  assert.doesNotMatch(LTC_GGX_WGSL, /ltc_clip_quad_horizon|ltc_stream_clip_edge/);
});
