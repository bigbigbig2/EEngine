import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { selectAppearanceProductProgram } from "../material/AppearanceGraphCompiler.js";
import type { Texture } from "../texture/Texture.js";
import {
  lowerNativeMaterial,
  type NativeMaterialProgram,
  type NativeMaterialVtFeedbackSlot,
} from "../shaders/native/native_material.js";
import type { AppearanceStaticLease } from "./AppearanceStaticResidency.js";
import type { NativeMaterialProducts } from "./NativeMaterialProducts.js";
import { NATIVE_PACKED_PRODUCT_WGSL } from "../shaders/native/native_material_products.js";
import { VIRTUAL_TEXTURE_SAMPLE_WGSL } from "../shaders/virtual_texture.js";
import {
  IMAGE_TEXTURE_SAMPLE_WGSL,
  IMAGE_TEXTURE_CAPPED_SAMPLE_WGSL,
} from "../shaders/image_texture_sampling.js";
import { VT_COMPACT_WORDS } from "./VirtualTextureAbi.js";
import type { TextureBindingSet } from "./TextureResidency.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import { encodeSamplerClass, GPU_MATERIAL_VISIBILITY_SAMPLER as S } from "./GpuMaterialVisibilityAbi.js";
import {
  decodeGpuTextureRef,
  encodeGpuTextureRef,
  GPU_TEXTURE_REF_INVALID,
  GPU_TEXTURE_REF_WGSL,
  GPU_TEXTURE_CLAMPED_SAMPLE_WGSL,
  GPU_TEXTURE_CLAMPED_CAPPED_SAMPLE_WGSL,
} from "./GpuTextureRefAbi.js";
import {
  nativeMaterialRequiredBanks,
  planNativeMaterialPhysicalBanks,
  type NativeMaterialPhysicalBankProfile,
} from "./NativeMaterialPhysicalBanks.js";

export interface NativeMaterialBindingSource {
  readonly graph: CompiledAppearanceGraph;
  readonly program: NativeMaterialProgram;
  readonly bindingSet: TextureBindingSet;
  readonly physicalProfile?: NativeMaterialPhysicalBankProfile;
  /** Material-local physical routes from TextureResidencyStage, not logical handles. */
  readonly textureRoutingRefs: ReadonlyMap<Texture, number>;
  readonly textureMipRanges: ReadonlyMap<Texture, readonly [number, number]>;
  readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>;
  /** Static residency leases indexed by assetId. Caller retains these through the last consumer fence. */
  readonly products?: ReadonlyMap<string, AppearanceStaticLease>;
  /** Exact finite physical representation when separate Product textures exceed limits. */
  readonly packedProducts?: NativeMaterialProducts;
  /** Use the owner's sampler cache; this helper only runs when preparing a publication. */
  readonly obtainSampler: (descriptor: GPUSamplerDescriptor) => GPUSampler;
  readonly group?: number;
  readonly visibility?: GPUShaderStageFlags;
  readonly sharedTextureAbi?: boolean;
  /** Authored hashed foliage alpha ceiling. No effect on RGB or normal maps. */
  readonly alphaMaxLod?: number;
}

export interface NativeMaterialBindings {
  /** Composed callbacks + evaluator. Routes are additional immutable instance constants. */
  readonly program: NativeMaterialProgram;
  readonly group: number;
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly entries: readonly GPUBindGroupEntry[];
  readonly bankMask: number;
  readonly productTextureCount: number;
  readonly routeConstantBytes: number;
  /** Scene requests this only for MASK. It is an independently lowered alpha
   * dependency graph, with its own resource layout and parameter offsets. */
  readonly coverage?: NativeMaterialBindings;
}

/** Finite change detector for Temporal invalidation, never exact resource identity. */
export function nativeMaterialRevision(parts: readonly (string | number)[]): number {
  let hash = 2166136261;
  for (const part of parts) {
    const text = `${typeof part}:${part};`;
    for (let index = 0; index < text.length; index++) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 16777619) >>> 0;
    }
  }
  return hash || 1;
}

/** Native binding glue over the existing residency contracts. No buffer, dispatch, submit,
 * resource lifetime owner, Tape, field heap or runtime interpreter is introduced.
 * Source transforms are already applied by lowerNativeMaterial. TextureResidency banks
 * already decode RGB/alpha; Product textures already contain cooked linear half values.
 * Cost: 28B/query route constants, 20B/nonconstant Product mapping, no per-pixel writes,
 * one sample per requested CXY point and the existing residency clamp/routing ALU.
 */
