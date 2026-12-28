import type {ResourceId} from "../../framegraph/ResourceHandle.js";
import type {CurrentPrimaryDirectInputs} from "../lighting/OpaqueDeferredLightingPass.js";

type SharedDirectSource=Omit<CurrentPrimaryDirectInputs,"visibilityKey"|"instances"|"ordinals"|"fogParameters">;
type SceneSource=Pick<CurrentPrimaryDirectInputs,"ordinals">;

/** Keep graph declarations and the dynamic get() in one binding. The early
 * optical source pass owns this product when present; a GI-only frame owns it
 * in final deferred resolve. The other resolve must not fetch its resources. */
export function nativeSceneDirectGraphBinding(visibilityKey:ResourceId,instances:ResourceId,fogParameters?:ResourceId){
 return {
   declare(pass:{read(id:ResourceId):unknown},ownsSource:boolean):void{
     if(!ownsSource)return;
     pass.read(visibilityKey);pass.read(instances);if(fogParameters!==undefined)pass.read(fogParameters);
   },
   resolve(resources:{get(id:ResourceId):unknown},ownsSource:boolean,shared:SharedDirectSource|null|undefined,source:SceneSource|null|undefined):CurrentPrimaryDirectInputs|undefined{
     if(!ownsSource||!shared||!source)return undefined;
     const value=resources.get(visibilityKey) as GPUTexture&{gpu_texture?:GPUTexture};
     return {...shared,...source,visibilityKey:value.gpu_texture??value,instances:resources.get(instances) as GPUBuffer,fogParameters:fogParameters!==undefined?resources.get(fogParameters) as GPUBuffer:null};
   }
 };
}
