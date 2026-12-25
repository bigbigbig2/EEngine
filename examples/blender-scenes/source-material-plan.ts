import type { StandardMaterial } from "../../engine/src/material/StandardMaterial.ts";
import { Texture } from "../../engine/src/texture/Texture.ts";
import { ImageTextureSource } from "../../engine/src/assets/ImageTextureSource.ts";
import { configureAuthoredHeightMaterial,type AuthoredHeightPlanes } from "../../engine/src/material/InternalAuthoredHeightMaterial.ts";

export interface SourceMaterialEnvelope {
  readonly material:string; readonly digest:string; readonly payload:string;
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
  readonly channels:readonly {channel:number;directory:string;sha256:string;bytes:number;baseChannelSha256:string}[];
}
interface BoundSourceMaterial { readonly source:SourceProfile;readonly height?:AuthoredHeightPlanes; }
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
  const bound=new Map<number,BoundSourceMaterial>(), images=new Map<string,Promise<AuthoredHeightPlanes>>();
  const imageSources:ImageTextureSource[]=[];
  const close=()=>{for(const image of imageSources)image.close();imageSources.length=0;};
  const byImage=new Map(products.map(p=>[p.sourceSha256,p]));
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
      let pending=images.get(i.sha256);
      if(!pending){
        pending=(async()=>{
          const product=byImage.get(i.sha256);
          if(!product||product.schema!=="eengine-authored-height-product-v1"||
            product.width!==i.size[0]||product.height!==i.size[1]||product.channels.length!==3)
            throw new Error("Missing source height exact RGB product");
          const result:Texture[]=[];
          for(let k=0;k<3;k++){
            const channel=product.channels[k]!;
            if(channel.channel!==k||!/^[a-f0-9]{64}$/.test(channel.sha256)||
              channel.directory!=="source-material-assets/height-"+i.sha256+"/"+["r","g","b"][k]+".eimg")
              throw new Error("Source height exact channel identity mismatch");
            const source=await ImageTextureSource.open(new URL(channel.directory,assetBase).href,channel.sha256,channel.bytes,signal);
            imageSources.push(source);
            const texture=Texture.fromImageSource(source);texture.wrapS=1;texture.wrapT=1;
            result.push(texture);
          }
          return result as unknown as AuthoredHeightPlanes;
        })();images.set(i.sha256,pending)
      }
      height=await pending;
    }
    bound.set(e.productIndex,{source,height});
  }
  return {materials:bound,close};
  }catch(error){close();throw error;}
}
/** Verify the actually loaded material (not the source sidecar) before binding
 * the approved raw height to the primary glass path. No mutation of ordinary
 * assets and no claim of independent-closure/embedded ray transport equality.
 */
export function applySourceMaterialProduct(material:StandardMaterial, bound:BoundSourceMaterial):void {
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
}