export function createNativeMaterialBindings(source: NativeMaterialBindingSource): NativeMaterialBindings {
  const { graph, program } = source;
  if (program.key !== lowerNativeMaterial(graph,program.pointHeight===true).key) {
    throw new RangeError("Native material binding graph must match the unbound native program");
  }
  const group = source.group ?? 3;
  if (!Number.isInteger(group) || group < 0) {
    throw new RangeError("Native material group must be a nonnegative integer");
  }
  const visibility = source.visibility ?? GPUShaderStage.COMPUTE;
  const constants = [...program.constants];
  const layoutEntries: GPUBindGroupLayoutEntry[] = [];
  const entries: GPUBindGroupEntry[] = [];
  const declarations: string[] = [];
  const callbacks: string[] = [];
  const pointHeight=program.pointHeight===true&&program.textureQueries.some(n=>n>0);
  // Same mip0 logical texels (hardware sRGB decode on textureLoad), with
  // exact bilinear derivatives in the actual authored UV parameterization.
  // Potential derivative discontinuities are explicit rather than finite
  // epsilon approximations. Unused derivatives never disqualify a value.
  const pointCommon=pointHeight?`
fn native_point_bad()->NativePointSample{return NativePointSample(vec4f(0),vec4f(0),vec4f(0),false);}
fn native_point_address(v:i32,n:i32,mode:u32)->i32{
 if mode==0u{return clamp(v,0,n-1);}
 let p=select(n,n*2,mode==2u);let a=((v%p)+p)%p;
 return select(a,p-a-1,mode==2u&&a>=n);
}
fn native_point_at(v:vec2i,size:vec2i,address:u32)->vec2i{
 return vec2i(native_point_address(v.x,size.x,address&3u),native_point_address(v.y,size.y,(address>>2u)&3u));
}
fn native_point_finite(v:vec4f)->bool{return all(abs(v)<=vec4f(3.402823466e38));}
fn native_point_routing(texture_reference:u32,s:NativePointSample)->NativePointSample{
 let zero=eengine_texture_ref_apply_routing(texture_reference,vec4f(0));
 return NativePointSample(eengine_texture_ref_apply_routing(texture_reference,s.value),eengine_texture_ref_apply_routing(texture_reference,s.dx)-zero,eengine_texture_ref_apply_routing(texture_reference,s.dy)-zero,s.valid);
}
fn native_point_unpremul(s:NativePointSample,need:bool)->NativePointSample{
 var v=s;if s.value.a>0.0{
   let rgb=s.value.rgb/s.value.a;
   v.value=vec4f(rgb,s.value.a);
   v.dx=vec4f((s.dx.rgb-rgb*s.dx.a)/s.value.a,s.dx.a);
   v.dy=vec4f((s.dy.rgb-rgb*s.dy.a)/s.value.a,s.dy.a);
 }else{v.value=vec4f(0);v.dx=vec4f(0);v.dy=vec4f(0);v.valid=v.valid&&(!need||s.value.a!=0.0);}
 return v;
}
fn native_point_normal(s:NativePointSample,need:bool)->NativePointSample{
 var v=s;let p=2.0*s.value.rg-1.0;let q=1.0-dot(p,p);let z=sqrt(max(0.0,q));
 v.value=vec4f(s.value.rg,0.5+0.5*z,1.0);
 v.dx=vec4f(s.dx.rg,0.0,0.0);v.dy=vec4f(s.dy.rg,0.0,0.0);
 if q>0.0{v.dx.b=-dot(p,s.dx.rg)/z;v.dy.b=-dot(p,s.dy.rg)/z;}
 else if q==0.0&&need&&(dot(p,s.dx.rg)!=0.0||dot(p,s.dy.rg)!=0.0){v.valid=false;}
 return v;
}
fn native_point_resident_texel(tex:texture_2d_array<f32>,layer:i32,at:vec2i,size:vec2i,address:u32)->NativePointSample{
 let v=textureLoad(tex,native_point_at(at,size,address),layer,0);
 return NativePointSample(v,vec4f(0),vec4f(0),native_point_finite(v));
}
`:"";
  const pointFilterBody=(fetch:(at:string)=>string)=>`
 let size=vec2i(logical);let scaled=uv*logical;
 if any(size<=vec2i(0))||!all(abs(scaled)<=vec2f(8388608.0)){return native_point_bad();}
 let derivative_axes=vec2<bool>(duvT.x!=0.0||duvB.x!=0.0,duvT.y!=0.0||duvB.y!=0.0);
 if !linear{
   let at=vec2i(floor(scaled));let a=${fetch("at")};
   var valid=a.valid;
   if need&&derivative_axes.x&&fract(scaled.x)==0.0{let l=${fetch("at-vec2i(1,0)")};valid=valid&&l.valid&&all(l.value==a.value);}
   if need&&derivative_axes.y&&fract(scaled.y)==0.0{let u=${fetch("at-vec2i(0,1)")};valid=valid&&u.valid&&all(u.value==a.value);}
   if need&&derivative_axes.x&&derivative_axes.y&&all(fract(scaled)==vec2f(0)){let d=${fetch("at-vec2i(1,1)")};valid=valid&&d.valid&&all(d.value==a.value);}
   return NativePointSample(a.value,vec4f(0),vec4f(0),valid);
 }
 let pixel=scaled-0.5;let at=vec2i(floor(pixel));let f=fract(pixel);
 let a=${fetch("at")};let b=${fetch("at+vec2i(1,0)")};let c=${fetch("at+vec2i(0,1)")};let d=${fetch("at+vec2i(1,1)")};
 let value=mix(mix(a.value,b.value,f.x),mix(c.value,d.value,f.x),f.y);
 var valid=a.valid&&b.valid&&c.valid&&d.valid;
 let gx=mix(b.value-a.value,d.value-c.value,f.y);
 let gy=mix(c.value-a.value,d.value-b.value,f.x);
 if need&&derivative_axes.x&&f.x==0.0{
   let l=${fetch("at-vec2i(1,0)")};let m=${fetch("at+vec2i(-1,1)")};
   valid=valid&&l.valid&&m.valid&&all(gx==mix(a.value-l.value,c.value-m.value,f.y));
 }
 if need&&derivative_axes.y&&f.y==0.0{
   let l=${fetch("at-vec2i(0,1)")};let m=${fetch("at+vec2i(1,-1)")};
   valid=valid&&l.valid&&m.valid&&all(gy==mix(a.value-l.value,b.value-m.value,f.x));
 }
 let dt=select(vec4f(0),gx*(logical.x*duvT.x)+gy*(logical.y*duvT.y),need);
 let db=select(vec4f(0),gx*(logical.x*duvB.x)+gy*(logical.y*duvB.y),need);
 return NativePointSample(value,dt,db,valid&&native_point_finite(value)&&native_point_finite(dt)&&native_point_finite(db));
`;
  const pointResident=pointHeight?`
fn native_point_resident(tex:texture_2d_array<f32>,texture_reference:u32,sc:u32,layer:i32,uv:vec2f,logical:vec2f,duvT:vec2f,duvB:vec2f,need:bool)->NativePointSample{
 let code=(sc&EENGINE_MATERIAL_SAMPLER_MIP_MASK)>>EENGINE_MATERIAL_SAMPLER_MIP_SHIFT;
 if !eengine_texture_ref_valid(texture_reference)||(code!=0u&&code!=EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE)||any(vec2f(textureDimensions(tex,0))<logical)||layer<0||u32(layer)>=textureNumLayers(tex){return native_point_bad();}
 let address=sc&15u;let linear=(sc&EENGINE_MATERIAL_SAMPLER_LINEAR)!=0u;
 ${pointFilterBody(at=>`native_point_resident_texel(tex,layer,${at},size,address)`)}
}
`:"";
  const pointVt=()=>`
fn native_point_vt_texel(table:texture_2d_array<u32>,atlas:texture_2d_array<f32>,material:u32,metadata:u32,at:vec2i,size:vec2i,address:u32)->NativePointSample{
 let coord=(vec2f(native_point_at(at,size,address))+0.5)/vec2f(size);
 let hit=native_vt_lookup(table,material,metadata,0u,coord);
 if hit.generation==0u||hit.level!=0u{return native_point_bad();}
 let slot=hit.slot&255u;let pos=vec2i(vec2u(slot&15u,slot>>4u))*144+vec2i(floor(hit.local));
 let layer=i32(hit.slot>>8u);
 if any(pos<vec2i(0))||any(pos>=vec2i(textureDimensions(atlas,0)))||u32(layer)>=textureNumLayers(atlas){return native_point_bad();}
 let v=textureLoad(atlas,pos,layer,0);
 return NativePointSample(v,vec4f(0),vec4f(0),native_point_finite(v));
}
fn native_point_vt(table:texture_2d_array<u32>,atlas:texture_2d_array<f32>,material:u32,metadata:u32,uv:vec2f,logical:vec2f,address:u32,linear:bool,duvT:vec2f,duvB:vec2f,need:bool)->NativePointSample{
 ${pointFilterBody(at=>`native_point_vt_texel(table,atlas,material,metadata,${at},size,address)`)}
}
`;
  const resources = new Map<string | GPUTexture, number>();
  const bankSelectors = new Map<string, string>();
  const revisions: (string | number)[] = [source.bindingSet.id, source.bindingSet.generation];
  let bankMask = 0;
  let productTextureCount = 0;
  let packedProductHelpers = "";
  let virtualTextures = false;
  let virtualTextureScreenPriority = false;
  const alphaMaxLod = source.alphaMaxLod;
  if (alphaMaxLod !== undefined && (!Number.isFinite(alphaMaxLod) || alphaMaxLod < 0 || alphaMaxLod > 32)) {
    throw new RangeError("Native alpha maximum LOD must be finite and in [0, 32]");
  }
  let paddedSampling = false;
  let paddedCappedSampling = false;
  let alignedCappedSampling = false;
  revisions.push(alphaMaxLod ?? 32);
  const constant = (value: number): string => {
    if (!Number.isFinite(Math.fround(value))) {
      throw new RangeError("Native material route constants must be finite f32");
    }
    const slot = constants.length;
    constants.push(Math.fround(value));
    return `native_material_constant(material_base, ${slot}u)`;
  };
  const resource = (
    key: string | GPUTexture,
    name: string,
    layout: Pick<GPUBindGroupLayoutEntry, "texture" | "sampler">,
    value: () => GPUBindingResource,
    type: string,
  ): string => {
    let binding = resources.get(key);
    if (binding === undefined) {
      binding = resources.size;
      resources.set(key, binding);
      layoutEntries.push({ binding, visibility, ...layout });
      entries.push({ binding, resource: value() });
      declarations.push(
        `@group(${group}) @binding(${binding}) var native_material_resource_${binding}: ${type}; // ${name}`,
      );
    }
    return `native_material_resource_${binding}`;
  };
  const profile =
    source.physicalProfile ??
    planNativeMaterialPhysicalBanks([
      {
        banks: nativeMaterialRequiredBanks(
          graph,
          source.bindingSet,
          source.textureRoutingRefs,
          source.texturePublications,
        ),
        limit: 16,
      },
    ])[0]!;
  const bankTextures =
    graph.samples.length === 0
      ? []
      : profile.banks.map((bank, slot) =>
          resource(
            `bank/profile/${slot}`,
            `physical bank ${slot}`,
            { texture: { sampleType: "float", viewDimension: "2d-array" } },
            () => bank.view,
            "texture_2d_array<f32>",
          ),
        );
  const profileSlot = (localSlot: number): number => {
    const descriptor = source.bindingSet.bankDescriptors[localSlot];
    const slot = descriptor && profile.slots.get(descriptor.segment);
    if (slot === undefined || profile.banks[slot]?.view !== source.bindingSet.textureBanks[localSlot]) {
      throw new RangeError("Native physical bank profile does not contain its complete source route");
    }
    bankMask |= 1 << slot;
    return slot;
  };
  const bankSample = (sampler: string, maximumLod?: number, aligned = false): string => {
    const limited = maximumLod !== undefined && maximumLod < 32;
    const key = `${sampler}/${limited ? "cap" : "full"}/${aligned ? "aligned" : "padded"}`;
    let name = bankSelectors.get(key);
    if (name !== undefined) {
      return name;
    }
    name = `native_material_bank_sample_${bankSelectors.size}`;
    bankSelectors.set(key, name);
    if (aligned) {
      alignedCappedSampling ||= limited;
      const ceiling = limited ? ", maximum_lod" : "";
      callbacks.push(`
fn ${name}(reference: u32, sampler_class: u32, uv: vec2f, layer: i32, dx: vec2f, dy: vec2f${limited ? ", maximum_lod: f32" : ""}) -> vec4f {
  switch eengine_texture_ref_bank(reference) {
${bankTextures.map((texture, slot) => `    case ${slot}u: { return eengine_sample_texture_clamped${limited ? "_capped" : ""}(${texture}, ${sampler}, reference, sampler_class, uv, layer, dx, dy${ceiling}); }`).join("\n")}
    default: { return vec4f(0.0); }
  }
}`);
      return name;
    }
    paddedSampling = true;
    paddedCappedSampling ||= limited;
    const ceiling = limited ? ", maximum_lod" : "";
    callbacks.push(`
fn ${name}(reference: u32, sampler_class: u32, uv: vec2f, layer: i32, dx: vec2f, dy: vec2f, logical: vec2f, anisotropy: f32${limited ? ", maximum_lod: f32" : ""}) -> vec4f {
  switch eengine_texture_ref_bank(reference) {
${bankTextures.map((texture, slot) => `    case ${slot}u: { return image_texture_sample${limited ? "_capped" : ""}(${texture}, ${sampler}, reference, sampler_class, uv, layer, dx, dy, logical, anisotropy${ceiling}); }`).join("\n")}
    default: { return vec4f(0.0); }
  }
}`);
    return name;
  };
  // Keep VT footprint sharing 100% data-driven via per-material runtime flags stored in the
  // existing unused low-ref constant slot (0 extra constant bytes, 0 ExecutionBin/ProgramKey split).
  interface VtSharePlan {
    readonly index: number;
    readonly uvKey: string;
    readonly transformSlot: number;
    readonly metadataSlot: number;
    readonly samplerSlot: number;
    readonly shareSlot: number;
    readonly isColor: boolean;
    readonly address: number;
    readonly offset: readonly [number, number];
    readonly scale: readonly [number, number];
    readonly rotationCos: number;
    readonly rotationSin: number;
    readonly mips: readonly { readonly width: number; readonly height: number }[];
    coordLeader: number;
  }
  const vtPlans = new Map<number, VtSharePlan>();
  const vtCoordGroups = new Map<string, VtSharePlan[]>();
  interface PendingSampleEmit {
    readonly index: number;
    readonly virtual: boolean;
    readonly needsColor: boolean;
    readonly hasCoverage: boolean;
    readonly low: string;
    readonly high: string;
    readonly fallback: readonly string[];
    readonly primarySample: string;
    readonly table?: string;
    readonly atlas?: string;
    readonly atlasSampler?: string;
    readonly metadataSlot?: number;
    readonly isColor?: boolean;
    readonly linear?: boolean;
    readonly maxAniso?: number;
    readonly premultiplied: boolean;
    readonly alphaSample: string;
  }
  const pendingSamples: PendingSampleEmit[] = [];
  const vtFeedbackSlots: NativeMaterialVtFeedbackSlot[] = [];
  const resolveUvInput = (uv: readonly [number, number]): "uv0" | "uv1" | "uv2" => {
    const uInst = graph.instructions[uv[0]];
    const vInst = graph.instructions[uv[1]];
    if (
      uInst?.input === vInst?.input &&
      uInst?.channel === 0 &&
      vInst?.channel === 1 &&
      (uInst.input === "uv0" || uInst.input === "uv1" || uInst.input === "uv2")
    ) {
      return uInst.input;
    }
    return "uv0";
  };
  graph.samples.forEach((sample, index) => {
    const binding = sample.binding;
    const sourceReference = source.textureRoutingRefs.get(binding.texture) ?? GPU_TEXTURE_REF_INVALID;
    const decoded = decodeGpuTextureRef(sourceReference);
    if (sourceReference !== GPU_TEXTURE_REF_INVALID && decoded === null) {
      throw new RangeError("Native material requires a valid physical TextureResidency route");
    }
    const publication = source.texturePublications.get(binding.texture);
    const coverage = publication?.coverage;
    const needsAlpha = (sample.readMask & 8) !== 0;
    const needsColor = (sample.readMask & 7) !== 0 || (needsAlpha && coverage === undefined);
    const virtual = needsColor ? publication?.virtual : undefined;
    const reference =
      decoded && !virtual
        ? encodeGpuTextureRef(needsColor ? profileSlot(decoded.bankClass) : 0, decoded.layer, decoded.routing)
        : GPU_TEXTURE_REF_INVALID;
    const mipRange = source.textureMipRanges.get(binding.texture);
    const minimumMip = publication?.currentMinimumMip ?? mipRange?.[0];
    const samplerClass = encodeSamplerClass(
      {
        wrapS: binding.sampler[4],
        wrapT: binding.sampler[5],
        minFilter: binding.sampler[1],
        magFilter: binding.sampler[2],
        image_source: binding.texture.image_source,
      } as Texture,
      minimumMip === undefined ? undefined : [minimumMip, mipRange?.[1] ?? minimumMip],
    );
    revisions.push(
      binding.contentVersion ?? "unversioned",
      sourceReference,
      reference,
      samplerClass.value,
      publication?.slot ?? 0,
      publication?.generation ?? 0,
      publication?.currentRevision ?? publication?.revision ?? 0,
    );
    // Two exact u16 values avoid transporting a u32 as a lossy f32 or NaN payload.
    const lowSlot = constants.length;
    const low = constant(reference & 0xffff);
    const high = constant(reference >>> 16);
    const samplerSlot = constants.length;
    const samplerValue = constant(samplerClass.value);
    const fallback = binding.fallback.map(constant);
    const coverageSlot =
      needsAlpha && coverage
        ? source.bindingSet.bankDescriptors.findIndex((descriptor) => descriptor.segment === coverage.segment)
        : -1;
    if (needsAlpha && coverage && coverageSlot < 0)
      throw new Error("Native exact coverage plane missing from material tuple");
    const alphaReference =
      coverageSlot >= 0
        ? encodeGpuTextureRef(profileSlot(coverageSlot), Math.max(1, coverage!.layer))
        : GPU_TEXTURE_REF_INVALID;
    const wrap = (address: number): GPUAddressMode =>
      address === 0 ? "clamp-to-edge" : address === 2 ? "mirror-repeat" : "repeat";
    const wrapU = wrap(samplerClass.value & S.AddressMask);
    const wrapV = wrap((samplerClass.value >> S.AddressVBits) & S.AddressMask);
    const filter = (samplerClass.value & S.LinearBit) !== 0 ? "linear" : "nearest";
    const obtainMaterialSampler = (anisotropy: number, maximumLod?: number): string =>
      resource(
        `sampler/${wrapU}/${wrapV}/${filter}/${anisotropy}/${maximumLod ?? 32}`,
        `${wrapU}/${wrapV} ${filter} anisotropy ${anisotropy}`,
        { sampler: { type: "filtering" } },
        () =>
          source.obtainSampler({
            addressModeU: wrapU,
            addressModeV: wrapV,
            minFilter: filter,
            magFilter: filter,
            mipmapFilter: filter,
            maxAnisotropy: anisotropy,
            ...(maximumLod !== undefined ? { lodMaxClamp: maximumLod } : {}),
          }),
        "sampler",
      );
    const isExactRgba = binding.texture.image_source?.directory.planes[0]?.semantic === "exact-rgba";
    const sampler =
      !virtual && needsColor
        ? obtainMaterialSampler(needsColor && filter === "linear" && !virtual && !isExactRgba ? 8 : 1)
        : "";
    // Exact alpha must match Visibility/VSM sampling; only RGB gets anisotropy.
    const alphaSampler = needsAlpha ? obtainMaterialSampler(1, alphaMaxLod) : sampler;
    const metadata = binding.texture.image_source?.directory;
    // Block-aligned BC and R8 resident planes match their physical textureDimensions 1:1 at every mip
    // (ImageTextureLayout.hardwareDomain), so they can use direct hardware sampling and omit the
    // padded software-aniso loops that bloat DXC compile time on multi-texture AppearanceGraphs.
    const primaryAligned =
      metadata !== undefined &&
      (!metadata.planes.some((plane) => plane.target.startsWith("bc")) ||
        ((metadata.width & 3) === 0 && (metadata.height & 3) === 0));
    const logical = `vec2f(${constant(metadata?.width ?? 1)}, ${constant(metadata?.height ?? 1)})`;
    let primarySample =
      needsColor && !virtual
        ? primaryAligned
          ? `${bankSample(sampler, undefined, true)}(reference, u32(${samplerValue}), uv, i32(eengine_texture_ref_layer(reference)), dx, dy)`
          : `${bankSample(sampler)}(reference, u32(${samplerValue}), uv, i32(eengine_texture_ref_layer(reference)), dx, dy, ${logical}, 8.0)`
        : "vec4f(1.0)";
    let vtTable: string | undefined;
    let vtAtlas: string | undefined;
    let vtAtlasSampler: string | undefined;
    let vtMetadataSlot: number | undefined;
    let vtIsColor: boolean | undefined;
    let vtLinear: boolean | undefined;
    let vtMaxAniso: number | undefined;
    if (virtual) {
      virtualTextures = true;
      virtualTextureScreenPriority ||= virtual.screenPriority === true;
      const table = resource(
        virtual.table,
        "VT integer page table",
        { texture: { sampleType: "uint", viewDimension: "2d-array" } },
        () => virtual.tableView,
        "texture_2d_array<u32>",
      );
      const atlas = resource(
        virtual.atlas,
        "VT physical format atlas",
        { texture: { sampleType: "float", viewDimension: "2d-array" } },
        () => virtual.atlasView,
        "texture_2d_array<f32>",
      );
      // Only normal maps ("normal-xy" / Toksvig "moment-xyz") feed dpdx(mapped_normal - normal) Specular AA
      // and need continuous dual-mip trilinear filtering; scalar PBR maps (BaseColor, ORM, emissive) share
      // single-mip IGN dithering and reuse *grp.
      const semantic = metadata?.planes[0]?.semantic;
      const isColor = semantic !== "normal-xy" && semantic !== "moment-xyz";
      // Align Data & Color anisotropy (8x) so NativeVtGroupLookup shares one page-table fetch across BaseColor/Normal/ORM.
      const maxAniso = filter === "linear" ? 8 : 1;
      const atlasSampler = resource(
        `vt-sampler/${filter}/${maxAniso}`,
        "VT clamped physical footprint",
        { sampler: { type: "filtering" } },
        () =>
          source.obtainSampler({
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
            minFilter: filter,
            magFilter: filter,
            mipmapFilter: filter,
            maxAnisotropy: maxAniso,
          }),
        "sampler",
      );
      // Compact 16B (4-word) per-VT-texture metadata: [w0, h0, base0, packed_meta].
      // packed_meta = (levels & 31) | ((tail & 31) << 5) | (isSquarePot << 10) | ((channel & 3) << 11).
      const offset = constants.length;
      const mip0 = virtual.mips[0]!;
      const w0 = mip0.width;
      const h0 = mip0.height;
      const base0 = mip0.base;
      const levels = virtual.mips.length;
      const tail = virtual.tailFirst;
      const channel = (virtual.channel ?? 0) & 3;
      const isSquarePot = w0 === h0 && w0 >= 128 && (w0 & (w0 - 1)) === 0 ? 1 : 0;
      const packedMeta = (levels & 31) | ((tail & 31) << 5) | (isSquarePot << 10) | (channel << 11);
      constant(w0);
      constant(h0);
      constant(base0);
      constant(packedMeta);
      if (constants.length - offset !== VT_COMPACT_WORDS) {
        throw new RangeError("Compact VT metadata word count mismatch");
      }
      vtTable = table;
      vtAtlas = atlas;
      vtAtlasSampler = atlasSampler;
      vtMetadataSlot = offset;
      vtIsColor = isColor;
      vtLinear = filter === "linear";
      vtMaxAniso = maxAniso;
      const vtSampleFn = isColor ? "native_vt_sample_color_coord" : "native_vt_sample_data_coord";
      primarySample = `${vtSampleFn}(${table}, ${atlas}, ${atlasSampler}, material_base,
        ${offset}u,
        ${filter === "linear"}, ${maxAniso.toFixed(1)},
        native_vt_coord(vec2f(native_material_constant(material_base, ${offset}u), native_material_constant(material_base, ${offset + 1}u)), u32(${samplerValue}) & 15u, uv, dx, dy))`;
      const transformSlot = program.sampleTransformSlots[index] ?? -1;
      const hasVtPlan = !needsAlpha && program.textureQueries[index] === 1 && transformSlot >= 0;
      vtFeedbackSlots.push({
        uvInput: resolveUvInput(sample.uv),
        transformSlot,
        metadataSlot: offset,
        samplerSlot,
        shareSlot: hasVtPlan ? lowSlot : -1,
        linear: filter === "linear",
        maxAniso,
      });
      if (hasVtPlan) {
        const uvKey = `${sample.uv[0]},${sample.uv[1]}`;
        const plan: VtSharePlan = {
          index,
          uvKey,
          transformSlot,
          metadataSlot: offset,
          samplerSlot,
          shareSlot: lowSlot,
          isColor,
          address: samplerClass.value & 15,
          offset: [Math.fround(binding.offset[0]!), Math.fround(binding.offset[1]!)],
          scale: [Math.fround(binding.scale[0]!), Math.fround(binding.scale[1]!)],
          rotationCos: Math.fround(Math.cos(binding.rotation)),
          rotationSin: Math.fround(Math.sin(binding.rotation)),
          mips: virtual.mips,
          coordLeader: index,
        };
        vtPlans.set(index, plan);
      }
    }
    let valueExpression = "eengine_texture_ref_apply_routing(reference, value)";
    if (virtual) {
      valueExpression = "value";
    }
    if (metadata?.planes[0]?.semantic === "normal-xy") {
      // Reconstruct at the sample boundary, before arbitrary graph channel reads.
      valueExpression =
        "vec4f(value.rg, 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(value.rg * 2.0 - 1.0, value.rg * 2.0 - 1.0))), 1.0)";
    }
    let alphaSample = `return ${valueExpression};`;
    if (needsAlpha) {
      const alphaLow = constant(alphaReference & 0xffff);
      const alphaHigh = constant(alphaReference >>> 16);
      const alphaLayer = constant(coverage?.layer ?? 0);
      const alphaCeiling = alphaMaxLod !== undefined && alphaMaxLod < 32 ? `, ${constant(alphaMaxLod)}` : "";
      const alphaAligned = metadata !== undefined && (coverage !== undefined || primaryAligned);
      const alphaCall = alphaAligned
        ? `${bankSample(alphaSampler, alphaMaxLod, true)}(alpha_reference, u32(${samplerValue}), uv, i32(${alphaLayer}), dx, dy${alphaCeiling}).r`
        : `${bankSample(alphaSampler, alphaMaxLod, false)}(alpha_reference, u32(${samplerValue}), uv, i32(${alphaLayer}), dx, dy, ${logical}, 1.0${alphaCeiling}).r`;
      alphaSample = `let alpha_reference = u32(${alphaLow}) | (u32(${alphaHigh}) << 16u);
  if alpha_reference != EENGINE_TEXTURE_REF_INVALID {
    let alpha = ${alphaCall};
    return vec4f((${valueExpression}).rgb, alpha);
  }
  return ${valueExpression};`;
    }
    if(pointHeight){
      const need=(program.pointHeightSamples??[]).includes(index);
      const readBank=(ref:string,layer:string)=>`native_material_point_bank(${ref},u32(${samplerValue}),${layer},uv,${logical},duvT,duvB,${need})`;
      const primary=virtual?`native_point_vt(${vtTable},${vtAtlas},material_base,${vtMetadataSlot}u,uv,${logical},u32(${samplerValue})&15u,${filter==="linear"},duvT,duvB,${need})`:
        needsColor?readBank("reference","i32(eengine_texture_ref_layer(reference))"):"NativePointSample(vec4f(1),vec4f(0),vec4f(0),true)";
      // Exact separate Alpha coverage has its own actual physical layer.
      const cov=needsAlpha&&coverage?readBank(`(${alphaReference}u)`,`i32(${coverage.layer}u)`):"";
      // Use route constants for Alpha reference/layer as well: bound programs
      // are shared across source publications, never embed their instance IDs.
      const aRef=needsAlpha&&coverage?constant(alphaReference&0xffff):"";
      const aHi=needsAlpha&&coverage?constant(alphaReference>>>16):"";
      const aLayer=needsAlpha&&coverage?constant(coverage.layer):"";
      callbacks.push(`
fn native_material_sample_point_${index}(material_base:u32,uv:vec2f,duvT:vec2f,duvB:vec2f)->NativePointSample{
 let reference=u32(${low})|(u32(${high})<<16u);
 var s=${primary};
 ${needsColor&&metadata?.colorEncoding==="premultiplied-linear-v1"?`s=native_point_unpremul(s,${need});`:""}
 ${needsColor&&!virtual?"s=native_point_routing(reference,s);":""}
 ${metadata?.planes[0]?.semantic==="normal-xy"?`s=native_point_normal(s,${need});`:""}
 ${cov?`let alpha_ref=u32(${aRef})|(u32(${aHi})<<16u);let a=${readBank("alpha_ref",`i32(${aLayer})`)};s.value.a=a.value.r;s.dx.a=a.dx.r;s.dy.a=a.dy.r;s.valid=s.valid&&a.valid;`:""}
 return s;
}`);
    }
    pendingSamples.push({
      index,
      virtual: !!virtual,
      needsColor,
      hasCoverage: !!coverage,
      low,
      high,
      fallback,
      primarySample,
      table: vtTable,
      atlas: vtAtlas,
      atlasSampler: vtAtlasSampler,
      metadataSlot: vtMetadataSlot,
      isColor: vtIsColor,
      linear: vtLinear,
      maxAniso: vtMaxAniso,
      premultiplied: needsColor && metadata?.colorEncoding === "premultiplied-linear-v1",
      alphaSample,
    });
  });
  const sampleEmitOrder = [...program.source.matchAll(/^  let sample_(\d+)_0 =/gm)].map((m) => Number(m[1]));
  for (const idx of sampleEmitOrder) {
    const plan = vtPlans.get(idx);
    if (!plan) {
      continue;
    }
    let group = vtCoordGroups.get(plan.uvKey);
    if (!group) {
      group = [];
      vtCoordGroups.set(plan.uvKey, group);
    }
    group.push(plan);
  }
  // Share NativeVtCoord (8 VGPRs) across VT channels sharing the same structural UV pair.
  const sharedCoordLeaders = new Set<number>();
  for (const group of vtCoordGroups.values()) {
    const leader = group[0]!;
    if (group.length >= 2) {
      sharedCoordLeaders.add(leader.index);
    }
    for (const plan of group) {
      plan.coordLeader = leader.index;
    }
  }
  const sameTransform = (a: VtSharePlan, b: VtSharePlan): boolean =>
    Object.is(a.offset[0], b.offset[0]) &&
    Object.is(a.offset[1], b.offset[1]) &&
    Object.is(a.scale[0], b.scale[0]) &&
    Object.is(a.scale[1], b.scale[1]) &&
    Object.is(a.rotationCos, b.rotationCos) &&
    Object.is(a.rotationSin, b.rotationSin);
  for (const idx of sampleEmitOrder) {
    const plan = vtPlans.get(idx);
    if (!plan) {
      continue;
    }
    let flags = 0;
    const isIdentity =
      plan.offset[0] === 0 &&
      plan.offset[1] === 0 &&
      plan.scale[0] === 1 &&
      plan.scale[1] === 1 &&
      plan.rotationCos === 1 &&
      plan.rotationSin === 0;
    if (isIdentity) {
      flags |= 8;
    }
    if (plan.coordLeader !== plan.index) {
      const leader = vtPlans.get(plan.coordLeader)!;
      if (
        sameTransform(plan, leader) &&
        plan.address === leader.address &&
        plan.mips[0]!.width === leader.mips[0]!.width &&
        plan.mips[0]!.height === leader.mips[0]!.height
      ) {
        flags |= 1;
      }
    }
    constants[plan.shareSlot] = flags;
    revisions.push(flags);
  }
  for (const item of pendingSamples) {
    const plan = vtPlans.get(item.index);
    const premulBlock = item.premultiplied
      ? `if value.a > 0.0 {
    value = vec4f(value.rgb / value.a, value.a);
  } else {
    value = vec4f(0.0);
  }`
      : "";
    if (plan) {
      const directSampleFn = plan.isColor ? "native_vt_sample_color_coord" : "native_vt_sample_data_coord";
      const groupSampleFn = plan.isColor ? "native_vt_sample_color_group" : "native_vt_sample_data_group";
      const hasCoordGroup = sharedCoordLeaders.has(plan.coordLeader);
      if (hasCoordGroup && plan.coordLeader === plan.index) {
        callbacks.push(/* wgsl */ `
fn native_material_sample_${item.index}(material_base: u32, coord: NativeVtCoord, grp: ptr<function, NativeVtGroupLookup>) -> vec4f {
  var value = ${groupSampleFn}(${item.table!}, ${item.atlas!}, ${item.atlasSampler!}, material_base,
        ${item.metadataSlot!}u,
        ${item.linear!}, ${item.maxAniso!.toFixed(1)}, coord, grp);
  ${premulBlock}
  ${item.alphaSample}
}`);
      } else if (hasCoordGroup) {
        callbacks.push(/* wgsl */ `
fn native_material_sample_${item.index}(material_base: u32, c: vec2f, dx: vec2f, dy: vec2f, leader: NativeVtCoord, grp: ptr<function, NativeVtGroupLookup>) -> vec4f {
  var value: vec4f;
  if ((u32(native_material_constant(material_base, ${plan.shareSlot}u)) & 1u) != 0u) {
    value = ${groupSampleFn}(${item.table!}, ${item.atlas!}, ${item.atlasSampler!}, material_base,
        ${item.metadataSlot!}u,
        ${item.linear!}, ${item.maxAniso!.toFixed(1)}, leader, grp);
  } else {
    let coord = native_vt_transform_coord(material_base, ${plan.transformSlot}u, ${item.metadataSlot!}u, ${plan.samplerSlot}u, ${plan.shareSlot}u, c, dx, dy);
    value = ${directSampleFn}(${item.table!}, ${item.atlas!}, ${item.atlasSampler!}, material_base,
        ${item.metadataSlot!}u,
        ${item.linear!}, ${item.maxAniso!.toFixed(1)}, coord);
  }
  ${premulBlock}
  ${item.alphaSample}
}`);
      } else {
        callbacks.push(/* wgsl */ `
fn native_material_sample_${item.index}(material_base: u32, c: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let coord = native_vt_transform_coord(material_base, ${plan.transformSlot}u, ${item.metadataSlot!}u, ${plan.samplerSlot}u, ${plan.shareSlot}u, c, dx, dy);
  var value = ${directSampleFn}(${item.table!}, ${item.atlas!}, ${item.atlasSampler!}, material_base,
        ${item.metadataSlot!}u,
        ${item.linear!}, ${item.maxAniso!.toFixed(1)}, coord);
  ${premulBlock}
  ${item.alphaSample}
}`);
      }
    } else {
      callbacks.push(/* wgsl */ `
fn native_material_sample_${item.index}(material_base: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let reference = u32(${item.low}) | (u32(${item.high}) << 16u);
  if ${item.virtual || (!item.needsColor && item.hasCoverage) ? "false" : "reference == EENGINE_TEXTURE_REF_INVALID"} {
    return vec4f(${item.fallback.join(", ")});
  }
  var value = ${item.primarySample};
  ${premulBlock}
  ${item.alphaSample}
}`);
    }
  }
  (graph.productReads ?? []).forEach((read, index) => {
    revisions.push(read.field.contentKey);
    if (read.field.constant !== undefined) {
      return;
    }
    if (source.packedProducts !== undefined) {
      const payload = source.packedProducts;
      const packed = payload.field(read.field);
      if (!resources.has(payload.texture)) {
        productTextureCount++;
      }
      const texture = resource(
        payload.texture,
        "exact packed cooked Products",
        { texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" } },
        () => payload.view,
        "texture_2d_array<f32>",
      );
      const metadata = constants.length;
      packed.field.mips.forEach((mip, level) => {
        const offset = packed.offsets[level]!;
        constant(offset & 0xffff);
        constant(offset >>> 16);
        constant(mip.width);
        constant(mip.height);
      });
      const origin = read.asset.domainMin.map(constant);
      const scale = read.asset.domainMax.map((maximum, axis) => {
        const extent = maximum - read.asset.domainMin[axis]!;
        if (!(extent > 0)) {
          throw new RangeError("Native Product requires a positive coordinate domain");
        }
        return constant(1 / extent);
      });
      const channels = read.field.width === 3 ? 4 : read.field.width;
      packedProductHelpers = NATIVE_PACKED_PRODUCT_WGSL;
      callbacks.push(/* wgsl */ `
fn native_material_product_${index}(material_base: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  return native_product_sample(${texture}, material_base, ${metadata}u, ${packed.offsets.length}u, ${channels}u,
    vec2f(${origin.join(", ")}), vec2f(${scale.join(", ")}), uv, dx, dy);
}`);
      return;
    }
    const id = read.asset.runtime.manifest.assetId;
    const lease = source.products?.get(id);
    if (lease === undefined || lease.assetId !== id) {
      throw new RangeError(
        `Native material Product '${read.field.name}' requires its static residency lease`,
      );
    }
    const target = lease.destination(read.field.name);
    const base = read.field.mips[0]!;
    if (
      target.texture.format !== read.field.format ||
      target.texture.width !== base.width ||
      target.texture.height !== base.height ||
      target.texture.mipLevelCount !== read.field.mips.length ||
      !Number.isInteger(target.layer) ||
      target.layer < 0 ||
      target.layer >= target.texture.depthOrArrayLayers
    ) {
      throw new RangeError("Native material Product destination does not match the cooked field");
    }
    if (!resources.has(target.texture)) {
      productTextureCount++;
    }
    const texture = resource(
      target.texture,
      `Product ${read.field.name}`,
      { texture: { sampleType: "float", viewDimension: "2d-array" } },
      () => target.texture.createView({ dimension: "2d-array" }),
      "texture_2d_array<f32>",
    );
    const sampler = resource(
      "product-sampler/8",
      "cooked Product clamp linear",
      { sampler: { type: "filtering" } },
      () =>
        source.obtainSampler({
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          minFilter: "linear",
          magFilter: "linear",
          mipmapFilter: "linear",
          maxAnisotropy: 8,
        }),
      "sampler",
    );
    const layer = constant(target.layer);
    const origin = read.asset.domainMin.map(constant);
    const scale = read.asset.domainMax.map((maximum, axis) => {
      const extent = maximum - read.asset.domainMin[axis]!;
      if (!(extent > 0)) {
        throw new RangeError("Native material Product requires a positive coordinate domain");
      }
      return constant(1 / extent);
    });
    callbacks.push(/* wgsl */ `
fn native_material_product_${index}(material_base: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let origin = vec2f(${origin.join(", ")});
  let scale = vec2f(${scale.join(", ")});
  return textureSampleGrad(${texture}, ${sampler}, (uv - origin) * scale, i32(${layer}), dx * scale, dy * scale);
}`);
  });
  const sampling =
    graph.samples.length === 0
      ? ""
      : /* wgsl */ `
${source.sharedTextureAbi ? "" : GPU_TEXTURE_REF_WGSL}
const EENGINE_MATERIAL_SAMPLER_ADDRESS_MASK: u32 = ${S.AddressMask}u;
const EENGINE_MATERIAL_SAMPLER_LINEAR: u32 = ${S.LinearBit}u;
const EENGINE_MATERIAL_SAMPLER_MIP_MASK: u32 = ${S.MipMask}u;
const EENGINE_MATERIAL_SAMPLER_MIP_SHIFT: u32 = ${S.MipShift}u;
const EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE: u32 = ${S.FullMipCode}u;
${GPU_TEXTURE_CLAMPED_SAMPLE_WGSL}
${alignedCappedSampling ? GPU_TEXTURE_CLAMPED_CAPPED_SAMPLE_WGSL : ""}
${paddedSampling ? IMAGE_TEXTURE_SAMPLE_WGSL : ""}
${paddedSampling && paddedCappedSampling ? IMAGE_TEXTURE_CAPPED_SAMPLE_WGSL : ""}
`;
  let evaluatorSource = program.source;
  if (vtPlans.size > 0) {
    const outLines: string[] = [];
    for (const line of program.source.split("\n")) {
      const auxMatch = /^  let sample_(\d+)_(c|dx|dy|offset|scale|rotation) = /.exec(line);
      if (auxMatch) {
        const idx = Number(auxMatch[1]);
        const kind = auxMatch[2]!;
        const plan = vtPlans.get(idx);
        if (plan) {
          // Drop per-sample transform constants (moved into native_vt_transform_coord) and duplicate
          // raw c/dx/dy for followers sharing the same structural UV pair as their coordLeader.
          if (kind === "offset" || kind === "scale" || kind === "rotation") {
            continue;
          }
          if (plan.coordLeader !== idx) {
            continue;
          }
        }
      }
      const callMatch = /^  let sample_(\d+)_0 = native_material_sample_\d+\(material_base, .+\);$/.exec(line);
      if (callMatch) {
        const idx = Number(callMatch[1]);
        const plan = vtPlans.get(idx);
        if (plan) {
          const base = `sample_${plan.coordLeader}`;
          const hasCoordGroup = sharedCoordLeaders.has(plan.coordLeader);
          if (hasCoordGroup) {
            const leaderCoordVar = `vt_coord_${plan.coordLeader}_0`;
            const leaderGrpVar = `vt_grp_${plan.coordLeader}_0`;
            if (plan.coordLeader === idx) {
              outLines.push(
                `  let ${leaderCoordVar} = native_vt_transform_coord(material_base, ${plan.transformSlot}u, ${plan.metadataSlot}u, ${plan.samplerSlot}u, ${plan.shareSlot}u, ${base}_c, ${base}_dx, ${base}_dy);`,
              );
              outLines.push(`  var ${leaderGrpVar}: NativeVtGroupLookup;`);
              outLines.push(
                `  let sample_${idx}_0 = native_material_sample_${idx}(material_base, ${leaderCoordVar}, &${leaderGrpVar});`,
              );
            } else {
              outLines.push(
                `  let sample_${idx}_0 = native_material_sample_${idx}(material_base, ${base}_c, ${base}_dx, ${base}_dy, ${leaderCoordVar}, &${leaderGrpVar});`,
              );
            }
          } else {
            outLines.push(
              `  let sample_${idx}_0 = native_material_sample_${idx}(material_base, ${base}_c, ${base}_dx, ${base}_dy);`,
            );
          }
          continue;
        }
      }
      outLines.push(line);
    }
    evaluatorSource = outLines.join("\n");
  }
  const pointBank=pointHeight?`
fn native_material_point_bank(texture_reference:u32,sc:u32,layer:i32,uv:vec2f,logical:vec2f,duvT:vec2f,duvB:vec2f,need:bool)->NativePointSample{
 switch eengine_texture_ref_bank(texture_reference){
 ${bankTextures.map((texture,slot)=>`case ${slot}u:{return native_point_resident(${texture},texture_reference,sc,layer,uv,logical,duvT,duvB,need);}`).join("\n")}
 default:{return native_point_bad();}
 }
}
`:"";
  const shader = `${declarations.join("\n")}\n${sampling}\n${virtualTextures ? VIRTUAL_TEXTURE_SAMPLE_WGSL : ""}\n${pointHeight?`${pointCommon}\n${pointResident}\n${virtualTextures?pointVt():""}\n${pointBank}\n`:""}${packedProductHelpers}\n${callbacks.join("\n")}\n${evaluatorSource}`;
  const boundProgram: NativeMaterialProgram = Object.freeze({
    ...program,
    virtualTextures,
    virtualTextureScreenPriority,
    ...(vtFeedbackSlots.length > 0 ? { vtFeedbackSlots: Object.freeze(vtFeedbackSlots) } : {}),
    source: shader,
    key: JSON.stringify([program.key, shader, layoutEntries, virtualTextureScreenPriority]),
    constants: Object.freeze(constants),
    resourceRevision: nativeMaterialRevision(revisions),
  });
  return Object.freeze({
    program: boundProgram,
    group,
    layoutEntries: Object.freeze(layoutEntries),
    entries: Object.freeze(entries),
    bankMask,
    productTextureCount,
    routeConstantBytes: (constants.length - program.constants.length) * 4,
  });
}

/** Main visibility and VSM raster can both use the same scalar native alpha product.
 * Their own geometry producer supplies NativeMaterialInputs with C/X/Y before discard. */
export function nativeMaterialCoverageProgram(graph: CompiledAppearanceGraph): CompiledAppearanceGraph {
  const alpha = graph.outputs.alpha;
  if (alpha === undefined || alpha.length !== 1) {
    throw new RangeError("Native coverage requires one scalar alpha output");
  }
  return selectAppearanceProductProgram(graph, { alpha });
}

export function createNativeCoverageBindings(source: NativeMaterialBindingSource): NativeMaterialBindings {
  const graph = nativeMaterialCoverageProgram(source.graph);
  for (const sample of graph.samples) {
    const publication = source.texturePublications.get(sample.binding.texture);
    if (
      publication?.virtual &&
      ((sample.readMask & 7) !== 0 || ((sample.readMask & 8) !== 0 && !publication.coverage))
    ) {
      throw new RangeError("Coverage graph requires resident color/UV dependency; recook residentRoles");
    }
    if (
      (sample.readMask & 8) !== 0 &&
      sample.binding.texture.image_source?.directory.planes.some((plane) => plane.target.startsWith("bc")) &&
      source.texturePublications.get(sample.binding.texture)?.coverage === undefined
    ) {
      throw new RangeError("MASK coverage cannot substitute BC alpha for its exact R8 plane");
    }
  }
  return createNativeMaterialBindings({ ...source, graph, program: lowerNativeMaterial(graph) });
}
