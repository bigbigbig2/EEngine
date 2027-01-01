import { Color } from "../core/Color.js";
import { imagePlaneConstant } from "../assets/ImageTextureProduct.js";
import type { CompiledAppearanceGraph, CompiledAppearanceInput } from "../material/AppearanceGraphCompiler.js";
import type { CanonicalTextureSample, MaterialTextureRole } from "../material/CanonicalMaterial.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { Texture } from "../texture/Texture.js";
import type {
  NativeMaterialProgram,
  NativeMaterialVtFeedbackSlot,
} from "../shaders/native/native_material.js";
import { VIRTUAL_TEXTURE_SAMPLE_WGSL } from "../shaders/virtual_texture.js";
import type { TextureBindingSet } from "./TextureResidency.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import { encodeSamplerClass, GPU_MATERIAL_VISIBILITY_SAMPLER as S } from "./GpuMaterialVisibilityAbi.js";
import {
  decodeGpuTextureRef,
  encodeGpuTextureRef,
  GPU_TEXTURE_REF_INVALID,
  GPU_TEXTURE_REF_WGSL,
} from "./GpuTextureRefAbi.js";
import type {
  NativeMaterialPhysicalBankProfile,
  NativePhysicalTextureBank,
} from "./NativeMaterialPhysicalBanks.js";
import { nativeMaterialRevision, type NativeMaterialBindings } from "./NativeMaterialBindings.js";

export type UberStandardTier = "fast" | "extended";

export interface UberStandardVtAtlas {
  readonly format: GPUTextureFormat;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}

export interface UberStandardSamplerEntry {
  readonly key: string;
  readonly descriptor: GPUSamplerDescriptor;
  readonly sampler: GPUSampler;
}

export interface UberStandardSceneProfile {
  readonly vtTable?: { readonly texture: GPUTexture; readonly view: GPUTextureView };
  readonly vtAtlases: readonly UberStandardVtAtlas[];
  readonly vtScreenPriority: boolean;
  readonly vtHasNearest: boolean;
  readonly hasPartialMip: boolean;
  readonly hasExactAlpha: boolean;
  readonly residentSamplers: readonly UberStandardSamplerEntry[];
  readonly coverageSamplers: readonly UberStandardSamplerEntry[];
  readonly uvCount: 1 | 2 | 3;
  readonly vtFeedbackRoles: readonly MaterialTextureRole[];
  readonly roleSegments: ReadonlyMap<MaterialTextureRole, ReadonlySet<number>>;
  readonly roleResidentSamplers: ReadonlyMap<MaterialTextureRole, readonly number[]>;
  readonly roleVtAtlases: ReadonlyMap<MaterialTextureRole, readonly number[]>;
  readonly roleHasChannelRemap: ReadonlySet<MaterialTextureRole>;
  readonly exactAlphaSegments: ReadonlySet<number>;
  readonly exactAlphaSamplers: readonly number[];
}

export interface UberStandardBindingSource {
  readonly material: StandardMaterial;
  readonly samples: readonly CanonicalTextureSample[];
  readonly tier: UberStandardTier;
  readonly masked: boolean;
  /** When false, emits a lean resident-only Uber PSO with zero VT bindings/VGPRs. */
  readonly usesVt?: boolean;
  /** Exact world point consumer, qualified resident only. */
  readonly secondaryPoint?:boolean;
  readonly bindingSet: TextureBindingSet;
  readonly physicalProfile: NativeMaterialPhysicalBankProfile;
  readonly sceneProfile: UberStandardSceneProfile;
  readonly textureRoutingRefs: ReadonlyMap<Texture, number>;
  readonly textureMipRanges: ReadonlyMap<Texture, readonly [number, number]>;
  readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>;
  readonly obtainSampler: (descriptor: GPUSamplerDescriptor) => GPUSampler;
  readonly group?: number;
  readonly visibility?: GPUShaderStageFlags;
}

export interface UberStandardCoverageSource {
  readonly material: StandardMaterial;
  readonly samples: readonly CanonicalTextureSample[];
  /** True only when the compiled coverage dependency graph actually reads alpha from the base texture. */
  readonly readsBaseAlpha: boolean;
  readonly bindingSet: TextureBindingSet;
  readonly physicalProfile: NativeMaterialPhysicalBankProfile;
  readonly sceneProfile: UberStandardSceneProfile;
  readonly textureRoutingRefs: ReadonlyMap<Texture, number>;
  readonly textureMipRanges: ReadonlyMap<Texture, readonly [number, number]>;
  readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>;
  readonly obtainSampler: (descriptor: GPUSamplerDescriptor) => GPUSampler;
  readonly group?: number;
  readonly visibility?: GPUShaderStageFlags;
}

const FAST_ROLES: readonly MaterialTextureRole[] = ["base", "normal", "orm", "occlusion"];
const EXTENDED_ROLES: readonly MaterialTextureRole[] = [
  "base",
  "normal",
  "orm",
  "occlusion",
  "emissive",
  "coat",
  "coatRoughness",
  "coatNormal",
  "specular",
  "specularColor",
];
const UBER_SLOT_STRIDE = 21;

const WRAP_MODES: readonly GPUAddressMode[] = ["clamp-to-edge", "repeat", "mirror-repeat"];

const ROLE_USED_CHANNELS: Readonly<Record<MaterialTextureRole, readonly number[]>> = Object.freeze({
  base: [0, 1, 2, 3],
  normal: [0, 1, 2],
  orm: [0, 1, 2],
  occlusion: [0],
  emissive: [0, 1, 2],
  coat: [0],
  coatRoughness: [1],
  coatNormal: [0, 1, 2],
  specular: [3],
  specularColor: [0, 1, 2],
});

interface SlotChannelPlan {
  /** Per logical channel 0..3: 0..3 = physical channel from raw texel, 4 = constant from slot+14..17. */
  readonly codes: readonly [number, number, number, number];
  readonly values: readonly [number, number, number, number];
  /** True when every channel consumed by this role is constant (no GPU texture fetch required). */
  readonly allConstant: boolean;
  /** True when live GPU sampling requires uber_remap_channels (channelMap or partial plane constants). */
  readonly needsRemap: boolean;
  readonly packedRemap: number;
}

const IDENTITY_REMAP_PACKED = 0 | (1 << 3) | (2 << 6) | (3 << 9);

/** Exact bit-parity match for AppearanceGraphCompiler's channelMap + primaryStoredChannels + constants folding. */
function resolveSlotChannelPlan(
  sample: CanonicalTextureSample,
  fallback: readonly [number, number, number, number],
): SlotChannelPlan {
  const dir = sample.texture.image_source?.directory;
  const primary = dir?.planes[0];
  if (!dir || !primary) {
    return {
      codes: [0, 1, 2, 3],
      values: [fallback[0], fallback[1], fallback[2], fallback[3]],
      allConstant: false,
      needsRemap: false,
      packedRemap: IDENTITY_REMAP_PACKED,
    };
  }
  const primaryStoredChannels =
    primary.target === "r8" || primary.target === "bc4-r"
      ? 1
      : primary.target === "bc5-rg"
        ? 2
        : primary.target === "bc7-rgba" || primary.target === "rgba8"
          ? 4
          : 3;
  const primaryAllConstant = imagePlaneConstant(primary);
  const exact = dir.planes.find((p) => p.semantic === "exact-r");
  const codes: [number, number, number, number] = [0, 1, 2, 3];
  const values: [number, number, number, number] = [fallback[0], fallback[1], fallback[2], fallback[3]];

  for (let logical = 0; logical < 4; logical++) {
    const physical = dir.channelMap?.[logical] ?? logical;
    if (primary.semantic === "normal-xy" && logical === 2) {
      if (primaryAllConstant && primary.constants[0] !== null && primary.constants[1] !== null) {
        const f = Math.fround;
        const x = f(f(primary.constants[0]! / 255) * 2 - 1);
        const y = f(f(primary.constants[1]! / 255) * 2 - 1);
        codes[2] = 4;
        values[2] = f(0.5 + f(0.5 * f(Math.sqrt(Math.max(0, f(1 - f(f(x * x) + f(y * y))))))));
      } else {
        codes[2] = 2;
      }
      continue;
    }
    if (logical === 3 && exact !== undefined) {
      if (exact.constants[0] !== undefined && exact.constants[0] !== null) {
        codes[3] = 4;
        values[3] = exact.constants[0] / 255;
      } else {
        codes[3] = 3;
      }
      continue;
    }
    const shouldFoldPrimary = primaryAllConstant || logical === 3 || physical >= primaryStoredChannels;
    const byte = shouldFoldPrimary ? primary.constants[physical] : null;
    if (byte !== undefined && byte !== null) {
      const value = byte / 255;
      codes[logical] = 4;
      values[logical] =
        sample.colorDecode === "srgb-rgb" && logical < 3
          ? Color.from_sRGB_to_linear([value, value, value]).r
          : value;
    } else {
      codes[logical] = physical;
    }
  }

  const used = ROLE_USED_CHANNELS[sample.role];
  const allConstant = used.every((ch) => codes[ch] === 4);
  let needsRemap = false;
  if (!allConstant) {
    for (const ch of used) {
      const code = codes[ch]!;
      if (code === ch) continue;
      if (code === 4) {
        const v = values[ch]!;
        const matchesHwDefault =
          (ch === 1 && primaryStoredChannels === 1 && v === 0) ||
          (ch === 2 && primaryStoredChannels <= 2 && primary.semantic !== "normal-xy" && v === 0) ||
          (ch === 3 && primaryStoredChannels < 4 && v === 1);
        if (matchesHwDefault) continue;
      }
      needsRemap = true;
      break;
    }
  }
  const packedRemap = codes[0] | (codes[1] << 3) | (codes[2] << 6) | (codes[3] << 9);
  return { codes, values, allConstant, needsRemap, packedRemap };
}

/** Evaluates a constant-folded primary plane (e.g. solid-color 64x64 emissive lamps/bulbs)
 * matching AppearanceGraphCompiler's exact sRGB/normal-xy/exact-r semantics. Returns null
 * if the texture requires a live GPU fetch. */
function resolveConstantSampleValue(
  sample: CanonicalTextureSample,
  fallback: readonly [number, number, number, number],
): readonly [number, number, number, number] | null {
  const plan = resolveSlotChannelPlan(sample, fallback);
  return plan.allConstant ? plan.values : null;
}

/** True when a non-constant resident BC texture has non-multiple-of-4 dimensions requiring padded texel loads.
 * Such rare materials stay on independent native compilation so Uber PSOs emit 0 padded software-aniso loops. */
export function hasPaddedResidentBcSample(
  samples: readonly CanonicalTextureSample[],
  publications: ReadonlyMap<Texture, TextureSurfacePublication>,
): boolean {
  for (const sample of samples) {
    if (publications.get(sample.texture)?.virtual !== undefined) continue;
    if (resolveConstantSampleValue(sample, [1, 1, 1, 1]) !== null) continue;
    const dir = sample.texture.image_source?.directory;
    if (
      dir &&
      dir.planes.some((p) => p.target.startsWith("bc")) &&
      ((dir.width & 3) !== 0 || (dir.height & 3) !== 0)
    ) {
      return true;
    }
  }
  return false;
}

/** True when any active non-constant slot of this material samples a virtual texture. */
export function uberStandardUsesVirtualTextures(
  samples: readonly CanonicalTextureSample[],
  tier: UberStandardTier,
  publications: ReadonlyMap<Texture, TextureSurfacePublication>,
): boolean {
  const roles = tier === "extended" ? EXTENDED_ROLES : FAST_ROLES;
  for (const sample of samples) {
    if (!roles.includes(sample.role)) continue;
    if (resolveConstantSampleValue(sample, [1, 1, 1, 1]) !== null) continue;
    if (publications.get(sample.texture)?.virtual !== undefined) {
      return true;
    }
  }
  return false;
}

/** True when any active non-constant shading slot of this material requires a non-VT resident bank.
 * Card G.1: materials with `usesVt && !hasResidentShadingSample` form the zero-switch `Uber-VT-Pure`
 * profile (0 resident shading banks, 0 dynamic bank switches, 1 shared Fast HW MRT Render PSO). */
export function uberStandardHasResidentShadingSample(
  samples: readonly CanonicalTextureSample[],
  tier: UberStandardTier,
  publications: ReadonlyMap<Texture, TextureSurfacePublication>,
): boolean {
  const roles = tier === "extended" ? EXTENDED_ROLES : FAST_ROLES;
  for (const sample of samples) {
    if (!roles.includes(sample.role)) continue;
    if (resolveConstantSampleValue(sample, [1, 1, 1, 1]) !== null) continue;
    if (publications.get(sample.texture)?.virtual === undefined) {
      return true;
    }
  }
  return false;
}

function wrapFromBits(bits: number): GPUAddressMode {
  return WRAP_MODES[bits] ?? "repeat";
}

function samplerInfoFromSample(
  sample: CanonicalTextureSample,
  mipRange: readonly [number, number] | undefined,
  publication: TextureSurfacePublication | undefined,
  anisotropy: number,
): {
  readonly samplerClass: number;
  readonly key: string;
  readonly descriptor: GPUSamplerDescriptor;
  readonly filter: GPUFilterMode;
} {
  const minimumMip = publication?.currentMinimumMip ?? mipRange?.[0];
  const encoded = encodeSamplerClass(
    sample.texture,
    minimumMip === undefined ? undefined : [minimumMip, mipRange?.[1] ?? minimumMip],
  ).value;
  const wrapU = wrapFromBits(encoded & S.AddressMask);
  const wrapV = wrapFromBits((encoded >> S.AddressVBits) & S.AddressMask);
  const filter: GPUFilterMode = (encoded & S.LinearBit) !== 0 ? "linear" : "nearest";
  const maxAnisotropy = filter === "linear" ? anisotropy : 1;
  return {
    samplerClass: encoded,
    key: `${wrapU}/${wrapV}/${filter}/${maxAnisotropy}`,
    filter,
    descriptor: {
      addressModeU: wrapU,
      addressModeV: wrapV,
      minFilter: filter,
      magFilter: filter,
      mipmapFilter: filter,
      maxAnisotropy,
    },
  };
}

/** Exact f32 neutrality of all omitted fast secondary lobes, no raster
 * tier epsilon. Source graph identity is independently qualified. */
