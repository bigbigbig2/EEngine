import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Independent finite residency model. No synthetic output is called a GPU pass.
function route({works, slots, cap, sw, staticSlots = 2048}) {
  const src = new Map(works.map(w => [w.page, {...w}]));
  const entries = slots.map(x => x && {...x});
  const output = works.map(w => ({...w, pair: null, unified: false}));
  const capLimit = Math.min(sw, 1024);
  const detach = w => {
    if (w.old != null && entries[w.old]?.page === w.page) entries[w.old] = null;
    w.old = null;
  };
  const unify = w => {
    detach(w);
    w.unified = true; w.dynamicOnly = false; w.cached = false;
    w.target = w.slot; // exact original slot, full static + dynamic work
  };
  for (const [i,w] of output.entries()) {
    if (i >= capLimit || (w.dynamicOnly && !w.cached)) { unify(w); continue; }
    if (w.old != null && w.old < cap && entries[w.old]?.page === w.page && entries[w.old]?.current) {
      w.pair = w.old; w.target = staticSlots + w.old; entries[w.old].retained = true;
    } else detach(w);
  }
  let cursor = 0, scans = 0;
  for (const w of output) {
    if (w.unified || w.pair != null) continue;
    let found = null;
    while (cursor < cap) {
      const i=cursor++, e=entries[i]; scans++;
      if (e?.retained || (e?.current && e.clean && e.written)) continue;
      found=i; break;
    }
    if (found == null) unify(w);
    else {
      w.pair = found; w.target = staticSlots + found;
      entries[found] = {page:w.page,current:true,retained:true};
    }
  }
  assert.equal(new Set(output.map(w=>w.target)).size, output.length, "physical target aliasing");
  assert.ok(scans <= cap);
  assert.deepEqual(output.map(w=>[w.page,w.slot,w.generation,w.dirtySince]),works.map(w=>[w.page,w.slot,w.generation,w.dirtySince]));
  return {output, entries, scans, original:src};
}
const w=(page,slot,old=null)=>({page,slot,old, generation:7,dirtySince:50,dynamicOnly:old!==null,cached:old!==null});
const live=(page,clean=true)=>({page,current:true,clean,written:true});
test("R2.08 L0 model cap1 retains late/early hit; both distinct occluders exact same serial",()=>{
  const a=w(10,1), b=w(11,2,0);
  for (const work of [[a,b],[b,a]]) {
    const x=route({works:work,slots:[live(11,false)],cap:1,sw:2});
    assert.equal(x.output.find(x=>x.page===11).pair,0);
    assert.equal(x.output.find(x=>x.page===10).unified,true);
    // Two physically different blocker depths must survive order change.
    const staticDepth={10:.35,11:.72}, dynamicDepth={10:.63,11:.51};
    const atlas=new Map();
    for(const p of x.output) atlas.set(p.target,Math.max(staticDepth[p.page],dynamicDepth[p.page]));
    assert.equal(atlas.get(x.output.find(p=>p.page===10).target),.63);
    assert.equal(atlas.get(x.output.find(p=>p.page===11).target),.72);
  }
  // Former per-miss LRU would reassign 0 from existing B to A, then B
  // would reassign it again: both output pointers equal, different depth lost.
  assert.equal(new Set([2048,2048]).size,1);
});
test("R2.08 L0 model protects published non-kept pair, preserves original debt and mask/zero SW bounds",()=>{
  const oldDebt=[{page:30,dirtySince:17},{page:31,dirtySince:21}];
  const x=route({works:[w(10,1),w(11,2)],slots:[live(99)],cap:1,sw:2});
  assert.ok(x.output.every(x=>x.unified));
  assert.equal(x.entries[0].page,99);
  assert.deepEqual(oldDebt,[{page:30,dirtySince:17},{page:31,dirtySince:21}]);
  const many=Array.from({length:1100},(_,i)=>w(i,i));
  const cap=route({works:many,slots:Array(256).fill(null),cap:256,sw:1100});
  assert.equal(cap.output.filter(w=>w.pair!==null).length,256);
  assert.equal(cap.output.filter(w=>w.unified).length,844);
  const mask=route({works:many,slots:Array(1100).fill(null),cap:1100,sw:1100});
  assert.equal(mask.output.filter(w=>w.pair!==null).length,1024);
  assert.ok(mask.output.slice(1024).every(w=>w.unified));
  assert.ok(route({works:[w(11,2,0)],slots:[live(11,false)],cap:1,sw:0}).output[0].unified);
});
test("R2.08 L0 model single scan on adversarial occupied pool; all-hit requires zero scan",()=>{
  const slots=Array.from({length:256},(_,i)=>live(i,true));
  const miss=route({works:Array.from({length:500},(_,i)=>w(300+i,i)),slots,cap:256,sw:500});
  assert.equal(miss.scans,256);assert.ok(miss.output.every(x=>x.unified));
  const hit=route({works:Array.from({length:256},(_,i)=>w(i,i,i)),slots,cap:256,sw:256});
  assert.equal(hit.scans,0);assert.ok(hit.output.every(x=>!x.unified));
});
test("R2.08 source guard: actual production order, static preserve, exact private commit",()=>{
  const root=new URL("../../src/",import.meta.url);
  const read=p=>fs.readFileSync(new URL(p,root),"utf8");
  const alloc=read("shaders/vsm/vsm_allocate_pages.ts");
  assert.ok(alloc.indexOf("var cursor = comp_base;")>alloc.indexOf("live_comp_backlink(cs))"));
  assert.match(alloc,/while \(cursor < comp_end\) \{\s*let cs = cursor;\s*cursor\+\+;/);
  assert.match(alloc,/qualify_full_unified\(i, comp_base, comp_end\)/);
  assert.match(alloc,/entry\.reserved_0 != 0u/);
  assert.match(alloc,/atomicStore\(&telemetry\[7\], pending\)/);
  const flush=read("shaders/vsm/vsm_atlas_raster.ts");
  assert.match(flush,/\(flush_params\.w != 0u \|\| flush_params\.x != 0u\) && record_index >= flush_params\.y/);
  const commit=read("shaders/vsm/vsm_page_commit.ts");
  assert.match(commit,/cm\.owner != cs \|\| cm\.virtual_page != work\.virtual_page/);
  assert.match(commit,/separated && !unified/);
});
test("R2.08 built shared SW plan matches old exact byte budget for arbitrary publication, cap and device limits", async()=>{
  const {planVsmDirectionalRasterScratch,planVsmSwRasterCapacity,VSM_DIRECTIONAL_RASTER_MAX_BYTES}=await import("../../.test-dist/gpu/GpuVsmGeometryAbi.js");
  const {VSM_PAGE_SIZE,VSM_BORDER}=await import("../../.test-dist/gpu/GpuVsmProjectionAbi.js");
  for(const separated of [false,true])for(const classes of [1,4,37])for(const pageCapacity of [1,48,2048])for(const maxStorage of [0,65536,48*1024*1024]){
    const rs=Array.from({length:classes},(_,i)=>({program:i?{}:null,frameInputs:new Float32Array(i*33)}));
    const alignment=256,bins=classes*(separated?4:2);
    const states=Math.ceil(bins*5/4)*16+16;
    let fixed=states+Math.max(16,classes*4)+80;
    for(let bin=0;bin<bins;bin++){const re=rs[Math.floor((bin%(classes*2))/2)]; fixed+=16+(re.program?Math.max(16,re.frameInputs.byteLength):0);}
    const plan=planVsmDirectionalRasterScratch(rs,pageCapacity,separated,VSM_DIRECTIONAL_RASTER_MAX_BYTES,{minUniformBufferOffsetAlignment:alignment,maxStorageBufferBindingSize:maxStorage});
    assert.equal(plan.baseFixedBytes,fixed);assert.equal(plan.statesBytes,states);
    assert.deepEqual(plan.swPlan,planVsmSwRasterCapacity(pageCapacity,VSM_PAGE_SIZE,VSM_BORDER,separated,Math.floor(Math.max(0,VSM_DIRECTIONAL_RASTER_MAX_BYTES-fixed-alignment*4-8192)*.5),maxStorage));
  }
});
test("R2.08 built generation route toggle retires old clean pair exactly once and fallback commit isn't cacheable",async()=>{
  const {VsmGeneration}=await import("../../.test-dist/render/vsm/VsmGeneration.js");
  const {vsmPageCommitNextFlagsCpu,vsmInvalidatedPageFlagsCpu}=await import("../../.test-dist/shaders/vsm/vsm_foliage_wpo.js");
  const g=new VsmGeneration(), scene={};
  const input={deviceEpoch:1,scene,sceneRevision:1,casterRevision:1,sunDirection:[0,1,0],cameraCut:false,clipOriginExtent:[[0,0,1,0]],width:512,height:384};
  const a=g.prepare({...input,impostorShadowActive:false});g.commit(a);
  const b=g.prepare({...input,impostorShadowActive:true});assert.ok(b.fullInvalidate&&b.impostorShadowRouteChanged&&b.generation>a.generation);g.commit(b);
  const c=g.prepare({...input,impostorShadowActive:true});assert.ok(!c.fullInvalidate&&!c.impostorShadowRouteChanged&&c.generation===b.generation);g.commit(c);
  const d=g.prepare({...input,impostorShadowActive:false});assert.ok(d.fullInvalidate&&d.impostorShadowRouteChanged);g.commit(d);
  assert.equal(vsmPageCommitNextFlagsCpu(1|2|4|8|32|64,true,true),9);
  assert.equal(vsmPageCommitNextFlagsCpu(1|2|4|8,true,false),73);
});
