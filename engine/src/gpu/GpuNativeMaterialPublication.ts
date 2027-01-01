import { type AuthoredDirectionalSky } from "../material/InternalAuthoredDirectionalSky.js";
import { packAuthoredMaterialProfiles, attachAuthoredMaterialProfile, markAuthoredDeltaGlassForOptics } from "./GpuAuthoredMaterialProfile.js";
import { validateAlphaHash, type AlphaHashProfile } from "../material/AlphaHash.js";
import type { TransparencyOrder } from "../material/StandardMaterial.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import type { NativeMaterialProgram } from "../shaders/native/native_material.js";
import { nativeMaterialParameters } from "../shaders/native/native_material.js";
import { AppearanceProgramRegistry } from "./AppearanceProgramRegistry.js";
import type {
  AppearanceProgramDescriptor,
  AppearanceProgramLease,
  AppearanceRenderDescriptor,
  AppearanceRenderLease
} from "./AppearanceProgramRegistry.js";
import { nativeMaterialRevision } from "./NativeMaterialBindings.js";
import { FINAL_PIXEL_DIRECTORY_WORDS, FINAL_PIXEL_DIRECTORY_WGSL } from "./FinalPixelAbi.js";
import {
  NATIVE_PUBLICATION_HEADER_WORDS,
  NATIVE_MATERIAL_HASHED_ALPHA_FLAG,
  NATIVE_MATERIAL_WIND_FLAG,
  NATIVE_MATERIAL_CONSTANT_EON_FLAG
} from "./NativePublicationAbi.js";

export interface NativeMaterialPublicationSource {
  readonly materialSlot: number;
  readonly authoredSky?:AuthoredDirectionalSky;
  /** Bit 0 rasterizes single-sided instances, bit 1 double-sided instances. */
  readonly sides?: number;
  /** Compatible complete physical material resources, including Product payloads;
   * not merely TextureResidency's owner-local source-bank set number. */
  readonly bindingSet: number;
  readonly program: NativeMaterialProgram;
  /** Full composed native shader and explicit resource layout, including route callbacks. */
  readonly descriptor?: AppearanceProgramDescriptor;
  readonly forward?: Readonly<{
    order?: TransparencyOrder;
    /** Card I/M6: true when `transmission_factor > 0` (mutually exclusive solid refractive glass domain). */
    refractive?: boolean;
    descriptor: AppearanceRenderDescriptor;
    insertion?: AppearanceRenderDescriptor;
    temporal?: AppearanceRenderDescriptor;
    receiver?: AppearanceRenderDescriptor;
    receiverCompose?: AppearanceRenderDescriptor;
    refractiveClosure?: AppearanceRenderDescriptor;
    materialEntries: readonly GPUBindGroupEntry[];
    unlit: boolean;
  }>;
  /** True only for transparent material slots deferred during a fast opaque bootstrap frame. */
  readonly skipBootstrapTransparent?: boolean;
  /** Actual frozen bulk optics + qualified surface kind (0 invalid, 6/7 valid), eight f32. */
  readonly rasterOpticalSource?:Float32Array;
  /** Card H2 Pillar 4 / Card I/M6: generic transparent Beer-Lambert + Fresnel + transmission optical parameters (0 B when opaque). */
  readonly shadowOptics?: Readonly<{
    readonly sigmaA: readonly [number, number, number];
    readonly ior: number;
    readonly minSlabThicknessM: number;
    readonly transmission?: number;
    readonly dispersion?: number;
  }>;
  /** Lightweight linear OpenPBR surface summary for off-screen dynamic CWBVH-8 hits (0 B extra VRAM). */
  readonly surfaceSummary?: Readonly<{
    readonly albedo: readonly [number, number, number];
    readonly alpha?: number;
    readonly emissive: readonly [number, number, number];
    readonly f0?: readonly [number, number, number];
    readonly roughness?: number;
    readonly metallic?: number;
    readonly coatFactor?: number;
    readonly coatRoughness?: number;
    readonly exactConstant?: boolean;
    readonly baseSpecularDisabled?:boolean;
    /** Private summary code: 1/2 true constant authored lobes; 3 requires actual graph evaluation. */
    readonly independentKind?: number;
    /** Actual opaque fractional-F90 source needs the exact directional solver. */
    readonly fractionalTransport?:"point"|"texturedPoint"|"footprint";
    /** Actual physical source not represented by the ordinary compact field. Same exact source queue. */
    readonly directionalTransport?:"point"|"texturedPoint"|"footprint";
    /** Ordinary EON-only directional source has a current same-source field response. */
    readonly eonFieldTransport?:boolean;
    /** Authored independent positive glossy source needs actual directional evaluation. */
    readonly independentTransport?:"point"|"texturedPoint"|"heightPoint"|"heightTexturePoint"|"footprint";
    readonly authoredDeltaGlass?: boolean;
    /** Current simple-solid closure, f32 exact roughness; material tint is existing RGB8. */
    readonly causticSolidRoughness?:number;
  }>;
  readonly parameters?: Readonly<Record<string, readonly number[]>>;
  readonly inputs?: Float32Array<ArrayBuffer>;
  /** Scene-owned monotonic nonzero value revision, when available. */
  readonly valueRevision?: number;
  /** Additional real resource-owner revision; combined with the binding helper's revision. */
  readonly resourceRevision?: number;
  /** Required for MASK. Full Surface evaluation is never a raster fallback. */
  readonly coverage?: Readonly<{
    program: NativeMaterialProgram;
    layoutEntries: readonly GPUBindGroupLayoutEntry[];
    materialEntries: readonly GPUBindGroupEntry[];
    parameters?: Readonly<Record<string, readonly number[]>>;
    inputs?: Float32Array<ArrayBuffer>;
  }>;
  /** Raster and shading share these two instance constants immediately after program.constants. */
  readonly raster?: Readonly<{
    alphaCutoff: number;
    alphaHash?: AlphaHashProfile;
    alphaMask: boolean;
    hasEmissiveTexture?: boolean;
    wind?: boolean;
    unlit?: boolean;
    extendedEon?: boolean;
    /** Exact material-wide f32 EON quantization, absent for per-pixel graph inputs. */
    constantEonByte?: number;
    extendedSlab1?: boolean;
    extendedSlab2?: boolean;
    extendedTileFlags?: number;
    fractionalF90?: boolean;
    fractionalF90Tail?:boolean;
    reflectionF90?:boolean;
    independentSource?:boolean;
    /** Pre-packed 8-word (`2 x vec4u`) Slab1/Slab2 constant template for Zero-UAV `ConstExtFastMrt`. */
    constExtClosure?: readonly [number, number, number, number, number, number, number, number];
  }>;
  /** Scheme 2B HW Large-Tri MRT descriptor (strictly `RT0..RT2` or `+RT3_AUX r32uint`, `<= 32 B` Core WebGPU). */
  readonly mrt?: Readonly<{
    tier: "fast" | "const-ext" | "extended-sparse";
    reflectionF90?:boolean;
    hasSlab2?: boolean;
    tileFlagsHint?: number;
    surfaceWeather: boolean;
    foliageOptics: boolean;
    physicalSun: boolean;
    layoutEntries: readonly GPUBindGroupLayoutEntry[];
    materialEntries: readonly GPUBindGroupEntry[];
  }>;
}

/** Exact 48-byte lighting record consumed by the native query shaders.
 * The immutable publication and value-identity test share this single packer. */
