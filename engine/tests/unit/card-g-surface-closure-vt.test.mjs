import assert from "node:assert/strict";
import test from "node:test";
import { generateProvokingMeshlet8Bit } from "../../.test-dist/geometry/ProvokingMeshlet8Bit.js";
import {
  SW_OMM_SUB_STATE,
  SW_OMM_SUBTRIS_PER_BLOCK,
  buildSparseOpacityMicromapN3,
  evaluateSparseOmmN3Cpu,
  swOmmBaryToSubtriN3,
  swOmmSubtriCornersN3
} from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import {
  SPARSE_CLOSURE_TILE_HEADER_BYTES,
  planSparseTileClosurePool, sparseClosurePoolMetaWords
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import {
  virtualTextureBudgetSummary,
  virtualTextureSettings
} from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { computeVtTranscodeFrameBudget } from "../../.test-dist/gpu/VirtualTextureResidency.js";
import { MICRO_NTC_RING_TOTAL_BYTES } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import {
  MICRO_NTC_MAGIC,
  MICRO_NTC_RDO_BYTE_RATIO_MAX,
  MICRO_NTC_RDO_FLIP_MEAN_MAX,
  MICRO_NTC_SKIRT_PX,
  checkMicroNtcEligibility,
  encodeAnalyticMicroNtcTile,
  evaluateMicroNtcRdoGate,
  evaluateMicroNtcTexelCpu,
  evaluateThreeLightOpenPbrFlipProxy,
  packMicroNtcTilePayload,
  unpackMicroNtcTilePayload,
  verifySuperTileSkirtConsistency
} from "../../.test-dist/assets/codec/MicroNtcGuidedBc.js";
import {
  MICRO_NTC_SHARED_BYTES,
  MICRO_NTC_MLP_BYTES
} from "../../.test-dist/shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.js";
import {
  readImageTextureDirectory,
  writeImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";
import {
  StandardMaterial,
  computeBeerLambertSigmaA,
  materialOpticalMedium
} from "../../.test-dist/material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import {
  compileMaterialProduct,
  instantiateMaterialProduct
} from "../../.test-dist/assets/MaterialProduct.js";
import {
  uberStandardHasResidentShadingSample,
  uberStandardMaterialTier,
  uberStandardUsesVirtualTextures
} from "../../.test-dist/gpu/UberStandardMaterialBindings.js";
import { Color } from "../../.test-dist/core/Color.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import {
  auditSparseTileClosurePool,
  verifyProvokingMeshlet8Bit
} from "../../../tools/diagnostics/detectors/surface-closure-pso.mjs";

function buildGridMeshlet(cols, rows) {
  const vertexCount = (cols + 1) * (rows + 1);
  const tris = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const a = y * (cols + 1) + x;
      const b = a + 1;
      const c = a + (cols + 1);
      const d = c + 1;
      tris.push([a, b, d], [a, d, c]);
    }
  }
  const flat = new Uint8Array(tris.length * 3);
  for (let i = 0; i < tris.length; i++) {
    flat[i * 3] = tris[i][0];
    flat[i * 3 + 1] = tris[i][1];
    flat[i * 3 + 2] = tris[i][2];
  }
  return { tris, flat, vertexCount };
}

test("G.1: Uber-VT-Pure merges 60 pure-VT standard materials into fast zero-switch tier", () => {
  const publications = new Map();
  let pureVtFastCount = 0;
  for (let i = 0; i < 60; i++) {
    const tex = new Texture({ width: 1024, height: 1024, label: `vt_albedo_${i}` });
    publications.set(tex, {
      virtual: { table: {}, pageTableOrigin: [0, 0], mipCount: 5, format: "bc7-rgba-unorm-srgb" }
    });
    const mat = new StandardMaterial();
    mat.diffuse_color = new Color(0.8, 0.75, 0.7, 1);
    mat.roughness_factor = 0.45 + (i % 5) * 0.08;
    mat.texture_albedo = tex;
    const canonical = compileCanonicalMaterial(mat);
    const tier = uberStandardMaterialTier(mat);
    assert.equal(tier, "fast", `pure VT standard material #${i} must stay in fast tier`);
    assert.equal(uberStandardUsesVirtualTextures(canonical.samples, tier, publications), true);
    assert.equal(uberStandardHasResidentShadingSample(canonical.samples, tier, publications), false);
    pureVtFastCount++;
  }
  assert.equal(pureVtFastCount, 60);

  // Authored clearcoat / emissive / translucency must route to extended tier (Ext-Via-Vis + Sparse Closure Pool).
  const coatMat = new StandardMaterial();
  coatMat.clearcoat_factor = 0.8;
  coatMat.clearcoat_roughness_factor = 0.08;
  const emissiveMat = new StandardMaterial();
  emissiveMat.emissive_factor = new Color(2, 1, 0.2, 1);
  assert.equal(uberStandardMaterialTier(coatMat), "extended");
  assert.equal(uberStandardMaterialTier(emissiveMat), "extended");
});

