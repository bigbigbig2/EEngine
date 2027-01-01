import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_OFFSETS as O, GPU_INSTANCE_RECORD_STRIDE as STRIDE } from "../gpu/GpuInstanceAbi.js";
import type { GpuScene } from "../gpu/GpuScene.js";
import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { VirtualGeometryResidency } from "../gpu/VirtualGeometryResidency.js";
import { hasAuthoredDeltaGlass } from "../material/InternalAuthoredHeightMaterial.js";
import { materialOpticalMedium } from "../material/StandardMaterial.js";
import type { GiSceneGeneration } from "./gi/GiSceneLease.js";

export interface WorldVolumeRequest {
  readonly key: string;
  readonly serial: number;
  readonly ordinalCount: number;
  readonly sources: readonly {readonly ordinal:number; readonly product:VirtualGeometryResidency; readonly reference:number}[];
}

/** The actual current source records and authored medium declaration determine
 * which instances need solid topology. Thin interfaces do not request it. */
export function requestWorldVolumes(scene:GpuScene,runtime:GpuRenderWorldRuntime,generation:GiSceneGeneration):WorldVolumeRequest|null {
  if(runtime.refractiveInstanceCount===0)return null;
  const source=generation.source;
  const records=scene.geometryTraversalRecords(runtime.instanceHandle);
  if(records.byteLength<source.count*STRIDE)return null;
  const products=new Map(generation.products.map(product=>[product.productTableSlot,product]));
  const sources:WorldVolumeRequest["sources"][number][]=[];
  const denied=F.GeometryPending|F.AlphaTested|F.WindAnimated|F.ForceImpostor|F.HasImpostor|F.ImpostorProxyFollower;
  for(let ordinal=0;ordinal<source.count;ordinal++){
    const flags=source.instanceFlags[ordinal]!;
    if((flags&(F.Active|F.VirtualGeometry|F.Transparent))!==(F.Active|F.VirtualGeometry|F.Transparent)||(flags&denied)!==0)continue;
    const slot=records.getUint32(ordinal*STRIDE+O.material_handle,true),material=runtime.materials[slot];
    if(!material||!Number.isFinite(material.transmission_factor)||material.transmission_factor<=0)continue;
    const delta=hasAuthoredDeltaGlass(material.appearance_definition);
    if(!delta&&!(materialOpticalMedium(material).thicknessFactor>0))continue;
    const product=products.get(source.geometryKeys[ordinal*3]!);
    const reference=source.geometryKeys[ordinal*3+2]!;
    if(!product||!product.publicationActive||product.productGeneration!==source.geometryKeys[ordinal*3+1]!)continue;
    sources.push({ordinal,product,reference});
  }
  if(sources.length===0)return null;
  const key=generation.serial+":"+sources.map(s=>s.ordinal+"/"+s.product.productTableSlot+"/"+s.product.productGeneration+"/"+s.reference).join(",");
  return {key,serial:generation.serial,ordinalCount:source.count,sources};
}

/** Immutable packed table: one header row per current ordinal, and a unique
 * payload per actual Product asset (never per instance/material). An absent
 * row is Unknown. Single-component assets need no per-primitive payload. */
export async function buildWorldVolumeWords(request:WorldVolumeRequest):Promise<Uint32Array>{
  const unique=new Map<string,{offset:number;count:number}>();
  const headerWords=4+request.ordinalCount*4;
  const headers=new Uint32Array(headerWords);
  const payloads:Uint32Array[]=[];
  let cursor=headerWords;
  headers.set([request.serial,request.ordinalCount,0,0]);
  for(const source of request.sources){
    const product=source.product;
    const key=product.productTableSlot+"/"+product.productGeneration+"/"+source.reference;
    let address=unique.get(key);
    if(address===undefined){
      const topology=await product.readSolidTopology(source.reference);
      address={offset:0,count:0};
      if(topology!==null&&topology.componentCount>0){
        if(topology.componentCount===1)address={offset:0xffffffff,count:topology.components.length};
        else{
          address={offset:cursor,count:topology.components.length};
          payloads.push(topology.components);
          cursor+=topology.components.length;
        }
      }
      unique.set(key,address);
    }
    headers.set([product.productTableSlot,product.productGeneration,address.offset,address.count],4+source.ordinal*4);
  }
  const result=new Uint32Array(cursor);
  headers[2]=cursor;
  result.set(headers);
  let dst=headerWords;
  for(const payload of payloads){result.set(payload,dst);dst+=payload.length;}
  return result;
}
