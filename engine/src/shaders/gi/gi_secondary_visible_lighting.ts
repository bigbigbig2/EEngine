import {VIEW_GEOMETRY_WGSL} from "../../gpu/ViewGeometryAbi.js";
import {DEFERRED_OCT_CODEC_WGSL} from "../deferred_surface_read.js";
import {giVisibleLightingFieldWgsl} from "./gi_visible_lighting_field.js";

/** Current exact world hit -> current visible ordinary incident product.
 * Geometry and optical boundary traversal have already been resolved.
 * Projection is only a broad incident support lookup: it still checks the
 * real raster winner ordinal, depth plane, actual geometric and mapped
 * normals, frame tag, and current packet validity. No previous camera RGB. */
export const GI_SECONDARY_VISIBLE_LIGHTING_WGSL=/* wgsl */`
${VIEW_GEOMETRY_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
struct GiVisibleProjection {
 vp:mat4x4f,
 inverseVp:mat4x4f,
 frame:vec4u,
}
@group(1) @binding(1) var<uniform> visibleProjection:GiVisibleProjection;
@group(1) @binding(2) var visibleLightIncident:texture_2d<u32>;
@group(1) @binding(3) var visibleLightSolar:texture_2d<u32>;
@group(1) @binding(4) var visibleWinner:texture_2d<u32>;
@group(1) @binding(5) var visibleDepth:texture_depth_2d;
@group(1) @binding(6) var visibleGbuffer2:texture_2d<u32>;
@group(1) @binding(7) var<storage,read> visibleOrdinals:array<u32>;
${giVisibleLightingFieldWgsl("visibleLightIncident","visibleLightSolar")}
fn gi_secondary_visible_lighting_frame(p:vec3f,geometric:vec3f,mapped:vec3f,identity:vec4u,sun:vec3f,includeLocal:bool,includeSun:bool,expectedFrame:u32)->GiCurrentLightingField{
 var invalid:GiCurrentLightingField;
 let clip=visibleProjection.vp*vec4f(p,1.0);
 if !(clip.w>0.0){return invalid;}
 let ndc=clip.xyz/clip.w;
 let uv=ndc.xy*vec2f(0.5,-0.5)+vec2f(0.5);
 if any(uv<vec2f(0))||any(uv>=vec2f(1))||!(ndc.z>0.0&&ndc.z<=1.0){return invalid;}
 let dims=textureDimensions(visibleDepth);
 if any(textureDimensions(visibleLightIncident)!=dims)||any(textureDimensions(visibleLightSolar)!=dims)||any(textureDimensions(visibleWinner)!=dims)||any(textureDimensions(visibleGbuffer2)!=dims){return invalid;}
 let pixel=vec2i(uv*vec2f(dims));
 let z=textureLoad(visibleDepth,pixel,0);
 if !(z>0.0&&z<=1.0){return invalid;}
 let winner=view_geometry_key_decode(textureLoad(visibleWinner,pixel,0).xy);
 if !winner.valid||winner.instance_slot>=arrayLength(&visibleOrdinals)||visibleOrdinals[winner.instance_slot]!=identity.y{return invalid;}
 let r=textureLoad(visibleGbuffer2,pixel,0).xy;
 if !deferred_is_valid_pixel(r.y,expectedFrame){return invalid;}
 let n=deferred_oct_decode(unpack2x16snorm(r.x));
 let ng=deferred_unpack_oct8((r.y>>8u)&0xffffu);
 if dot(ng,geometric)<0.98||dot(n,mapped)<0.99{return invalid;}
 let center=(vec2f(pixel)+vec2f(0.5))/vec2f(dims);
 let xy=center*vec2f(2,-2)+vec2f(-1,1);
 let world=visibleProjection.inverseVp*vec4f(xy,z,1.0);
 let neighbor=visibleProjection.inverseVp*vec4f(xy+vec2f(2.0/f32(dims.x),0.0),z,1.0);
 if !(abs(world.w)>1.0e-12&&abs(neighbor.w)>1.0e-12){return invalid;}
 let q=world.xyz/world.w;let step=length(neighbor.xyz/neighbor.w-q);
 let d=q-p;let dist=length(d);
 // Same actual source and surface plane within the real projected footprint.
 // A different close-depth surface/backface remains exact, never hidden by
 // a relative screen depth tolerance alone.
 if !all(abs(q)<vec3f(1.0e30))||!all(abs(d)<vec3f(1.0e30))||dist>max(0.005,2.5*step)||abs(dot(d,geometric))>max(0.002,0.15*step){return invalid;}
 return gi_visible_lighting_field(pixel,n,sun,includeLocal,includeSun);
}
fn gi_secondary_visible_lighting(p:vec3f,geometric:vec3f,mapped:vec3f,identity:vec4u,sun:vec3f,includeLocal:bool,includeSun:bool)->GiCurrentLightingField{
 return gi_secondary_visible_lighting_frame(p,geometric,mapped,identity,sun,includeLocal,includeSun,visibleProjection.frame.x);
}
`;