test("G.3: SparseTileClosurePool allocates 0 B without extended materials and passes auditSparseTileClosurePool", () => {
  const emptyPlan = planSparseTileClosurePool(1920, 1080, false);
  assert.equal(emptyPlan.enabled, false);
  assert.equal(emptyPlan.totalBytes, 0);
  assert.equal(emptyPlan.headerBytes, 0);
  assert.equal(emptyPlan.slab1Cap, 0);
  assert.equal(emptyPlan.slab2Cap, 0);

  const emptyAudit = auditSparseTileClosurePool({
    viewport: [1920, 1080],
    tiles: [],
    allocatedSlab1Records: 0,
    allocatedSlab2Records: 0,
    poolAllocatedBytes: 0,
    fullScreenRt3Bytes: 0,
    weatherActive: true,
    weatherAllocatedClosureSlabs: 0
  });
  assert.equal(emptyAudit.status, "PASS", JSON.stringify(emptyAudit));

  const legacyRt31080p = 1920 * 1080 * 16;
  const maxCoreStorage = 128 * 1024 * 1024;
  const slab1Only = planSparseTileClosurePool(1920, 1080, true, false);
  assert.equal(slab1Only.enabled, true);
  assert.equal(slab1Only.tileCount, 240 * 135);
  assert.equal(slab1Only.headerBytes, 240 * 135 * SPARSE_CLOSURE_TILE_HEADER_BYTES);
  assert.ok(slab1Only.slab1Cap > 0 && slab1Only.slab1Cap < 240 * 135 * 64, "1080p pool must be truly sparse, not full-screen Direct-64");
  assert.ok(slab1Only.totalBytes < legacyRt31080p * 0.25, `1080p Slab 1 sparse pool (${slab1Only.totalBytes} B) must be << retired RT3 (${legacyRt31080p} B)`);
  assert.equal(slab1Only.slab2Cap, 0);
  assert.equal(slab1Only.mixedNodesCap, 0);
  assert.equal(slab1Only.mixedTilesCap, 240 * 135);
  assert.ok(slab1Only.maxWaves >= 1 && slab1Only.maxWaves <= 9, `expected <= 9 waves, got ${slab1Only.maxWaves}`);

  const slab1And2 = planSparseTileClosurePool(1920, 1080, true, true);
  assert.equal(slab1And2.slab1Cap, slab1Only.slab1Cap);
  assert.equal(slab1And2.slab2Cap, slab1And2.slab1Cap);
  assert.equal(slab1And2.mixedNodesCap, 0);
  assert.ok(slab1Only.totalBytes < slab1And2.totalBytes, "Slab 2 must allocate 0 B when absent");
  assert.ok(slab1And2.totalBytes < legacyRt31080p * 0.35, `1080p Slab 1+2 sparse pool (${slab1And2.totalBytes} B) must remain well below retired RT3 (${legacyRt31080p} B)`);
  assert.ok(slab1And2.maxWaves <= 9);

  // R0.19: 4K (3840x2160) Slab 1 + Slab 2 must stay strictly <= 128 MiB WebGPU Core maxStorageBufferBindingSize
  // AND dynamically adapt on tighter device storage limits via wave spill without throwing.
  const plan4k = planSparseTileClosurePool(3840, 2160, true, true, { maxStorageBytes: maxCoreStorage });
  assert.equal(plan4k.tileCount, 480 * 270);
  assert.ok(plan4k.tileCount > 65535);
  assert.ok(plan4k.totalBytes <= maxCoreStorage, `4K pool (${plan4k.totalBytes} B) must fit <= 128 MiB Core limit`);
  assert.ok(plan4k.ctrlBytes <= maxCoreStorage, `4K ctrl (${plan4k.ctrlBytes} B) must fit <= 128 MiB Core limit`);
  assert.ok(plan4k.totalBytes < 40 * 1024 * 1024, `4K sparse pool (${plan4k.totalBytes} B) should be compact (~35.6 MiB)`);
  assert.ok(plan4k.maxWaves <= 9, `4K sparse pool wave bound should be <= 9, got ${plan4k.maxWaves}`);

  const plan4kTight = planSparseTileClosurePool(3840, 2160, true, true, { maxStorageBytes: 16 * 1024 * 1024 });
  assert.ok(plan4kTight.totalBytes <= 16 * 1024 * 1024);
  assert.ok(plan4kTight.ctrlBytes <= 16 * 1024 * 1024);
  assert.ok(plan4kTight.slab1Cap >= 64 && plan4kTight.slab2Cap >= 64);
  assert.ok(plan4kTight.maxWaves > plan4k.maxWaves);

  // R0.19: Viewports with > 65,535 tiles must NOT truncate mixedTilesCap to 65,535.
  const largePlan = planSparseTileClosurePool(2560, 1664, true, false);
  assert.equal(largePlan.tileCount, 320 * 208);
  assert.ok(largePlan.tileCount > 65535);
  assert.equal(largePlan.mixedTilesCap, largePlan.tileCount);
  assert.ok(largePlan.slab1Cap > 0 && largePlan.slab1Cap < largePlan.tileCount * 64);
  assert.ok(largePlan.totalBytes <= maxCoreStorage);

  // Synthetic 2-tile POPC closure pool snapshot matching exact subset invariant (mask2 ⊆ mask1).
  const auditExt = auditSparseTileClosurePool({
    viewport: [1920, 1080],
    tiles: [
      { mask1Lo: 0x0000000f, mask1Hi: 0x00000000, poolBase1: 0, mask2Lo: 0x00000003, mask2Hi: 0, poolBase2: 0 },
      { mask1Lo: 0x00000000, mask1Hi: 0x000000f0, poolBase1: 4, mask2Lo: 0x00000000, mask2Hi: 0x00000030, poolBase2: 2 }
    ],
    allocatedSlab1Records: 8,
    allocatedSlab2Records: 4,
    poolAllocatedBytes: (8 + 4) * 16,
    fullScreenRt3Bytes: 0,
    weatherActive: true,
    weatherAllocatedClosureSlabs: 0
  });
  assert.equal(auditExt.status, "PASS", JSON.stringify(auditExt));
  assert.equal(auditExt.checks.fullScreenRt3Retired, true);
  assert.equal(auditExt.checks.zeroWeatherRt3Inflation, true);
});

