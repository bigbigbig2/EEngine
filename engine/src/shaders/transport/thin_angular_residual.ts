import { INCIDENT_BRDF_CONSTANTS_WGSL } from "./incident_source_math.js";
import { LIGHTING_BRDF_TYPES_WGSL, OPENPBR_CLOSURE_MATH_WGSL } from "../lighting_brdf.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../gi/gi_dielectric_transport.js";
import { EXACT_OPTICAL_SECONDARY_WGSL,EXACT_OPTICAL_SURFACE_SPAWN_WGSL } from "./exact_optical_events.js";
import { THIN_OPTICAL_EVENT_WGSL } from "./optical_continuation.js";

/** One real directed residual at an actual thin optical hit, not a second
 * ordinary world solver. Existing compact optical ray/state scratch is
 * borrowed; ordinary opaque/MASK receivers emit nothing. The next true
 * endpoint consumes the same world field as every other actual source. */
export const THIN_ANGULAR_SEED_WGSL=/* wgsl */`
${EXACT_OPTICAL_SECONDARY_WGSL}
${INCIDENT_BRDF_CONSTANTS_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${OPENPBR_CLOSURE_MATH_WGSL}
${GI_DIELECTRIC_TRANSPORT_WGSL}
${EXACT_OPTICAL_SURFACE_SPAWN_WGSL}
${THIN_OPTICAL_EVENT_WGSL}
struct Carry {weight:vec4f,known:vec4f}
@group(0) @binding(0) var<uniform> p:vec4u; // source span first/count, admitted roots, frame seed
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read> li:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> nextRays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> carries:array<Carry>;
@group(0) @binding(7) var<storage,read_write> header:array<atomic<u32>,4>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let k=id.x;if k>=p.y||p.x+k>=p.z{return;}
 let h=hits[k];let m=materials[k];let ray=rays[k];
 // Native actual span is cleared before real production; padded lanes
 // have no actual material. Other optical families remain explicitly partial.
 if h.identity.x!=1u||m.energy.w!=1.0||bitcast<u32>(m.glossy.w)!=6u||p.y+k>=arrayLength(&materials){return;}
 let tail=materials[p.y+k];if tail.normal.z!=1.0{return;}
 let prior=li[k];let root=p.x+k;
 let event=eo_thin_event(ray,h,m,tail,1.0,root^p.w,prior.w==3.0,1.0e20);
 if event.weight.w==0.0{atomicAdd(&header[2],1u);return;}
 if event.weight.w==1.0{return;}
 let dst=atomicAdd(&header[0],1u);
 if dst>=min(p.z,min(arrayLength(&nextRays),arrayLength(&carries))){atomicAdd(&header[1],1u);return;}
 nextRays[dst]=event.ray;
 // Known source emission is not lost just because direct visibility failed.
 let hasPrior=(prior.w==1.0||prior.w==2.0||prior.w==3.0)&&eo_rgb(prior.rgb);
 carries[dst]=Carry(vec4f(event.weight.rgb,bitcast<f32>(root)),vec4f(select(m.emission.rgb,vec3f(0.0),hasPrior),0.0));
}
`;

/** Add the one actual sampled thin residual to the current angular result.
 * This is an iterative incident-field observation (partial higher orders),
 * not a claim that arbitrarily many specular interfaces were resolved. */
export const THIN_ANGULAR_FINISH_WGSL=/* wgsl */`
struct Carry {weight:vec4f,known:vec4f}
@group(0) @binding(0) var<uniform> p:vec4u; // continuation span first/count, world result base, actual dispatch word
@group(0) @binding(1) var<storage,read> received:array<vec4f>;
@group(0) @binding(2) var<storage,read> carries:array<Carry>;
@group(0) @binding(3) var<storage,read_write> work:array<u32>;
@group(0) @binding(4) var<storage,read> args:array<u32>;
fn valid_rgb(x:vec3f)->bool{return all(x>=vec3f(0.0))&&all(x<=vec3f(3.402823466e38));}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let k=id.x;if k>=min(p.y,args[p.w])||p.x+k>=arrayLength(&carries){return;}
 let c=carries[p.x+k];let root=bitcast<u32>(c.weight.w);
 if root>=work[0]{return;}
 let at=p.z+root*4u;if at+3u>=arrayLength(&work){return;}
 let original=bitcast<vec4f>(vec4u(work[at],work[at+1u],work[at+2u],work[at+3u]));
 let endpoint=received[k];var v=original.rgb+c.known.rgb;
 if (endpoint.w==1.0||endpoint.w==2.0)&&valid_rgb(endpoint.rgb){v+=c.weight.rgb*endpoint.rgb;}
 if !valid_rgb(v){return;}
 let result=bitcast<vec4u>(vec4f(v,2.0));
 work[at]=result.x;work[at+1u]=result.y;work[at+2u]=result.z;work[at+3u]=result.w;
}
`;