const packUnorm8x4 = (r: number, g: number, b: number, a: number): number => {
  const cr = Math.round(Math.min(Math.max(Number.isFinite(r) ? r : 0, 0), 1) * 255) & 0xff;
  const cg = Math.round(Math.min(Math.max(Number.isFinite(g) ? g : 0, 0), 1) * 255) & 0xff;
  const cb = Math.round(Math.min(Math.max(Number.isFinite(b) ? b : 0, 0), 1) * 255) & 0xff;
  const ca = Math.round(Math.min(Math.max(Number.isFinite(a) ? a : 1, 0), 1) * 255) & 0xff;
  return (cr | (cg << 8) | (cb << 16) | (ca << 24)) >>> 0;
};
const packRgb9e5 = (rIn: number, gIn: number, bIn: number): number => {
  const r = Number.isFinite(rIn) && rIn > 0 ? Math.min(rIn, 65408) : 0;
  const g = Number.isFinite(gIn) && gIn > 0 ? Math.min(gIn, 65408) : 0;
  const b = Number.isFinite(bIn) && bIn > 0 ? Math.min(bIn, 65408) : 0;
  const maxC = Math.max(r, g, b);
  if (!(maxC > 1e-7)) {
    return 0;
  }
  let expShared = Math.max(-16, Math.floor(Math.log2(maxC))) + 16;
  let denom = Math.pow(2, expShared - 24);
  let maxM = Math.floor(maxC / denom + 0.5);
  if (maxM === 512) {
    expShared += 1;
    denom *= 2;
  }
  const e = Math.min(Math.max(expShared, 0), 31);
  const rm = Math.min(511, Math.floor(r / denom + 0.5));
  const gm = Math.min(511, Math.floor(g / denom + 0.5));
  const bm = Math.min(511, Math.floor(b / denom + 0.5));
  return ((rm & 0x1ff) | ((gm & 0x1ff) << 9) | ((bm & 0x1ff) << 18) | ((e & 0x1f) << 27)) >>> 0;
};

export const NATIVE_LIGHTING_RECORD_WORDS=12;
/** Opaque-only source qualification in the existing reserved optics word 5. */
export const NATIVE_F90_SOURCE_POINT=0x46393031;
export const NATIVE_F90_SOURCE_FOOTPRINT=0x46393032;
export const NATIVE_F90_SOURCE_TEXTURE_POINT=0x46393033;
export const NATIVE_INDEPENDENT_SOURCE_POINT=0x494e4431;
export const NATIVE_INDEPENDENT_SOURCE_FOOTPRINT=0x494e4432;
export const NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT=0x494e4433;
export const NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT=0x494e4434;
export const NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT=0x494e4435;
export const NATIVE_EON_FIELD_SOURCE=0x454f4e31;
export const NATIVE_DIRECTIONAL_SOURCE_POINT=0x45585431;
export const NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT=0x45585432;
export const NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT=0x45585433;
export function packNativeLightingRecord(
  source: Pick<NativeMaterialPublicationSource,"shadowOptics"|"surfaceSummary">,
  optU32=new Uint32Array(NATIVE_LIGHTING_RECORD_WORDS),
  base=0,
  optF32=new Float32Array(optU32.buffer,optU32.byteOffset,optU32.length)
):Uint32Array {
  optU32.fill(0,base,base+NATIVE_LIGHTING_RECORD_WORDS);
  optF32[base+3]=1.5; optF32[base+4]=0.01;
  // Absent material OMM sentinel is retained; instance OMM owns the real mask.
  optU32[base+5]=0xffffffff;optU32[base+8]=0xffcccccc;
  const opt = source.shadowOptics;
  if (opt) {
    optF32[base + 0] = Math.max(0, Number.isFinite(opt.sigmaA[0]) ? opt.sigmaA[0] : 0);
    optF32[base + 1] = Math.max(0, Number.isFinite(opt.sigmaA[1]) ? opt.sigmaA[1] : 0);
    optF32[base + 2] = Math.max(0, Number.isFinite(opt.sigmaA[2]) ? opt.sigmaA[2] : 0);
    optF32[base + 3] = Math.max(1.0, Number.isFinite(opt.ior) ? opt.ior : 1.5);
    optF32[base + 4] = Math.max(0.0, Number.isFinite(opt.minSlabThicknessM) ? opt.minSlabThicknessM : 0.0);
    optF32[base + 6] = Math.min(Math.max(Number.isFinite(opt.dispersion) ? opt.dispersion! : 0, 0), 2.0);
    optF32[base + 7] = Math.min(Math.max(Number.isFinite(opt.transmission) ? opt.transmission! : 0, 0), 1);
  }
  const surf = source.surfaceSummary;
  if (surf) {
    if(opt&&surf.causticSolidRoughness!==undefined&&Number.isFinite(surf.causticSolidRoughness)&&surf.causticSolidRoughness>=0&&surf.causticSolidRoughness<=1){
      optF32[base+5]=Math.fround(surf.causticSolidRoughness);
      optU32[base+5]=(optU32[base+5]!|0x80000000)>>>0;
    }
    if(!opt&&surf.independentTransport)optU32[base+5]=surf.independentTransport==="point"?NATIVE_INDEPENDENT_SOURCE_POINT:surf.independentTransport==="texturedPoint"?NATIVE_INDEPENDENT_SOURCE_TEXTURE_POINT:surf.independentTransport==="heightPoint"?NATIVE_INDEPENDENT_SOURCE_HEIGHT_POINT:surf.independentTransport==="heightTexturePoint"?NATIVE_INDEPENDENT_SOURCE_HEIGHT_TEXTURE_POINT:NATIVE_INDEPENDENT_SOURCE_FOOTPRINT;
    else if(!opt&&surf.fractionalTransport)optU32[base+5]=surf.fractionalTransport==="point"?NATIVE_F90_SOURCE_POINT:surf.fractionalTransport==="texturedPoint"?NATIVE_F90_SOURCE_TEXTURE_POINT:NATIVE_F90_SOURCE_FOOTPRINT;
    else if(!opt&&surf.eonFieldTransport)optU32[base+5]=NATIVE_EON_FIELD_SOURCE;
    else if(!opt&&surf.directionalTransport)optU32[base+5]=surf.directionalTransport==="point"?NATIVE_DIRECTIONAL_SOURCE_POINT:surf.directionalTransport==="texturedPoint"?NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT:NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT;
    optU32[base + 8] = packUnorm8x4(surf.albedo[0], surf.albedo[1], surf.albedo[2], surf.alpha ?? 1);
    optU32[base + 9] = packRgb9e5(surf.emissive[0], surf.emissive[1], surf.emissive[2]);
    const f0r = Math.sqrt(Math.max(0, Math.min(1, surf.f0?.[0] ?? 0.04)));
    const f0g = Math.sqrt(Math.max(0, Math.min(1, surf.f0?.[1] ?? 0.04)));
    const f0b = Math.sqrt(Math.max(0, Math.min(1, surf.f0?.[2] ?? 0.04)));
    const rSqrt = surf.baseSpecularDisabled?0:Math.sqrt(Math.max(surf.independentKind===1||surf.independentKind===2||surf.authoredDeltaGlass?0:0.002, Math.min(1, surf.roughness ?? 0.88)));
    const met = Math.max(0, Math.min(1, surf.metallic ?? 0));
    const coatF = Math.max(0, Math.min(1, surf.coatFactor ?? 0));
    const coatRSqrt = Math.sqrt(Math.max(0.002, Math.min(1, surf.coatRoughness ?? 0.08)));
    optU32[base + 10] = packUnorm8x4(f0r, f0g, f0b, rSqrt);
    optU32[base + 11] = packUnorm8x4(met, coatF, coatRSqrt, surf.authoredDeltaGlass?4/255:surf.independentKind!==undefined?surf.independentKind/255:surf.exactConstant ? 1 : 0);
  }
  return optU32;
}
export function sameNativeLightingRecord(a:Uint32Array|undefined,b:Uint32Array|undefined):boolean {
  return a===b||(a!==undefined&&b!==undefined&&a.length===b.length&&a.every((word,index)=>word===b[index]));
}

export interface NativeMaterialPublishedEntry {
  readonly materialSlot: number;
  readonly constantBase: number;
  readonly programIndex: number;
  readonly bindingSet: number;
  readonly program: NativeMaterialProgram;
  readonly executionBin: number;
  readonly signature: number;
  readonly valueRevision: number;
}

