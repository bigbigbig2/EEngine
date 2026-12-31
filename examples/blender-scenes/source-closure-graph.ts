import { AppearanceGraphBuilder, snapshotAppearanceTexture, type AppearanceGraph, type AppearanceRef } from "../../engine/src/material/AppearanceGraph.ts";

import type { Texture } from "../../engine/src/texture/Texture.ts";
export type SourceClosureTexturePlanes=Texture|readonly [Texture,Texture,Texture];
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
  readonly operation?:string;
  readonly space?:string;
  readonly extension?:string;
  readonly interpolation?:string;
  readonly projection?:string;
  readonly invert?:boolean;
  readonly image?:{readonly sha256:string;readonly colorSpace:string;readonly encoding:string;readonly bytes:number;readonly size:readonly number[];readonly asset:string};
  readonly colorRamp?:{readonly interpolation:string;readonly colorMode:string;readonly elements:readonly {readonly position:number;readonly color:readonly number[]}[]};
}
export interface SourceNodeSupplement { readonly schema:"eengine-source-node-supplement-v1"; readonly material:string; readonly contractDigest:string; readonly blendSha256:string; readonly nodeFields:Readonly<Record<string,Readonly<Record<string,unknown>>>>; readonly sourceLinearRgbToY?:readonly number[]; readonly nestedDisplacementCancellation?:{readonly algorithm:"cycles-02f0899d78e3-overwritten-bump-offset";readonly contractDigest:string;readonly proofSha256:string}; readonly geometryConstants?:{readonly sourceSha256:string;readonly proofSha256:string;readonly colors:Readonly<Record<string,readonly number[]>>;readonly allPrimitivesQualified:true}; readonly geometryGenerated?:{readonly sourceSha256:string;readonly proofSha256:string;readonly location:readonly number[];readonly size:readonly number[];readonly allPrimitivesQualified:true}; readonly geometryUV?:{readonly sourceSha256:string;readonly proofSha256:string;readonly allPrimitivesQualified:true}; readonly geometryColor?:{readonly attribute:"Col";readonly sourceSha256:string;readonly proofSha256:string;readonly quantization:"linear-unorm8";readonly allPrimitivesQualified:true}; }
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
  // The authored MaterialOutput BUMP-only OBJECT displacement is a separate
  // global source normal, not a legacy baked normal or the explicit Bump node.
  const displacementInput=source.sourceNodes.filter(n=>n.type==="ShaderNodeOutputMaterial").flatMap(n=>n.inputs.filter(i=>i.identifier==="Displacement"&&i.links.length));
  let displacement:SourceNode|undefined;
  if(displacementInput.length){
    if(source.displacementMethod!=="BUMP"||displacementInput.length!==1||displacementInput[0]!.links.length!==1||displacementInput[0]!.links[0]![1]!=="Displacement")return undefined;
    displacement=byName.get(displacementInput[0]!.links[0]![0]);
    if(displacement?.type!=="ShaderNodeDisplacement"||displacement.space!=="OBJECT"||requiredSocket(displacement,"Normal").links.length||!zeroVec(constantSocket(displacement,"Normal")))return undefined;
    // Pinned Cycles simplify() refines nested Bump C/X/Y before
    // bump_from_displacement() copies its whole dependency graph and assigns
    // every copied node the same outer bump mode. The three inner samples
    // collapse to identical values within each outer leg; its unlinked base
    // Geometry.Normal has no derivative. The global displacement gradient is
    // zero in this exact structural case, independently verified on the
    // actual source normal output, not a generic ignored displacement rule.
    const dn=requiredSocket(d,"Normal"),gn=requiredSocket(g,"Normal");
    if(dn.links.length||gn.links.length){
      const q=extra?.nestedDisplacementCancellation;
      if(q?.algorithm!=="cycles-02f0899d78e3-overwritten-bump-offset"||q.contractDigest!==extra?.contractDigest||
        dn.links.length!==1||gn.links.length!==1||dn.links[0]![0]!==gn.links[0]![0]||dn.links[0]![1]!=="Normal"||gn.links[0]![1]!=="Normal")return undefined;
      const bump=byName.get(dn.links[0]![0]),height=requiredSocket(displacement,"Height");
      const mul=height.links.length===1&&height.links[0]![1]==="Value"?byName.get(height.links[0]![0]):undefined;
      if(bump?.type!=="ShaderNodeBump"||requiredSocket(bump,"Normal").links.length||!zeroVec(constantSocket(bump,"Normal"))||
        mul?.type!=="ShaderNodeMath"||mul.operation!=="MULTIPLY"||extra?.nodeFields[mul.name]?.use_clamp!==false)return undefined;
      const v=requiredSocket(mul,"Value"),w=requiredSocket(mul,"Value_001");
      if(v.links.length!==1||v.links[0]![0]!==bump.name||v.links[0]![1]!=="Normal"||w.links.length!==0)return undefined;
      displacement=undefined;
    }
  }
  const builder=new AppearanceGraphBuilder();
  const colorMemo=new Map<string,AppearanceRef>();
  const resolving=new Set<string>();
  const op=(name:"add"|"subtract"|"multiply"|"divide"|"min"|"max"|"mix"|"clamp"|"source-srgb"|"sin"|"source-noise-fbm"|"source-saturation",...refs:AppearanceRef[])=>builder.operation(name,...refs);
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
  let uv0:AppearanceRef|undefined,sourceUV:AppearanceRef|undefined,generated:AppearanceRef|undefined;
  const getUV=()=>extra?.geometryUV?.allPrimitivesQualified?(uv0??=builder.input("uv0",2,"surface",undefined,"uv0")):undefined;
  const blenderUV=()=>{
    const uv=getUV();if(uv===undefined)return undefined;
    return sourceUV??=builder.combine(builder.swizzle(uv,[0]),op("subtract",builder.constant(1),builder.swizzle(uv,[1])),builder.constant(0));
  };
  const getGenerated=()=>{
    const qualifier=extra?.geometryGenerated;if(!qualifier?.allPrimitivesQualified)return undefined;
    if(generated!==undefined)return generated;
    const location=vector(qualifier.location,3),size=vector(qualifier.size,3);
    if(size.some(v=>v<=0))return undefined;
    const local=builder.input("_eeSourceObjectPosition",3,"geometry");
    // Engine source positions already use the authenticated glTF Y-up transform.
    const blender=builder.combine(builder.swizzle(local,[0]),op("multiply",builder.swizzle(local,[2]),builder.constant(-1)),builder.swizzle(local,[1]));
    // Pinned Cycles mesh_texture_space: source scale=.5/size, source loc=loc*scale-.5.
    const scale=size.map(v=>Math.fround(.5/v)),loc=location.map((v,i)=>Math.fround(Math.fround(v*scale[i]!)-.5));
    generated=op("subtract",op("multiply",blender,builder.constant(scale)),builder.constant(loc));
    return generated;
  };
  const coordsMemo=new Map<string,AppearanceRef>();
  const readCoords=(name:string,output:string):AppearanceRef|undefined=>{
    const key=name+":"+output;const cached=coordsMemo.get(key);if(cached!==undefined)return cached;
    const n=byName.get(name);if(!n)return undefined;
    let result:AppearanceRef|undefined;
    if(n.type==="ShaderNodeTexCoord"){
      if(output==="UV")result=blenderUV();
      else if(output==="Generated")result=getGenerated();
    }else if(n.type==="ShaderNodeMapping"&&output==="Vector"){
      const input=requiredSocket(n,"Vector");if(input.links.length!==1)return undefined;
      const v=readCoords(input.links[0]![0],input.links[0]![1]);if(v===undefined)return undefined;
      const type=extra?.nodeFields[name]?.vector_type,location=vector(constantSocket(n,"Location"),3),scale=vector(constantSocket(n,"Scale"),3),rot=vector(constantSocket(n,"Rotation"),3);
      if(rot[0]!==0||rot[1]!==0||scale.some(v=>v===0)||(type!=="POINT"&&type!=="TEXTURE"))return undefined;
      const zRotate=(v:AppearanceRef,angle:number)=>{
        if(angle===0)return v;
        const x=builder.swizzle(v,[0]),y=builder.swizzle(v,[1]),c=builder.constant(Math.cos(angle)),s=builder.constant(Math.sin(angle));
        return builder.combine(op("subtract",op("multiply",x,c),op("multiply",y,s)),op("add",op("multiply",x,s),op("multiply",y,c)),builder.swizzle(v,[2]));
      };
      result=type==="POINT"?op("add",zRotate(op("multiply",v,builder.constant(scale)),rot[2]!),builder.constant(location)):
        op("divide",zRotate(op("subtract",v,builder.constant(location)),-rot[2]!),builder.constant(scale));
    }
    if(result!==undefined)coordsMemo.set(key,result);return result;
  };
  const textureCoords=(n:SourceNode):AppearanceRef|undefined=>{
    const v=requiredSocket(n,"Vector");
    if(!v.links.length||v.links.length===1&&v.links[0]![1]==="UV"&&byName.get(v.links[0]![0])?.type==="ShaderNodeTexCoord")return getUV();
    if(v.links.length!==1)return undefined;
    const xyz=readCoords(v.links[0]![0],v.links[0]![1]);if(xyz===undefined)return undefined;
    return builder.combine(builder.swizzle(xyz,[0]),op("subtract",builder.constant(1),builder.swizzle(xyz,[1])));
  };
  const proceduralCoords=(n:SourceNode):AppearanceRef|undefined=>{
    const v=requiredSocket(n,"Vector");if(!v.links.length)return getGenerated();
    if(v.links.length!==1)return undefined;
    return readCoords(v.links[0]![0],v.links[0]![1]);
  };
  const luma=(color:AppearanceRef):AppearanceRef=>{
    // Pinned Linear Rec.709 source OCIO inverse XYZ matrix luminance row.
    const coefficients=extra?.sourceLinearRgbToY??[.21263912320137024,.7151691913604736,.07219276577234268];
    const terms=vector(coefficients,3).map((v,i)=>op("multiply",builder.swizzle(color,[i]),builder.constant(v)));
    return op("add",op("add",terms[0]!,terms[1]!),terms[2]!);
  };
  const scalarInput=(n:SourceNode,id:string):AppearanceRef|undefined=>{
    const input=requiredSocket(n,id);
    if(!input.links.length)return builder.constant(scalar(input.value));
    if(input.links.length!==1)return undefined;
    const [name,out]=input.links[0]!;
    const value=readLinked(name,out);if(value===undefined)return undefined;
    if(out==="Color"||out==="Result_Color")return luma(value);
    if(out==="Fac"||out==="Value"||out==="Result_Float")return value;
    return undefined;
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
        }else if(attrs?.attribute_type==="GEOMETRY"&&typeof attrs.attribute_name==="string"&&extra?.geometryConstants?.allPrimitivesQualified){
          const v=extra.geometryConstants.colors[attrs.attribute_name];
          if(v)result=builder.constant(vector(v,3));
        }
      }else if(n.type==="ShaderNodeTexImage"&&output==="Color"){
        if(n.extension!=="REPEAT"||n.interpolation!=="Linear"||n.projection!=="FLAT"||n.image?.colorSpace!=="sRGB")return undefined;
        const planes=textures?.get(n.image.sha256);const uv=textureCoords(n);if(!planes||uv===undefined)return undefined;
        if(Array.isArray(planes)){
          if(planes.length!==3)return undefined;
          const samples=planes.map(t=>builder.swizzle(builder.texture(snapshotAppearanceTexture(t,"linear-alpha",[0,0],[1,1],0,{low:0,high:1},[0,0,0,0]),uv),[3]));
          result=op("source-srgb",builder.combine(...samples));
        }else{
          const sampled=builder.texture(snapshotAppearanceTexture(planes as Texture,"linear-rgb",[0,0],[1,1],0,{low:0,high:1},[0,0,0,1]),uv);
          result=op("source-srgb",builder.swizzle(sampled,[0,1,2]));
        }
      }else if(n.type==="ShaderNodeValToRGB"&&output==="Color"){
        const r=n.colorRamp;
        // The actual admitted source ramps have two linear RGB stops.
        if(!r||r.interpolation!=="LINEAR"||r.colorMode!=="RGB"||r.elements.length!==2)return undefined;
        const [a,b]=r.elements,span=scalar(b!.position)-scalar(a!.position);
        if(!(span>0))return undefined;
        const f=scalarInput(n,"Fac");if(f===undefined)return undefined;
        const t=op("clamp",op("divide",op("subtract",f,builder.constant(a!.position)),builder.constant(span)),builder.constant(0),builder.constant(1));
        result=op("mix",constantColor(a!.color),constantColor(b!.color),t);
      }else if(n.type==="ShaderNodeTexNoise"&&(output==="Color"||output==="Fac")){
        if(attrs?.noise_dimensions!=="3D"||attrs.noise_type!=="FBM"||attrs.normalize!==true||constantSocket(n,"Distortion")!==0)return undefined;
        const coord=proceduralCoords(n);if(coord===undefined)return undefined;
        const detail=scalar(constantSocket(n,"Detail")),rough=scalar(constantSocket(n,"Roughness")),lac=scalar(constantSocket(n,"Lacunarity")),scale=scalar(constantSocket(n,"Scale"));
        if(!Number.isInteger(detail)||detail<0||detail>15||rough<0||rough>1||lac<=0)return undefined;
        const noise=(ch:number)=>op("source-noise-fbm",builder.swizzle(coord,[0]),builder.swizzle(coord,[1]),builder.swizzle(coord,[2]),builder.constant(scale),builder.constant(detail),builder.constant(rough),builder.constant(lac),builder.constant(ch));
        result=output==="Fac"?noise(0):builder.combine(noise(0),noise(1),noise(2));
      }else if(n.type==="ShaderNodeTexWave"&&(output==="Color"||output==="Fac")){
        if(attrs?.wave_type!=="BANDS"||attrs.bands_direction!=="DIAGONAL"||attrs.wave_profile!=="SIN"||constantSocket(n,"Distortion")!==0)return undefined;
        const coord=proceduralCoords(n);if(coord===undefined)return undefined;
        const scaled=op("multiply",op("add",op("multiply",coord,builder.constant(scalar(constantSocket(n,"Scale")))),builder.constant(.000001)),builder.constant(.999999));
        const sum=op("add",op("add",builder.swizzle(scaled,[0]),builder.swizzle(scaled,[1])),builder.swizzle(scaled,[2]));
        const p=op("add",op("multiply",sum,builder.constant(10)),builder.constant(scalar(constantSocket(n,"Phase Offset"))));
        const wave=op("add",builder.constant(.5),op("multiply",builder.constant(.5),op("sin",op("subtract",p,builder.constant(Math.PI/2)))));
        result=output==="Color"?builder.combine(wave,wave,wave):wave;
      }else if(n.type==="ShaderNodeMath"&&output==="Value"){
        if(n.operation!=="MULTIPLY"||attrs?.use_clamp!==false)return undefined;
        const a=scalarInput(n,"Value"),b=scalarInput(n,"Value_001");if(a===undefined||b===undefined)return undefined;
        result=op("multiply",a,b);
      }else if(n.type==="ShaderNodeHueSaturation"&&output==="Color"){
        if(constantSocket(n,"Hue")!==.5||constantSocket(n,"Value")!==1||constantSocket(n,"Fac")!==1)return undefined;
        const color=readColor(n,"Color"),sat=scalar(constantSocket(n,"Saturation"));
        if(color===undefined||sat<0)return undefined;
        result=builder.combine(...[0,1,2].map(ch=>op("source-saturation",builder.swizzle(color,[0]),builder.swizzle(color,[1]),builder.swizzle(color,[2]),builder.constant(sat),builder.constant(ch))));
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
        const f=scalarInput(n,"Factor_Float");if(f===undefined)return undefined;
        const factor=op("clamp",f,builder.constant(0),builder.constant(1));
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
  if(displacement){
    const h=scalarInput(displacement,"Height");if(h===undefined)return undefined;
    const mid=scalar(constantSocket(displacement,"Midlevel")),scale=scalar(constantSocket(displacement,"Scale"));
    const height=op("multiply",op("subtract",h,builder.constant(mid)),builder.constant(scale));
    for(const kind of ["Diffuse","Glossy"]){
      builder.output("_eeClosure"+kind+"Height",height);
      builder.output("_eeClosure"+kind+"Strength",builder.constant(1));
      builder.output("_eeClosure"+kind+"Distance",builder.constant(1));
    }
    builder.output("_eeClosureObjectDisplacement",builder.constant(1));
  }else if(!appendHeight(d,"Diffuse")||!appendHeight(g,"Glossy"))return undefined;
  builder.output("_eeClosureRoughness",builder.constant(rough));
  builder.output("_eeClosureDistribution",builder.constant(g.distribution==="GGX"?1:2));
  return builder.build();
}