test("G.4d: ProvokingMeshlet8Bit guarantees exact 8-bit local_primitive recovery and CCW winding up to 128 tris / 128 verts", () => {
  // 1) Dense 8x8 quad grid = 128 triangles, 81 vertices.
  const grid = buildGridMeshlet(8, 8);
  assert.equal(grid.tris.length, 128);
  assert.equal(grid.vertexCount, 81);

  // 2) Worst-case 128 triangles using all 128 unique vertices (high-valence center fan + tail).
  const maxVertTris = [];
  for (let t = 0; t < 126; t++) {
    maxVertTris.push([0, t + 1, t + 2]);
  }
  // Extra 2 triangles reusing early vertices to force provoking vertex cloning!
  maxVertTris.push([0, 1, 2], [1, 2, 3]);
  const maxVertFlat = new Uint8Array(maxVertTris.length * 3);
  for (let i = 0; i < maxVertTris.length; i++) {
    maxVertFlat[i * 3] = maxVertTris[i][0];
    maxVertFlat[i * 3 + 1] = maxVertTris[i][1];
    maxVertFlat[i * 3 + 2] = maxVertTris[i][2];
  }

  for (const [label, tris, flat, vCount] of [
    ["single-tri", [[0, 1, 2]], new Uint8Array([0, 1, 2]), 3],
    ["grid-128t-81v", grid.tris, grid.flat, grid.vertexCount],
    ["max-128t-128v-cloning", maxVertTris, maxVertFlat, 128]
  ]) {
    const res = generateProvokingMeshlet8Bit(flat, tris.length, vCount);
    assert.ok(res.totalSlots <= 255, `${label}: totalSlots=${res.totalSlots} must fit in 8-bit <= 255`);
    for (let t = 0; t < tris.length; t++) {
      const s0 = t;
      const s1 = res.provokingSecondary[t] & 0xff;
      const s2 = (res.provokingSecondary[t] >>> 8) & 0xff;
      assert.ok(s0 < res.totalSlots && s1 < res.totalSlots && s2 < res.totalSlots);
      const rec = [res.reorderTable[s0], res.reorderTable[s1], res.reorderTable[s2]];
      const orig = tris[t];
      const cyclic =
        (rec[0] === orig[0] && rec[1] === orig[1] && rec[2] === orig[2]) ||
        (rec[0] === orig[1] && rec[1] === orig[2] && rec[2] === orig[0]) ||
        (rec[0] === orig[2] && rec[1] === orig[0] && rec[2] === orig[1]);
      assert.equal(cyclic, true, `${label} tri ${t} failed cyclic CCW preservation: got ${rec}, orig ${orig}`);
      assert.equal(res.rotatedTriangles[t * 3], rec[0]);
      assert.equal(res.rotatedTriangles[t * 3 + 1], rec[1]);
      assert.equal(res.rotatedTriangles[t * 3 + 2], rec[2]);
    }
    const det = verifyProvokingMeshlet8Bit({ triangles: tris, vertexCount: vCount });
    assert.equal(det.status, "PASS", `${label} detector failed: ${JSON.stringify(det)}`);
  }
});

