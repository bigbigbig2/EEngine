import { configureAuthoredIndependentClosure } from "../../engine/src/material/InternalAuthoredSourceGraph.ts";
import { lowerIndependentClosureGraph, type IndependentClosureSource, type SourceNodeSupplement } from "./source-closure-graph.ts";
import type { AppearanceGraph } from "../../engine/src/material/AppearanceGraph.ts";
import type { StandardMaterial } from "../../engine/src/material/StandardMaterial.ts";
import { Texture } from "../../engine/src/texture/Texture.ts";
import { ImageTextureSource } from "../../engine/src/assets/ImageTextureSource.ts";
import { configureAuthoredHeightMaterial,configureAuthoredDeltaGlass,type AuthoredHeightPlanes } from "../../engine/src/material/InternalAuthoredHeightMaterial.ts";

export interface SourceMaterialEnvelope {
  readonly material:string; readonly digest:string; readonly payload:string;
  readonly nodeSupplement?:{readonly payload:string;readonly digest:string};
  readonly closureTextureProducts?:readonly AuthoredHeightProduct[];
}
export interface SourceMaterialBinding {
  readonly schema:"eengine-source-material-product-v1";
  readonly releaseId:string; readonly sourceSha256:string; readonly materialId:string;
  readonly entries:readonly {sourceIndex:number; exportMaterial:string; productIndex:number; digest:string}[];
}
interface SourceImage { readonly asset:string;readonly sha256:string;readonly bytes:number;readonly encoding:string;readonly colorSpace:string;readonly size:readonly number[]; }
interface SourceProfile {
  readonly schema:"eengine-source-material-contract-v1";readonly material:string;readonly kind:string;
  readonly unresolved:readonly string[];
  readonly scalar?:{readonly color:readonly number[];readonly roughness:number;readonly ior:number;readonly transmission:number;readonly distribution:string};
  readonly height?:{readonly image:SourceImage;readonly strength:number;readonly distance:number;readonly filterWidth:number;readonly uvSet:number};
}
export interface AuthoredHeightProduct {
  readonly schema:"eengine-authored-height-product-v1"; readonly sourceSha256:string;readonly width:number;readonly height:number;
  readonly sourceEncodedColor?:true;readonly decodedRgbaSha256?:string;
  readonly channels:readonly {channel:number;directory:string;sha256:string;bytes:number;baseChannelSha256:string}[];
}
interface BoundSourceMaterial { readonly source:SourceProfile;readonly height?:AuthoredHeightPlanes;readonly closure?:AppearanceGraph; }
const hex=(bytes:ArrayBuffer)=>Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
async function sha(bytes:ArrayBuffer|Uint8Array<ArrayBuffer>) {return hex(await crypto.subtle.digest("SHA-256",bytes));}

/** Authenticate source truth AND actual published material slots before any
 * optional runtime source height image is fetched. Unsupported closures stay
 * explicit, with the untouched source graph payload for their later owner.
 */
