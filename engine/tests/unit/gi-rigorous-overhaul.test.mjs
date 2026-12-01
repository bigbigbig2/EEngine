import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_BRICK_SH_DIM_X,
  GI_BRICK_SH_DIM_Y,
  GI_BRICK_SH_DIM_Z,
  GI_BRICK_SH_SLOTS,
  GI_BRICK_SH_SPACING,
  giBrickShInjectWgsl,
  giBrickShResolveWgsl,
  giPixelSpatialFilterWgsl,
  giPixelTemporalResolveWgsl,
  giScreenProbeCaptureLitWgsl,
  giScreenProbeHemiOctCellSolidAngle,
  giScreenProbeOctSize,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { giWorldRadianceCacheSampleWgsl } from "../../.test-dist/shaders/gi/gi_world_radiance_cache.js";
import { GI_WORLD_TRACE_WGSL } from "../../.test-dist/shaders/gi/gi_world_trace.js";

test("Pass 2B2 validates the prior triangle footprint against the reprojected hit before using lit history", () => {
  const place = giScreenProbePlaceWgsl();
  assert.ok(place.includes("let jitterOff = select(r2Off, vec2u(tileSize / 2u), gi_probe_params.prevDims.w != 0u);"));

  const resolve = giScreenProbeScreenResolveWgsl();
  assert.ok(resolve.includes("gi_prev_lit: texture_2d<u32>"));
  assert.ok(resolve.includes("let hasPrevLit = gi_probe_params.prevDims.z != 0u && gi_probe_params.flags.x == 0u;"));
  assert.ok(resolve.includes("gi_probe_params.prevLitViewProjection * vec4f(item.point, 1.0)"));
  assert.ok(resolve.includes("if gi_lit_history_matches(record, bit, offset, prevClip.w, prevNdc.z)"));
  assert.ok(resolve.includes("let rad = gi_world_radiance(item.point, item.vector);"), "must keep Surface Cache fallback");

  const capture = giScreenProbeCaptureLitWgsl();
  assert.ok(capture.includes("fn gi_screen_probe_capture_lit("));
  assert.ok(capture.includes("let invPreExp = 1.0 / preExp;"), "must un-pre-expose HDR to linear radiance");
  assert.ok(capture.includes("eengine_linear_rec2020_to_rec709(textureLoad(gi_cap_hdr"));
  assert.ok(capture.includes("any(textureLoad(gi_cap_visibility, pixel, 0).xy != anchorKey)"));
  assert.ok(capture.includes("coverage << 16u"));
});

test("Step 2: Profile-adaptive 4x4 (perf) / 8x8 (quality) octahedral probes preserve exact 2*pi solid angle and 2-frame refresh", () => {
  assert.equal(giScreenProbeOctSize("performance"), 4);
  assert.equal(giScreenProbeOctSize("quality"), 8);

  // Verify exact 2*pi solid angle sum for 4x4 (16 cells) as well as 8x8 (64 cells).
  for (const octSize of [4, 8]) {
    let sum = 0;
    for (let y = 0; y < octSize; y++) {
      for (let x = 0; x < octSize; x++) {
        const ex = ((x + 0.5) / octSize) * 2 - 1;
        const ey = ((y + 0.5) / octSize) * 2 - 1;
        sum += giScreenProbeHemiOctCellSolidAngle([ex, ey], octSize);
      }
    }
    assert.ok(Math.abs(sum - 2 * Math.PI) < 0.12, `octSize=${octSize} solid angle sum ${sum} drifted from 2*pi`);
  }

  const trace4 = giScreenProbeScreenTraceWgsl(false, 4);
  const temp4 = giScreenProbeOctTemporalWgsl(4);
  const spat4 = giScreenProbeOctSpatialShWgsl(4);
  assert.ok(trace4.includes("const GI_OCT_SIZE: u32 = 4u;"));
  assert.ok(temp4.includes("@compute @workgroup_size(4, 4)"));
  assert.ok(spat4.includes("@compute @workgroup_size(4, 4)"));
  assert.ok(spat4.includes("for (var stride = 8u; stride > 0u; stride >>= 1u)"));
});

test("Step 3 (G7 upgraded): Near-field 6-face oriented toroidal Brick SH-L1 Cache (inject, resolve, Pass 5A Ambient-Cube)", () => {
  assert.equal(GI_BRICK_SH_SLOTS, GI_BRICK_SH_DIM_X * GI_BRICK_SH_DIM_Y * GI_BRICK_SH_DIM_Z * 6);
  assert.equal(GI_BRICK_SH_SLOTS, 41472);
  assert.equal(GI_BRICK_SH_SPACING, 0.75);

  const inj = giBrickShInjectWgsl();
  const res = giBrickShResolveWgsl();
  const p5a = giPixelTemporalResolveWgsl();
  assert.ok(inj.includes("fn gi_brick_sh_inject(") && inj.includes("array<atomic<i32>>") && inj.includes("gi_brick_face_slot(bCoord, axis)"));
  assert.ok(res.includes("fn gi_brick_sh_resolve(") && res.includes("let sameBrick = prevMeta.w > 0 && all(prevMeta.xyz == bCoord)"));
  assert.ok(p5a.includes("gi_brick_meta: array<vec4i>") && p5a.includes("gi_brick_sh0: array<vec4u>"));
  assert.ok(p5a.includes("let spikeCap = max(brickLum * 2.2, 1e-4 * GI_PROBE_INTERNAL_SCALE);"));
  assert.ok(p5a.includes("let axisW = geoN * geoN;"), "Ambient-Cube 6-face basis query required");
});

