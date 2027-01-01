/** Shared low-frequency source evaluation. Actual current raster geometry and
 * material remain full-resolution; only incident illumination is reconstructible.
 * Bind the five actual primary resources and the same Native closure pool.
 * Alpha: 1 complete direct diffuse support, -1 available partial contribution,
 * 0 no compatible current source. Neither flag qualifies arbitrary outgoing Lo.
 */
import {OPAQUE_DEFERRED_FLAG_COAT,OPAQUE_DEFERRED_FLAG_TRANSLUCENT,OPAQUE_DEFERRED_FLAG_CANOPY,OPAQUE_DEFERRED_FLAG_EMISSIVE} from "../deferred_surface_read.js";
import {CLOSURE_PIXEL_FLAG_INDEPENDENT,CLOSURE_PIXEL_FLAG_SLAB2,CLOSURE_PIXEL_FLAG_THIN_FILM} from "../../gpu/SparseTileClosurePoolAbi.js";
export const PRIMARY_SURFACE_LOOKUP_WGSL=/* wgsl */ `
fn primary_source_at_pixel(pixel:vec2i,position:vec3f,geomN:vec3f,invVP:mat4x4f,dims:vec2u,frameTag:u32)->vec4f{
  let halfDims=textureDimensions(primary_incident);
  if any(halfDims!=(dims+vec2u(1u))/2u)||any(textureDimensions(primary_source_rt0)!=dims)||any(textureDimensions(primary_source_identity)!=dims){return vec4f(0.0);}
  if any(pixel<vec2i(0))||any(pixel>=vec2i(dims)){return vec4f(0.0);}
  let actual=textureLoad(primary_source_rt2,pixel,0).xy;
  if !deferred_is_valid_pixel(actual.y,frameTag){return vec4f(0.0);}
  let realN=deferred_unpack_oct8((actual.y>>8u)&0xffffu);
  if dot(realN,geomN)<0.97{return vec4f(0.0);}
  let shadingN=deferred_oct_decode(unpack2x16snorm(actual.x));
  let id=textureLoad(primary_source_identity,pixel,0).x;
  let material=textureLoad(primary_source_rt0,pixel,0);
  var picked=vec4f(0.0);var best=1e30;
  let cell=pixel/2;let parity=pixel&vec2i(1);
  let dir=select(vec2i(-1),vec2i(1),parity!=vec2i(0));
  for(var i=0u;i<4u;i++){
    let c=clamp(cell+vec2i(select(0,dir.x,(i&1u)!=0u),select(0,dir.y,(i&2u)!=0u)),vec2i(0),vec2i(halfDims)-1);
    let p=min(c*2,vec2i(dims)-1);let z=textureLoad(primary_source_depth,p,0);
    if z<=0.0||textureLoad(primary_source_identity,p,0).x!=id{continue;}
    let a=textureLoad(primary_source_rt2,p,0).xy;
    if !deferred_is_valid_pixel(a.y,frameTag)||dot(realN,deferred_unpack_oct8((a.y>>8u)&0xffffu))<0.985||dot(shadingN,deferred_oct_decode(unpack2x16snorm(a.x)))<0.98{continue;}
    let cp=deferred_reconstruct_position(vec2u(p),dims,z,invVP);let dp=position-cp;
    // Plane compatibility is measured against the actual world footprint, not a world-distance cutoff.
    if abs(dot(dp,realN))>0.001+0.15*length(dp){continue;}
    let sampleValue=textureLoad(primary_incident,c,0);
    if sampleValue.a==0.0{continue;}
    let sourceOcc=textureLoad(primary_source_rt0,p,0).a;
    if abs(sourceOcc-material.a)>0.02{continue;}
    let score=dot(dp,dp)+select(1e10,0.0,sampleValue.a>0.0);
    if score<best{best=score;picked=sampleValue;}
  }
  if picked.a==0.0{return picked;}
  let slab=closure_pool_load_slab1(vec2u(pixel));
  let emissive=closure_slab1_emissive(slab);
  let complex=(actual.y&${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_TRANSLUCENT|OPAQUE_DEFERRED_FLAG_CANOPY}u)!=0u||
              (slab.pixel_flags&${CLOSURE_PIXEL_FLAG_INDEPENDENT|CLOSURE_PIXEL_FLAG_SLAB2|CLOSURE_PIXEL_FLAG_THIN_FILM}u)!=0u;
  let missingEmission=(actual.y&${OPAQUE_DEFERRED_FLAG_EMISSIVE}u)!=0u&&!slab.valid;
  let approximate=closure_pool_eon_roughness(vec2u(pixel))>0.0;
  let direct=max(exp2(picked.rgb)-vec3f(1.0),vec3f(0.0))*material.rgb*material.rgb;
  return vec4f(direct+emissive,select(-1.0,1.0,picked.a>0.0&&!complex&&!missingEmission&&!approximate));
}
`;