export function uberExactSecondaryNeutralSource(material:StandardMaterial,params:Readonly<Record<string,readonly number[]>>|undefined):boolean{
 const exact=(name:string,value:number,target:number)=>Math.fround(value)===target&&
   (params?.[name]===undefined||Math.fround(params[name]![0]!)===target);
 return material.appearance_definition===undefined&&!material.is_unlit&&!material.wind_vertex_color_weights&&material.transmission_factor===0&&
   exact("emissive 0",material.emissive_factor.r,0)&&exact("emissive 1",material.emissive_factor.g,0)&&exact("emissive 2",material.emissive_factor.b,0)&&
   exact("coat weight",material.clearcoat_factor,0)&&exact("translucency weight",material.translucency_weight,0)&&
   exact("diffuse roughness",material.diffuse_roughness_factor,0)&&exact("thin film weight",material.thin_film_weight,0)&&
   exact("fuzz weight",material.fuzz_weight,0)&&exact("anisotropy strength",material.anisotropy_strength,0)&&
   exact("f82 tint 0",material.f82_tint.r,1)&&exact("f82 tint 1",material.f82_tint.g,1)&&exact("f82 tint 2",material.f82_tint.b,1);
}
/** Strictly retain actual decoded physical channels for exact secondary
 * fast ordinary source. Alternate UV transforms/remaps use original Native. */
export function uberExactSecondarySamplesQualified(samples:readonly CanonicalTextureSample[]):boolean{
 return samples.every(sample=>{
   if(!["base","normal","orm","occlusion"].includes(sample.role)||sample.uvSet>1||
      sample.offset.some(v=>Math.fround(v)!==0)||sample.scale.some(v=>Math.fround(v)!==1)||Math.fround(sample.rotation)!==0||
      !sample.texture.image_source?.directory)return false;
   const plan=resolveSlotChannelPlan(sample,[1,1,1,1]);
   const channels=sample.role==="occlusion"?[0]:[0,1,2];
   return !plan.allConstant&&channels.every(ch=>plan.codes[ch]===ch);
 });
}
/** True when a StandardMaterial can share canonical Uber-Standard PBR Native PSOs.
 * Custom AppearanceGraphs, unlit, transparent, hashed alpha, and baked Product graphs
 * stay on independent native compilation. */
export function isUberStandardMaterial(
  material: StandardMaterial,
  profile: { readonly unlit: boolean; readonly transparent: boolean },
  graph: CompiledAppearanceGraph,
): boolean {
  if (
    material.appearance_definition !== undefined ||
    profile.unlit ||
    profile.transparent ||
    material.alpha_method === "hashed"
  ) {
    return false;
  }
  if (graph.productReads?.some((read) => read.field.constant === undefined)) {
    return false;
  }
  return true;
}

/** True when a StandardMaterial activates any extended PBR slot/parameter beyond
 * Fast (base/normal/orm/occlusion/ior/specular factors). Decoupled from surfaceWeather
 * so 90% of opaque materials keep the lean 4-slot Uber shader even when weather is active. */
function hasNonWhiteColor(color: { readonly r: number; readonly g: number; readonly b: number }): boolean {
  return Math.abs(color.r - 1) > 1e-4 || Math.abs(color.g - 1) > 1e-4 || Math.abs(color.b - 1) > 1e-4;
}

export function uberStandardMaterialTier(
  material: StandardMaterial,
  foliageOptics: boolean,
): UberStandardTier {
  if (
    foliageOptics ||
    material.texture_emissive !== undefined ||
    material.emissive_factor.r > 1e-6 ||
    material.emissive_factor.g > 1e-6 ||
    material.emissive_factor.b > 1e-6 ||
    material.clearcoat_factor > 0 ||
    material.texture_clearcoat !== undefined ||
    material.texture_clearcoat_roughness !== undefined ||
    material.texture_clearcoat_normal !== undefined ||
    material.translucency_weight > 0 ||
    material.diffuse_roughness_factor > 1e-4 ||
    material.thin_film_weight > 1e-4 ||
    material.fuzz_weight > 1e-4 ||
    material.anisotropy_strength > 1e-4 ||
    (material.metallic_factor > 1e-4 && hasNonWhiteColor(material.f82_tint)) ||
    material.texture_specular !== undefined ||
    material.texture_specular_color !== undefined
  ) {
    return "extended";
  }
  return "fast";
}

function sampleMatchesOrm(
  occ: CanonicalTextureSample | undefined,
  orm: CanonicalTextureSample | undefined,
): boolean {
  return (
    orm !== undefined &&
    occ !== undefined &&
    occ.texture === orm.texture &&
    occ.uvSet === orm.uvSet &&
    Object.is(Math.fround(occ.offset[0]!), Math.fround(orm.offset[0]!)) &&
    Object.is(Math.fround(occ.offset[1]!), Math.fround(orm.offset[1]!)) &&
    Object.is(Math.fround(occ.scale[0]!), Math.fround(orm.scale[0]!)) &&
    Object.is(Math.fround(occ.scale[1]!), Math.fround(orm.scale[1]!)) &&
    Object.is(Math.fround(occ.rotation), Math.fround(orm.rotation))
  );
}

/** Exact UV set count required by one Uber material (1 for the 98% of uv0-only materials). */
export function uberStandardMaterialUvCount(
  samples: readonly CanonicalTextureSample[],
  tier: UberStandardTier,
): 1 | 2 | 3 {
  const roles = tier === "extended" ? EXTENDED_ROLES : FAST_ROLES;
  let maxUv = 0;
  for (const sample of samples) {
    if (!roles.includes(sample.role)) continue;
    if (resolveConstantSampleValue(sample, [1, 1, 1, 1]) !== null) continue;
    if (sample.uvSet > maxUv) {
      maxUv = Math.min(2, sample.uvSet);
    }
  }
  return (maxUv + 1) as 1 | 2 | 3;
}