test("G.5: Sparse N=3 SW-OMM delivers 0 B on opaque, >=80% skip rate & <0.1% alpha error on pine card, and general optical medium", () => {
  // 1) Bijection check on all 64 N=3 sub-triangles.
  const seen = new Set();
  for (let s = 0; s < SW_OMM_SUBTRIS_PER_BLOCK; s++) {
    const [[u0, v0], [u1, v1], [u2, v2]] = swOmmSubtriCornersN3(s);
    const cu = (u0 + u1 + u2) / 3;
    const cv = (v0 + v1 + v2) / 3;
    const mapped = swOmmBaryToSubtriN3(cu, cv);
    assert.equal(mapped, s, `subtri ${s} centroid mapped to ${mapped}`);
    seen.add(mapped);
  }
  assert.equal(seen.size, 64);

  // 2) Synthetic 256x256 pine-needle alpha card (central branch + sky margins + clean alpha contour).
  const texW = 256;
  const texH = 256;
  const alpha = new Uint8Array(texW * texH);
  for (let y = 0; y < texH; y++) {
    const ny = (y + 0.5) / texH - 0.5;
    for (let x = 0; x < texW; x++) {
      const nx = (x + 0.5) / texW - 0.5;
      // Smooth elliptical pine frond silhouette with two side shoots
      const dMain = (nx * nx) / (0.14 * 0.14) + (ny * ny) / (0.36 * 0.36);
      const dShootL = ((nx + 0.14) * (nx + 0.14)) / (0.12 * 0.12) + ((ny + 0.05) * (ny + 0.05)) / (0.06 * 0.06);
      const dShootR = ((nx - 0.14) * (nx - 0.14)) / (0.12 * 0.12) + ((ny - 0.05) * (ny - 0.05)) / (0.06 * 0.06);
      const d = Math.min(dMain, dShootL, dShootR);
      const a = Math.max(0, Math.min(1, (1.0 - d) * 12 + 0.5));
      alpha[y * texW + x] = Math.round(a * 255);
    }
  }

  // 8x8 quad foliage card (128 triangles covering UV [0,1]^2).
  const cols = 8;
  const rows = 8;
  const vCount = (cols + 1) * (rows + 1);
  const uvs = new Float32Array(vCount * 2);
  for (let y = 0; y <= rows; y++) {
    for (let x = 0; x <= cols; x++) {
      const i = y * (cols + 1) + x;
      uvs[i * 2] = x / cols;
      uvs[i * 2 + 1] = y / rows;
    }
  }
  const indices = new Uint32Array(cols * rows * 6);
  let k = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const a = y * (cols + 1) + x;
      const b = a + 1;
      const c = a + (cols + 1);
      const d = c + 1;
      indices[k++] = a; indices[k++] = b; indices[k++] = d;
      indices[k++] = a; indices[k++] = d; indices[k++] = c;
    }
  }

  // Pure opaque mesh (alphaCutoff = 0) -> strictly 0 B!
  const opaqueOmm = buildSparseOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: { width: texW, height: texH, data: alpha, stride: 1, alphaOffset: 0 },
    alphaCutoff: 0
  });
  assert.equal(opaqueOmm.byteLength, 0);
  assert.equal(opaqueOmm.packedWords.length, 0);

  // AlphaTested foliage card -> >=80% VT skip rate, compact ~9 B/tri, <0.1% alpha error!
  const pineOmm = buildSparseOpacityMicromapN3({
    indices,
    uvs,
    alphaSource: { width: texW, height: texH, data: alpha, stride: 1, alphaOffset: 0 },
    alphaCutoff: 0.5
  });
  assert.ok(pineOmm.theoreticalSkipRate >= 0.8, `skipRate=${pineOmm.theoreticalSkipRate} < 0.80`);
  assert.ok(pineOmm.bytesPerTriangle <= 12.0, `bytesPerTriangle=${pineOmm.bytesPerTriangle} > 12 B/tri`);

  // Exhaustive random barycentric error audit against exact texel alpha test (10,000 probes).
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  let errors = 0;
  let skipped = 0;
  const probes = 10000;
  const triCount = indices.length / 3;
  for (let p = 0; p < probes; p++) {
    const t = Math.floor(rand() * triCount);
    let bu = rand();
    let bv = rand();
    if (bu + bv > 1) {
      bu = 1 - bu;
      bv = 1 - bv;
    }
    const bw = 1 - bu - bv;
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    const u = uvs[i0 * 2] * bw + uvs[i1 * 2] * bu + uvs[i2 * 2] * bv;
    const v = uvs[i0 * 2 + 1] * bw + uvs[i1 * 2 + 1] * bu + uvs[i2 * 2 + 1] * bv;
    const tx = Math.max(0, Math.min(texW - 1, Math.floor(u * texW)));
    const ty = Math.max(0, Math.min(texH - 1, Math.floor(v * texH)));
    const gtOpaque = alpha[ty * texW + tx] / 255 >= 0.5;
    const state = evaluateSparseOmmN3Cpu(pineOmm.packedWords, t, bu, bv);
    if (state === SW_OMM_SUB_STATE.Opaque) {
      skipped++;
      if (!gtOpaque) errors++;
    } else if (state === SW_OMM_SUB_STATE.Transparent) {
      skipped++;
      if (gtOpaque) errors++;
    }
  }
  const errRate = errors / probes;
  assert.ok(skipped / probes >= 0.8, `empirical skip rate ${skipped / probes} < 0.80`);
  assert.ok(errRate < 0.001, `empirical alpha error ${errRate} >= 0.001 (0.1%)`);

  // 3) General optical medium `(ior, sigma_a)` (zero primitive hardcoding).
  const sigma = computeBeerLambertSigmaA([0.2, 0.8, 0.4], 0.5);
  assert.ok(Math.abs(sigma[0] - -Math.log(0.2) / 0.5) < 1e-6);
  assert.ok(Math.abs(sigma[1] - -Math.log(0.8) / 0.5) < 1e-6);
  assert.ok(Math.abs(sigma[2] - -Math.log(0.4) / 0.5) < 1e-6);

  const glassLike = new StandardMaterial();
  glassLike.ior_factor = 1.333;
  glassLike.attenuation_color = new Color(0.4, 0.85, 0.9, 1);
  glassLike.attenuation_distance = 1.2;
  glassLike.thickness_factor = 0.08;
  const opt = materialOpticalMedium(glassLike);
  assert.equal(opt.ior, 1.333);
  assert.equal(opt.thicknessFactor, 0.08);
  assert.ok(Math.abs(opt.absorptionSigmaA[0] - -Math.log(0.4) / 1.2) < 1e-6);

  const canonical = compileCanonicalMaterial(glassLike);
  assert.equal(canonical.optical.ior, 1.333);
  assert.equal(canonical.optical.thicknessFactor, 0.08);

  const compiled = compileMaterialProduct([glassLike], () => "0".repeat(64));
  assert.ok(compiled.instances[0].optical);
  const [restored] = instantiateMaterialProduct(compiled, new Map());
  assert.ok(restored instanceof StandardMaterial);
  assert.ok(Math.abs(restored.ior_factor - 1.333) < 1e-6);
  assert.ok(Math.abs(restored.attenuation_distance - 1.2) < 1e-6);
  assert.ok(Math.abs(restored.thickness_factor - 0.08) < 1e-6);
  assert.ok(Math.abs(restored.attenuation_color.r - 0.4) < 1e-6);
  assert.ok(Math.abs(restored.attenuation_color.g - 0.85) < 1e-6);
  assert.ok(Math.abs(restored.attenuation_color.b - 0.9) < 1e-6);
});

