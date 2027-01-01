import {classifySecondaryOpticalSource} from "../render/gi/SecondaryMediumBounds.js";
import {captureAmortizationOff} from "../devtools/CaptureOverrides.js";
import { giSecondaryOpticsWords } from "../shaders/gi/gi_secondary_dielectric.js";
import { RAY_MATERIAL_INPUT_NAMES } from "../shaders/native/native_ray_material_context.js";
import { PipelineCompilationQueue, type CompilationScope } from "./PipelineCompilationQueue.js";
import { sameAlphaHash } from "../material/AlphaHash.js";
import { nativeTransparencyDescriptor } from "../shaders/native/native_transparency.js";
import { sourceIndependentNeedsInstanceScale } from "../shaders/native/authored_source_closure.js";
import type { AmbientOcclusionConsumer } from "../render/ao/AmbientOcclusionSettings.js";
import type { VsmFilterMode } from "./GpuVsmFilterAbi.js";
import type { SssrProfile } from "../render/reflections/SssrAbi.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { appearanceCoatIsAbsent,appearanceFieldEquals } from "../material/AppearanceGraphCompiler.js";
import { evaluateAppearanceOperation } from "../material/AppearanceGraph.js";
import { standardAppearanceParameters } from "../material/AppearanceRuntimeInputs.js";
import {
  computeBeerLambertSigmaA,
  isMaterialWindAnimated,
  materialOpticalMedium,
  type StandardMaterial,
  type TransparencyOrder
} from "../material/StandardMaterial.js";
import { observeNativeMaterial } from "../material/NativeMaterialMutation.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";
import { compileCanonicalMaterial, materialCoverageMode, type CanonicalTextureSample } from "../material/CanonicalMaterial.js";
import { NATIVE_MATERIAL_HASHED_ALPHA_FLAG, NATIVE_MATERIAL_WIND_FLAG, NATIVE_MATERIAL_CONSTANT_EON_FLAG } from "./NativePublicationAbi.js";
import {
  lowerNativeMaterial,
  nativeMaterialDynamicInputs,
  nativeMaterialParameters
} from "../shaders/native/native_material.js";
import {
  canUseMicroVisAttr,
  nativeSurfaceMaterialGraph,
  nativeSurfaceBindingGroups,
  nativeSurfacePublicationDescriptors,
  type NativeSurfaceShaderProfile,
  type NativeSurfaceCostSlice
} from "../shaders/native/native_surface.js";
import { prepareNativePacketPipelines } from "./NativePacketPipelines.js";
import { activeGeometryBankCount } from "./GeometryProductBytePool.js";
import type { NativeSurfaceRoute } from "../render/surface/NativeSurface.js";
import type { Texture } from "../texture/Texture.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import {
  GpuNativeMaterialPublication,
  packNativeLightingRecord,
  sameNativeLightingRecord,
  type NativeMaterialPublicationSource
} from "./GpuNativeMaterialPublication.js";
import {
  createNativeMaterialBindings,
  createNativeCoverageBindings,
  nativeMaterialCoverageProgram,
  type NativeMaterialBindings
} from "./NativeMaterialBindings.js";
import {
  buildUberStandardSceneProfile,
  createUberStandardCoverageBindings,
  createUberStandardMaterialBindings,
  hasPaddedResidentBcSample,
  isUberStandardMaterial,
  uberStandardCoverageRequiredBanks,
  uberStandardHasResidentShadingSample,
  uberStandardMaterialTier,
  uberStandardMaterialUvCount,
  uberStandardRequiredBanks,
  uberStandardUsesVirtualTextures,
  uberExactSecondarySamplesQualified,
  uberExactSecondaryNeutralSource,
  type UberStandardSceneProfile,
  type UberStandardTier
} from "./UberStandardMaterialBindings.js";
import {decodeGpuTextureRef,GPU_TEXTURE_REF_ROUTING} from "./GpuTextureRefAbi.js";
import { NativeMaterialProducts } from "./NativeMaterialProducts.js";
import { giResolveHitMaterialBindings } from "../render/gi/GiHitMaterial.js";
import { GI_MATERIAL_UNRESOLVED_REASON } from "../shaders/gi/gi_scene_material.js";
import type { TextureBindingSet, TextureQueryLease } from "./TextureResidency.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import {
  nativeMaterialRequiredBanks,
  nativeMaterialVirtualTextures,
  planNativeMaterialPhysicalBanks,
  type NativeMaterialPhysicalBankProfile
} from "./NativeMaterialPhysicalBanks.js";

let captureGiCoverageRouteCensus=false;
/** Cold publication diagnostics only; ordinary frames allocate no census. */
export function setGiCoverageRouteCensusCapture(enabled:boolean):void{captureGiCoverageRouteCensus=enabled;}
function sameGiCoverageBinding(a:NativeMaterialBindings,b:NativeMaterialBindings):boolean{
 return a.program.key===b.program.key&&a.program.source===b.program.source&&a.entries.length===b.entries.length&&
   a.entries.every((entry,i)=>entry.binding===b.entries[i]!.binding&&entry.resource===b.entries[i]!.resource);
}
export interface NativeSceneMaterialSource {
  readonly materialSlot: number;
  readonly material: StandardMaterial;
  readonly textureBindingSetId: number;
  readonly graph: CompiledAppearanceGraph;
  readonly textureRefs: ReadonlyMap<Texture, number>;
}

/** One proof over the actual immutable publication values; missing fields use
 * the renderer's neutral value rather than forcing extended closure resources.
 * Dynamic/texture roots without a decisive range remain conservatively admitted.
 */
export function nativeDeferredClosureDemand(source:Pick<NativeSceneMaterialSource,"graph"|"material">) {
  const {graph,material}=source;
  const independent=graph.outputs._eeClosureDistribution!==undefined;
  if(independent) return {independent,eon:false,emissive:false,coat:false,trans:false,film:false,slab1:true,slab2:false,fractionalF90:false};
  const standard=standardAppearanceParameters(material);
  const values=new Map<number,number|undefined>();
  const known=(ref:number):number|undefined=>{
    if(values.has(ref))return values.get(ref);
    const x=graph.instructions[ref]!;
    let v:number|undefined;
    if(x.kind==="constant")v=x.value;
    else if(x.kind==="parameter")v=material.appearance_inputs.get(x.parameter!)?.[x.channel??0]??standard.get(x.parameter!)??x.value;
    else if(x.range!==undefined&&x.range.low===x.range.high)v=x.range.low;
    else if(x.kind==="operation"){
      const args=x.args.map(known);
      if(args.every(a=>a!==undefined))v=evaluateAppearanceOperation(x.op!,args as number[],x.sourceCurve);
      else if(x.op==="multiply"&&args.some(a=>a===0)&&x.args.every(a=>{const r=graph.instructions[a]!.range;return values.get(a)!==undefined||(r!==undefined&&Number.isFinite(r.low)&&Number.isFinite(r.high));}))v=0;
    }
    values.set(ref,v);return v;
  };
  const anyAbove=(key:string,threshold:number)=>graph.outputs[key]?.some(ref=>{
    const v=known(ref);return v!==undefined?v>Math.fround(threshold):(graph.instructions[ref]!.range?.high??Infinity)>Math.fround(threshold);
  })??false;
  const anyBelow=(key:string,threshold:number,neutral:number)=>graph.outputs[key]?.some(ref=>{
    const v=known(ref);return v!==undefined?v<Math.fround(threshold):(graph.instructions[ref]!.range?.low??-Infinity)<Math.fround(threshold);
  })??neutral<threshold;
  const emissive=anyAbove("emissive",1e-6), coat=anyAbove("coatWeight",0), trans=anyAbove("translucencyWeight",0);
  const eon=anyAbove("diffuseRoughness",.002), film=anyAbove("thinFilmWeight",.002)&&anyAbove("thinFilmThicknessNm",.5);
  // Match the narrower default film Slab1 codec (weight=1, IOR=1.3).
  const filmSlab2=film&&(anyBelow("thinFilmWeight",.995,0)||anyBelow("thinFilmIor",1.29001,1.3)||anyAbove("thinFilmIor",1.30999));
  const slab2=trans||anyBelow("f82Tint",.995,1)||anyAbove("anisotropyStrength",.002)||anyAbove("fuzzWeight",.002)||filmSlab2;
  const specRef=graph.outputs.specularWeight?.[0],metalRef=graph.outputs.metallic?.[0];
  const sw=specRef===undefined?1:known(specRef),m=metalRef===undefined?0:known(metalRef);
  const fractionalF90=!(sw!==undefined&&sw>=1)&&!(m!==undefined&&m>=1)&&!(sw!==undefined&&m!==undefined&&sw<=0&&m<=0);
  return {independent,eon,emissive,coat,trans,film,slab1:emissive||coat||trans||film||slab2||fractionalF90,slab2,fractionalF90};
}

/** Actual unsliced physical graph qualification of the existing ordinary source field.
 * Its compact material contains no directional extended lobe, EON, film or fuzz.
 * Frozen publication values, not scene occupancy, determine exact source debt. */
export function nativeDirectionalFieldSource(source:Pick<NativeSceneMaterialSource,"graph"|"material">):boolean{
  const {graph,material}=source;const standard=standardAppearanceParameters(material);
  const parameter=(name:string,channel:number)=>material.appearance_inputs.get(name)?.[channel]??standard.get(name);
  return ["coatWeight","anisotropyStrength","thinFilmWeight","fuzzWeight","translucencyWeight","transmission","diffuseRoughness"].some(name=>!appearanceFieldEquals(graph,name,[0],parameter))||
    !appearanceFieldEquals(graph,"f82Tint",[1,1,1],parameter);
}

/** EON is a base closure, not an extended material family. Only the actual
 * graph's diffuse roughness may require a directional response. High-order
 * lobes, independent closures, actual height/dynamic products and fractional
 * F90 remain exact source work. Textured EON is sampled by Native at source
 * birth and evaluated directionally from the one current incident field. */
export function nativeEonFieldSource(source:Pick<NativeSceneMaterialSource,"graph"|"material">):boolean{
 const {graph,material}=source;const standard=standardAppearanceParameters(material);
 const parameter=(name:string,channel:number)=>material.appearance_inputs.get(name)?.[channel]??standard.get(name);
 if(materialCoverageMode(material)==="transparent"||appearanceFieldEquals(graph,"diffuseRoughness",[0],parameter)||graph.outputs._eeClosureDistribution!==undefined||
    graph.outputs._eeAuthoredHeight!==undefined||graph.outputs._eeClosureDiffuseHeight!==undefined||graph.outputs._eeClosureGlossyHeight!==undefined||
    graph.productReads?.some(r=>r.field.constant===undefined))return false;
 // A view/time/nonlocal-dependent graph cannot publish one persistent
 // source material. Only live base-closure inputs count; unused declared
 // graph inputs never poison an otherwise ordinary material.
 const pending=["baseColor","metallic","roughness","normalTS","normalTSValidity","ior","specularWeight","specularColor","occlusion","diffuseRoughness","emissive"].flatMap(k=>Array.from(graph.outputs[k]??[]));
 const seen=new Set<number>();
 while(pending.length){const i=pending.pop()!;if(seen.has(i))continue;seen.add(i);const node=graph.instructions[i]!;
   if(node.kind==="input"){const v=graph.inputs.find(x=>x.name===node.input);
     if(v&&(v.domain==="view"||v.domain==="dynamic"||v.domain==="nonlocal"||["cameraPosition","viewDirection","viewPosition","viewNormal",...RAY_MATERIAL_INPUT_NAMES].includes(v.name)))return false;}
   pending.push(...node.args);
 }
 return ["coatWeight","anisotropyStrength","thinFilmWeight","fuzzWeight","translucencyWeight","transmission"].every(name=>appearanceFieldEquals(graph,name,[0],parameter))&&
   appearanceFieldEquals(graph,"f82Tint",[1,1,1],parameter);
}

/** Exact direct constant/parameter EON byte; no inferred operation-range proof.
 * The actual scalar upload is f32. WGSL round uses nearest-even at halfway.
 * Undefined deliberately sends EON-bearing materials to compute Vis shading.
 */
export function nativeConstantEonByte(source:Pick<NativeSceneMaterialSource,"graph"|"material">):number|undefined {
  const refs=source.graph.outputs.diffuseRoughness;
  if (!refs || refs.length!==1) return refs===undefined?0:undefined;
  const x=source.graph.instructions[refs[0]!]!;
  let value:number|undefined;
  if(x.kind==="constant") value=x.value;
  else if(x.kind==="parameter") value=source.material.appearance_inputs.get(x.parameter!)?.[x.channel??0]??
      standardAppearanceParameters(source.material).get(x.parameter!)??x.value;
  if(value===undefined || !Number.isFinite(value)) return undefined;
  const f=Math.max(0,Math.min(1,Math.fround(value)));
  if(f<=Math.fround(.002))return 0;
  const v=Math.fround(f*255), lo=Math.floor(v), frac=v-lo;
  return frac===.5?lo+(lo&1):Math.round(v);
}

/** Exact constant-parameter extended closure packer for Zero-UAV `ConstExtFastMrt` (`RT3_AUX` `r32uint`).
 *  Returns an 8-word (`2 x vec4u`) template `[Slab1_template, Slab2_template]` matching `deferred_pack_mrt`
 *  bit-for-bit iff EVERY extended closure output is a compile-time constant/parameter and `coatNormalTS`
 *  is neutral `[0, 0, 1]`; otherwise `undefined`. */
export function nativeConstantExtendedClosure(
  source: Pick<NativeSceneMaterialSource, "graph" | "material">
): readonly [number, number, number, number, number, number, number, number] | undefined {
  const { graph, material } = source;
  if (graph.outputs._eeClosureDistribution !== undefined) return undefined;
  const standard = standardAppearanceParameters(material);
  const cache = new Map<number, number | undefined>();
  const evalConst = (ref: number): number | undefined => {
    if (cache.has(ref)) return cache.get(ref);
    const x = graph.instructions[ref]!;
    let v: number | undefined;
    if (x.kind === "constant") v = x.value;
    else if (x.kind === "parameter") {
      v = material.appearance_inputs.get(x.parameter!)?.[x.channel ?? 0] ?? standard.get(x.parameter!) ?? x.value;
    } else if (x.range !== undefined && x.range.low === x.range.high) {
      v = x.range.low;
    } else if (x.kind === "operation") {
      const args = x.args.map(evalConst);
      if (args.every((a) => a !== undefined)) {
        v = evaluateAppearanceOperation(x.op!, args as number[], x.sourceCurve);
      } else if (
        x.op === "multiply" &&
        args.some((a) => a === 0) &&
        x.args.every((a) => {
          const r = graph.instructions[a]!.range;
          return cache.get(a) !== undefined || (r !== undefined && Number.isFinite(r.low) && Number.isFinite(r.high));
        })
      ) {
        v = 0;
      }
    }
    if (v !== undefined && !Number.isFinite(v)) v = undefined;
    cache.set(ref, v);
    return v;
  };
  const readScalar = (key: string, fallback: number): number | undefined => {
    const refs = graph.outputs[key];
    if (!refs || refs.length === 0) return fallback;
    return evalConst(refs[0]!);
  };
  const readVec3 = (key: string, fallback: readonly [number, number, number]): readonly [number, number, number] | undefined => {
    const refs = graph.outputs[key];
    if (!refs || refs.length === 0) return fallback;
    if (refs.length === 1) {
      const v = evalConst(refs[0]!);
      return v === undefined ? undefined : [v, v, v];
    }
    const r = evalConst(refs[0]!);
    const g = evalConst(refs[1]!);
    const b = evalConst(refs[2]!);
    return r === undefined || g === undefined || b === undefined ? undefined : [r, g, b];
  };
  const normalTS = readVec3("normalTS", [0, 0, 1]);
  const hasBaseNormal = !(
    normalTS !== undefined &&
    Math.abs(normalTS[0]) <= 1e-5 &&
    Math.abs(normalTS[1]) <= 1e-5 &&
    Math.abs(normalTS[2] - 1) <= 1e-5
  );
  const emissive = readVec3("emissive", [0, 0, 0]);
  const coatWeight = readScalar("coatWeight", 0);
  const transWeight = readScalar("translucencyWeight", 0);
  const tfWeight = readScalar("thinFilmWeight", 0);
  const tfThicknessNm = readScalar("thinFilmThicknessNm", 0);
  const f82Tint = readVec3("f82Tint", [1, 1, 1]);
  const anisoStrength = readScalar("anisotropyStrength", 0);
  const fuzzWeight = readScalar("fuzzWeight", 0);
  if (
    emissive === undefined ||
    coatWeight === undefined ||
    transWeight === undefined ||
    tfWeight === undefined ||
    tfThicknessNm === undefined ||
    f82Tint === undefined ||
    anisoStrength === undefined ||
    fuzzWeight === undefined
  ) {
    return undefined;
  }
  const hasCoatCheck = Math.max(0, Math.min(1, Math.fround(coatWeight))) > 0;
  let coatIor: number | undefined = 1.5;
  let coatTint: readonly [number, number, number] | undefined = [1, 1, 1];
  let coatDarkening: number | undefined = 1.0;
  if (hasCoatCheck) {
    const coatNormalTS = readVec3("coatNormalTS", [0, 0, 1]);
    if (
      coatNormalTS === undefined ||
      Math.abs(coatNormalTS[0]) > 1e-5 ||
      Math.abs(coatNormalTS[1]) > 1e-5 ||
      Math.abs(coatNormalTS[2] - 1) > 1e-5
    ) {
      return undefined;
    }
    coatIor = readScalar("coatIor", 1.5);
    coatTint = readVec3("coatTint", [1, 1, 1]);
    coatDarkening = readScalar("coatDarkening", 1.0);
    if (coatIor === undefined || coatTint === undefined || coatDarkening === undefined) {
      return undefined;
    }
  }
  const hasTransCheck = Math.max(0, Math.min(1, Math.fround(transWeight))) > 0;
  let transColor: readonly [number, number, number] | undefined = [0, 0, 0];
  let subThickness: number | undefined = 0.35;
  let subPower: number | undefined = 12.0;
  if (hasTransCheck) {
    transColor = readVec3("translucencyColor", [0, 0, 0]);
    subThickness = readScalar("subsurfaceThickness", 0.35);
    subPower = readScalar("subsurfacePower", 12.0);
    if (transColor === undefined || subThickness === undefined || subPower === undefined) {
      return undefined;
    }
  }
  const hasThinFilmCheck =
    Math.max(0, Math.min(1, Math.fround(tfWeight))) > 0.002 &&
    Math.max(0, Math.min(1200, Math.fround(tfThicknessNm))) > 0.5;
  let tfIor: number | undefined = 1.3;
  if (hasThinFilmCheck) {
    tfIor = readScalar("thinFilmIor", 1.3);
    if (tfIor === undefined) {
      return undefined;
    }
  }
  const hasFuzzCheck = Math.max(0, Math.min(1, Math.fround(fuzzWeight))) > 0.002;
  let fuzzRoughness: number | undefined = 0.5;
  let fuzzColor: readonly [number, number, number] | undefined = [1, 1, 1];
  if (hasFuzzCheck) {
    fuzzRoughness = readScalar("fuzzRoughness", 0.5);
    fuzzColor = readVec3("fuzzColor", [1, 1, 1]);
    if (fuzzRoughness === undefined || fuzzColor === undefined) {
      return undefined;
    }
  }
  const cl01 = (v: number): number => Math.max(0, Math.min(1, Math.fround(v)));
  const roundEvenU8 = (x: number): number => {
    const v = Math.fround(cl01(x) * 255);
    const lo = Math.floor(v);
    const frac = v - lo;
    return (frac === 0.5 ? lo + (lo & 1) : Math.round(v)) & 255;
  };
  const pack4u8 = (a: number, b: number, c: number, d: number): number =>
    (roundEvenU8(a) | (roundEvenU8(b) << 8) | (roundEvenU8(c) << 16) | (roundEvenU8(d) << 24)) >>> 0;
  const pack565 = (rgb: readonly [number, number, number]): number => {
    const r = Math.round(cl01(rgb[0]) * 31) & 31;
    const g = Math.round(cl01(rgb[1]) * 63) & 63;
    const b = Math.round(cl01(rgb[2]) * 31) & 31;
    return (r | (g << 5) | (b << 11)) >>> 0;
  };
  const pack9e5 = (rgb: readonly [number, number, number]): number => {
    const r = Math.max(0, Math.min(65408, Math.fround(rgb[0])));
    const g = Math.max(0, Math.min(65408, Math.fround(rgb[1])));
    const b = Math.max(0, Math.min(65408, Math.fround(rgb[2])));
    const maxC = Math.max(r, g, b);
    if (!(maxC > 1e-7)) return 0;
    let expFinal = Math.max(0, Math.min(31, Math.floor(Math.log2(maxC)) + 16));
    let invScale = Math.pow(2, 24 - expFinal);
    if (maxC * invScale >= 511.5 && expFinal < 31) {
      expFinal += 1;
      invScale *= 0.5;
    }
    const rm = Math.min(511, Math.floor(r * invScale + 0.5));
    const gm = Math.min(511, Math.floor(g * invScale + 0.5));
    const bm = Math.min(511, Math.floor(b * invScale + 0.5));
    return (rm | (gm << 9) | (bm << 18) | (expFinal << 27)) >>> 0;
  };

  const cEmissive: readonly [number, number, number] = [
    Math.max(0, Math.fround(emissive[0])),
    Math.max(0, Math.fround(emissive[1])),
    Math.max(0, Math.fround(emissive[2]))
  ];
  const cCoatW = cl01(coatWeight);
  const cCoatIor = Math.max(1.0, Math.min(2.5, Math.fround(coatIor)));
  const cCoatDark = cl01(coatDarkening);
  const cTransW = cl01(transWeight);
  const cSubThick = cl01(subThickness);
  const cSubPow = Math.max(0.5, Math.min(64.0, Math.fround(subPower)));
  const cTfW = cl01(tfWeight);
  const cTfNm = Math.max(0, Math.min(1200, Math.fround(tfThicknessNm)));
  const cTfIor = Math.max(1.0, Math.min(2.5, Math.fround(tfIor)));
  const cAniso = cl01(anisoStrength);
  const cFuzzW = cl01(fuzzWeight);
  const cFuzzR = cl01(fuzzRoughness);

  const hasEmissive = cEmissive[0] > 1e-6 || cEmissive[1] > 1e-6 || cEmissive[2] > 1e-6;
  const hasCoat = cCoatW > 0;
  const hasTrans = cTransW > 0;
  const hasThinFilm = cTfW > 0.002 && cTfNm > 0.5;
  const hasF82 = cl01(f82Tint[0]) < 0.995 || cl01(f82Tint[1]) < 0.995 || cl01(f82Tint[2]) < 0.995;
  const hasAniso = cAniso > 0.002;
  const hasFuzz = cFuzzW > 0.002;
  const hasThinFilmSlab2 = hasThinFilm && !hasTrans && (cTfW < 0.995 || Math.abs(cTfIor - 1.3) > 0.01);
  const hasSlab2 = hasTrans || hasF82 || hasAniso || hasFuzz || hasThinFilmSlab2;
  // RT3_AUX (32b) holds either 16b aniso_oct OR 16b coat_oct (plus 8b coat_rough_aa & 1b coat_same_n);
  // disqualify simultaneous bump-mapped coat + anisotropy (falls back seamlessly to VisBuffer compute).
  if (hasAniso && hasCoat && hasBaseNormal) {
    return undefined;
  }

  let pflags = 0;
  if (hasEmissive) pflags |= 1;
  if (hasCoat) pflags |= 2;
  if (hasTrans) pflags |= 4;
  if (hasThinFilm) pflags |= 32;
  if (hasSlab2) pflags |= 64;

  const s1w0 = hasEmissive ? pack9e5(cEmissive) : 0;
  const s1w1 = pack4u8(cCoatW, 0, cCoatDark, (cCoatIor - 1.0) / 1.5);
  const s1w2 = ((pflags & 255) << 24) >>> 0;
  const thinFilmNmU8 = hasThinFilm ? Math.max(1, roundEvenU8(cTfNm / 1200.0)) : 0;
  const s1w3 = (pack565(coatTint) | (255 << 16) | (thinFilmNmU8 << 24)) >>> 0;

  let s2w0 = 0, s2w1 = 0, s2w2 = 0, s2w3 = 0;
  if (hasSlab2) {
    let s2Hi16 = 0;
    if (hasTrans) {
      s2Hi16 = roundEvenU8(cSubThick) | (roundEvenU8((cSubPow - 0.5) / 63.5) << 8);
    } else if (hasThinFilm) {
      s2Hi16 = roundEvenU8(cTfW) | (roundEvenU8((cTfIor - 1.0) / 1.5) << 8);
    }
    s2w0 = pack4u8(f82Tint[0], f82Tint[1], f82Tint[2], cAniso);
    s2w1 = ((roundEvenU8(cFuzzW) << 16) | (roundEvenU8(cFuzzR) << 24)) >>> 0;
    s2w2 = (pack565(fuzzColor) | (s2Hi16 << 16)) >>> 0;
    s2w3 = pack4u8(transColor[0], transColor[1], transColor[2], cTransW);
  }
  return [s1w0, s1w1, s1w2, s1w3, s2w0, s2w1, s2w2, s2w3];
}

