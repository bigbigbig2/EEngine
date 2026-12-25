import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read=p=>fs.readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const clone=x=>structuredClone(x),generation=9,serial=111,PAIRED=137,DIRTY=2,SELECTED=4,DYNAMIC=32,CACHED=64,FULL=256;
const page=(p,old=null,flags=11|SELECTED|DYNAMIC|CACHED)=>({p,old,flags,generation,mip:p%3,written:1,current:true});
const meta=(p,flags=PAIRED)=>({p,flags,generation,mip:p%3,owner:0,last:serial-2,dirtySince:0,reserved:0});
function model(input,fast){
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
  if(fast){
    // Model the new parallel path with reversed publication order.
    const qualified=works.map((w,i)=>eligible(w,i)&&pages[w.p].old!==null&&live(w,pages[w.p].old)?pages[w.p].old:null);
    const forced=works.map((w,i)=>!eligible(w,i)&&pages[w.p].old===null);
    for(let i=works.length-1;i>=0;i--){if(qualified[i]!==null)publish(works[i],qualified[i]);else if(forced[i])unify(works[i]);}
    for(let i=0;i<works.length;i++){const w=works[i];if(qualified[i]!==null||forced[i])continue;if(!eligible(w,i))unify(w);else detach(w);}
  }else{
    const qualified=works.map((w,i)=>eligible(w,i)&&pages[w.p].old!==null&&live(w,pages[w.p].old)?pages[w.p].old:null);
    for(let i=0;i<works.length;i++)if(qualified[i]!==null)publish(works[i],qualified[i]);
    for(let i=0;i<works.length;i++){const w=works[i];if(qualified[i]!==null)continue;if(!eligible(w,i))unify(w);else detach(w);}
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
test("R2.08 unpaired forced full-unified matches old ownership across 1500 adversarial states",()=>{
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

test("R2.08 steady 320 selection: zero old backlinks full-unified preserves retained slots; old backlinks still retire in order",()=>{
  const pages={},slots=[],works=[];
  for(let p=0;p<320;p++){
    const q=page(p,p<253?p:null);
    if(p>=253)q.flags=11|SELECTED; // forced outside pair capacity or uncached
    pages[p]=q;works.push({p,flags:q.flags,pair:null});
    if(p<253){const m=meta(p);m.owner=p;slots.push(m);}
  }
  // Three clean published non-kept incumbents fill the remainder.
  for(let p=320;p<323;p++){const cs=slots.length;pages[p]=page(p,cs,9);const m=meta(p);m.owner=cs;slots.push(m);}
  const input={pages,slots,works,limit:253},a=model(input,false),b=model(input,true);
  assert.deepEqual(a,b);
  assert.equal(b.cursor,0,"full-steady case does not scan any composite slot");
  assert.ok(b.works.slice(253).every(w=>(w.flags&FULL)&&w.pair===null));
  assert.ok(b.works.slice(0,253).every((w,i)=>w.pair===i));
  // Force a formerly paired page to transition beyond eligibility, plus a
  // stale foreign pointer. Those must still go through ordered detach.
  const x=clone(input);x.works[0].flags&=~CACHED;x.pages[0].old=0;
  x.pages[253].old=1;
  assert.deepEqual(model(x,true),model(x,false));
  const y=model(x,true);assert.equal(y.pages[0].old,null);assert.equal(y.pages[253].old,null);assert.equal(y.pages[1].old,1);
});
test("R2.08 fast full route proof precedes unique writes and excludes resolved work from serial scans",()=>{
  const src=read("shaders/vsm/vsm_allocate_pages.ts"),a=src.indexOf("Phase 1a"),b=src.indexOf("Phase 1b"),c=src.indexOf("Phase 2");
  assert.ok(a<b&&b<c);
  assert.match(src.slice(a,b),/else if \(existing_p1 == 0u\)/);
  assert.match(src.slice(a,b),/VSM_WORK_FULL_UNIFIED;[\s\S]*resolved = true;/);
  assert.match(src.slice(a,b),/if \(!resolved\)[\s\S]*atomicAdd\(&nonretained_pair_count, 1u\)/);
  assert.doesNotMatch(src.slice(a,b),/publish_full_unified\(i\)/);
  assert.match(src.slice(a,b),/storageBarrier\(\)/);
  assert.match(src.slice(b,c),/publish_full_unified\(i\)/);
  assert.match(src.slice(b,c),/storageBarrier\(\);\s*workgroupBarrier\(\);/);
  assert.match(src.slice(c),/if \(\(rec.flags >> 16u\) != 0u \|\| \(rec.flags & VSM_WORK_FULL_UNIFIED\) != 0u\) \{ continue; \}/);
  assert.match(src.slice(c),/while \(cursor < comp_end\)/);
  assert.match(src.slice(c),/entry\.reserved_0 != 0u/);
  const helper=src.slice(src.indexOf("fn publish_full_unified"),src.indexOf("fn qualify_full_unified"));
  assert.match(helper,/pages\[work.virtual_page\].flags &= ~96u/);
  assert.match(helper,/metas\[work.slot\].flags &= ~96u/);
  assert.match(helper,/vsm_mark_descriptor\(work.virtual_page\)/);
  assert.doesNotMatch(helper,/fallback_mip|clear_comp_backlink|detach_work_comp/);
  assert.match(src,/fn qualify_full_unified[\s\S]*?detach_work_comp\(i, comp_base, comp_end\);\s*publish_full_unified\(i\);/);
});
