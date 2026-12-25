import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read=p=>fs.readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const clone=x=>structuredClone(x),generation=9,serial=111,PAIRED=137,DIRTY=2,SELECTED=4,DYNAMIC=32,CACHED=64,FULL=256;
const page=(p,old=null,flags=11|SELECTED|DYNAMIC|CACHED)=>({p,old,flags,generation,mip:p%3,written:1,current:true});
const meta=(p,flags=PAIRED)=>({p,flags,generation,mip:p%3,owner:0,last:serial-2,dirtySince:0,reserved:0});
function model(input,parallel){
  const {pages,slots,works,limit}=clone(input),marks=new Set(),baseFlags=Object.fromEntries(works.map(w=>[w.p,w.flags]));
  const current=p=>p?.current&&p.generation===generation;
  const eligible=(w,i)=>i<limit&&(!(w.flags&DYNAMIC)||(w.flags&CACHED));
  const live=(w,cs)=>{
    const m=slots[cs],p=pages[w.p];
    return cs>=0&&cs<slots.length&&m?.p===w.p&&(m.flags&PAIRED)===PAIRED&&m.generation===generation&&m.owner===cs&&current(p)&&p.mip===m.mip&&p.old===cs;
  };
  const clear=cs=>{
    const m=slots[cs];if(!m)return;
    const p=pages[m.p];if(p?.old===cs){p.old=null;marks.add(m.p);}
    m.flags=0;
  };
  const detach=w=>{
    const p=pages[w.p],cs=p.old;
    if(cs!==null){const m=slots[cs];if(m?.p===w.p&&m.owner===cs)clear(cs);p.old=null;marks.add(w.p);}
    w.pair=null;
  };
  const unify=w=>{detach(w);w.flags=(w.flags&~(DYNAMIC|CACHED))|FULL;pages[w.p].flags&=~(DYNAMIC|CACHED);baseFlags[w.p]&=~(DYNAMIC|CACHED);marks.add(w.p);};
  const publish=(w,cs)=>{
    const p=pages[w.p];slots[cs]={p:w.p,flags:PAIRED,generation,mip:p.mip,owner:cs,last:serial,dirtySince:0,reserved:0};p.old=cs;w.pair=cs;
  };
  if(parallel){
    // Phase 1a is read-only for page/meta ownership, phase 1b writes only
    // reciprocally unique pairs, phase 2 mutates nonretained ownership.
    const qualified=works.map((w,i)=>eligible(w,i)&&pages[w.p].old!==null&&live(w,pages[w.p].old)?pages[w.p].old:null);
    for(let i=works.length-1;i>=0;i--)if(qualified[i]!==null)publish(works[i],qualified[i]);
    for(let i=0;i<works.length;i++){const w=works[i];if(qualified[i]!==null)continue;if(!eligible(w,i))unify(w);else detach(w);}
  }else{
    for(let i=0;i<works.length;i++){const w=works[i];if(!eligible(w,i)){unify(w);continue;}const cs=pages[w.p].old;if(cs!==null&&live(w,cs))publish(w,cs);else detach(w);}
  }
  let cursor=0;
  for(const w of works){
    if(w.flags&FULL||w.pair!==null)continue;
    let available=null;
    while(cursor<slots.length){
      const cs=cursor++,m=slots[cs],p=m&&pages[m.p];
      if(current(p)&&p.old===cs&&((p.flags&SELECTED)||(!(p.flags&(DIRTY|SELECTED))&&p.written!==0)))continue;
      available=cs;break;
    }
    if(available!==null){clear(available);publish(w,available);}else unify(w);
  }
  return {pages,slots,works,baseFlags,marks:[...marks].sort((a,b)=>a-b),cursor};
}
const work=p=>({p,flags:11|SELECTED|DYNAMIC|CACHED,pair:null});
test("R2.08 parallel retained-pair qualification preserves serial ownership with stale foreign backlinks, cap1 and clean non-kept",()=>{
  // Two backlinks to pool0: only page1 owns it reciprocally. Page0's stale
  // foreign backlink must never read during page1's metadata publication.
  const pages={0:page(0,0),1:page(1,0),2:page(2,1,9),3:page(3,null)};
  const a=meta(1),b=meta(2);a.owner=0;b.owner=1;
  for(const order of [[0,1,3],[1,0,3],[3,0,1]])for(const limit of [0,1,2,3,1024]){
    const input={pages,slots:[a,b],works:order.map(work),limit};
    const old=model(input,false),now=model(input,true);
    assert.deepEqual(now,old);
    assert.equal(now.pages[2].old,1,"clean sampled non-kept page remains paired");
    assert.equal(now.slots[1].p,2);
    assert.equal(new Set(now.works.filter(w=>w.pair!==null).map(w=>w.pair)).size,now.works.filter(w=>w.pair!==null).length);
  }
});
test("R2.08 parallel existing-pair phase matches serial model across bounded adversarial states",()=>{
  let seed=3463;const next=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  for(let trial=0;trial<1500;trial++){
    const count=next(20),pool=next(9),pages={},slots=[];
    for(let p=0;p<count+4;p++){const q=page(p,pool&&next(3)?next(pool):null,11|SELECTED|((next(2)?DYNAMIC:0))|((next(2)?CACHED:0)));if(p>=count)q.flags=next(2)?9:11;if(next(7)===0)q.generation--;pages[p]=q;}
    for(let cs=0;cs<pool;cs++){const m=meta(next(count+4),next(5)?PAIRED:0);m.owner=next(5)?cs:next(pool);if(next(7)===0)m.generation--;slots.push(m);}
    const works=Array.from({length:count},(_,p)=>({p,flags:pages[p].flags,pair:null}));
    for(let i=works.length-1;i>0;i--){const j=next(i+1);[works[i],works[j]]=[works[j],works[i]];}
    const input={pages,slots,works,limit:next(count+2)};
    assert.deepEqual(model(input,true),model(input,false),"exact serial pair/meta/backlink semantics trial "+trial);
  }
});
test("R2.08 actual producer order uses storage barriers and serial missing-only scan",()=>{
  const src=read("shaders/vsm/vsm_allocate_pages.ts"),a=src.indexOf("Phase 1a"),b=src.indexOf("Phase 1b"),c=src.indexOf("Phase 2");
  assert.ok(a>=0&&a<b&&b<c);
  assert.match(src.slice(a,b),/for \(var i = lane; i < kept; i \+= 64u\)/);
  assert.match(src.slice(a,b),/live_comp_backlink\(cs\)/);
  assert.doesNotMatch(src.slice(a,b),/publish_comp_pair\(|detach_work_comp\(|qualify_full_unified\(/);
  assert.match(src.slice(a,b),/storageBarrier\(\)/);
  assert.match(src.slice(b,c),/publish_comp_pair\(i, comp_p1 - 1u\)/);
  assert.match(src.slice(b,c),/storageBarrier\(\);\s*workgroupBarrier\(\);/);
  assert.match(src.slice(b,c),/if \(separated && atomicLoad\(&nonretained_pair_count\) != 0u\)/);
  assert.match(src.slice(c),/while \(cursor < comp_end\)/);
  assert.match(src.slice(c),/entry\.reserved_0 != 0u/);
});
test("R2.08 exact SW seed bounds and layer-clear choices preserve real written/dirty domain",()=>{
  const plan=({written,capacity,staticPages,separated,failed=false,pitch=64})=>{
    const swPages=Math.min(failed?0:written,capacity),layers=separated&&staticPages!==0?2:1,layerBase=id=>separated&&(id!==0||staticPages===0)?capacity*pitch*pitch:0;
    return {seed:[Math.ceil(pitch/8),Math.ceil(pitch/8),swPages],clearY:swPages?layers:0,bases:Array.from({length:swPages?layers:0},(_,i)=>layerBase(i))};
  };
  assert.deepEqual(plan({written:48,capacity:256,staticPages:0,separated:true}),{seed:[8,8,48],clearY:1,bases:[256*4096]});
  assert.deepEqual(plan({written:285,capacity:256,staticPages:1,separated:true}),{seed:[8,8,256],clearY:2,bases:[0,256*4096]});
  assert.deepEqual(plan({written:48,capacity:48,staticPages:48,separated:false}),{seed:[8,8,48],clearY:1,bases:[0]});
  assert.deepEqual(plan({written:0,capacity:48,staticPages:0,separated:true}),{seed:[8,8,0],clearY:0,bases:[]});
  assert.deepEqual(plan({written:48,capacity:48,staticPages:0,separated:true,failed:true}),{seed:[8,8,0],clearY:0,bases:[]});
  const wg=read("shaders/vsm/vsm_geometry.ts"),host=read("render/vsm/VsmGeometryRaster.ts"),atlas=read("render/vsm/VsmAtlasRasterPass.ts");
  assert.match(wg,/let sw_pages = min\(valid_dirty, settings\.source\.x\)/);
  assert.match(wg,/let sw_layers = select\(1u, 2u, settings\.source\.w != 0u && static_pages != 0u\)/);
  assert.match(wg,/indirect\[settings\.control\.w \* 3u \+ 2u\] = vec4u\(seed_xy, seed_xy, sw_pages, 0u\)/);
  assert.match(wg,/dynamic_only_clear = settings\.source\.w != 0u && status\.static_dirty_pages == 0u/);
  assert.match(host,/this\.plan\.chunkCount \* 48 \+ 48/);
  assert.match(host,/const required = plan\.chunkCount \* \(alignment \+ \(bins \+ 3\) \* 16\) \+ 48/);
  assert.match(host,/mergeStaticIntoDynamicSw\(command, this\.indirect, this\.plan\.chunkCount \* 48 \+ 32\)/);
  assert.match(atlas,/seedPass\.dispatchWorkgroupsIndirect\(indirect, offset\)/);
});