test("VT policy uses explicit owner ceilings and keeps the production upload ramp", () => {
  const defaults = virtualTextureSettings();
  const summary = virtualTextureBudgetSummary(defaults);
  assert.equal(summary.physicalAtlasBytes, 144 * 1024 ** 2);
  assert.equal(summary.totalBytes, 196 * 1024 ** 2);
  const smallPromotionBudgetBytes = 13 * 1024 ** 2 + 7;
  const configured = virtualTextureSettings({ smallPromotionBudgetBytes, uploadBytes: 3 * 1024 ** 2 + 256 });
  assert.equal(configured.smallPromotionBudgetBytes, smallPromotionBudgetBytes);
  assert.equal(configured.uploadBytes, 3 * 1024 ** 2 + 256);
  assert.equal(MICRO_NTC_RING_TOTAL_BYTES, 2 * 1024 ** 2);

  // Quiet-frame EMA scheduling (no fixed 60 Hz constant, no 3-frame stall, no 64-page cold spike).
  const busyLegacy = computeVtTranscodeFrameBudget({
    maxRemainingPages: 64,
    pendingDemand: 64,
    residentCount: 300,
    lastFrameMs: 14.0,
    emaFrameMs: 8.0,
    singleKernelNtc: false,
    amortizationOff: false
  });
  assert.equal(busyLegacy.quietFrame, false);
  assert.ok(busyLegacy.maxPages >= 2, "must guarantee >= 2 pages/frame even on busy frames");

  const quietCold = computeVtTranscodeFrameBudget({
    maxRemainingPages: 64,
    pendingDemand: 64,
    residentCount: 0,
    lastFrameMs: 8.2,
    emaFrameMs: 8.0,
    singleKernelNtc: false,
    amortizationOff: false
  });
  assert.equal(quietCold.quietFrame, true);
  assert.ok(quietCold.maxPages >= 6 && quietCold.maxPages <= 16, "must cap cold start to <= 1 full Super-Tile (16 pages) without 64-page spike");

  // Rate independence: 3 ms (333 Hz) and 22 ms (45 Hz) both classify relative to EMA identically!
  const fastGpu = computeVtTranscodeFrameBudget({
    maxRemainingPages: 24,
    pendingDemand: 24,
    residentCount: 200,
    lastFrameMs: 3.1,
    emaFrameMs: 3.0,
    singleKernelNtc: true,
    amortizationOff: false
  });
  const slowGpu = computeVtTranscodeFrameBudget({
    maxRemainingPages: 24,
    pendingDemand: 24,
    residentCount: 200,
    lastFrameMs: 22.8,
    emaFrameMs: 22.0,
    singleKernelNtc: true,
    amortizationOff: false
  });
  assert.equal(fastGpu.maxPages, slowGpu.maxPages);
  assert.equal(fastGpu.maxPages, 12, "24 NTC pages converge in 2 quiet frames");
});

