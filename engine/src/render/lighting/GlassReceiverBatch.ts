import type {GPUCommandContext} from "../../framegraph/GPUCommandContext.js";
import type {SecondaryTransportInput,SecondaryTransportEncoding,SecondaryTransportScratch} from "../gi/SecondaryTransport.js";

/** Actual pixel keys are x|y<<16, not transient ray lanes. Together with the
 * current command's view/domain and sample ordinal zero they are stable
 * through same-command continuation. No CPU count can substitute actualArgs. */
export interface GlassReceiverBatch {
 readonly domain:"glass";
 readonly command:GPUCommandContext;
 readonly commandId:number;
 readonly receiverPixelKeys:GPUBuffer;
 readonly receiverBase:number;
 readonly laneCapacity:number;
 readonly conservativeReceiverCount:number;
 readonly actualArgs:GPUBuffer;
 readonly frameParams:GPUBuffer;
 readonly primaryRays:GPUBuffer;
 readonly primaryHits:GPUBuffer;
 readonly primaryExactMaterials:GPUBuffer;
 readonly compactFacts:boolean;
 readonly compactMaterials:boolean;
 readonly extensionCounter:GPUBuffer|null;
 readonly primaryLegacyStatus:Readonly<{buffer:GPUBuffer;size:number}>;
 readonly primaryOrigins:GPUBuffer;
}
/** One actual borrowed primary work batch. The service may lower supplied
 * physical source facts, but not regenerate raster/material or retain these
 * borrowed buffers past consumption or the next batch. */
export type GlassReceiverBatchService=(batch:GlassReceiverBatch,primary:SecondaryTransportInput,scratch:SecondaryTransportScratch)=>SecondaryTransportEncoding;
export interface GlassReceiverBatchOutput {
 readonly batch:GlassReceiverBatch;
 readonly encoding:SecondaryTransportEncoding;
 readonly outgoing:GPUBuffer;
 readonly tailArgs:GPUBuffer;
 readonly outgoingSize:number;
}

/** Explicit single-owner state for an actual same-command borrowed service
 * frontier. No asynchronous readback or extra GPU buffer/lifetime introduced. */
export class GlassReceiverBatchLease {
 private borrowed:GlassReceiverBatch|null=null;
 private phase:"idle"|"produced"|"served"|"consuming"="idle";
 private readonly command:GPUCommandContext;
 constructor(command:GPUCommandContext){this.command=command;}
 requireIdle():void{
   if(this.command.closed||this.borrowed!==null||this.phase!=="idle")throw new Error("Glass previous receiver batch has not been consumed or command closed");
 }
 publish(batch:GlassReceiverBatch):GlassReceiverBatch{
   this.requireIdle();
   if(batch.command!==this.command||batch.commandId!==this.command.id||!Number.isSafeInteger(batch.receiverBase)||batch.receiverBase<0||
      !Number.isSafeInteger(batch.laneCapacity)||batch.laneCapacity<1||!Number.isSafeInteger(batch.conservativeReceiverCount)||batch.conservativeReceiverCount<0||
      batch.conservativeReceiverCount>batch.laneCapacity||batch.compactFacts!==batch.compactMaterials||
      (batch.compactFacts&&batch.extensionCounter===null))throw new Error("Glass receiver batch identity or capacity invalid");
   this.borrowed=batch;this.phase="produced";return batch;
 }
 beginService(batch:GlassReceiverBatch):void{
   if(this.command.closed||this.borrowed!==batch||this.phase!=="produced")throw new Error("Glass receiver batch service requires current unserved producer");
   this.phase="served";
 }
 beginConsume(batch:GlassReceiverBatch):void{
   if(this.command.closed||this.borrowed!==batch||this.phase!=="served")throw new Error("Glass receiver batch output does not own current serviced producer");
   this.phase="consuming";
 }
 finishConsume(batch:GlassReceiverBatch):void{
   if(this.command.closed||this.borrowed!==batch||this.phase!=="consuming")throw new Error("Glass receiver batch completion requires current consuming producer");
   this.borrowed=null;this.phase="idle";
 }
}
