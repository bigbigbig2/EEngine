import {giScreenProbeWorldTraceWgsl} from "../oracle/reference/gi-screen-legacy-sdf.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {giReceiverDenseAdmission} from "../../.test-dist/render/gi/GiScreenProbes.js";
import {
  GI_SCREEN_PROBE_OCT_CELLS,
  GI_SCREEN_PROBE_OCT_SIZE,
  GI_SCREEN_PROBE_TILE,
  giScreenProbeGrid,
  giScreenProbeHemiOctCellSolidAngle,
  giScreenProbeHemiOctCellMoments,
  giScreenProbeHemiOctDecode,
  giScreenProbeHemiOctEncode,
  giScreenProbeOctDecode,
  giScreenProbeOctEncode,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeRayBudget,
  giScreenProbeRaysPerProbe,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeWorldTraceCwbvh8Wgsl, decodeGiWorldTraversalAudit,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_SCREEN_TRACE_WGSL, decodeGiScreenMiss, GI_SCREEN_REASON } from "../../.test-dist/shaders/gi/gi_screen_trace.js";

test("giScreenProbeGrid and ray budgets match G6-P 16 px octahedral profiles", () => {
  assert.equal(GI_SCREEN_PROBE_TILE, 16);
  assert.equal(GI_SCREEN_PROBE_OCT_SIZE, 8);
  assert.equal(GI_SCREEN_PROBE_OCT_CELLS, 64);
  const g1080 = giScreenProbeGrid(1920, 1080);
  assert.deepEqual(g1080, { width: 120, height: 68, count: 8160 });
  assert.equal(giScreenProbeRaysPerProbe("performance"), 8);
  assert.equal(giScreenProbeRaysPerProbe("quality"), 32);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "performance"), 65280);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "quality"), 261120);
  assert.deepEqual(giScreenProbeGrid(1, 1), { width: 1, height: 1, count: 1 });
});

test("giScreenProbeOctEncode / Decode round-trips unit normals across all octants", () => {
  const normals = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0.57735027, 0.57735027, 0.57735027],
    [-0.57735027, 0.57735027, -0.57735027],
    [0.3, -0.4, -0.8660254],
  ];
  for (const n of normals) {
    const enc = giScreenProbeOctEncode(n);
    assert.ok(enc[0] >= -1.0001 && enc[0] <= 1.0001 && enc[1] >= -1.0001 && enc[1] <= 1.0001);
    const dec = giScreenProbeOctDecode(enc);
    const dot = n[0] * dec[0] + n[1] * dec[1] + n[2] * dec[2];
    assert.ok(dot > 0.9999, `oct roundtrip dot=${dot} for ${JSON.stringify(n)}`);
  }
});

test("giScreenProbeHemiOctEncode / Decode bijection and exact 2*pi solid-angle sum", () => {
  const dirs = [
    [0, 0, 1],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0.57735027, 0.57735027, 0.57735027],
    [-0.4, 0.3, 0.8660254],
    [0.7, -0.6, 0.38729833],
  ];
  for (const d of dirs) {
    const enc = giScreenProbeHemiOctEncode(d);
    assert.ok(enc[0] >= -1.0001 && enc[0] <= 1.0001 && enc[1] >= -1.0001 && enc[1] <= 1.0001);
    const dec = giScreenProbeHemiOctDecode(enc);
    assert.ok(dec[2] >= -1e-6, `decoded hemisphere z must be >= 0, got ${dec[2]}`);
    const dot = d[0] * dec[0] + d[1] * dec[1] + d[2] * dec[2];
    assert.ok(dot > 0.9999, `hemi oct roundtrip dot=${dot} for ${JSON.stringify(d)}`);
  }

  let omegaSum = 0;
  let zOmegaSum = 0;
  for (let oy = 0; oy < GI_SCREEN_PROBE_OCT_SIZE; oy++) {
    for (let ox = 0; ox < GI_SCREEN_PROBE_OCT_SIZE; ox++) {
      const ex = ((ox + 0.5) / GI_SCREEN_PROBE_OCT_SIZE) * 2 - 1;
      const ey = ((oy + 0.5) / GI_SCREEN_PROBE_OCT_SIZE) * 2 - 1;
      const d = giScreenProbeHemiOctDecode([ex, ey]);
      const dOmega = giScreenProbeHemiOctCellSolidAngle([ex, ey]);
      assert.ok(dOmega > 0);
      omegaSum += dOmega;
      zOmegaSum += d[2] * dOmega;
    }
  }
  // Exact hemisphere integral: int dOmega = 2*pi, int cos(theta) dOmega = pi
  assert.ok(Math.abs(omegaSum - Math.PI * 2) < 0.08, `hemisphere solid angle sum ${omegaSum} should approximate 2*pi`);
  assert.ok(Math.abs(zOmegaSum / omegaSum - 0.5) < 0.02, `mean hemisphere cosine ${zOmegaSum / omegaSum} should approximate 0.5`);
});