/** Capture the actual immutable query inputs once, before any value-equality
 * or snapshot reuse decision. No independent approximation or fallback row. */
function nativeMaterialLightingRecord(
  source:NativeSceneMaterialSource,
  profile:Readonly<{transparent:boolean;masked:boolean;unlit:boolean;wind?:boolean}>,
  program:NativeMaterialPublicationSource["program"],surfaceWeather=false
):Pick<NativeMaterialPublicationSource,"shadowOptics"|"surfaceSummary"> {
  const matObj = source.material;
  const baseR = Math.max(0, Math.min(1, Number.isFinite(matObj.diffuse_color.r) ? matObj.diffuse_color.r : 0.8));
  const baseG = Math.max(0, Math.min(1, Number.isFinite(matObj.diffuse_color.g) ? matObj.diffuse_color.g : 0.8));
  const baseB = Math.max(0, Math.min(1, Number.isFinite(matObj.diffuse_color.b) ? matObj.diffuse_color.b : 0.8));
  const metallicVal = Math.max(0, Math.min(1, Number.isFinite(matObj.metallic_factor) ? matObj.metallic_factor : 0));
  const authoredDeltaGlass=profile.transparent&&source.graph.outputs._eeAuthoredDeltaGlass!==undefined;
  const rawRoughnessVal = Math.max(authoredDeltaGlass?0:0.002, Math.min(1, Number.isFinite(matObj.roughness_factor) ? matObj.roughness_factor : 0.88));
  const coatFactorVal = Math.max(0, Math.min(1, Number.isFinite(matObj.clearcoat_factor) ? matObj.clearcoat_factor : 0));
  const coatRoughnessVal = Math.max(
    0.002,
    Math.min(1, Number.isFinite(matObj.clearcoat_roughness_factor) ? matObj.clearcoat_roughness_factor : 0.08)
  );
  const iorVal = Math.max(1.0, Number.isFinite(matObj.ior_factor) ? matObj.ior_factor : 1.5);
  // OpenPBR coat-modified base IOR & specular roughness broadening (matches lighting_brdf.ts & gi_hit_material.ts).
  const etaS = iorVal + (iorVal / 1.5 - iorVal) * coatFactorVal;
  const specFacVal = Math.max(0, Math.min(1, Number.isFinite(matObj.specular_factor) ? matObj.specular_factor : 1));
  const dielecF0Scalar = ((etaS - 1) / (etaS + 1)) ** 2 * specFacVal;
  const rb2 = rawRoughnessVal * rawRoughnessVal;
  const rc2 = coatRoughnessVal * coatRoughnessVal;
  const roughnessVal =
    coatFactorVal > 0
      ? Math.max(0.002, Math.min(1, Math.pow(rb2 * rb2 + 2 * coatFactorVal * rc2 * rc2, 0.25)))
      : rawRoughnessVal;
  const specColR = Math.max(0, Math.min(1, Number.isFinite(matObj.specular_color_factor.r) ? matObj.specular_color_factor.r : 1));
  const specColG = Math.max(0, Math.min(1, Number.isFinite(matObj.specular_color_factor.g) ? matObj.specular_color_factor.g : 1));
  const specColB = Math.max(0, Math.min(1, Number.isFinite(matObj.specular_color_factor.b) ? matObj.specular_color_factor.b : 1));
  const oneMinusM = 1 - metallicVal;
  let effAlbR = baseR * oneMinusM;
  let effAlbG = baseG * oneMinusM;
  let effAlbB = baseB * oneMinusM;
  // Fold OpenPBR 1.1 Zeltner 2022 microfiber sheen hemisphere-averaged albedo E_fuzz = int_0^1 R(mu, r_f) dmu
  // into secondary bounce surfaceSummary (0 GPU cost, 0 B VRAM, exact 1.000000 white-furnace conservation).
  const fuzzW = Math.max(0, Math.min(1, Number.isFinite(matObj.fuzz_weight) ? matObj.fuzz_weight : 0));
  if (fuzzW > 1e-4) {
    const fy = Math.max(0.01, Math.min(1, Number.isFinite(matObj.fuzz_roughness) ? matObj.fuzz_roughness : 0.5));
    const fs = (fy * (0.0206607 + 1.58491 * fy)) / (0.0379424 + fy * (1.32227 + fy));
    const fm = (fy * (-0.193854 + fy * (-1.14885 + fy * (1.7932 - 0.95943 * fy * fy)))) / (0.046391 + fy);
    const fo = (fy * (0.000654023 + (-0.0207818 + 0.119681 * fy) * fy)) / (1.26264 + fy * (-1.92021 + fy));
    const invDenom = 1 / (Math.max(fs, 1e-5) * 2.50662827463);
    let eFuzzAvg = 0;
    for (let qi = 0; qi < 8; qi++) {
      const mu = (qi + 0.5) * 0.125;
      const u = (mu - fm) / Math.max(fs, 1e-5);
      eFuzzAvg += Math.max(0, Math.min(1, Math.exp(-0.5 * u * u) * invDenom + fo));
    }
    eFuzzAvg *= 0.125;
    const fcR = Math.max(0, Math.min(1, Number.isFinite(matObj.fuzz_color.r) ? matObj.fuzz_color.r : 1));
    const fcG = Math.max(0, Math.min(1, Number.isFinite(matObj.fuzz_color.g) ? matObj.fuzz_color.g : 1));
    const fcB = Math.max(0, Math.min(1, Number.isFinite(matObj.fuzz_color.b) ? matObj.fuzz_color.b : 1));
    const fcMax = Math.max(fcR, Math.max(fcG, fcB));
    const fuzzAtten = Math.max(0, Math.min(1, 1 - fuzzW * fcMax * eFuzzAvg));
    const fuzzAdd = fuzzW * eFuzzAvg;
    effAlbR = Math.min(1, effAlbR * fuzzAtten + fcR * fuzzAdd);
    effAlbG = Math.min(1, effAlbG * fuzzAtten + fcG * fuzzAdd);
    effAlbB = Math.min(1, effAlbB * fuzzAtten + fcB * fuzzAdd);
  }
  // Untextured opaque StandardMaterials have bit-exact `surfaceSummary` in `shi_optics` (GiSceneMaterial
  // only evaluates albedo/emissive/normal/f0/roughness/coat, so untextured fuzz/thinFilm/anisotropy match 1:1).
  const needsFractionalSource=!profile.transparent&&!profile.unlit&&nativeDeferredClosureDemand(source).fractionalF90;
  const needsDirectionalSource=!profile.transparent&&!profile.unlit&&nativeDirectionalFieldSource(source);
  const exactConstant =
    matObj.appearance_definition === undefined &&
    source.graph.samples.length === 0 &&
    program.virtualTextures !== true &&
    !profile.transparent &&
    !profile.masked &&
    !profile.unlit &&
    !(matObj.transmission_factor > 0)&&!needsFractionalSource&&!needsDirectionalSource;
  // The existing dynamic-hit summary cannot evaluate a linked authored graph.
  // Preserve exact constant source coefficients; code 3 explicitly records an
  // independent material requiring the real hit material evaluator (R5).
  const needsIndependentGraph=!profile.transparent&&!profile.unlit&&source.graph.outputs._eeClosureDistribution!==undefined;
  const independentHeight=source.graph.outputs._eeClosureDiffuseHeight!==undefined||source.graph.outputs._eeClosureGlossyHeight!==undefined;
  let independentTexture=false,independentProduct=false;
  if(needsIndependentGraph){
    const pending=Object.entries(source.graph.outputs).filter(([name])=>name.startsWith("_eeClosure")).flatMap(([,refs])=>Array.from(refs));
    const seen=new Set<number>();
    while(pending.length){const id=pending.pop()!;if(seen.has(id))continue;seen.add(id);
      const node=source.graph.instructions[id]!;
      independentTexture||=node.kind==="texture";
      independentProduct||=(node.kind==="product"||node.kind==="normal-product")&&source.graph.productReads?.[node.product!]?.field.constant===undefined;
      pending.push(...node.args);
    }
  }
  const independentTransport=independentProduct?"footprint":independentHeight?(independentTexture?"heightTexturePoint":"heightPoint"):(independentTexture?"texturedPoint":"point");
  if (needsIndependentGraph) {
    const literal=(key:string):number[]|undefined=>{
      const refs=source.graph.outputs[key];if(!refs)return undefined;
      const x=refs.map(ref=>source.graph.instructions[ref]!);
      return x.every(v=>v.kind==="constant")?x.map(v=>v.value!):undefined;
    };
    const kind=literal("_eeClosureDistribution")?.[0], diffuse=literal("_eeClosureDiffuse"),glossy=literal("_eeClosureGlossy"),roughness=literal("_eeClosureRoughness")?.[0];
    const hasHeight=source.graph.outputs._eeClosureDiffuseHeight!==undefined||source.graph.outputs._eeClosureGlossyHeight!==undefined;
    if((kind===1||kind===2)&&diffuse?.length===3&&glossy?.length===3&&roughness!==undefined&&!hasHeight){
      return {surfaceSummary:Object.freeze({albedo:diffuse as [number,number,number],alpha:1,emissive:[0,0,0] as const,
        f0:glossy as [number,number,number],roughness,independentKind:kind,exactConstant:true,
        ...(glossy.some(v=>v>0)?{independentTransport}: {})})};
    }
    // Evaluate mean linear diffuse/glossy reflectance from the compiled closure graph so world-space
    // GI/reflection summaries (WRF) receive real albedo instead of [0, 0, 0] on bumped/textured Blender shaders.
    const stdParams = standardAppearanceParameters(matObj);
    const memo = new Map<number, number>();
    const rangeMid = (r: { readonly low: number; readonly high: number } | undefined, fallback: number): number => {
      if (r !== undefined && Number.isFinite(r.low) && Number.isFinite(r.high) && r.low >= -100 && r.high <= 100) {
        return 0.5 * (r.low + r.high);
      }
      return fallback;
    };
    const evalInst = (idx: number, depth = 0): number => {
      const cached = memo.get(idx);
      if (cached !== undefined) return cached;
      if (depth > 24) return 0.5;
      const inst = source.graph.instructions[idx];
      if (!inst) return 0;
      let val = 0;
      if (inst.kind === "constant") {
        val = Number.isFinite(inst.value) ? inst.value! : 0;
      } else if (inst.kind === "parameter") {
        const pv =
          (inst.parameter !== undefined ? matObj.appearance_inputs.get(inst.parameter)?.[inst.channel ?? 0] : undefined) ??
          (inst.parameter !== undefined ? stdParams.get(inst.parameter) : undefined) ??
          inst.value;
        val = Number.isFinite(pv) ? pv! : 0;
      } else if (inst.kind === "product" || inst.kind === "normal-product") {
        const pr = inst.product !== undefined ? source.graph.productReads?.[inst.product] : undefined;
        const cv = pr?.field.constant;
        const numCv = typeof cv === "number" ? cv : Array.isArray(cv) ? cv[inst.channel ?? 0] : undefined;
        val = numCv !== undefined && Number.isFinite(numCv) ? numCv : rangeMid(inst.range, 0.45);
      } else if (inst.kind === "texture") {
        val = rangeMid(inst.range, 0.45);
      } else if (inst.kind === "input") {
        val = rangeMid(inst.range, 0.5);
      } else if (inst.kind === "operation") {
        const a0 = inst.args[0] !== undefined ? evalInst(inst.args[0], depth + 1) : 0;
        const a1 = inst.args[1] !== undefined ? evalInst(inst.args[1], depth + 1) : 0;
        const a2 = inst.args[2] !== undefined ? evalInst(inst.args[2], depth + 1) : 0;
        switch (inst.op) {
          case "add": val = a0 + a1; break;
          case "subtract": val = a0 - a1; break;
          case "multiply": val = a0 * a1; break;
          case "divide": val = Math.abs(a1) > 1e-6 ? a0 / a1 : 0; break;
          case "mix": val = a0 + (a1 - a0) * Math.max(0, Math.min(1, a2)); break;
          case "min": val = Math.min(a0, a1); break;
          case "max": val = Math.max(a0, a1); break;
          case "clamp": val = Math.max(a1, Math.min(a2, a0)); break;
          case "pow": val = a0 > 0 ? Math.pow(a0, a1) : 0; break;
          case "sqrt": val = a0 > 0 ? Math.sqrt(a0) : 0; break;
          case "abs": val = Math.abs(a0); break;
          case "source-srgb": val = a0 <= 0.04045 ? a0 / 12.92 : Math.pow((a0 + 0.055) / 1.055, 2.4); break;
          default: val = rangeMid(inst.range, a0); break;
        }
      }
      if (!Number.isFinite(val)) val = 0;
      memo.set(idx, val);
      return val;
    };
    const evalRgb = (key: string): [number, number, number] | null => {
      const refs = source.graph.outputs[key];
      if (!refs || refs.length < 3) return null;
      return [
        Math.max(0, Math.min(1, evalInst(refs[0]!))),
        Math.max(0, Math.min(1, evalInst(refs[1]!))),
        Math.max(0, Math.min(1, evalInst(refs[2]!))),
      ];
    };
    const estDiff = evalRgb("_eeClosureDiffuse");
    const estGloss = evalRgb("_eeClosureGlossy");
    if (estDiff !== null) {
      effAlbR = estDiff[0];
      effAlbG = estDiff[1];
      effAlbB = estDiff[2];
    }
    if (estGloss !== null && estDiff !== null) {
      effAlbR = Math.min(1, effAlbR + estGloss[0] * 0.5);
      effAlbG = Math.min(1, effAlbG + estGloss[1] * 0.5);
      effAlbB = Math.min(1, effAlbB + estGloss[2] * 0.5);
    }
  }
  const surfaceSummary = Object.freeze({
    albedo: [effAlbR, effAlbG, effAlbB] as const,
    alpha: Math.max(0, Math.min(1, Number.isFinite(matObj.diffuse_color.a) ? matObj.diffuse_color.a : 1)),
    emissive: [
      Math.max(0, Number.isFinite(matObj.emissive_factor.r) ? matObj.emissive_factor.r : 0),
      Math.max(0, Number.isFinite(matObj.emissive_factor.g) ? matObj.emissive_factor.g : 0),
      Math.max(0, Number.isFinite(matObj.emissive_factor.b) ? matObj.emissive_factor.b : 0)
    ] as const,
    f0: [
      Math.min(1, dielecF0Scalar * specColR * oneMinusM + baseR * metallicVal),
      Math.min(1, dielecF0Scalar * specColG * oneMinusM + baseG * metallicVal),
      Math.min(1, dielecF0Scalar * specColB * oneMinusM + baseB * metallicVal)
    ] as const,
    roughness: roughnessVal,
    baseSpecularDisabled:exactConstant&&specFacVal===0&&metallicVal===0&&coatFactorVal===0&&!(matObj.thin_film_weight>0),
    metallic: metallicVal,
    coatFactor: coatFactorVal,
    coatRoughness: coatRoughnessVal,
    exactConstant,
    ...((needsIndependentGraph||needsFractionalSource||needsDirectionalSource)?{independentKind:3}:{}),
    ...(needsDirectionalSource&&!needsFractionalSource&&nativeEonFieldSource(source)?{eonFieldTransport:true}:{}),
    ...(needsDirectionalSource?{directionalTransport:(
      source.graph.outputs._eeAuthoredHeight||source.graph.outputs._eeClosureDiffuseHeight||source.graph.outputs._eeClosureGlossyHeight||
      source.graph.productReads?.some(r=>r.field.constant===undefined)? "footprint":source.graph.samples.length>0?"texturedPoint":"point") as "point"|"texturedPoint"|"footprint"}:{}),
    ...(needsIndependentGraph?{independentTransport}:{}),
    ...(needsFractionalSource?{fractionalTransport:(
      matObj.appearance_definition===undefined&&
      !(source.graph.outputs._eeAuthoredHeight||source.graph.outputs._eeClosureDiffuseHeight||source.graph.outputs._eeClosureGlossyHeight)&&
      !(source.graph.productReads?.some(r=>r.field.constant===undefined))
      ?(source.graph.samples.length>0?"texturedPoint":"point"):"footprint") as "point"|"texturedPoint"|"footprint"}:{}),
    ...(authoredDeltaGlass?{authoredDeltaGlass:true}:{}),
  });
  if (profile.transparent) {
    const mat = matObj;
    const medium = materialOpticalMedium(mat);
    const transmission = Math.min(Math.max(mat.transmission_factor, 0), 1);
    const isRefractive = transmission > 0;
    const hasVolumeAtten = Number.isFinite(medium.attenuationDistance) && medium.attenuationDistance > 0;
    const thinThickness = isRefractive
      ? Math.max(0, medium.thicknessFactor)
      : Math.max(medium.thicknessFactor, 0.02);
    const sigmaA: readonly [number, number, number] = hasVolumeAtten
      ? medium.absorptionSigmaA
      : isRefractive
        ? [0, 0, 0]
        : computeBeerLambertSigmaA(
            [
              Math.max(0.02, Math.min(1, mat.diffuse_color.r)),
              Math.max(0.02, Math.min(1, mat.diffuse_color.g)),
              Math.max(0.02, Math.min(1, mat.diffuse_color.b))
            ],
            Math.max(thinThickness, 0.04)
          );
    const shadowOptics = Object.freeze({
      sigmaA,
      ior: medium.ior,
      minSlabThicknessM: thinThickness,
      transmission,
      dispersion: medium.dispersion
    });
    // The simple-solid caustic source must be proven from the actual current
    // graph, not from its approximate lighting summary.  Standard vertex
    // color is replaced by its neutral value solely for this certificate;
    // the hit consumer must independently establish the actual absent/white
    // attribute and use the real interpolated normal. No authored height/WPO
    // or texture/product normal input may masquerade as a constant surface.
    const graph=source.graph;
    const params=standardAppearanceParameters(mat);
    const parameter=(key:string,channel:number)=>{const value=mat.appearance_inputs.get(key)?.[channel]??params.get(key);return value===undefined?undefined:Math.fround(value);};
    const noDynamic=graph.samples.length===0&&program.textureQueries.length===0&&program.productQueries.length===0&&!program.virtualTextures&&
      graph.instructions.every(op=>op.kind!=="input"||op.input==="vertexColor")&&
      !Object.keys(graph.outputs).some(key=>key.startsWith("_ee")&&key!=="_eeAuthoredDeltaGlass");
    const whiteVertexGraph={...graph,instructions:graph.instructions.map(op=>op.kind==="input"&&op.input==="vertexColor"?{...op,kind:"constant" as const,value:1,args:[]}:op)};
    const eq=(name:string,expected:readonly number[],neutral:readonly number[]=expected)=>graph.outputs[name]===undefined
      ?expected.every((v,j)=>Math.fround(v)===Math.fround(neutral[j]!))
      :appearanceFieldEquals(whiteVertexGraph,name,expected.map(Math.fround),parameter);
    const literalTint=[mat.diffuse_color.r,mat.diffuse_color.g,mat.diffuse_color.b];
    const rough=Math.fround(Math.min(1,Math.max(authoredDeltaGlass?0:.002,mat.roughness_factor)));
    const qualifiedSolid=!!isRefractive&&!profile.masked&&!profile.unlit&&!profile.wind&&!surfaceWeather&&!mat.wind_vertex_color_weights&&mat.alpha_method!=="hashed"&&
      noDynamic&&Number.isFinite(rough)&&Number.isFinite(transmission)&&Number.isFinite(thinThickness)&&((authoredDeltaGlass&&rough===0&&transmission===1)||(!authoredDeltaGlass&&rough>0&&thinThickness>0))&&
      Number.isFinite(medium.ior)&&medium.ior>=1&&medium.ior<100&&Math.fround(medium.dispersion??0)===0&&
      sigmaA.every(v=>Number.isFinite(v)&&v>=0)&&literalTint.every(v=>Number.isFinite(v)&&v>=0&&v<=1)&&
      eq("baseColor",literalTint,[.8,.8,.8])&&eq("roughness",[Math.fround(Math.min(1,Math.max(0,mat.roughness_factor)))],[.05])&&
      eq("normalTS",[0,0,1])&&eq("alpha",[1])&&eq("ior",[medium.ior],[1.5])&&eq("metallic",[0])&&eq("coatWeight",[0])&&
      eq("anisotropyStrength",[0])&&eq("f82Tint",[1,1,1])&&eq("diffuseRoughness",[0])&&eq("thinFilmWeight",[0])&&
      eq("specularWeight",[1])&&eq("specularColor",[1,1,1])&&eq("fuzzWeight",[0])&&eq("translucencyWeight",[0])&&
      (!authoredDeltaGlass||eq("_eeAuthoredDeltaGlass",[1]));
    return {surfaceSummary:qualifiedSolid?Object.freeze({...surfaceSummary,causticSolidRoughness:rough}):surfaceSummary,shadowOptics};
  }
  return {surfaceSummary};
}

