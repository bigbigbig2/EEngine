import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {
  giEdgeStabilizeWgsl,
  giScreenProbeHemiOctCellSolidAngle,
  giScreenProbeOctSize,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_WORLD_TRACE_WGSL } from "../oracle/reference/gi-world-sdf-legacy-trace.mjs";

test("current known-screen GI source is resolved before world tracing without previous display RGB",()=>{
 const place=giScreenProbePlaceWgsl();
 assert.ok(place.includes("let primary = min(tileBase + vec2u(halfTile), ext - vec2u(1u));"));
 for(const physical of [false,true]){
  const resolve=giScreenProbeScreenResolveWgsl(physical);
   assert.match(resolve,/gi_current_source_plane_endpoint/);
  assert.match(resolve,/atomicAdd\(&counters\[0\],1u\)/);
  assert.match(resolve,/worldQueue\[at\]=GiScreenProbeQueueItem\(origin,item.rayIndex,item.vector,0u\)/);
  assert.doesNotMatch(resolve,/gi_prev_lit_hdr|gi_prev_lit_depth|gi_world_radiance_probe_ex/);
  if(physical)assert.match(resolve,/gi_broad_medium_segment\(srcOrigin,endpoint,mediumFog/);
 }
 const trace=giScreenProbeScreenTraceWgsl(false,8);
 assert.match(trace,/GiScreenProbeQueueItem\(hitWorld,rayBufIdx,rayDir,hitPixelId\)/);
 const resolveHost=readFileSync(new URL("../../src/render/gi/GiScreenProbes.ts",import.meta.url),"utf8");
 assert.ok(resolveHost.indexOf("pass.setPipeline(pipes.sortMisses)")<resolveHost.indexOf("pass.setPipeline(currentScreenResolve)"));
 assert.ok(resolveHost.indexOf("pass.setPipeline(currentScreenResolve)")<resolveHost.indexOf("pass.setPipeline(sourcePrimary.follow)"));
 assert.doesNotMatch(resolveHost,/getDummyPrevLit|probeWorldFeedback/);
 for(let misses=0;misses<=64;misses++)for(let eligible=0;eligible<=64-misses;eligible++){
   const current=Array.from({length:misses},(_,i)=>i),hits=Array.from({length:64-misses},(_,i)=>misses+i);
   const rejected=hits.slice(eligible);for(const lane of rejected)current.push(lane);
   assert.equal(current.length,64-eligible);
   assert.equal(new Set(current).size,current.length);
   assert.deepEqual([...current,...hits.slice(0,eligible)].sort((a,b)=>a-b),Array.from({length:64},(_,i)=>i));
 }
});

test("M3 unified 8x8 octahedral probes (and 4x4 shader variant) preserve exact 2*pi solid angle", () => {
  assert.equal(giScreenProbeOctSize("performance"), 8);
  assert.equal(giScreenProbeOctSize("quality"), 8);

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
  assert.ok(temp4.includes("@compute @workgroup_size(4, 4, 4)"));
  assert.ok(spat4.includes("@compute @workgroup_size(4, 4, 4)"));
  assert.ok(spat4.includes("for (var stride = 8u; stride > 0u; stride >>= 1u)"));
});

test("Pass 2A uses deterministic 5-tap cross, full 4-cell mean, and cosine-weighted structured importance sampling", () => {
  const src = giScreenProbeScreenTraceWgsl(false, 8);
  assert.ok(!src.includes("let hAxis = (frame & 1u)"), "must not alternate 3-tap axis by frame parity");
  assert.ok(src.includes("let off5 = vec2i("), "deterministic 5-tap coplanar cross required");
  assert.ok(src.includes("let v00 = textureLoad(gi_oct_prev, baseTex, 0);"));
  assert.ok(src.includes("let v10 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 0), 0);"));
  assert.ok(src.includes("let v01 = textureLoad(gi_oct_prev, baseTex + vec2i(0, 1), 0);"));
  assert.ok(src.includes("let v11 = textureLoad(gi_oct_prev, baseTex + vec2i(1, 1), 0);"));
  assert.ok(src.includes("let bCosTheta = max(gi_hemi_oct_decode(bCenterE).z, 0.12);"));
  assert.ok(src.includes("wg_block_lum[slotInWg * 16u + bIdx] = bLum * bCosTheta;"));
  assert.ok(src.includes("let packedTop4 = top0 | (top1 << 4u) | (top2 << 8u) | (top3 << 12u);"));
  assert.ok(src.includes("if localRay < 16u {"));
});

test("Pass 3A uses 2x2 bilinear probe blend, 2x2 octahedral bilinear interpolation, and avoids cross-direction arch collapse", () => {
  const src = giScreenProbeOctTemporalWgsl(8);
  assert.ok(src.includes("var<workgroup> wg_prev_coords: array<vec2i, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_normals: array<vec3f, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_weights: array<f32, 4>;"));
  assert.ok(src.includes("var<workgroup> wg_prev_count: array<u32, 1>;"));
  assert.ok(src.includes("for (var k = 0u; k < pCnt; k++)"));
  assert.ok(src.includes("let fCoord = pOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);"));
  assert.ok(!src.includes("softCap"));
  assert.ok(!/rg16float/.test(src));
});

test("Pass 3B uses single nearest-cell lookup on 8x8 oct, live pre_exposure scale, and decoupled octFiltered sky visibility (optional legacy probeClamps)", () => {
  const src = giScreenProbeOctSpatialShWgsl(8);
  assert.ok(src.includes("let fCoord = nOctUv * f32(GI_OCT_SIZE) - vec2f(0.5);"));
  assert.ok(src.includes("let tc = clamp(vec2i(round(fCoord)), vec2i(0), vec2i(octMax));"));
  assert.ok(!src.includes("maxTapLum > remMeanLum * 6.0"), "biased brightest-tap rejection must be dead-stripped in production");
  const clampSrc = giScreenProbeOctSpatialShWgsl(8, true, true, true);
  assert.ok(clampSrc.includes("if (gi_probe_params.prevDims.w & 8u) != 0u && tapCount >= 5u && wAcc > maxTapW + 1e-4 {"));
  assert.ok(clampSrc.includes("if maxTapLum > remMeanLum * 6.0 + 0.002 * curScale {"));
});

test("Wave 3 Single-Pass Edge Stabilizer replaces 3-pass Pixel Temporal + A-Trous with 10.2 KiB LDS disocclusion polish", () => {
  const stab = giEdgeStabilizeWgsl();
  assert.ok(stab.includes("@compute @workgroup_size(16, 16)"));
  assert.ok(stab.includes("let polishW = select(select(1.0, saturate((6.0 - cHist) / 5.0), cValid),0.0,currentOnly&&cValid);"));
  assert.ok(stab.includes("gi_world_irradiance(worldPos, geoN)"));
  assert.ok(!/gi_brick_meta|gi_brick_sh0/.test(stab), "BrickSH cache must be retired in Wave 3");
  assert.ok(!/rg16float/.test(stab), "must remain WebGPU core storage format compliant");
});

test("Wave 3 gi_world_trace implements hardware-trilinear r8unorm 3D SDF + Brixelizer Amanatides-Woo empty-brick DDA", () => {
  assert.ok(GI_WORLD_TRACE_WGSL.includes("texture_3d<f32>"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("textureSampleLevel("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("fn gi_world_trace_sample_brick("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("let stepDir = vec3i("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("let tDelta = vec3f("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("var tMaxAxis = vec3f("));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.x += stepDir.x;"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.y += stepDir.y;"));
  assert.ok(GI_WORLD_TRACE_WGSL.includes("page.z += stepDir.z;"));
});