test("G.6b: TV-MicroNTC + u16 Guided-BC7 codec, 8 px skirt, OEIM directory, and all 5 RDO guardrails", () => {
  assert.equal(MICRO_NTC_MLP_BYTES, 3728);
  assert.equal(MICRO_NTC_SHARED_BYTES, 5632, "time-multiplexed LDS must stay exactly 5.50 KiB");

  // Synthesize a 280x144 continuous PBR panorama and slice two 144x144 Super-Tiles with 8 px overlap!
  const fullW = 280;
  const tileW = 144;
  const tileH = 144;
  const makeFullPbr = (w, h) => {
    const p0 = new Uint8Array(w * h * 3);
    const p1 = new Uint8Array(w * h * 2);
    const p2 = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const u = x / w;
        const v = y / h;
        const wave = 0.5 + 0.35 * Math.sin(u * Math.PI * 6) * Math.cos(v * Math.PI * 4);
        const micro = 0.08 * Math.sin(x * 0.55) * Math.cos(y * 0.45);
        p0[i * 3] = Math.max(0, Math.min(255, Math.round((0.35 + 0.45 * wave + micro) * 255)));
        p0[i * 3 + 1] = Math.max(0, Math.min(255, Math.round((0.28 + 0.4 * (1 - wave) + micro) * 255)));
        p0[i * 3 + 2] = Math.max(0, Math.min(255, Math.round((0.22 + 0.3 * u + micro) * 255)));
        p1[i * 2] = Math.max(0, Math.min(255, Math.round((0.5 + 0.25 * Math.cos(u * Math.PI * 6)) * 255)));
        p1[i * 2 + 1] = Math.max(0, Math.min(255, Math.round((0.5 + 0.25 * Math.sin(v * Math.PI * 4)) * 255)));
        p2[i * 3] = Math.max(0, Math.min(255, Math.round((0.75 + 0.2 * wave) * 255)));
        p2[i * 3 + 1] = Math.max(0, Math.min(255, Math.round((0.18 + 0.55 * wave + 0.05 * Math.sin(x * 0.3)) * 255)));
        p2[i * 3 + 2] = x % 32 < 8 ? 220 : 20;
      }
    }
    return { p0, p1, p2 };
  };
  const sliceTile = (full, x0) => {
    const p0 = new Uint8Array(tileW * tileH * 3);
    const p1 = new Uint8Array(tileW * tileH * 2);
    const p2 = new Uint8Array(tileW * tileH * 3);
    for (let y = 0; y < tileH; y++) {
      for (let x = 0; x < tileW; x++) {
        const si = y * fullW + (x0 + x);
        const di = y * tileW + x;
        p0[di * 3] = full.p0[si * 3];
        p0[di * 3 + 1] = full.p0[si * 3 + 1];
        p0[di * 3 + 2] = full.p0[si * 3 + 2];
        p1[di * 2] = full.p1[si * 2];
        p1[di * 2 + 1] = full.p1[si * 2 + 1];
        p2[di * 3] = full.p2[si * 3];
        p2[di * 3 + 1] = full.p2[si * 3 + 1];
        p2[di * 3 + 2] = full.p2[si * 3 + 2];
      }
    }
    return { p0, p1, p2 };
  };

  const full = makeFullPbr(fullW, tileH);
  const leftSrc = sliceTile(full, 0);
  // Adjacent 144x144 VT Super-Tiles (128 px payload + 8 px border on each side) overlap by 2 * 8 = 16 px.
  const rightSrc = sliceTile(full, tileW - 2 * MICRO_NTC_SKIRT_PX);

  const leftTile = encodeAnalyticMicroNtcTile({
    width: tileW,
    height: tileH,
    p0Rgb: leftSrc.p0,
    p1NormalXy: leftSrc.p1,
    p2OrmRgb: leftSrc.p2
  });
  const rightTile = encodeAnalyticMicroNtcTile({
    width: tileW,
    height: tileH,
    p0Rgb: rightSrc.p0,
    p1NormalXy: rightSrc.p1,
    p2OrmRgb: rightSrc.p2
  });

  // Binary MNTC v1 pack/unpack round-trip
  const packed = packMicroNtcTilePayload(leftTile);
  assert.equal(new DataView(packed.buffer, packed.byteOffset, packed.byteLength).getUint32(0, true), MICRO_NTC_MAGIC);
  const unpacked = unpackMicroNtcTilePayload(packed);
  assert.equal(unpacked.width, tileW);
  assert.equal(unpacked.height, tileH);
  assert.deepEqual(unpacked.mlpWords, leftTile.mlpWords);
  assert.deepEqual(unpacked.guideP0Words, leftTile.guideP0Words);

  // CPU evaluator accuracy & 3-light OpenPBR GGX FLIP proxy
  const decP0 = new Uint8Array(tileW * tileH * 3);
  const decP1 = new Uint8Array(tileW * tileH * 2);
  const decP2 = new Uint8Array(tileW * tileH * 3);
  for (let y = 0; y < tileH; y++) {
    for (let x = 0; x < tileW; x++) {
      const ch = evaluateMicroNtcTexelCpu(unpacked, x, y);
      const p = y * tileW + x;
      decP0[p * 3] = ch[0];
      decP0[p * 3 + 1] = ch[1];
      decP0[p * 3 + 2] = ch[2];
      decP1[p * 2] = ch[3];
      decP1[p * 2 + 1] = ch[4];
      decP2[p * 3] = ch[5];
      decP2[p * 3 + 1] = ch[6];
      decP2[p * 3 + 2] = ch[7];
    }
  }
  const q = evaluateThreeLightOpenPbrFlipProxy({
    width: tileW,
    height: tileH,
    refP0Rgb: leftSrc.p0,
    refP1NormalXy: leftSrc.p1,
    refP2OrmRgb: leftSrc.p2,
    decP0Rgb: decP0,
    decP1NormalXy: decP1,
    decP2OrmRgb: decP2
  });
  assert.ok(q.p0PsnrDb >= 38, `p0PsnrDb=${q.p0PsnrDb} < 38 dB`);
  assert.ok(q.flipMean <= MICRO_NTC_RDO_FLIP_MEAN_MAX, `flipMean=${q.flipMean} > 0.045`);

  // Guardrail 4: 8 px Super-Tile skirt consistency
  const skirt = verifySuperTileSkirtConsistency(leftTile, rightTile, MICRO_NTC_SKIRT_PX);
  assert.equal(skirt.passed, true, `8 px skirt mismatch: maxDelta=${skirt.maxDelta}`);

  // Guardrails 1, 2, 3: eligibility matrix
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "dev",
      semantics: ["color-rgb", "normal-xy", "data-rgb"],
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false
    }).eligible,
    false,
    "Guardrail 3: cook:dev must stay bc-page"
  );
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "release",
      semantics: ["color-rgb", "exact-r", "data-rgb"],
      materialExclusive: true,
      hasExactCoveragePlane: true,
      hasHdrEmissive: false
    }).eligible,
    false,
    "Guardrail 1: exact-r must remain lossless bypass"
  );
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "release",
      semantics: ["color-rgb", "normal-xy", "data-rgb"],
      materialExclusive: false,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false
    }).eligible,
    false,
    "Guardrail 2: cross-material shared texture must route to bc-page"
  );
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "release",
      semantics: ["color-rgb", "normal-xy", "data-rgb"],
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: true
    }).eligible,
    false,
    "Guardrail 2: HDR emissive must route to bc-page"
  );
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "release",
      semantics: ["color-rgb", "normal-xy"],
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false
    }).eligible,
    false,
    "Guardrail 2: 2-plane texture must route to bc-page"
  );
  assert.equal(
    checkMicroNtcEligibility({
      cookProfile: "release",
      semantics: ["color-rgb", "normal-xy", "data-rgb"],
      materialExclusive: true,
      hasExactCoveragePlane: false,
      hasHdrEmissive: false
    }).eligible,
    true
  );

  // Guardrail 5: offline RDO dual-gate
  assert.equal(
    evaluateMicroNtcRdoGate({ ntcZstdBytes: 860, bcZstdBytes: 1000, tileFlipMean: 0.02 }).selectedKind,
    "bc-page",
    "byteRatio > 0.85 must fallback to bc-page"
  );
  assert.equal(
    evaluateMicroNtcRdoGate({ ntcZstdBytes: 500, bcZstdBytes: 1000, tileFlipMean: 0.05 }).selectedKind,
    "bc-page",
    "FLIP > 0.045 must fallback to bc-page"
  );
  assert.equal(
    evaluateMicroNtcRdoGate({ ntcZstdBytes: 600, bcZstdBytes: 1000, tileFlipMean: 0.02, skirtMaxDelta: 0.05 }).selectedKind,
    "bc-page",
    "skirtMaxDelta > 0.035 must fallback to bc-page"
  );
  const rdoPass = evaluateMicroNtcRdoGate({
    ntcZstdBytes: 520,
    bcZstdBytes: 1000,
    tileFlipMean: q.flipMean,
    skirtMaxDelta: skirt.maxDelta
  });
  assert.equal(rdoPass.selectedKind, "ntc-guided-bc");
  assert.ok(rdoPass.byteRatio <= MICRO_NTC_RDO_BYTE_RATIO_MAX);

  // OEIM ImageTextureDirectory binary round-trip with kind: "ntc-guided-bc"
  const dir = {
    schemaVersion: 6,
    sourceRevision: "a".repeat(64),
    recipe: "b".repeat(64),
    width: 128,
    height: 128,
    mipCount: 8,
    quality: "high",
    planes: [
      {
        semantic: "color-rgb",
        mode: "virtual",
        mips: "provided",
        target: "bc7-rgb",
        addressU: "repeat",
        addressV: "repeat",
        alphaScales: [],
        constants: [null, null, null, 255]
      }
    ],
    items: [
      {
        id: 0,
        plane: 0,
        mip: 0,
        x: 0,
        y: 0,
        width: 144,
        height: 144,
        kind: "ntc-guided-bc",
        codec: "zstd",
        bytes: packed.byteLength,
        decodedBytes: packed.byteLength,
        sha256: "0".repeat(64)
      },
      {
        id: 1,
        plane: 0,
        mip: 1,
        x: 0,
        y: 0,
        width: 144,
        height: 144,
        kind: "ntc-guided-bc",
        codec: "zstd",
        bytes: packed.byteLength,
        decodedBytes: packed.byteLength,
        sha256: "1".repeat(64)
      }
    ]
  };
  const encodedDir = writeImageTextureDirectory(dir);
  const decodedDir = readImageTextureDirectory(encodedDir);
  assert.equal(decodedDir.items[0].kind, "ntc-guided-bc");
  assert.equal(decodedDir.items[0].decodedBytes, packed.byteLength);
});