interface Snapshot {
  readonly bootstrap: boolean;
  readonly surfaceDiagnostic: boolean;
  readonly clouds: boolean;
  readonly fog: boolean;
  readonly fogRgbExtinction:boolean;
  readonly surfaceWeather: boolean;
  readonly hasImpostors: boolean;
  readonly localLights: boolean;
  readonly reflections: SssrProfile;
  readonly vsmFilter: VsmFilterMode;
  readonly ambientOcclusion: AmbientOcclusionConsumer;
  readonly revision: number;
  /** Ordered optical content can advance without a new appearance/PSO directory. */
  readonly opticsRevision:number;
  readonly opticalPatches?:readonly Readonly<{slot:number;row:Uint32Array}>[];
  /** Independently exact content identity of the Native hit/coverage evaluator. */
  readonly queryMaterialRevision:number;
  readonly giContentRevision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly sources: readonly NativeMaterialPublicationSource[];
  readonly bindings: readonly NativeMaterialBindings[];
  readonly values: readonly Float32Array<ArrayBuffer>[];
  readonly lightingRecords: readonly Uint32Array[];
  readonly lightingOnlyBaseRevision?:number;
  readonly unlit: readonly boolean[];
  readonly routes: readonly NativeSurfaceRoute[];
  readonly viewDependentCoverage: boolean;
  readonly hasMask: boolean;
  readonly hasLit: boolean;
  readonly hasOpaqueLit: boolean;
  readonly usesVirtualTextures: boolean;
  ready: boolean;
}

interface MaterialBindingSnapshot {
  readonly identity: readonly unknown[];
  readonly bindings: NativeMaterialBindings;
}

/** One immutable native scene revision and its exact resident resources. Query
 * consumers release after their final successful GPU fence. A rejected fence
 * quarantines the snapshot until device/owner teardown. */
interface NativeSceneResourceLease {
  readonly valid: boolean;
  /** Current frame material-evaluator identity, separate from retained resource life and optical record revision. */
  isCurrent(command: GPUCommandContext): boolean;
  readonly revision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly sources: readonly NativeMaterialPublicationSource[];
  readonly bindings: readonly NativeMaterialBindings[];
  release(): void;
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
}

/** Scene publication of native programs, instance data and exact resource sets.
 * No Surface intermediate, scheduler, submit or old publication is involved.
 * CPU edits build an immutable candidate. Only a successful frame transaction
 * advances the active pointer; abort keeps the candidate available for retry.
 * Pipeline readiness is polled before the synchronous production frame begins.
 */
