import { test } from "node:test";
import assert from "node:assert/strict";
import { planGiWorldCardGrid, GiWorldCardGrid } from "../../.test-dist/render/gi/GiWorldCardGrid.js";
import { GPU_INSTANCE_FLAGS as F } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GI_WORLD_CARD_GRID, GI_WORLD_CARD_GRID_SEAL_WGSL, giWorldCardGridBytes, giWorldCardGridWgsl, giWorldCardGridBuildWgsl } from "../../.test-dist/shaders/gi/gi_world_card_grid.js";

test("ordinary grid covers only complete actual source cuts; exact debt stays local",()=>{
  const rows=Uint32Array.from([
    10,2,101,30,40,0,3,8,
    10,2,102,30,80,1,7,9,
    10,2,103,31,100,2,5,10
  ]);
  const keys=Uint32Array.from([10,2,30,10,2,31,10,2,30,10,2,30,10,2,30]);
  const flags=Uint32Array.from([F.Active|F.VirtualGeometry,F.Active|F.VirtualGeometry,
    F.Active|F.VirtualGeometry|F.AlphaTested,F.Active|F.VirtualGeometry,F.Active|F.VirtualGeometry|F.WindAnimated]);
  const plan=planGiWorldCardGrid(rows,keys,flags,5,new Set(["10:2:30"]),Uint32Array.of(1<<3));
  assert.equal(plan.tasks.length,24);
  assert.deepEqual([...plan.sourceDebt],[0x80000002,0,0,0,0]);
  assert.deepEqual([plan.tasks[0],plan.tasks[12]],[0,0]);
  assert.deepEqual([plan.tasks[6],plan.tasks[18]],[101,102]);
});
test("private grid allocation is bounded and separately budgets actual representatives",()=>{
  const g=GI_WORLD_CARD_GRID;
  const cells=g.levels*g.cellsPerLevel;
  const bytes=giWorldCardGridBytes(17);
  assert.equal(bytes,(g.headerWords+g.cellWords*cells+17+g.unknownWords)*4);
  assert.equal(g.cellWords,16);
  assert.ok(GiWorldCardGrid.allocationBytes(17,8)<10*1024*1024);
});
test("different thin parallel layers share a coarse bucket, not the raw physical plane",()=>{
  // Two actual f32 axis-aligned sheets 1 mm apart in the 8 m clip cell.
  // The 12-bit depth bucket intentionally cannot separate them. A raw
  // plane bit claim (including its complement) must not certify a winner.
  const cellWidth=8, depths=[Math.fround(.1),Math.fround(.101)];
  const bucket=depths.map(d=>Math.round((d/cellWidth*.25+.5)*4095));
  assert.equal(bucket[0],bucket[1]);
  const bits=new Uint32Array(Float32Array.from(depths).buffer);
  assert.notEqual(bits[0],bits[1]);
  const extrema=Math.max(...bits), inverse=Math.max(...Array.from(bits,x=>(~x)>>>0));
  assert.notEqual(extrema,(~inverse)>>>0);
  // Bind this negative control to the actual generated production owner,
  // rather than accepting an isolated CPU plane model as a GPU result.
  assert.match(giWorldCardGridBuildWgsl(1),/atomicMax\(&grid\[at\+5u\+i\]/);
  assert.match(GI_WORLD_CARD_GRID_SEAL_WGSL,/all\(raw==~inverse\)/);
  assert.match(giWorldCardGridWgsl("rows"),/gi_wcg_word\(cell\+9u\)!=GI_WCG_PLANE_READY/);
});
test("hierarchical empty skip reaches the same first occupied fine cell",()=>{
  // Independent 1D projection of the real aligned 32^3 hierarchy.
  const sizes=GI_WORLD_CARD_GRID.sizes,origin=.125,end=14,hit=6.75;
  const contains=(p,l)=>p>=-16*sizes[l]&&p<16*sizes[l];
  const occupied=(p,l)=>Math.floor(p/sizes[l])===Math.floor(hit/sizes[l]);
  function trace(coarseFirst){
    let p=origin,steps=0;
    while(p<end){
      let level=0;
      if(coarseFirst){for(let l=2;l>=0;l--)if(contains(p,l)){level=l;if(!occupied(p,l))break;}}
      else{while(level<2&&!contains(p,level))level++;}
      steps++;
      if(occupied(p,level))return {cell:Math.floor(p/sizes[level]),level,steps};
      p=(Math.floor(p/sizes[level])+1)*sizes[level];
    }
    throw Error("missed known occupied cell");
  }
  const a=trace(false),b=trace(true);
  assert.equal(a.cell,b.cell);assert.equal(a.level,b.level);assert.ok(b.steps<a.steps);
  assert.match(giWorldCardGridWgsl("rows"),/for\(var tier=GI_WCG_LEVELS;tier>0u;tier--\)/);
  assert.match(GI_WORLD_CARD_GRID_SEAL_WGSL,/gi_wcg_word\(child\)!=0u/);
});
test("coplanar source microtiles are full only when true triangle coverage contains all corners",()=>{
  // Two non-overlapping triangles tile a square. A conservative mask can
  // combine their actual fully covered cells, yet must not guess that
  // diagonal partial cells are complete merely from ORing triangle bounds.
  const triangles=[[[-4,-4],[4,-4],[-4,4]],[[4,4],[-4,4],[4,-4]]];
  const inside=(p,a,b,c)=>[ [a,b],[b,c],[c,a] ].every(([x,y])=>(y[0]-x[0])*(p[1]-x[1])-(y[1]-x[1])*(p[0]-x[0])>1e-8);
  const complete=(x,y)=>triangles.some(t=>[[x,y],[x+1,y],[x,y+1],[x+1,y+1]].every(p=>inside(p,...t)));
  assert.equal(complete(-3,-3),true);assert.equal(complete(2,2),true);assert.equal(complete(-1,0),false);
  assert.match(giWorldCardGridBuildWgsl(1,true),/fully_covered\(a,b,c,lo,hi,orientation,margin\)/);
  assert.match(giWorldCardGridWgsl("rows"),/gi_world_card_grid_geometry_covered/);
});

test("full directory source and merged leaf certificates cannot alias repeated segment-local rows",()=>{
  const local=117,absoluteAt=[8,264],key=absoluteAt.map(at=>((at<<5)|local)>>>0);
  assert.notEqual(key[0],key[1]);
  assert.notEqual(Math.max(...key),(~Math.max(...key.map(x=>(~x)>>>0)))>>>0);
  assert.match(GI_WORLD_CARD_GRID_SEAL_WGSL,/source==~gi_wcg_word\(cell\+13u\)/);
  assert.match(GI_WORLD_CARD_GRID_SEAL_WGSL,/merged==~gi_wcg_word\(cell\+15u\)/);
});
