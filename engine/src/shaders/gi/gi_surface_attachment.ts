/** Existing surface-cache identity metadata for actual current rigid source.
 * Low6 are current spatial axis/LOD, bit6 authored side, bits7..29 current
 * frame low23, bit30 dynamic attachment, bit31 physical retained source.
 * Stable identity words are primitive + exact barycentric y/z f32 bits.
 * Source lease/ordinal/material/product/generation remain separately exact.
 */
// Single private source layout: no unused raw/strict incident sidecar.
export const GI_SURFACE_CACHE_PRIVATE_LAYOUT=Object.freeze({geometry:4,identity:4,direction:1,source:7,service:1,solverLow:2,baseWords:19});
export const GI_SURFACE_ATTACHMENT=Object.freeze({
 retained:0x80000000,attached:0x40000000,side:0x40,frameShift:7,frameMask:0x7fffff,stableMask:0xc0000040,
});


// One ordinary source-local sparse surface-card arena. Actual independent
// geometry sources own disjoint regions; explicit detailed/attached source
// requests remain in the existing precise tail.
export const GI_SOURCE_CARD_DESCRIPTOR_WORDS=16;
export const GI_COARSE_SURFACE_ATLAS=Object.freeze({levels:5,baseSize:.5,meta:0x20000000,slots:245760});
export const GI_COARSE_SURFACE_ATLAS_WGSL=/*wgsl*/`
const GI_ATLAS_LEVELS:u32=${GI_COARSE_SURFACE_ATLAS.levels}u;
const GI_ATLAS_SLOTS:u32=${GI_COARSE_SURFACE_ATLAS.slots}u;
const GI_ATLAS_META:u32=${GI_COARSE_SURFACE_ATLAS.meta}u;
fn gi_atlas_size(lod:u32)->f32{return ${GI_COARSE_SURFACE_ATLAS.baseSize}*exp2(f32(min(lod,GI_ATLAS_LEVELS-1u)));}
fn gi_atlas_lod(p:vec3f,camera:vec3f)->u32{
 let d=abs(p-camera);let r=max(d.x,max(d.y,d.z));
 return u32(clamp(ceil(log2(max(r,3.0)/3.0)),0.0,f32(GI_ATLAS_LEVELS-1u)));
}
// Source-local q axes are metres in the actual affine metric. The tangent
// cells and axial slab are stable across camera movement, curved surfaces
// and triangle seams; the actual stored plane/normal still proves support.
struct GiSourceCardContext {valid:bool,base:u32,mask:u32,q:vec3f,n:vec3f}
fn gi_card_cell(q:vec3f,side:u32,lod:u32)->vec3i{
 let a=side>>1u;let u=(a+1u)%3u;let v=(a+2u)%3u;let span=gi_atlas_size(lod);
 return vec3i(i32(floor(q[u]/span)),i32(floor(q[v]/span)),i32(floor(q[a]/span)));
}
fn gi_card_project(card:GiSourceCardContext,uv:vec2i,side:u32,lod:u32)->vec3i{
 let a=side>>1u;let u=(a+1u)%3u;let v=(a+2u)%3u;let span=gi_atlas_size(lod);
 let duv=(vec2f(uv)+vec2f(.5))*span-vec2f(card.q[u],card.q[v]);
 let z=card.q[a]-(card.n[u]*duv.x+card.n[v]*duv.y)/card.n[a];
 return vec3i(uv,i32(floor(z/span)));
}
fn gi_card_plane_tolerance(p:vec3f)->f32{
 // Actual position precision; never grant a wider slab merely because the
 // field footprint becomes coarse. Distinct parallel/nearby surfaces remain
 // separate representatives when they do not meet this physical tolerance.
 return clamp(9.5367431640625e-7*max(abs(p.x),max(abs(p.y),abs(p.z))),.0001,.002);
}
fn gi_card_mix(v:u32)->u32{var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn gi_card_home(card:GiSourceCardContext,cell:vec3i,side:u32,lod:u32)->u32{
 let x=gi_card_mix(gi_card_mix(gi_card_mix(bitcast<u32>(cell.x))^bitcast<u32>(cell.y))^bitcast<u32>(cell.z)^((side+lod*6u)*0x9e3779b9u));return card.base+(x&card.mask);
}
fn gi_card_probe(card:GiSourceCardContext,home:u32,probe:u32)->u32{return card.base+((home-card.base+probe)&card.mask);}
fn gi_atlas_is_static(metaWord:u32)->bool{
 return (metaWord&${(GI_SURFACE_ATTACHMENT.retained|GI_SURFACE_ATTACHMENT.attached|GI_COARSE_SURFACE_ATLAS.meta)>>>0}u)==${(GI_SURFACE_ATTACHMENT.retained|GI_COARSE_SURFACE_ATLAS.meta)>>>0}u;
}
`;
