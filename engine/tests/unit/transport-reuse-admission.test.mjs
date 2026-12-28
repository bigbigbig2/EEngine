import test from "node:test";
import assert from "node:assert/strict";
import {planSssrCapacity,reflectionChunkCount} from "../../.test-dist/render/reflections/SssrAbi.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { conservativeSecondaryTileRect } from "../../.test-dist/render/reflections/SecondaryReceiverBound.js";
import { giCwbvh8TraceStorageBindings, giCwbvh8TraceWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";
import { giForwardShadeWgsl } from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import { giForwardSecondarySeedWgsl } from "../../.test-dist/shaders/gi/gi_forward_secondary.js";

test("standalone trace device admission matches actual WGSL across resident banks, partial feedback and continuations", () => {
  for (const bankCount of [1, 2, 3, 4]) {
    for (const cached of [false, true]) for (const partial of [false, true]) {
      for (const sorted of [false, true]) for (const multiWave of [false, true]) {
        for (const wpo of [false, true]) {
          const source = giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(cached, bankCount, sorted, 16, multiWave, wpo, true), partial);
          const bindings = [...source.matchAll(/@group\((\d+)\)\s*@binding\((\d+)\)\s*var<storage,\s*(?:read_write|read)>/g)];
          assert.equal(bindings.length, giCwbvh8TraceStorageBindings(bankCount, sorted, multiWave));
          assert.equal(new Set(bindings.map((m) => `${m[1]}:${m[2]}`)).size, bindings.length);
        }
      }
      const q = Object.assign(Object.create(GiSceneQuery.prototype), {
        device: { limits: { maxStorageBuffersPerShaderStage: 10 + bankCount } },
        leases: [{ banks: Array(bankCount).fill({}) }],
        index: { missingSubtreeCount: Number(partial) },
        clusterHeadersEnabled: cached,
      });
      assert.equal(q.standaloneTraceSupported, false);
      q.device.limits.maxStorageBuffersPerShaderStage++;
      assert.equal(q.standaloneTraceSupported, true);
    }
  }
});

const affine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const c = { width: 640, height: 480, rate: 1, traceMode: 0, traceTilesX: 80, traceTilesY: 60 };
function perspective(near, far) {
  return [1,0,0,0, 0,1,0,0, 0,0,far/(far-near),1, 0,0,-near*far/(far-near),0];
}

test("near clip does not exclude physically visible sub-mm receivers; all finite visible samples stay inside conservatively projected tiles", () => {
  for (const near of [0.0001, 0.05]) {
    const vp = perspective(near, 100);
    for (const box of [
      [-0.3*near,-0.2*near,0.5*near, 0.4*near,0.3*near,4*near],
      [0.1*near,-0.2*near,-3*near, 0.4*near,0.3*near,6*near],
      [-3*near,-4*near,2*near, 2*near,3*near,10*near],
      [4*near,-0.1*near,near, 5*near,0.1*near,2*near],
      [-near,-near,-5*near,near,near,-near]
    ]) {
      const result = conservativeSecondaryTileRect(box, affine, vp, c);
      let visible = 0;
      for (let ix=0; ix<=10; ix++) for (let iy=0; iy<=10; iy++) for (let iz=0; iz<=10; iz++) {
        const x=box[0]+(box[3]-box[0])*ix/10;
        const y=box[1]+(box[4]-box[1])*iy/10;
        const z=box[2]+(box[5]-box[2])*iz/10;
        if (z < near || z > 100 || x < -z || x >= z || y <= -z || y > z) continue;
        visible++;
        assert.notEqual(result, "empty", `visible receiver removed at ${near}: ${box}`);
        if (result !== "unknown") {
          const tx=Math.min(c.traceTilesX-1, Math.max(0, Math.floor((x/z*0.5+0.5)*c.width/8)));
          const ty=Math.min(c.traceTilesY-1, Math.max(0, Math.floor((0.5-y/z*0.5)*c.height/8)));
          assert.ok(tx>=result[0]&&tx<=result[2]&&ty>=result[1]&&ty<=result[3], `${tx},${ty}: ${result}`);
        }
      }
      if (box[2]===0.5*near) assert.ok(visible>0);
    }
  }
  const near = 0.0001;
  assert.notEqual(conservativeSecondaryTileRect([-.00001,-.00001,.00005,.00001,.00001,.0004], affine, perspective(near,100), c), "empty");
});

