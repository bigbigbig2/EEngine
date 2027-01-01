import { PRIMARY_PROBE_MAP_WGSL } from "./primary_incident_gather.js";
/**
 * Output-side, four-neighbour geometry-aware low-frequency reconstruction.
 * Screen Probe Gather-style bilinear interpolation is fused into the
 * existing opaque consumer. No full-resolution probe index texture/pass.
 *
 * Requires current_incident_representative: texture_2d<u32> (8x8 tile,
 * six packed actual hierarchical indices), current_incident_field: array<PrimaryIncidentDisplay>
 * (filtered DISPLAY bank), and deferred_unpack_oct8(). The coarse/fine/child indices are real compact
 * anchors, not implicit tile identities. The 112 B output product carries
 * representative response/count/status, physical position/radius and identity,
 * temporal support, and one true angular draw. No raw SH is read.
 *
 * Output words: lower 18 bits index+1, upper 14 bits normalized geometric
 * weight; accepted geometric weights sum exactly 16383. An admitted probe
 * with no known angular samples retains its weight so the consumer can
 * expose missing angular support. A rejected geometric tap is not itself
 * an unknown physical light contribution. This is spatial approximation,
 * not exact visibility or formal same-quality performance evidence.
 */
/** Load the actual 3x3 tile neighborhood once into the existing 8x8
 * opaque workgroup. Scattered extended work uses direct storage reads.
 * No extra pass or resource. */
