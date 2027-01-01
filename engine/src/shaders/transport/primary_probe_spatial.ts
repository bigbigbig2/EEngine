import { WORLD_INCIDENT_FIELD_WGSL } from "./world_source_lighting.js";
import { DEFERRED_LOCAL_UNPACK_WGSL,OPAQUE_DEFERRED_EXT_MASK } from "../deferred_surface_read.js";
import { CLOSURE_PIXEL_FLAG_SLAB2 } from "../../gpu/SparseTileClosurePoolAbi.js";
import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";
import { INCIDENT_HEMISPHERE_TRANSFER_WGSL,INCIDENT_BASE_PROJECTED_KERNEL_WGSL } from "./incident_hemisphere_transfer.js";
import { PRIMARY_PROBE_RECORD_WGSL,PRIMARY_PROBE_MAP_WGSL } from "./primary_incident_gather.js";

/**
 * One output-side directional probe reconstruction. Inspiration: Wicked
 * Engine's MIT surfel_denoiseCS.hlsl (output-only, geometry edge stops)
 * and FidelityFX Brixelizer GI's geometry-aware probe reconstruction.
 * This is an independent SH-domain implementation, not a radiance cache
 * update, a pixel-resolution blur or a second temporal history.
 *
 * Uniform 32 B: width, height, actual probe capacity, sequence/history; camera xyz and current frame bits.
 * Bindings: b0 params; b1 current 48 B probes; b2 current adaptive subcells
 * (base*4+sub, index+1); b3 current header; b4 unfiltered 272 B field+four samples;
 * b5 distinct filtered output 272 B field+four samples. Dispatch indirect actual
 * header[7] extent, ceil(extent/64) workgroups. Output may reuse the
 * previous field bank only *after* every current history read finishes.
 * Only b4 is an independent estimator; b5 must never feed recurrence.
 */