test("current indirect never substitutes unqualified solver values, directional attenuation, or a false exact endpoint", () => {
  for (const phase of ["generic-primary","generic-secondary"]) {
    const source = giForwardShadeWgsl(true, true, true, phase, true, false);
    const terminal=source.slice(source.indexOf("fn fgi_incident("),source.indexOf("fn fgi_current_diffuse("));
    assert.doesNotMatch(terminal,/fgi_sample_sharc_indirect_2x2|gi_surface_cache_read_indirect_solver|cachedIndirect/);
    const paid=source.slice(source.indexOf("fn fgi_current_diffuse("),source.indexOf("@compute",source.indexOf("fn fgi_current_diffuse(")));
    assert.match(paid,/gi_surface_cache_current_chart_indirect/);
    assert.match(paid,/s\.diffuse\.w<0\.0\|\|s\.diffuse\.w>1\.0e-4/);
    assert.match(paid,/openpbr_dielectric_diffuse_trans\(s\.specular\.rgb,vec3f\(0\.0\),noV,s\.normal\.w,false,false,s\.specular\.w\)/);
    assert.match(paid,/all\(s\.normal\.xyz==hit\.attributes\.geometric\.xyz\)/);
    assert.match(paid,/source\.w!=1\.0.*source\.w!=2\.0.*32768u/);
  }
  for (const continuation of [false,true]) {
    const source=giForwardSecondarySeedWgsl(continuation,true,true,true,false);
    assert.match(source,/cacheContribution\[i\]/);
    assert.match(source,/knownIndirect=c\.rgb;estimated=estimated\|\|c\.w==2\.0/);
    assert.match(source,/sampled\.diffuse=vec4f\(0\.0,0\.0,0\.0,s\.diffuse\.w\)/);
    assert.match(source,/sec_direction\(sampled,geom,seed\)/);
    assert.match(source,/s\.diffuse\.w>=0\.0&&s\.diffuse\.w<=1\.0e-4/);
  }
});

test("owner-first TLAS trail covers every other Morton leaf exactly once without a second root traversal", () => {
  // Independent heap interval enumeration. Every sibling encountered by
  // the production bitstack invariant is a disjoint subtree of this root.
  const ascend=(node,bits)=>{
    if(!bits)return null;
    let shift=0;while(((bits>>>shift)&1)===0)shift++;
    return [(node>>>shift)^1,(bits>>>shift)^1];
  };
  for(const n of [1,2,4,8,32,512,65536]){
    const placements=n<=512?Array.from({length:n},(_,i)=>i):[0,1,1337,n/2,n-1];
    for(const offset of placements){
      const leaf=n+offset,seen=new Uint8Array(n);seen[offset]=1;
      let node=leaf,bits=n-1;
      for(let a=ascend(node,bits);a!==null;a=ascend(node,bits)){
        [node,bits]=a;
        let first=node,last=node+1;while(first<n){first*=2;last*=2;}
        for(let j=first;j<last;j++){
          assert.equal(seen[j-n],0,`duplicate ${n}/${offset}/${j}`);seen[j-n]=1;
        }
      }
      assert.ok(seen.every(x=>x===1),`missing ${n}/${offset}`);
    }
  }
  const code=giCwbvh8TraceWgsl(true,1,false,16,true,false,true);
  assert.match(code,/gi_instance_cwbvh\[ordinal\]\.y/);
  assert.match(code,/gi_top\[leaf\]\.instance==ordinal/);
  assert.match(code,/n-1u/);
  assert.match(code,/span\.x>span\.y\{continue;\}/);
  assert.match(code,/hit\.t == gi_best_t && winsTie/);
});


test("current complete coat domain uses the largest actual admitted storage span",()=>{
 const limits={minUniformBufferOffsetAlignment:256,maxTextureDimension2D:16384,maxTextureArrayLayers:256,maxBufferSize:268435456,maxStorageBufferBindingSize:134217728,maxUniformBufferBindingSize:65536,maxComputeWorkgroupsPerDimension:65535,maxStorageTexturesPerShaderStage:8,maxStorageBuffersPerShaderStage:16,maxSampledTexturesPerShaderStage:16,maxComputeWorkgroupStorageSize:32768,maxComputeInvocationsPerWorkgroup:256,maxComputeWorkgroupSizeX:256,maxComputeWorkgroupSizeY:256};
 const plan=(limit,dense=true)=>planSssrCapacity(1920,1080,limits,{maxBytes:limit},false,1,false,"full-rate",false,true,true,true,196608,dense);
 const old=plan(384*1048576,false),full=plan(384*1048576);
 assert.equal(old.secondaryLayout.maxSecondaryTiles,1024);
 assert.equal(full.secondaryLayout.maxSecondaryTiles,8160);
 assert.equal(full.secondaryContinuationCount,0);
 assert.equal(reflectionChunkCount(full.rayQueueCapacity,full.hitLightChunkSize),6);
 const limited=plan(Math.floor((old.activeBytes+full.activeBytes)/2));
 assert.ok(limited.secondaryLayout.maxSecondaryTiles>old.secondaryLayout.maxSecondaryTiles);
 assert.ok(limited.secondaryLayout.maxSecondaryTiles<full.secondaryLayout.maxSecondaryTiles);
 assert.equal(limited.secondaryContinuationCount,Math.ceil(8160/limited.secondaryLayout.maxSecondaryTiles)-1);
 assert.ok(limited.activeBytes<=Math.floor((old.activeBytes+full.activeBytes)/2));
});