export async function bindSourceMaterialProduct(
  contracts:readonly SourceMaterialEnvelope[], binding:SourceMaterialBinding,
  identity:{releaseId:string;sourceSha256:string;materialId:string}, products:readonly AuthoredHeightProduct[],
  assetBase:URL, signal:AbortSignal
):Promise<{materials:ReadonlyMap<number,BoundSourceMaterial>;close:()=>void}> {
  if(binding.schema!=="eengine-source-material-product-v1" || binding.releaseId!==identity.releaseId ||
      binding.sourceSha256!==identity.sourceSha256||binding.materialId!==identity.materialId||
      binding.entries.length!==contracts.length) throw new Error("Source material contract product identity mismatch");
  const byName=new Map(contracts.map(c=>[c.material,c]));
  if(byName.size!==contracts.length) throw new Error("Duplicate source material contract");
  const bound=new Map<number,BoundSourceMaterial>(), images=new Map<string,Promise<AuthoredHeightPlanes>>(), packedImages=new Map<string,Promise<Texture>>();
  const imageSources:ImageTextureSource[]=[];
  const close=()=>{for(const image of imageSources)image.close();imageSources.length=0;};
  const byImage=new Map(products.map(p=>[p.sourceSha256,p]));
  const openExactChannels=async (i:SourceImage,product:AuthoredHeightProduct|undefined,sourceColor=false):Promise<[ImageTextureSource,ImageTextureSource,ImageTextureSource]>=>{
      if(!product||product.schema!=="eengine-authored-height-product-v1"||
          product.sourceSha256!==i.sha256||product.width!==i.size[0]||product.height!==i.size[1]||product.channels.length!==3||
          (sourceColor&&(product.sourceEncodedColor!==true||! /^[a-f0-9]{64}$/.test(product.decodedRgbaSha256??"")||i.colorSpace!=="sRGB")))
        throw new Error("Missing qualified source exact RGB product");
      const opened:ImageTextureSource[]=[];
      try{
        for(let k=0;k<3;k++){
          const channel=product.channels[k]!;
          if(channel.channel!==k||!/^[a-f0-9]{64}$/.test(channel.sha256)||
            channel.directory!=="source-material-assets/height-"+i.sha256+"/"+["r","g","b"][k]+".eimg")
            throw new Error("Source exact channel identity mismatch");
          const raw=await ImageTextureSource.open(new URL(channel.directory,assetBase).href,channel.sha256,channel.bytes,signal);
          if(!raw.directory.planes.some(p=>p.semantic==="exact-r"&&p.target==="r8"))throw new Error("Source exact channel plane mismatch");
          if(raw.directory.width!==i.size[0]||raw.directory.height!==i.size[1])throw new Error("Source exact channel dimensions mismatch");
          opened.push(raw);
        }
        return opened as [ImageTextureSource,ImageTextureSource,ImageTextureSource];
      }catch(error){
        for(const raw of opened)raw.close();
        throw error;
      }
  };
  const openExactSource=async (i:SourceImage,product:AuthoredHeightProduct|undefined,sourceColor=false):Promise<AuthoredHeightPlanes>=>{
      const cacheKey=i.sha256;
      let pending=images.get(cacheKey);
      if(!pending){
        pending=(async()=>{
          const channels=await openExactChannels(i,product,sourceColor);
          const result:Texture[]=[];
          for(const raw of channels){
            imageSources.push(raw);
            const texture=Texture.fromImageSource(raw);texture.wrapS=1;texture.wrapT=1;
            result.push(texture);
          }
          return result as unknown as AuthoredHeightPlanes;
        })();images.set(cacheKey,pending);
      }
      return pending;
  };
  const openExactPackedColor=async (i:SourceImage,product:AuthoredHeightProduct|undefined):Promise<Texture>=>{
      const cacheKey=i.sha256;
      let pending=packedImages.get(cacheKey);
      if(!pending){
        pending=(async()=>{
          const channels=await openExactChannels(i,product,true);
          try{
            const packed=await ImageTextureSource.packExactRgb(channels,signal);
            imageSources.push(packed);
            const texture=Texture.fromImageSource(packed);texture.wrapS=1;texture.wrapT=1;
            return texture;
          }finally{
            for(const raw of channels)raw.close();
          }
        })();packedImages.set(cacheKey,pending);
      }
      return pending;
  };
  try{
  for(const e of binding.entries){
    if(!Number.isInteger(e.productIndex)||e.productIndex<0||bound.has(e.productIndex)) throw new Error("Source material product slot invalid");
    const c=byName.get(e.exportMaterial);
    if(!c||c.digest!==e.digest||!(/^[a-f0-9]{64}$/).test(c.digest)||await sha(new TextEncoder().encode(c.payload))!==c.digest)
      throw new Error("Source material payload digest mismatch");
    const source=JSON.parse(c.payload) as SourceProfile;
    if(source.schema!=="eengine-source-material-contract-v1"||source.material!==e.exportMaterial||!Array.isArray(source.unresolved))
      throw new Error("Source material graph identity mismatch");
    let height:AuthoredHeightPlanes|undefined;
    if(source.kind==="pure-glass"&&source.height){
      const h=source.height, i=h.image;
      if(h.filterWidth!==1||h.uvSet!==0||i.colorSpace!=="Non-Color"||i.encoding!=="image/png"||
          !Number.isFinite(h.strength)||h.strength<0||!Number.isFinite(h.distance)||
          !(/^[a-f0-9]{64}$/).test(i.sha256)||i.asset!=="source-material-assets/"+i.sha256+".png")
        throw new Error("Unqualified source height input");
      height=await openExactSource(i,byImage.get(i.sha256));
    }
    let nodeSupplement:SourceNodeSupplement|undefined;
    if(c.nodeSupplement){
      const supp=c.nodeSupplement;
      if(!/^[a-f0-9]{64}$/.test(supp.digest)||await sha(new TextEncoder().encode(supp.payload))!==supp.digest)throw new Error("Source supplemental node digest mismatch");
      nodeSupplement=JSON.parse(supp.payload) as SourceNodeSupplement;
      if(nodeSupplement.schema!=="eengine-source-node-supplement-v1"||nodeSupplement.material!==source.material||nodeSupplement.contractDigest!==c.digest||! /^[a-f0-9]{64}$/.test(nodeSupplement.blendSha256)||!nodeSupplement.nodeFields)throw new Error("Source supplemental node identity mismatch");
      if(nodeSupplement.nestedDisplacementCancellation&&(nodeSupplement.nestedDisplacementCancellation.algorithm!=="cycles-02f0899d78e3-overwritten-bump-offset"||nodeSupplement.nestedDisplacementCancellation.contractDigest!==c.digest||! /^[a-f0-9]{64}$/.test(nodeSupplement.nestedDisplacementCancellation.proofSha256)))throw new Error("Invalid source nested displacement cancellation identity");
      if(nodeSupplement.sourceLinearRgbToY&&(nodeSupplement.sourceLinearRgbToY.length!==3||nodeSupplement.sourceLinearRgbToY.some(v=>!Number.isFinite(v)||v<=0||v>1)||Math.abs(nodeSupplement.sourceLinearRgbToY.reduce((a,b)=>a+b,0)-1)>.00001))throw new Error("Invalid source linear luminance identity");
      if(nodeSupplement.geometryConstants&&(nodeSupplement.geometryConstants.sourceSha256!==binding.sourceSha256||! /^[a-f0-9]{64}$/.test(nodeSupplement.geometryConstants.proofSha256)||nodeSupplement.geometryConstants.allPrimitivesQualified!==true||!nodeSupplement.geometryConstants.colors||Object.values(nodeSupplement.geometryConstants.colors).some(v=>v.length!==3||v.some(x=>!Number.isFinite(x)||x<0||x>1))))throw new Error("Source geometry constant identity mismatch");
      if(nodeSupplement.geometryGenerated&&(nodeSupplement.geometryGenerated.sourceSha256!==binding.sourceSha256||! /^[a-f0-9]{64}$/.test(nodeSupplement.geometryGenerated.proofSha256)||nodeSupplement.geometryGenerated.allPrimitivesQualified!==true||nodeSupplement.geometryGenerated.size.length!==3||nodeSupplement.geometryGenerated.location.length!==3||nodeSupplement.geometryGenerated.size.some(v=>!Number.isFinite(v)||v<=0)||nodeSupplement.geometryGenerated.location.some(v=>!Number.isFinite(v))))throw new Error("Source generated position product identity mismatch");
      if(nodeSupplement.geometryUV&&(nodeSupplement.geometryUV.sourceSha256!==binding.sourceSha256||! /^[a-f0-9]{64}$/.test(nodeSupplement.geometryUV.proofSha256)||nodeSupplement.geometryUV.allPrimitivesQualified!==true))throw new Error("Source UV product identity mismatch");
      if(nodeSupplement.geometryColor&&(nodeSupplement.geometryColor.sourceSha256!==binding.sourceSha256||! /^[a-f0-9]{64}$/.test(nodeSupplement.geometryColor.proofSha256)||nodeSupplement.geometryColor.attribute!=="Col"||nodeSupplement.geometryColor.quantization!=="linear-unorm8"||nodeSupplement.geometryColor.allPrimitivesQualified!==true))throw new Error("Source geometry color product identity mismatch");
    }
    const independent=source as SourceProfile & IndependentClosureSource;
    const closureTextures=new Map<string,Texture>();
    if(c.closureTextureProducts?.length){
      const sourceImages=new Map((independent.sourceNodes??[]).flatMap(n=>n.image?[[n.image.sha256,n.image as SourceImage] as const]:[]));
      for(const product of c.closureTextureProducts){
        const image=sourceImages.get(product.sourceSha256);
        if(!image||closureTextures.has(product.sourceSha256)||! /^[a-f0-9]{64}$/.test(image.sha256))throw new Error("Unbound source closure texture product");
        closureTextures.set(product.sourceSha256,await openExactPackedColor(image,product));
      }
    }
    const closure=lowerIndependentClosureGraph(independent,nodeSupplement,closureTextures);
    bound.set(e.productIndex,{source,height,closure});
  }
  return {materials:bound,close};
  }catch(error){close();throw error;}
}
/** Verify the actually loaded material (not the source sidecar) before binding
 * the approved raw height to the primary glass path. No mutation of ordinary
 * assets and no claim of independent-closure/embedded ray transport equality.
 */
export function applySourceMaterialProduct(material:StandardMaterial, bound:BoundSourceMaterial):void {
  if(bound.closure) { configureAuthoredIndependentClosure(material,bound.closure); return; }
  if(bound.source.kind!=="pure-glass")return;
  const p=bound.source.scalar!;
  const near=(a:number,b:number)=>Math.abs(a-b)<=1e-6;
  if(!p||p.color.length!==3||!near(material.transmission_factor,p.transmission)||!near(material.roughness_factor,p.roughness)||
    !near(material.ior_factor,p.ior)||![material.diffuse_color.r,material.diffuse_color.g,material.diffuse_color.b].every((v,i)=>near(v,p.color[i]!)))
    throw new Error("Cooked source Glass scalar changed: "+bound.source.material);
  if(bound.height) {
    const h=bound.source.height!;
    configureAuthoredHeightMaterial(material,bound.height,h.strength,h.distance,h.filterWidth);
  }
  if(p.roughness===0&&p.transmission===1)configureAuthoredDeltaGlass(material);
}
