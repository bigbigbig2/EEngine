import test from "node:test";
import assert from "node:assert/strict";
import {collectBroadUncertainBounds,GI_BROAD_UNCERTAIN_REASON as R} from "../../.test-dist/render/gi/GiBroadUncertainBounds.js";
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as stride} from "../../.test-dist/gpu/GpuInstanceAbi.js";

function sourceRows(rows){
 const view=new DataView(new ArrayBuffer(rows.length*stride));
 for(const [i,row] of rows.entries()){
  const at=i*stride,ui=(off,v)=>view.setUint32(at+off,v,true),fl=(off,v)=>view.setFloat32(at+off,v,true);
  ui(O.flags,F.Active|row.flags);ui(O.geometry_record_index,row.asset??i);ui(O.product_table_slot,4);ui(O.geometry_generation,7);ui(O.dynamic_revision,row.revision??0);
  for(let j=0;j<3;j++){fl(O.bounds_min+j*4,row.min?.[j]??-1);fl(O.bounds_max+j*4,row.max?.[j]??1);}
  const a=row.affine??[1,0,0,i*3,0,1,0,0,0,0,1,0];for(let j=0;j<12;j++)fl(O.current_affine+j*4,a[j]);
 }
 return view;
}
test("actual frozen source records localize all physical SDF exclusions instead of global dynamic/alpha flags",()=>{
 const rows=[
  {flags:0}, // normal broad opaque
  {flags:F.Transparent}, {flags:F.AlphaTested},
  {flags:0,revision:2}, {flags:0,min:[0,0,0],max:[.1,.2,.3]},
  {flags:0,min:[-4,-.01,-2],max:[4,.01,2]},
  {flags:0}, {flags:0}
 ];
 const b=collectBroadUncertainBounds(sourceRows(rows),rows.length,()=>undefined,new Uint32Array([1<<6]),new Set(["4:7:7"]));
 assert.equal(b.complete,true);assert.equal(b.candidateCount,7);assert.deepEqual(b.boxes.map(x=>x.ordinal),[1,2,3,4,5,6,7]);
 for(const [i,reason] of [R.optical,R.alpha,R.dynamic,R.small,R.thin,R.dynamic,R.missing].entries())assert.ok((b.boxes[i].reason&reason)!==0);
 // actual world translation, not camera-local or per-object sphere
 assert.ok(b.boxes[0].min[0]<=2&&b.boxes[0].max[0]>=4);
});
test("unbounded actual WPO/pending or uncertified VG cannot certify a clear ordinary segment",()=>{
 const rows=[{flags:F.WindAnimated},{flags:F.GeometryPending},{flags:F.VirtualGeometry}];
 const b=collectBroadUncertainBounds(sourceRows(rows),rows.length,()=>undefined);
 assert.equal(b.complete,false);assert.equal(b.unboundedCount,3);assert.equal(b.boxes.length,0);
});
test("actual current wind displacement clamp localizes WPO in complete segment bounds",()=>{
 const rows=[{flags:F.WindAnimated}];
 const b=collectBroadUncertainBounds(sourceRows(rows),1,()=>undefined,undefined,undefined,.75);
 assert.equal(b.complete,true);assert.equal(b.boxes.length,1);assert.ok((b.boxes[0].reason&R.wpo)!==0);
 assert.ok(b.boxes[0].min.every(v=>v<=-1.75)&&b.boxes[0].max.every(v=>v>=1.75));
});
