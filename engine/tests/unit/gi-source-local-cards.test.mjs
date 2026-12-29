import {test} from "node:test";
import assert from "node:assert/strict";
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as S} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {planGiSourceCards,giSourceCardDirectoryCapacity} from "../../.test-dist/render/gi/GiSourceCards.js";
const f=F.Active|F.VirtualGeometry;
function source(records,i,{affine=[1,0,0,0,0,1,0,0,0,0,1,0],flags=f,product=3,generation=4,geometry=5,material=2,lifetime=7}={}){
 const a=i*S;
 for(const [at,v] of [[O.flags,flags],[O.product_table_slot,product],[O.geometry_generation,generation],[O.geometry_record_index,geometry],[O.material_handle,material],[O.instance_lifetime_generation,lifetime]])records.setUint32(a+at,v,true);
 affine.forEach((x,j)=>records.setFloat32(a+O.current_affine+j*4,x,true));
}
const assets=Uint32Array.of(3,4,0,5,0,0,32,0,3,4,1,5,0,0,32,0);
test("source regions are independent and actual transform or lifetime changes clear only their own block",()=>{
 const records=new DataView(new ArrayBuffer(4*S)),keys=Uint32Array.from(Array(4).fill([3,4,5]).flat()),bounds=()=>[-1,-2,-.01,1,2,.01],capacity=giSourceCardDirectoryCapacity(4);
 for(let i=0;i<4;i++)source(records,i);
 source(records,1,{affine:[0,2,0,8,-3,0,0,9,0,0,1,10]});
 source(records,2,{affine:[1,0,0,0,.3,1,0,0,0,0,1,0]});
 source(records,3,{flags:f|F.AlphaTested});
 const a=planGiSourceCards(records,4,capacity,bounds,keys,assets);
 assert.equal(a.eligible,2);assert.equal(a.blocks.size,2);const x=a.blocks.get(0),y=a.blocks.get(1);assert.ok(x.base+x.slots<=y.base||y.base+y.slots<=x.base);
 assert.ok(y.slots>x.slots);
 const metric=new Float32Array(y.words.buffer).slice(4);
 const p=[8-3*.25,9+2*.5,10+.1];
 const q=[0,1,2].map(j=>metric[j*4]*p[0]+metric[j*4+1]*p[1]+metric[j*4+2]*p[2]+metric[j*4+3]);
 assert.ok(Math.abs(q[0]-1)<1e-6&&Math.abs(q[1]-.75)<1e-6&&Math.abs(q[2]-.1)<1e-6);
 const b=planGiSourceCards(records,4,capacity,bounds,keys,assets,a);assert.equal(b.changed.length,0);
 source(records,0,{lifetime:8});const c=planGiSourceCards(records,4,capacity,bounds,keys,assets,b);
 assert.deepEqual(c.changed,[{base:x.base,slots:x.slots}]);assert.deepEqual(c.blocks.get(1),b.blocks.get(1));
 keys[4]=9;const d=planGiSourceCards(records,4,capacity,bounds,keys,assets,c);
 assert.equal(d.blocks.has(1),false);assert.deepEqual(d.changed,[{base:y.base,slots:y.slots}]);
 assert.equal(d.words[17],0);assert.deepEqual(d.blocks.get(0),c.blocks.get(0));
 const changedCut=assets.slice();changedCut[10]=42;
 const e=planGiSourceCards(records,4,capacity,bounds,keys,changedCut,d);
 assert.deepEqual(e.changed,[{base:x.base,slots:x.slots}]);
 const excluded=planGiSourceCards(records,4,capacity,bounds,keys,changedCut,e,Uint32Array.of(1));
 assert.deepEqual(excluded.changed,[{base:x.base,slots:x.slots}]);assert.equal(excluded.blocks.has(0),false);
});