export const PRIMARY_PROBE_SPATIAL_SETTINGS_BYTES=32;
export const PRIMARY_PROBE_SPATIAL_WGSL=/* wgsl */`
${PRIMARY_PROBE_RECORD_WGSL}${PRIMARY_PROBE_MAP_WGSL}
${WORLD_INCIDENT_FIELD_WGSL}
${INCIDENT_BRDF_CONSTANTS_WGSL}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${INCIDENT_HEMISPHERE_TRANSFER_WGSL}
${INCIDENT_BASE_PROJECTED_KERNEL_WGSL}
struct ProbeSpatialParams{dims:vec4u,camera:vec4f}
@group(0) @binding(0) var<uniform> p:ProbeSpatialParams;
@group(0) @binding(1) var<storage,read> probes:array<PrimaryProbeRecord>;
@group(0) @binding(2) var<storage,read> subcellMap:array<vec4u>;
@group(0) @binding(3) var<storage,read> header:array<u32>;
@group(0) @binding(4) var<storage,read> source:array<ViewIncidentField>;
@group(0) @binding(5) var<storage,read_write> display:array<ViewIncidentField>;
@group(0) @binding(6) var deferred_rt0:texture_2d<f32>;
@group(0) @binding(7) var deferred_rt1:texture_2d<f32>;
@group(0) @binding(8) var deferred_rt2:texture_2d<u32>;
@group(0) @binding(9) var<storage,read> deferred_closure_pool:array<vec4u>;
@group(0) @binding(10) var transfer:texture_2d_array<f32>;
@group(0) @binding(11) var transferSampler:sampler;
@group(0) @binding(12) var<storage,read> sourceAddress:array<vec2u>;
@group(0) @binding(13) var<storage,read> worldField:array<ViewIncidentField>;

fn ps_extent()->u32{
 return min(min(header[7],p.dims.z),min(arrayLength(&probes),min(arrayLength(&source),arrayLength(&display))));
}
fn ps_probe_valid(r:PrimaryProbeRecord)->bool{
 return r.identity.w!=0u&&r.identity.x!=0u&&
  all(abs(r.positionRadius.xyz)<vec3f(3.402823466e38))&&
  r.positionRadius.w>0.0&&r.positionRadius.w<3.402823466e38&&
  r.geometric.w>0.0&&r.geometric.w<3.402823466e38&&
  abs(dot(r.geometric.xyz,r.geometric.xyz)-1.0)<0.002;
}
fn ps_field_valid(f:WorldIncidentField)->bool{
 if !world_field_available(f)||!(f.coeff[0].w<=16777214.0)||
  !(f.coeff[7].w>=0.0&&f.coeff[7].w<=1.0){return false;}
 for(var j=0u;j<9u;j++){if !all(abs(f.coeff[j].rgb)<=vec3f(3.402823466e38)){return false;}}
 return true;
}
// Compact support from actual placed probe radii rather than a constant
// world-space blur radius. Adjacent primitives may share only when their
// current visible receiver support overlaps and both tangent planes agree.
fn ps_geometry(a:PrimaryProbeRecord,b:PrimaryProbeRecord)->f32{
 if !ps_probe_valid(b)||a.identity.x!=b.identity.x{return 0.0;}
 let n0=a.geometric.xyz;let n1=b.geometric.xyz;
 let n=max(0.0,dot(n0,n1));if n<0.97{return 0.0;}
 let d=b.positionRadius.xyz-a.positionRadius.xyz;
 let span=length(d);
 let numeric=max(1e-5,2e-6*max(length(a.positionRadius.xyz),length(b.positionRadius.xyz)));
 let geometricAngle=sqrt(max(0.0,1.0-n*n));
 // Same observed tangent support rule as primary probe placement, with
 // a stricter soft taper for cross-primitive/corner light leaks.
 let tolerance=numeric+(0.015+0.5*geometricAngle)*span;
 let height=max(abs(dot(d,n0)),abs(dot(d,n1)));
 if height>tolerance{return 0.0;}
 let r0=a.positionRadius.w;let r1=b.positionRadius.w;
 let footprint=max(a.geometric.w,b.geometric.w);
 let support=r0+r1+0.5*footprint;
 if !(span<support){return 0.0;}
 let radial=max(0.0,1.0-(span/support)*(span/support));
 let plane=max(0.0,1.0-(height/tolerance)*(height/tolerance));
 let normal=max(0.0,1.0-(1.0-n)/0.03);
 // Smooth compact footprint; normal and plane collapse before a corner.
 return radial*radial*plane*plane*normal*normal;
}
// Use actual observed samples, including represented partial terms. A
// partially resolved direction is not equivalent to "no sample". Angular
// debt independently determines completion, not the estimator's count.
fn ps_count(f:WorldIncidentField)->f32{return clamp(f.coeff[0].w,0.0,32.0);}
// Display-only actual history confidence controls the existing geometric TAA
// correspondence. It never changes the physical completion/debt receipt.
fn ps_display(f:ViewIncidentField,centerValid:bool,r:PrimaryProbeRecord)->ViewIncidentField{
 var out=f;
 let n=select(0.0,ps_count(f.field),centerValid&&(p.dims.w&1u)!=0u);
 var projection:IncidentHemisphereTransferResult;
 var material:StandardMaterial;var geometry:SurfaceGeometry;var specValid=false;
 var diffuse=vec3f(0.0);var specular=vec3f(0.0);
 var normalBits=0u;
 let valid=ps_probe_valid(r)&&world_field_available(f.field);
 if ps_probe_valid(r){normalBits=deferred_pack_oct8(r.geometric.xyz);}
 let ng=deferred_unpack_oct8(normalBits);
 if valid{
  diffuse=world_field_irradiance_signed(f.field,ng);
  if !iht_finite(diffuse){diffuse=vec3f(0.0);}
  if p.dims.x!=0u&&p.dims.y!=0u&&r.identity.z<p.dims.x*p.dims.y{
   let pixel=vec2u(r.identity.z%p.dims.x,r.identity.z/p.dims.x);
   let rt2=textureLoad(deferred_rt2,vec2i(pixel),0).xy;
   if deferred_is_valid_pixel(rt2.y,bitcast<u32>(p.camera.w)){
    var s1=ClosureSlab1Load(false,vec4u(0u),0u,0u,0u);
    if closure_pool_active(){s1=closure_pool_load_slab1(pixel);}
    let needsSlab=(rt2.y&${OPAQUE_DEFERRED_EXT_MASK}u)!=0u&&!deferred_is_water_coat(rt2.y);
    let validSlab=(!needsSlab||s1.valid)&&(!s1.valid||(s1.pixel_flags&${CLOSURE_PIXEL_FLAG_SLAB2}u)==0u||closure_pool_load_slab2(s1).valid);
    if validSlab&&!closure_slab1_independent_delta(s1){
     let native=deferred_surface_unpack_local_with_s1(pixel,rt2,s1);
     let view=normalize(p.camera.xyz-r.positionRadius.xyz);
     material=native.material;material.opacity=1.0;
     if iht_unit(view)&&iht_unit(native.mapped_normal){
      geometry=SurfaceGeometry(native.mapped_normal,ng,r.positionRadius.xyz,view);
      specValid=true;
      projection=incident_hemisphere_transfer(f.field,material,geometry,transfer,transferSampler);
      if projection.supported{specular=projection.radiance;}
     }
    }
   }
  }
 }
 if !projection.supported{var empty:IncidentHemisphereTransferResult;projection=empty;}
 // The actual angular strata are disjoint weighted observations of the
 // SH estimator. The representative control integral and sampled remainder
 // use their probability mass; no uniform weighting or empty-bin filling.
 var totalMass=0.0;var massValid=valid;
 for(var j=0u;j<4u;j++){
  let w=f.samples[j].weightedLi.w;
  if !(w>=0.0&&w<=1.00001){massValid=false;}else{totalMass+=w;}
 }
 let drawThreshold=ps_random(r.identity.z,p.dims.w>>1u,0xa341316cu)*totalMass;
 var cumulative=0.0;
 var chosen=false;
 var selected:IncidentAngularSample;
 var selectedSpec=vec3f(0.0);var selectedDiffuse=0.0;
 var allSamplesKnown=massValid&&abs(totalMass-1.0)<=0.002;
 if massValid&&totalMass>0.0{
  for(var j=0u;j<4u;j++){
   let s=f.samples[j];let wi=s.directionState.xyz;let weight=s.weightedLi.w;
   if weight<=0.0{continue;}
   cumulative+=weight;let selectThis=!chosen&&drawThreshold<cumulative;
   if selectThis{chosen=true;}
   if !iht_finite(s.weightedLi.xyz)||!iht_unit(wi){
    allSamplesKnown=false;continue;
   }
   if s.directionState.w!=1.0{allSamplesKnown=false;}
   let kd=max(0.0,dot(ng,wi));var ks=vec3f(0.0);
   if specValid{
    ks=incident_base_projected_kernel(material,geometry,wi);
    if !iht_finite(ks){ks=vec3f(0.0);allSamplesKnown=false;}
   }
   let mass=weight/totalMass;
   let dl=s.weightedLi.xyz*(kd-world_irradiance_kernel_projected(ng,wi))*mass;
   let sl=s.weightedLi.xyz*(ks-iht_kernel_projected(projection,wi))*mass;
   if iht_finite(dl){diffuse+=dl;}else{allSamplesKnown=false;}
   if iht_finite(sl){specular+=sl;}else{allSamplesKnown=false;}
   if selectThis{selected=IncidentAngularSample(s.directionState,vec4f(s.weightedLi.xyz,1.0));selectedSpec=ks;selectedDiffuse=kd;}
  }
 }
 if !iht_finite(specular){specular=vec3f(0.0);allSamplesKnown=false;}
 if !iht_finite(diffuse){diffuse=vec3f(0.0);allSamplesKnown=false;}
 if !allSamplesKnown&&valid{out.field.coeff[1].w=2.0;}
 // Display-only ABI: complete representative response then actual chosen
 // Krep. Every other RGB is zero; no raw SH can be mistaken for a kernel.
 for(var j=0u;j<9u;j++){out.field.coeff[j]=vec4f(vec3f(0.0),out.field.coeff[j].w);}
 out.field.coeff[0]=vec4f(specular,out.field.coeff[0].w);
 out.field.coeff[1]=vec4f(diffuse,out.field.coeff[1].w);
 out.field.coeff[2]=vec4f(selectedSpec,r.positionRadius.x);
 out.field.coeff[3]=vec4f(selectedDiffuse,0.0,0.0,r.positionRadius.y);
 out.field.coeff[4].w=r.positionRadius.z;out.field.coeff[5].w=r.positionRadius.w;
 out.field.coeff[6].w=f32(normalBits);
 out.field.coeff[7].w=select(0.0,f32(r.identity.w),ps_probe_valid(r)&&r.identity.w<=16777216u);
 out.field.coeff[8].w=n/(1.0+n);
 var cleared:array<IncidentAngularSample,4>;
 out.samples=cleared;out.samples[0]=selected;
 return out;
}
fn ps_confidence(f:WorldIncidentField)->f32{
 return sqrt(ps_count(f));
}
fn ps_luma(c:vec3f)->f32{return dot(c,vec3f(0.2126,0.7152,0.0722));}
fn ps_radiance_mean(f:WorldIncidentField)->f32{
 // DC coefficient / (2*pi*Y00) is the hemisphere-mean sampled radiance.
 return max(0.0,ps_luma(f.coeff[0].rgb)*0.5641895835477563);
}
fn ps_uncertainty(f:WorldIncidentField)->f32{
 let dc=ps_radiance_mean(f);
 let v=f.coeff[4].w;let n=max(ps_count(f),1e-6);
 // A small observed count cannot establish a zero variance. Retain a
 // count-scaled DC floor, independently of angular unresolved debt.
 let variance=select(0.0,v,v>=0.0&&v<=3.402823466e38);
 return sqrt(max(variance,dc*dc)/n);
}
fn ps_signal(a:WorldIncidentField,b:WorldIncidentField,n:vec3f)->f32{
 // Compare represented illumination, not displayed RGB or a noisy single
 // ray. Reliable differences in directional irradiance should not be
 // smeared over contact shadow transitions on otherwise flat surfaces.
 let ai=world_field_irradiance(a,n);
 let bi=world_field_irradiance(b,n);
 let delta=length(ai-bi)*0.31830988618; // comparable radiance scale
 let sigma=length(vec2f(ps_uncertainty(a),ps_uncertainty(b)));
 let noise=2.0*sigma;
 let residual=max(0.0,delta-noise);
 let numerical=1e-6*max(1.0,max(length(ai),length(bi)));
 return exp(-residual/max(noise,numerical));
}
fn ps_hash(x:u32)->u32{
 var h=x;h^=h>>16u;h*=0x7feb352du;h^=h>>15u;h*=0x846ca68bu;return h^(h>>16u);
}
fn ps_random(index:u32,sequence:u32,draw:u32)->f32{
 return (f32(ps_hash(index^ps_hash(sequence^0x85ebca6bu)^ps_hash(draw^0x9e3779b9u))>>9u)+0.5)*(1.0/8388608.0);
}
fn ps_input_count(index:u32)->f32{
 let local=source[index].field.coeff[0].w;
 if index>=arrayLength(&sourceAddress){return local;}
 let adr=sourceAddress[index].y;if adr==0u||adr-1u>=arrayLength(&worldField){return local;}
 return max(local,worldField[adr-1u].field.coeff[0].w);
}
fn ps_input(index:u32)->ViewIncidentField{
 let local=source[index];if index>=arrayLength(&sourceAddress){return local;}
 let adr=sourceAddress[index].y;if adr==0u||adr-1u>=arrayLength(&worldField){return local;}
 var world=worldField[adr-1u];
 if !ps_field_valid(world.field){return local;}
 // Shared spatial radiosity is a real low-frequency prior, not a proof of
 // pixel-exact angular convergence. Actual local observations take over
 // at their actual receiver. The total weight remains exactly one.
 world.field.coeff[1].w=2.0;
 if !ps_field_valid(local.field){return world;}
 let nw=ps_count(world.field);let nl=ps_count(local.field);
 let w=nw/(nw+4.0*nl);
 var out=local;
 for(var j=0u;j<9u;j++){out.field.coeff[j]=vec4f(mix(local.field.coeff[j].rgb,world.field.coeff[j].rgb,w),local.field.coeff[j].w);}
 out.field.coeff[0].w=max(nw,nl);out.field.coeff[1].w=2.0;
 out.field.coeff[7].w=mix(local.field.coeff[7].w,world.field.coeff[7].w,w);
 for(var j=0u;j<4u;j++){
  let a=local.samples[j];let b=world.samples[j];let ma=max(0.0,a.weightedLi.w)*(1.0-w);let mb=max(0.0,b.weightedLi.w)*w;let m=ma+mb;
  if m>0.0&&ps_random(index,p.dims.w>>1u,j+31u)*m<mb{out.samples[j]=b;}
  out.samples[j].weightedLi.w=m;
 }
 return out;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;let extent=ps_extent();
 if i>=extent{return;}
 let a=probes[i];let center=ps_input(i);let centerField=center.field;
 if !ps_probe_valid(a){display[i]=ps_display(center,false,a);return;}
 let centerValid=ps_field_valid(centerField);
 let dims=p.dims.xy;
 if dims.x==0u||dims.y==0u||a.identity.z>=dims.x*dims.y{display[i]=ps_display(center,false,a);return;}
 let pixel=vec2u(a.identity.z%dims.x,a.identity.z/dims.x);
 let grid=(dims+7u)/8u;let tile=vec2i(pixel/8u);
 var sum:array<vec3f,9>;
 var wTotal=0.0;var samples=0.0;var debt=0.0;
 var allKnown=centerValid&&world_field_known(centerField);
 var usedNeighbour=false;
 var selected:array<IncidentAngularSample,4>;var stratumMass:array<f32,4>;
 var randomIndex=0u;var seen:array<u32,9>;var seenCount=0u;
 if centerValid{
  let w=ps_confidence(centerField);
  wTotal=w;samples=w*centerField.coeff[0].w;debt=w*centerField.coeff[7].w;selected=center.samples;
  for(var j=0u;j<4u;j++){stratumMass[j]=w*clamp(center.samples[j].weightedLi.w,0.0,1.0);}
  for(var k=0u;k<9u;k++){sum[k]=centerField.coeff[k].rgb*w;}
 }
 // A hierarchy's coarse anchor may appear in several fine lookup tiles.
 // Integrate each actual neighbour once; a repeated map ID is not another
 // physical direction or independent spatial observation.
 for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
  let t=tile+vec2i(x,y);
  if any(t<vec2i(0))||any(t>=vec2i(grid)){continue;}
  let base=u32(t.y)*grid.x+u32(t.x);if base>=arrayLength(&subcellMap){continue;}
  let packed=subcellMap[base];
  var choice=0xffffffffu;var best=0.0;
  for(var j=0u;j<6u;j++){
   let entry=primary_probe_map_index(packed,j);if entry==0u{continue;}let k=entry-1u;
   if k>=extent||k==i{continue;}
   var duplicate=false;for(var z=0u;z<seenCount;z++){if seen[z]==k{duplicate=true;}}
   if duplicate{continue;}
   let geom=ps_geometry(a,probes[k]);if geom<=best{continue;}
   // A single scalar validity load is sufficient for selecting candidates;
   // full SH loads happen only for the chosen candidate.
   let count=ps_input_count(k);
   if !(count>0.0&&count<=16777214.0){continue;}
   choice=k;best=geom;
  }
  if choice==0xffffffffu{continue;}
  let record=ps_input(choice);let f=record.field;
  if !ps_field_valid(f){continue;}
  // One field per neighbouring tile prevents adaptive probes that happen
  // to pack densely from receiving extra weight solely because of count.
  var edge=1.0;if centerValid{edge=ps_signal(centerField,f,a.geometric.xyz);}
  let w=best*ps_confidence(f)*edge;
  if !(w>0.0&&w<3.402823466e38){continue;}
  usedNeighbour=true;seen[seenCount]=choice;seenCount++;
  wTotal+=w;samples+=w*f.coeff[0].w;debt+=w*f.coeff[7].w;
  // Exactly the signed SH spatial mixture's weight. Never reject based on
  // the selected angular sample's brightness, state or known/unknown term.
  // A real unknown draw must remain in the same sampling denominator.
  randomIndex++;
  for(var j=0u;j<4u;j++){
   let mass=w*clamp(record.samples[j].weightedLi.w,0.0,1.0);
   let nextMass=stratumMass[j]+mass;
   let u=ps_random(i,p.dims.w>>1u,randomIndex*4u+j);
   if mass>0.0&&u*nextMass<mass{selected[j]=record.samples[j];}
   stratumMass[j]=nextMass;
  }
  // Same raw primitive retains current geometric qualification. A
  // coplanar neighbouring primitive is useful but provisional support,
  // and may not upgrade an unresolved center's completion state.
  allKnown=allKnown&&world_field_known(f)&&((probes[choice].identity.y&0x7fffffffu)==(a.identity.y&0x7fffffffu));
  for(var k=0u;k<9u;k++){sum[k]+=w*f.coeff[k].rgb;}
 }}
 if !(wTotal>0.0&&wTotal<3.402823466e38)||!usedNeighbour{display[i]=ps_display(center,centerValid,a);return;}
 var out=center;
 for(var j=0u;j<4u;j++){selected[j].weightedLi.w=stratumMass[j]/wTotal;out.samples[j]=selected[j];}
 // The same normalized positive weights apply to every signed angular
 // coefficient. Do NOT clamp SH coefficients, divide by accepted angular
 // mass, or infer failed directions from the neighbour's represented RGB.
 for(var j=0u;j<9u;j++){
  let c=sum[j]/wTotal;
  if !all(abs(c)<=vec3f(3.402823466e38)){display[i]=ps_display(center,centerValid,a);return;}
  out.field.coeff[j]=vec4f(c,centerField.coeff[j].w);
 }
 // Display confidence is not extra independent sample count. Preserve the
 // center count whenever it has actual terms; an extrapolated display can
 // carry the weighted observed count but remains explicitly incomplete.
 out.field.coeff[0].w=select(samples/wTotal,centerField.coeff[0].w,centerValid);
 out.field.coeff[7].w=select(1.0,max(centerField.coeff[7].w,clamp(debt/wTotal,0.0,1.0)),centerValid);
 out.field.coeff[1].w=select(2.0,1.0,allKnown&&out.field.coeff[7].w==0.0);
 // This is output-only. Keep the source's provenance metadata; a filtered
 // field MUST NOT be read as independent history or source-world input.
 display[i]=ps_display(out,centerValid,a);
}
`;
