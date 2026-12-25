import { AppearanceGraphBuilder, snapshotAppearanceTexture, type AppearanceGraph, type AppearanceRef } from "../../engine/src/material/AppearanceGraph.ts";

import type { Texture } from "../../engine/src/texture/Texture.ts";
export type SourceClosureTexturePlanes=readonly [Texture,Texture,Texture];
export interface SourceSocket {
  readonly identifier: string;
  readonly value: unknown;
  readonly links: readonly (readonly [string,string])[];
}
export interface SourceNode {
  readonly name: string;
  readonly type: string;
  readonly inputs: readonly SourceSocket[];
  readonly distribution?: string;
  readonly extension?:string;
  readonly interpolation?:string;
  readonly projection?:string;
  readonly invert?:boolean;
  readonly image?:{readonly sha256:string;readonly colorSpace:string;readonly encoding:string;readonly bytes:number;readonly size:readonly number[];readonly asset:string};
  readonly colorRamp?:{readonly interpolation:string;readonly colorMode:string;readonly elements:readonly {readonly position:number;readonly color:readonly number[]}[]};
}
export interface SourceNodeSupplement { readonly schema:"eengine-source-node-supplement-v1"; readonly material:string; readonly contractDigest:string; readonly blendSha256:string; readonly nodeFields:Readonly<Record<string,Readonly<Record<string,unknown>>>>; readonly geometryUV?:{readonly sourceSha256:string;readonly proofSha256:string;readonly allPrimitivesQualified:true}; readonly geometryColor?:{readonly attribute:"Col";readonly sourceSha256:string;readonly proofSha256:string;readonly quantization:"linear-unorm8";readonly allPrimitivesQualified:true}; }
export interface IndependentClosureSource {
  readonly material: string;
  readonly kind: string;
  readonly factor?: number;
  readonly surfaceNode?: string;
  readonly lobes?: readonly { readonly slot: number; readonly node: string }[];
  readonly sourceNodes?: readonly SourceNode[];
  readonly displacementMethod?: string;
}
function requiredSocket(n: SourceNode, identifier: string): SourceSocket {
  const found = n.inputs.filter(i => i.identifier === identifier);
  if (found.length !== 1) throw new Error("Invalid source socket " + n.name + "." + identifier);
  return found[0]!;
}
function constantSocket(n: SourceNode, identifier: string): unknown {
  const socket = requiredSocket(n, identifier);
  if (socket.links.length !== 0) throw new Error("Linked source socket " + n.name + "." + identifier);
  return socket.value;
}
function scalar(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(Math.fround(v))) throw new Error("Nonfinite authored scalar");
  return v;
}
function vector(v: unknown, length: number): readonly number[] {
  if (!Array.isArray(v) || v.length !== length) throw new Error("Invalid authored vector");
  return v.map(scalar);
}
function zeroVec(v: unknown): boolean { return vector(v,3).every(a=>a===0); }

/** Returns an exact source contract, or undefined for an explicitly unsupported graph.
 * At present only the independent, isotropic Diffuse+Anisotropic/Glossy source model
 * is represented. No fallback substitutes a linked source's default socket. */