export class GpuNativeMaterialScene {
  private surfaceDiagnostic = false;
  setSurfaceDiagnostic(enabled: boolean): void {
    if (this.prepared !== null || this.stopped)
      throw new Error("Surface diagnostics require a live frame boundary");
    if (enabled !== this.surfaceDiagnostic) {
      this.surfaceDiagnostic = enabled;
      this.markFullDirty();
    }
  }
  private static nextIdentity = 1;
  readonly identity = GpuNativeMaterialScene.allocateIdentity();
  private static allocateIdentity(): number {
    if (!Number.isSafeInteger(this.nextIdentity)) {
      throw new RangeError("Native material owner identity exhausted");
    }
    return this.nextIdentity++;
  }
  readonly ready: Promise<void>;
  readonly products: NativeMaterialProducts | null;
  private clouds = false;
  private fog = false;
  private fogRgbExtinction=false;
  private surfaceWeather = false;
  private hasImpostors = false;
  setCloudProfile(enabled: boolean): void {
    if (enabled !== this.clouds) {
      this.clouds = enabled;
      this.markFullDirty();
    }
  }
  setFogProfile(enabled: boolean, rgbExtinction=false): void {
    const rgb=enabled&&rgbExtinction;
    if (enabled !== this.fog || rgb!==this.fogRgbExtinction) {
      this.fog = enabled;
      this.fogRgbExtinction=rgb;
      this.markFullDirty();
    }
  }
  setSurfaceWeatherProfile(enabled: boolean): void {
    if (enabled !== this.surfaceWeather) {
      this.surfaceWeather = enabled;
      this.markFullDirty();
    }
  }
  setHasImpostorsProfile(enabled: boolean): void {
    if (enabled !== this.hasImpostors) {
      this.hasImpostors = enabled;
      this.markFullDirty();
    }
  }
  setLocalLights(enabled: boolean): void {
    if (enabled !== this.localLights) {
      this.localLights = enabled;
      this.markFullDirty();
    }
  }
  private active: Snapshot | null = null;
  private candidate: Snapshot | null = null;
  private upgrade: Snapshot | null = null;
  private prepared: Snapshot | null = null;
  private preparedCommand: GPUCommandContext | null = null;
  private error: unknown;
  private stopped = false;
  private resident = false;
  private lastCompletion: Promise<void> = Promise.resolve();
  private readonly retiring = new Set<Snapshot>();
  private readonly listeners = new Set<() => void>();
  // One immutable code/resource binding per authored material source. Numeric
  // frame inputs remain live and are checked separately by snapshot().
  private readonly materialProfiles: readonly Readonly<{
    sides: number;
    unlit: boolean;
    masked: boolean;
    transparent: boolean;
    transparencyOrder: TransparencyOrder;
    emissive: boolean;
    wind: boolean;
  }>[];
  private readonly materialBindings: (MaterialBindingSnapshot | undefined)[] = [];
  private descriptors = new Map<
    string,
    Map<string, ReturnType<typeof nativeSurfacePublicationDescriptors>>
  >();
  private surfaceDescriptorBuilder = nativeSurfacePublicationDescriptors;
  private transparencyDescriptorBuilder = nativeTransparencyDescriptor;
  private bindingBuilds = 0;
  private bindingReuses = 0;
  private descriptorBuilds = 0;
  private descriptorReuses = 0;
  preparationEvidence() {
    return {
      bindingBuilds: this.bindingBuilds,
      bindingReuses: this.bindingReuses,
      descriptorBuilds: this.descriptorBuilds,
      descriptorReuses: this.descriptorReuses
    };
  }
  private nextRevision = 1;
  private nextOpticsRevision=1;
  private giContentVersion = 1;
  private dirty = true;
  // Only actual transparent lighting rows forbid old-value optical fallback.
  // Ordinary material/PSO refresh retains its existing async contract.
  private readonly observedTransparentLighting=new Set<number>();
  private readonly staleTransparentLighting=new Set<number>();
  private onlyFastOpticalChanges=false;
  private markFullDirty():void{this.dirty=true;this.onlyFastOpticalChanges=false;}
  private reflections: SssrProfile = "off";
  private vsmFilter: VsmFilterMode = "stable-pcf";
  private ambientOcclusion: AmbientOcclusionConsumer = "scalar";
  private readonly detachMutations: (() => void)[] = [];
  private queryReferences = 0;
  private readonly querySnapshots = new Map<Snapshot, number>();
  private queryPoisoned = false;
  private retirementComplete = false;
  private destroyed = false;
  private upgrading = false;
  private upgradeTask: Promise<void> | undefined;
  private candidateTask: Promise<void> | undefined;
  private upgradeError: unknown;
  private readonly budgetedPreparation: boolean;
  private readonly geometryBankCount: number;
  private refresh: Promise<void> | undefined;
  private refreshingSnapshot: Snapshot | undefined;

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly materialSources: readonly NativeSceneMaterialSource[],
    private readonly bindingSets: () => readonly TextureBindingSet[],
    private readonly mipRanges: ReadonlyMap<Texture, readonly [number, number]>,
    private readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>,
    command: GPUCommandContext,
    private readonly physicalSun: boolean,
    initialReflectionProfile: SssrProfile = "off",
    private localLights = true,
    initialVsmFilter: VsmFilterMode = "stable-pcf",
    initialAmbientOcclusion: AmbientOcclusionConsumer = "scalar",
    initialClouds = false,
    previous?: GpuNativeMaterialScene,
    bootstrapFirstFrame = false,
    initialFog = false,
    geometryBankCount?: number
  ) {
    this.budgetedPreparation = bootstrapFirstFrame || previous?.budgetedPreparation === true;
    this.geometryBankCount = geometryBankCount ?? activeGeometryBankCount(graphics.device);
    if (command.closed || command.device !== graphics.device) {
      throw new Error("Native scene publication requires its open upload transaction");
    }
    this.materialProfiles = materialSources.map(({ material }) =>
      Object.freeze({
        sides: material.draw_side === DrawSide.Double ? 2 : 1,
        unlit: material.is_unlit,
        masked: material.transparency_mode === TransparencyMode.AlphaTested,
        transparent: materialCoverageMode(material) === "transparent",
        transparencyOrder: material.transmission_factor > 0 ? "separate" : material.transparency_order,
        emissive: material.texture_emissive !== undefined,
        wind: isMaterialWindAnimated(material)
      })
    );
    this.clouds = initialClouds;
    this.fog = initialFog;
    const graphs = materialSources.map((source) => source.graph);
    this.products = graphs.some((graph) =>
      graph.productReads?.some((read) => read.field.constant === undefined)
    )
      ? new NativeMaterialProducts(
          graphics.device,
          graphs,
          command,
          undefined,
          undefined,
          graphics.resource_accounting
        )
      : null;
    // Carry immutable CPU work by authored material identity. Resource identity
    // is still checked by obtainMaterialBindings; GPU publications and fences
    // remain owned by this candidate alone. No reference to the old owner lives on.
    if (previous && previous.graphics.device === graphics.device) {
      const bindings = new Map(
        previous.materialSources.map(
          (source, index) => [source.material, previous.materialBindings[index]] as const
        )
      );
      for (let index = 0; index < materialSources.length; index++) {
        this.materialBindings[index] = bindings.get(materialSources[index]!.material);
      }
      this.descriptors = previous.descriptors;
    }
    try {
      const changed = () => {
        this.giContentVersion++;
        this.markFullDirty();
      };
      for(let index=0;index<materialSources.length;index++){
        const source=materialSources[index]!;
        this.detachMutations.push(observeNativeMaterial(source.material,(opticalValueOnly)=>{
          if(opticalValueOnly&&this.materialProfiles[index]!.transparent&&this.active?.ready&&!this.active.bootstrap&&
            this.refresh===undefined&&this.candidateTask===undefined&&!this.upgrading){
            const exactPending=this.dirty?this.onlyFastOpticalChanges:
              (this.candidate===null||this.hasCurrentLightingOnlySwitch());
            this.giContentVersion++;this.dirty=true;this.onlyFastOpticalChanges=exactPending;
          }else changed();
          if(this.materialProfiles[index]!.transparent){
            this.observedTransparentLighting.add(index);
            this.reconcileTransparentLighting(index,this.active);
          }
        }));
      }
      const residency = graphics.texture_residency;
      // A texture-free native publication has no dependency on unrelated model
      // texture-directory generations. Resnapshotting it on every arrival
      // blocks committed frames while the next world is being prepared.
      if (
        residency?.onPublicationChanged &&
        materialSources.some(
          (source) =>
            source.textureRefs.size > 0 ||
            source.graph.samples.length > 0 ||
            source.graph.productReads?.some((read) => read.field.constant === undefined)
        )
      )
        this.detachMutations.push(residency.onPublicationChanged.subscribe(changed));
      this.reflections = initialReflectionProfile;
      this.vsmFilter = initialVsmFilter;
      this.ambientOcclusion = initialAmbientOcclusion;
      let initial: Snapshot | undefined;
      this.dirty = false;
      this.ready = (async () => {
        const initScope: CompilationScope = {
          caller: bootstrapFirstFrame ? "GpuNativeMaterialScene.bootstrap" : "GpuNativeMaterialScene.initial",
          phase: bootstrapFirstFrame ? "scene-prepare" : "material-upgrade",
          dependencies: PipelineCompilationQueue.forDevice(this.graphics.device!).captureScope()?.dependencies
        };
        initial = await this.buildSnapshot(bootstrapFirstFrame, undefined, initScope);
        if (this.stopped) {
          initial.publication.abort();
          throw new Error("Native scene publication stopped during preparation");
        }
        this.candidate = initial;
        await Promise.all([initial.publication.ready, this.prepareRasterPrograms(initial, initScope)]);
        if (this.stopped) throw new Error("Native scene publication stopped during pipeline preparation");
        initial.ready = true;
      })();
      void this.ready.catch(() => undefined);
      command.onBeforeFinish.addOne(() => {
        if (!initial?.ready || this.stopped) {
          throw new Error("Native scene programs must be ready before upload submission");
        }
      });
      command.onFinished.addOne(() => {
        if (!initial) throw new Error("Native material preparation did not finish");
        initial.publication.commit();
        this.active = initial;
        this.reconcileCommittedLighting(initial);
        this.candidate = null;
        this.resident = true;
        this.lastCompletion = command.gpuDone;
      });
      command.onAborted.addOne(() => this.destroy());
    } catch (error) {
      this.detachMutations.forEach((detach) => detach());
      this.products?.destroy();
      throw error;
    }
    void graphics.device.lost.then(() => this.destroy());
  }

  get publication(): GpuNativeMaterialPublication {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no available publication");
    }
    return snapshot.publication;
  }

  get revision(): number {
    return (this.prepared ?? this.candidate ?? this.active)?.revision ?? 0;
  }

  get opticsRevision():number {
    return (this.prepared??this.candidate??this.active)?.opticsRevision??0;
  }

  get queryMaterialRevision():number {
    return (this.prepared??this.active??this.candidate)?.queryMaterialRevision??0;
  }

  get bindings(): readonly NativeMaterialBindings[] {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no material binding snapshot");
    }
    return snapshot.bindings;
  }

  get usesVirtualTextures(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.usesVirtualTextures ?? false;
  }

  retainGiResources(command?: GPUCommandContext): NativeSceneResourceLease {
    if (command !== undefined && (command.closed || command.device !== this.graphics.device)) {
      throw new Error("Query material snapshot requires its live device and command");
    }
    if (this.prepared !== null && command !== this.preparedCommand) {
      throw new Error("Query material candidate requires its native frame command");
    }
    const snapshot = this.prepared ?? this.active ?? this.candidate;
    if (snapshot === null || !snapshot.ready || this.stopped || this.queryPoisoned) {
      throw new Error("Query material snapshot requires a prepared or committed live scene");
    }
    const publication = snapshot.publication.retainQuery();
    let textures: TextureQueryLease;
    try {
      textures = this.graphics.texture_residency.retainQuery(this.texturePublications);
    } catch (error) {
      publication.release();
      throw error;
    }
    this.queryReferences++;
    this.querySnapshots.set(snapshot, (this.querySnapshots.get(snapshot) ?? 0) + 1);
    let released = false;
    let poisoned = false;
    const owner = this;
    const release = () => {
      if (released || poisoned) {
        return;
      }
      released = true;
      textures.release();
      publication.release();
      this.queryReferences--;
      const references = this.querySnapshots.get(snapshot)! - 1;
      if (references === 0) {
        this.querySnapshots.delete(snapshot);
      } else {
        this.querySnapshots.set(snapshot, references);
      }
      if (this.retirementComplete && this.queryReferences === 0 && !this.queryPoisoned) {
        this.destroy();
      }
    };
    return Object.freeze({
      get valid() {
        return !released && !poisoned && !owner.destroyed && publication.valid && textures.valid;
      },
      isCurrent: (frameCommand: GPUCommandContext): boolean =>
        !released &&
        !poisoned &&
        !owner.destroyed &&
        !owner.stopped &&
        !frameCommand.closed &&
        frameCommand.device === this.graphics.device &&
        publication.valid&&textures.valid&&
        // This lease supplies only immutable material/coverage evaluator inputs;
        // actual current optics is published separately by WorldSceneQuery.
        (this.prepared===null
          ? this.active?.queryMaterialRevision===snapshot.queryMaterialRevision
          : this.prepared.queryMaterialRevision===snapshot.queryMaterialRevision&&
            (this.preparedCommand===frameCommand||this.active?.queryMaterialRevision===snapshot.queryMaterialRevision)),
      revision: snapshot.revision,
      publication: snapshot.publication,
      sources: snapshot.sources,
      bindings: snapshot.bindings,
      release,
      releaseAfter: async (completion: PromiseLike<void>) => {
        try {
          await completion;
        } catch (error) {
          poisoned = true;
          this.queryPoisoned = true;
          // Propagate failure to both physical owners; neither may recycle on
          // a later explicit release or an unrelated successful raster fence.
          await Promise.allSettled([
            publication.releaseAfter(Promise.reject(error)),
            textures.releaseAfter(Promise.reject(error))
          ]);
          throw error;
        }
        release();
      }
    });
  }

  buildGiMaterialSources(lease: NativeSceneResourceLease, coverageOnly = false, secondaryExact = false): {
    readonly slot: number;
    readonly bindingSet: number;
    readonly material: NativeMaterialBindings | null;
    readonly materialConstants: Float32Array<ArrayBuffer> | null;
    readonly coverage: NativeMaterialBindings | null;
    readonly coverageConstants: Float32Array<ArrayBuffer> | null;
    readonly coverageCanonical?:boolean;
    readonly secondaryCanonical?:boolean;
    readonly secondaryOriginal?:NativeMaterialBindings;
    readonly coverageOriginal?:NativeMaterialBindings;
    readonly emissionBound: number;
    readonly unresolvedReason?: number;
    readonly unsupportedInputs?: readonly string[];
  }[] {
    if (!lease.valid) {
      throw new Error("GI material sources require a retained Native publication");
    }
    const sets = this.bindingSets();
    const maxSampled = Number(this.graphics.device.limits.maxSampledTexturesPerShaderStage);
    const maxSamplers = Number(this.graphics.device.limits.maxSamplersPerShaderStage);
    // Only actual scalar MASK graphs, no generic shading/VT union. Rebind via
    // existing native bank/resource ABI; choose a profile only when its exact
    // complete program/resources really merge distinct old physical routes.
    const eligible=secondaryExact?[]:this.materialSources.flatMap((source,index)=>{
      const profile=this.materialProfiles[index],snapshot=lease.sources[index];
      const bindingSet=sets.find(set=>set.id===source.textureBindingSetId);
      if(!profile?.masked||profile.transparent||!snapshot||!bindingSet)return [];
      try{
        const graph=nativeMaterialCoverageProgram(source.graph);
        // Product fields have separate resource limits; preserve original route.
        if(graph.productReads?.some(read=>read.field.constant===undefined)||nativeMaterialVirtualTextures(graph,this.texturePublications).length)return [];
        const banks=nativeMaterialRequiredBanks(graph,bindingSet,source.textureRefs,this.texturePublications);
        const limit=Math.min(16,maxSampled);
        if(banks.length>limit)return [];
        return [{source,index,snapshot,bindingSet,banks,limit}];
      }catch{return [];}
    });
    const coverageChoices=new Map<number,{original:NativeMaterialBindings;candidate:NativeMaterialBindings}>();
    if(eligible.length>1&&!captureAmortizationOff("revert.transport-canonical-coverage-profile")){
      try{
        const profiles=planNativeMaterialPhysicalBanks(eligible.map(({banks,limit})=>({banks,limit})));
        const candidates=eligible.flatMap((e,i)=>{
          try{
            const src={graph:e.source.graph,program:lowerNativeMaterial(e.source.graph),bindingSet:e.bindingSet,
              textureRoutingRefs:e.source.textureRefs,textureMipRanges:this.mipRanges,texturePublications:this.texturePublications,
              packedProducts:this.products??undefined,obtainSampler:(descriptor:GPUSamplerDescriptor)=>this.graphics.samplers.obtain(descriptor),group:1};
            const original=createNativeCoverageBindings(src);
            const candidate=createNativeCoverageBindings({...src,physicalProfile:profiles[i]});
            if(candidate.layoutEntries.filter(x=>x.texture).length>maxSampled||candidate.layoutEntries.filter(x=>x.sampler).length>maxSamplers)return [];
            return [{e,original,candidate}];
          }catch{return [];}
        });
        const unions:(typeof candidates)[]=[];
        for(const candidate of candidates){
          let group=unions.find(items=>sameGiCoverageBinding(items[0]!.candidate,candidate.candidate));
          if(!group){group=[];unions.push(group);}group.push(candidate);
        }
        for(const group of unions){
          const oldRoutes:typeof candidates=[];
          for(const item of group)if(!oldRoutes.some(old=>old.e.snapshot.bindingSet===item.e.snapshot.bindingSet&&sameGiCoverageBinding(old.original,item.original)))oldRoutes.push(item);
          if(oldRoutes.length>1)for(const item of group)coverageChoices.set(item.e.index,{original:item.original,candidate:item.candidate});
        }
      }catch{/* the original complete physical routes remain authoritative */}
    }
    const selectedCoverage=(index:number,original:NativeMaterialBindings|null)=>{
      const choice=coverageChoices.get(index);
      return original&&choice&&sameGiCoverageBinding(original,choice.original)?choice.candidate:original;
    };
    if (coverageOnly) {
      return this.materialSources.map((source, index) => {
        const profile = this.materialProfiles[index]!;
        const snapshot = lease.sources[index];
        if (!profile.masked || profile.transparent) {
          return {
            slot: source.materialSlot,
            bindingSet: snapshot?.bindingSet ?? 0,
            material: null,
            materialConstants: null,
            coverage: null,
            coverageConstants: null,
            emissionBound: 0,
          };
        }
        const bindingSet = sets.find((candidate) => candidate.id === source.textureBindingSetId);
        if (bindingSet === undefined || snapshot === undefined) {
          return {
            slot: source.materialSlot,
            bindingSet: snapshot?.bindingSet ?? 0,
            material: null,
            materialConstants: null,
            coverage: null,
            coverageConstants: null,
            emissionBound: 0,
            unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.missingBindingSet,
          };
        }
        const resolved = giResolveHitMaterialBindings({
          graph: source.graph,
          bindingSet,
          textureRoutingRefs: source.textureRefs,
          textureMipRanges: this.mipRanges,
          texturePublications: this.texturePublications,
          packedProducts: this.products ?? undefined,
          obtainSampler: (descriptor) => this.graphics.samplers.obtain(descriptor),
          group: 1,
        }, true);
        if (!resolved.ok || resolved.coverage === null) {
          return {
            slot: source.materialSlot,
            bindingSet: snapshot.bindingSet,
            material: null,
            materialConstants: null,
            coverage: null,
            coverageConstants: null,
            emissionBound: 0,
            unresolvedReason: resolved.ok
              ? GI_MATERIAL_UNRESOLVED_REASON.missingCoverage
              : GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
            ...(resolved.ok ? {} : { unsupportedInputs: resolved.unsupportedInputs }),
          };
        }
        const coverage=selectedCoverage(index,resolved.coverage)!;
        const program = coverage.program;
        const parameters = snapshot.coverage?.parameters;
        const origin = snapshot.coverage?.program;
        const inputs = snapshot.coverage?.inputs;
        const edits = Object.fromEntries(Object.keys(program.parameterSlots).flatMap((name) =>
          parameters?.[name] === undefined ? [] : [[name, parameters[name]]]));
        const coverageConstants = new Float32Array(program.constants.length + 2 + Math.max(1, program.inputCount) * 4);
        coverageConstants.set(nativeMaterialParameters(program, edits));
        coverageConstants[program.constants.length] = snapshot.raster?.alphaCutoff ?? 0.5;
        if (origin !== undefined && inputs !== undefined) {
          for (const [slot, input] of program.inputs.entries()) {
            const original = origin.inputs.findIndex((entry) => entry.name === input.name && entry.domain === input.domain);
            if (input.domain === "dynamic" && original < 0) {
              throw new Error(`GI input '${input.name}' is absent from its Native publication`);
            }
            if (original >= 0) {
              coverageConstants.set(inputs.subarray(original * 4, original * 4 + 4), program.constants.length + 2 + slot * 4);
            }
          }
        }
        return {
          slot: source.materialSlot,
          bindingSet: snapshot.bindingSet,
          material: null,
          materialConstants: null,
          coverage,
          coverageConstants,
          ...(coverage!==resolved.coverage?{coverageCanonical:true}:{}),
          ...(captureGiCoverageRouteCensus?{coverageOriginal:resolved.coverage}:{}),
          emissionBound: 0,
        };
      });
    }
    const giUberCandidates = this.materialSources.map((source, index) => {
      const mp = this.materialProfiles[index]!;
      const set = sets.find((candidate) => candidate.id === source.textureBindingSetId);
      const baseEligible = !mp.transparent && set !== undefined && isUberStandardMaterial(source.material, mp, source.graph)&&
        (!secondaryExact||(!captureAmortizationOff("revert.transport-exact-secondary-uber")&&uberExactSecondaryNeutralSource(source.material,lease.sources[index]?.parameters)&&
          source.graph.outputs.normalTSValidity===undefined&&source.graph.outputs._eeClosureDistribution===undefined&&source.graph.outputs._eeAuthoredHeight===undefined&&source.graph.outputs._eeAuthoredDeltaGlass===undefined));
      const samples: readonly CanonicalTextureSample[] = baseEligible
        ? compileCanonicalMaterial(source.material).samples
        : [];
      const tier: UberStandardTier = secondaryExact?"fast":baseEligible ? uberStandardMaterialTier(source.material, false) : "fast";
      const usesVt = baseEligible && uberStandardUsesVirtualTextures(samples, tier, this.texturePublications);
      const paddedBc = baseEligible && hasPaddedResidentBcSample(samples, this.texturePublications);
      const exactSlots=!secondaryExact||(uberExactSecondarySamplesQualified(samples)&&samples.every(sample=>{
        const ref=decodeGpuTextureRef(source.textureRefs.get(sample.texture)??0xffffffff);
        const pub=this.texturePublications.get(sample.texture);
        return ref!==null&&ref!==undefined&&ref.routing===GPU_TEXTURE_REF_ROUTING.Identity&&pub!==undefined&&!pub.virtual&&
          (pub.currentMinimumMip??this.mipRanges.get(sample.texture)?.[0]??0)===0;
      }));
      const eligible = baseEligible && !usesVt && !paddedBc && exactSlots;
      return {
        eligible,
        samples,
        tier,
        masked: false,
        bindingSet: set,
        textureRefs: source.textureRefs
      };
    });
    const giUberUnifiedTier: UberStandardTier = giUberCandidates.some((c) => c.eligible && c.tier === "extended")
      ? "extended"
      : "fast";
    const giUberProfile = buildUberStandardSceneProfile(
      giUberCandidates
        .filter((c) => c.eligible && c.bindingSet !== undefined)
        .map((c) => ({
          samples: c.samples,
          tier: giUberUnifiedTier,
          masked: false,
          bindingSet: c.bindingSet!,
          textureRefs: c.textureRefs
        })),
      this.mipRanges,
      this.texturePublications,
      (descriptor) => this.graphics.samplers.obtain(descriptor)
    );
    const giUberMaxCoreBanks = Math.max(
      0,
      giUberProfile.roleSegments.get("base")?.size ?? 0,
      giUberProfile.roleSegments.get("normal")?.size ?? 0,
      giUberProfile.roleSegments.get("orm")?.size ?? 0
    );
    const giUberProfileOk =
      giUberMaxCoreBanks <= 4 &&
      giUberProfile.residentSamplers.length <= 3 &&
      giUberProfile.residentSamplers.length <= maxSamplers;
    const giUberBanksPerSource = giUberCandidates.map((c) =>
      giUberProfileOk && c.eligible && c.bindingSet !== undefined
        ? uberStandardRequiredBanks(
            c.samples,
            giUberUnifiedTier,
            false,
            c.bindingSet,
            c.textureRefs,
            this.texturePublications
          )
        : []
    );
    const giUberPhysicalProfiles = giUberProfileOk
      ? planNativeMaterialPhysicalBanks(
          giUberBanksPerSource.map((banks) => ({ banks, limit: Math.min(16, maxSampled) }))
        )
      : [];
    // An exact secondary Uber variant only replaces an actual *set* of
    // independent old physical routes if byte-identical program, binding
    // layouts and resource identities merge them into fewer dispatches.
    // Singletons retain their existing Native evaluator/PSO and work cost.
    type ExactOld=Extract<ReturnType<typeof giResolveHitMaterialBindings>,{ok:true}>;
    const exactOld=new Map<number,ExactOld>();
    const exactUber=new Map<number,NativeMaterialBindings>();
    const exactCandidate=new Map<number,NativeMaterialBindings>();
    const exactGroups:{bindings:NativeMaterialBindings;indices:number[];old:{set:number;bindings:NativeMaterialBindings}[]}[]=[];
    const samePhysical=(a:NativeMaterialBindings,b:NativeMaterialBindings)=>sameGiCoverageBinding(a,b)&&JSON.stringify(a.layoutEntries)===JSON.stringify(b.layoutEntries);
    const makeGiUber=(index:number,bindingSet:TextureBindingSet)=>{const source=this.materialSources[index]!,cand=giUberCandidates[index]!,physical=giUberPhysicalProfiles[index]!;
      return createUberStandardMaterialBindings({
        material:source.material,samples:cand.samples,tier:giUberUnifiedTier,masked:false,usesVt:false,secondaryPoint:secondaryExact,
        bindingSet,physicalProfile:physical,sceneProfile:giUberProfile,textureRoutingRefs:source.textureRefs,
        textureMipRanges:this.mipRanges,texturePublications:this.texturePublications,obtainSampler:(descriptor)=>this.graphics.samplers.obtain(descriptor),
        group:1,visibility:GPUShaderStage.COMPUTE
      });
    };
    if(secondaryExact&&giUberProfileOk)for(let index=0;index<this.materialSources.length;index++){
      const source=this.materialSources[index]!,profile=this.materialProfiles[index]!,snapshot=lease.sources[index],cand=giUberCandidates[index],physical=giUberPhysicalProfiles[index];
      const bindingSet=sets.find(s=>s.id===source.textureBindingSetId);
      if(!snapshot||!bindingSet||!cand?.eligible||!physical||physical.banks.length>Math.min(16,maxSampled))continue;
      const old=giResolveHitMaterialBindings({
        graph:source.graph,bindingSet,textureRoutingRefs:source.textureRefs,textureMipRanges:this.mipRanges,texturePublications:this.texturePublications,
        packedProducts:this.products??undefined,obtainSampler:(descriptor)=>this.graphics.samplers.obtain(descriptor),group:1
      },profile.masked,true,profile.unlit,(name,channel)=>snapshot.parameters?.[name]?.[channel],false);
      if(!old.ok)continue;
      exactOld.set(index,old);
      const uber=makeGiUber(index,bindingSet);exactCandidate.set(index,uber);
      let group=exactGroups.find(g=>samePhysical(g.bindings,uber));
      if(!group){group={bindings:uber,indices:[],old:[]};exactGroups.push(group);}
      group.indices.push(index);
      if(!group.old.some(g=>g.set===snapshot.bindingSet&&sameGiCoverageBinding(g.bindings,old.material)))group.old.push({set:snapshot.bindingSet,bindings:old.material});
    }
    // Old route elimination must include actual noncandidate/unsupported
    // siblings too. Only do this when a possible cost-reducing group exists;
    // these are the same old bindings the final source map otherwise builds.
    if(exactGroups.some(g=>g.old.length>1))for(let i=0;i<this.materialSources.length;i++){
      if(exactOld.has(i))continue;
      const source=this.materialSources[i]!,profile=this.materialProfiles[i]!,snapshot=lease.sources[i],optics=snapshot?.shadowOptics;
      const dielectric=profile.transparent&&optics!==undefined&&(optics.transmission??0)>0;
      const bindingSet=sets.find(s=>s.id===source.textureBindingSetId);
      if(!snapshot||!bindingSet||(profile.transparent&&!dielectric))continue;
      const old=giResolveHitMaterialBindings({graph:source.graph,bindingSet,textureRoutingRefs:source.textureRefs,
        textureMipRanges:this.mipRanges,texturePublications:this.texturePublications,packedProducts:this.products??undefined,
        obtainSampler:(descriptor)=>this.graphics.samplers.obtain(descriptor),group:1},profile.masked,true,profile.unlit,
        (name,channel)=>snapshot.parameters?.[name]?.[channel],dielectric);
      if(old.ok)exactOld.set(i,old);
    }
    for(const group of exactGroups){
      const eliminated=group.old.filter(old=>[...exactOld].every(([i,entry])=>
        lease.sources[i]?.bindingSet!==old.set||!sameGiCoverageBinding(entry.material,old.bindings)||group.indices.includes(i)));
      if(eliminated.length>1)for(const index of group.indices)exactUber.set(index,exactCandidate.get(index)!);
    }
    return this.materialSources.map((source, index) => {
      const profile = this.materialProfiles[index]!;
      const snapshot = lease.sources[index];
      const optics=snapshot?.shadowOptics;
      // Only actual authored refractive transmission enters the optional exact
      // profile. Ordinary OIT/Separate and legacy shading remain separate.
      const secondaryDielectric=secondaryExact&&profile.transparent&&
        optics!==undefined&&(optics.transmission??0)>0;
      if (profile.transparent&&!secondaryDielectric) {
        return {
          slot: source.materialSlot,
          bindingSet: snapshot?.bindingSet ?? 0,
          material: null,
          materialConstants: null,
          coverage: null,
          coverageConstants: null,
          emissionBound: 0,
          unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.transparent,
        };
      }
      const bindingSet = sets.find((candidate) => candidate.id === source.textureBindingSetId);
      if (bindingSet === undefined || snapshot === undefined) {
        return {
          slot: source.materialSlot,
          bindingSet: snapshot?.bindingSet ?? 0,
          material: null,
          materialConstants: null,
          coverage: null,
          coverageConstants: null,
          emissionBound: 0,
          unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.missingBindingSet,
        };
      }
      const giCand = giUberCandidates[index]!;
      const giPhys = giUberPhysicalProfiles[index];
      const useGiUber = !secondaryExact&&
        giUberProfileOk &&
        giCand.eligible &&
        giPhys !== undefined &&
        giPhys.banks.length <= Math.min(16, maxSampled);
      let resolved: ReturnType<typeof giResolveHitMaterialBindings>;
      const oldExact=secondaryExact?exactOld.get(index):undefined;
      const selectedExact=secondaryExact?exactUber.get(index):undefined;
      if(oldExact){
        resolved=selectedExact?{...oldExact,material:selectedExact}:oldExact;
      }else if (useGiUber) {
        const uberMat = createUberStandardMaterialBindings({
          material: source.material,
          samples: giCand.samples,
          tier: giUberUnifiedTier,
          masked: false,
          usesVt: false,
          secondaryPoint:secondaryExact,
          bindingSet,
          physicalProfile: giPhys,
          sceneProfile: giUberProfile,
          textureRoutingRefs: source.textureRefs,
          textureMipRanges: this.mipRanges,
          texturePublications: this.texturePublications,
          obtainSampler: (descriptor) => this.graphics.samplers.obtain(descriptor),
          group: 1,
          visibility: GPUShaderStage.COMPUTE
        });
        if (profile.masked) {
          const covRes = giResolveHitMaterialBindings({
            graph: source.graph,
            bindingSet,
            textureRoutingRefs: source.textureRefs,
            textureMipRanges: this.mipRanges,
            texturePublications: this.texturePublications,
            packedProducts: this.products ?? undefined,
            obtainSampler: (descriptor) => this.graphics.samplers.obtain(descriptor),
            group: 1,
          }, true);
          resolved = covRes.ok
            ? { ok: true, material: uberMat, coverage: covRes.coverage }
            : covRes;
        } else {
          resolved = { ok: true, material: uberMat, coverage: null };
        }
      } else {
        resolved = giResolveHitMaterialBindings({
          graph: source.graph,
          bindingSet,
          textureRoutingRefs: source.textureRefs,
          textureMipRanges: this.mipRanges,
          texturePublications: this.texturePublications,
          packedProducts: this.products ?? undefined,
          obtainSampler: (descriptor) => this.graphics.samplers.obtain(descriptor),
          group: 1,
        }, profile.masked, secondaryExact, secondaryExact&&profile.unlit,
          secondaryExact?(name,channel)=>snapshot.parameters?.[name]?.[channel]:undefined,secondaryDielectric);
      }
      if (!resolved.ok) {
        return {
          slot: source.materialSlot,
          bindingSet: snapshot.bindingSet,
          material: null,
          materialConstants: null,
          coverage: null,
          coverageConstants: null,
          emissionBound: 0,
          unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
          unsupportedInputs: resolved.unsupportedInputs,
        };
      }
      const constants = (bindings: NativeMaterialBindings, coverage: boolean) => {
        const program = bindings.program;
        const parameters = coverage ? snapshot.coverage?.parameters : snapshot.parameters;
        const origin = coverage ? snapshot.coverage?.program : snapshot.program;
        const inputs = coverage ? snapshot.coverage?.inputs : snapshot.inputs;
        const edits = Object.fromEntries(Object.keys(program.parameterSlots).flatMap((name) =>
          parameters?.[name] === undefined ? [] : [[name, parameters[name]]]));
        const sourceWords=program.constants.length + 2 + Math.max(1, program.inputCount)*4;
        const dielectric=program.secondaryDielectric===true&&!coverage;
        const result=new Float32Array(sourceWords+(dielectric?8:0));
        if(dielectric){
          if(!optics||optics.transmission===undefined)throw new Error("Missing actual dielectric optics source");
          result.set(giSecondaryOpticsWords(optics,source.material.appearance_definition===undefined),sourceWords);
        }
        result.set(nativeMaterialParameters(program, edits));
        result[program.constants.length] = snapshot.raster?.alphaCutoff ?? 0.5;
        if (origin !== undefined && inputs !== undefined) {
          for (const [slot, input] of program.inputs.entries()) {
            const original = origin.inputs.findIndex((entry) => entry.name === input.name && entry.domain === input.domain);
            if (input.domain === "dynamic" && original < 0) {
              throw new Error(`GI input '${input.name}' is absent from its Native publication`);
            }
            if (original >= 0) {
              result.set(inputs.subarray(original * 4, original * 4 + 4), program.constants.length + 2 + slot * 4);
            }
          }
        }
        return result;
      };
      const materialConstants = constants(resolved.material, false);
      const coverage=selectedCoverage(index,resolved.coverage);
      return {
        slot: source.materialSlot,
        bindingSet: snapshot.bindingSet,
        material: resolved.material,
        materialConstants,
        ...(selectedExact?{secondaryCanonical:true}:{}),
        ...(secondaryExact&&captureGiCoverageRouteCensus?{secondaryOriginal:oldExact?.material??resolved.material}:{}),
        coverage,
        coverageConstants: coverage === null ? null : constants(coverage, true),
        ...(coverage!==resolved.coverage?{coverageCanonical:true}:{}),
        ...(!secondaryExact&&captureGiCoverageRouteCensus&&resolved.coverage?{coverageOriginal:resolved.coverage}:{}),
        emissionBound: giEmissionBound(source, resolved.material.program, materialConstants),
      };
    });
  }

  get viewDependentCoverage(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.viewDependentCoverage ?? false;
  }

  /** Lighting demand follows the same candidate/commit owner as native code. */
  get hasTransparency(): boolean {
    return ((this.prepared ?? this.candidate ?? this.active)?.publication.transparentRoutes.length ?? 0) > 0;
  }

  get hasOit(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.publication.hasOitRoutes ?? false;
  }

  get hasSeparateTranslucency(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.publication.hasSeparateTranslucencyRoutes ?? false;
  }

  get hasRefractiveTransmission(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.publication.hasRefractiveTransmission ?? false;
  }

  get hasMask(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.hasMask ?? false;
  }

  get hasOpaqueLit(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.hasOpaqueLit ?? false;
  }

  get hasLit(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.hasLit ?? false;
  }

  get hasWindAnimated(): boolean {
    return this.materialProfiles.some((profile) => profile.wind);
  }

  /** True when any opaque lit material authors extended OpenPBR 1.1 closure terms (emissive / coat / translucency / EON / thin-film / F82 / fuzz / anisotropy).
   * Weather and non-translucent foliage never trigger extended closure allocation (`weatherAllocatedClosureSlabs === 0`). */
  get hasDeferredExtended(): boolean {
    return this.hasDeferredEon || this.hasDeferredSlab1;
  }

  private get deferredClosureSources():readonly NativeMaterialPublicationSource[] {
    return (this.prepared??this.candidate??this.active)?.sources??[];
  }
  get hasDeferredIndependent():boolean {return this.deferredClosureSources.some(s=>s.raster?.independentSource===true);}
  get hasDeferredFractionalF90():boolean {return this.deferredClosureSources.some(s=>s.raster?.fractionalF90===true);}
  get hasReflectionF90Lobes():boolean{return this.deferredClosureSources.some(s=>s.raster?.reflectionF90===true);}
  get hasDirectionalTransportSource():boolean{return this.deferredClosureSources.some(s=>s.surfaceSummary?.fractionalTransport!==undefined||s.surfaceSummary?.independentTransport!==undefined||s.surfaceSummary?.directionalTransport!==undefined);}
  get hasDeferredF90Tail():boolean{return this.deferredClosureSources.some(s=>s.raster?.fractionalF90Tail===true);}
  get hasDeferredEon():boolean {return this.deferredClosureSources.some(s=>s.raster?.extendedEon===true);}
  get hasDeferredSlab1():boolean {return this.deferredClosureSources.some(s=>s.raster?.extendedSlab1===true);}
  get hasDeferredSlab2():boolean {return this.deferredClosureSources.some(s=>s.raster?.extendedSlab2===true);}
  private readonly secondaryOpticalBySources=new WeakMap<readonly NativeMaterialPublicationSource[],ReadonlyMap<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryOpticalKind>>();
  /** Actual immutable source optics: exactly the same f32 thickness and authenticated delta discriminator as secondary Native evaluation. */
  get secondaryOpticalSlots():ReadonlyMap<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryOpticalKind>|null{
    const s=this.prepared??this.candidate??this.active;if(!s||s.bootstrap)return null;
    let cached=this.secondaryOpticalBySources.get(s.sources);if(cached)return cached;
    const result=new Map<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryOpticalKind>();
    for(const src of s.sources)result.set(src.materialSlot,classifySecondaryOpticalSource(src.shadowOptics,src.surfaceSummary?.authoredDeltaGlass===true));
    this.secondaryOpticalBySources.set(s.sources,result);return result;
  }
  /** Uniform actual Native bulk medium, not a surface roughness proxy.
   * All required source field equalities use the frozen publication values. */
  private readonly uniformMediumBySources=new WeakMap<readonly NativeMaterialPublicationSource[],ReadonlyMap<number,readonly[number,number,number,number]>>();
  get secondaryUniformMediumSlots():ReadonlyMap<number,readonly[number,number,number,number]>|null{
    const s=this.prepared??this.candidate??this.active;if(!s||s.bootstrap)return null;
    const prior=this.uniformMediumBySources.get(s.sources);if(prior)return prior;
    const result=new Map<number,readonly[number,number,number,number]>();
    for(const src of s.sources){
      const source=this.materialSources.find(x=>x.materialSlot===src.materialSlot),opt=src.shadowOptics;
      if(!source||!opt||classifySecondaryOpticalSource(opt,src.surfaceSummary?.authoredDeltaGlass===true)!=="solid"||
         src.coverage||src.raster?.alphaMask||src.raster?.alphaHash||src.surfaceSummary?.authoredDeltaGlass||
         src.program.textureQueries.length>0||src.program.productQueries.length>0||
         !Number.isFinite(opt.ior)||opt.ior<1||opt.ior>=100||!opt.sigmaA.every(v=>Number.isFinite(v)&&v>=0)||
         Math.fround(opt.dispersion??0)!==0)continue;
      const eq=(name:string,expected:readonly number[],neutral:readonly number[]=expected)=>source.graph.outputs[name]===undefined
        ?expected.every((v,j)=>Math.fround(v)===Math.fround(neutral[j]!))
        :appearanceFieldEquals(source.graph,name,expected,(key,channel)=>src.parameters?.[key]?.[channel]);
      if(!eq("ior",[opt.ior],[1.5])||!eq("alpha",[1])||!eq("metallic",[0])||!eq("coatWeight",[0])||
        !eq("anisotropyStrength",[0])||!eq("f82Tint",[1,1,1])||!eq("diffuseRoughness",[0])||
        !eq("specularWeight",[1])||!eq("specularColor",[1,1,1])||
        !eq("thinFilmWeight",[0])||!eq("fuzzWeight",[0])||!eq("translucencyWeight",[0]))continue;
      result.set(src.materialSlot,Object.freeze([Math.fround(opt.sigmaA[0]),Math.fround(opt.sigmaA[1]),Math.fround(opt.sigmaA[2]),Math.fround(opt.ior)]));
    }
    this.uniformMediumBySources.set(s.sources,result);return result;
  }
  private readonly uniformInterfaceBySources=new WeakMap<readonly NativeMaterialPublicationSource[],ReadonlyMap<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryUniformInterface>>();
  /** Stronger than a uniform bulk medium: actual frozen Native graph has a
   * neutral normal map, no emission/AO or extra positive closures, and its
   * true RGB and roughness are constant at a white vertex. The local exact
   * interface still decodes the real current normals and (where used) color;
   * non-white or unqualified material is never substituted. */
  get secondaryUniformInterfaceSlots():ReadonlyMap<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryUniformInterface>|null{
    const s=this.prepared??this.candidate??this.active;
    if(!s||s.bootstrap||s.surfaceWeather||s.hasImpostors)return null;
    const old=this.uniformInterfaceBySources.get(s.sources);if(old)return old;
    const bulk=this.secondaryUniformMediumSlots,result=new Map<number,import("../render/gi/SecondaryMediumBounds.js").SecondaryUniformInterface>();
    if(bulk)for(const src of s.sources){
      if(!bulk.has(src.materialSlot)||!src.rasterOpticalSource||src.rasterOpticalSource[7]!==6)continue;
      const source=this.materialSources.find(x=>x.materialSlot===src.materialSlot),summary=src.surfaceSummary,opt=src.rasterOpticalSource;
      if(!source||!summary||summary.causticSolidRoughness===undefined||!(opt[4]!>0&&opt[4]!<=1&&opt[5]!>0)||opt[6]!==0)continue;
      const graph=source.graph;
      if(graph.samples.length>0||graph.instructions.some(op=>op.kind==="input"&&op.input!=="vertexColor")||Object.keys(graph.outputs).some(k=>k.startsWith("_ee")))continue;
      const requiresWhite=graph.instructions.some(op=>op.kind==="input"&&op.input==="vertexColor");
      const white={...graph,instructions:graph.instructions.map(op=>op.kind==="input"&&op.input==="vertexColor"?{...op,kind:"constant" as const,value:1,args:[]}:op)};
      const eq=(name:string,expected:readonly number[],neutral:readonly number[]=expected)=>graph.outputs[name]===undefined?expected.every((v,j)=>Math.fround(v)===Math.fround(neutral[j]!)):appearanceFieldEquals(white,name,expected,(key,channel)=>{const v=src.parameters?.[key]?.[channel];return v===undefined?undefined:Math.fround(v);});
      const color=summary.albedo.map(Math.fround),rough=Math.fround(summary.causticSolidRoughness);
      if(!(rough>=.002&&rough<=1)||!color.every(v=>Number.isFinite(v)&&v>=0&&v<=1)||!eq("baseColor",color,[1,1,1])||!eq("roughness",[rough],[.05])||
          !eq("normalTS",[0,0,1])||!eq("normalTSValidity",[1])||!eq("emissive",[0,0,0])||!eq("occlusion",[1])||!eq("transmission",[0]))continue;
      // Actual lowered Standard baseColor has one component-wise vertex
      // multiply per RGB channel, not a generic arbitrary graph. Prove that
      // exact structure and that all other live closure factors are independent
      // of the vertex. Preserve even f32 interpolation rounding and nonwhite
      // authored colors rather than incorrectly demanding an approximate white.
      const rootColor=graph.outputs.baseColor;
      const vertexMultiply=rootColor?.length===3&&rootColor.every((id,c)=>{
        const op=graph.instructions[id];if(op?.kind!=="operation"||op.op!=="multiply"||op.args.length!==2)return false;
        const nodes=op.args.map(j=>graph.instructions[j]!);const vertex=nodes.findIndex(v=>v.kind==="input"&&v.input==="vertexColor"&&v.channel===c);
        return vertex>=0&&["parameter","constant"].includes(nodes[1-vertex]!.kind);
      });
      const readsVertex=(id:number):boolean=>{const n=graph.instructions[id];return !!n&&(n.kind==="input"&&n.input==="vertexColor"||n.args.some(readsVertex));};
      const scalarFields=["alpha","metallic","ior","coatWeight","anisotropyStrength","f82Tint","diffuseRoughness","specularWeight","specularColor","thinFilmWeight","fuzzWeight","translucencyWeight","normalTS","normalTSValidity","emissive","occlusion","transmission","roughness"];
      const mode=requiresWhite?(vertexMultiply&&scalarFields.every(f=>!graph.outputs[f]?.some(readsVertex))?2:1):0;
      result.set(src.materialSlot,Object.freeze([color[0]!,color[1]!,color[2]!,rough,opt[4]!,opt[5]!,mode]));
    }
    this.uniformInterfaceBySources.set(s.sources,result);return result;
  }
  private readonly secondaryCoatByPublication = new WeakMap<GpuNativeMaterialPublication,ReadonlyMap<number,boolean>>();
  /** Actual Native prepared closure source, not live mutable StandardMaterial. */
  get secondaryCoatSlots():ReadonlyMap<number,boolean>|null{
    const s=this.prepared??this.candidate??this.active;
    if(!s||s.bootstrap||s.surfaceWeather||s.hasImpostors)return null;
    let slots=this.secondaryCoatByPublication.get(s.publication);
    if(!slots){
      const values=new Map<number,boolean>();
      for(const src of s.sources){if(!src.raster)return null;values.set(src.materialSlot,((src.raster.extendedTileFlags??0)&2)!==0);}
      slots=values;this.secondaryCoatByPublication.set(s.publication,slots);
    }
    return slots;
  }
  /** Conservative lower bound of the actual native deferred RT1 roughness.
   * Frozen scalar roots only; independent/material/weather variants cannot
   * establish a base-only proof. Native normal AA and coat broadening increase
   * roughness, but the source code and quantization proof below own exclusion. */
  private readonly reflectionRoughnessByPublication=new WeakMap<GpuNativeMaterialPublication,ReadonlyMap<number,number>>();
  get primaryReflectionRoughnessLowerSlots():ReadonlyMap<number,number>|null {
    const s=this.prepared??this.candidate??this.active;
    if(!s||s.bootstrap||s.surfaceWeather||s.hasImpostors)return null;
    const old=this.reflectionRoughnessByPublication.get(s.publication);if(old)return old;
    const result=new Map<number,number>();
    for(const src of s.sources){
      if(!src.raster)return null;
      const source=this.materialSources.find(x=>x.materialSlot===src.materialSlot);
      let lower=0;
      if(source&&source.graph.outputs._eeClosureDistribution===undefined&&((src.raster.extendedTileFlags??0)&2)===0){
        const root=source.graph.outputs.roughness;
        if(root===undefined)lower=1;
        else if(root.length===1){
          const x=source.graph.instructions[root[0]!]!;
          const v=x.kind==="constant"?x.value:x.kind==="parameter"?(src.parameters?.[x.parameter!]?.[x.channel??0]??x.value):undefined;
          if(v!==undefined&&Number.isFinite(v))lower=Math.max(0.002,Math.min(1,Math.fround(v)));
        }
      }
      result.set(src.materialSlot,lower);
    }
    this.reflectionRoughnessByPublication.set(s.publication,result);return result;
  }
  get hasDeferredCoat():boolean {return Boolean((this.prepared??this.candidate??this.active)?.surfaceWeather)||this.deferredClosureSources.some(s=>((s.raster?.extendedTileFlags??0)&2)!==0);}
  get hasDeferredTranslucency():boolean {return this.deferredClosureSources.some(s=>((s.raster?.extendedTileFlags??0)&4)!==0);}
  get hasDeferredThinFilm():boolean {return this.deferredClosureSources.some(s=>((s.raster?.extendedTileFlags??0)&16)!==0);}

  get routes(): readonly NativeSurfaceRoute[] {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no routes");
    }
    return snapshot.routes;
  }

  setReflectionProfile(profile: SssrProfile): void {
    if (this.prepared !== null) {
      throw new Error("Native output profile changes require a frame boundary");
    }
    if (this.reflections !== profile) {
      this.reflections = profile;
      this.markFullDirty();
    }
  }

  setAmbientOcclusionProfile(profile: AmbientOcclusionConsumer): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("AO consumer profile changes require a live frame boundary");
    }
    if (this.ambientOcclusion !== profile) {
      this.ambientOcclusion = profile;
      this.markFullDirty();
    }
  }
  get ambientOcclusionProfile(): AmbientOcclusionConsumer {
    return (this.prepared ?? this.candidate ?? this.active)?.ambientOcclusion ?? "off";
  }

  setVsmFilterProfile(mode: VsmFilterMode): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("VSM shader profile changes require a live frame boundary");
    }
    if (this.vsmFilter !== mode) {
      this.vsmFilter = mode;
      this.markFullDirty();
    }
  }

  /** This frame's Final Pixel programs consume FrameProgram `indirect-diffuse`
   * (every non-bootstrap program, W6 S7; without a GI producer the frame binds a
   * neutral 1x1 D, on which Native keeps diffuse IBL exactly). */
  get giConsumed(): boolean {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    return snapshot !== null && !snapshot.bootstrap;
  }

  /** Revision that advances only on authored material content changes or bootstrap->full
   * upgrade, ignoring consumer-only toggles (debug view, AO, VSM, SSSR, clouds). */
  get giContentRevision(): number {
    return (this.prepared??this.active)?.giContentRevision??0;
  }
  /** A previously committed publication can still be drawn while a newer
   * authored material snapshot is compiling. Optical history must never treat
   * that frame's old publication revision as a proof of unchanged source. */
  get currentAuthoredOpticalContent(): boolean {
    const snapshot=this.prepared??this.active;
    return snapshot!==null&&!snapshot.bootstrap&&snapshot.giContentRevision===this.giContentVersion*2+1;
  }

  get reflectionProfile(): SssrProfile {
    return (this.prepared ?? this.candidate ?? this.active)?.reflections ?? "off";
  }

  get bootstrapShading(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.bootstrap ?? false;
  }

  private reconcileTransparentLighting(index:number,snapshot:Snapshot|null):void {
    const captured=snapshot?.sources[index];
    if(!captured)return;
    const row=packNativeLightingRecord(nativeMaterialLightingRecord(this.materialSources[index]!,this.materialProfiles[index]!,captured.program,snapshot!.surfaceWeather));
    if(sameNativeLightingRecord(row,snapshot!.lightingRecords[index]))this.staleTransparentLighting.delete(index);
    else this.staleTransparentLighting.add(index);
  }

  private reconcileCommittedLighting(snapshot:Snapshot):void {
    for(const index of this.observedTransparentLighting){
      this.reconcileTransparentLighting(index,snapshot);
      if(!this.staleTransparentLighting.has(index))this.observedTransparentLighting.delete(index);
    }
    if(this.staleTransparentLighting.size>0)this.dirty=true;
  }

  get committedBootstrapShading(): boolean {
    return this.active?.bootstrap ?? false;
  }

  /** True when a non-bootstrap active publication is ready to keep rendering while a hot-toggle candidate compiles. */
  get activeSnapshotReady(): boolean {
    return (
      this.active !== null &&
      this.active.ready &&
      !this.active.bootstrap &&
      this.staleTransparentLighting.size===0&&
      this.error === undefined &&
      !this.stopped
    );
  }

  get committedPublication(): GpuNativeMaterialPublication | undefined {
    return this.active?.publication;
  }

  get committedRevision(): number {
    return this.active?.revision ?? 0;
  }

  get committedReflectionProfile(): SssrProfile {
    return this.active?.reflections ?? "off";
  }

  get committedClouds(): boolean {
    return this.active?.clouds ?? false;
  }

  get committedFog(): boolean {
    return this.active?.fog ?? false;
  }

  get committedAmbientOcclusion(): AmbientOcclusionConsumer {
    return this.active?.ambientOcclusion ?? "off";
  }

  get committedVsmFilter(): VsmFilterMode {
    return this.active?.vsmFilter ?? "stable-pcf";
  }

  get committedSurfaceWeather(): boolean {
    return this.active?.surfaceWeather ?? false;
  }

  get committedSurfaceDiagnostic(): boolean {
    return this.active?.surfaceDiagnostic ?? false;
  }

  /** Pending asynchronous compilation promise for a hot-toggle or refresh candidate, if any. */
  get pendingCandidateTask(): Promise<void> | undefined {
    return this.candidateTask ?? this.refresh;
  }

  get fullUpgradeError(): unknown {
    return this.upgradeError;
  }

  private discardCandidate():void{
    if(this.candidate!==null&&this.candidate.publication!==this.active?.publication)this.candidate.publication.abort();
  }

  /** Value-only optical animation cannot chase an async PSO task forever.
   * Only the exact attenuation notification is allowed here; any other change
   * invalidates the proof and retains normal budgeted preparation. The exact
   * current row is written only by the first world's existing frame command,
   * before its optical consumers. The previous submitted command retains queue
   * ordering, and an aborted command drops the staged copies. */
  private tryPrepareImmediateLightingValues():boolean {
    const active=this.active;
    if(!this.onlyFastOpticalChanges||active===null||active.bootstrap||!active.ready||
      this.refresh!==undefined||this.candidateTask!==undefined||
      (this.candidate!==null&&!this.hasCurrentLightingOnlySwitch()))return false;
    const sources=active.sources.slice(),lightingRecords=active.lightingRecords.slice();
    const patches:{slot:number;row:Uint32Array}[]=[];
    for(const index of this.observedTransparentLighting){
      const source=this.materialSources[index],captured=active.sources[index],old=active.lightingRecords[index];
      if(!source||!captured||!old||!this.materialProfiles[index]!.transparent)return false;
      const lighting=nativeMaterialLightingRecord(source,this.materialProfiles[index]!,captured.program,active.surfaceWeather);
      const row=packNativeLightingRecord(lighting);
      if(sameNativeLightingRecord(row,old))continue;
      // Attenuation edits may change absorption only. Any other actual physical
      // word change is a failed narrow proof and must use the full publisher.
      if(!row.subarray(3).every((word,i)=>word===old[i+3]))return false;
      // Main/coverage material data and its value revision are unchanged.
      sources[index]={...captured,...lighting,...(captured.rasterOpticalSource?{rasterOpticalSource:Float32Array.of(...lighting.shadowOptics!.sigmaA,...captured.rasterOpticalSource.subarray(3))}:{})};
      lightingRecords[index]=row;patches.push({slot:captured.materialSlot,row});
    }
    if(patches.length===0){
      this.discardCandidate();this.candidate=null;this.dirty=false;this.onlyFastOpticalChanges=false;
      this.reconcileCommittedLighting(active);return true;
    }
    if(active.publication.shadowOpticsBuffer===null)return false;
    // Do not invalidate the VSM/GraphKey by inventing a new immutable
    // appearance directory for an absorption-only change.
    const next:Snapshot={...active,opticsRevision:this.nextOpticsRevision++,opticalPatches:patches,
      giContentRevision:this.giContentVersion*2+1,lightingOnlyBaseRevision:active.revision,
      sources,lightingRecords,ready:true};
    this.discardCandidate();this.candidate=next;this.dirty=false;this.onlyFastOpticalChanges=false;
    return true;
  }

  /** No GPU work/control readback. A not-yet-ready candidate defers the entire tick. */
  canPrepareFrame(allowFullUpgrade = true): boolean {
    if (this.error !== undefined) {
      throw this.error;
    }
    if (!this.resident || this.stopped || this.prepared !== null) {
      throw new Error("Native scene is unavailable or already prepared");
    }
    if (this.active!.bootstrap) {
      if (this.dirty && this.candidate !== null) {
        this.discardCandidate();
        this.candidate = null;
      }
      if (this.upgrade?.ready) {
        if (this.dirty) {
          this.upgrade.publication.abort();
          this.upgrade = null;
        } else if (allowFullUpgrade) {
          this.candidate = this.upgrade;
          this.upgrade = null;
        }
      }
      if (this.candidate !== null) return true;
      if (this.surfaceDiagnostic) {
        if (this.upgradeError !== undefined) throw this.upgradeError;
        return false;
      }
      return true;
    }
    if(this.dirty&&this.tryPrepareImmediateLightingValues())return true;
    const current = this.candidate ?? this.active!;
    const reflectionMismatch =
      (this.reflections === "off") !== (current.reflections === "off") &&
      (current.hasOpaqueLit || current.reflections !== "off");
    const aoMismatch = current.ambientOcclusion !== this.ambientOcclusion;
    const diagnosticMismatch = current.surfaceDiagnostic !== this.surfaceDiagnostic;
    const weatherMismatch = current.surfaceWeather !== this.surfaceWeather;
    const structuralMismatch = reflectionMismatch || aoMismatch || diagnosticMismatch || weatherMismatch;
    const staleLighting=this.staleTransparentLighting.size>0;
    if(this.refresh)return !structuralMismatch&&!staleLighting;
    if(!this.dirty&&staleLighting&&current===this.active)this.dirty=true;
    if(!this.dirty)return current.ready&&!structuralMismatch&&(!staleLighting||current!==this.active);
    if (this.budgetedPreparation) {
      if (!this.refresh) {
        this.refresh = this.refreshSnapshot().finally(() => {
          this.refresh = undefined;
        });
      }
      return !structuralMismatch&&!staleLighting;
    }
    const next = this.snapshot(this.candidate ?? this.active!);
    this.dirty = false;this.onlyFastOpticalChanges=false;
    if (next !== this.candidate && next !== this.active) {
      this.discardCandidate();
      this.candidate = next;
      const task = Promise.all([next.publication.ready, this.prepareRasterPrograms(next)]).then(
        () => {
          next.ready = true;
        },
        (error: unknown) => {
          if (this.candidate === next && !this.stopped) {
            this.error = error;
          }
        }
      );
      const candTask: Promise<void> = task.finally(() => {
        if (this.candidateTask === candTask) {
          this.candidateTask = undefined;
        }
      });
      this.candidateTask = candTask;
    }
    return (this.candidate ?? this.active!).ready;
  }

  get fullUpgradePublication(): GpuNativeMaterialPublication | undefined {
    return this.upgrade?.ready ? this.upgrade.publication : undefined;
  }

  get fullUpgradeRevision(): number | undefined {
    return this.upgrade?.ready ? this.upgrade.revision : undefined;
  }

  /**
   * Dev-only transactional shader hot-swap (0 overhead when uncalled).
   * Pre-validates every unique generated WGSL module via getCompilationInfo()
   * BEFORE admitting to AppearanceProgramRegistry so syntax errors never poison
   * the live scene or registry and roll back atomically.
   */
  async hotSwapShaderBuilders(overrides: {
    readonly surfaceDescriptors?: typeof nativeSurfacePublicationDescriptors;
    readonly transparencyDescriptor?: typeof nativeTransparencyDescriptor;
  }): Promise<{ readonly recompiledBins: number; readonly revision: number; readonly bootstrap: boolean }> {
    if (this.stopped || !this.resident || !this.active) {
      throw new Error("Native material scene is not resident");
    }
    const prevSurface = this.surfaceDescriptorBuilder;
    const prevTransparency = this.transparencyDescriptorBuilder;
    const prevDescriptors = this.descriptors;
    const bootstrap = this.active.bootstrap;
    const previous = this.candidate ?? this.active;
    const nextSurface = overrides.surfaceDescriptors ?? prevSurface;
    const nextTransparency = overrides.transparencyDescriptor ?? prevTransparency;

    // Step 1: Pre-flight WGSL compilation check on candidate descriptors without
    // touching AppearanceProgramRegistry (which permanently halts on failure).
    const preflightSources = new Set<string>();
    const preflightDevice = this.graphics.device;
    const prevDescriptorsSnap = new Map(this.descriptors);
    this.surfaceDescriptorBuilder = nextSurface;
    this.transparencyDescriptorBuilder = nextTransparency;
    this.descriptors = new Map();

    let snapshot: Snapshot | undefined;
    try {
      // Collect candidate WGSL sources by running the pure CPU descriptor builders
      // on the currently published sources before creating any GPU publication.
      const prevSources = previous.sources;
      const preflightLimit = this.graphics.device.limits;
      const seenKeys = new Set<string>();
      for (let index = 0; index < prevSources.length; index++) {
        const src = prevSources[index]!;
        const profileMeta = this.materialProfiles[index];
        const binding = this.materialBindings[index]?.bindings;
        if (!profileMeta || !binding) {
          continue;
        }
        if (profileMeta.transparent) {
          const td = nextTransparency(src.program, binding.layoutEntries, {
            indirectFirstInstance: preflightDevice.features.has("indirect-first-instance" as GPUFeatureName),
            unlit: profileMeta.unlit,
            physical: this.physicalSun,
            vsmFilter: this.vsmFilter,
            layers: "shade",
            clouds: this.clouds,
            fog: this.fog,
            fogRgbExtinction:this.fogRgbExtinction
          });
          preflightSources.add(td.source);
          continue;
        }
        const materialTextureCount = binding.layoutEntries.filter((entry) => entry.texture !== undefined).length;
        const deferredLighting =
          !bootstrap &&
          !this.surfaceDiagnostic &&
          !profileMeta.unlit &&
          (this.graphics.diagnosticExperiment.nativeCostSlice ?? "G") === "G" &&
          !this.graphics.diagnosticExperiment.nativeVtProbe;
        const diagnosticTrim = this.surfaceDiagnostic;
        const localShadows =
          !bootstrap &&
          this.localLights &&
          !profileMeta.unlit &&
          (deferredLighting ||
            (diagnosticTrim ? 6 : 10) + materialTextureCount <= preflightLimit.maxSampledTexturesPerShaderStage);
        const localContactShadows =
          localShadows &&
          !diagnosticTrim &&
          (deferredLighting || 11 + materialTextureCount <= preflightLimit.maxSampledTexturesPerShaderStage);
        const mat = this.materialSources[index]?.material;
        const foliageOptics =
          !diagnosticTrim &&
          (this.hasImpostors ||
            ((profileMeta.wind || profileMeta.masked || profileMeta.sides === 2) &&
              Boolean(
                mat &&
                  (mat.translucency_weight > 0.01 ||
                    mat.appearance_inputs.get("translucencyWeight") !== undefined)
              )));
        const baseShaderProfile: NativeSurfaceShaderProfile = {
          diagnostic: this.surfaceDiagnostic,
          bootstrap,
          compact: true,
          clouds: this.clouds && !diagnosticTrim,
          reflections: this.reflections,
          reflectionF90:previous.sources.some(s=>s.raster?.reflectionF90===true),
          unlit: profileMeta.unlit,
          reactive: true,
          finalPixel: true,
          deferredLighting,
          surfaceWeather: this.surfaceWeather && !diagnosticTrim,
          foliageOptics,
          globalIllumination: !bootstrap && !diagnosticTrim,
          localLights: this.localLights,
          localShadows,
          localContactShadows,
          vsmFilter: this.vsmFilter,
          ambientOcclusion: bootstrap || diagnosticTrim ? "off" : this.ambientOcclusion,
          physicalSun: this.physicalSun && !profileMeta.unlit,
          wind: profileMeta.wind,
          bankCount: this.geometryBankCount,
          costSlice: this.graphics.diagnosticExperiment.nativeCostSlice,
          ...(this.graphics.diagnosticExperiment.nativeVtProbe
            ? { vtProbe: this.graphics.diagnosticExperiment.nativeVtProbe }
            : {})
        };
        const windFitsMicroVis =
          !profileMeta.wind ||
          5 + this.geometryBankCount <= Number(this.graphics.device.limits.maxStorageBuffersPerShaderStage);
        // Card G.2 Roofline: decouple V5 vertex decompression into chunked MicroVisAttrInterpolate
        // specifically for VT material kernels (which carry the 84.6 KB software page-table lookup);
        // non-VT resident compute kernels avoid the 64 B/px DRAM round-trip and empty-chunk indirect tax
        // (including zero +0.55 ms empty-chunk jump when toggling surfaceWeather on non-VT scenes).
        const benefitsFromMicroVis = Boolean(src.program.virtualTextures);
        const microVisAttr =
          deferredLighting &&
          benefitsFromMicroVis &&
          windFitsMicroVis &&
          canUseMicroVisAttr(src.program, baseShaderProfile);
        const shaderProfile: NativeSurfaceShaderProfile = {
          ...baseShaderProfile,
          compact: microVisAttr || previous.publication.bins.length > 1,
          microVisAttr
        };
        const dedupKey = `${src.program.key}|${JSON.stringify([binding.layoutEntries, shaderProfile])}`;
        if (seenKeys.has(dedupKey)) {
          continue;
        }
        seenKeys.add(dedupKey);
        const built = nextSurface(src.program, binding.layoutEntries, shaderProfile, preflightLimit);
        if (built.descriptor?.source) {
          preflightSources.add(built.descriptor.source);
        }
      }

      const preflightErrors: string[] = [];
      for (const code of preflightSources) {
        preflightDevice.pushErrorScope("validation");
        const module = preflightDevice.createShaderModule({
          label: "ECP/native-surface-hotswap-preflight",
          code
        });
        const [info, scopeErr] = await Promise.all([
          module.getCompilationInfo(),
          preflightDevice.popErrorScope()
        ]);
        for (const msg of info.messages) {
          if (msg.type === "error") {
            const codeLines = code.split("\n");
            const snippet = codeLines[msg.lineNum - 1]?.trim() ?? "";
            preflightErrors.push(
              `WGSL ${msg.lineNum}:${msg.linePos} ${msg.message}${snippet ? ` | ${snippet}` : ""}`
            );
          }
        }
        if (scopeErr !== null && preflightErrors.length === 0) {
          preflightErrors.push(scopeErr.message);
        }
      }
      if (preflightErrors.length > 0) {
        throw new Error(`NativeSurface WGSL pre-flight failed:\n${preflightErrors.slice(0, 8).join("\n")}`);
      }

      // Step 2: Pre-flight passed; build and compile real transactional Snapshot.
      const hotSwapScope: CompilationScope = {
        caller: "GpuNativeMaterialScene.hotSwap",
        phase: "runtime-demand"
      };
      const builtSnapshot = await this.buildSnapshot(bootstrap, previous, hotSwapScope);
      if (!builtSnapshot) {
        throw new Error("Native material scene cancelled during hot-swap");
      }
      snapshot = builtSnapshot;
      await Promise.all([builtSnapshot.publication.ready, this.prepareRasterPrograms(builtSnapshot, hotSwapScope)]);
      if (this.stopped) {
        builtSnapshot.publication.abort();
        throw new Error("Native material scene stopped during hot-swap");
      }
      this.discardCandidate();
      builtSnapshot.ready = true;
      this.candidate = builtSnapshot;
      if (bootstrap && this.upgrade) {
        this.upgrade.publication.abort();
        this.upgrade = null;
      }
      this.dirty = false;
      for (const listener of this.listeners) {
        listener();
      }
      return {
        recompiledBins: builtSnapshot.publication.bins.length,
        revision: builtSnapshot.revision,
        bootstrap
      };
    } catch (error) {
      this.surfaceDescriptorBuilder = prevSurface;
      this.transparencyDescriptorBuilder = prevTransparency;
      this.descriptors = prevDescriptorsSnap.size > 0 ? prevDescriptorsSnap : prevDescriptors;
      if (snapshot && !snapshot.ready) {
        snapshot.publication.abort();
      }
      throw error;
    }
  }

  private async refreshSnapshot(): Promise<void> {
    let snapshot: Snapshot | undefined;
    this.dirty = false;this.onlyFastOpticalChanges=false;
    const refreshScope: CompilationScope = {
      caller: "GpuNativeMaterialScene.refresh",
      phase: "material-upgrade",
      dependencies: PipelineCompilationQueue.forDevice(this.graphics.device!).captureScope()?.dependencies
    };
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.stopped || this.dirty) {
        return;
      }
      const previous = this.candidate ?? this.active!;
      snapshot = await this.buildSnapshot(false, previous, refreshScope);
      if (!snapshot || snapshot === previous) {
        return;
      }
      if (this.stopped || this.dirty) {
        return;
      }
      this.refreshingSnapshot = snapshot;
      await Promise.all([snapshot.publication.ready, this.prepareRasterPrograms(snapshot, refreshScope)]);
      if (this.stopped || this.dirty) {
        return;
      }
      this.discardCandidate();
      snapshot.ready = true;
      this.candidate = snapshot;
    } catch (error) {
      if (!this.stopped && !this.dirty) {
        this.error = error ?? new Error("Native Surface refresh failed");
      }
    } finally {
      if (this.refreshingSnapshot === snapshot) {
        this.refreshingSnapshot = undefined;
      }
      if (snapshot && !snapshot.ready) {
        snapshot.publication.abort();
      }
    }
  }

  /** Admit the complete native surface after the bootstrap frame has committed.
   * Lowering yields by CPU time; PSO preparation is asynchronous. Frames keep
   * drawing the committed bootstrap publication until the replacement is
   * completely ready. */
  beginFullUpgrade(): Promise<void> | undefined {
    if (
      !this.active?.bootstrap ||
      this.candidate ||
      this.upgrade ||
      this.upgrading ||
      this.stopped ||
      this.upgradeError !== undefined
    ) {
      return;
    }
    this.upgrading = true;
    this.dirty = false;this.onlyFastOpticalChanges=false;
    const upgradeScope: CompilationScope = {
      caller: "GpuNativeMaterialScene.fullUpgrade",
      phase: "material-upgrade",
      dependencies: PipelineCompilationQueue.forDevice(this.graphics.device!).captureScope()?.dependencies
    };
    const task = this.prepareFullSnapshot(this.active, upgradeScope).finally(() => {
      this.upgrading = false;
      if (this.upgradeTask === task) {
        this.upgradeTask = undefined;
      }
    });
    this.upgradeTask = task;
    return task;
  }

  private async prepareFullSnapshot(previous: Snapshot, scope?: CompilationScope): Promise<void> {
    let snapshot: Snapshot | undefined;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.stopped || this.dirty) return;
      snapshot = await this.buildSnapshot(false, previous, scope);
      if (!snapshot || this.stopped || this.dirty) return;
      this.upgrade = snapshot;
      await Promise.all([snapshot.publication.ready, this.prepareRasterPrograms(snapshot, scope)]);
      if (this.stopped || this.dirty) return;
      snapshot.ready = true;
    } catch (error) {
      if (!this.stopped && !this.dirty) {
        this.upgradeError = error ?? new Error("Native Surface upgrade failed");
      }
    } finally {
      if (snapshot && !snapshot.ready) {
        if (this.upgrade === snapshot) this.upgrade = null;
        snapshot.publication.abort();
      }
    }
  }

  private buildSnapshot(bootstrap: boolean, previous?: undefined, scope?: CompilationScope): Promise<Snapshot>;
  private buildSnapshot(bootstrap: boolean, previous: Snapshot, scope?: CompilationScope): Promise<Snapshot | undefined>;
  private async buildSnapshot(bootstrap: boolean, previous?: Snapshot, scope?: CompilationScope): Promise<Snapshot | undefined> {
    const queue = PipelineCompilationQueue.forDevice(this.graphics.device!);
    const effectiveScope: CompilationScope = scope ?? {
      caller: bootstrap ? "GpuNativeMaterialScene.bootstrap" : "GpuNativeMaterialScene.buildSnapshot",
      phase: bootstrap ? "scene-prepare" : "material-upgrade",
      dependencies: queue.captureScope()?.dependencies
    };
    const iterator = this.snapshotSteps(previous, bootstrap);
    let sliceAt = performance.now();
    for (;;) {
      if (this.stopped) {
        throw new Error("Native scene publication stopped during preparation");
      }
      if (previous && this.dirty) return;
      const step = queue.withScope(effectiveScope, () => iterator.next());
      if (step.done) return step.value;
      if (performance.now() - sliceAt >= 6) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        sliceAt = performance.now();
      }
    }
  }

  private hasCurrentLightingOnlySwitch():boolean {
    const next=this.candidate,active=this.active;
    return next!==null&&next.ready&&active!==null&&active.ready&&!active.bootstrap&&
      next.lightingOnlyBaseRevision===active.revision&&
      next.publication.hasSameReadyPipelines(active.publication);
  }
  /** True only for a ready candidate requiring a real PSO switch. */
  hasReadyCandidateSwitch(): boolean {
    return (
      this.candidate !== null &&
      this.candidate.ready &&
      this.active !== null &&
      !this.active.bootstrap &&
      this.candidate !== this.active&&!this.hasCurrentLightingOnlySwitch()
    );
  }

  /** Awaits any in-flight asynchronous snapshot refresh or full upgrade compilation. */
  async waitForPendingRefresh(): Promise<void> {
    for (let guard = 0; guard < 16 && (this.refresh || this.upgradeTask || this.candidateTask); guard++) {
      const r = this.refresh;
      const u = this.upgradeTask;
      const c = this.candidateTask;
      await Promise.all([r, u, c]);
      if (this.refresh === r && this.upgradeTask === u && this.candidateTask === c) {
        break;
      }
    }
  }

  /** Returns alpha invalidation conservatively; the VSM owner owns its history. */
  prepareFrame(command: GPUCommandContext, allowCandidateSwitch = true): boolean {
    const deferSwitch =
      !allowCandidateSwitch &&
      !this.hasCurrentLightingOnlySwitch()&&
      this.candidate !== null &&
      this.active !== null &&
      this.active.ready &&
      !this.active.bootstrap;
    const selected = deferSwitch ? this.active : (this.candidate ?? this.active);
    if (selected === null || !selected.ready || this.prepared !== null || command.closed) {
      throw new Error("Native scene frame requires a completely ready publication");
    }
    if(selected===this.active&&!selected.bootstrap&&this.staleTransparentLighting.size>0){
      throw new Error("Native frame cannot consume a stale transparent lighting record");
    }
    const opticalUpdate=selected!==this.active&&selected.publication===this.active?.publication;
    if(opticalUpdate){
      const destination=selected.publication.shadowOpticsBuffer;
      if(!destination||!selected.opticalPatches)throw new Error("Optical transaction has no exact update row");
      command.uploadRegions(selected.opticalPatches.map(({slot,row})=>({destination,destinationOffset:slot*48,bytes:new Uint8Array(row.buffer,row.byteOffset,row.byteLength)})));
      const rasterDestination=selected.publication.rasterOpticalSourceBuffer;
      if(rasterDestination){
        const rows=selected.opticalPatches.flatMap(({slot})=>{const row=selected.sources.find(s=>s.materialSlot===slot)?.rasterOpticalSource;return row?[{destination:rasterDestination,destinationOffset:slot*32,bytes:new Uint8Array(row.buffer,row.byteOffset,row.byteLength)}]:[];});
        if(rows.length)command.uploadRegions(rows);
      }
    }
    this.prepared = selected;
    this.preparedCommand = command;
    const changed = selected !== this.active;
    command.onFinished.addOne(() => {
      if (selected !== this.active) {
        if(!opticalUpdate)selected.publication.commit();
        const previous = this.active;
        if (previous !== null&&!opticalUpdate) {
          this.retiring.add(previous);
          void previous.publication.retire(this.lastCompletion).then(
            () => this.retiring.delete(previous),
            () => this.retiring.delete(previous)
          );
        }
        this.active = selected;
        this.reconcileCommittedLighting(selected);
        if (this.candidate === selected) {
          this.candidate = null;
        }
      }
      this.prepared = null;
      this.preparedCommand = null;
      this.lastCompletion = command.gpuDone;
    });
    command.onAborted.addOne(() => {
      this.prepared = null;
      this.preparedCommand = null;
    });
    // Shading mip changes are not coverage changes. Compare the independently
    // lowered alpha dependency, including its resources, values and inputs.
    // Removing MASK also invalidates old shadow coverage.
    return (
      changed &&
      (this.active === null ||
        selected.sources.some((source, index) => nativeCoverageChanged(this.active!.sources[index], source)))
    );
  }

  private snapshot(previous?: Snapshot): Snapshot {
    const iterator = this.snapshotSteps(previous);
    for (;;) {
      const step = iterator.next();
      if (step.done) return step.value;
    }
  }

  private *snapshotSteps(previous?: Snapshot, bootstrap = false): Generator<void, Snapshot> {
    const bindings: NativeMaterialBindings[] = [];
    const unlit: boolean[] = [];
    const sources: Omit<NativeMaterialPublicationSource, "bindingSet" | "descriptor">[] = [];
    const values: Float32Array<ArrayBuffer>[] = [];
    const lightingRecords:Uint32Array[]=[];
    const bindingSets = this.bindingSets();
    const foliageOpticsFor = (sourceIndex: number): boolean => {
      if (this.hasImpostors) {
        return true;
      }
      const mp = this.materialProfiles[sourceIndex]!;
      if (!(mp.wind || mp.masked || mp.sides === 2)) {
        return false;
      }
      const mat = this.materialSources[sourceIndex]!.material;
      return mat.translucency_weight > 0.01 || mat.appearance_inputs.get("translucencyWeight") !== undefined;
    };
    const reflectionF90=!bootstrap&&!this.surfaceDiagnostic&&this.reflections!=="off"&&this.materialSources.some((src,index)=>{
      const mp=this.materialProfiles[index]!;
      if(mp.transparent||mp.unlit)return false;
      const d=nativeDeferredClosureDemand(src);
      return d.fractionalF90||(d.trans&&foliageOpticsFor(index));
    });
    const uberCandidates = this.materialSources.map((source, sourceIndex) => {
      const mp = this.materialProfiles[sourceIndex]!;
      const set = bindingSets.find((s) => s.id === source.textureBindingSetId);
      if (!set) throw new Error("Native material texture set is not resident");
      const baseEligible = isUberStandardMaterial(source.material, mp, source.graph);
      const samples: readonly CanonicalTextureSample[] = baseEligible
        ? compileCanonicalMaterial(source.material).samples
        : [];
      const tier: UberStandardTier = baseEligible
        ? uberStandardMaterialTier(source.material, foliageOpticsFor(sourceIndex))
        : "fast";
      // M1 Unified Uber-VT + Uber-Resident profiles:
      //  1) `uberVtUnifiedProfile`: merges BOTH pure-VT AND mixed `>1K VT + <=1K resident` standard
      //     materials into ONE unified Uber-VT PSO (respecting Core <= 16 sampled textures & <= 4 core banks),
      //     with automatic fallback to `uberVtPureProfile` only if a scene exceeds core bank/sampler limits.
      //  2) `uberResidentProfile`: lean resident-only standard materials (`!usesVt`, <= 4 core banks).
      const usesVt =
        baseEligible && uberStandardUsesVirtualTextures(samples, tier, this.texturePublications);
      const hasResShading =
        baseEligible && uberStandardHasResidentShadingSample(samples, tier, this.texturePublications);
      const paddedBc = baseEligible && hasPaddedResidentBcSample(samples, this.texturePublications);
      const coverageGraph = baseEligible && mp.masked ? nativeMaterialCoverageProgram(source.graph) : undefined;
      const baseSample = baseEligible ? samples.find((s) => s.role === "base") : undefined;
      const readsBaseAlpha = Boolean(
        coverageGraph &&
          baseSample &&
          coverageGraph.samples.some((s) => s.binding.texture === baseSample.texture && (s.readMask & 8) !== 0)
      );
      const basePub = baseSample ? this.texturePublications.get(baseSample.texture) : undefined;
      const vtCoverageReady = !mp.masked || !readsBaseAlpha || !basePub?.virtual || basePub.coverage !== undefined;
      const vtUnifiedEligible = baseEligible && usesVt && !paddedBc && vtCoverageReady;
      const vtPureEligible = vtUnifiedEligible && !hasResShading;
      const residentEligible = baseEligible && !usesVt && !paddedBc;
      return {
        vtUnifiedEligible,
        vtPureEligible,
        residentEligible,
        coverageGraph,
        readsBaseAlpha,
        samples,
        tier,
        masked: mp.masked,
        bindingSet: set,
        textureRefs: source.textureRefs
      };
    });
    const uberResidentProfile = buildUberStandardSceneProfile(
      uberCandidates.filter((c) => c.residentEligible),
      this.mipRanges,
      this.texturePublications,
      (descriptor) => this.graphics.samplers.obtain(descriptor)
    );
    const uberVtUnifiedProfile = buildUberStandardSceneProfile(
      uberCandidates.filter((c) => c.vtUnifiedEligible),
      this.mipRanges,
      this.texturePublications,
      (descriptor) => this.graphics.samplers.obtain(descriptor)
    );
    const uberVtUnifiedMaxCoreBanks = Math.max(
      0,
      uberVtUnifiedProfile.roleSegments.get("base")?.size ?? 0,
      uberVtUnifiedProfile.roleSegments.get("normal")?.size ?? 0,
      uberVtUnifiedProfile.roleSegments.get("orm")?.size ?? 0
    );
    const uberVtUnifiedTexCount =
      uberVtUnifiedProfile.vtTable && uberVtUnifiedProfile.vtAtlases.length > 0
        ? 1 + uberVtUnifiedProfile.vtAtlases.length
        : 0;
    const uberVtUnifiedFast =
      uberVtUnifiedTexCount > 0 &&
      uberVtUnifiedMaxCoreBanks <= 4 &&
      uberVtUnifiedProfile.residentSamplers.length <= 3;
    const uberVtPureProfile = uberVtUnifiedFast
      ? uberVtUnifiedProfile
      : buildUberStandardSceneProfile(
          uberCandidates.filter((c) => c.vtPureEligible),
          this.mipRanges,
          this.texturePublications,
          (descriptor) => this.graphics.samplers.obtain(descriptor)
        );
    const uberMaxCoreBanks = Math.max(
      0,
      uberResidentProfile.roleSegments.get("base")?.size ?? 0,
      uberResidentProfile.roleSegments.get("normal")?.size ?? 0,
      uberResidentProfile.roleSegments.get("orm")?.size ?? 0
    );
    const uberResidentProfileFast =
      uberMaxCoreBanks <= 4 && uberResidentProfile.residentSamplers.length <= 3;
    const uberVtTextureCount =
      uberVtPureProfile.vtTable && uberVtPureProfile.vtAtlases.length > 0
        ? 1 + uberVtPureProfile.vtAtlases.length
        : 0;
    const uberVtFast = uberVtTextureCount > 0;
    const resolved = this.materialSources.map((source, sourceIndex) => {
      const set = bindingSets.find((set) => set.id === source.textureBindingSetId);
      if (!set) throw new Error("Native material texture set is not resident");
      const graph = nativeSurfaceMaterialGraph(
        source.graph,
        this.materialProfiles[sourceIndex]!.unlit,
        this.materialProfiles[sourceIndex]!.transparent
      );
      const deferredLighting =
        !bootstrap &&
        !this.surfaceDiagnostic &&
        !this.materialProfiles[sourceIndex]!.unlit &&
        !this.materialProfiles[sourceIndex]!.transparent &&
        (this.graphics.diagnosticExperiment.nativeCostSlice ?? "G") === "G" &&
        !this.graphics.diagnosticExperiment.nativeVtProbe;
      const diagnosticTrim = this.surfaceDiagnostic;
      const groups = nativeSurfaceBindingGroups([], {
        diagnostic: this.surfaceDiagnostic,
        compact: true,
        reactive: true,
        finalPixel: true,
        deferredLighting,
        surfaceWeather: !bootstrap && this.surfaceWeather && !diagnosticTrim,
        foliageOptics: !bootstrap && !diagnosticTrim && foliageOpticsFor(sourceIndex),
        globalIllumination: !bootstrap && !diagnosticTrim,
        ambientOcclusion: bootstrap || diagnosticTrim ? "off" : this.ambientOcclusion,
        unlit: this.materialProfiles[sourceIndex]!.unlit,
        physicalSun: this.physicalSun && !this.materialProfiles[sourceIndex]!.unlit,
        forward: !bootstrap && this.materialProfiles[sourceIndex]!.transparent,
        clouds: !bootstrap && this.clouds && !diagnosticTrim,
        wind: this.materialProfiles[sourceIndex]!.wind,
        bankCount: this.geometryBankCount
      });
      const providers = groups.reduce((sum, group) => sum + group.filter((entry) => entry.texture).length, 0);
      const providerSamplers = groups.reduce((sum, group) => sum + group.filter((entry) => entry.sampler).length, 0);
      const productTextures = graph.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0;
      const requiredBanks = nativeMaterialRequiredBanks(
        graph,
        set,
        source.textureRefs,
        this.texturePublications
      );
      const maxSampled = Number(this.graphics.device.limits.maxSampledTexturesPerShaderStage);
      const maxSamplers = Number(this.graphics.device.limits.maxSamplersPerShaderStage);
      const candidate = uberCandidates[sourceIndex]!;
      const isVtUber =
        (uberVtUnifiedFast ? candidate.vtUnifiedEligible : candidate.vtPureEligible) && uberVtFast;
      const isResidentUber = !isVtUber && candidate.residentEligible && uberResidentProfileFast;
      const activeProfile = isVtUber ? uberVtPureProfile : uberResidentProfile;
      const vtTexForThis = isVtUber ? uberVtTextureCount : 0;
      const samplerCountForThis =
        activeProfile.residentSamplers.length +
        (vtTexForThis > 0 ? (activeProfile.vtHasNearest ? 2 : 1) : 0);
      const uberLimit = Math.min(16, maxSampled - providers - vtTexForThis);
      const coverageGraph = candidate.masked
        ? (candidate.coverageGraph ?? nativeMaterialCoverageProgram(source.graph))
        : undefined;
      const uberBanks =
        isVtUber || isResidentUber
          ? uberStandardRequiredBanks(
              candidate.samples,
              candidate.tier,
              candidate.masked,
              set,
              source.textureRefs,
              this.texturePublications
            )
          : [];
      const useUber =
        (isVtUber || isResidentUber) &&
        uberLimit >= uberBanks.length &&
        providerSamplers + samplerCountForThis <= maxSamplers &&
        (!candidate.masked || activeProfile.coverageSamplers.length <= maxSamplers);
      return {
        set,
        graph,
        coverageGraph,
        readsBaseAlpha: candidate.readsBaseAlpha,
        requiredBanks,
        uberBanks,
        useUber,
        uberUsesVt: useUber && isVtUber,
        uberSceneProfile: activeProfile,
        uberTier: candidate.tier,
        uberSamples: candidate.samples,
        limit: useUber
          ? uberLimit
          : Math.min(
              16,
              maxSampled -
                providers -
                (this.materialProfiles[sourceIndex]!.transparent && this.physicalSun ? 2 : 0) -
                (this.fog && this.materialProfiles[sourceIndex]!.transparent ? (this.fogRgbExtinction?3:2) : 0) -
                productTextures -
                nativeMaterialVirtualTextures(graph, this.texturePublications).length
            )
      };
    });
    const profiles = planNativeMaterialPhysicalBanks(
      resolved.map((entry) => ({
        banks: entry.useUber ? entry.uberBanks : entry.requiredBanks,
        limit: entry.limit
      }))
    );
    const coverageProfiles = planNativeMaterialPhysicalBanks(
      resolved.map((entry, index) => {
        const source = this.materialSources[index]!;
        if (entry.useUber) {
          return {
            banks: this.materialProfiles[index]!.masked
              ? uberStandardCoverageRequiredBanks(
                  entry.uberSamples,
                  entry.readsBaseAlpha,
                  entry.set,
                  source.textureRefs,
                  this.texturePublications
                )
              : [],
            limit: Math.min(16, this.graphics.device.limits.maxSampledTexturesPerShaderStage)
          };
        }
        const graph = entry.coverageGraph;
        return {
          banks: graph
            ? nativeMaterialRequiredBanks(graph, entry.set, source.textureRefs, this.texturePublications)
            : [],
          limit: Math.min(
            16,
            this.graphics.device.limits.maxSampledTexturesPerShaderStage -
              (graph?.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0)
          )
        };
      })
    );
    let sliceAt = performance.now();
    for (let sourceIndex = 0; sourceIndex < this.materialSources.length; sourceIndex++) {
      if (sourceIndex !== 0 && performance.now() - sliceAt >= 2) {
        yield;
        sliceAt = performance.now();
      }
      const source = this.materialSources[sourceIndex]!;
      const entry = resolved[sourceIndex]!;
      const set = entry.set;
      const bound = this.obtainMaterialBindings(
        sourceIndex,
        source,
        set,
        profiles[sourceIndex],
        coverageProfiles[sourceIndex],
        entry.useUber
          ? {
              tier: entry.uberTier,
              samples: entry.uberSamples,
              readsBaseAlpha: entry.readsBaseAlpha,
              usesVt: entry.uberUsesVt,
              sceneProfile: entry.uberSceneProfile
            }
          : undefined
      );
      const program = bound.program;
      const standard = standardAppearanceParameters(source.material);
      const parametersFor = (target: typeof program): Record<string, readonly number[]> => {
        const parameters: Record<string, readonly number[]> = {};
        for (const name of Object.keys(target.parameterSlots)) {
          const authored = source.material.appearance_inputs.get(name);
          const value = standard.get(name);
          if (authored !== undefined) parameters[name] = Array.from(authored);
          else if (value !== undefined) parameters[name] = [value];
        }
        return parameters;
      };
      const inputsFor = (target: typeof program): Float32Array<ArrayBuffer> => {
        const dynamic: Record<string, readonly number[]> = {};
        for (const input of target.inputs) {
          if (input.domain === "dynamic" || input.domain === "nonlocal") {
            const value = source.material.appearance_inputs.get(input.name);
            if (value === undefined)
              throw new RangeError(`Native material input '${input.name}' has no authored value`);
            dynamic[input.name] = Array.from(value);
          }
        }
        return nativeMaterialDynamicInputs(target, dynamic);
      };
      const alphaHash =
        source.material.alpha_method === "hashed"
          ? {
              scale: source.material.alpha_hash_scale,
              domain: [...source.material.alpha_hash_domain] as [number, number, number, number],
              maxLod: source.material.alpha_hash_max_lod
            }
          : undefined;
      const parameters = parametersFor(program);
      const inputs = inputsFor(program);
      const constants = nativeMaterialParameters(program, parameters);
      const coverageParameters = bound.coverage ? parametersFor(bound.coverage.program) : undefined;
      const coverageInputs = bound.coverage ? inputsFor(bound.coverage.program) : undefined;
      const coverageConstants = bound.coverage
        ? nativeMaterialParameters(bound.coverage.program, coverageParameters)
        : new Float32Array(0);
      const mainLength = constants.length + 2 + inputs.length;
      const dataLength =
        mainLength + coverageConstants.length + (coverageInputs?.length ?? 0) + (alphaHash ? 5 : 0);
      const demand=nativeDeferredClosureDemand(source);
      const constantEonByte = demand.eon ? nativeConstantEonByte(source) : 0;
      const data = new Float32Array(dataLength);
      data.set(constants);
      data[constants.length] = Math.max(0, Math.min(1, source.material.alpha_cutoff));
      data[constants.length + 1] =
        Number(this.materialProfiles[sourceIndex]!.masked) |
        (Number(this.materialProfiles[sourceIndex]!.emissive) << 1) |
        (alphaHash ? NATIVE_MATERIAL_HASHED_ALPHA_FLAG : 0) |
        (this.materialProfiles[sourceIndex]!.wind ? NATIVE_MATERIAL_WIND_FLAG : 0) |
        ((constantEonByte??0)>0 && !this.materialProfiles[sourceIndex]!.transparent && !this.materialProfiles[sourceIndex]!.unlit ? NATIVE_MATERIAL_CONSTANT_EON_FLAG : 0);
      data.set(inputs, constants.length + 2);
      data.set(coverageConstants, mainLength);
      if (coverageInputs) data.set(coverageInputs, mainLength + coverageConstants.length);
      if (alphaHash) data.set([alphaHash.scale, ...alphaHash.domain], dataLength - 5);
      if (!data.every(Number.isFinite)) {
        throw new RangeError("Native instance publication requires finite material data");
      }
      values.push(data);
      bindings.push(bound);
      unlit.push(this.materialProfiles[sourceIndex]!.unlit);
      const oldIndex =
        previous?.sources[sourceIndex]?.materialSlot === source.materialSlot
          ? sourceIndex
          : (previous?.sources.findIndex((entry) => entry.materialSlot === source.materialSlot) ?? -1);
      const old = oldIndex < 0 ? undefined : previous!.sources[oldIndex];
      const mp=this.materialProfiles[sourceIndex]!;
      const lighting=nativeMaterialLightingRecord(source,mp,program,this.surfaceWeather);
      const lightingRecord=packNativeLightingRecord(lighting);lightingRecords.push(lightingRecord);
      const unchanged =
        old !== undefined &&
        previous!.bindings[oldIndex] === bound &&
        previous!.values[oldIndex]!.length === data.length &&
        previous!.values[oldIndex]!.every((value, index) => Object.is(value, data[index]))&&
        sameNativeLightingRecord(previous!.lightingRecords[oldIndex],lightingRecord);
      const valueRevision = unchanged ? old!.valueRevision! : (old?.valueRevision ?? 0) + 1;
      if (valueRevision > 0xffffffff) {
        throw new RangeError("Native material revision exhausted; republish the scene");
      }
      const mat = source.material;
      const foliageOptics = foliageOpticsFor(sourceIndex);
      const isDeferredMrtCandidate =
        !bootstrap &&
        !this.surfaceDiagnostic &&
        !mp.unlit &&
        !mp.transparent &&
        alphaHash === undefined &&
        (this.graphics.diagnosticExperiment.nativeCostSlice ?? "G") === "G" &&
        !this.graphics.diagnosticExperiment.nativeVtProbe &&
        !source.graph.productReads?.some((read) => read.field.constant === undefined);
      // Card G.3 + Roofline: Retire full-screen RT3 (31.64 MiB) and non-Core Scope 365 (40 B > 32 B).
      // Large-triangle authored extended materials stay in hardware rasterization (`extended-sparse`,
      // strictly 16 B RT0..RT2 <= 32 B Core WebGPU) writing lock-free into the 8x8 Sparse Tile Closure Pool
      // whenever the adapter supports fragment storage buffers; otherwise fall back automatically to Ext-Via-Vis.
      const {independent:hasIndependent,emissive:hasEmissive,coat:hasCoat,trans:hasTrans,eon:hasEon,film:hasThinFilm,slab2:hasSlab2,slab1:sourceNeedsSlab1,fractionalF90}=demand;
      const needsSlab1=sourceNeedsSlab1;
      const isExtendedMrt = needsSlab1 || hasEon;
      const eonNeedsCompute = hasEon && constantEonByte===undefined;
      const limitsWithFrag = this.graphics.device.limits as GPUSupportedLimits & {
        readonly maxStorageBuffersInFragmentStage?: number;
      };
      const maxFragStorage = Math.min(
        Number(limitsWithFrag.maxStorageBuffersPerShaderStage),
        Number(limitsWithFrag.maxStorageBuffersInFragmentStage ?? limitsWithFrag.maxStorageBuffersPerShaderStage)
      );
      const matGroup3StorageCount = bound.layoutEntries.filter(
        (entry) => entry.buffer?.type === "read-only-storage" || entry.buffer?.type === "storage"
      ).length;
      const extFragStorageNeeded =
        1 + // group2 native_publication
        2 + // group1 deferred_closure_pool + deferred_closure_ctrl
        (this.surfaceWeather ? 1 : 0) +
        (foliageOptics ? 3 : Number(sourceIndependentNeedsInstanceScale(program))) +
        matGroup3StorageCount;
      // Route all Slab1 extended materials through 1.0x-coverage Visibility-Buffer compute ([193])
      // rather than fragment-UAV `extended-sparse` HW MRT, preserving hardware Early-Z across 100%
      // of Fast HW MRT ([364]) draws and eliminating hidden-surface / 2x2 quad overshading.
      const emitFastMrt = isDeferredMrtCandidate && !needsSlab1 && !eonNeedsCompute;
      // Zero-UAV ConstExtFastMrt (RT3_AUX r32uint, 20 B <= 32 B Core WebGPU, 100% HW Early-Z):
      // Qualify opaque extended materials (resident or VT) whose extended closure params are compile-time constants
      // (neutral coatNormalTS [0,0,1], zero independent/fractionalF90/weather/foliage).
      const constExtClosure =
        isDeferredMrtCandidate &&
        needsSlab1 &&
        !eonNeedsCompute &&
        !hasIndependent &&
        !fractionalF90 &&
        !this.surfaceWeather &&
        !foliageOptics
          ? nativeConstantExtendedClosure(source)
          : undefined;
      const emitConstExtMrt = constExtClosure !== undefined;
      const emitExtendedSparseMrt = false;
      void maxFragStorage;
      void extFragStorageNeeded;
      const extTileFlagsHint =
        (hasEmissive ? 1 : 0) |
        (hasCoat ? 2 : 0) |
        (hasTrans ? 4 : 0) |
        (foliageOptics ? 8 : 0) |
        (hasThinFilm ? 16 : 0) |
        (hasIndependent || fractionalF90 || (foliageOptics && hasTrans) ? 64 : 0) |
        (fractionalF90 || (foliageOptics && hasTrans) ? 256 : 0);
      sources.push({
        materialSlot: source.materialSlot,
        ...(source.graph.authoredSky ? {authoredSky:source.graph.authoredSky}:{}),
        sides: mp.sides,
        program,
        parameters,
        inputs,
        valueRevision,
        ...lighting,
        ...(bound.coverage
          ? {
              coverage: {
                program: bound.coverage.program,
                layoutEntries: bound.coverage.layoutEntries,
                materialEntries: bound.coverage.entries,
                parameters: coverageParameters,
                inputs: coverageInputs
              }
            }
          : {}),
        raster: {
          alphaCutoff: data[constants.length]!,
          ...(alphaHash ? { alphaHash } : {}),
          alphaMask: mp.masked,
          hasEmissiveTexture: mp.emissive,
          wind: mp.wind,
          unlit: mp.unlit,
          reflectionF90,
          ...(isExtendedMrt && !mp.transparent && !mp.unlit
            ? {
                extendedEon: hasEon,
                ...(hasEon && constantEonByte!==undefined ? {constantEonByte} : {}),
                extendedSlab1: needsSlab1,
                independentSource:hasIndependent,
                fractionalF90: fractionalF90 || (foliageOptics && hasTrans),
                fractionalF90Tail:(fractionalF90||(foliageOptics&&hasTrans))&&hasEmissive&&(hasCoat||this.surfaceWeather),
                extendedSlab2: hasSlab2,
                extendedTileFlags: extTileFlagsHint,
                ...(constExtClosure ? { constExtClosure } : {})
              }
            : {})
        },
        ...(emitFastMrt || emitConstExtMrt || emitExtendedSparseMrt
          ? {
              mrt: {
                tier: emitExtendedSparseMrt
                  ? ("extended-sparse" as const)
                  : emitConstExtMrt
                    ? ("const-ext" as const)
                    : ("fast" as const),
                ...(emitExtendedSparseMrt
                  ? { hasSlab2, tileFlagsHint: extTileFlagsHint }
                  : {}),
                surfaceWeather: this.surfaceWeather,
                reflectionF90,
                foliageOptics,
                physicalSun: this.physicalSun,
                layoutEntries: bound.layoutEntries,
                materialEntries: bound.entries
              }
            }
          : {})
      });
    }
    const hasOpaqueLit = this.materialSources.some(
      (_source, sourceIndex) =>
        !this.materialProfiles[sourceIndex]!.unlit && !this.materialProfiles[sourceIndex]!.transparent
    );
    const reflections =
      bootstrap || !hasOpaqueLit || this.reflections === "off"
        ? "off"
        : this.materialSources.some((source, sourceIndex) => {
              if (
                this.materialProfiles[sourceIndex]!.transparent ||
                this.materialProfiles[sourceIndex]!.unlit
              ) {
                return false;
              }
              const standard = standardAppearanceParameters(source.material);
              return !appearanceCoatIsAbsent(
                source.graph,
                (name) => source.material.appearance_inputs.get(name)?.[0] ?? standard.get(name)
              );
            })
          ? "base-coat"
          : this.surfaceWeather
            ? "base-coat"
            : "base";
    const sameNonLighting=
      previous !== undefined &&
      previous.bootstrap === bootstrap &&
      previous.surfaceDiagnostic === this.surfaceDiagnostic &&
      previous.clouds === this.clouds &&
      previous.fog === this.fog &&
      previous.fogRgbExtinction===this.fogRgbExtinction &&
      previous.surfaceWeather === this.surfaceWeather &&
      previous.hasImpostors === this.hasImpostors &&
      previous.localLights === this.localLights &&
      previous.reflections === reflections &&
      previous.vsmFilter === this.vsmFilter &&
      previous.ambientOcclusion === this.ambientOcclusion &&
      previous.bindings.length === bindings.length &&
      // obtainMaterialBindings preserves identity only after exact resource and
      // route checks. Stable frames need neither physical-set deduplication nor
      // native code/key reconstruction; every numeric input was validated above.
      bindings.every((bound, index) => bound === previous.bindings[index]) &&
      unlit.every((value, index) => value === previous.unlit[index]) &&
      values.every(
        (data, index) =>
          previous.values[index]!.length === data.length &&
          previous.values[index]!.every((value, word) => Object.is(value, data[word]))
      );
    if(sameNonLighting&&lightingRecords.every((row,index)=>sameNativeLightingRecord(row,previous!.lightingRecords[index])))return previous!;
    const lightingOnlyBaseRevision=sameNonLighting?(previous===this.active?previous!.revision:previous!.lightingOnlyBaseRevision??previous!.revision):undefined;
    // The evaluator excludes transparent materials. Reuse is allowed only
    // after exact program/constants/bindings equality AND the only changed
    // words are transparent optics (not opaque or shared surface summaries).
    const sameQueryEvaluator=sameNonLighting&&lightingRecords.every((row,index)=>{
      const old=previous!.lightingRecords[index]!;
      return sameNativeLightingRecord(row,old)||(this.materialProfiles[index]!.transparent&&
        row.subarray(8).every((value,word)=>value===old[word+8]));
    });
    const physicalSets: (readonly GPUBindGroupEntry[])[] = [];
    const routedSources = sources.map((source, index) => {
      const bound = bindings[index]!;
      // Resource equality is exact object/offset/size equality, never a hash.
      let bindingSet = physicalSets.findIndex(
        (entries) =>
          entries.length === bound.entries.length &&
          entries.every(
            (entry, word) =>
              entry.binding === bound.entries[word]!.binding &&
              entry.resource === bound.entries[word]!.resource
          )
      );
      if (bindingSet < 0) {
        bindingSet = physicalSets.length;
        physicalSets.push(bound.entries);
      }
      return { ...source, bindingSet };
    });
    const binKeys = new Set(
      routedSources.flatMap((source, index) =>
        this.materialProfiles[index]!.transparent
          ? []
          : [`${source.program.key}/${source.bindingSet}/${this.materialProfiles[index]!.unlit}/${this.materialProfiles[index]!.wind}/${foliageOpticsFor(index)}`]
      )
    );
    // One composed shader descriptor per exact code/layout/profile in this
    // candidate. Material constants/resources still publish independently.
    // A streamed model must not compose/stringify a ~100KB Surface shader for
    // every unchanged material in the newly admitted complete world.
    const descriptors = new Map<
      string,
      Map<string, ReturnType<typeof nativeSurfacePublicationDescriptors>>
    >();
    const complete: NativeMaterialPublicationSource[] = [];
    sliceAt = performance.now();
    for (let index = 0; index < routedSources.length; index++) {
      if (index !== 0 && performance.now() - sliceAt >= 2) {
        yield;
        sliceAt = performance.now();
      }
      const source = routedSources[index]!;
      const surfaceSummary=source.surfaceSummary!;
      if(this.materialProfiles[index]!.transparent){
        const shadowOptics=source.shadowOptics!;
        const isRefractive=(shadowOptics.transmission??0)>0;
        if (bootstrap) {
          complete.push({
            ...source,
            shadowOptics,
            surfaceSummary,
            skipBootstrapTransparent: true
          });
          continue;
        }
        const indirectFirstInstance = this.graphics.device.features.has(
          "indirect-first-instance" as GPUFeatureName
        );
        const order = this.materialProfiles[index]!.transparencyOrder;
        if (isRefractive) {
          // Match the actual authored bulk values used by secondary Native.
          // Surface-dependent color and roughness are evaluated per raster winner,
          // including textures/vertex attributes: never certify them as uniform.
          const graph=this.materialSources[index]!.graph;
          const delta=surfaceSummary.authoredDeltaGlass===true;
          const validIor=graph.outputs.ior===undefined?Math.fround(shadowOptics.ior)===1.5:
            appearanceFieldEquals(graph,"ior",[shadowOptics.ior],(key,channel)=>source.parameters?.[key]?.[channel]);
          const validOptics=validIor&&Number.isFinite(shadowOptics.ior)&&shadowOptics.ior>=1&&shadowOptics.ior<100&&
            shadowOptics.sigmaA.every(v=>Number.isFinite(v)&&v>=0)&&Number.isFinite(shadowOptics.minSlabThicknessM)&&shadowOptics.minSlabThicknessM>=0&&
            Number.isFinite(shadowOptics.transmission)&&shadowOptics.transmission!>0&&shadowOptics.transmission!<=1&&Math.fround(shadowOptics.dispersion??0)===0&&
            (!delta||shadowOptics.transmission===1)&&!source.coverage&&!source.raster?.alphaMask&&!source.raster?.alphaHash&&!source.raster?.wind&&
            !this.surfaceWeather&&this.graphics.device.limits.maxColorAttachments>=2&&this.graphics.device.limits.maxColorAttachmentBytesPerSample>=32;
          const rasterOpticalSource=validOptics?giSecondaryOpticsWords(shadowOptics):undefined;
          if(rasterOpticalSource)rasterOpticalSource[7]=delta?7:6;
          const rasterClosureCapable=false;
          complete.push({
            ...source,
            shadowOptics,
            surfaceSummary,
            ...(rasterOpticalSource?{rasterOpticalSource}:{}),
            forward: {
              order: "separate",
              refractive: true,
              descriptor: this.transparencyDescriptorBuilder(source.program, bindings[index]!.layoutEntries, {
                indirectFirstInstance,
                unlit: true,
                physical: false,
                vsmFilter: this.vsmFilter,
                layers: "refractive",
                bankCount: this.geometryBankCount
              }),
              ...(rasterClosureCapable?{refractiveClosure:this.transparencyDescriptorBuilder(source.program,bindings[index]!.layoutEntries,{
                indirectFirstInstance,unlit:true,physical:false,vsmFilter:this.vsmFilter,layers:"refractive",refractiveClosure:true,bankCount:this.geometryBankCount
              })}:{}),
              materialEntries: bindings[index]!.entries,
              unlit: true
            }
          });
        } else if (order === "oit") {
          complete.push({
            ...source,
            shadowOptics,
            surfaceSummary,
            forward: {
              order: "oit",
              descriptor: this.transparencyDescriptorBuilder(source.program, bindings[index]!.layoutEntries, {
                indirectFirstInstance,
                unlit: this.materialProfiles[index]!.unlit,
                physical: this.physicalSun,
                vsmFilter: this.vsmFilter,
                layers: "shade",
                clouds: this.clouds,
                fog: this.fog,
                fogRgbExtinction:this.fogRgbExtinction,
                sharedShadowVolume: this.physicalSun,
                bankCount: this.geometryBankCount
              }),
              ...(!this.materialProfiles[index]!.unlit ? {
                receiver:this.transparencyDescriptorBuilder(source.program,bindings[index]!.layoutEntries,{
                  indirectFirstInstance,unlit:false,physical:this.physicalSun,vsmFilter:this.vsmFilter,
                  layers:"shade",receiverMode:"capture",clouds:this.clouds,fog:this.fog,fogRgbExtinction:this.fogRgbExtinction,
                  sharedShadowVolume:this.physicalSun,bankCount:this.geometryBankCount
                }),
                receiverCompose:this.transparencyDescriptorBuilder(source.program,bindings[index]!.layoutEntries,{
                  indirectFirstInstance,unlit:false,physical:this.physicalSun,vsmFilter:this.vsmFilter,
                  layers:"shade",receiverMode:"compose",clouds:this.clouds,fog:this.fog,fogRgbExtinction:this.fogRgbExtinction,
                  sharedShadowVolume:this.physicalSun,bankCount:this.geometryBankCount
                })
              } : {}),
              insertion: this.transparencyDescriptorBuilder(source.program, bindings[index]!.layoutEntries, {
                indirectFirstInstance,
                unlit: true,
                physical: false,
                vsmFilter: this.vsmFilter,
                layers: "insert",
                bankCount: this.geometryBankCount
              }),
              temporal: this.transparencyDescriptorBuilder(source.program, bindings[index]!.layoutEntries, {
                indirectFirstInstance,
                unlit: true,
                physical: false,
                vsmFilter: this.vsmFilter,
                layers: "temporal",
                bankCount: this.geometryBankCount
              }),
              materialEntries: bindings[index]!.entries,
              unlit: this.materialProfiles[index]!.unlit
            }
          });
        } else {
          complete.push({
            ...source,
            shadowOptics,
            surfaceSummary,
            forward: {
              order: "separate",
              descriptor: this.transparencyDescriptorBuilder(source.program, bindings[index]!.layoutEntries, {
                indirectFirstInstance,
                unlit: this.materialProfiles[index]!.unlit,
                physical: this.physicalSun,
                vsmFilter: this.vsmFilter,
                layers: "separate",
                clouds: this.clouds,
                fog: this.fog,
                fogRgbExtinction:this.fogRgbExtinction,
                sharedShadowVolume: this.physicalSun,
                bankCount: this.geometryBankCount
              }),
              ...(!this.materialProfiles[index]!.unlit ? {
                receiver:this.transparencyDescriptorBuilder(source.program,bindings[index]!.layoutEntries,{
                  indirectFirstInstance,unlit:false,physical:this.physicalSun,vsmFilter:this.vsmFilter,
                  layers:"separate",receiverMode:"capture",clouds:this.clouds,fog:this.fog,fogRgbExtinction:this.fogRgbExtinction,
                  sharedShadowVolume:this.physicalSun,bankCount:this.geometryBankCount
                }),
                receiverCompose:this.transparencyDescriptorBuilder(source.program,bindings[index]!.layoutEntries,{
                  indirectFirstInstance,unlit:false,physical:this.physicalSun,vsmFilter:this.vsmFilter,
                  layers:"separate",receiverMode:"compose",clouds:this.clouds,fog:this.fog,fogRgbExtinction:this.fogRgbExtinction,
                  sharedShadowVolume:this.physicalSun,bankCount:this.geometryBankCount
                })
              } : {}),
              materialEntries: bindings[index]!.entries,
              unlit: this.materialProfiles[index]!.unlit
            }
          });
        }
        continue;
      }
      const materialTextureCount = bindings[index]!.layoutEntries.filter(
        (entry) => entry.texture !== undefined
      ).length;
      const deferredLighting =
        !bootstrap &&
        !this.surfaceDiagnostic &&
        !this.materialProfiles[index]!.unlit &&
        (this.graphics.diagnosticExperiment.nativeCostSlice ?? "G") === "G" &&
        !this.graphics.diagnosticExperiment.nativeVtProbe;
      const diagnosticTrim = this.surfaceDiagnostic;
      const localShadows =
        !bootstrap &&
        this.localLights &&
        !this.materialProfiles[index]!.unlit &&
        (deferredLighting ||
          (diagnosticTrim ? 6 : 10) + materialTextureCount <=
            this.graphics.device.limits.maxSampledTexturesPerShaderStage);
      const localContactShadows =
        localShadows &&
        !diagnosticTrim &&
        (deferredLighting ||
          11 + materialTextureCount <= this.graphics.device.limits.maxSampledTexturesPerShaderStage);
      const baseProfile: NativeSurfaceShaderProfile = {
        diagnostic: this.surfaceDiagnostic,
        bootstrap,
        compact: true,
        clouds: !bootstrap && this.clouds && !diagnosticTrim,
        reflections,
        reflectionF90,
        unlit: this.materialProfiles[index]!.unlit,
        reactive: true,
        finalPixel: true,
        deferredLighting,
        surfaceWeather: !bootstrap && this.surfaceWeather && !diagnosticTrim,
        foliageOptics: !bootstrap && !diagnosticTrim && foliageOpticsFor(index),
        // Always compiled outside bootstrap/VT-diagnostic (W6 S7): GI on/off only swaps D.
        globalIllumination: !bootstrap && !diagnosticTrim,
        localLights: !bootstrap && this.localLights,
        localShadows,
        localContactShadows,
        vsmFilter: this.vsmFilter,
        ambientOcclusion: bootstrap || diagnosticTrim ? "off" : this.ambientOcclusion,
        physicalSun: this.physicalSun && !this.materialProfiles[index]!.unlit,
        wind: this.materialProfiles[index]!.wind,
        bankCount: this.geometryBankCount,
        costSlice: this.graphics.diagnosticExperiment.nativeCostSlice,
        ...(this.graphics.diagnosticExperiment.nativeVtProbe
          ? { vtProbe: this.graphics.diagnosticExperiment.nativeVtProbe }
          : {})
      };
      const windFitsMicroVis =
        !this.materialProfiles[index]!.wind ||
        5 + this.geometryBankCount <= Number(this.graphics.device.limits.maxStorageBuffersPerShaderStage);
      // Card G.2 Roofline: decouple V5 vertex decompression into chunked MicroVisAttrInterpolate
      // specifically for VT material kernels (which carry the 84.6 KB software page-table lookup);
      // non-VT resident compute kernels avoid the 64 B/px DRAM round-trip and empty-chunk indirect tax
      // (including zero +0.55 ms empty-chunk jump when toggling surfaceWeather on non-VT scenes).
      const benefitsFromMicroVis = Boolean(source.program.virtualTextures);
      const microVisAttr =
        deferredLighting &&
        benefitsFromMicroVis &&
        windFitsMicroVis &&
        canUseMicroVisAttr(source.program, baseProfile);
      const profile: NativeSurfaceShaderProfile = {
        ...baseProfile,
        compact: microVisAttr || binKeys.size > 1,
        microVisAttr
      };
      let variants = descriptors.get(source.program.key);
      if (!variants) {
        variants = new Map();
        descriptors.set(source.program.key, variants);
      }
      const key = JSON.stringify([bindings[index]!.layoutEntries, profile]);
      let descriptor = variants.get(key);
      if (!descriptor) {
        descriptor = this.descriptors.get(source.program.key)?.get(key);
        if (descriptor) this.descriptorReuses++;
      }
      if (!descriptor) {
        this.descriptorBuilds++;
        descriptor = this.surfaceDescriptorBuilder(
          source.program,
          bindings[index]!.layoutEntries,
          profile,
          this.graphics.device.limits
        );
      }
      variants.set(key, descriptor);
      complete.push({ ...source, ...descriptor, surfaceSummary });
    }
    this.descriptors = descriptors;
    const publication = new GpuNativeMaterialPublication(
      this.graphics.device,
      this.graphics.appearance_programs,
      complete,
      this.graphics.resource_accounting
    );
    const routes = publication.bins.map((bin, index) => {
      const sourceIndex = publication.entries.findIndex((entry) => entry.executionBin === index);
      return {
        ...bin,
        materialEntries: bindings[sourceIndex]!.entries,
        frameInputs: new Float32Array(Math.max(1, complete[sourceIndex]!.program.inputCount) * 4),
        unlit: this.materialProfiles[sourceIndex]!.unlit
      };
    });
    const revision=this.nextRevision++;
    return {
      bootstrap,
      revision,
      opticsRevision:this.nextOpticsRevision++,
      queryMaterialRevision:sameQueryEvaluator?previous!.queryMaterialRevision:revision,
      giContentRevision: this.giContentVersion * 2 + (bootstrap ? 0 : 1),
      surfaceDiagnostic: this.surfaceDiagnostic,
      clouds: this.clouds,
      fog: this.fog,
                fogRgbExtinction:this.fogRgbExtinction,
      surfaceWeather: this.surfaceWeather,
      hasImpostors: this.hasImpostors,
      localLights: this.localLights,
      reflections,
      vsmFilter: this.vsmFilter,
      ambientOcclusion: bootstrap ? "off" : this.ambientOcclusion,
      publication,
      sources: complete,
      bindings,
      values,
      lightingRecords,
      lightingOnlyBaseRevision,
      unlit,
      routes,
      hasLit: this.materialProfiles.some((profile) => !profile.unlit),
      hasOpaqueLit,
      usesVirtualTextures: bindings.some((binding) => binding.program.virtualTextures),
      hasMask: this.materialProfiles.some((profile) => profile.masked),
      viewDependentCoverage: complete.some(
        (source) =>
          source.raster?.alphaMask &&
          source.coverage?.program.inputs.some(
            (input) =>
              input.domain === "view" ||
              ["cameraPosition", "viewDirection", "viewPosition", "viewNormal", ...RAY_MATERIAL_INPUT_NAMES].includes(input.name)
          )
      ),
      ready: false
    };
  }

  private obtainMaterialBindings(
    index: number,
    source: NativeSceneMaterialSource,
    set: TextureBindingSet,
    physicalProfile?: NativeMaterialPhysicalBankProfile,
    coverageProfile?: NativeMaterialPhysicalBankProfile,
    uber?: Readonly<{
      tier: UberStandardTier;
      samples: readonly CanonicalTextureSample[];
      readsBaseAlpha: boolean;
      usesVt: boolean;
      sceneProfile: UberStandardSceneProfile;
    }>
  ): NativeMaterialBindings {
    // Compiled graph/Product contents are immutable until Scene resync. The
    // mutable residency inputs below are compared by exact values and physical
    // object identity, never a hash or a frame number. No GPU resource is owned
    // by this CPU memo; replacement/loss still belongs to the existing owners.
    const mask = this.materialProfiles[index]!.masked;
    const identity: unknown[] = [
      source.graph,
      mask,
      source.material.alpha_method === "hashed" ? source.material.alpha_hash_max_lod : undefined,
      this.materialProfiles[index]!.transparent,
      this.materialProfiles[index]!.unlit,
      ...(source.graph.samples.length || this.products || (uber && uber.samples.length > 0) ? [set.id, set.generation] : []),
      this.products,
      ...(source.graph.samples.length ? set.textureBanks : []),
      ...(physicalProfile?.banks.flatMap((bank) => [bank.segment, bank.view]) ?? []),
      "coverage-profile",
      ...(coverageProfile?.banks.flatMap((bank) => [bank.segment, bank.view]) ?? [])
    ];
    if (uber) {
      identity.push(
        "uber",
        uber.tier,
        uber.readsBaseAlpha,
        uber.usesVt,
        uberStandardMaterialUvCount(uber.samples, uber.tier),
        source.material.wind_vertex_color_weights,
        uber.sceneProfile.uvCount,
        uber.sceneProfile.vtScreenPriority,
        uber.sceneProfile.vtHasNearest,
        uber.sceneProfile.hasPartialMip,
        uber.sceneProfile.hasExactAlpha,
        uber.sceneProfile.vtTable?.view,
        ...uber.sceneProfile.vtAtlases.flatMap((a) => [a.format, a.view]),
        ...uber.sceneProfile.residentSamplers.flatMap((s) => [s.key, s.sampler]),
        ...uber.sceneProfile.coverageSamplers.flatMap((s) => [s.key, s.sampler]),
        ...uber.sceneProfile.vtFeedbackRoles,
        ...[...uber.sceneProfile.roleSegments.entries()].flatMap(([r, segs]) => [r, ...[...segs].sort((a, b) => a - b)]),
        ...[...uber.sceneProfile.roleResidentSamplers.entries()].flatMap(([r, idx]) => [r, ...idx]),
        ...[...uber.sceneProfile.roleVtAtlases.entries()].flatMap(([r, idx]) => [r, ...idx]),
        ...[...uber.sceneProfile.exactAlphaSegments].sort((a, b) => a - b),
        ...uber.sceneProfile.exactAlphaSamplers
      );
      for (const sample of uber.samples) {
        const texture = sample.texture;
        const mipRange = this.mipRanges.get(texture);
        const publication = this.texturePublications.get(texture);
        identity.push(
          sample.role,
          sample.uvSet,
          sample.offset[0],
          sample.offset[1],
          sample.scale[0],
          sample.scale[1],
          sample.rotation,
          texture.wrapS,
          texture.wrapT,
          texture.minFilter,
          texture.magFilter,
          source.textureRefs.get(texture),
          mipRange?.[0],
          mipRange?.[1],
          publication?.slot,
          publication?.generation,
          publication?.currentRevision ?? publication?.revision,
          publication?.currentMinimumMip,
          publication?.virtual,
          publication?.coverage?.segment,
          publication?.coverage?.layer,
          texture.image_source?.directory.width,
          texture.image_source?.directory.height
        );
      }
    } else {
      for (const sample of source.graph.samples) {
        const texture = sample.binding.texture;
        const mipRange = this.mipRanges.get(texture);
        const publication = this.texturePublications.get(texture);
        identity.push(
          source.textureRefs.get(texture),
          mipRange?.[0],
          mipRange?.[1],
          publication?.slot,
          publication?.generation,
          publication?.currentRevision ?? publication?.revision,
          publication?.currentMinimumMip,
          publication?.virtual,
          texture.image_source?.directory.width,
          texture.image_source?.directory.height
        );
      }
    }
    const previous = this.materialBindings[index];
    if (
      previous !== undefined &&
      previous.identity.length === identity.length &&
      previous.identity.every((value, word) => Object.is(value, identity[word]))
    ) {
      this.bindingReuses++;
      return previous.bindings;
    }
    this.bindingBuilds++;
    let bound: NativeMaterialBindings;
    let coverage: NativeMaterialBindings | undefined;
    if (uber && physicalProfile) {
      bound = createUberStandardMaterialBindings({
        material: source.material,
        samples: uber.samples,
        tier: uber.tier,
        masked: mask,
        usesVt: uber.usesVt,
        bindingSet: set,
        physicalProfile,
        sceneProfile: uber.sceneProfile,
        textureRoutingRefs: source.textureRefs,
        textureMipRanges: this.mipRanges,
        texturePublications: this.texturePublications,
        obtainSampler: (descriptor: GPUSamplerDescriptor) => this.graphics.samplers.obtain(descriptor)
      });
      if (mask && coverageProfile) {
        coverage = createUberStandardCoverageBindings({
          material: source.material,
          samples: uber.samples,
          readsBaseAlpha: uber.readsBaseAlpha,
          bindingSet: set,
          physicalProfile: coverageProfile,
          sceneProfile: uber.sceneProfile,
          textureRoutingRefs: source.textureRefs,
          textureMipRanges: this.mipRanges,
          texturePublications: this.texturePublications,
          obtainSampler: (descriptor: GPUSamplerDescriptor) => this.graphics.samplers.obtain(descriptor)
        });
      }
    } else {
      const bindingSource = {
        graph: source.graph,
        program: lowerNativeMaterial(source.graph),
        bindingSet: set,
        textureRoutingRefs: source.textureRefs,
        textureMipRanges: this.mipRanges,
        texturePublications: this.texturePublications,
        alphaMaxLod: source.material.alpha_method === "hashed" ? source.material.alpha_hash_max_lod : undefined,
        ...(this.products ? { packedProducts: this.products } : {}),
        obtainSampler: (descriptor: GPUSamplerDescriptor) => this.graphics.samplers.obtain(descriptor)
      };
      const shadingGraph = nativeSurfaceMaterialGraph(
        source.graph,
        this.materialProfiles[index]!.unlit,
        this.materialProfiles[index]!.transparent
      );
      bound = createNativeMaterialBindings({
        ...bindingSource,
        graph: shadingGraph,
        program: lowerNativeMaterial(shadingGraph),
        physicalProfile
      });
      coverage = mask
        ? createNativeCoverageBindings({ ...bindingSource, physicalProfile: coverageProfile })
        : undefined;
    }
    const bindings = Object.freeze({
      ...bound,
      ...(coverage
        ? {
            coverage: Object.freeze({
              ...coverage,
              program: Object.freeze({
                ...coverage.program,
                instanceInputs: true,
                key: `${coverage.program.key}/instance-inputs`
              })
            })
          }
        : {}),
      program: Object.freeze({
        ...bound.program,
        instanceInputs: true,
        key: `${bound.program.key}/instance-inputs`
      })
    });
    this.materialBindings[index] = { identity, bindings };
    return bindings;
  }

  private async prepareRasterPrograms(snapshot: Snapshot, scope?: CompilationScope): Promise<void> {
    const queue = PipelineCompilationQueue.forDevice(this.graphics.device!);
    const effectiveScope: CompilationScope = scope ?? {
      caller: "GpuNativeMaterialScene.raster",
      phase: snapshot.bootstrap ? "scene-prepare" : "material-upgrade",
      dependencies: queue.captureScope()?.dependencies
    };
    await queue.withScope(effectiveScope, () => this.prepareRasterProfile(snapshot));
  }

  async prepareShadowPipelines(): Promise<void> {
    // UnifiedShadowSystem owns its own depth-only & masked shadow pipelines.
  }

  /** Explicit retry after reporting a candidate error; the committed publication
   * was never replaced. Rebuild failed leases through their normal owners. */
  retryPreparation(): void {
    if (this.prepared || this.stopped) {
      throw new Error("Native retry requires a live frame boundary");
    }
    this.upgradeError = undefined;
    if (this.error === undefined) {
      return;
    }
    this.discardCandidate();
    this.candidate = null;
    this.error = undefined;
    this.markFullDirty();
  }

  private async prepareRasterProfile(snapshot: Snapshot): Promise<void> {
    await prepareNativePacketPipelines(this.graphics, snapshot.publication, this.geometryBankCount);
  }

  release(command: GPUCommandContext): void {
    if (command.closed || command.device !== this.graphics.device) {
      throw new Error("Native scene retirement requires its open transaction");
    }
    command.onFinished.addOne(() => {
      this.stopped = true;
      void command.gpuDone.then(
        () => {
          this.retirementComplete = true;
          if (this.queryReferences === 0 && !this.queryPoisoned) {
            this.destroy();
          }
        },
        () => {
          this.queryPoisoned = true;
        }
      );
    });
  }

  evidence(): Readonly<{
    allocatedBytes: number;
    residentBytes: number;
    retiringBytes: number;
    stagingBytes: number;
  }> {
    const seen=new Set<GpuNativeMaterialPublication>();
    const account=(snapshot:Snapshot|null|undefined):number=>{
      const pub=snapshot?.publication;
      if(!pub||seen.has(pub))return 0;seen.add(pub);return pub.allocatedBytes;
    };
    const residentBytes=account(this.active)+(this.products?.physicalBytes??0);
    const stagingBytes=account(this.candidate)+account(this.upgrade)+account(this.refreshingSnapshot);
    let retiringBytes=0;
    for(const snapshot of this.retiring)retiringBytes+=account(snapshot);
    // A logical optical transaction may share the same physical publication.
    // An evaluator lease still pins the underlying owner, counted once.
    for(const snapshot of this.querySnapshots.keys())retiringBytes+=account(snapshot);
    return {
      allocatedBytes: residentBytes + stagingBytes + retiringBytes,
      residentBytes,
      stagingBytes,
      retiringBytes
    };
  }

  onDestroyed(callback: () => void): void {
    this.listeners.add(callback);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.detachMutations.forEach((detach) => detach());
    this.detachMutations.length = 0;
    this.stopped = true;
    this.refreshingSnapshot?.publication.abort();
    this.refreshingSnapshot = undefined;
    this.upgrade?.publication.abort();
    this.upgrade = null;
    this.active?.publication.destroy();
    this.candidate?.publication.destroy();
    this.retiring.forEach((snapshot) => snapshot.publication.destroy());
    this.querySnapshots.forEach((_references, snapshot) => snapshot.publication.destroy());
    this.querySnapshots.clear();
    this.products?.destroy();
    this.active = null;
    this.candidate = null;
    this.prepared = null;
    this.retiring.clear();
    this.materialBindings.length = 0;
    this.descriptors = new Map();
    this.listeners.forEach((callback) => callback());
    this.listeners.clear();
  }
}