test("R3.03 EON storage is independently demand-allocated, byte-exact and never a Slab1 wave",()=>{
  const none=planSparseTileClosurePool(129,65,false);
  const eon=planSparseTileClosurePool(129,65,true,false,{hasEon:true,hasSlab1:false});
  const old=planSparseTileClosurePool(129,65,true,false,{hasEon:false,hasSlab1:true});
  const mixed=planSparseTileClosurePool(129,65,true,true,{hasEon:true,hasSlab1:true});
  assert.equal(none.totalBytes,0);
  assert.equal(eon.eonBytes,17*9*64);
  assert.equal(eon.slab1Cap,0); assert.equal(eon.slab2Cap,0); assert.equal(eon.maxWaves,1);
  assert.equal(eon.headerClearBytes,eon.headerBytes+eon.eonBytes);
  assert.equal(sparseClosurePoolMetaWords(eon)[8],eon.eonWordBase);
  assert.equal(old.eonBytes,0); assert.equal(sparseClosurePoolMetaWords(old)[8],0);
  assert.equal(mixed.eonBytes,eon.eonBytes);assert.ok(mixed.slab1Cap>0&&mixed.slab2Cap>0);
  assert.ok(eon.eonWordBase+eon.eonBytes/4<=eon.slab1WordBase);
  assert.ok(mixed.eonWordBase+mixed.eonBytes/4<=mixed.slab1WordBase);
});
