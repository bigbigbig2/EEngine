import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const r=p=>readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const s=r("shaders/gi/gi_surface_cache.ts"),h=r("render/gi/GiSurfaceCache.ts");
function join(old,dyn,stat,budget){const takeD=Math.min(dyn.length,Math.floor(budget/4));const takeS=Math.min(stat.length,Math.floor(budget/4)-takeD);const paid=[...dyn.slice(0,takeD),...stat.slice(0,takeS)];const final=Math.min(old.length+paid.length,budget),start=final-paid.length;return {rows:[...old.slice(0,start),...paid],displaced:old.slice(start)};}
test("material-ready births consume actual free capacity or bounded tail and preserve displaced demand",()=>{
 const old=Array.from({length:100},(_,i)=>i),dyn=Array.from({length:30},(_,i)=>100+i),stat=[200,201,202];
 for(const n of [0,50,90,100]){const q=join(old.slice(0,n),dyn,stat,100);assert.equal(q.rows.length,Math.min(n+25,100));assert.equal(new Set(q.rows).size,q.rows.length);assert.deepEqual(q.displaced,old.slice(Math.min(n,75),n));assert.ok(q.rows.includes(100));}
 const q=join(old,[100,101],stat,100);assert.equal(q.displaced.length,5);assert.deepEqual(q.rows.slice(-5),[100,101,200,201,202]);
 assert.match(s,/takeDynamic=min\(dynamic,budget\/4u\)/);
 assert.match(s,/atomicOr\(&gi_surface_cache_life\[oldSlot\],GI_SURFACE_CACHE_QUERIED_BIT\|GI_SURFACE_CACHE_DIRECT_BIT\)/);
});
test("join executes after actual material birth and before ordinary light product; failed material does not enter",()=>{
 const birth=h.indexOf('GI/World current retained birth apply'),joinAt=h.indexOf('GI/World material-ready birth join'),broad=h.indexOf('GI/World ordinary current source edges');
 assert.ok(birth<joinAt&&joinAt<broad);assert.match(h,/if\(birthPrepared&&broadGroup&&broadProgram\)/);
 const body=s.slice(s.indexOf("fn gi_surface_cache_join_ready_birth"),s.indexOf("fn gi_sc_birth_half_span"));
 assert.match(body,/state!=GI_SURFACE_CACHE_STATE_READY&&state!=GI_SURFACE_CACHE_STATE_PENDING/);
 assert.match(body,/GI_CLF_SOURCE_SUPPORT\|GI_CLF_SOURCE_SIMPLE/);
 assert.match(body,/gi_surface_cache_counters\[8\]/);assert.match(body,/gi_surface_cache_counters\[27\],finalCount/);
});