export function nativeCoverageChanged(
  previous: NativeMaterialPublicationSource | undefined,
  next: NativeMaterialPublicationSource
): boolean {
  if (previous?.raster?.alphaMask !== next.raster?.alphaMask) {
    return true;
  }
  if (!next.raster?.alphaMask) {
    return false;
  }
  const a = previous?.coverage;
  const b = next.coverage;
  if (
    !a ||
    !b ||
    previous?.raster?.alphaCutoff !== next.raster.alphaCutoff ||
    !sameAlphaHash(previous?.raster?.alphaHash, next.raster.alphaHash) ||
    a.program.key !== b.program.key ||
    a.program.resourceRevision !== b.program.resourceRevision ||
    a.materialEntries.length !== b.materialEntries.length ||
    a.materialEntries.some(
      (entry, index) =>
        entry.binding !== b.materialEntries[index]!.binding ||
        entry.resource !== b.materialEntries[index]!.resource
    )
  ) {
    return true;
  }
  const oldValues = nativeMaterialParameters(a.program, a.parameters);
  const newValues = nativeMaterialParameters(b.program, b.parameters);
  const oldInputs = a.inputs;
  const newInputs = b.inputs;
  return (
    oldValues.length !== newValues.length ||
    oldValues.some((value, index) => !Object.is(value, newValues[index])) ||
    oldInputs?.length !== newInputs?.length ||
    (oldInputs?.some((value, index) => !Object.is(value, newInputs![index])) ?? false)
  );
}

/**
 * GI-only emission upper bound of one material slot (GI B1 emitter sampling weight).
 * 0 proves the opaque program has no emissive output. A Standard graph scales an LDR
 * emissive texture (<= 1) by the "emissive c" factors, so the bound is the largest live
 * factor of this publication snapshot. A custom graph has no interval analysis: 1.
 * The bound only weights emitter selection; it never enters radiance, so a loose bound
 * costs variance, not bias.
 */
function giEmissionBound(
  source: NativeSceneMaterialSource,
  program: NativeMaterialBindings["program"],
  constants: Float32Array
): number {
  if (program.outputs.emissive === undefined) {
    return 0;
  }
  if (source.material.appearance_definition?.graph !== undefined) {
    return 1;
  }
  let bound = 0;
  let found = false;
  for (let channel = 0; channel < 3; channel++) {
    const slots = program.parameterSlots[`emissive ${channel}`];
    if (slots === undefined) {
      continue;
    }
    for (const slot of slots) {
      found = true;
      bound = Math.max(bound, Math.abs(constants[slot.slot] ?? 0));
    }
  }
  return found ? bound : 1;
}
