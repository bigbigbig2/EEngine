import test from "node:test";
import assert from "node:assert/strict";
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as S} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {collectSecondaryMediumBounds,currentSecondaryMediumBounds,secondaryOpticalWorldBox,classifySecondaryOpticalSource} from "../../.test-dist/render/gi/SecondaryMediumBounds.js";
const slots=new Map([[0,"none"],[1,"thin"],[2,"solid"],[3,"boundary"]]);
function packed(rows){const v=new DataView(new ArrayBuffer(rows.length*S));for(let i=0;i<rows.length;i++){const {flags=F.Active|F.Transparent|F.VirtualGeometry,slot,geometry=i,translation=[0,0,0]}=rows[i];const at=i*S;v.setUint32(at+O.flags,flags,true);v.setUint32(at+O.material_handle,slot,true);v.setUint32(at+O.geometry_record_index,geometry,true);const a=[1,0,0,translation[0],0,1,0,translation[1],0,0,1,translation[2]];for(let j=0;j<a.length;j++)v.setFloat32(at+O.current_affine+j*4,a[j],true);}return v;}
const local=[-1,-2,-3,1,2,3];const cert=()=>local;
const outside=(p,b)=>b.some(box=>p.every((x,i)=>x>=box.min[i]&&x<=box.max[i]))===false;
test("packed actual source includes thin boundary but never thin volume, inactive excluded, offcamera solid remains",()=>{
 const rows=[{slot:1},{slot:2,translation:[100,0,0]},{slot:2,flags:F.Transparent|F.VirtualGeometry},{slot:3},{slot:0,flags:F.Active|F.VirtualGeometry}];const record=packed(rows);
 const b=collectSecondaryMediumBounds(record,rows.length,slots,cert,2);
 assert.equal(b.complete,true);assert.equal(b.boxes.length,1);assert.equal(b.boundary.complete,true);assert.equal(b.boundary.boxes.length,3);assert.equal(b.source.thin,1);assert.equal(b.source.solid,1);assert.equal(b.source.transmittingResident,2);
 assert.equal(outside([0,0,0],b.boxes),true);assert.equal(outside([100,0,0],b.boxes),false);assert.equal(outside([101,0,0],b.boxes),false);
 const runtime={nativeMaterials:{secondaryOpticalSlots:slots},instanceHandle:{},transparentInstanceCount:3,refractiveInstanceCount:2,virtualGeometry:{certifiedRenderBounds:cert}};
 assert.deepEqual(currentSecondaryMediumBounds(runtime,{domain:()=>({count:rows.length}),geometryTraversalRecords:()=>record}),b);
});
test("thin pending is a real missing first boundary, but cannot contain solid medium; closed pending/WPO/uncertified remain incomplete",()=>{
 const P=F.Active|F.Transparent|F.VirtualGeometry|F.GeometryPending,W=F.Active|F.Transparent|F.VirtualGeometry|F.WindAnimated;
 const thin=collectSecondaryMediumBounds(packed([{slot:1,flags:P}]),1,slots,cert,0);assert.equal(thin.complete,true);assert.equal(thin.boundary.complete,false);assert.equal(thin.source.pending,1);
 for(const [flags,certificate,expected] of [[P,cert,0],[W,cert,1],[F.Active|F.Transparent|F.VirtualGeometry,()=>undefined,1]]){
 const q=collectSecondaryMediumBounds(packed([{slot:2,flags}]),1,slots,certificate,expected);assert.equal(q.complete,false);assert.equal(q.boundary.complete,false);assert.equal(q.boxes.length,0);}
 const broken=collectSecondaryMediumBounds(packed([{slot:1}]),1,slots,cert,0);assert.equal(broken.complete,false);
 const unknown=collectSecondaryMediumBounds(packed([{slot:99}]),1,slots,cert,0);assert.equal(unknown.complete,false);
});
test("actual affine uses all columns and translation; f32 cancellation safe; neutral native never scans records",()=>{
 const a=[-2,3,0,5,1,2,0,-8,0,0,4,9],b=secondaryOpticalWorldBox(local,a);for(let k=0;k<8;k++){const p=[local[k&1?3:0],local[k&2?4:1],local[k&4?5:2]];const w=[0,1,2].map(i=>a[i]*p[0]+a[4+i]*p[1]+a[8+i]*p[2]+a[3+4*i]);assert.equal(outside(w,[b]),false);}
 const q=currentSecondaryMediumBounds({nativeMaterials:{secondaryOpticalSlots:new Map([[0,"none"]])},transparentInstanceCount:0,refractiveInstanceCount:0},{domain:()=>{throw Error("neutral must not scan");}});assert.equal(q.complete,true);assert.equal(q.source.rows,0);
});

// The actual loader preserves scalar volume declaration, independently of optional
// glTF map used for approximate optical thickness. This is not a test of texture consumption.
import {parseGltfMaterial} from "../../.test-dist/loaders/gltf/gltfMaterials.js";
import {materialOpticalMedium} from "../../.test-dist/material/StandardMaterial.js";
import {giSecondaryOpticsWords} from "../../.test-dist/shaders/gi/gi_secondary_dielectric.js";
test("positive glTF volume scalar cannot be erased by a local zero thickness texel; zero scalar thin, authored-delta solid",()=>{
 const source=(thicknessFactor)=>parseGltfMaterial({name:"volume-declaration",extensions:{KHR_materials_transmission:{transmissionFactor:.9},KHR_materials_volume:{thicknessFactor,thicknessTexture:{index:0}}}},[]);
 const optics=mat=>{const m=materialOpticalMedium(mat);return {sigmaA:m.absorptionSigmaA,ior:m.ior,transmission:mat.transmission_factor,minSlabThicknessM:m.thicknessFactor};};
 const solid=optics(source(.25)),thin=optics(source(0));assert.equal(giSecondaryOpticsWords(solid)[5],.25);assert.equal(giSecondaryOpticsWords(thin)[5],0);
 assert.equal(classifySecondaryOpticalSource(solid),"solid");assert.equal(classifySecondaryOpticalSource(thin),"thin");assert.equal(classifySecondaryOpticalSource(thin,true),"solid");
 const volume=collectSecondaryMediumBounds(packed([{slot:2}]),1,new Map([[2,classifySecondaryOpticalSource(solid)]]),cert,1);assert.equal(volume.complete,true);assert.equal(outside([0,0,0],volume.boxes),false);
});
