/** Private offline source height product. Each of the three source RGB8
 * channels is authored as an existing schema6 exact-r (R8) plane, without
 * VC/BC/normal-map substitution. The shader reconstructs source luma linearly.
 * Canonical mips use the existing pinned linear source resampler.
 */
import { createHash } from "node:crypto";
import { readFile,writeFile,mkdir,mkdtemp,rm } from "node:fs/promises";
import { join,resolve } from "node:path";
import { tmpdir } from "node:os";
import { decodeOfflineImageBase } from "../../../engine/tools/offline-image-canonical.mjs";
import { resampleOfflineMipChain } from "../../../engine/tools/offline-image-resample.mjs";
import { NATIVE_RESAMPLER_PATH } from "../../../engine/tools/native-tool-paths.mjs";
import { cookImageTexture } from "../../../engine/.test-dist/assets/codec/ImageTextureCook.js";
import { encodeCanonicalPng } from "../../../engine/.test-dist/assets/codec/ImageTextureImport.js";
import { writeImageTextureDirectory,readImageTextureDirectory } from "../../../engine/.test-dist/assets/ImageTextureProduct.js";
const hash=b=>createHash("sha256").update(b).digest("hex");
export async function cookAuthoredHeightProduct(root,image,resampler=NATIVE_RESAMPLER_PATH,sourceColorProof) {
  // Color graph leaves use the same exact encoded RGB8 planes. The authored
  // shader decodes sRGB only after interpolation (independently checked against Cycles).
  const isColor=sourceColorProof!==undefined;
  const ext=image.encoding==="image/png"?"png":image.encoding==="image/jpeg"?"jpg":null;
  if(!ext||(!isColor&&ext!=="png")||image.asset!=="source-material-assets/"+image.sha256+"."+ext||
      !/^[a-f0-9]{64}$/.test(image.sha256)||
      (isColor&&(image.colorSpace!=="sRGB"||!sourceColorProof.exact||sourceColorProof.image?.sha256!==image.sha256||
        sourceColorProof.alphaMode!=="STRAIGHT"||!/^[a-f0-9]{64}$/.test(sourceColorProof.rgbaSha256))))
    throw Error("Unqualified source exact RGB recipe");
  const raw=await readFile(resolve(root,image.asset));
  if(hash(raw)!==image.sha256||raw.length!==image.bytes)throw Error("Stale source height file");
  let base=await decodeOfflineImageBase({mimeType:image.encoding,options:{semantic:"data-rgb"}},raw);
  let sourceAlphaAssociation;
  if(isColor){
    if(hash(base.rgba)!==sourceColorProof.rgbaSha256)throw Error("Source exact RGBA bytes differ from Blender");
    if(base.rgba.some((v,i)=>(i&3)===3&&v!==255)){
      // Pinned Cycles ImageMetaData::conform_pixels and util_image_multiply_native
      // (Blender 02f0899d78e3): STRAIGHT byte image association floors RGB*A/255
      // before encoded interpolation. Color-only source graph has no UNASSOCIATE
      // flag. Publish those exact RGB planes; keep original RGBA identity.
      const p=sourceColorProof.colorOnlyAlphaAssociation;
      if(p?.policy!=="cycles-encoded-byte-associated-color-only"||!/^[a-f0-9]{64}$/.test(p.referenceSha256))
        throw Error("Unqualified nonopaque source color product");
      const rgba=new Uint8Array(base.rgba);
      for(let i=0;i<rgba.length;i+=4)for(let k=0;k<3;k++)rgba[i+k]=Math.floor(rgba[i+k]*rgba[i+3]/255);
      sourceAlphaAssociation={policy:p.policy,referenceSha256:p.referenceSha256,associatedRgbaSha256:hash(rgba),unchanged:hash(rgba)===hash(base.rgba)};
      base={...base,rgba};
    }
  }
  if(base.width!==image.size[0]||base.height!==image.size[1])throw Error("Source height dimensions changed");
  const output=resolve(root,"source-material-assets","height-"+image.sha256);
  await mkdir(output,{recursive:true});
  const scratch=await mkdtemp(join(tmpdir(),"ee-height-"));
  try{
    const binary=await readFile(resampler),manifest=JSON.parse(await readFile(resampler+".json","utf8"));
    if(hash(binary)!==manifest.binaryHash)throw Error("Unverified source height resampler");
    const mips=[base,...resampleOfflineMipChain(resampler,scratch,base,false,false)];
    const toolHash=hash(Buffer.concat([await readFile(new URL(import.meta.url)),binary]));
    const channels=[];
    for(let channel=0;channel<3;channel++){
      const inputs=mips.map(({width,height,rgba})=>{
        const out=new Uint8Array(rgba.length);
        for(let i=0;i<out.length;i+=4)out[i+3]=rgba[i+channel];
        return{width,height,rgba:out};
      });
      const put=async(id,bytes)=>{
        if(hash(bytes)!==id)throw Error("Height payload identity mismatch");
        await writeFile(join(output,id+".blob"),bytes);return id;
      };
      const result=await cookImageTexture({// The exact-r plane is sampled via linear-alpha. Keep A live in
        // the existing directory demand mask; RGB data is never consumed.
        semantic:"data-rgba",channelMask:8,inputs,exactCoverage:inputs,
        quality:"high",mode:"resident",mips:"provided",toolHash,addressU:"repeat",addressV:"repeat"},
        {imageCodec:"png",encodeAvif:encodeCanonicalPng,put});
      const directory={...result.directory,items:result.directory.items.map(x=>x.kind==="image"?{...x,codec:"png"}:x)};
      const bytes=writeImageTextureDirectory(directory);
      const verified=readImageTextureDirectory(bytes);
      const exact=verified.planes.findIndex(p=>p.semantic==="exact-r"&&p.target==="r8");
      if(exact<0)throw Error("Source height exact plane missing");
      const baseItems=verified.items.filter(x=>x.plane===exact&&x.mip===0);
      const sourceChannel=new Uint8Array(base.width*base.height);
      for(let i=0;i<sourceChannel.length;i++)sourceChannel[i]=base.rgba[i*4+channel];
      // The existing resident exact-r owner tiles large source mips at 512.
      // Reconstruct the actual published bytes and prove the entire source area
      // exactly once; never infer precision merely from the format label.
      const reconstructed=new Uint8Array(sourceChannel.length),covered=new Uint8Array(sourceChannel.length);
      for(const item of baseItems){
        const payload=await readFile(join(output,item.sha256+".blob"));
        if(item.codec!=="raw"||payload.length!==item.width*item.height||hash(payload)!==item.sha256||
           item.x+item.width>base.width||item.y+item.height>base.height)throw Error("Bad source height tile");
        for(let y=0;y<item.height;y++){
          const at=(item.y+y)*base.width+item.x;
          if(covered.subarray(at,at+item.width).some(Boolean))throw Error("Overlapping source height tiles");
          reconstructed.set(payload.subarray(y*item.width,(y+1)*item.width),at);
          covered.fill(1,at,at+item.width);
        }
      }
      if(covered.some(v=>v!==1)||hash(reconstructed)!==hash(sourceChannel))
        throw Error("Source height base plane does not preserve every source byte");
      const name=["r","g","b"][channel]+".eimg";
      await writeFile(join(output,name),bytes);
      channels.push({channel,directory:"source-material-assets/height-"+image.sha256+"/"+name,
        sha256:hash(bytes),bytes:bytes.length,baseChannelSha256:hash(sourceChannel)});
    }
    const receipt={schema:"eengine-authored-height-product-v1",sourceSha256:image.sha256,width:base.width,height:base.height,channels,toolHash,...(isColor?{sourceEncodedColor:true,decodedRgbaSha256:sourceColorProof.rgbaSha256,...(sourceAlphaAssociation?{sourceAlphaAssociation}:{})}: {})};
    await writeFile(join(output,"height-product.json"),JSON.stringify(receipt,null,2)+"\n");
    return receipt;
  } finally {
    if(!resolve(scratch).startsWith(resolve(tmpdir(),"ee-height-")))
      throw Error("Unexpected height scratch path");
    await rm(scratch,{recursive:true,force:true});
  }
}