export interface NativeMaterialExecutionBin {
  readonly programIndex: number;
  readonly bindingSet: number;
}

export interface NativeRasterClass {
  readonly hashed?: boolean;
  readonly wind?: boolean;
  readonly sides: number;
  /** Class zero is universal OPAQUE and has no material evaluator/resources. */
  readonly program: NativeMaterialProgram | null;
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly materialEntries: readonly GPUBindGroupEntry[];
  readonly frameInputs: Float32Array<ArrayBuffer>;
}

export interface NativeMrtClass {
  readonly sides: number;
  readonly tier: "fast" | "const-ext" | "extended-sparse";
  readonly reflectionF90?:boolean;
  readonly masked: boolean;
  readonly wind: boolean;
  readonly rasterClass: number;
  readonly surfaceWeather: boolean;
  readonly foliageOptics: boolean;
  readonly physicalSun: boolean;
  readonly program: NativeMaterialProgram;
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly materialEntries: readonly GPUBindGroupEntry[];
  readonly frameInputs: Float32Array<ArrayBuffer>;
}

export const NATIVE_RASTER_FLAG_MASK = 1;
export const NATIVE_RASTER_FLAG_HASHED = 2;
export const NATIVE_RASTER_FLAG_UNLIT = 4;
export const NATIVE_RASTER_FLAG_WIND = 8;
/** Set when this material routes large triangles to Scheme 2B Extended-Sparse HW MRT (Slab 1). */
export const NATIVE_RASTER_FLAG_EXT_SLAB1 = 16;
/** Set when this Extended-Sparse HW MRT material also authors Slab 2 (translucency). */
export const NATIVE_RASTER_FLAG_EXT_SLAB2 = 32;
/** 5-bit closure tile-flags hint (`EMISSIVE=1, COAT=2, TRANSLUCENCY=4, CANOPY=8, EON/THIN_FILM=16`) in bits [6..10]. */
export const NATIVE_RASTER_FLAG_EXT_TFLAG_SHIFT = 6;
/** Packed into `NativeRasterDirectoryEntry.valid` (`.w`, keeping bit 0 = 1 so all `valid != 0u` checks stay invariant):
 *  bit 1 = proven constant EON (including mixed extended); bits [8..15] = quantized `diffuseRoughness` byte. */
export const NATIVE_RASTER_CONSTANT_EON_BIT=2;
export const NATIVE_RASTER_CONST_EXT_MRT_BIT=4;
export const NATIVE_RASTER_CONSTANT_EON_SHIFT=8;
export const NATIVE_MRT_CLASS_SHIFT = 16;
export const NATIVE_MRT_CLASS_NONE = 0xffff;
export const NATIVE_MRT_MAX_CLASSES = 64;

export interface NativeTransparentRoute {
  readonly program: NativeMaterialProgram;
  readonly order: TransparencyOrder;
  readonly refractive: boolean;
  readonly descriptor: AppearanceRenderDescriptor;
  readonly materialEntries: readonly GPUBindGroupEntry[];
  readonly unlit: boolean;
  readonly lease: AppearanceRenderLease;
  readonly insertion?: AppearanceRenderDescriptor;
  readonly temporal?: AppearanceRenderDescriptor;
  readonly receiver?: AppearanceRenderDescriptor;
  readonly receiverCompose?: AppearanceRenderDescriptor;
  readonly refractiveClosure?:AppearanceRenderDescriptor;
}

/** Pins immutable constants/programs while an already encoded query finishes.
 * Texture allocations are retained independently by their residency owner. */
export interface NativeMaterialQueryLease {
  readonly valid: boolean;
  readonly publication: GpuNativeMaterialPublication;
  release(): void;
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
}

export const NATIVE_RASTER_DIRECTORY_WGSL = /* wgsl */ `
struct NativeRasterDirectoryEntry {
  constant_base: u32,
  raster_class: u32,
  flags: u32,
  valid: u32,
}
`;

/** Slot-indexed 32B Native directory. Revisions are publication-owned fields. */
export const NATIVE_MATERIAL_DIRECTORY_WORDS = FINAL_PIXEL_DIRECTORY_WORDS;
export const NATIVE_RASTER_DIRECTORY_WORDS = 4;
export const NATIVE_MATERIAL_RASTER_CONSTANT_WORDS = 2;
export const NATIVE_MATERIAL_DIRECTORY_WGSL = FINAL_PIXEL_DIRECTORY_WGSL;

/**
 * Native publication: immutable candidate buffers and asynchronous
 * program leases. No dependency on GpuAppearancePublication, Tape or Surface.
 * The caller owns the active pointer and frame fence. Creation/abort do not
 * change an active snapshot; commit only admits a completely ready candidate.
 * Nothing submits GPU work, allocates a Surface heap or mutates scene ownership.
 */
export class GpuNativeMaterialPublication {
  readonly entries: readonly NativeMaterialPublishedEntry[];
  readonly bins: readonly NativeMaterialExecutionBin[];
  readonly data: GPUBuffer;
  readonly rasterClasses: readonly NativeRasterClass[];
  readonly mrtClasses: readonly NativeMrtClass[];
  readonly transparentRoutes: readonly NativeTransparentRoute[];
  readonly hasOitRoutes: boolean;
  readonly hasSeparateTranslucencyRoutes: boolean;
  /** Card I/M6: true iff any published route has `transmission_factor > 0` (0 Pass / 0 B when false). */
  readonly hasRefractiveTransmission: boolean;
  readonly transparentDirectory: GPUBuffer;
  readonly rasterConstants: GPUBuffer;
  readonly rasterDirectory: GPUBuffer;
  readonly vtFeedbackTable: GPUBuffer;
  readonly hasVtFeedback: boolean;
  /** True only when there is an actual nonzero directory-owned EON byte. */
  readonly hasConstantDeferredEon: boolean;
  /** True when at least one opaque material routes through Zero-UAV `ConstExtFastMrt` (`RT3_AUX` `r32uint`). */
  readonly hasConstExtMrt: boolean;
  /** True when at least one opaque material still requires VisBuffer compute shading (not covered by Fast/ConstExt HW MRT). */
  readonly hasNonMrtOpaque: boolean;
  /** Per-material 32 B (`2 x vec4u`) constant extended closure template table (`null` when `!hasConstExtMrt`). */
  readonly constClosureBuffer: GPUBuffer | null;
  /** Per-material optics/surface summary (48 B/slot). The Native scene may
   * publish an exact absorption-only row through an ordered frame command;
   * appearance/evaluator constants and programs remain immutable. */
  readonly shadowOpticsBuffer: GPUBuffer | null;
  readonly rasterOpticalSourceBuffer:GPUBuffer|null;
  private readonly authoredRayProfileBuffer:GPUBuffer|null;
  readonly hasTransparentShadowOptics: boolean;
  readonly materialSlotCount: number;
  readonly ready: Promise<void>;
  private readonly physicalBytes: number;
  private readonly accountingHandles: ResourceHandle[] = [];
  private pipelines: readonly Awaited<AppearanceProgramLease["ready"]>[] | null = null;
  private state: "preparing" | "ready" | "committed" | "retiring" | "destroyed" = "preparing";
  private readonly leases: AppearanceProgramLease[] = [];
  private renderPipelines: readonly Awaited<AppearanceRenderLease["ready"]>[] = [];
  private readonly renderLeases: AppearanceRenderLease[] = [];
  private readonly renderRouteIndices: number[] = [];
  private readonly receiverRouteIndices: Array<readonly [number,number]> = [];
  private readonly refractiveClosureRouteIndices:number[]=[];
  private readonly descriptors: AppearanceProgramDescriptor[] = [];
  private readonly primaryLeaseIndices: number[] = [];
  private stopListening: (() => void) | null = null;
  private queryReferences = 0;
  private retirementComplete = false;
  private queryPoisoned = false;

