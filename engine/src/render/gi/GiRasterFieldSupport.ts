import type {GraphicsContext} from '../../gpu/GraphicsContext.js';
import type {GPUCommandContext} from '../../framegraph/GPUCommandContext.js';
import type {GiSceneMaterials} from './GiSceneMaterials.js';
import {GiGpuOwner} from './GiGpuOwner.js';
/** One current material/participation publication shared by GI screen and
 * reflection screen. The actual Native deferred product is the material
 * evaluation; the immutable source gates qualify which closure families can
 * consume the ordinary field. No second per-view radiance or material cache. */
export interface GiRasterFieldSupportResources{readonly buffer:GPUBuffer;readonly size:number;readonly commandId:number;readonly lease:number;readonly gbufFrameIndex:number}
export class GiRasterFieldSupport extends GiGpuOwner{
 readonly buffer:GPUBuffer;
 private source:GiSceneMaterials['lease']['sources']|null=null;
 constructor(graphics:GraphicsContext,readonly capacity:number){super(graphics.device,'GI and reflection current raster source support',(capacity+8)*4,graphics.resource_accounting);this.buffer=this.allocate('actual Native source eligibility',(capacity+8)*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST);}
 publish(command:GPUCommandContext,materials:GiSceneMaterials,lease:number,frame:number,wind:number,local:boolean,sun:boolean):GiRasterFieldSupportResources|null{
  const count=materials.lease.publication.materialSlotCount;
  if(!this.valid||!materials.lease.isCurrent(command)||!Number.isSafeInteger(count)||count<1||count>this.capacity||!Number.isFinite(wind)||wind<0||wind>16||lease===0)return null;
  const size=(count+8)*4,header=new Uint32Array(8);header[0]=count;new Float32Array(header.buffer)[1]=wind;header[2]=1|Number(local)*2|Number(sun)*4;header[3]=lease;header[4]=frame;
  command.writeBuffer(this.buffer,0,header.buffer,0,header.byteLength);
  const sources=materials.lease.sources;
  if(this.source!==sources){
   const words=new Uint32Array(count);
   for(const src of sources){const r=src.raster;if(!r||src.materialSlot>=count||src.forward||src.shadowOptics||r.alphaMask||r.alphaHash||r.wind||r.unlit||r.hasEmissiveTexture||!src.surfaceSummary||src.surfaceSummary.emissive.some(x=>x!==0)||r.extendedSlab1||r.extendedSlab2||src.mrt?.hasSlab2||r.fractionalF90Tail||r.independentSource||src.mrt?.foliageOptics)continue;const eon=r.constantEonByte??(r.extendedEon?null:0);if(eon===null||!Number.isInteger(eon)||eon<0||eon>255)continue;words[src.materialSlot]=eon+1;}
   command.writeBuffer(this.buffer,32,words.buffer,0,words.byteLength);this.source=sources;command.onAborted.addOne(()=>{if(this.source===sources)this.source=null;});
  }
  this.observe(command);return Object.freeze({buffer:this.buffer,size,commandId:command.id,lease,gbufFrameIndex:frame});
 }
}