export function lowerIndependentClosureGraph(source: IndependentClosureSource, extra?: SourceNodeSupplement, textures?:ReadonlyMap<string,SourceClosureTexturePlanes>): AppearanceGraph | undefined {
  if (source.kind !== "independent-closure-mix") return undefined;
  if (!source.sourceNodes || !source.lobes || source.lobes.length !== 2 || source.lobes[0]?.slot !== 1 || source.lobes[1]?.slot !== 2)
    throw new Error("Malformed independent source closure " + source.material);
  const byName = new Map(source.sourceNodes.map(n=>[n.name,n]));
  if(byName.size!==source.sourceNodes.length) throw new Error("Duplicate source node");
  const d=byName.get(source.lobes[0].node), g=byName.get(source.lobes[1].node), mix=byName.get(source.surfaceNode ?? "");
  if(!d||!g||!mix||mix.type!=="ShaderNodeMixShader"||d.type!=="ShaderNodeBsdfDiffuse"||g.type!=="ShaderNodeBsdfAnisotropic")
    return undefined;
  const f=scalar(source.factor);
  if (f<0 || f>1 || constantSocket(mix,"Fac")!==f) return undefined;
  const a=requiredSocket(mix,"Shader"), b=requiredSocket(mix,"Shader_001");
  if(a.links.length!==1||b.links.length!==1||a.links[0]![0]!==d.name||b.links[0]![0]!==g.name||a.links[0]![1]!=="BSDF"||b.links[0]![1]!=="BSDF")
    throw new Error("Source mix closure edges differ");
  if (constantSocket(d,"Roughness")!==0 || constantSocket(g,"Anisotropy")!==0 || constantSocket(g,"Rotation")!==0 ||
      !zeroVec(constantSocket(g,"Tangent")) || (g.distribution !== "GGX" && g.distribution !== "BECKMANN")) return undefined;

  const rough=scalar(constantSocket(g,"Roughness"));
  if(rough<0||rough>1) return undefined;
  // A connected displacement expression cannot be silently treated as no bump.
  if(source.sourceNodes.some(n=>n.type==="ShaderNodeOutputMaterial" && n.inputs.some(i => i.identifier==="Displacement" && i.links.length))) return undefined;
  const builder=new AppearanceGraphBuilder();
  const colorMemo=new Map<string,AppearanceRef>();
  const resolving=new Set<string>();
  const op=(name:"add"|"subtract"|"multiply"|"divide"|"min"|"max"|"mix"|"clamp"|"source-srgb",...refs:AppearanceRef[])=>builder.operation(name,...refs);
  const constantColor=(v:unknown):AppearanceRef=> {
    const rgba=vector(v,4);
    if(rgba.slice(0,3).some(x=>x<0))throw new Error("Negative source closure RGB");
    return builder.constant(rgba.slice(0,3));
  };
  const readColor=(n:SourceNode,id:string):AppearanceRef|undefined=>{
    const socket=requiredSocket(n,id);
    if(!socket.links.length)return constantColor(socket.value);
    if(socket.links.length!==1)return undefined;
    const [name,output]=socket.links[0]!;
    return readLinked(name,output);
  };
  let uv0:AppearanceRef|undefined;
  const sourceUv=(n:SourceNode):AppearanceRef|undefined=>{
    if(!extra?.geometryUV?.allPrimitivesQualified)return undefined;
    const v=requiredSocket(n,"Vector");
    if(v.links.length){
      if(v.links.length!==1||v.links[0]![1]!=="UV"||byName.get(v.links[0]![0])?.type!=="ShaderNodeTexCoord")return undefined;
    }
    return uv0??=builder.input("uv0",2,"surface",undefined,"uv0");
  };
  const luma=(color:AppearanceRef):AppearanceRef=>{
    const terms=[.2126,.7152,.0722].map((v,i)=>op("multiply",builder.swizzle(color,[i]),builder.constant(v)));
    return op("add",op("add",terms[0]!,terms[1]!),terms[2]!);
  };
  const scalarInput=(n:SourceNode,id:string):AppearanceRef|undefined=>{
    const input=requiredSocket(n,id);
    if(!input.links.length)return builder.constant(scalar(input.value));
    if(input.links.length!==1)return undefined;
    const [name,out]=input.links[0]!;
    // Only color-to-float conversion on known RGB outputs is admitted here.
    if(out!=="Color"&&out!=="Result_Color")return undefined;
    const color=readLinked(name,out);return color===undefined?undefined:luma(color);
  };
  const readLinked=(name:string,output:string):AppearanceRef|undefined=>{
    const key=name+":"+output;
    const prior=colorMemo.get(key);if(prior!==undefined)return prior;
    if(resolving.has(key))throw new Error("Cyclic authored source graph");
    const n=byName.get(name);if(!n)return undefined;
    const attrs=extra?.nodeFields[name];
    let result:AppearanceRef|undefined;
    resolving.add(key);
    try{
      if(n.type==="ShaderNodeRGB"&&output==="Color"){
        const defaults=attrs?.outputDefaults as Readonly<Record<string,unknown>>|undefined;
        if(defaults)result=constantColor(defaults.Color);
      }else if(n.type==="ShaderNodeAttribute"&&output==="Color"){
        if(attrs?.attribute_name==="Col"&&attrs.attribute_type==="GEOMETRY"&&extra?.geometryColor?.attribute==="Col"&&
           extra.geometryColor.allPrimitivesQualified&&extra.geometryColor.quantization==="linear-unorm8"){
          result=builder.input("vertexColor",3,"geometry",{low:0,high:1});
        }
      }else if(n.type==="ShaderNodeTexImage"&&output==="Color"){
        if(n.extension!=="REPEAT"||n.interpolation!=="Linear"||n.projection!=="FLAT"||n.image?.colorSpace!=="sRGB")return undefined;
        const planes=textures?.get(n.image.sha256);const uv=sourceUv(n);if(!planes||uv===undefined)return undefined;
        if(planes.length!==3)return undefined;
        const samples=planes.map(t=>builder.swizzle(builder.texture(snapshotAppearanceTexture(t,"linear-alpha",[0,0],[1,1],0,{low:0,high:1},[0,0,0,0]),uv),[3]));
        result=op("source-srgb",builder.combine(...samples));
      }else if(n.type==="ShaderNodeValToRGB"&&output==="Color"){
        const r=n.colorRamp;
        // The actual admitted source ramps have two linear RGB stops.
        if(!r||r.interpolation!=="LINEAR"||r.colorMode!=="RGB"||r.elements.length!==2)return undefined;
        const [a,b]=r.elements,span=scalar(b!.position)-scalar(a!.position);
        if(!(span>0))return undefined;
        const f=scalarInput(n,"Fac");if(f===undefined)return undefined;
        const t=op("clamp",op("divide",op("subtract",f,builder.constant(a!.position)),builder.constant(span)),builder.constant(0),builder.constant(1));
        result=op("mix",constantColor(a!.color),constantColor(b!.color),t);
      }else if(n.type==="ShaderNodeRGBCurve"&&output==="Color"){
        const curve=attrs?.curveTable as {min:number;max:number;extrapolate:boolean;table:readonly (readonly number[])[]}|undefined;
        const mapping=attrs?.curveMapping as {tone:string;blackLevel:readonly number[];whiteLevel:readonly number[]}|undefined;
        if(!curve||!mapping||mapping.tone!=="STANDARD"||mapping.blackLevel.some(v=>v!==0)||mapping.whiteLevel.some(v=>v!==1)||
            !(curve.max>curve.min)||curve.table.length!==257||curve.table.some(row=>row.length!==3||row.some(v=>!Number.isFinite(v)||Math.fround(v)!==v)))return undefined;
        const color=readColor(n,"Color"),factor=scalar(constantSocket(n,"Fac"));
        if(color===undefined||factor<0||factor>1)return undefined;
        const transformed=builder.combine(...[0,1,2].map(ch=>builder.sourceCurve(builder.swizzle(color,[ch]),{
          min:curve.min,max:curve.max,extrapolate:curve.extrapolate,values:curve.table.map(row=>row[ch]!)})));
        result=factor===1?transformed:op("mix",color,transformed,builder.constant(factor));
      }else if(n.type==="ShaderNodeInvert"&&output==="Color"){
        const col=readColor(n,"Color"),f=scalarInput(n,"Fac");if(col===undefined||f===undefined)return undefined;
        result=op("mix",col,op("subtract",builder.constant(1),col),f);
      }else if(n.type==="ShaderNodeMix"&&output==="Result_Color"){
        if(attrs?.data_type!=="RGBA"||attrs.factor_mode!=="UNIFORM"||attrs.clamp_result!==false||attrs.clamp_factor!==true)return undefined;
        const f=requiredSocket(n,"Factor_Float");if(f.links.length)return undefined;
        const factor=builder.constant(Math.min(1,Math.max(0,scalar(f.value))));
        const a=readColor(n,"A_Color"),b=readColor(n,"B_Color");if(a===undefined||b===undefined)return undefined;
        let combined:AppearanceRef;
        switch(attrs.blend_type){
          case "MIX":combined=b;break;
          case "MULTIPLY":combined=op("multiply",a,b);break;
          case "LIGHTEN":combined=op("max",a,b);break;
          case "OVERLAY":{
            // Per-channel Blender MixRGB overlay. Two continuous affine pieces meet at a=0.5.
            const h=builder.constant(.5),two=builder.constant(2),one=builder.constant(1),zero=builder.constant(0);
            combined=op("add",op("multiply",two,op("multiply",op("min",a,h),b)),
              op("multiply",two,op("multiply",op("max",op("subtract",a,h),zero),op("subtract",one,b))));
            break;
          }
          default:return undefined;
        }
        result=op("mix",a,combined,factor);
      }
      if(result!==undefined)colorMemo.set(key,result);
      return result;
    }finally{resolving.delete(key);}
  };
  const diffuseColor=readColor(d,"Color"),glossyColor=readColor(g,"Color");
  if(diffuseColor===undefined||glossyColor===undefined)return undefined;
  builder.output("_eeClosureDiffuse",op("multiply",diffuseColor,builder.constant(1-f)));
  builder.output("_eeClosureGlossy",op("multiply",glossyColor,builder.constant(f)));
  const appendHeight=(n:SourceNode,kind:"Diffuse"|"Glossy"):boolean=>{
    const normal=requiredSocket(n,"Normal");
    if(!normal.links.length)return zeroVec(normal.value);
    if(normal.links.length!==1||normal.links[0]![1]!=="Normal")return false;
    const bump=byName.get(normal.links[0]![0]);if(bump?.type!=="ShaderNodeBump"||typeof bump.invert!=="boolean")return false;
    if(requiredSocket(bump,"Normal").links.length||!zeroVec(constantSocket(bump,"Normal"))||
       constantSocket(bump,"Filter Width")!==1)return false;
    const strength=scalar(constantSocket(bump,"Strength")),distance=scalar(constantSocket(bump,"Distance"));
    if(strength<0||strength>1||distance<0)return false;
    const height=scalarInput(bump,"Height");if(height===undefined)return false;
    builder.output("_eeClosure"+kind+"Height",height);
    builder.output("_eeClosure"+kind+"Strength",builder.constant(strength));
    builder.output("_eeClosure"+kind+"Distance",builder.constant(bump.invert?-distance:distance));
    return true;
  };
  if(!appendHeight(d,"Diffuse")||!appendHeight(g,"Glossy"))return undefined;
  builder.output("_eeClosureRoughness",builder.constant(rough));
  builder.output("_eeClosureDistribution",builder.constant(g.distribution==="GGX"?1:2));
  return builder.build();
}