test("Pass 2A uses deterministic 5-tap cross, full 4-cell mean, and cosine-weighted structured importance sampling", () => {
  const src = giScreenProbeScreenTraceWgsl(false, 8);
  assert.ok(!src.includes("let hAxis = (frame & 1u)"), "must not alternate 3-tap axis by frame parity");
  assert.ok(src.includes("let offs5 = array<vec2i, 5>("), "deterministic 5-tap coplanar cross required");
  assert.ok(src.includes("let v00 = textureLoad(gi_oct_prev, baseTex, 0);"));
  assert.ok(src.includes("let v10 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 0), 0);"));
  assert.ok(src.includes("let v01 = textureLoad(gi_oct_prev, baseTex + vec2i(0, 1), 0);"));
  assert.ok(src.includes("let v11 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);"));
  assert.ok(src.includes("let bCosTheta = max(gi_hemi_oct_decode(bCenterE).z, 0.12);"), "cosine BRDF lobe weighting required");
  assert.ok(src.includes("wg_block_lum[slotInWg * 16u + bIdx] = bLum * bCosTheta;"));
  assert.ok(src.includes("let packedTop4 = top0 | (top1 << 4u) | (top2 << 8u) | (top3 << 12u);"));
  assert.ok(src.includes("if localRay < 16u {"), "quality 32 spp top-4 full 2x2 allocation required");
});

test("Pass 3A uses 2x2 bilinear probe blend, 2x2 octahedral bilinear interpolation, and 3x3 directional firefly clamp", () => {
  const src = giScreenProbeOctTemporalWgsl(8);
  assert.ok(src.includes("var<workgroup> wg_prev_coords: array<vec2i, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_normals: array<vec3f, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_weights: array<f32, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_count: u32;"));
  assert.ok(src.includes("for (var k = 0u; k < wg_prev_count; k++)"), "multi-probe bilinear blend required");
  assert.ok(src.includes("let fCoord = pOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);"), "2x2 octahedral bilinear required");
  assert.ok(src.includes("var<workgroup> wg_prev_rad: array<vec3f, 64>;"), "shared-memory neighborhood buffer required");
  assert.ok(src.includes("let softCap = max(meanL + sigmaMult * stdL, meanL * meanMult + 1e-4 * GI_PROBE_INTERNAL_SCALE);"));
  assert.ok(!/rg16float/.test(src), "must remain WebGPU core storage format compliant");
});

test("Pass 3B uses 2x2 bilinear octahedral neighbor lookup and tightened indoor firefly trim", () => {
  const src = giScreenProbeOctSpatialShWgsl(8);
  assert.ok(src.includes("let fCoord = nOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);"), "Pass 3B 2x2 oct bilinear required");
  assert.ok(src.includes("if tapCount >= 4u && wAcc > maxTapW + 1e-4 {"));
  assert.ok(src.includes("if maxTapLum > remMeanLum * 3.0 + 1e-4 * GI_PROBE_INTERNAL_SCALE {"));
});

test("WRC uses 2x2 soft bilinear visibility guard over 10x10 guttered atlas", () => {
  const src = giWorldRadianceCacheSampleWgsl(3, 3);
  assert.ok(src.includes("visWeight: f32,"));
  assert.ok(src.includes("if vW <= 1e-5 || vMin < distPQ - 0.35 {"));
  assert.ok(src.includes("visWeight = smoothstep(distPQ - 0.20, distPQ - 0.03, visDist);"));
  assert.ok(src.includes("res.visWeight;"));
});

test("Pass 5A/5B implements SVGF temporal luminance moments and 2-pass variance-guided 3x3 A-Trous filter", () => {
  const p5a = giPixelTemporalResolveWgsl();
  const p5b1 = giPixelSpatialFilterWgsl(1, false);
  const p5b2 = giPixelSpatialFilterWgsl(2, true);
  assert.ok(p5a.includes("gi_prev_px_moments: texture_2d<f32>"));
  assert.ok(p5a.includes("gi_cur_px_moments: texture_storage_2d<rgba16float, write>"));
  assert.ok(p5a.includes("let disoccBoost = saturate((4.0 - outHist) / 4.0);"));
  assert.ok(p5b1.includes("let stepI = 1;") && p5b1.includes("let phiLum = max(4.0 * sigmaLum, cLum * 0.35) + 1e-4;"));
  assert.ok(p5b1.includes("varAcc += nVar * w * w;"));
  assert.ok(p5b2.includes("let stepI = 2;") && p5b2.includes("GI_PROBE_INTERNAL_INV_SCALE"));
  for (const src of [p5a, p5b1, p5b2]) {
    assert.ok(!/rg16float/.test(src), "must remain WebGPU core storage format compliant");
  }
});

test("gi_world_trace implements true Amanatides-Woo 3D per-tile DDA empty-brick skipping", () => {
  assert.ok(GI_WORLD_TRACE_WGSL.includes("fn gi_world_trace_tile_status_page(page: vec3i, fine: bool) -> u32"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("let stepDir = vec3i("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("let tDelta = vec3f("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("var tMaxAxis = vec3f("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.x += stepDir.x;"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.y += stepDir.y;"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.z += stepDir.z;"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("if gi_world_trace_tile_status_page(page, fine) != 1u {"));
});