test("gi_screen_trace implements Strategy 2 toward-camera rejection and t_last_clear handoff", () => {
  assert.match(GI_SCREEN_TRACE_WGSL, /fn gi_screen_trace\(/);
  assert.match(GI_SCREEN_TRACE_WGSL, /let towardCamera = direction\.z > 0\.0;/);
  assert.match(GI_SCREEN_TRACE_WGSL, /lastClearScreenT/);
  assert.doesNotMatch(GI_SCREEN_TRACE_WGSL, /sssr_march/);
});

test("R5.01 raw hit and final world qualification remain distinct, compact ABI unchanged",()=>{
  const pack=(raw,final,steps,self)=>(raw|(final<<8)|(steps<<16)|(self<<24))>>>0;
  assert.deepEqual(decodeGiScreenMiss(pack(0,GI_SCREEN_REASON.grazing,24,3)),{raw:0,final:9,steps:24,selfAdvance:3});
  assert.deepEqual(decodeGiScreenMiss(pack(0,GI_SCREEN_REASON.dynamic,12,0)),{raw:0,final:10,steps:12,selfAdvance:0});
  assert.deepEqual(decodeGiScreenMiss(pack(GI_SCREEN_REASON.budget,GI_SCREEN_REASON.budget,24,2)),{raw:3,final:3,steps:24,selfAdvance:2});
  for(const subgroup of [false,true]){
    const source=giScreenProbeScreenTraceWgsl(subgroup);
    assert.match(source,/finalReason = 9u/);assert.match(source,/finalReason = 10u/);
    assert.match(source,/hit\.missReason \| \(finalReason << 8u\)/);
    assert.match(source,/GiScreenProbeQueueItem\(hitWorld,rayBufIdx,rayDir,hitPixelId\)/);
    assert.match(source,/safeOrigin=exactOrigin/);
    assert.doesNotMatch(source,/screenHitDist|gi_probe_may_cross_optical|outsideFine/);
  }
});

test("R5.01 audit counts actual calls and cached replay without ordinary shader work; retired R5.05 uses exact guard",()=>{
  const pack=(kind,slot,calls,reasons,cached)=>(kind|(slot<<2)|(calls<<18)|(reasons<<23)|(cached<<28))>>>0;
  assert.deepEqual(decodeGiWorldTraversalAudit(pack(1,42,3,5,2)),{kind:1,materialSlot:42,calls:3,reasons:5,cached:2});
  for(const replay of [null,false,true]){
    const normal=giScreenProbeWorldTraceCwbvh8Wgsl(replay),audit=giScreenProbeWorldTraceCwbvh8Wgsl(replay,true);
    assert.doesNotMatch(normal,/var auditCalls|var auditCached/);
    assert.match(audit,/auditCalls=min\(auditCalls/);
    assert.match(audit,replay===true?/let wasCached=\(replay_journal/:/let wasCached=false/);
    assert.doesNotMatch(normal,/gi_tangent_clear_certificate|0x52353035u/);
    assert.match(normal,/stepIsWallCheck = true/);
    assert.match(normal,/let requireShadowCaster = isAnyHit && !stepIsWallCheck/);
    assert.match(normal,/isAnyHit,\s*requireShadowCaster/);
  }
});

test("G6-P screen probe WGSL passes preserve 3-stage Compact Indirect isolation, 8x8 oct reuse, and anchor A2", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /fn gi_screen_probe_place\(/);
  assert.match(place, /gi_view_read_winner\(/);

  const traceSub = giScreenProbeScreenTraceWgsl(true);
  assert.match(traceSub, /enable subgroups;/);
  assert.match(traceSub, /subgroupExclusiveAdd/);
  assert.doesNotMatch(traceSub, /gi_world_trace\(|gi_world_radiance\(/);

  const traceNoSub = giScreenProbeScreenTraceWgsl(false);
  assert.doesNotMatch(traceNoSub, /enable subgroups;/);
  assert.match(traceNoSub, /atomicAdd\(&gi_probe_counters\[0\]/);

  const prep = giScreenProbePrepareWgsl();
  assert.match(prep, /fn gi_screen_probe_prepare\(/);

  const worldAuthored = giScreenProbeWorldTraceWgsl(false);
  const worldPhysical = giScreenProbeWorldTraceWgsl(true);
  assert.match(worldAuthored, /gi_world_trace\(/);
  assert.match(worldAuthored, /gi_world_radiance\(/);
  // USGRF Pillar 2: Pass 2B1 packs pure finite-distance L_local (0.0 on ESCAPE); 0-frame sky is evaluated in Pass 3B!
  assert.match(worldPhysical, /GI_OCT_DIST_SKY_VALUE/);
  const octSpatialPhys = giScreenProbeOctSpatialShWgsl(8, true);
  assert.match(octSpatialPhys, /atmosphere_sky_radiance_lut\(|gi_world_sky_cloud_field/);

  const hitResolve = giScreenProbeScreenResolveWgsl();
  assert.match(hitResolve, /actual_source_outgoing\(item,origin,source_ordinal/);
  assert.doesNotMatch(hitResolve, /gi_world_trace\(/);

  const octTemp = giScreenProbeOctTemporalWgsl();
  assert.match(octTemp, /fn gi_screen_probe_oct_temporal\(/);
  assert.match(octTemp, /prevExpectedDepth = prevClip\.w/);
  assert.match(octTemp, /GI_OCT_DIST_UNKNOWN/);

  const octSpatial = giScreenProbeOctSpatialShWgsl();
  assert.match(octSpatial, /fn gi_screen_probe_oct_spatial_sh\(/);
  assert.match(octSpatial, /gi_hemi_oct_cell_solid_angle\(/);
  assert.match(octSpatial, /gi_probe_pack_sh0/);
  assert.match(octSpatial, /gi_probe_pack_sh1/);
});


test("R5.06 actual angular support survives SH projection without synthetic fill",()=>{
 const s=giScreenProbeOctSpatialShWgsl(8,true);
 assert.match(s,/wg_direction_count\[flatCell\] = select\(0u,1u,cValid\)/);
 assert.match(s,/complete_direction_support = wg_direction_count\[pBaseCell\] == GI_OCT_CELLS/);
 assert.match(s,/sh_r = local_sh_r_sum \* inv4Pi/);
 assert.doesNotMatch(s,/missingOmega|meanLoc|blockFillRad/);
 // Independent angular integral: a known black bin carries support, an
 // unobserved bright-compatible bin may not inherit the observed bright mean.
 const solidAngles=[];for(let y=0;y<8;y++)for(let x=0;x<8;x++)solidAngles.push(giScreenProbeHemiOctCellSolidAngle([((x+.5)/8)*2-1,((y+.5)/8)*2-1]));
 const truth=Array(64).fill(0);truth[0]=10;const observed=new Set([0,1]);
 const dc=truth.reduce((v,x,i)=>v+(observed.has(i)?x*solidAngles[i]:0),0)/(4*Math.PI);
 const legacy=dc*2*Math.PI/(solidAngles[0]+solidAngles[1]);
 assert.ok(dc>0&&legacy>dc*10);assert.equal(observed.size,2);assert.equal(truth[1],0);
});

test("exact oct cell vector moments conserve hemisphere measure and independently match dense integration",()=>{
 for(const size of [4,8]){
   const sum=[0,0,0,0];
   for(let y=0;y<size;y++)for(let x=0;x<size;x++){
     const m=giScreenProbeHemiOctCellMoments(x,y,size);
     assert.ok(m[2]>0&&m[3]>0);
     m.forEach((v,i)=>sum[i]+=v);
     // Independent high-resolution Riemann integration of the original
     // per-sample Jacobian (not the source's spherical boundary formula).
     const n=64,step=2/(size*n),dense=[0,0,0,0];
     for(let j=0;j<n;j++)for(let i=0;i<n;i++){
       const ex=2*x/size-1+(i+.5)*step,ey=2*y/size-1+(j+.5)*step;
       const tx=(ex+ey)/2,ty=(ex-ey)/2,z=1-Math.abs(tx)-Math.abs(ty);
       const len=Math.hypot(tx,ty,z),omega=.5*step*step/(len*len*len);
       dense[0]+=tx/len*omega;dense[1]+=ty/len*omega;dense[2]+=z/len*omega;dense[3]+=omega;
     }
     for(let k=0;k<4;k++)assert.ok(Math.abs(m[k]-dense[k])<3e-5,`size ${size} cell ${x},${y} component ${k}`);
   }
   for(let k=0;k<4;k++)assert.ok(Math.abs(sum[k]-[0,0,Math.PI,2*Math.PI][k])<1e-11);
   const shader=giScreenProbeOctSpatialShWgsl(size);
   assert.match(shader,/GI_OCT_CELL_MOMENTS\[cellLid\]/);
   assert.doesNotMatch(shader,/fn gi_hemi_oct_cell_moments/);
 }
 const temporal=giScreenProbeOctTemporalWgsl();
 assert.match(temporal,/wg_new_prio\[pBaseCell \+ cellIdx\] = 1u/);
 assert.match(temporal,/hasPrevCell && \(wg_new_prio\[flatCell\] & 1u\) == 0u/);
});
test("existing exact dense receiver history uses only actual global admission headroom",()=>{
 const MiB=1024*1024,base=18*MiB,dense=40*MiB,old=36*MiB;
 assert.equal(giReceiverDenseAdmission(base,dense,old,null),false,"legacy sparse route unchanged without budget");
 assert.equal(giReceiverDenseAdmission(base,dense,old,{ceiling:3400*MiB,currentBytes:3360*MiB,underPressure:false}),true);
 assert.equal(giReceiverDenseAdmission(base,dense,old,{ceiling:3400*MiB,currentBytes:3360*MiB+1,underPressure:false}),false);
 assert.equal(giReceiverDenseAdmission(base,dense,old,{ceiling:3400*MiB,currentBytes:3000*MiB,underPressure:true}),false);
 assert.equal(giReceiverDenseAdmission(10*MiB,10*MiB,old,null),true,"old exact dense domain retained");
});