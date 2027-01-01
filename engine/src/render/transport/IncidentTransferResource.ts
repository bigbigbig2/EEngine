import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { INCIDENT_HEMISPHERE_TRANSFER_BYTES,loadIncidentHemisphereTransferTexture } from "../../shaders/transport/incident_hemisphere_transfer.js";

/** The immutable BRDF transfer is one actual device product, shared by
 * visible and world receivers and all scenes. The last lease retires behind
 * the submitted actual users; no per-scene duplicates or runtime LUT pass. */
class TransferOwner extends GiGpuOwner{
 readonly view:GPUTextureView;
 constructor(device:GPUDevice,texture:GPUTexture,accounting?:ResourceAccounting){
  super(device,"Transport/Native direction transfer",INCIDENT_HEMISPHERE_TRANSFER_BYTES,accounting);
  this.view=texture.createView({dimension:"2d-array"});
  const handle=accounting?.created({kind:"texture",owner:"Transport/Native direction transfer",category:"resident",bytes:INCIDENT_HEMISPHERE_TRANSFER_BYTES,label:texture.label},texture);
  this.releases.push(()=>{texture.destroy();if(handle!==undefined)accounting!.destroyed(handle);});
 }
 override get byteLength():number{return INCIDENT_HEMISPHERE_TRANSFER_BYTES;}
}
type Shared={references:number;promise:Promise<TransferOwner>};
const sharedByDevice=new WeakMap<GPUDevice,Shared>();
export function acquireIncidentTransfer(device:GPUDevice,accounting?:ResourceAccounting){
 let shared=sharedByDevice.get(device);
 if(!shared){
  const promise=loadIncidentHemisphereTransferTexture(device).then(texture=>new TransferOwner(device,texture,accounting));
  shared={references:0,promise};sharedByDevice.set(device,shared);
 }
 const s=shared;s.references++;
 let released=false;
 return {promise:s.promise,release(){if(released)return;released=true;if(--s.references!==0)return;
  if(sharedByDevice.get(device)===s)sharedByDevice.delete(device);
  void s.promise.then(owner=>owner.retire(),()=>undefined);
 }};
}