export function buildUberStandardSceneProfile(
  entries: readonly {
    readonly samples: readonly CanonicalTextureSample[];
    readonly masked: boolean;
    readonly bindingSet?: TextureBindingSet;
    readonly textureRefs?: ReadonlyMap<Texture, number>;
  }[],
  textureMipRanges: ReadonlyMap<Texture, readonly [number, number]>,
  texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>,
  obtainSampler: (descriptor: GPUSamplerDescriptor) => GPUSampler,
): UberStandardSceneProfile {
  let vtTable: { readonly texture: GPUTexture; readonly view: GPUTextureView } | undefined;
  const vtAtlasesByFormat = new Map<GPUTextureFormat, UberStandardVtAtlas>();
  const residentSamplersByKey = new Map<string, UberStandardSamplerEntry>();
  const coverageSamplersByKey = new Map<string, UberStandardSamplerEntry>();
  const vtFeedbackRoleSet = new Set<MaterialTextureRole>();
  const roleSegmentsMutable = new Map<MaterialTextureRole, Set<number>>();
  const roleSamplerKeysMutable = new Map<MaterialTextureRole, Set<string>>();
  const roleVtFormatsMutable = new Map<MaterialTextureRole, Set<GPUTextureFormat>>();
  const roleHasChannelRemap = new Set<MaterialTextureRole>();
  const exactAlphaSegments = new Set<number>();
  const exactAlphaSamplerKeys = new Set<string>();
  const addRoleSeg = (role: MaterialTextureRole, seg: number): void => {
    let s = roleSegmentsMutable.get(role);
    if (!s) {
      s = new Set<number>();
      roleSegmentsMutable.set(role, s);
    }
    s.add(seg);
  };
  const addRoleSamp = (role: MaterialTextureRole, key: string): void => {
    let s = roleSamplerKeysMutable.get(role);
    if (!s) {
      s = new Set<string>();
      roleSamplerKeysMutable.set(role, s);
    }
    s.add(key);
  };
  const addRoleVtFmt = (role: MaterialTextureRole, fmt: GPUTextureFormat): void => {
    let s = roleVtFormatsMutable.get(role);
    if (!s) {
      s = new Set<GPUTextureFormat>();
      roleVtFormatsMutable.set(role, s);
    }
    s.add(fmt);
  };
  let vtScreenPriority = false;
  let vtHasNearest = false;
  let hasPartialMip = false;
  let hasExactAlpha = false;
  let maxUvSet = 0;

  for (const entry of entries) {
    const ormSample = entry.samples.find((s) => s.role === "orm");
    const occSample = entry.samples.find((s) => s.role === "occlusion");
    const dedupOcc = sampleMatchesOrm(occSample, ormSample);
    for (const sample of entry.samples) {
      if (sample.role === "occlusion" && dedupOcc) continue;
      if (sample.uvSet > maxUvSet) {
        maxUvSet = Math.min(2, sample.uvSet);
      }
      const defaultFb: readonly [number, number, number, number] =
        sample.role === "normal" || sample.role === "coatNormal" ? [0.5, 0.5, 1, 1] : [1, 1, 1, 1];
      const channelPlan = resolveSlotChannelPlan(sample, defaultFb);
      if (!channelPlan.allConstant && channelPlan.needsRemap) {
        roleHasChannelRemap.add(sample.role);
      }
      const pub = texturePublications.get(sample.texture);
      const mipRange = textureMipRanges.get(sample.texture);
      if (pub?.virtual && !channelPlan.allConstant) {
        if (!vtTable) {
          vtTable = { texture: pub.virtual.table, view: pub.virtual.tableView };
        }
        const fmt = pub.virtual.atlas.format;
        if (!vtAtlasesByFormat.has(fmt)) {
          vtAtlasesByFormat.set(fmt, {
            format: fmt,
            texture: pub.virtual.atlas,
            view: pub.virtual.atlasView,
          });
        }
        addRoleVtFmt(sample.role, fmt);
        vtScreenPriority ||= pub.virtual.screenPriority === true;
        const info = samplerInfoFromSample(sample, mipRange, pub, 8);
        if (info.filter === "nearest") {
          vtHasNearest = true;
        }
        vtFeedbackRoleSet.add(sample.role);
      } else if (!channelPlan.allConstant) {
        const minMip = pub?.currentMinimumMip ?? mipRange?.[0] ?? 0;
        if (minMip > 0) {
          hasPartialMip = true;
        }
        const info = samplerInfoFromSample(sample, mipRange, pub, 8);
        if (!residentSamplersByKey.has(info.key)) {
          residentSamplersByKey.set(info.key, {
            key: info.key,
            descriptor: info.descriptor,
            sampler: obtainSampler(info.descriptor),
          });
        }
        addRoleSamp(sample.role, info.key);
        const ref = entry.textureRefs?.get(sample.texture) ?? GPU_TEXTURE_REF_INVALID;
        const decoded = decodeGpuTextureRef(ref);
        if (decoded && entry.bindingSet) {
          const desc = entry.bindingSet.bankDescriptors[decoded.bankClass];
          if (desc) {
            addRoleSeg(sample.role, desc.segment);
          }
        }
      }
      if (entry.masked && sample.role === "base") {
        // M1 MASK coverage parity: oblique crossed foliage cards require the same 8x anisotropic
        // filtering as color maps so grazing needles do not collapse 2-3 mips coarser into thick bars.
        const alphaInfo = samplerInfoFromSample(sample, mipRange, pub, 8);
        if (!coverageSamplersByKey.has(alphaInfo.key)) {
          coverageSamplersByKey.set(alphaInfo.key, {
            key: alphaInfo.key,
            descriptor: alphaInfo.descriptor,
            sampler: obtainSampler(alphaInfo.descriptor),
          });
        }
        if (pub?.coverage) {
          hasExactAlpha = true;
          exactAlphaSegments.add(pub.coverage.segment);
          exactAlphaSamplerKeys.add(alphaInfo.key);
          if (!residentSamplersByKey.has(alphaInfo.key)) {
            residentSamplersByKey.set(alphaInfo.key, {
              key: alphaInfo.key,
              descriptor: alphaInfo.descriptor,
              sampler: obtainSampler(alphaInfo.descriptor),
            });
          }
        }
      }
    }
  }

  const vtAtlases = Object.freeze(
    [...vtAtlasesByFormat.values()].sort((a, b) => a.format.localeCompare(b.format)),
  );
  const residentSamplers = Object.freeze(
    [...residentSamplersByKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
  );
  const coverageSamplers = Object.freeze(
    [...coverageSamplersByKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
  );
  const vtFeedbackRoles = Object.freeze(
    EXTENDED_ROLES.filter((role) => vtFeedbackRoleSet.has(role)),
  );
  const samplerIdxByKey = new Map(residentSamplers.map((e, i) => [e.key, i]));
  const vtIdxByFormat = new Map(vtAtlases.map((a, i) => [a.format, i]));
  const roleResidentSamplers = new Map<MaterialTextureRole, readonly number[]>();
  for (const [role, keys] of roleSamplerKeysMutable) {
    roleResidentSamplers.set(
      role,
      Object.freeze([...keys].map((k) => samplerIdxByKey.get(k)!).filter((i) => i !== undefined).sort((a, b) => a - b)),
    );
  }
  const roleVtAtlases = new Map<MaterialTextureRole, readonly number[]>();
  for (const [role, fmts] of roleVtFormatsMutable) {
    roleVtAtlases.set(
      role,
      Object.freeze([...fmts].map((f) => vtIdxByFormat.get(f)!).filter((i) => i !== undefined).sort((a, b) => a - b)),
    );
  }
  const exactAlphaSamplers = Object.freeze(
    [...exactAlphaSamplerKeys].map((k) => samplerIdxByKey.get(k)!).filter((i) => i !== undefined).sort((a, b) => a - b),
  );

  return Object.freeze({
    ...(vtTable ? { vtTable } : {}),
    vtAtlases,
    vtScreenPriority,
    vtHasNearest,
    hasPartialMip,
    hasExactAlpha,
    residentSamplers,
    coverageSamplers,
    uvCount: (maxUvSet + 1) as 1 | 2 | 3,
    vtFeedbackRoles,
    roleSegments: roleSegmentsMutable,
    roleResidentSamplers,
    roleVtAtlases,
    roleHasChannelRemap,
    exactAlphaSegments,
    exactAlphaSamplers,
  });
}

interface IndexedVar {
  readonly index: number;
  readonly varName: string;
}

/** Emits ultra-lean resident bank sampling WGSL narrowed to the exact bank/sampler subset for one role.
 * Single-bank + single-sampler roles emit ZERO switches (1 direct hardware textureSampleGrad). */
function emitUberResidentSampleWgsl(
  p: string,
  fnName: string,
  bankPairs: readonly IndexedVar[],
  samplerPairs: readonly IndexedVar[],
  hasPartialMip: boolean,
  secondaryPoint=false,
): string {
  if (bankPairs.length === 0 || samplerPairs.length === 0) {
    return `fn ${fnName}(reference: u32, sampler_idx: u32, sampler_class: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f { return vec4f(1.0); }`;
  }
  if (!secondaryPoint && !hasPartialMip && bankPairs.length === 1 && samplerPairs.length === 1) {
    return /* wgsl */ `
fn ${fnName}(reference: u32, sampler_idx: u32, sampler_class: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let layer = i32(eengine_texture_ref_layer(reference));
  return textureSampleGrad(${bankPairs[0]!.varName}, ${samplerPairs[0]!.varName}, uv, layer, dx * eengine_mip_bias_grad_scale, dy * eengine_mip_bias_grad_scale);
}`;
  }
  const emitBankGrad = (sv: string): string =>
    bankPairs.length === 1
      ? `return textureSampleGrad(${bankPairs[0]!.varName}, ${sv}, uv, layer, dx, dy);`
      : `switch (bank) {\n${bankPairs.map((b) => `    case ${b.index}u: { return textureSampleGrad(${b.varName}, ${sv}, uv, layer, dx, dy); }`).join("\n")}\n    default: { return vec4f(0.0); }\n  }`;
  const gradPerSampler =
    samplerPairs.length === 1
      ? /* wgsl */ `
fn ${p}_grad(bank: u32, sampler_idx: u32, uv: vec2f, layer: i32, dx: vec2f, dy: vec2f) -> vec4f {
  ${emitBankGrad(samplerPairs[0]!.varName)}
}`
      : `${samplerPairs
          .map(
            (s) => /* wgsl */ `
fn ${p}_grad_${s.index}(bank: u32, uv: vec2f, layer: i32, dx: vec2f, dy: vec2f) -> vec4f {
  ${emitBankGrad(s.varName)}
}`,
          )
          .join("\n")}
fn ${p}_grad(bank: u32, sampler_idx: u32, uv: vec2f, layer: i32, dx: vec2f, dy: vec2f) -> vec4f {
  switch (sampler_idx) {
${samplerPairs.map((s) => `    case ${s.index}u: { return ${p}_grad_${s.index}(bank, uv, layer, dx, dy); }`).join("\n")}
    default: { return ${p}_grad_${samplerPairs[0]!.index}(bank, uv, layer, dx, dy); }
  }
}`;

  if (!secondaryPoint && !hasPartialMip) {
    return /* wgsl */ `${gradPerSampler}
fn ${fnName}(reference: u32, sampler_idx: u32, sampler_class: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let bank = eengine_texture_ref_bank(reference);
  let layer = i32(eengine_texture_ref_layer(reference));
  return ${p}_grad(bank, sampler_idx, uv, layer, dx * eengine_mip_bias_grad_scale, dy * eengine_mip_bias_grad_scale);
}`;
  }

  const dimsFn =
    bankPairs.length === 1
      ? `fn ${p}_dims(bank: u32, mip: i32) -> vec2u { return textureDimensions(${bankPairs[0]!.varName}, mip); }`
      : /* wgsl */ `
fn ${p}_dims(bank: u32, mip: i32) -> vec2u {
  switch (bank) {
${bankPairs.map((b) => `    case ${b.index}u: { return textureDimensions(${b.varName}, mip); }`).join("\n")}
    default: { return vec2u(1u); }
  }
}`;
  const emitBankLevel = (sv: string): string =>
    bankPairs.length === 1
      ? `return textureSampleLevel(${bankPairs[0]!.varName}, ${sv}, uv, layer, lod);`
      : `switch (bank) {\n${bankPairs.map((b) => `    case ${b.index}u: { return textureSampleLevel(${b.varName}, ${sv}, uv, layer, lod); }`).join("\n")}\n    default: { return vec4f(0.0); }\n  }`;
  const levelPerSampler =
    samplerPairs.length === 1
      ? /* wgsl */ `
fn ${p}_level(bank: u32, sampler_idx: u32, uv: vec2f, layer: i32, lod: f32) -> vec4f {
  ${emitBankLevel(samplerPairs[0]!.varName)}
}`
      : `${samplerPairs
          .map(
            (s) => /* wgsl */ `
fn ${p}_level_${s.index}(bank: u32, uv: vec2f, layer: i32, lod: f32) -> vec4f {
  ${emitBankLevel(s.varName)}
}`,
          )
          .join("\n")}
fn ${p}_level(bank: u32, sampler_idx: u32, uv: vec2f, layer: i32, lod: f32) -> vec4f {
  switch (sampler_idx) {
${samplerPairs.map((s) => `    case ${s.index}u: { return ${p}_level_${s.index}(bank, uv, layer, lod); }`).join("\n")}
    default: { return ${p}_level_${samplerPairs[0]!.index}(bank, uv, layer, lod); }
  }
}`;

  return /* wgsl */ `${dimsFn}${gradPerSampler}${levelPerSampler}
fn ${fnName}(reference: u32, sampler_idx: u32, sampler_class: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  let sdx = dx * eengine_mip_bias_grad_scale;
  let sdy = dy * eengine_mip_bias_grad_scale;
  let bank = eengine_texture_ref_bank(reference);
  let layer = i32(eengine_texture_ref_layer(reference));
  let code = (sampler_class & EENGINE_MATERIAL_SAMPLER_MIP_MASK) >> EENGINE_MATERIAL_SAMPLER_MIP_SHIFT;
  ${secondaryPoint?`if(native_gi_exact_point){
    if(!eengine_texture_ref_valid(reference)||(code!=0u&&code!=EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE)){
      native_gi_point_valid=false;return vec4f(0.0);
    }
    return ${p}_level(bank,sampler_idx,uv,layer,0.0);
  }\n  `:""}if (code == EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE) {
    return ${p}_grad(bank, sampler_idx, uv, layer, sdx, sdy);
  }
  let dims = ${p}_dims(bank, 0);
  let footprint = max(length(sdx * vec2f(dims)), length(sdy * vec2f(dims)));
  let lod = max(log2(max(footprint, 1.0)), 0.0);
  let max_mip = u32(floor(log2(f32(max(dims.x, dims.y)))));
  let min_mip = select(code, 0u, code == EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE || code > max_mip);
  return ${p}_level(bank, sampler_idx, uv, layer, max(lod, f32(min_mip)));
}`;
}

/** Emits role-narrowed VT atlas sampling WGSL.
 * When a role maps to a single VT atlas (the standard case for base=bc7-srgb, normal=bc5, orm=bc7),
 * calls Wave 5's direct native_vt_sample_{color,data}_{group,coord} with 0 NativeVtPair VGPR overhead. */
function emitUberVtSampleWgsl(
  p: string,
  fnName: string,
  vtTableVar: string,
  atlasPairs: readonly IndexedVar[],
  vtLinearSamplerVar: string,
  vtNearestSamplerVar: string,
  vtHasNearest: boolean,
  isColorRole: boolean,
  groupMode: "group" | "follower" | "coord",
): string {
  if (atlasPairs.length === 0) {
    return "";
  }
  if (atlasPairs.length === 1) {
    const atlasVar = atlasPairs[0]!.varName;
    const grpFn = isColorRole ? "native_vt_sample_color_group" : "native_vt_sample_data_group";
    const coordFn = isColorRole ? "native_vt_sample_color_coord" : "native_vt_sample_data_coord";
    const callWith = (fn: string, extraArgs: string): string =>
      !vtHasNearest
        ? `return ${fn}(${vtTableVar}, ${atlasVar}, ${vtLinearSamplerVar}, material_base, metadata, true, 8.0, coord${extraArgs});`
        : `if (linear) { return ${fn}(${vtTableVar}, ${atlasVar}, ${vtLinearSamplerVar}, material_base, metadata, true, 8.0, coord${extraArgs}); }\n  return ${fn}(${vtTableVar}, ${atlasVar}, ${vtNearestSamplerVar}, material_base, metadata, false, 8.0, coord${extraArgs});`;
    const body =
      groupMode === "group"
        ? callWith(grpFn, ", grp")
        : groupMode === "coord"
          ? callWith(coordFn, "")
          : `if (use_group) {\n    ${callWith(grpFn, ", grp")}\n  }\n  ${callWith(coordFn, "")}`;
    return /* wgsl */ `
fn ${fnName}(
  atlas_idx: u32,
  linear: bool,
  material_base: u32,
  metadata: u32,
  coord: NativeVtCoord,
  use_group: bool,
  grp: ptr<function, NativeVtGroupLookup>
) -> vec4f {
  ${body}
}`;
  }
  const fetchBody = `switch (atlas_idx) {\n${atlasPairs
    .map((a) =>
      !vtHasNearest
        ? `    case ${a.index}u: { return native_vt_physical(${a.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true); }`
        : `    case ${a.index}u: {\n      if (linear) { return native_vt_physical(${a.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true); }\n      return native_vt_physical(${a.varName}, ${vtNearestSamplerVar}, hit, dx, dy, false);\n    }`,
    )
    .join("\n")}\n    default: { return vec4f(1.0); }\n  }`;
  return /* wgsl */ `
fn ${p}_fetch(atlas_idx: u32, linear: bool, hit: NativeVtLookup, dx: vec2f, dy: vec2f) -> vec4f {
  ${fetchBody}
}
fn ${fnName}(
  atlas_idx: u32,
  linear: bool,
  material_base: u32,
  metadata: u32,
  coord: NativeVtCoord,
  use_group: bool,
  grp: ptr<function, NativeVtGroupLookup>
) -> vec4f {
  let pair = native_vt_resolve_pair(${vtTableVar}, material_base, metadata, linear, 8.0, coord, use_group, grp);
  let color = ${p}_fetch(atlas_idx, linear, pair.a, coord.dx, coord.dy);
  if (!pair.two_levels) {
    return color;
  }
  return mix(color, ${p}_fetch(atlas_idx, true, pair.b, coord.dx, coord.dy), pair.blend);
}`;
}

/** Exact physical banks referenced by `createUberStandardMaterialBindings` for one material. */
export function uberStandardRequiredBanks(
  samples: readonly CanonicalTextureSample[],
  tier: UberStandardTier,
  masked: boolean,
  set: TextureBindingSet,
  refs: ReadonlyMap<Texture, number>,
  publications: ReadonlyMap<Texture, TextureSurfacePublication>,
): readonly NativePhysicalTextureBank[] {
  const roles = tier === "extended" ? EXTENDED_ROLES : FAST_ROLES;
  const sampleByRole = new Map<MaterialTextureRole, CanonicalTextureSample>();
  for (const sample of samples) {
    sampleByRole.set(sample.role, sample);
  }
  const banks = new Map<number, NativePhysicalTextureBank>();
  const add = (slot: number): void => {
    const descriptor = set.bankDescriptors[slot];
    const view = set.textureBanks[slot];
    if (!descriptor || !view) {
      throw new RangeError("Uber physical texture source bank is absent");
    }
    const prior = banks.get(descriptor.segment);
    if (prior && prior.view !== view) {
      throw new Error("One resident segment has conflicting physical views");
    }
    banks.set(descriptor.segment, { segment: descriptor.segment, view });
  };
  for (const role of roles) {
    const sample = sampleByRole.get(role);
    if (!sample) continue;
    if (resolveConstantSampleValue(sample, [1, 1, 1, 1]) !== null) continue;
    const texture = sample.texture;
    const pub = publications.get(texture);
    if (!pub?.virtual) {
      const sourceRef = refs.get(texture) ?? GPU_TEXTURE_REF_INVALID;
      const decoded = decodeGpuTextureRef(sourceRef);
      if (sourceRef !== GPU_TEXTURE_REF_INVALID && decoded === null) {
        throw new RangeError("Uber physical bank planning requires a valid source route");
      }
      if (decoded) {
        add(decoded.bankClass);
      }
    }
    if (masked && role === "base" && pub?.coverage) {
      const covSlot = set.bankDescriptors.findIndex((d) => d.segment === pub.coverage!.segment);
      if (covSlot < 0) {
        throw new RangeError("Uber exact coverage bank is absent");
      }
      add(covSlot);
    }
  }
  return Object.freeze([...banks.values()].sort((a, b) => a.segment - b.segment));
}

/** Exact physical banks referenced by `createUberStandardCoverageBindings` for one masked material. */
export function uberStandardCoverageRequiredBanks(
  samples: readonly CanonicalTextureSample[],
  readsBaseAlpha: boolean,
  set: TextureBindingSet,
  refs: ReadonlyMap<Texture, number>,
  publications: ReadonlyMap<Texture, TextureSurfacePublication>,
): readonly NativePhysicalTextureBank[] {
  if (!readsBaseAlpha) return Object.freeze([]);
  const baseSample = samples.find((s) => s.role === "base");
  if (!baseSample) return Object.freeze([]);
  const texture = baseSample.texture;
  const pub = publications.get(texture);
  const addSlot = (slot: number): readonly NativePhysicalTextureBank[] => {
    const descriptor = set.bankDescriptors[slot];
    const view = set.textureBanks[slot];
    if (!descriptor || !view) {
      throw new RangeError("Uber coverage physical texture source bank is absent");
    }
    return Object.freeze([{ segment: descriptor.segment, view }]);
  };
  if (pub?.coverage) {
    const covSlot = set.bankDescriptors.findIndex((d) => d.segment === pub.coverage!.segment);
    if (covSlot < 0) {
      throw new RangeError("Uber exact coverage bank is absent");
    }
    return addSlot(covSlot);
  }
  const sourceRef = refs.get(texture) ?? GPU_TEXTURE_REF_INVALID;
  const decoded = decodeGpuTextureRef(sourceRef);
  if (sourceRef !== GPU_TEXTURE_REF_INVALID && decoded === null) {
    throw new RangeError("Uber coverage physical bank planning requires a valid source route");
  }
  return decoded ? addSlot(decoded.bankClass) : Object.freeze([]);
}

function finiteF32(value: number, name: string, materialName: string): number {
  const f = Math.fround(value);
  if (!Number.isFinite(f)) {
    throw new RangeError(`Material '${materialName}' ${name} must be finite f32`);
  }
  return f;
}

function boundedF32(value: number, name: string, materialName: string, low = 0, high = 1): number {
  return Math.min(Math.max(finiteF32(value, name, materialName), low), high);
}

/** Canonical Uber-Standard PBR Native bindings.
 * Every StandardMaterial of the same tier and physical bank profile shares ONE exact
 * WGSL program key and ONE exact Group 3 layout + GPUBindGroup. Absent slots exit
 * immediately without touching texture units; resident <=1K arrays sample in 1 HW tap;
 * >1K VT slots keep NativeVtGroupLookup sharing across BaseColor/Normal/ORM. */
export function createUberStandardMaterialBindings(
  source: UberStandardBindingSource,
): NativeMaterialBindings {
  const { material, samples, tier, masked, bindingSet, physicalProfile, sceneProfile } = source;
  const group = source.group ?? 3;
  const visibility = source.visibility ?? GPUShaderStage.COMPUTE;
  const roles = tier === "extended" ? EXTENDED_ROLES : FAST_ROLES;
  const sampleByRole = new Map<MaterialTextureRole, CanonicalTextureSample>();
  for (const sample of samples) {
    sampleByRole.set(sample.role, sample);
  }

  const layoutEntries: GPUBindGroupLayoutEntry[] = [];
  const entries: GPUBindGroupEntry[] = [];
  const declarations: string[] = [];
  let nextBinding = 0;
  const addBinding = (
    name: string,
    layout: Pick<GPUBindGroupLayoutEntry, "texture" | "sampler">,
    resourceValue: GPUBindingResource,
    wgslType: string,
  ): string => {
    const binding = nextBinding++;
    layoutEntries.push({ binding, visibility, ...layout });
    entries.push({ binding, resource: resourceValue });
    declarations.push(`@group(${group}) @binding(${binding}) var uber_res_${binding}: ${wgslType}; // ${name}`);
    return `uber_res_${binding}`;
  };

  // 1. Fixed resident physical bank bindings from shared scene profile.
  const bankVars = physicalProfile.banks.map((bank, slot) =>
    addBinding(
      `physical bank ${slot}`,
      { texture: { sampleType: "float", viewDimension: "2d-array" } },
      bank.view,
      "texture_2d_array<f32>",
    ),
  );
  const residentSamplerVars = sceneProfile.residentSamplers.map((entry, idx) =>
    addBinding(
      `resident sampler ${idx} (${entry.key})`,
      { sampler: { type: "filtering" } },
      entry.sampler,
      "sampler",
    ),
  );
  const residentSamplerIndexByKey = new Map(
    sceneProfile.residentSamplers.map((entry, idx) => [entry.key, idx]),
  );

  // 2. Fixed scene-wide VT page table + format atlases (0..4) + VT samplers (omitted for resident-only PSOs).
  const hasVt =
    source.usesVt !== false && sceneProfile.vtTable !== undefined && sceneProfile.vtAtlases.length > 0;
  let vtTableVar = "";
  const vtAtlasVars: string[] = [];
  const vtAtlasIndexByFormat = new Map<GPUTextureFormat, number>();
  let vtLinearSamplerVar = "";
  let vtNearestSamplerVar = "";
  if (hasVt) {
    vtTableVar = addBinding(
      "VT integer page table",
      { texture: { sampleType: "uint", viewDimension: "2d-array" } },
      sceneProfile.vtTable!.view,
      "texture_2d_array<u32>",
    );
    sceneProfile.vtAtlases.forEach((atlas, idx) => {
      vtAtlasIndexByFormat.set(atlas.format, idx);
      vtAtlasVars.push(
        addBinding(
          `VT physical atlas ${atlas.format}`,
          { texture: { sampleType: "float", viewDimension: "2d-array" } },
          atlas.view,
          "texture_2d_array<f32>",
        ),
      );
    });
    vtLinearSamplerVar = addBinding(
      "VT linear aniso 8 sampler",
      { sampler: { type: "filtering" } },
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
    if (sceneProfile.vtHasNearest) {
      vtNearestSamplerVar = addBinding(
        "VT nearest sampler",
        { sampler: { type: "filtering" } },
        source.obtainSampler({
          addressModeU: "clamp-to-edge",
          addressModeV: "clamp-to-edge",
          minFilter: "nearest",
          magFilter: "nearest",
          mipmapFilter: "nearest",
          maxAnisotropy: 1,
        }),
        "sampler",
      );
    }
  }

  // 3. Build fixed parameter constants + parameterSlots (100% compatible with standardAppearanceParameters).
  const constants: number[] = [];
  const parameterSlots: Record<
    string,
    readonly Readonly<{ slot: number; channel: number; low: number; high: number }>[]
  > = Object.create(null);
  const addParam = (name: string, value: number, low = -Infinity, high = Infinity): number => {
    const slot = constants.length;
    constants.push(Math.fround(value));
    parameterSlots[name] = Object.freeze([Object.freeze({ slot, channel: 0, low, high })]);
    return slot;
  };
  const mName = material.name;
  addParam("base color 0", finiteF32(material.diffuse_color.r, "base color 0", mName));
  addParam("base color 1", finiteF32(material.diffuse_color.g, "base color 1", mName));
  addParam("base color 2", finiteF32(material.diffuse_color.b, "base color 2", mName));
  addParam("alpha", finiteF32(material.diffuse_color.a, "alpha", mName));
  addParam("metallic", boundedF32(material.metallic_factor, "metallic", mName));
  addParam("roughness", boundedF32(material.roughness_factor, "roughness", mName));
  addParam("occlusion strength", boundedF32(material.ambient_factors.a, "occlusion strength", mName), 0, 1);
  addParam("normal scale", finiteF32(material.normal_scale, "normal scale", mName));
  addParam("IOR", finiteF32(material.ior_factor, "IOR", mName));
  addParam("specular weight", finiteF32(material.specular_factor, "specular weight", mName));
  addParam("specular color 0", finiteF32(material.specular_color_factor.r, "specular color 0", mName));
  addParam("specular color 1", finiteF32(material.specular_color_factor.g, "specular color 1", mName));
  addParam("specular color 2", finiteF32(material.specular_color_factor.b, "specular color 2", mName));
  const globalFlagsSlot = constants.length;
  constants.push(material.wind_vertex_color_weights ? 1 : 0);

  if (tier === "extended") {
    addParam("emissive 0", finiteF32(material.emissive_factor.r, "emissive 0", mName));
    addParam("emissive 1", finiteF32(material.emissive_factor.g, "emissive 1", mName));
    addParam("emissive 2", finiteF32(material.emissive_factor.b, "emissive 2", mName));
    addParam("coat weight", finiteF32(material.clearcoat_factor, "coat weight", mName));
    addParam("coat roughness", finiteF32(material.clearcoat_roughness_factor, "coat roughness", mName));
    addParam("coatNormal scale", finiteF32(material.clearcoat_normal_scale, "coatNormal scale", mName));
    addParam("translucency color 0", finiteF32(material.translucency_color.r, "translucency color 0", mName));
    addParam("translucency color 1", finiteF32(material.translucency_color.g, "translucency color 1", mName));
    addParam("translucency color 2", finiteF32(material.translucency_color.b, "translucency color 2", mName));
    addParam(
      "translucency weight",
      boundedF32(material.translucency_weight, "translucency weight", mName),
      0,
      1,
    );
    addParam(
      "subsurface power",
      boundedF32(material.subsurface_power, "subsurface power", mName, 0.5, 64),
      0.5,
      64,
    );
    addParam(
      "subsurface thickness",
      boundedF32(material.subsurface_thickness, "subsurface thickness", mName),
      0,
      1,
    );
    // OpenPBR 1.1 extended closure parameters (constants indices 26..44)
    addParam("diffuse roughness", boundedF32(material.diffuse_roughness_factor, "diffuse roughness", mName), 0, 1);
    addParam("f82 tint 0", boundedF32(material.f82_tint.r, "f82 tint 0", mName), 0, 1);
    addParam("f82 tint 1", boundedF32(material.f82_tint.g, "f82 tint 1", mName), 0, 1);
    addParam("f82 tint 2", boundedF32(material.f82_tint.b, "f82 tint 2", mName), 0, 1);
    addParam("coat tint 0", boundedF32(material.coat_tint.r, "coat tint 0", mName), 0, 1);
    addParam("coat tint 1", boundedF32(material.coat_tint.g, "coat tint 1", mName), 0, 1);
    addParam("coat tint 2", boundedF32(material.coat_tint.b, "coat tint 2", mName), 0, 1);
    addParam("coat IOR", boundedF32(material.coat_ior_factor, "coat IOR", mName, 1, 2.5), 1, 2.5);
    addParam("coat darkening", boundedF32(material.coat_darkening_factor, "coat darkening", mName), 0, 1);
    addParam("thin film weight", boundedF32(material.thin_film_weight, "thin film weight", mName), 0, 1);
    addParam("thin film thickness nm", boundedF32(material.thin_film_thickness_nm, "thin film thickness nm", mName, 0, 1200), 0, 1200);
    addParam("thin film IOR", boundedF32(material.thin_film_ior, "thin film IOR", mName, 1, 2.5), 1, 2.5);
    addParam("fuzz weight", boundedF32(material.fuzz_weight, "fuzz weight", mName), 0, 1);
    addParam("fuzz roughness", boundedF32(material.fuzz_roughness, "fuzz roughness", mName), 0, 1);
    addParam("fuzz color 0", boundedF32(material.fuzz_color.r, "fuzz color 0", mName), 0, 1);
    addParam("fuzz color 1", boundedF32(material.fuzz_color.g, "fuzz color 1", mName), 0, 1);
    addParam("fuzz color 2", boundedF32(material.fuzz_color.b, "fuzz color 2", mName), 0, 1);
    addParam("anisotropy strength", boundedF32(material.anisotropy_strength, "anisotropy strength", mName), 0, 1);
    addParam("anisotropy rotation", finiteF32(material.anisotropy_rotation, "anisotropy rotation", mName));
  }

  const paramConstantCount = constants.length;
  const revisions: (string | number)[] = [
    "uber-standard-v1",
    tier,
    bindingSet.id,
    bindingSet.generation,
    Number(material.wind_vertex_color_weights),
  ];
  let bankMask = 0;
  const profileSlot = (localSlot: number): number => {
    const descriptor = bindingSet.bankDescriptors[localSlot];
    const slot = descriptor && physicalProfile.slots.get(descriptor.segment);
    if (slot === undefined || physicalProfile.banks[slot]?.view !== bindingSet.textureBanks[localSlot]) {
      throw new RangeError("Uber physical bank profile does not contain its complete source route");
    }
    bankMask |= 1 << slot;
    return slot;
  };

  // Track slot 0 ("base") VT state so normal/orm can share NativeVtCoord + NativeVtGroupLookup.
  interface SlotVtInfo {
    readonly uvSet: number;
    readonly address: number;
    readonly offset: readonly [number, number];
    readonly scale: readonly [number, number];
    readonly cos: number;
    readonly sin: number;
    readonly w0: number;
    readonly h0: number;
    readonly base0: number;
    readonly levels: number;
    readonly linear: boolean;
  }
  let baseVtInfo: SlotVtInfo | null = null;
  const vtFeedbackSlots: NativeMaterialVtFeedbackSlot[] = [];
  let activeSlotMask = 0;
  let constSlotMask = 0;
  let aoOverrideConst = false;
  let normalConst = false;
  let coatNormalConst = false;
  // Unify UV set count across the scene Uber profile so uv0-only and uv1 materials share ONE Uber PSO.
  const uvCount = Math.max(sceneProfile.uvCount, uberStandardMaterialUvCount(samples, tier)) as 1 | 2 | 3;
  const dedupOccWithOrm = sampleMatchesOrm(sampleByRole.get("occlusion"), sampleByRole.get("orm"));

  for (let roleIdx = 0; roleIdx < roles.length; roleIdx++) {
    const role = roles[roleIdx]!;
    const slotBase = constants.length;
    const sample = role === "occlusion" && dedupOccWithOrm ? undefined : sampleByRole.get(role);
    const defaultFallback: readonly [number, number, number, number] =
      role === "normal" || role === "coatNormal" ? [0.5, 0.5, 1, 1] : [1, 1, 1, 1];
    const channelPlan = sample ? resolveSlotChannelPlan(sample, defaultFallback) : null;
    if (!sample || channelPlan!.allConstant) {
      const fb = channelPlan ? channelPlan.values : defaultFallback;
      if (channelPlan?.allConstant) {
        constSlotMask |= 1 << roleIdx;
        if (role === "occlusion") aoOverrideConst = true;
        else if (role === "normal") normalConst = true;
        else if (role === "coatNormal") coatNormalConst = true;
      }
      constants.push(
        0, // +0 slot_flags (mode = 0)
        0, // +1 ref_low / vt_share
        0, // +2 ref_high
        0, // +3 sampler_class
        0, 0, 1, 1, 1, 0, // +4..+9 identity uv transform
        1, 1, 0, 0, // +10..+13 logical / vt meta (packed_meta = 0)
        fb[0], fb[1], fb[2], fb[3], // +14..+17 fallback / decoded constant plane
        0, // +18 alpha_ref_low
        0, // +19 alpha_ref_high
        IDENTITY_REMAP_PACKED, // +20 channel_remap
      );
      revisions.push(role, channelPlan?.allConstant ? `const:${fb.join(",")}` : "absent");
      if (hasVt && sceneProfile.vtFeedbackRoles.includes(role)) {
        vtFeedbackSlots.push({
          uvInput: "uv0",
          uvSetSlot: slotBase,
          uvCount,
          transformSlot: slotBase + 4,
          metadataSlot: slotBase + 10,
          samplerSlot: slotBase + 3,
          shareSlot: slotBase + 1,
          linear: true,
          maxAniso: 8,
        });
      }
      continue;
    }
    const fallback = channelPlan!.values;
    activeSlotMask |= 1 << roleIdx;

    const texture = sample.texture;
    const sourceRef = source.textureRoutingRefs.get(texture) ?? GPU_TEXTURE_REF_INVALID;
    const decoded = decodeGpuTextureRef(sourceRef);
    if (sourceRef !== GPU_TEXTURE_REF_INVALID && decoded === null) {
      throw new RangeError("Uber material requires a valid physical TextureResidency route");
    }
    const pub = source.texturePublications.get(texture);
    const coverage = role === "base" ? pub?.coverage : undefined;
    const virtual = pub?.virtual;
    const mipRange = source.textureMipRanges.get(texture);
    const info = samplerInfoFromSample(sample, mipRange, pub, 8);
    const metadata = texture.image_source?.directory;
    const isNormalXy = metadata?.planes[0]?.semantic === "normal-xy";
    const isPremul = metadata?.colorEncoding === "premultiplied-linear-v1";
    const offX = Math.fround(sample.offset[0]!);
    const offY = Math.fround(sample.offset[1]!);
    const scX = Math.fround(sample.scale[0]!);
    const scY = Math.fround(sample.scale[1]!);
    const rotCos = Math.fround(Math.cos(sample.rotation));
    const rotSin = Math.fround(Math.sin(sample.rotation));
    const isIdentityUv =
      offX === 0 && offY === 0 && scX === 1 && scY === 1 && rotCos === 1 && rotSin === 0;
    const uvSet = Math.min(2, sample.uvSet);

    let mode = 0;
    let refLowOrShare = 0;
    let refHigh = 0;
    let vtAtlasIdx = 0;
    let resSamplerIdx = 0;
    let meta0 = metadata?.width ?? 1;
    let meta1 = metadata?.height ?? 1;
    let meta2 = 0;
    let meta3 = 0;
    let isColorVt = false;
    const vtLinear = info.filter === "linear";

    if (virtual) {
      mode = 2;
      const atlasIdx = vtAtlasIndexByFormat.get(virtual.atlas.format);
      if (atlasIdx === undefined) {
        throw new RangeError(`Uber scene VT profile missing format ${virtual.atlas.format}`);
      }
      vtAtlasIdx = atlasIdx;
      isColorVt = metadata?.planes[0]?.semantic.startsWith("color-") ?? false;
      const mip0 = virtual.mips[0]!;
      const w0 = mip0.width;
      const h0 = mip0.height;
      const base0 = mip0.base;
      const levels = virtual.mips.length;
      const tail = virtual.tailFirst;
      const channel = (virtual.channel ?? 0) & 3;
      const isSquarePot = w0 === h0 && w0 >= 128 && (w0 & (w0 - 1)) === 0 ? 1 : 0;
      meta0 = w0;
      meta1 = h0;
      meta2 = base0;
      meta3 = (levels & 31) | ((tail & 31) << 5) | (isSquarePot << 10) | (channel << 11);
      let shareFlags = isIdentityUv ? 8 : 0;
      const address = info.samplerClass & 15;
      if (roleIdx === 0) {
        baseVtInfo = { uvSet, address, offset: [offX, offY], scale: [scX, scY], cos: rotCos, sin: rotSin, w0, h0, base0, levels, linear: vtLinear };
      } else if (
        baseVtInfo !== null &&
        (roleIdx === 1 || roleIdx === 2) &&
        uvSet === baseVtInfo.uvSet &&
        address === baseVtInfo.address &&
        Object.is(offX, baseVtInfo.offset[0]) &&
        Object.is(offY, baseVtInfo.offset[1]) &&
        Object.is(scX, baseVtInfo.scale[0]) &&
        Object.is(scY, baseVtInfo.scale[1]) &&
        Object.is(rotCos, baseVtInfo.cos) &&
        Object.is(rotSin, baseVtInfo.sin) &&
        w0 === baseVtInfo.w0 &&
        h0 === baseVtInfo.h0
      ) {
        shareFlags |= 1;
        if (base0 === baseVtInfo.base0 && levels === baseVtInfo.levels && vtLinear === baseVtInfo.linear) {
          shareFlags |= 2 | ((channel & 3) << 4);
        }
      }
      refLowOrShare = shareFlags;
    } else if (decoded) {
      mode = 1;
      const reference = encodeGpuTextureRef(profileSlot(decoded.bankClass), decoded.layer, decoded.routing);
      refLowOrShare = reference & 0xffff;
      refHigh = reference >>> 16;
      resSamplerIdx = residentSamplerIndexByKey.get(info.key) ?? 0;
    }

    let hasExactAlpha = false;
    let alphaRefLow = 0;
    let alphaRefHigh = 0;
    let alphaSamplerIdx = resSamplerIdx;
    if (masked && role === "base" && coverage) {
      const coverageSlot = bindingSet.bankDescriptors.findIndex((d) => d.segment === coverage.segment);
      if (coverageSlot < 0) {
        throw new Error("Uber exact coverage plane missing from material tuple");
      }
      const alphaRef = encodeGpuTextureRef(profileSlot(coverageSlot), Math.max(1, coverage.layer));
      hasExactAlpha = true;
      alphaRefLow = alphaRef & 0xffff;
      alphaRefHigh = alphaRef >>> 16;
      const alphaInfo = samplerInfoFromSample(sample, mipRange, pub, 8);
      alphaSamplerIdx = residentSamplerIndexByKey.get(alphaInfo.key) ?? 0;
    }

    const slotFlags =
      (mode & 3) |
      ((uvSet & 3) << 2) |
      ((vtAtlasIdx & 7) << 4) |
      ((resSamplerIdx & 15) << 7) |
      (isNormalXy ? 1 << 11 : 0) |
      (isPremul ? 1 << 12 : 0) |
      (vtLinear ? 1 << 13 : 0) |
      (hasExactAlpha ? 1 << 14 : 0) |
      (isColorVt ? 1 << 15 : 0) |
      (isIdentityUv ? 1 << 16 : 0) |
      ((alphaSamplerIdx & 15) << 17) |
      (channelPlan!.needsRemap ? 1 << 21 : 0);

    constants.push(
      slotFlags,
      refLowOrShare,
      refHigh,
      info.samplerClass,
      offX, offY, scX, scY, rotCos, rotSin,
      meta0, meta1, meta2, meta3,
      fallback[0], fallback[1], fallback[2], fallback[3],
      alphaRefLow,
      alphaRefHigh,
      channelPlan!.packedRemap,
    );
    if (constants.length - slotBase !== UBER_SLOT_STRIDE) {
      throw new RangeError("Uber slot constant stride mismatch");
    }
    if (hasVt && sceneProfile.vtFeedbackRoles.includes(role)) {
      vtFeedbackSlots.push({
        uvInput: "uv0",
        uvSetSlot: slotBase,
        uvCount,
        transformSlot: slotBase + 4,
        metadataSlot: slotBase + 10,
        samplerSlot: slotBase + 3,
        shareSlot: slotBase + 1,
        linear: true,
        maxAniso: 8,
      });
    }
    revisions.push(
      role,
      slotFlags,
      refLowOrShare,
      refHigh,
      info.samplerClass,
      meta2,
      meta3,
      channelPlan!.packedRemap,
      pub?.slot ?? 0,
      pub?.generation ?? 0,
      pub?.currentRevision ?? pub?.revision ?? 0,
    );
  }
  constants[globalFlagsSlot] =
    (material.wind_vertex_color_weights ? 1 : 0) |
    (activeSlotMask << 1) |
    (aoOverrideConst ? 1 << 11 : 0) |
    (normalConst ? 1 << 12 : 0) |
    (coatNormalConst ? 1 << 13 : 0) |
    (constSlotMask << 14);
  revisions.push(
    "slot-mask",
    activeSlotMask,
    constSlotMask,
    Number(aoOverrideConst),
    Number(normalConst),
    Number(coatNormalConst),
    Number(hasVt),
    Number(masked && sceneProfile.hasExactAlpha),
  );

  // 4. Generate per-role narrowed, parallel-issue canonical WGSL (identical across ALL materials of this tier + bank/VT/uvCount profile).
  const uvRange = Object.freeze({ low: -Infinity, high: Infinity });
  const inputsList: CompiledAppearanceInput[] = [
    { name: "uv0", width: 2, domain: "surface", range: uvRange },
    ...(uvCount >= 2 ? [{ name: "uv1", width: 2, domain: "surface" as const, range: uvRange }] : []),
    ...(uvCount >= 3 ? [{ name: "uv2", width: 2, domain: "surface" as const, range: uvRange }] : []),
    { name: "vertexColor", width: 4, domain: "geometry", range: Object.freeze({ low: 0, high: 1 }) },
  ];
  const inputPointCounts = [...Array<number>(uvCount).fill(3), 1];
  const colorInputIdx = uvCount;

  const banksForSegments = (
    segs: ReadonlySet<number> | undefined,
    fallbackAll: boolean,
  ): readonly IndexedVar[] => {
    if (!segs || segs.size === 0) {
      return fallbackAll ? bankVars.map((varName, index) => ({ index, varName })) : [];
    }
    const out: IndexedVar[] = [];
    for (let i = 0; i < physicalProfile.banks.length; i++) {
      if (segs.has(physicalProfile.banks[i]!.segment)) {
        out.push({ index: i, varName: bankVars[i]! });
      }
    }
    return out;
  };
  const samplersForIndices = (indices: readonly number[] | undefined): readonly IndexedVar[] => {
    if (!indices || indices.length === 0) return [];
    return indices.map((i) => ({ index: i, varName: residentSamplerVars[i]! }));
  };
  const atlasesForIndices = (indices: readonly number[] | undefined): readonly IndexedVar[] => {
    if (!hasVt || !indices || indices.length === 0) return [];
    return indices.map((i) => ({ index: i, varName: vtAtlasVars[i]! }));
  };

  const uvSelectExpr =
    uvCount === 1
      ? `  let uv_c = inputs.center[0u].xy;
  let uv_dx = inputs.x[0u].xy - uv_c;
  let uv_dy = inputs.y[0u].xy - uv_c;`
      : uvCount === 2
        ? `  let uv_idx = (flags >> 2u) & 3u;
  let uv_c = select(inputs.center[0u].xy, inputs.center[1u].xy, uv_idx == 1u);
  let uv_dx = select(inputs.x[0u].xy, inputs.x[1u].xy, uv_idx == 1u) - uv_c;
  let uv_dy = select(inputs.y[0u].xy, inputs.y[1u].xy, uv_idx == 1u) - uv_c;`
        : `  let uv_idx = (flags >> 2u) & 3u;
  let uv_c = select(select(inputs.center[0u].xy, inputs.center[1u].xy, uv_idx == 1u), inputs.center[2u].xy, uv_idx >= 2u);
  let uv_dx = select(select(inputs.x[0u].xy, inputs.x[1u].xy, uv_idx == 1u), inputs.x[2u].xy, uv_idx >= 2u) - uv_c;
  let uv_dy = select(select(inputs.y[0u].xy, inputs.y[1u].xy, uv_idx == 1u), inputs.y[2u].xy, uv_idx >= 2u) - uv_c;`;

  const roleHelperDecls: string[] = [];
  const fastRoleHasSampler: boolean[] = [];

  const emitRoleSamplerHelper = (
    prefix: string,
    roleIdx: number,
    resBanks: readonly IndexedVar[],
    resSamplers: readonly IndexedVar[],
    vtAtlases: readonly IndexedVar[],
    allowPremul: boolean,
    allowNormalXy: boolean,
    allowChannelRemap: boolean,
    isVtLeader: boolean,
    isVtFollower: boolean,
    inlineExactAlpha: boolean,
  ): boolean => {
    const canRes = resBanks.length > 0 && resSamplers.length > 0;
    const canVt = hasVt && vtAtlases.length > 0;
    if (!canRes && !canVt) {
      return false;
    }
    if (canRes) {
      roleHelperDecls.push(
        emitUberResidentSampleWgsl(
          `${prefix}_res`,
          `${prefix}_sample_res`,
          resBanks,
          resSamplers,
          sceneProfile.hasPartialMip,source.secondaryPoint===true,
        ),
      );
    }
    if (canVt) {
      const isColorRole = roleIdx === 0 || roleIdx === 4;
      const groupMode: "group" | "follower" | "coord" = isVtLeader
        ? "group"
        : isVtFollower
          ? "follower"
          : "coord";
      roleHelperDecls.push(
        emitUberVtSampleWgsl(
          `${prefix}_vt`,
          `${prefix}_sample_vt`,
          vtTableVar,
          vtAtlases,
          vtLinearSamplerVar,
          vtNearestSamplerVar,
          sceneProfile.vtHasNearest,
          isColorRole,
          groupMode,
        ),
      );
    }
    const resBlock = `let reference = u32(native_material_constant(material_base, slot_base + 1u)) |
      (u32(native_material_constant(material_base, slot_base + 2u)) << 16u);
    if (reference == EENGINE_TEXTURE_REF_INVALID) {
      ${source.secondaryPoint?"if(native_gi_exact_point){native_gi_point_valid=false;}\n      ":""}return vec4f(
        native_material_constant(material_base, slot_base + 14u),
        native_material_constant(material_base, slot_base + 15u),
        native_material_constant(material_base, slot_base + 16u),
        native_material_constant(material_base, slot_base + 17u)
      );
    }
    let xform = uber_transform_uv(material_base, slot_base, flags, uv_c, uv_dx, uv_dy);
    let raw = ${prefix}_sample_res(reference, (flags >> 7u) & 15u, sampler_class, xform[0], xform[1], xform[2]);
    value = eengine_texture_ref_apply_routing(reference, raw);`;
    const vtBlock = isVtLeader
      ? `let coord = native_vt_transform_coord(material_base, slot_base + 4u, slot_base + 10u, slot_base + 3u, slot_base + 1u, uv_c, uv_dx, uv_dy);
    *vt_leader_coord = coord;
    value = ${prefix}_sample_vt((flags >> 4u) & 7u, (flags & 8192u) != 0u, material_base, slot_base + 10u, coord, true, vt_grp);`
      : isVtFollower
        ? `let share_bits = u32(native_material_constant(material_base, slot_base + 1u));
    let shared_follower = (share_bits & 1u) != 0u;
    var coord: NativeVtCoord;
    if (shared_follower) {
      coord = *vt_leader_coord;
    } else {
      coord = native_vt_transform_coord(material_base, slot_base + 4u, slot_base + 10u, slot_base + 3u, slot_base + 1u, uv_c, uv_dx, uv_dy);
    }
    value = ${prefix}_sample_vt((flags >> 4u) & 7u, (flags & 8192u) != 0u, material_base, slot_base + 10u, coord, shared_follower, vt_grp);`
        : `let coord = native_vt_transform_coord(material_base, slot_base + 4u, slot_base + 10u, slot_base + 3u, slot_base + 1u, uv_c, uv_dx, uv_dy);
    value = ${prefix}_sample_vt((flags >> 4u) & 7u, (flags & 8192u) != 0u, material_base, slot_base + 10u, coord, false, vt_grp);`;
    const body =
      canRes && canVt
        ? `  if (mode == 1u) {\n    ${resBlock}\n  } else {\n    ${vtBlock}\n  }`
        : canRes
          ? `  ${resBlock}`
          : `  ${vtBlock}`;
    const postLines: string[] = [];
    if (allowNormalXy) {
      postLines.push(`  if ((flags & 2048u) != 0u) {
    let nxy = value.rg * 2.0 - 1.0;
    value = vec4f(value.rg, 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(nxy, nxy))), 1.0);
  }`);
    }
    if (allowChannelRemap) {
      postLines.push(`  if ((flags & 2097152u) != 0u) {
    value = uber_remap_channels(value, material_base, slot_base);
  }`);
    }
    if (inlineExactAlpha) {
      postLines.push(`  if ((flags & 16384u) != 0u) {
    let alpha_ref = u32(native_material_constant(material_base, slot_base + 18u)) |
      (u32(native_material_constant(material_base, slot_base + 19u)) << 16u);
    if (alpha_ref != EENGINE_TEXTURE_REF_INVALID) {
      let axform = uber_transform_uv(material_base, slot_base, flags, uv_c, uv_dx, uv_dy);
      value.a = uber_sample_exact_alpha(alpha_ref, (flags >> 17u) & 15u, sampler_class, axform[0], axform[1], axform[2]).r;
    }
  }`);
    }
    if (allowPremul) {
      postLines.push(`  if ((flags & 4096u) != 0u) {
    if (value.a > 0.0) { value = vec4f(value.rgb / value.a, value.a); } else { value = vec4f(0.0); }
  }`);
    }
    roleHelperDecls.push(/* wgsl */ `
fn ${prefix}_eval(
  material_base: u32,
  slot_base: u32,
  inputs: NativeMaterialInputs${canVt ? ",\n  vt_leader_coord: ptr<function, NativeVtCoord>,\n  vt_grp: ptr<function, NativeVtGroupLookup>" : ""}
) -> vec4f {
  let flags = u32(native_material_constant(material_base, slot_base));
  let mode = flags & 3u;
  if (mode == 0u) {
    return vec4f(
      native_material_constant(material_base, slot_base + 14u),
      native_material_constant(material_base, slot_base + 15u),
      native_material_constant(material_base, slot_base + 16u),
      native_material_constant(material_base, slot_base + 17u)
    );
  }
${uvSelectExpr}
  let sampler_class = u32(native_material_constant(material_base, slot_base + 3u));
  var value: vec4f;
${body}
${postLines.join("\n")}
  return value;
}`);
    void roleIdx;
    return true;
  };

  const exactAlphaSamps = masked && sceneProfile.hasExactAlpha ? samplersForIndices(sceneProfile.exactAlphaSamplers) : [];
  const exactAlphaBanks =
    masked && sceneProfile.hasExactAlpha ? banksForSegments(sceneProfile.exactAlphaSegments, exactAlphaSamps.length > 0) : [];
  const emitExactAlpha = exactAlphaBanks.length > 0 && exactAlphaSamps.length > 0;
  if (emitExactAlpha) {
    roleHelperDecls.push(
      emitUberResidentSampleWgsl(
        "uber_alpha",
        "uber_sample_exact_alpha",
        exactAlphaBanks,
        exactAlphaSamps,
        sceneProfile.hasPartialMip,
      ),
    );
  }

  let anyChannelRemapHelper = false;
  let extHasSampler = false;
  let extUsesVt = false;
  let useSingleVtLoop = false;
  const fastRoleUsesVt: boolean[] = [];

  if (hasVt) {
    // M1 Single-Call-Site Uber-VT: unify all active PBR slots behind ONE `while (rem_mask != 0u)`
    // loop and ONE `native_vt_resolve_pair` call site (eliminates 5-10x DXC VT IR expansion and cuts
    // single-PSO cold compile time quadratically while preserving exact NativeVtGroupLookup sharing).
    const allSegs = new Set<number>();
    const allSampSet = new Set<number>();
    const allAtlasSet = new Set<number>();
    for (const role of roles) {
      for (const seg of sceneProfile.roleSegments.get(role) ?? []) allSegs.add(seg);
      for (const s of sceneProfile.roleResidentSamplers.get(role) ?? []) allSampSet.add(s);
      for (const a of sceneProfile.roleVtAtlases.get(role) ?? []) allAtlasSet.add(a);
      if (sceneProfile.roleHasChannelRemap.has(role)) anyChannelRemapHelper = true;
    }
    const allSamps = samplersForIndices([...allSampSet].sort((a, b) => a - b));
    const allBanks = banksForSegments(allSegs, allSamps.length > 0);
    const allAtlases = atlasesForIndices([...allAtlasSet].sort((a, b) => a - b));
    const canResAny = allBanks.length > 0 && allSamps.length > 0;
    const canVtAny = allAtlases.length > 0;
    if (canVtAny) {
      useSingleVtLoop = true;
      if (canResAny) {
        roleHelperDecls.push(
          emitUberResidentSampleWgsl(
            "uber_all_res",
            "uber_sample_all_res",
            allBanks,
            allSamps,
            sceneProfile.hasPartialMip,
          ),
        );
      }
      const fetchBody =
        allAtlases.length === 1
          ? !sceneProfile.vtHasNearest
            ? `return native_vt_physical_fast(${allAtlases[0]!.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true, isotropic);`
            : `if (linear) { return native_vt_physical_fast(${allAtlases[0]!.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true, isotropic); }\n  return native_vt_physical_fast(${allAtlases[0]!.varName}, ${vtNearestSamplerVar}, hit, dx, dy, false, true);`
          : `switch (atlas_idx) {\n${allAtlases
              .map((a) =>
                !sceneProfile.vtHasNearest
                  ? `    case ${a.index}u: { return native_vt_physical_fast(${a.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true, isotropic); }`
                  : `    case ${a.index}u: {\n      if (linear) { return native_vt_physical_fast(${a.varName}, ${vtLinearSamplerVar}, hit, dx, dy, true, isotropic); }\n      return native_vt_physical_fast(${a.varName}, ${vtNearestSamplerVar}, hit, dx, dy, false, true);\n    }`,
              )
              .join("\n")}\n    default: { return vec4f(1.0); }\n  }`;
      const resBranch = `let reference = u32(native_material_constant(material_base, slot_base + 1u)) |
      (u32(native_material_constant(material_base, slot_base + 2u)) << 16u);
    if (reference == EENGINE_TEXTURE_REF_INVALID) {
      return vec4f(
        native_material_constant(material_base, slot_base + 14u),
        native_material_constant(material_base, slot_base + 15u),
        native_material_constant(material_base, slot_base + 16u),
        native_material_constant(material_base, slot_base + 17u)
      );
    }
    let xform = uber_transform_uv(material_base, slot_base, flags, uv_c, uv_dx, uv_dy);
    let raw = uber_sample_all_res(reference, (flags >> 7u) & 15u, sampler_class, xform[0], xform[1], xform[2]);
    value = eengine_texture_ref_apply_routing(reference, raw);`;
      const vtBranch = `let share_bits = u32(native_material_constant(material_base, slot_base + 1u));
    let is_leader = slot_idx == 0u;
    let shared_follower = (slot_idx == 1u || slot_idx == 2u) && (share_bits & 1u) != 0u;
    var coord: NativeVtCoord;
    if (shared_follower) {
      coord = *vt_leader_coord;
    } else {
      coord = native_vt_transform_coord(material_base, slot_base + 4u, slot_base + 10u, slot_base + 3u, slot_base + 1u, uv_c, uv_dx, uv_dy);
      if (is_leader) {
        *vt_leader_coord = coord;
      }
    }
    let use_group = is_leader || shared_follower;
    let vt_linear = (flags & 8192u) != 0u;
    let vt_iso = coord.pmax <= coord.pmin * 1.2;
    let atlas_idx = (flags >> 4u) & 7u;
    if (shared_follower && (share_bits & 2u) != 0u && (*vt_grp).generation != 0u && (*vt_grp).cached_aniso > 0.5) {
      let a_shared = native_vt_extract_channel(*vt_grp, (share_bits >> 4u) & 3u);
      value = uber_sample_vt_fetch(atlas_idx, vt_linear, vt_iso, a_shared, coord.dx, coord.dy);
    } else {
      let pair = native_vt_resolve_pair(${vtTableVar}, material_base, slot_base + 10u, vt_linear, 8.0, coord, use_group, vt_grp);
      value = uber_sample_vt_fetch(atlas_idx, vt_linear, vt_iso, pair.a, coord.dx, coord.dy);
      if (pair.two_levels) {
        value = mix(value, uber_sample_vt_fetch(atlas_idx, true, vt_iso, pair.b, coord.dx, coord.dy), pair.blend);
      }
    }`;
      const sampleBody = canResAny
        ? `  if (mode == 1u) {\n    ${resBranch}\n  } else {\n    ${vtBranch}\n  }`
        : `  ${vtBranch}`;
      const postLines: string[] = [];
      postLines.push(`  if ((flags & 2048u) != 0u) {
    let nxy = value.rg * 2.0 - 1.0;
    value = vec4f(value.rg, 0.5 + 0.5 * sqrt(max(0.0, 1.0 - dot(nxy, nxy))), 1.0);
  }`);
      if (anyChannelRemapHelper) {
        postLines.push(`  if ((flags & 2097152u) != 0u) {
    value = uber_remap_channels(value, material_base, slot_base);
  }`);
      }
      if (emitExactAlpha) {
        postLines.push(`  if (slot_idx == 0u && (flags & 16384u) != 0u) {
    let alpha_ref = u32(native_material_constant(material_base, slot_base + 18u)) |
      (u32(native_material_constant(material_base, slot_base + 19u)) << 16u);
    if (alpha_ref != EENGINE_TEXTURE_REF_INVALID) {
      let axform = uber_transform_uv(material_base, slot_base, flags, uv_c, uv_dx, uv_dy);
      value.a = uber_sample_exact_alpha(alpha_ref, (flags >> 17u) & 15u, sampler_class, axform[0], axform[1], axform[2]).r;
    }
  }`);
      }
      postLines.push(`  if ((flags & 4096u) != 0u) {
    if (value.a > 0.0) { value = vec4f(value.rgb / value.a, value.a); } else { value = vec4f(0.0); }
  }`);
      roleHelperDecls.push(/* wgsl */ `
fn uber_sample_vt_fetch(atlas_idx: u32, linear: bool, isotropic: bool, hit: NativeVtLookup, dx: vec2f, dy: vec2f) -> vec4f {
  ${fetchBody}
}
fn uber_sample_vt_slot(
  slot_idx: u32,
  material_base: u32,
  slot_base: u32,
  inputs: NativeMaterialInputs,
  vt_leader_coord: ptr<function, NativeVtCoord>,
  vt_grp: ptr<function, NativeVtGroupLookup>
) -> vec4f {
  let flags = u32(native_material_constant(material_base, slot_base));
  let mode = flags & 3u;
  if (mode == 0u) {
    return vec4f(
      native_material_constant(material_base, slot_base + 14u),
      native_material_constant(material_base, slot_base + 15u),
      native_material_constant(material_base, slot_base + 16u),
      native_material_constant(material_base, slot_base + 17u)
    );
  }
${uvSelectExpr}
  let sampler_class = u32(native_material_constant(material_base, slot_base + 3u));
  var value: vec4f;
${sampleBody}
${postLines.join("\n")}
  return value;
}`);
    }
  }

  if (!useSingleVtLoop) {
    const fastRoleConfigs: readonly [MaterialTextureRole, string, boolean, boolean, boolean, boolean][] = [
      ["base", "uber_r0", true, false, true, false],
      ["normal", "uber_r1", false, true, false, true],
      ["orm", "uber_r2", false, false, false, true],
      ["occlusion", "uber_r3", false, false, false, false],
    ];
    for (let i = 0; i < fastRoleConfigs.length; i++) {
      const [role, prefix, allowPremul, allowNormalXy, isLeader, isFollower] = fastRoleConfigs[i]!;
      const rSamps = samplersForIndices(sceneProfile.roleResidentSamplers.get(role));
      const rBanks = banksForSegments(sceneProfile.roleSegments.get(role), rSamps.length > 0);
      const rAtlases = atlasesForIndices(sceneProfile.roleVtAtlases.get(role));
      const allowRemap = sceneProfile.roleHasChannelRemap.has(role);
      const emitted = emitRoleSamplerHelper(
        prefix,
        i,
        rBanks,
        rSamps,
        rAtlases,
        allowPremul,
        allowNormalXy,
        allowRemap,
        isLeader,
        isFollower,
        i === 0 && emitExactAlpha,
      );
      if (emitted && allowRemap) anyChannelRemapHelper = true;
      fastRoleHasSampler.push(emitted);
      fastRoleUsesVt.push(emitted && hasVt && rAtlases.length > 0);
    }

    if (tier === "extended") {
      const extSegs = new Set<number>();
      const extSampSet = new Set<number>();
      const extAtlasSet = new Set<number>();
      let extAllowRemap = false;
      for (let i = 4; i < EXTENDED_ROLES.length; i++) {
        const role = EXTENDED_ROLES[i]!;
        for (const seg of sceneProfile.roleSegments.get(role) ?? []) extSegs.add(seg);
        for (const s of sceneProfile.roleResidentSamplers.get(role) ?? []) extSampSet.add(s);
        for (const a of sceneProfile.roleVtAtlases.get(role) ?? []) extAtlasSet.add(a);
        if (sceneProfile.roleHasChannelRemap.has(role)) extAllowRemap = true;
      }
      const extSamps = samplersForIndices([...extSampSet].sort((a, b) => a - b));
      const extBanks = banksForSegments(extSegs, extSamps.length > 0);
      const extAtlases = atlasesForIndices([...extAtlasSet].sort((a, b) => a - b));
      extHasSampler = emitRoleSamplerHelper(
        "uber_rext",
        4,
        extBanks,
        extSamps,
        extAtlases,
        true,
        true,
        extAllowRemap,
        false,
        false,
        false,
      );
      if (extHasSampler && extAllowRemap) anyChannelRemapHelper = true;
      extUsesVt = extHasSampler && hasVt && extAtlases.length > 0;
    }
  }

  const channelRemapHelper = anyChannelRemapHelper
    ? `fn uber_remap_channel(raw: vec4f, code: u32, const_val: f32) -> f32 {
  switch (code) {
    case 0u: { return raw.r; }
    case 1u: { return raw.g; }
    case 2u: { return raw.b; }
    case 3u: { return raw.a; }
    default: { return const_val; }
  }
}
fn uber_remap_channels(raw: vec4f, material_base: u32, slot_base: u32) -> vec4f {
  let remap = u32(native_material_constant(material_base, slot_base + 20u));
  return vec4f(
    uber_remap_channel(raw, remap & 7u, native_material_constant(material_base, slot_base + 14u)),
    uber_remap_channel(raw, (remap >> 3u) & 7u, native_material_constant(material_base, slot_base + 15u)),
    uber_remap_channel(raw, (remap >> 6u) & 7u, native_material_constant(material_base, slot_base + 16u)),
    uber_remap_channel(raw, (remap >> 9u) & 7u, native_material_constant(material_base, slot_base + 17u))
  );
}
`
    : "";

  const slotSampleHelper = /* wgsl */ `
fn native_material_rotate(value: vec2f, rotation: vec2f) -> vec2f {
  return vec2f(rotation.x * value.x - rotation.y * value.y, rotation.y * value.x + rotation.x * value.y);
}
struct NativeMaterialInputs {
  center: array<vec4f, ${inputsList.length}>,
  x: array<vec4f, ${inputsList.length}>,
  y: array<vec4f, ${inputsList.length}>,
}
fn uber_transform_uv(material_base: u32, slot_base: u32, flags: u32, c: vec2f, dx: vec2f, dy: vec2f) -> array<vec2f, 3> {
  if ((flags & 65536u) != 0u) {
    return array<vec2f, 3>(c, dx, dy);
  }
  let off = vec2f(native_material_constant(material_base, slot_base + 4u), native_material_constant(material_base, slot_base + 5u));
  let sc = vec2f(native_material_constant(material_base, slot_base + 6u), native_material_constant(material_base, slot_base + 7u));
  let rot = vec2f(native_material_constant(material_base, slot_base + 8u), native_material_constant(material_base, slot_base + 9u));
  return array<vec2f, 3>(
    off + native_material_rotate(c * sc, rot),
    native_material_rotate(dx * sc, rot),
    native_material_rotate(dy * sc, rot)
  );
}
${channelRemapHelper}${roleHelperDecls.join("\n")}`;

  const slotOffset = (idx: number) => paramConstantCount + idx * UBER_SLOT_STRIDE;
  const outputWidth = tier === "extended" ? 48 : 15;
  const outputs: Record<string, readonly number[]> =
    tier === "extended"
      ? Object.freeze({
          baseColor: Object.freeze([0, 1, 2]),
          alpha: Object.freeze([3]),
          metallic: Object.freeze([4]),
          roughness: Object.freeze([5]),
          occlusion: Object.freeze([6]),
          normalTS: Object.freeze([7, 8, 9]),
          ior: Object.freeze([10]),
          specularWeight: Object.freeze([11]),
          specularColor: Object.freeze([12, 13, 14]),
          emissive: Object.freeze([15, 16, 17]),
          coatWeight: Object.freeze([18]),
          coatRoughness: Object.freeze([19]),
          coatNormalTS: Object.freeze([20, 21, 22]),
          translucencyColor: Object.freeze([23, 24, 25]),
          translucencyWeight: Object.freeze([26]),
          subsurfacePower: Object.freeze([27]),
          subsurfaceThickness: Object.freeze([28]),
          diffuseRoughness: Object.freeze([29]),
          f82Tint: Object.freeze([30, 31, 32]),
          coatTint: Object.freeze([33, 34, 35]),
          coatIor: Object.freeze([36]),
          coatDarkening: Object.freeze([37]),
          thinFilmWeight: Object.freeze([38]),
          thinFilmThicknessNm: Object.freeze([39]),
          thinFilmIor: Object.freeze([40]),
          fuzzWeight: Object.freeze([41]),
          fuzzRoughness: Object.freeze([42]),
          fuzzColor: Object.freeze([43, 44, 45]),
          anisotropyStrength: Object.freeze([46]),
          anisotropyRotation: Object.freeze([47]),
        })
      : Object.freeze({
          baseColor: Object.freeze([0, 1, 2]),
          alpha: Object.freeze([3]),
          metallic: Object.freeze([4]),
          roughness: Object.freeze([5]),
          occlusion: Object.freeze([6]),
          normalTS: Object.freeze([7, 8, 9]),
          ior: Object.freeze([10]),
          specularWeight: Object.freeze([11]),
          specularColor: Object.freeze([12, 13, 14]),
        });

  const anyVtHelper = useSingleVtLoop || fastRoleUsesVt.some(Boolean) || extUsesVt;
  const evalBody = /* wgsl */ `
fn native_material_evaluate(material_base: u32, inputs: NativeMaterialInputs) -> array<f32, ${outputWidth}> {
  let global_flags = u32(native_material_constant(material_base, ${globalFlagsSlot}u));
  let wind_vc = (global_flags & 1u) != 0u;
  let slot_mask = (global_flags >> 1u) & 0x3ffu;
  let const_mask = (global_flags >> 14u) & 0x3ffu;
  let vcol = inputs.center[${colorInputIdx}u];
  var base_tex = vec4f(1.0);
  var normal_ts = vec3f(0.0, 0.0, 1.0);
  var orm_tex = vec4f(1.0);
  var ao_sample = 1.0;
  var ao_override = (global_flags & 2048u) != 0u;
${
  tier === "extended"
    ? `  var emis_tex = vec3f(1.0);
  var coat_w_tex = 1.0;
  var coat_r_tex = 1.0;
  var coat_normal_ts = vec3f(0.0, 0.0, 1.0);
  var spec_w_tex = 1.0;
  var spec_c_tex = vec3f(1.0);`
    : ""
}
  if (const_mask != 0u) {
    if ((const_mask & 1u) != 0u) {
      base_tex = vec4f(
        native_material_constant(material_base, ${slotOffset(0) + 14}u),
        native_material_constant(material_base, ${slotOffset(0) + 15}u),
        native_material_constant(material_base, ${slotOffset(0) + 16}u),
        native_material_constant(material_base, ${slotOffset(0) + 17}u)
      );
    }
    if ((const_mask & 2u) != 0u) {
      let n_signed = vec3f(
        native_material_constant(material_base, ${slotOffset(1) + 14}u),
        native_material_constant(material_base, ${slotOffset(1) + 15}u),
        native_material_constant(material_base, ${slotOffset(1) + 16}u)
      ) * 2.0 - 1.0;
      let n_scale = native_material_constant(material_base, 7u);
      normal_ts = vec3f(n_signed.xy * n_scale, n_signed.z);
    }
    if ((const_mask & 4u) != 0u) {
      orm_tex = vec4f(
        native_material_constant(material_base, ${slotOffset(2) + 14}u),
        native_material_constant(material_base, ${slotOffset(2) + 15}u),
        native_material_constant(material_base, ${slotOffset(2) + 16}u),
        native_material_constant(material_base, ${slotOffset(2) + 17}u)
      );
    }
    if ((const_mask & 8u) != 0u) {
      ao_sample = native_material_constant(material_base, ${slotOffset(3) + 14}u);
    }
${
  tier === "extended"
    ? `    if ((const_mask & 16u) != 0u) {
      emis_tex = vec3f(
        native_material_constant(material_base, ${slotOffset(4) + 14}u),
        native_material_constant(material_base, ${slotOffset(4) + 15}u),
        native_material_constant(material_base, ${slotOffset(4) + 16}u)
      );
    }
    if ((const_mask & 32u) != 0u) {
      coat_w_tex = native_material_constant(material_base, ${slotOffset(5) + 14}u);
    }
    if ((const_mask & 64u) != 0u) {
      coat_r_tex = native_material_constant(material_base, ${slotOffset(6) + 15}u);
    }
    if ((const_mask & 128u) != 0u) {
      let cn_raw = vec3f(
        native_material_constant(material_base, ${slotOffset(7) + 14}u),
        native_material_constant(material_base, ${slotOffset(7) + 15}u),
        native_material_constant(material_base, ${slotOffset(7) + 16}u)
      ) * 2.0 - 1.0;
      let cn_scale = native_material_constant(material_base, 19u);
      coat_normal_ts = vec3f(cn_raw.xy * cn_scale, cn_raw.z);
    }
    if ((const_mask & 256u) != 0u) {
      spec_w_tex = native_material_constant(material_base, ${slotOffset(8) + 17}u);
    }
    if ((const_mask & 512u) != 0u) {
      spec_c_tex = vec3f(
        native_material_constant(material_base, ${slotOffset(9) + 14}u),
        native_material_constant(material_base, ${slotOffset(9) + 15}u),
        native_material_constant(material_base, ${slotOffset(9) + 16}u)
      );
    }`
    : ""
}
  }
${anyVtHelper ? `  var vt_leader_coord: NativeVtCoord;\n  var vt_grp: NativeVtGroupLookup;` : ""}
${
  useSingleVtLoop
    ? `  // Single-call-site unified VT + mixed-resident slot loop (1 native_vt_resolve_pair site total).
  var rem_mask = slot_mask;
  while (rem_mask != 0u) {
    let idx = countTrailingZeros(rem_mask);
    rem_mask &= rem_mask - 1u;
    let sampled = uber_sample_vt_slot(idx, material_base, ${paramConstantCount}u + idx * ${UBER_SLOT_STRIDE}u, inputs, &vt_leader_coord, &vt_grp);
    switch (idx) {
      case 0u: { base_tex = sampled; }
      case 1u: {
        let n_signed = sampled.rgb * 2.0 - 1.0;
        let n_scale = native_material_constant(material_base, 7u);
        normal_ts = vec3f(n_signed.xy * n_scale, n_signed.z);
      }
      case 2u: { orm_tex = sampled; }
      case 3u: {
        ao_sample = sampled.r;
        ao_override = true;
      }${
        tier === "extended"
          ? `
      case 4u: { emis_tex = sampled.rgb; }
      case 5u: { coat_w_tex = sampled.r; }
      case 6u: { coat_r_tex = sampled.g; }
      case 7u: {
        let cn_signed = sampled.rgb * 2.0 - 1.0;
        let cn_scale = native_material_constant(material_base, 19u);
        coat_normal_ts = vec3f(cn_signed.xy * cn_scale, cn_signed.z);
      }
      case 8u: { spec_w_tex = sampled.a; }
      case 9u: { spec_c_tex = sampled.rgb; }`
          : ""
      }
      default: {}
    }
  }`
    : `  // Parallel straight-line core PBR slots with role-narrowed banks/atlases (0-switch single-bank roles,
  // full hardware TEX latency hiding across base + normal + orm).
${
  fastRoleHasSampler[0]
    ? `  if ((slot_mask & 1u) != 0u) {
    base_tex = uber_r0_eval(material_base, ${slotOffset(0)}u, inputs${fastRoleUsesVt[0] ? ", &vt_leader_coord, &vt_grp" : ""});
  }`
    : ""
}
${
  fastRoleHasSampler[1]
    ? `  if ((slot_mask & 2u) != 0u) {
    let n_signed = uber_r1_eval(material_base, ${slotOffset(1)}u, inputs${fastRoleUsesVt[1] ? ", &vt_leader_coord, &vt_grp" : ""}).rgb * 2.0 - 1.0;
    let n_scale = native_material_constant(material_base, 7u);
    normal_ts = vec3f(n_signed.xy * n_scale, n_signed.z);
  }`
    : ""
}
${
  fastRoleHasSampler[2]
    ? `  if ((slot_mask & 4u) != 0u) {
    orm_tex = uber_r2_eval(material_base, ${slotOffset(2)}u, inputs${fastRoleUsesVt[2] ? ", &vt_leader_coord, &vt_grp" : ""});
  }`
    : ""
}
${
  fastRoleHasSampler[3]
    ? `  if ((slot_mask & 8u) != 0u) {
    ao_sample = uber_r3_eval(material_base, ${slotOffset(3)}u, inputs${fastRoleUsesVt[3] ? ", &vt_leader_coord, &vt_grp" : ""}).r;
    ao_override = true;
  }`
    : ""
}
${
  tier === "extended" && extHasSampler
    ? `  var ext_mask = slot_mask >> 4u;
  while (ext_mask != 0u) {
    let ext_bit = countTrailingZeros(ext_mask);
    ext_mask &= ext_mask - 1u;
    let idx = ext_bit + 4u;
    let sampled = uber_rext_eval(material_base, ${paramConstantCount}u + idx * ${UBER_SLOT_STRIDE}u, inputs${extUsesVt ? ", &vt_leader_coord, &vt_grp" : ""});
    switch (ext_bit) {
      case 0u: { emis_tex = sampled.rgb; }
      case 1u: { coat_w_tex = sampled.r; }
      case 2u: { coat_r_tex = sampled.g; }
      case 3u: {
        let cn_signed = sampled.rgb * 2.0 - 1.0;
        let cn_scale = native_material_constant(material_base, 19u);
        coat_normal_ts = vec3f(cn_signed.xy * cn_scale, cn_signed.z);
      }
      case 4u: { spec_w_tex = sampled.a; }
      case 5u: { spec_c_tex = sampled.rgb; }
      default: {}
    }
  }`
    : ""
}`
}
  // Exact-R coverage alpha is now sampled inline inside uber_r0_eval before premul un-multiply.
  let base_factor = vec3f(
    native_material_constant(material_base, 0u),
    native_material_constant(material_base, 1u),
    native_material_constant(material_base, 2u)
  );
  let base_tinted = select(base_factor * vcol.rgb, base_factor, wind_vc);
  let base_rgb = base_tinted * base_tex.rgb;
  let alpha_out = native_material_constant(material_base, 3u) * base_tex.a;
  let metallic_out = clamp(native_material_constant(material_base, 4u) * orm_tex.b, 0.0, 1.0);
  let roughness_out = clamp(native_material_constant(material_base, 5u) * orm_tex.g, 0.0, 1.0);
  let tex_ao = mix(1.0, select(orm_tex.r, ao_sample, ao_override), native_material_constant(material_base, 6u));
  let occlusion_out = select(tex_ao, tex_ao * vcol.a, wind_vc);
  let ior_out = native_material_constant(material_base, 8u);
${
  tier === "extended"
    ? `  let spec_weight_out = native_material_constant(material_base, 9u) * spec_w_tex;
  let spec_col_out = vec3f(
    native_material_constant(material_base, 10u),
    native_material_constant(material_base, 11u),
    native_material_constant(material_base, 12u)
  ) * spec_c_tex;
  let emis_out = vec3f(
    native_material_constant(material_base, 14u),
    native_material_constant(material_base, 15u),
    native_material_constant(material_base, 16u)
  ) * emis_tex;
  let coat_weight_out = native_material_constant(material_base, 17u) * coat_w_tex;
  let coat_rough_out = native_material_constant(material_base, 18u) * coat_r_tex;
  let trans_col_out = vec3f(
    native_material_constant(material_base, 20u),
    native_material_constant(material_base, 21u),
    native_material_constant(material_base, 22u)
  ) * base_rgb;
  let trans_weight_out = native_material_constant(material_base, 23u);
  let sub_power_out = native_material_constant(material_base, 24u);
  let sub_thick_out = native_material_constant(material_base, 25u);
  return array<f32, 48>(
    base_rgb.r, base_rgb.g, base_rgb.b, alpha_out,
    metallic_out, roughness_out, occlusion_out,
    normal_ts.x, normal_ts.y, normal_ts.z,
    ior_out, spec_weight_out, spec_col_out.r, spec_col_out.g, spec_col_out.b,
    emis_out.r, emis_out.g, emis_out.b,
    coat_weight_out, coat_rough_out,
    coat_normal_ts.x, coat_normal_ts.y, coat_normal_ts.z,
    trans_col_out.r, trans_col_out.g, trans_col_out.b,
    trans_weight_out, sub_power_out, sub_thick_out,
    native_material_constant(material_base, 26u),
    native_material_constant(material_base, 27u), native_material_constant(material_base, 28u), native_material_constant(material_base, 29u),
    native_material_constant(material_base, 30u), native_material_constant(material_base, 31u), native_material_constant(material_base, 32u),
    native_material_constant(material_base, 33u), native_material_constant(material_base, 34u),
    native_material_constant(material_base, 35u), native_material_constant(material_base, 36u), native_material_constant(material_base, 37u),
    native_material_constant(material_base, 38u), native_material_constant(material_base, 39u),
    native_material_constant(material_base, 40u), native_material_constant(material_base, 41u), native_material_constant(material_base, 42u),
    native_material_constant(material_base, 43u), native_material_constant(material_base, 44u)
  );`
    : `  let spec_weight_out = native_material_constant(material_base, 9u);
  let spec_col_out = vec3f(
    native_material_constant(material_base, 10u),
    native_material_constant(material_base, 11u),
    native_material_constant(material_base, 12u)
  );
  return array<f32, 15>(
    base_rgb.r, base_rgb.g, base_rgb.b, alpha_out,
    metallic_out, roughness_out, occlusion_out,
    normal_ts.x, normal_ts.y, normal_ts.z,
    ior_out, spec_weight_out, spec_col_out.r, spec_col_out.g, spec_col_out.b
  );`
}
}`;

  const samplingHeader = /* wgsl */ `
${GPU_TEXTURE_REF_WGSL}
const EENGINE_MATERIAL_SAMPLER_ADDRESS_MASK: u32 = ${S.AddressMask}u;
const EENGINE_MATERIAL_SAMPLER_LINEAR: u32 = ${S.LinearBit}u;
const EENGINE_MATERIAL_SAMPLER_MIP_MASK: u32 = ${S.MipMask}u;
const EENGINE_MATERIAL_SAMPLER_MIP_SHIFT: u32 = ${S.MipShift}u;
const EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE: u32 = ${S.FullMipCode}u;
`;

  const shader = `${declarations.join("\n")}\n${samplingHeader}\n${anyVtHelper ? VIRTUAL_TEXTURE_SAMPLE_WGSL : ""}\n${slotSampleHelper}\n${evalBody}`;
  const programKey = JSON.stringify([
    "uber-standard-v2",
    tier,
    uvCount,
    shader,
    layoutEntries,
    sceneProfile.vtScreenPriority,
    vtFeedbackSlots,
  ]);
  const program: NativeMaterialProgram = Object.freeze({
    virtualTextures: hasVt,
    virtualTextureScreenPriority: hasVt && sceneProfile.vtScreenPriority,
    ...(vtFeedbackSlots.length > 0 ? { vtFeedbackSlots: Object.freeze(vtFeedbackSlots) } : {}),
    source: shader,
    key: programKey,
    constants: Object.freeze(constants),
    parameterSlots: Object.freeze(parameterSlots),
    outputs,
    outputCount: outputWidth,
    inputCount: inputsList.length,
    inputPointCounts: Object.freeze(inputPointCounts),
    inputs: Object.freeze(inputsList),
    textureQueries: Object.freeze(Array<number>(roles.length).fill(1)),
    productQueries: Object.freeze([]),
    sampleTransformSlots: Object.freeze(roles.map((_, i) => slotOffset(i) + 4)),
    dependencies: Object.freeze([]),
    frequencies: Object.freeze([]),
    resourceRevision: nativeMaterialRevision(revisions),
  });
  return Object.freeze({
    program,
    group,
    layoutEntries: Object.freeze(layoutEntries),
    entries: Object.freeze(entries),
    bankMask,
    productTextureCount: 0,
    routeConstantBytes: (constants.length - paramConstantCount) * 4,
  });
}

/** Canonical Uber-Standard MASK alpha coverage bindings.
 * All AlphaTest StandardMaterials in the scene share ONE rasterClass / Depth+ID / VSM PSO. */
export function createUberStandardCoverageBindings(
  source: UberStandardCoverageSource,
): NativeMaterialBindings {
  const { material, samples, readsBaseAlpha, bindingSet, physicalProfile, sceneProfile } = source;
  const group = source.group ?? 3;
  const visibility = source.visibility ?? GPUShaderStage.COMPUTE;
  const baseSample = readsBaseAlpha ? samples.find((s) => s.role === "base") : undefined;

  const layoutEntries: GPUBindGroupLayoutEntry[] = [];
  const entries: GPUBindGroupEntry[] = [];
  const declarations: string[] = [];
  let nextBinding = 0;
  const addBinding = (
    name: string,
    layout: Pick<GPUBindGroupLayoutEntry, "texture" | "sampler">,
    resourceValue: GPUBindingResource,
    wgslType: string,
  ): string => {
    const binding = nextBinding++;
    layoutEntries.push({ binding, visibility, ...layout });
    entries.push({ binding, resource: resourceValue });
    declarations.push(`@group(${group}) @binding(${binding}) var uber_cov_${binding}: ${wgslType}; // ${name}`);
    return `uber_cov_${binding}`;
  };

  const bankVars = physicalProfile.banks.map((bank, slot) =>
    addBinding(
      `coverage physical bank ${slot}`,
      { texture: { sampleType: "float", viewDimension: "2d-array" } },
      bank.view,
      "texture_2d_array<f32>",
    ),
  );
  const samplerVars = sceneProfile.coverageSamplers.map((entry, idx) =>
    addBinding(
      `coverage sampler ${idx} (${entry.key})`,
      { sampler: { type: "filtering" } },
      entry.sampler,
      "sampler",
    ),
  );
  const samplerIndexByKey = new Map(
    sceneProfile.coverageSamplers.map((entry, idx) => [entry.key, idx]),
  );

  const constants: number[] = [];
  const alphaVal = finiteF32(material.diffuse_color.a, "alpha", material.name);
  constants.push(alphaVal);
  const parameterSlots = Object.freeze({
    alpha: Object.freeze([Object.freeze({ slot: 0, channel: 0, low: -Infinity, high: Infinity })]),
  });

  let bankMask = 0;
  const profileSlot = (localSlot: number): number => {
    const descriptor = bindingSet.bankDescriptors[localSlot];
    const slot = descriptor && physicalProfile.slots.get(descriptor.segment);
    if (slot === undefined || physicalProfile.banks[slot]?.view !== bindingSet.textureBanks[localSlot]) {
      throw new RangeError("Uber coverage bank profile does not contain its complete source route");
    }
    bankMask |= 1 << slot;
    return slot;
  };

  let flags = 0;
  let refLow = 0;
  let refHigh = 0;
  let samplerClass = 0;
  let offX = 0;
  let offY = 0;
  let scX = 1;
  let scY = 1;
  let rotCos = 1;
  let rotSin = 0;
  let logicalW = 1;
  let logicalH = 1;
  const revisions: (string | number)[] = ["uber-coverage-v1", bindingSet.id, bindingSet.generation];

  if (baseSample) {
    const texture = baseSample.texture;
    const pub = source.texturePublications.get(texture);
    const coverage = pub?.coverage;
    if (pub?.virtual && !coverage) {
      throw new RangeError("Coverage graph requires resident color/UV dependency; recook residentRoles");
    }
    if (
      texture.image_source?.directory.planes.some((plane) => plane.target.startsWith("bc")) &&
      coverage === undefined
    ) {
      throw new RangeError("MASK coverage cannot substitute BC alpha for its exact R8 plane");
    }
    const mipRange = source.textureMipRanges.get(texture);
    const info = samplerInfoFromSample(baseSample, mipRange, pub, 8);
    const samplerIdx = samplerIndexByKey.get(info.key) ?? 0;
    const metadata = texture.image_source?.directory;
    logicalW = metadata?.width ?? 1;
    logicalH = metadata?.height ?? 1;
    samplerClass = info.samplerClass;
    offX = Math.fround(baseSample.offset[0]!);
    offY = Math.fround(baseSample.offset[1]!);
    scX = Math.fround(baseSample.scale[0]!);
    scY = Math.fround(baseSample.scale[1]!);
    rotCos = Math.fround(Math.cos(baseSample.rotation));
    rotSin = Math.fround(Math.sin(baseSample.rotation));
    const isIdentityUv =
      offX === 0 && offY === 0 && scX === 1 && scY === 1 && rotCos === 1 && rotSin === 0;
    const uvSet = Math.min(2, baseSample.uvSet);
    if (coverage) {
      const covSlot = bindingSet.bankDescriptors.findIndex((d) => d.segment === coverage.segment);
      if (covSlot < 0) {
        throw new Error("Uber exact coverage plane missing from material tuple");
      }
      const alphaRef = encodeGpuTextureRef(profileSlot(covSlot), Math.max(1, coverage.layer));
      refLow = alphaRef & 0xffff;
      refHigh = alphaRef >>> 16;
      // mode = 1 (read .r from exact R8 plane)
      flags = 1 | ((uvSet & 3) << 2) | ((samplerIdx & 15) << 4) | (isIdentityUv ? 1 << 8 : 0);
    } else {
      const sourceRef = source.textureRoutingRefs.get(texture) ?? GPU_TEXTURE_REF_INVALID;
      const decoded = decodeGpuTextureRef(sourceRef);
      if (decoded) {
        const ref = encodeGpuTextureRef(profileSlot(decoded.bankClass), decoded.layer, decoded.routing);
        refLow = ref & 0xffff;
        refHigh = ref >>> 16;
        // mode = 2 (read .a from resident RGBA plane with routing)
        flags = 2 | ((uvSet & 3) << 2) | ((samplerIdx & 15) << 4) | (isIdentityUv ? 1 << 8 : 0);
      }
    }
    revisions.push(
      flags,
      refLow,
      refHigh,
      samplerClass,
      pub?.slot ?? 0,
      pub?.generation ?? 0,
      pub?.currentRevision ?? pub?.revision ?? 0,
    );
  }
  constants.push(flags, refLow, refHigh, samplerClass, offX, offY, scX, scY, rotCos, rotSin, logicalW, logicalH);

  const uvCount = sceneProfile.uvCount;
  const uvRange = Object.freeze({ low: -Infinity, high: Infinity });
  const inputsList: CompiledAppearanceInput[] = [
    { name: "uv0", width: 2, domain: "surface", range: uvRange },
    ...(uvCount >= 2 ? [{ name: "uv1", width: 2, domain: "surface" as const, range: uvRange }] : []),
    ...(uvCount >= 3 ? [{ name: "uv2", width: 2, domain: "surface" as const, range: uvRange }] : []),
  ];
  const inputPointCounts = Array<number>(uvCount).fill(3);

  const dispatchFn = emitUberResidentSampleWgsl(
    "uber_cov",
    "uber_cov_sample_full",
    bankVars.map((varName, index) => ({ index, varName })),
    samplerVars.map((varName, index) => ({ index, varName })),
    sceneProfile.hasPartialMip,
  );

  const uvSelectExpr =
    uvCount === 1
      ? `  let uv_c = inputs.center[0u].xy;
  let uv_dx = inputs.x[0u].xy - uv_c;
  let uv_dy = inputs.y[0u].xy - uv_c;`
      : uvCount === 2
        ? `  let uv_idx = (flags >> 2u) & 3u;
  let uv_c = select(inputs.center[0u].xy, inputs.center[1u].xy, uv_idx == 1u);
  let uv_dx = select(inputs.x[0u].xy, inputs.x[1u].xy, uv_idx == 1u) - uv_c;
  let uv_dy = select(inputs.y[0u].xy, inputs.y[1u].xy, uv_idx == 1u) - uv_c;`
        : `  let uv_idx = (flags >> 2u) & 3u;
  let uv_c = select(select(inputs.center[0u].xy, inputs.center[1u].xy, uv_idx == 1u), inputs.center[2u].xy, uv_idx >= 2u);
  let uv_dx = select(select(inputs.x[0u].xy, inputs.x[1u].xy, uv_idx == 1u), inputs.x[2u].xy, uv_idx >= 2u) - uv_c;
  let uv_dy = select(select(inputs.y[0u].xy, inputs.y[1u].xy, uv_idx == 1u), inputs.y[2u].xy, uv_idx >= 2u) - uv_c;`;

  const shader = `${declarations.join("\n")}
${GPU_TEXTURE_REF_WGSL}
const EENGINE_MATERIAL_SAMPLER_ADDRESS_MASK: u32 = ${S.AddressMask}u;
const EENGINE_MATERIAL_SAMPLER_LINEAR: u32 = ${S.LinearBit}u;
const EENGINE_MATERIAL_SAMPLER_MIP_MASK: u32 = ${S.MipMask}u;
const EENGINE_MATERIAL_SAMPLER_MIP_SHIFT: u32 = ${S.MipShift}u;
const EENGINE_MATERIAL_SAMPLER_FULL_MIP_CODE: u32 = ${S.FullMipCode}u;
${dispatchFn}
fn native_material_rotate(value: vec2f, rotation: vec2f) -> vec2f {
  return vec2f(rotation.x * value.x - rotation.y * value.y, rotation.y * value.x + rotation.x * value.y);
}
struct NativeMaterialInputs {
  center: array<vec4f, ${inputsList.length}>,
  x: array<vec4f, ${inputsList.length}>,
  y: array<vec4f, ${inputsList.length}>,
}
fn native_material_evaluate(material_base: u32, inputs: NativeMaterialInputs) -> array<f32, 1> {
  let alpha_factor = native_material_constant(material_base, 0u);
  let flags = u32(native_material_constant(material_base, 1u));
  let mode = flags & 3u;
  if (mode == 0u) {
    return array<f32, 1>(alpha_factor);
  }
  let reference = u32(native_material_constant(material_base, 2u)) |
    (u32(native_material_constant(material_base, 3u)) << 16u);
  if (reference == EENGINE_TEXTURE_REF_INVALID) {
    return array<f32, 1>(alpha_factor);
  }
${uvSelectExpr}
  var uv = uv_c;
  var dx = uv_dx;
  var dy = uv_dy;
  if ((flags & 256u) == 0u) {
    let off = vec2f(native_material_constant(material_base, 5u), native_material_constant(material_base, 6u));
    let sc = vec2f(native_material_constant(material_base, 7u), native_material_constant(material_base, 8u));
    let rot = vec2f(native_material_constant(material_base, 9u), native_material_constant(material_base, 10u));
    uv = off + native_material_rotate(uv_c * sc, rot);
    dx = native_material_rotate(uv_dx * sc, rot);
    dy = native_material_rotate(uv_dy * sc, rot);
  }
  let sampler_class = u32(native_material_constant(material_base, 4u));
  let sampled = uber_cov_sample_full(reference, (flags >> 4u) & 15u, sampler_class, uv, dx, dy);
  let tex_alpha = select(eengine_texture_ref_apply_routing(reference, sampled).a, sampled.r, mode == 1u);
  return array<f32, 1>(alpha_factor * tex_alpha);
}
`;

  const program: NativeMaterialProgram = Object.freeze({
    virtualTextures: false,
    virtualTextureScreenPriority: false,
    source: shader,
    key: JSON.stringify(["uber-coverage-v1", shader, layoutEntries]),
    constants: Object.freeze(constants),
    parameterSlots,
    outputs: Object.freeze({ alpha: Object.freeze([0]) }),
    outputCount: 1,
    inputCount: inputsList.length,
    inputPointCounts: Object.freeze(inputPointCounts),
    inputs: Object.freeze(inputsList),
    textureQueries: Object.freeze([1]),
    productQueries: Object.freeze([]),
    sampleTransformSlots: Object.freeze([5]),
    dependencies: Object.freeze([]),
    frequencies: Object.freeze([]),
    resourceRevision: nativeMaterialRevision(revisions),
  });
  return Object.freeze({
    program,
    group,
    layoutEntries: Object.freeze(layoutEntries),
    entries: Object.freeze(entries),
    bankMask,
    productTextureCount: 0,
    routeConstantBytes: (constants.length - 1) * 4,
  });
}