  constructor(
    device: GPUDevice,
    registry: AppearanceProgramRegistry,
    sources: readonly NativeMaterialPublicationSource[],
    private readonly accounting?: ResourceAccounting
  ) {
    this.hasConstantDeferredEon=sources.some(s=>(s.raster?.constantEonByte??0)>0);
    const values: number[] = [];
    const entries: NativeMaterialPublishedEntry[] = [];
    const slots = new Set<number>();
    const programIndices = new Map<string, number>();
    const bins: NativeMaterialExecutionBin[] = [];
    const binIndices = new Map<string, number>();
    const rasterValues: number[] = [];
    const rasterClasses: NativeRasterClass[] = [
      Object.freeze({
        program: null,
        sides: 3,
        layoutEntries: Object.freeze([]),
        materialEntries: Object.freeze([]),
        frameInputs: new Float32Array(4)
      })
    ];
    const mrtClasses: NativeMrtClass[] = [];
    const rasterEntries: number[][] = [];
    let hasConstExtMrt = false;
    let hasNonMrtOpaque = false;
    const checkedDescriptors = new Set<AppearanceProgramDescriptor>();
    const transparentEntries: number[][] = [];
    const transparentRoutes: NativeTransparentRoute[] = [];
    let directoryCount = 1;
    // Validate every source and total allocation before acquiring or creating resources.
    for (const source of sources) {
      if (
        !Number.isSafeInteger(source.materialSlot) ||
        source.materialSlot < 0 ||
        source.materialSlot >= 0xffffffff ||
        slots.has(source.materialSlot)
      ) {
        throw new RangeError("Native material slots must be unique finite u32 indices");
      }
      if (
        !Number.isSafeInteger(source.bindingSet) ||
        source.bindingSet < 0 ||
        source.bindingSet >= 0xffffffff
      ) {
        throw new RangeError("Native material binding set must be a finite u32 index");
      }
      if (source.forward) {
        const order = source.forward.order ?? "oit";
        registry.preflightRender(source.forward.descriptor);
        if (order === "oit") {
          if (!source.forward.insertion || !source.forward.temporal) {
            throw new Error("OIT transparency publication requires insertion and temporal descriptors");
          }
          registry.preflightRender(source.forward.insertion);
          registry.preflightRender(source.forward.temporal);
        }
      } else if (!source.skipBootstrapTransparent) {
        if (!source.descriptor) {
          throw new Error("Opaque publication requires its compute descriptor");
        }
        if (!checkedDescriptors.has(source.descriptor)) {
          registry.preflight(source.descriptor);
          checkedDescriptors.add(source.descriptor);
        }
      }
      for (const revision of [source.valueRevision, source.resourceRevision]) {
        if (
          revision !== undefined &&
          (!Number.isInteger(revision) || revision < 1 || revision > 0xffffffff)
        ) {
          throw new RangeError("Native material revisions must be nonzero u32 values");
        }
      }
      slots.add(source.materialSlot);
      directoryCount = Math.max(directoryCount, source.materialSlot + 1);
      const parameters = nativeMaterialParameters(source.program, source.parameters);
      const sides = source.sides ?? 3;
      if (!Number.isInteger(sides) || sides < 1 || sides > 3) {
        throw new RangeError("Native material sides must select at least one raster cull mode");
      }
      const alphaCutoff = Math.fround(source.raster?.alphaCutoff ?? 0.5);
      if (
        !Number.isFinite(alphaCutoff) ||
        (source.raster !== undefined && typeof source.raster.alphaMask !== "boolean") ||
        (source.raster?.hasEmissiveTexture !== undefined &&
          typeof source.raster.hasEmissiveTexture !== "boolean")
      ) {
        throw new RangeError("Native material raster requires a finite cutoff and boolean flags");
      }
      const alphaHash = source.raster?.alphaHash;
      if (alphaHash) {
        validateAlphaHash(alphaHash);
        if (!source.raster?.alphaMask) throw new Error("Alpha hash requires MASK classification");
      }
      const instanceInputs = source.program.instanceInputs ? source.inputs : undefined;
      if (
        source.program.instanceInputs &&
        (instanceInputs === undefined ||
          instanceInputs.length !== Math.max(1, source.program.inputCount) * 4 ||
          !instanceInputs.every(Number.isFinite))
      ) {
        throw new RangeError("Native instance input publication requires every compiled input slot");
      }
      const data = new Float32Array(
        parameters.length + NATIVE_MATERIAL_RASTER_CONSTANT_WORDS + (instanceInputs?.length ?? 0)
      );
      data.set(parameters);
      const wind = !!source.raster?.wind;
      data[parameters.length] = Math.max(0, Math.min(1, alphaCutoff));
      data[parameters.length + 1] =
        Number(source.raster?.alphaMask ?? false) |
        (Number(source.raster?.hasEmissiveTexture ?? false) << 1) |
        (alphaHash ? NATIVE_MATERIAL_HASHED_ALPHA_FLAG : 0) |
        (wind ? NATIVE_MATERIAL_WIND_FLAG : 0) |
        ((source.raster?.constantEonByte??0)>0 ? NATIVE_MATERIAL_CONSTANT_EON_FLAG : 0);
      if (instanceInputs !== undefined) {
        data.set(instanceInputs, parameters.length + NATIVE_MATERIAL_RASTER_CONSTANT_WORDS);
      }
      let rasterClass = 0;
      const rasterBase = rasterValues.length;
      if (source.raster?.alphaMask) {
        const coverage = source.coverage;
        if (
          coverage === undefined ||
          coverage.program.outputs.alpha?.length !== 1 ||
          Object.keys(coverage.program.outputs).length !== 1
        ) {
          throw new RangeError(
            "MASK publication requires its independent scalar coverage dependency program"
          );
        }
        const inputs = coverage.inputs ?? new Float32Array(Math.max(1, coverage.program.inputCount) * 4);
        if (
          inputs.length !== Math.max(1, coverage.program.inputCount) * 4 ||
          !inputs.every(Number.isFinite) ||
          (coverage.program.instanceInputs && coverage.inputs === undefined)
        ) {
          throw new RangeError("Native coverage publication requires every finite input slot");
        }
        rasterClass = rasterClasses.findIndex(
          (candidate) =>
            !!candidate.hashed === !!alphaHash &&
            !!candidate.wind === wind &&
            candidate.program?.key === coverage.program.key &&
            candidate.materialEntries.length === coverage.materialEntries.length &&
            candidate.materialEntries.every(
              (entry, index) =>
                entry.binding === coverage.materialEntries[index]!.binding &&
                entry.resource === coverage.materialEntries[index]!.resource
            ) &&
            (coverage.program.instanceInputs ||
              candidate.frameInputs.every((value, index) => Object.is(value, inputs[index])))
        );
        if (rasterClass < 0) {
          rasterClass = rasterClasses.length;
          rasterClasses.push(
            Object.freeze({
              hashed: !!alphaHash,
              wind,
              sides,
              program: coverage.program,
              layoutEntries: Object.freeze(
                coverage.layoutEntries.map((entry) => Object.freeze(structuredClone(entry)))
              ),
              materialEntries: Object.freeze([...coverage.materialEntries]),
              frameInputs: inputs.slice()
            })
          );
        } else {
          const existing = rasterClasses[rasterClass]!;
          if ((existing.sides | sides) !== existing.sides) {
            rasterClasses[rasterClass] = Object.freeze({ ...existing, sides: existing.sides | sides });
          }
        }
        const authoredCoverage = coverage.parameters ?? source.parameters;
        const parameters = Object.fromEntries(
          Object.keys(coverage.program.parameterSlots)
            .filter((name) => authoredCoverage?.[name] !== undefined)
            .map((name) => [name, authoredCoverage![name]!])
        );
        rasterValues.push(
          ...nativeMaterialParameters(coverage.program, parameters),
          Math.max(0, Math.min(1, alphaCutoff)),
          1
        );
        if (coverage.program.instanceInputs) rasterValues.push(...inputs);
        if (alphaHash) rasterValues.push(alphaHash.scale, ...alphaHash.domain);
      } else if (wind) {
        // Opaque wind-animated surfaces (e.g. swaying tree trunks) get a dedicated
        // wind raster class while leaving rasterClass 0 (non-wind OPAQUE) untouched.
        rasterClass = rasterClasses.findIndex(
          (candidate) => candidate.program === null && !!candidate.wind
        );
        if (rasterClass < 0) {
          rasterClass = rasterClasses.length;
          rasterClasses.push(
            Object.freeze({
              wind: true,
              sides,
              program: null,
              layoutEntries: Object.freeze([]),
              materialEntries: Object.freeze([]),
              frameInputs: new Float32Array(4)
            })
          );
        } else {
          const existing = rasterClasses[rasterClass]!;
          if ((existing.sides | sides) !== existing.sides) {
            rasterClasses[rasterClass] = Object.freeze({ ...existing, sides: existing.sides | sides });
          }
        }
      }
      let mrtClass = NATIVE_MRT_CLASS_NONE;
      const mrt = source.raster?.extendedEon===true&&source.raster.constantEonByte===undefined ? undefined : source.mrt;
      if (mrt !== undefined && !source.forward && !alphaHash && !source.raster?.unlit) {
        const mrtInputs =
          source.inputs ?? new Float32Array(Math.max(1, source.program.inputCount) * 4);
        const masked = !!source.raster?.alphaMask;
        mrtClass = mrtClasses.findIndex(
          (candidate) =>
            candidate.tier === mrt.tier && candidate.reflectionF90===mrt.reflectionF90 &&
            candidate.masked === masked &&
            candidate.wind === wind &&
            candidate.rasterClass === rasterClass &&
            candidate.surfaceWeather === mrt.surfaceWeather &&
            candidate.foliageOptics === mrt.foliageOptics &&
            candidate.physicalSun === mrt.physicalSun &&
            candidate.program.key === source.program.key &&
            candidate.materialEntries.length === mrt.materialEntries.length &&
            candidate.materialEntries.every(
              (entry, index) =>
                entry.binding === mrt.materialEntries[index]!.binding &&
                entry.resource === mrt.materialEntries[index]!.resource
            ) &&
            (source.program.instanceInputs ||
              candidate.frameInputs.every((value, index) => Object.is(value, mrtInputs[index])))
        );
        if (mrtClass < 0) {
          if (mrtClasses.length < NATIVE_MRT_MAX_CLASSES) {
            mrtClass = mrtClasses.length;
            mrtClasses.push(
              Object.freeze({
                sides,
                tier: mrt.tier,
                reflectionF90:mrt.reflectionF90,
                masked,
                wind,
                rasterClass,
                surfaceWeather: mrt.surfaceWeather,
                foliageOptics: mrt.foliageOptics,
                physicalSun: mrt.physicalSun,
                program: source.program,
                layoutEntries: Object.freeze(
                  mrt.layoutEntries.map((entry) => Object.freeze(structuredClone(entry)))
                ),
                materialEntries: Object.freeze([...mrt.materialEntries]),
                frameInputs: mrtInputs.slice()
              })
            );
          } else {
            mrtClass = NATIVE_MRT_CLASS_NONE;
          }
        } else {
          const existing = mrtClasses[mrtClass]!;
          if ((existing.sides | sides) !== existing.sides) {
            mrtClasses[mrtClass] = Object.freeze({ ...existing, sides: existing.sides | sides });
          }
        }
      }
      const isExtSparseMrt = mrtClass !== NATIVE_MRT_CLASS_NONE && mrt?.tier === "extended-sparse";
      const isExtAny = source.raster?.extendedSlab1 ?? isExtSparseMrt;
      const isExtSlab2 = (isExtSparseMrt && mrt.hasSlab2 === true) || source.raster?.extendedSlab2 === true;
      const extTFlags = isExtSparseMrt
        ? (mrt.tileFlagsHint ?? 1) & 0x17f
        : isExtAny
          ? (source.raster?.extendedTileFlags ?? 1) & 0x17f
          : 0;
      const rasterFlags =
        ((source.raster?.alphaMask ? NATIVE_RASTER_FLAG_MASK : 0) |
          (alphaHash ? NATIVE_RASTER_FLAG_HASHED : 0) |
          (source.raster?.unlit ? NATIVE_RASTER_FLAG_UNLIT : 0) |
          (wind ? NATIVE_RASTER_FLAG_WIND : 0) |
          (isExtAny ? NATIVE_RASTER_FLAG_EXT_SLAB1 : 0) |
          (isExtSlab2 ? NATIVE_RASTER_FLAG_EXT_SLAB2 : 0) |
          (extTFlags << NATIVE_RASTER_FLAG_EXT_TFLAG_SHIFT) |
          ((mrtClass & 0xffff) << NATIVE_MRT_CLASS_SHIFT)) >>>
        0;
      const isConstExtMrt = mrtClass !== NATIVE_MRT_CLASS_NONE && mrt?.tier === "const-ext" && source.raster?.constExtClosure !== undefined;
      if (isConstExtMrt) hasConstExtMrt = true;
      if (!source.forward && !source.skipBootstrapTransparent && mrtClass === NATIVE_MRT_CLASS_NONE) {
        hasNonMrtOpaque = true;
      }
      const eonByte=source.raster?.constantEonByte;
      const valid=1 | (eonByte===undefined?0:(NATIVE_RASTER_CONSTANT_EON_BIT|((eonByte&255)<<NATIVE_RASTER_CONSTANT_EON_SHIFT))) | (isConstExtMrt ? NATIVE_RASTER_CONST_EXT_MRT_BIT : 0);
      rasterEntries.push([rasterBase, rasterClass, rasterFlags, valid]);
      const bits = new Uint32Array(data.buffer, data.byteOffset, data.length);
      const coverageBits = new Uint32Array(Float32Array.from(rasterValues.slice(rasterBase)).buffer);
      // These hashes only reject temporal reuse after changes. They are not exact identity,
      // cache keys, or substitutes for a scene owner's monotonic value revision.
      const signature = nativeMaterialRevision([source.program.key, source.bindingSet]);
      const valueRevision =
        source.valueRevision ??
        nativeMaterialRevision([
          source.program.resourceRevision ?? 0,
          source.resourceRevision ?? 0,
          source.coverage?.program.resourceRevision ?? 0,
          source.coverage?.program.key ?? "opaque",
          ...bits,
          ...coverageBits
        ]);
      entries.push(
        Object.freeze({
          materialSlot: source.materialSlot,
          bindingSet: source.bindingSet,
          constantBase: values.length,
          programIndex: 0,
          executionBin: 0,
          signature,
          valueRevision,
          program: source.program
        })
      );
      for (const value of data) {
        values.push(value);
      }
    }
    const constantBytes = Math.max(values.length * 4, 4);
    const directoryWords = NATIVE_MATERIAL_DIRECTORY_WORDS;
    const directoryBytes = directoryCount * directoryWords * 4;
    const rasterDirectoryBytes = directoryCount * NATIVE_RASTER_DIRECTORY_WORDS * 4;
    const rasterConstantBytes = Math.max(rasterValues.length * 4, 4);
    const maximum = Math.min(
      Number(device.limits.maxBufferSize),
      Number(device.limits.maxStorageBufferBindingSize)
    );
    if (
      NATIVE_PUBLICATION_HEADER_WORDS * 4 + constantBytes + directoryBytes > maximum ||
      rasterDirectoryBytes > maximum ||
      rasterConstantBytes > maximum
    ) {
      throw new RangeError("Native material publication exceeds negotiated buffer limits");
    }
    const authoredProfiles=packAuthoredMaterialProfiles(sources);
    if(authoredProfiles.byteLength>maximum)throw new RangeError("Authored ray material profile exceeds negotiated limits");
    const rasterOpticalBytes=sources.some(s=>s.rasterOpticalSource!==undefined)?directoryCount*32:0;
    if(rasterOpticalBytes>maximum)throw new RangeError("Native raster optical source table exceeds negotiated limits");
    this.physicalBytes =
      NATIVE_PUBLICATION_HEADER_WORDS * 4 +
      constantBytes +
      directoryBytes +
      (sources.some((source) => source.forward) ? 2 : 1) * rasterDirectoryBytes +
      rasterConstantBytes+authoredProfiles.byteLength+rasterOpticalBytes;
    this.materialSlotCount = directoryCount;
    const buffers: GPUBuffer[] = [];
    const descriptorPrograms = new Map<AppearanceProgramDescriptor, number>();
    try {
      sources.forEach((source, index) => {
        if (source.skipBootstrapTransparent) {
          entries[index] = Object.freeze({
            ...entries[index]!,
            programIndex: 0xffffffff,
            executionBin: 0xffffffff
          });
          rasterEntries[index]![3] = 0;
          return;
        }
        if (source.forward) {
          const forward = source.forward;
          const order: TransparencyOrder = forward.order ?? "oit";
          const refractive = forward.refractive === true;
          let route = transparentRoutes.findIndex(
            (candidate) =>
              candidate.order === order &&
              candidate.refractive === refractive &&
              JSON.stringify(candidate.descriptor) === JSON.stringify(forward.descriptor) &&
              JSON.stringify(candidate.insertion) === JSON.stringify(forward.insertion) &&
              JSON.stringify(candidate.temporal) === JSON.stringify(forward.temporal) &&
              JSON.stringify(candidate.receiver) === JSON.stringify(forward.receiver) &&
              JSON.stringify(candidate.receiverCompose) === JSON.stringify(forward.receiverCompose) &&
              JSON.stringify(candidate.refractiveClosure)===JSON.stringify(forward.refractiveClosure) &&
              candidate.materialEntries.length === forward.materialEntries.length &&
              candidate.materialEntries.every(
                (entry, i) => entry.resource === forward.materialEntries[i]!.resource
              )
          );
          if (route < 0) {
            if (transparentRoutes.length >= 128) {
              throw new RangeError("Native transparency admits at most 128 complete program/binding routes");
            }
            route = transparentRoutes.length;
            const lease = registry.acquireRender(forward.descriptor);
            this.renderRouteIndices.push(this.renderLeases.length);
            this.renderLeases.push(lease);
            if (order === "oit") {
              this.renderLeases.push(registry.acquireRender(forward.insertion!));
              this.renderLeases.push(registry.acquireRender(forward.temporal!));
            }
            if((forward.receiver===undefined)!==(forward.receiverCompose===undefined))
              throw new Error("Native forward receiver publication requires capture and compose together");
            if(forward.receiver&&forward.receiverCompose){
              const captureIndex=this.renderLeases.length;
              this.renderLeases.push(registry.acquireRender(forward.receiver));
              const composeIndex=this.renderLeases.length;
              this.renderLeases.push(registry.acquireRender(forward.receiverCompose));
              this.receiverRouteIndices.push([captureIndex,composeIndex]);
            }else this.receiverRouteIndices.push([-1,-1]);
            this.refractiveClosureRouteIndices.push(forward.refractiveClosure?this.renderLeases.length:-1);
            if(forward.refractiveClosure)this.renderLeases.push(registry.acquireRender(forward.refractiveClosure));
            transparentRoutes.push(
              Object.freeze({
                program: source.program,
                order,
                refractive,
                descriptor: structuredClone(forward.descriptor),
                ...(forward.insertion ? { insertion: structuredClone(forward.insertion) } : {}),
                ...(forward.temporal ? { temporal: structuredClone(forward.temporal) } : {}),
                ...(forward.receiver ? {receiver:structuredClone(forward.receiver)} : {}),
                ...(forward.receiverCompose ? {receiverCompose:structuredClone(forward.receiverCompose)} : {}),
                ...(forward.refractiveClosure ? {refractiveClosure:structuredClone(forward.refractiveClosure)} : {}),
                materialEntries: Object.freeze([...forward.materialEntries]),
                unlit: forward.unlit,
                lease
              })
            );
          }
          entries[index] = Object.freeze({
            ...entries[index]!,
            programIndex: 0xffffffff,
            executionBin: 0xffffffff
          });
          transparentEntries[index] = [entries[index]!.constantBase, route, 0, 1];
          // Opaque visibility rejects the instance flag; invalid directory is a second guard.
          rasterEntries[index]![3] = 0;
          return;
        }
        if (!source.descriptor) {
          throw new Error("Opaque publication requires its compute descriptor");
        }
        let programIndex = descriptorPrograms.get(source.descriptor);
        if (programIndex === undefined) {
          const lease = registry.acquire(source.descriptor);
          const programKey = lease.key;
          programIndex = programIndices.get(programKey);
          if (programIndex === undefined) {
            programIndex = this.descriptors.length;
            programIndices.set(programKey, programIndex);
            this.primaryLeaseIndices.push(this.leases.length);
            this.leases.push(lease);

            const descriptor = structuredClone(source.descriptor);
            for (const group of descriptor.groups) {
              for (const entry of group) {
                for (const field of ["buffer", "sampler", "texture", "storageTexture"] as const) {
                  if (entry[field] !== undefined) {
                    Object.freeze(entry[field]);
                  }
                }
                Object.freeze(entry);
              }
              Object.freeze(group);
            }
            Object.freeze(descriptor.groups);
            this.descriptors.push(Object.freeze(descriptor));
          } else {
            lease.release();
          }
          descriptorPrograms.set(source.descriptor, programIndex);
        }
        const binKey = `${programIndex}/${source.bindingSet}`;
        let executionBin = binIndices.get(binKey);
        if (executionBin === undefined) {
          executionBin = bins.length;
          binIndices.set(binKey, executionBin);
          bins.push(Object.freeze({ programIndex, bindingSet: source.bindingSet }));
        }
        entries[index] = Object.freeze({ ...entries[index]!, programIndex, executionBin });
      });
      this.entries = Object.freeze(entries);
      this.bins = Object.freeze(bins);
      this.rasterClasses = Object.freeze(rasterClasses);
      this.mrtClasses = Object.freeze(mrtClasses);
      this.transparentRoutes = Object.freeze(transparentRoutes);
      this.hasOitRoutes = transparentRoutes.some((route) => route.order === "oit" && !route.refractive);
      this.hasSeparateTranslucencyRoutes = transparentRoutes.some(
        (route) => route.order === "separate" && !route.refractive
      );
      this.hasRefractiveTransmission =
        transparentRoutes.some((route) => route.refractive) ||
        sources.some((s) => (s.shadowOptics?.transmission ?? 0) > 0);
      this.rasterConstants = device.createBuffer({
        label: "Visibility/coverage constants",
        size: rasterConstantBytes,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      });
      buffers.push(this.rasterConstants);
      new Float32Array(this.rasterConstants.getMappedRange()).set(rasterValues);
      this.rasterConstants.unmap();
      this.rasterDirectory = device.createBuffer({
        label: "Visibility/raster directory",
        size: rasterDirectoryBytes,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      });
      buffers.push(this.rasterDirectory);
      const rasterDirectory = new Uint32Array(this.rasterDirectory.getMappedRange());
      sources.forEach((source, index) => rasterDirectory.set(rasterEntries[index]!, source.materialSlot * 4));
      this.rasterDirectory.unmap();
      if (transparentRoutes.length) {
        this.transparentDirectory = device.createBuffer({
          label: "Transparency/native raster directory",
          size: rasterDirectoryBytes,
          usage: GPUBufferUsage.STORAGE,
          mappedAtCreation: true
        });
        buffers.push(this.transparentDirectory);
        const transparentDirectory = new Uint32Array(this.transparentDirectory.getMappedRange());
        sources.forEach((source, index) => {
          if (transparentEntries[index]) {
            transparentDirectory.set(transparentEntries[index]!, source.materialSlot * 4);
          }
        });
        this.transparentDirectory.unmap();
      } else {
        this.transparentDirectory = this.rasterDirectory;
      }
      this.data = device.createBuffer({
        label: "Native/material publication",
        size: NATIVE_PUBLICATION_HEADER_WORDS * 4 + directoryBytes + constantBytes,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      });
      buffers.push(this.data);
      const words = new Uint32Array(this.data.getMappedRange());
      const constantOffset = NATIVE_PUBLICATION_HEADER_WORDS + directoryBytes / 4;
      words.set([NATIVE_PUBLICATION_HEADER_WORDS, directoryCount, constantOffset, values.length]);
      words.set(new Uint32Array(Float32Array.from(values).buffer), constantOffset);
      const directory = words.subarray(NATIVE_PUBLICATION_HEADER_WORDS, constantOffset);
      for (let slot = 0; slot < directoryCount; slot++) {
        directory[slot * directoryWords + 1] = 0xffffffff;
        directory[slot * directoryWords + 3] = 0xffffffff;
      }
      for (const entry of entries) {
        directory.set(
          [entry.constantBase, entry.programIndex, entry.bindingSet, entry.executionBin],
          entry.materialSlot * directoryWords
        );
        directory.set([entry.signature, entry.valueRevision], entry.materialSlot * directoryWords + 4);
      }
      this.data.unmap();
      // Build compact data-driven VT feedback table for the universal 2-PSO 1/8 HW VT Feedback pass.
      const vtSlotWords: number[] = [];
      const vtHeaders = new Uint32Array(directoryCount * 2);
      for (const source of sources) {
        const fbSlots = source.program.vtFeedbackSlots;
        if (!fbSlots || fbSlots.length === 0) continue;
        const firstSlot = vtSlotWords.length >>> 2;
        const screenPriorityBit = source.program.virtualTextureScreenPriority ? 0x80000000 : 0;
        vtHeaders[source.materialSlot * 2] = firstSlot >>> 0;
        vtHeaders[source.materialSlot * 2 + 1] = ((fbSlots.length & 0x7fffffff) | screenPriorityBit) >>> 0;
        for (const slot of fbSlots) {
          const uvInputIdx = slot.uvInput === "uv1" ? 1 : slot.uvInput === "uv2" ? 2 : 0;
          const uvCount = Math.max(1, Math.min(3, slot.uvCount ?? 1));
          const uvSetSlot = slot.uvSetSlot !== undefined && uvCount > 1 ? slot.uvSetSlot & 0xffff : 0xffff;
          const maxAnisoU = slot.linear && slot.maxAniso > 1 ? Math.min(16, Math.round(slot.maxAniso)) & 31 : 0;
          const transformSlot = slot.transformSlot >= 0 ? slot.transformSlot & 0xffff : 0xffff;
          const shareSlot = slot.shareSlot >= 0 ? slot.shareSlot & 0xffff : 0xffff;
          const w0 = ((slot.metadataSlot & 0xffff) | ((slot.samplerSlot & 0xffff) << 16)) >>> 0;
          const w1 = (transformSlot | (shareSlot << 16)) >>> 0;
          const w2 = (uvSetSlot | (uvInputIdx << 16) | (uvCount << 18) | (maxAnisoU << 20)) >>> 0;
          vtSlotWords.push(w0, w1, w2, 0);
        }
      }
      const totalVtSlots = vtSlotWords.length >>> 2;
      this.hasVtFeedback = totalVtSlots > 0;
      this.hasConstExtMrt = hasConstExtMrt;
      this.hasNonMrtOpaque = hasNonMrtOpaque;
      if (hasConstExtMrt) {
        const constClosureBytes = Math.max(32, directoryCount * 32);
        this.constClosureBuffer = device.createBuffer({
          label: "Native/const-ext closure table",
          size: constClosureBytes,
          usage: GPUBufferUsage.STORAGE,
          mappedAtCreation: true
        });
        buffers.push(this.constClosureBuffer);
        const mapped = new Uint32Array(this.constClosureBuffer.getMappedRange());
        for (const source of sources) {
          const rec = source.raster?.constExtClosure;
          if (rec) {
            mapped.set(rec, source.materialSlot * 8);
          }
        }
        this.constClosureBuffer.unmap();
      } else {
        this.constClosureBuffer = null;
      }
      const vtSlotTableOffset = 4 + directoryCount * 2;
      const vtTableWords = Math.max(4, vtSlotTableOffset + vtSlotWords.length);
      this.vtFeedbackTable = device.createBuffer({
        label: "Native/VT feedback descriptor table",
        size: vtTableWords * 4,
        usage: GPUBufferUsage.STORAGE,
        mappedAtCreation: true
      });
      buffers.push(this.vtFeedbackTable);
      const vtMapped = new Uint32Array(this.vtFeedbackTable.getMappedRange());
      vtMapped[0] = directoryCount >>> 0;
      vtMapped[1] = vtSlotTableOffset >>> 0;
      vtMapped[2] = totalVtSlots >>> 0;
      vtMapped[3] = 0;
      vtMapped.set(vtHeaders, 4);
      if (vtSlotWords.length > 0) {
        vtMapped.set(vtSlotWords, vtSlotTableOffset);
      }
      this.vtFeedbackTable.unmap();
      const hasTransparentOptics = sources.some((s) => s.shadowOptics !== undefined);
      this.hasTransparentShadowOptics = hasTransparentOptics;
      const hasSurfaceSummary = sources.some((s) => s.surfaceSummary !== undefined);
      if (hasTransparentOptics || hasSurfaceSummary || authoredProfiles.length!==0) {
        const opticsBytes = Math.max(48, directoryCount * 48);
        this.shadowOpticsBuffer = device.createBuffer({
          label: "Native/shadow optics (GiCwbvh8ShadowOptics)",
          size: opticsBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
          mappedAtCreation: true
        });
        buffers.push(this.shadowOpticsBuffer);
        const optF32 = new Float32Array(this.shadowOpticsBuffer.getMappedRange());
        const optU32 = new Uint32Array(optF32.buffer);
        for(let slot=0;slot<directoryCount;slot++)packNativeLightingRecord({},optU32,slot*NATIVE_LIGHTING_RECORD_WORDS,optF32);
        for(const source of sources)packNativeLightingRecord(source,optU32,source.materialSlot*NATIVE_LIGHTING_RECORD_WORDS,optF32);
        this.shadowOpticsBuffer.unmap();
        if(sources.some(s=>s.surfaceSummary?.authoredDeltaGlass===true))markAuthoredDeltaGlassForOptics(this.shadowOpticsBuffer);
      } else {
        this.shadowOpticsBuffer = null;
      }
      if(rasterOpticalBytes>0){
        this.rasterOpticalSourceBuffer=device.createBuffer({label:"Native/current raster optical source",size:rasterOpticalBytes,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,mappedAtCreation:true});
        buffers.push(this.rasterOpticalSourceBuffer);
        const rows=new Float32Array(this.rasterOpticalSourceBuffer.getMappedRange());
        for(const source of sources)if(source.rasterOpticalSource){if(source.rasterOpticalSource.length!==8)throw new RangeError("Native raster optical source must be 8 f32");rows.set(source.rasterOpticalSource,source.materialSlot*8);}
        this.rasterOpticalSourceBuffer.unmap();
      }else this.rasterOpticalSourceBuffer=null;
      if(authoredProfiles.length!==0 && this.shadowOpticsBuffer!==null){
        this.authoredRayProfileBuffer=device.createBuffer({label:"Native/authored ray material profile",size:authoredProfiles.byteLength,
          usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC,mappedAtCreation:true});
        buffers.push(this.authoredRayProfileBuffer);
        new Uint32Array(this.authoredRayProfileBuffer.getMappedRange()).set(authoredProfiles);
        this.authoredRayProfileBuffer.unmap();
        attachAuthoredMaterialProfile(this.shadowOpticsBuffer,this.authoredRayProfileBuffer);
      }else{this.authoredRayProfileBuffer=null;}
      for (const buffer of buffers) {
        const handle = accounting?.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "GpuNativeMaterialPublication",
            bytes: buffer.size,
            label: buffer.label
          },
          buffer
        );
        if (handle !== undefined) {
          this.accountingHandles.push(handle);
        }
      }
    } catch (error) {
      buffers.forEach((buffer) => buffer.destroy());
      this.leases.forEach((lease) => lease.release());
      this.renderLeases.forEach((lease) => lease.release());
      throw error;
    }
    this.ready = Promise.all([
      Promise.all(this.leases.map((lease) => lease.ready)),
      Promise.all(this.renderLeases.map((lease) => lease.ready))
    ])
      .then(([pipelines, renderPipelines]) => {
        if (this.state !== "preparing") {
          throw new Error("Native material publication was cancelled");
        }
        this.renderPipelines = Object.freeze(renderPipelines);
        this.pipelines = Object.freeze(this.primaryLeaseIndices.map((index) => pipelines[index]!));

        this.state = "ready";
      })
      .catch((error: unknown) => {
        this.destroy();
        throw error;
      });
    void this.ready.catch(() => undefined);
    this.stopListening = registry.onStopped(() => this.destroy());
  }

  commit(): void {
    if (this.state !== "ready") {
      throw new Error("Only a complete native publication can commit");
    }
    this.renderLeases.forEach(lease=>lease.markPublished());
    this.state = "committed";
  }

  get allocatedBytes(): number {
    return this.state === "destroyed" ? 0 : this.physicalBytes;
  }

  pipeline(programIndex: number): Awaited<AppearanceProgramLease["ready"]> {
    if (this.state !== "ready" && this.state !== "committed") {
      throw new Error("Native material publication is not available for encoding");
    }
    const result = this.pipelines?.[programIndex];
    if (result === undefined) {
      throw new RangeError("Unknown native program index");
    }
    return result;
  }

  forwardPipeline(route: number): Awaited<AppearanceRenderLease["ready"]> {
    if (this.state !== "ready" && this.state !== "committed") {
      throw new Error("Native forward publication is not ready");
    }
    const index = this.renderRouteIndices[route]!;
    const result = this.renderPipelines[index];
    if (!result) {
      throw new RangeError("Unknown native forward route");
    }
    return result;
  }

  refractiveClosurePipeline(route:number):Awaited<AppearanceRenderLease["ready"]> {
    this.forwardPipeline(route);
    const result=this.renderPipelines[this.refractiveClosureRouteIndices[route]??-1];
    if(!result)throw new Error("Native raster optical closure pipeline is not available");
    return result;
  }

  /** Actual lit receiver uses its paired capture/compose pipelines from the
   * same immutable material publication and lifetime. */
  receiverPipeline(route:number):Awaited<AppearanceRenderLease["ready"]> {
    this.forwardPipeline(route);
    const index=this.receiverRouteIndices[route]?.[0]??-1;
    const result=this.renderPipelines[index];
    if(!result)throw new Error("Native forward receiver capture is not available");
    return result;
  }

  receiverComposePipeline(route:number):Awaited<AppearanceRenderLease["ready"]> {
    this.forwardPipeline(route);
    const index=this.receiverRouteIndices[route]?.[1]??-1;
    const result=this.renderPipelines[index];
    if(!result)throw new Error("Native forward receiver compose is not available");
    return result;
  }

  insertionPipeline(route: number): Awaited<AppearanceRenderLease["ready"]> {
    this.forwardPipeline(route);
    const index = this.renderRouteIndices[route]!;
    const result = this.renderPipelines[index + 1];
    if (!this.transparentRoutes[route]?.insertion || !result) {
      throw new Error("Native transparency requires a complete insertion publication");
    }
    return result;
  }

  temporalPipeline(route: number): Awaited<AppearanceRenderLease["ready"]> {
    this.forwardPipeline(route);
    const result = this.renderPipelines[this.renderRouteIndices[route]! + 2];
    if (!this.transparentRoutes[route]?.temporal || !result) {
      throw new Error("Native transparency temporal pipeline is not ready");
    }
    return result;
  }

  /** Immutable cache object identity, not equality of a derived hash. */
  hasSameReadyPipelines(other:GpuNativeMaterialPublication):boolean {
    return this.pipelines!==null&&other.pipelines!==null&&
      this.pipelines.length===other.pipelines.length&&this.pipelines.every((value,index)=>value===other.pipelines![index])&&
      this.renderPipelines.length===other.renderPipelines.length&&this.renderPipelines.every((value,index)=>value===other.renderPipelines[index])&&
      this.transparentRoutes.length===other.transparentRoutes.length&&this.transparentRoutes.every((value,index)=>
        value.order===other.transparentRoutes[index]!.order&&value.refractive===other.transparentRoutes[index]!.refractive);
  }

  get deferredLightingProfiles(): readonly NonNullable<AppearanceProgramDescriptor["deferredLighting"]>[] {
    return this.descriptors.flatMap((descriptor) => descriptor.deferredLighting ? [descriptor.deferredLighting] : []);
  }

  /** Immutable publication-time layout/source snapshot, with the same encoding availability as pipeline(). */
  descriptor(programIndex: number): AppearanceProgramDescriptor {
    this.pipeline(programIndex);
    return this.descriptors[programIndex]!;
  }

  /** Candidate cancellation. Committed GPU ownership must retire against its actual frame fence. */
  abort(): void {
    if (this.state === "committed" || this.state === "retiring") {
      throw new Error("A committed native publication requires fence retirement");
    }
    this.destroy();
  }

  retire(completion: Promise<void>): Promise<void> {
    if (this.state !== "committed") {
      throw new Error("Only a committed native publication can retire");
    }
    this.state = "retiring";
    this.accountingHandles.forEach((handle) => this.accounting?.setRetired(handle, true));
    return completion.then(
      () => {
        this.retirementComplete = true;
        if (this.queryReferences === 0 && !this.queryPoisoned) {
          this.destroy();
        }
      },
      (error: unknown) => {
        this.queryPoisoned = true;
        throw error;
      }
    );
  }

  retainQuery(): NativeMaterialQueryLease {
    if ((this.state !== "ready" && this.state !== "committed") || this.queryPoisoned) {
      throw new Error("Query material lease requires a complete live publication");
    }
    this.queryReferences++;
    let released = false;
    const owner = this;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.queryReferences--;
      if (this.queryReferences === 0 && this.retirementComplete && !this.queryPoisoned) {
        this.destroy();
      }
    };
    return Object.freeze({
      get valid() {
        return !released && owner.state !== "destroyed" && !owner.queryPoisoned;
      },
      publication: this,
      release,
      releaseAfter: async (completion: PromiseLike<void>) => {
        try {
          await completion;
        } catch (error) {
          this.queryPoisoned = true;
          throw error;
        }
        release();
      }
    });
  }

  /** Device/owner teardown. Ordinary committed replacement uses retire(fence). */
  destroy(): void {
    if (this.state === "destroyed") {
      return;
    }
    this.state = "destroyed";
    this.stopListening?.();
    this.stopListening = null;
    this.data.destroy();
    this.rasterConstants.destroy();
    this.rasterDirectory.destroy();
    this.vtFeedbackTable.destroy();
    this.constClosureBuffer?.destroy();
    this.shadowOpticsBuffer?.destroy();
    this.rasterOpticalSourceBuffer?.destroy();
    this.authoredRayProfileBuffer?.destroy();
    if (this.transparentDirectory !== this.rasterDirectory) {
      this.transparentDirectory.destroy();
    }
    this.accountingHandles.forEach((handle) => this.accounting?.destroyed(handle));
    this.accountingHandles.length = 0;
    this.leases.forEach((lease) => lease.release());
    this.renderLeases.forEach((lease) => lease.release());
    this.pipelines = null;
    this.renderPipelines = [];
  }
}
