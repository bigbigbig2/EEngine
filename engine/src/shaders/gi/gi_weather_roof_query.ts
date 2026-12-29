import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {SURFACE_WEATHER_UNIFORM_STRUCT_WGSL,PRECIPITATION_OCCLUSION_PACKED_WORDS} from "../atmosphere/precipitation.js";
/** Very rare true weather-map misses, using already paid birth geometry and the existing exact ray owner. */
export const GI_WEATHER_ROOF_REQUEST_WGSL=/*wgsl*/`
${GI_SCENE_RAY_WGSL}
${SURFACE_WEATHER_UNIFORM_STRUCT_WGSL}
@group(0) @binding(0) var<storage,read> birthRays:array<GiSceneRay>;
@group(0) @binding(1) var<storage,read> birthHits:array<GiSceneHit>;
@group(0) @binding(2) var<storage,read> birthCount:array<u32>;
@group(0) @binding(3) var<uniform> weather:SurfaceWeatherUniform;
@group(0) @binding(4) var<storage,read> precipitation:array<u32>;
@group(0) @binding(5) var<storage,read_write> rays:array<GiSceneRay>;
@group(0) @binding(6) var<storage,read_write> map:array<u32>;
@group(0) @binding(7) var<storage,read_write> args:array<atomic<u32>>;
@group(0) @binding(8) var<storage,read_write> roof:array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=birthCount[8u]||i>=arrayLength(&birthRays)||i>=arrayLength(&birthHits)||i>=arrayLength(&roof){return;}
 roof[i]=-1.0;
 if all(weather.params.xyz<=vec3f(.0001)){return;}
 let h=birthHits[i];if h.identity.x!=1u||(h.identity.w&${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u)!=0u{return;}
 let r=birthRays[i];let p=r.originNear.xyz+r.directionFar.xyz*h.surface.x;
 if !all(abs(p)<vec3f(1e25)){return;}
 let uv=(p.xz-weather.occlusion_origin_span.xz)*weather.occlusion_origin_span.w+vec2f(.5);
 if weather.occlusion_depth_and_time.z>.5&&arrayLength(&precipitation)>=${PRECIPITATION_OCCLUSION_PACKED_WORDS}u&&max(abs(uv.x-.5),abs(uv.y-.5))<.48{return;}
 let lane=atomicAdd(&args[3],1u);if lane>=arrayLength(&rays)||lane>=arrayLength(&map){return;}
 map[lane]=i;rays[lane]=GiSceneRay(vec4f(p+vec3f(0,.24,0),.004),vec4f(0,1,0,3.402823466e38),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
 atomicMax(&args[0],(lane+32u)/32u);atomicMax(&args[4],(lane+64u)/64u);atomicMax(&args[7],lane+1u);
}`;
export const GI_WEATHER_ROOF_SCATTER_WGSL=/*wgsl*/`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(1) var<storage,read> map:array<u32>;
@group(0) @binding(2) var<storage,read> args:array<u32>;
@group(0) @binding(3) var<storage,read_write> roof:array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 let j=id.x;if j>=args[3]||j>=arrayLength(&hits)||j>=arrayLength(&map){return;}
 let i=map[j];if i>=arrayLength(&roof){return;}
 let kind=hits[j].identity.x;
 // Only actual final complete geometry miss is exposure. Unknown is never sky.
 roof[i]=select(select(-1.0,0.0,kind==1u),1.0,kind==0u);
}`;