const PRIMARY_PROBE_TILE_CACHE_WGSL=/* wgsl */`
// Display consumers need only the actual selected draw, not the three
// other historical estimator draws (only raw bank and spatial pass own).
var<workgroup> pp_cache:array<PrimaryIncidentDisplay,54>;
var<workgroup> pp_origin:vec2i;
fn primary_probe_prefetch(tile:vec2u,lane:u32){
 let origin=vec2i(tile)-vec2i(1);if lane==0u{pp_origin=origin;}
 if lane<54u{
  let t=lane/6u;let j=lane%6u;let cell=origin+vec2i(i32(t%3u),i32(t/3u));
  let grid=textureDimensions(current_incident_representative);
  var f:PrimaryIncidentDisplay;
  if all(cell>=vec2i(0))&&all(cell<vec2i(grid)){
   let index=primary_probe_map_index(textureLoad(current_incident_representative,cell,0),j);
   if index>0u&&index-1u<arrayLength(&current_incident_field){f=current_incident_field[index-1u];}
  }
  pp_cache[lane]=f;
 }
 workgroupBarrier();
}
fn pp_index(tile:vec2u,j:u32)->u32{
 let rel=vec2i(tile)-pp_origin;
 if any(rel<vec2i(0))||any(rel>=vec2i(3)){return 0u;}
 return (u32(rel.y)*3u+u32(rel.x))*6u+j+1u;
}
fn primary_probe_specular(index:u32)->vec4f{return pp_cache[index].specularCount;}
fn primary_probe_diffuse(index:u32)->vec4f{return pp_cache[index].diffuseStatus;}
fn primary_probe_kernel(index:u32)->vec4f{return pp_cache[index].representativeKernel;}
fn primary_probe_position(index:u32)->vec4f{return pp_cache[index].positionRadius;}
fn primary_probe_identity(index:u32)->vec4u{return pp_cache[index].identityTemporal;}
fn primary_probe_sample(index:u32)->IncidentAngularSample{return pp_cache[index].sample;}
fn pp_count()->u32{return 54u;}
`;
const PRIMARY_PROBE_DIRECT_WGSL=/* wgsl */ `
fn primary_probe_specular(index:u32)->vec4f{return current_incident_field[index].specularCount;}
fn primary_probe_diffuse(index:u32)->vec4f{return current_incident_field[index].diffuseStatus;}
fn primary_probe_kernel(index:u32)->vec4f{return current_incident_field[index].representativeKernel;}
fn primary_probe_position(index:u32)->vec4f{return current_incident_field[index].positionRadius;}
fn primary_probe_identity(index:u32)->vec4u{return current_incident_field[index].identityTemporal;}
fn primary_probe_sample(index:u32)->IncidentAngularSample{return current_incident_field[index].sample;}
fn pp_count()->u32{return arrayLength(&current_incident_field);}
`;
export function primaryProbeReconstructWgsl(shared=false):string{return PRIMARY_PROBE_MAP_WGSL+(shared?PRIMARY_PROBE_TILE_CACHE_WGSL:PRIMARY_PROBE_DIRECT_WGSL)+/* wgsl */`
struct PrimaryProbeTap{
 index:u32,
 support:f32,
}
fn pp_reconstruct_empty()->PrimaryProbeTap{return PrimaryProbeTap(0u,0.0);}
// Scalar component loads only: no aggregate WorldIncidentField load or SH
// arithmetic in the geometric support test; display taps are preintegrated.
fn pp_reconstruct_tap(index:u32,worldPos:vec3f,ng:vec3f,footprint:f32,slot:u32,spacing:f32)->PrimaryProbeTap{
 if index==0u||index>0x3ffffu||index-1u>=pp_count(){return pp_reconstruct_empty();}
 let i=index-1u;
 let identity=primary_probe_identity(i);
 if identity.y==0u||identity.y>16777216u||identity.y!=slot||identity.x>65535u{return pp_reconstruct_empty();}
 let pn=deferred_unpack_oct8(identity.x);
 let normal=dot(ng,pn);
 if normal<0.97{return pp_reconstruct_empty();}
 let position=primary_probe_position(i);let radius=position.w;
 if !(radius>0.0&&radius<3.402823466e38){return pp_reconstruct_empty();}
 let point=position.xyz;
 if !all(abs(point)<vec3f(3.402823466e38)){return pp_reconstruct_empty();}
 let delta=point-worldPos;
 let span=length(delta);
 // Receiver's half-tile diagonal in actual world-space pixel footprint,
 // limited to the observed probe radius: a tiny sliver cannot suddenly
 // gain a full adjacent tile's spatial support. A broad planar receiver
 // can, however, interpolate across a tile boundary and tile centre.
 let interpolationFootprint=min(radius,0.70710678118*spacing*footprint);
 let coverage=radius+interpolationFootprint+0.5*footprint;
 if !(span<coverage){return pp_reconstruct_empty();}
 let height=max(abs(dot(delta,ng)),abs(dot(delta,pn)));
 let numerical=max(1e-5,2e-6*max(length(worldPos),length(point)));
 let angular=sqrt(max(0.0,1.0-normal*normal));
 // The two observed tangent planes must agree. Tighten the existing
 // primary placement rule with subpixel physical depth support (curved
 // surfaces may account for their observed normal change).
 let planeWidth=numerical+min(0.015*span,0.5*footprint)+0.5*angular*span;
 if !(height<=planeWidth){return pp_reconstruct_empty();}
 let plane=max(0.0,1.0-height/planeWidth);
 let n=max(0.0,(normal-0.97)/0.03);
 // Do not multiply by a narrow, tile-sized radial window: that would
 // reconstruct the old block boundaries. Taper only the extra measured
 // interpolation footprint, smoothly reaching zero at its true edge.
 let extra=max(0.0,span-radius)/max(1e-6,coverage-radius);
 let radial=max(0.0,1.0-extra*extra);
 let support=plane*plane*n*n*radial*radial;
 if !(support>0.0){return pp_reconstruct_empty();}
 return PrimaryProbeTap(index,support);
}
fn pp_reconstruct_index(tile:vec2u,j:u32)->u32{
 ${shared?"return pp_index(tile,j);":"return primary_probe_map_index(textureLoad(current_incident_representative,vec2i(tile),0),j);"}
}
fn pp_slot_tap(tile:vec2u,j:u32,worldPos:vec3f,ng:vec3f,footprint:f32,slot:u32)->PrimaryProbeTap{
 let spacing=f32(16u>>min(j,2u));
 return pp_reconstruct_tap(pp_reconstruct_index(tile,j),worldPos,ng,footprint,slot,spacing);
}
fn pp_reconstruct_tile(tile:vec2u,preferredChild:u32,level:u32,worldPos:vec3f,ng:vec3f,footprint:f32,slot:u32)->PrimaryProbeTap{
 // Use the requested actual lattice first. Cross-level fallback is only
 // admissible after the same real geometry qualification, never because
 // its angular estimate happens to be brighter or already accumulated.
 // Exact previous preference ordering, but evaluate only the geometry
 // actually needed by the chosen lattice and its fallback.
 if level==0u{
  let coarse=pp_slot_tap(tile,0u,worldPos,ng,footprint,slot);
  if coarse.support>0.0{return coarse;}
 }
 if level<=1u{
  let fine=pp_slot_tap(tile,1u,worldPos,ng,footprint,slot);
  if fine.support>0.0{return fine;}
 }
 let preferred=pp_slot_tap(tile,preferredChild+2u,worldPos,ng,footprint,slot);
 if preferred.support>0.0{return preferred;}
 if level==2u{
  let fine=pp_slot_tap(tile,1u,worldPos,ng,footprint,slot);
  if fine.support>0.0{return fine;}
 }
 if level!=0u{
  let coarse=pp_slot_tap(tile,0u,worldPos,ng,footprint,slot);
  if coarse.support>0.0{return coarse;}
 }
 var best=pp_reconstruct_empty();
 for(var j=0u;j<4u;j++){
  if j==preferredChild{continue;}
  let tap=pp_slot_tap(tile,j+2u,worldPos,ng,footprint,slot);
  if tap.support>best.support{best=tap;}
 }
 return best;
}
// Current receiver attributes come from actual Native visible surface data.
// The footprint is the world-space maximum of current horizontal/vertical
// one-pixel depth-plane chords; no screen-resolution lowering occurs.
fn primary_probe_reconstruct(pixel:vec2u,dims:vec2u,worldPos:vec3f,geometricNg:vec3f,pixelFootprint:f32,rawSlotPlusOne:u32)->vec4u{
 if any(dims==vec2u(0u))||any(pixel>=dims)||rawSlotPlusOne==0u||
  !all(abs(worldPos)<vec3f(3.402823466e38))||
  !(pixelFootprint>0.0&&pixelFootprint<3.402823466e38)||
  !(abs(dot(geometricNg,geometricNg)-1.0)<0.002){return vec4u(0u);}
 let grid=(dims+7u)/8u;
 if any(textureDimensions(current_incident_representative)!=grid){return vec4u(0u);}
 // Placement's actual hierarchy is 16x16 macro, 8x8 fine, 4x4 child.
 // Determine level by CURRENT true geometry support, not angular history
 // availability; a newly revealed compatible probe must retain its debt.
 let localTile=pixel/8u;
 let localCoarse=pp_reconstruct_tap(pp_reconstruct_index(localTile,0u),worldPos,geometricNg,pixelFootprint,rawSlotPlusOne,0.0);
 var level=0u;
 if !(localCoarse.support>0.0){
  let localFine=pp_reconstruct_tap(pp_reconstruct_index(localTile,1u),worldPos,geometricNg,pixelFootprint,rawSlotPlusOne,0.0);
  level=select(2u,1u,localFine.support>0.0);
 }
 let spacing=16u>>level;
 let lattice=(dims+spacing-1u)/spacing;
 let x=clamp((vec2f(pixel)+0.5)/f32(spacing)-0.5,vec2f(0.0),vec2f(lattice-1u));
 let lo=vec2u(floor(x));let hi=min(lo+1u,lattice-1u);
 let f=fract(x);
 let cells=array<vec2u,4>(lo,vec2u(hi.x,lo.y),vec2u(lo.x,hi.y),hi);
 let bilinear=vec4f((1.0-f.x)*(1.0-f.y),f.x*(1.0-f.y),(1.0-f.x)*f.y,f.x*f.y);
 var indices=vec4u(0u);
 var weights=vec4f(0.0);
 var total=0.0;
 var largest=0u;
 for(var j=0u;j<4u;j++){
  if !(bilinear[j]>0.0){continue;}
  let cell=cells[j];
  var tile=cell;var child:u32;
  if level==0u{
   // Every macro neighbour's nearest fine tile is within localTile +/-1:
   // even local index selects left macro, odd selects right macro.
   // Thus the existing 3x3 shared cache exactly covers all four taps,
   // including the truncated final macro at an image edge.
   let first=cell*2u;let last=min(first+1u,grid-1u);
   tile=clamp(localTile,first,last);
  }else if level==2u{
   tile=cell/2u;
  }
  if level==2u{
   child=cell.x%2u+2u*(cell.y%2u);
  }else{
   let relative=clamp(vec2i(pixel)-vec2i(tile*8u),vec2i(0),vec2i(7));
   child=u32(relative.x/4+2*(relative.y/4));
  }
  let tap=pp_reconstruct_tile(tile,child,level,worldPos,geometricNg,pixelFootprint,rawSlotPlusOne);
  let w=tap.support*bilinear[j];
  if !(w>0.0){continue;}
  indices[j]=tap.index;weights[j]=w;total+=w;
  if w>weights[largest]{largest=j;}
 }
 if !(total>0.0){return vec4u(0u);}
 // Exact total integer weight; missing ANGULAR samples are not removed
 // from this denominator and do not get relabelled complete.
 var quantized=vec4u(floor(weights/total*16383.0));
 let used=quantized.x+quantized.y+quantized.z+quantized.w;
 quantized[largest]+=16383u-min(16383u,used);
 return indices|(quantized<<vec4u(18u));
}
`;}
export const PRIMARY_PROBE_RECONSTRUCT_WGSL=primaryProbeReconstructWgsl(false);
