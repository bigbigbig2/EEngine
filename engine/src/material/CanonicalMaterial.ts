import { validateAlphaHash } from "./AlphaHash.js";
import { TransparencyMode } from "./enums.js";
import {
  materialOpticalMedium,
  type MaterialOpticalMedium,
  type StandardMaterial
} from "./StandardMaterial.js";
import type { Texture } from "../texture/Texture.js";
import { TextureFilterType } from "../texture/TextureFilterType.js";
import { appearanceFieldEquals, compileAppearanceGraph } from "./AppearanceGraphCompiler.js";
import type { CompiledAppearanceGraph } from "./AppearanceGraphCompiler.js";
import { lowerStandardAppearanceGraph } from "./StandardAppearanceGraph.js";
import { AUTHORED_SOURCE_CLOSURE_OUTPUTS, appendAuthoredIndependentClosureSource } from "./InternalAuthoredSourceGraph.js";
import { appendAuthoredHeightSource, appendAuthoredDeltaGlassSource, AUTHORED_DELTA_GLASS_OUTPUT, AUTHORED_HEIGHT_OUTPUTS } from "./InternalAuthoredHeightMaterial.js";
import {
  resolveAppearanceMaterialProducts,
  type AppearanceProductResolution
} from "./AppearanceMaterialDefinition.js";

export const MATERIAL_CLOSURE_FAMILY = Object.freeze({
  Unlit: 0,
  Standard: 1,
  Coated: 2
} as const);

export const MATERIAL_FEATURE = Object.freeze({
  BaseTexture: 1 << 0,
  NormalTexture: 1 << 1,
  OrmTexture: 1 << 2,
  EmissiveTexture: 1 << 3,
  OcclusionTexture: 1 << 4,
  SpecularTexture: 1 << 5,
  SpecularColorTexture: 1 << 6,
  CoatTexture: 1 << 7,
  CoatRoughnessTexture: 1 << 8,
  CoatNormalTexture: 1 << 9
} as const);

export type MaterialTextureRole =
  | "base"
  | "normal"
  | "orm"
  | "emissive"
  | "occlusion"
  | "specular"
  | "specularColor"
  | "coat"
  | "coatRoughness"
  | "coatNormal";

export interface CanonicalTextureSample {
  readonly role: MaterialTextureRole;
  readonly texture: Texture;
  readonly colorDecode: "srgb-rgb" | "linear-rgb" | "linear-alpha";
  readonly uvSet: number;
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
  /** Equal source + UV + sampler is one logical sample; channel extraction remains role specific. */
  readonly equivalentSample: number;
}

export interface CanonicalMaterial {
  readonly appearance: CompiledAppearanceGraph;
  readonly appearanceResolution: AppearanceProductResolution;
  readonly family: 0 | 1 | 2;
  readonly coverage: "opaque" | "masked" | "transparent";
  readonly featureMask: number;
  readonly samples: readonly CanonicalTextureSample[];
  readonly ior: number;
  readonly transmission: number;
  readonly optical: MaterialOpticalMedium;
  readonly specularFactor: number;
  readonly specularColor: readonly [number, number, number];
  readonly coatFactor: number;
  readonly coatRoughness: number;
  readonly coatNormalScale: number;
}

interface CachedCanonicalMaterialEntry {
  readonly inputs: readonly unknown[];
  readonly canonical: CanonicalMaterial;
  readonly generation: number;
  readonly textures: readonly Readonly<{
    texture: Texture;
    generation: number;
    image: Texture["image"];
    source: Texture["image_source"];
    contentVersion: string | undefined;
  }>[];
}

const canonicalMaterialCache = new WeakMap<StandardMaterial, CachedCanonicalMaterialEntry>();
const coverageAddresses = ["clamp-to-edge", "repeat", "mirror-repeat"] as const;

/** The fixed Standard graph multiplies only base-texture alpha and the alpha
 * factor; vertex color is RGB. Constant alpha-one BLEND is exactly opaque.
 * This is a semantic reduction, not a threshold or a transparency substitute. */
export function materialCoverageMode(material: StandardMaterial): "opaque" | "masked" | "transparent" {
  if (material.transparency_mode === TransparencyMode.AlphaTested) {
    return "masked";
  }
  if (material.transmission_factor > 0) {
    return "transparent";
  }
  if (material.transparency_mode !== TransparencyMode.Transparent) {
    return "opaque";
  }
  return material.appearance_definition === undefined &&
    material.texture_albedo === undefined &&
    material.diffuse_color.a === 1
    ? "opaque"
    : "transparent";
}
const TEXTURE_INPUTS = [
  ["texture_albedo", "base_color"],
  ["texture_normal", "normal"],
  ["texture_orm", "orm"],
  ["texture_emissive", "emissive"],
  ["texture_occlusion", "occlusion"],
  ["texture_specular", "specular"],
  ["texture_specular_color", "specular_color"],
  ["texture_clearcoat", "clearcoat"],
  ["texture_clearcoat_roughness", "clearcoat_roughness"],
  ["texture_clearcoat_normal", "clearcoat_normal"]
] as const;

/** Publication-time snapshot of every mutable compiler dependency. A 32-bit
 * hash is not equality: legal parameter edits and NaNs can collide. */
function snapshotMaterialInputs(material: StandardMaterial): readonly unknown[] {
  const inputs: unknown[] = [
    material.appearance_definition,
    material.is_unlit,
    material.transparency_mode,
    material.transparency_order,
    material.ior_factor,
    material.transmission_factor,
    material.attenuation_color.r,
    material.attenuation_color.g,
    material.attenuation_color.b,
    material.attenuation_distance,
    material.thickness_factor,
    material.specular_factor,
    material.specular_color_factor.r,
    material.specular_color_factor.g,
    material.specular_color_factor.b,
    material.clearcoat_factor,
    material.clearcoat_roughness_factor,
    material.clearcoat_normal_scale,
    material.coat_tint.r,
    material.coat_tint.g,
    material.coat_tint.b,
    material.coat_ior_factor,
    material.coat_darkening_factor,
    material.diffuse_roughness_factor,
    material.f82_tint.r,
    material.f82_tint.g,
    material.f82_tint.b,
    material.thin_film_weight,
    material.thin_film_thickness_nm,
    material.thin_film_ior,
    material.fuzz_weight,
    material.fuzz_roughness,
    material.fuzz_color.r,
    material.fuzz_color.g,
    material.fuzz_color.b,
    material.anisotropy_strength,
    material.anisotropy_rotation,
    material.roughness_factor,
    material.metallic_factor,
    material.normal_scale,
    material.alpha_cutoff,
    material.alpha_method,
    material.alpha_hash_scale,
    material.alpha_hash_max_lod,
    ...material.alpha_hash_domain,
    material.diffuse_color.r,
    material.diffuse_color.g,
    material.diffuse_color.b,
    material.diffuse_color.a,
    material.emissive_factor.r,
    material.emissive_factor.g,
    material.emissive_factor.b,
    material.translucency_color.r,
    material.translucency_color.g,
    material.translucency_color.b,
    material.translucency_weight,
    material.subsurface_power,
    material.subsurface_thickness,
    material.wind_strength,
    material.wind_flutter,
    material.wind_vertex_color_weights,
    material.ambient_factors.a
  ];
  for (const [property, uv] of TEXTURE_INPUTS) {
    const texture = material[property];
    inputs.push(
      texture,
      texture?.image,
      texture?.image_source,
      texture?.appearance_content_version,
      texture?.flags,
      texture?.minFilter,
      texture?.magFilter,
      texture?.mipmapFilter,
      texture?.wrapS,
      texture?.wrapT,
      texture?.wrapR,
      texture?.dimensions,
      texture?.mipmapGenerationFilter,
      material[`${uv}_uv_set`],
      material[`${uv}_uv_offset`][0],
      material[`${uv}_uv_offset`][1],
      material[`${uv}_uv_scale`][0],
      material[`${uv}_uv_scale`][1],
      material[`${uv}_uv_rotation`]
    );
  }
  return inputs;
}

/** Publication-time lowering of the fixed Standard/Coated material graph. */
export function compileCanonicalMaterial(material: StandardMaterial): CanonicalMaterial {
  if (material.alpha_method !== "threshold" && material.alpha_method !== "hashed") {
    throw new Error("Unknown material coverage method");
  }
  const coverageProfile = material.texture_albedo?.image_source?.directory.coverageProfile;
  if (coverageProfile && (
    material.transparency_mode !== TransparencyMode.AlphaTested ||
    material.appearance_definition !== undefined ||
    (coverageProfile.method === "nvtt-bilinear-coverage-v1"
      ? material.alpha_method !== "threshold" ||
        coverageProfile.cutoff === undefined ||
        Math.fround(material.alpha_cutoff) !== Math.fround(coverageProfile.cutoff)
      : material.alpha_method !== "hashed" || material.texture_albedo!.image_source!.directory.colorEncoding !== "premultiplied-linear-v1") ||
    Math.fround(material.diffuse_color.a) !== Math.fround(coverageProfile.alphaFactor) ||
    coverageAddresses[material.texture_albedo!.wrapS] !== coverageProfile.addressU ||
    coverageAddresses[material.texture_albedo!.wrapT] !== coverageProfile.addressV ||
    material.texture_albedo!.minFilter !== TextureFilterType.Linear ||
    material.texture_albedo!.magFilter !== TextureFilterType.Linear ||
    material.texture_albedo!.mipmapFilter !== TextureFilterType.Linear
  )) {
    throw new Error("Material coverage differs from its cooked alpha profile; recook before publication");
  }
  if (material.alpha_method === "hashed") {
    validateAlphaHash({ scale: material.alpha_hash_scale, domain: material.alpha_hash_domain,
      maxLod: material.alpha_hash_max_lod });
    if (material.transparency_mode !== TransparencyMode.AlphaTested || !coverageProfile ||
        coverageProfile.method !== "mean-alpha-v1" || material.appearance_definition) {
      throw new Error("Hashed coverage requires the Standard mean-alpha product profile");
    }
  }
  const cached = canonicalMaterialCache.get(material);
  // Authored material fields, Color components and UV tuple edits notify the
  // existing material signal. Textures own sampler notifications separately;
  // immutable source/content-version fields are also checked explicitly.
  if (cached && cached.generation === material.onChanged.generation &&
      cached.textures.every((entry) => entry.generation === entry.texture.onChanged.generation &&
        entry.image === entry.texture.image && entry.source === entry.texture.image_source &&
        entry.contentVersion === entry.texture.appearance_content_version)) {
    return cached.canonical;
  }
  const inputs = snapshotMaterialInputs(material);
  if (
    cached !== undefined &&
    cached.inputs.length === inputs.length &&
    cached.inputs.every((value, index) => Object.is(value, inputs[index]))
  ) {
    storeCanonicalMaterial(material, inputs, cached.canonical);
    return cached.canonical;
  }
  const bounded = (value: number, label: string, min: number, max: number): number => {
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new RangeError(`Material '${material.name}' ${label} must be in [${min}, ${max}]`);
    }
    return value;
  };
  const ior = bounded(material.ior_factor, "ior", 1, Number.MAX_VALUE);
  const optical = materialOpticalMedium(material);
  const transmission = bounded(material.transmission_factor, "transmission factor", 0, 1);
  const specularFactor = bounded(material.specular_factor, "specular factor", 0, 1);
  const specularColor: [number, number, number] = [
    bounded(material.specular_color_factor.r, "specular red", 0, 1),
    bounded(material.specular_color_factor.g, "specular green", 0, 1),
    bounded(material.specular_color_factor.b, "specular blue", 0, 1)
  ];
  const coatFactor = bounded(material.clearcoat_factor, "clearcoat factor", 0, 1);
  const coatRoughness = bounded(material.clearcoat_roughness_factor, "clearcoat roughness", 0, 1);
  const coatNormalScale = bounded(
    material.clearcoat_normal_scale,
    "clearcoat normal scale",
    -Number.MAX_VALUE,
    Number.MAX_VALUE
  );
  if (
    material.is_unlit &&
    (coatFactor > 0 ||
      specularFactor !== 1 ||
      specularColor.some((value) => value !== 1) ||
      material.texture_specular !== undefined ||
      material.texture_specular_color !== undefined)
  ) {
    throw new RangeError(`Material '${material.name}' cannot combine unlit with a lit closure extension`);
  }
  let family: 0 | 1 | 2 = material.is_unlit
    ? MATERIAL_CLOSURE_FAMILY.Unlit
    : coatFactor > 0
      ? MATERIAL_CLOSURE_FAMILY.Coated
      : MATERIAL_CLOSURE_FAMILY.Standard;
  const coverage = materialCoverageMode(material);
  // A zero live coat parameter retains its texture dependencies for later
  // numeric edits. Unlit removes lighting-only leaves.
  const leaves: readonly [
    MaterialTextureRole,
    Texture | undefined,
    number,
    readonly [number, number],
    readonly [number, number],
    number,
    number
  ][] = [
    [
      "base",
      material.texture_albedo,
      material.base_color_uv_set,
      material.base_color_uv_offset,
      material.base_color_uv_scale,
      material.base_color_uv_rotation,
      MATERIAL_FEATURE.BaseTexture
    ],
    [
      "normal",
      material.is_unlit ? undefined : material.texture_normal,
      material.normal_uv_set,
      material.normal_uv_offset,
      material.normal_uv_scale,
      material.normal_uv_rotation,
      MATERIAL_FEATURE.NormalTexture
    ],
    [
      "orm",
      material.is_unlit ? undefined : material.texture_orm,
      material.orm_uv_set,
      material.orm_uv_offset,
      material.orm_uv_scale,
      material.orm_uv_rotation,
      MATERIAL_FEATURE.OrmTexture
    ],
    [
      "emissive",
      material.is_unlit ? undefined : material.texture_emissive,
      material.emissive_uv_set,
      material.emissive_uv_offset,
      material.emissive_uv_scale,
      material.emissive_uv_rotation,
      MATERIAL_FEATURE.EmissiveTexture
    ],
    [
      "occlusion",
      material.is_unlit ? undefined : material.texture_occlusion,
      material.occlusion_uv_set,
      material.occlusion_uv_offset,
      material.occlusion_uv_scale,
      material.occlusion_uv_rotation,
      MATERIAL_FEATURE.OcclusionTexture
    ],
    [
      "specular",
      material.is_unlit ? undefined : material.texture_specular,
      material.specular_uv_set,
      material.specular_uv_offset,
      material.specular_uv_scale,
      material.specular_uv_rotation,
      MATERIAL_FEATURE.SpecularTexture
    ],
    [
      "specularColor",
      material.is_unlit ? undefined : material.texture_specular_color,
      material.specular_color_uv_set,
      material.specular_color_uv_offset,
      material.specular_color_uv_scale,
      material.specular_color_uv_rotation,
      MATERIAL_FEATURE.SpecularColorTexture
    ],
    [
      "coat",
      material.texture_clearcoat,
      material.clearcoat_uv_set,
      material.clearcoat_uv_offset,
      material.clearcoat_uv_scale,
      material.clearcoat_uv_rotation,
      MATERIAL_FEATURE.CoatTexture
    ],
    [
      "coatRoughness",
      material.texture_clearcoat_roughness,
      material.clearcoat_roughness_uv_set,
      material.clearcoat_roughness_uv_offset,
      material.clearcoat_roughness_uv_scale,
      material.clearcoat_roughness_uv_rotation,
      MATERIAL_FEATURE.CoatRoughnessTexture
    ],
    [
      "coatNormal",
      material.texture_clearcoat_normal,
      material.clearcoat_normal_uv_set,
      material.clearcoat_normal_uv_offset,
      material.clearcoat_normal_uv_scale,
      material.clearcoat_normal_uv_rotation,
      MATERIAL_FEATURE.CoatNormalTexture
    ]
  ];
  const samples: CanonicalTextureSample[] = [];
  let featureMask = 0;
  for (const [role, texture, uvSet, offset, scale, rotation, flag] of leaves) {
    if (texture === undefined) continue;
    if (
      !Number.isInteger(uvSet) ||
      uvSet < 0 ||
      uvSet > 2 ||
      ![...offset, ...scale, rotation].every(Number.isFinite)
    ) {
      throw new RangeError(`Material '${material.name}' ${role} has an invalid UV mapping`);
    }
    featureMask |= flag;
    const colorDecode =
      role === "base" || role === "emissive" || role === "specularColor"
        ? "srgb-rgb"
        : role === "specular"
          ? "linear-alpha"
          : "linear-rgb";
    const equal = samples.findIndex(
      (prior) =>
        prior.texture === texture &&
        prior.uvSet === uvSet &&
        prior.offset[0] === offset[0] &&
        prior.offset[1] === offset[1] &&
        prior.scale[0] === scale[0] &&
        prior.scale[1] === scale[1] &&
        prior.rotation === rotation &&
        prior.colorDecode === colorDecode
    );
    samples.push(
      Object.freeze({
        role,
        texture,
        colorDecode,
        uvSet,
        offset: Object.freeze([...offset]) as readonly [number, number],
        scale: Object.freeze([...scale]) as readonly [number, number],
        rotation,
        equivalentSample: equal < 0 ? samples.length : samples[equal]!.equivalentSample
      })
    );
  }
  const definition = material.appearance_definition;
  const expected: Readonly<Record<string, number>> = material.is_unlit
    ? { baseColor: 3, alpha: 1 }
    : {
        baseColor: 3,
        alpha: 1,
        metallic: 1,
        roughness: 1,
        occlusion: 1,
        emissive: 3,
        normalTS: 3,
        ior: 1,
        specularWeight: 1,
        specularColor: 3,
        coatWeight: 1,
        coatRoughness: 1,
        coatNormalTS: 3
      };
  const graph = appendAuthoredDeltaGlassSource(appendAuthoredIndependentClosureSource(appendAuthoredHeightSource(definition?.graph ?? lowerStandardAppearanceGraph(material, samples), definition), definition),definition);
  for (const [name, width] of Object.entries(expected))
    if (graph.nodes[graph.outputs[name]!]?.width !== width) {
      throw new RangeError(`Appearance '${material.name}' requires ${name} width ${width}`);
    }
  // NativeSurface consumes these optional thin-diffuse outputs. Include them in
  // demand before DCE; otherwise the Standard foliage branch silently vanishes.
  // Custom graphs can omit them and retain the native zero-transmission default.
  const demanded = { ...expected };
  for (const name of [...AUTHORED_HEIGHT_OUTPUTS,AUTHORED_DELTA_GLASS_OUTPUT]) {
    if (graph.outputs[name] !== undefined) {
      if (graph.nodes[graph.outputs[name]!]?.width !== 1) throw new RangeError(`Invalid authored height ${name}`);
      demanded[name] = 1;
    }
  }
  if (!material.is_unlit) {
    for (const [name, width] of Object.entries({
      translucencyColor: 3,
      translucencyWeight: 1,
      subsurfacePower: 1,
      subsurfaceThickness: 1,
      // A custom Native graph may own the complete local amount of specular
      // transmission. StandardMaterial itself currently publishes the scalar.
      transmission: 1,
      diffuseRoughness: 1,
      f82Tint: 3,
      coatTint: 3,
      coatIor: 1,
      coatDarkening: 1,
      thinFilmWeight: 1,
      thinFilmThicknessNm: 1,
      thinFilmIor: 1,
      fuzzWeight: 1,
      fuzzRoughness: 1,
      fuzzColor: 3,
      anisotropyStrength: 1,
      anisotropyRotation: 1
    })) {
      if (graph.outputs[name] === undefined) {
        continue;
      }
      if (graph.nodes[graph.outputs[name]!]?.width !== width) {
        throw new RangeError(`Appearance '${material.name}' requires ${name} width ${width}`);
      }
      demanded[name] = width;
    }
  }
  for (const [name,width] of Object.entries(AUTHORED_SOURCE_CLOSURE_OUTPUTS)) {
    if (graph.outputs[name] === undefined) continue;
    if (graph.nodes[graph.outputs[name]!]?.width !== width) throw new RangeError("Invalid independent source closure output "+name);
    demanded[name] = width;
  }
  const source = compileAppearanceGraph(
    graph,
    Object.fromEntries(Object.entries(demanded).map(([name, width]) => [name, (1 << width) - 1]))
  );
  // A graph amount may vary at each hit, but the declared surface must be
  // routed through the actual optical domain from scene publication onward.
  // A provably constant-zero graph output needs no dielectric route. Do not
  // qualify mutable parameter defaults as a permanent zero declaration.
  if (source.outputs.transmission!==undefined &&
      (transmission<=0 || coverage!=="transparent") &&
      !appearanceFieldEquals(source,"transmission",[0])) {
    throw new RangeError(`Appearance '${material.name}' transmission requires a declared transmissive surface`);
  }
  for (const [name, width] of Object.entries(expected))
    if (source.outputs[name]?.length !== width) {
      throw new RangeError(`Appearance '${material.name}' requires ${name} width ${width}`);
    }
  if (definition?.graph != null && !material.is_unlit) {
    const coat = source.instructions[source.outputs.coatWeight![0]!]!;
    family =
      (coat.kind === "constant" || coat.kind === "parameter") && coat.value === 0
        ? MATERIAL_CLOSURE_FAMILY.Standard
        : MATERIAL_CLOSURE_FAMILY.Coated;
  }
  const appearanceResolution = resolveAppearanceMaterialProducts(source, definition?.products ?? []);
  const appearance = appearanceResolution.program;
  const canonical = Object.freeze({
    family,
    coverage,
    featureMask,
    samples: Object.freeze(samples),
    appearance,
    appearanceResolution,
    ior,
    transmission,
    optical,
    specularFactor,
    specularColor: Object.freeze(specularColor),
    coatFactor,
    coatRoughness,
    coatNormalScale
  });
  storeCanonicalMaterial(material, inputs, canonical);
  return canonical;
}

function storeCanonicalMaterial(material: StandardMaterial, inputs: readonly unknown[],
  canonical: CanonicalMaterial): void {
  canonicalMaterialCache.set(material, {
    inputs,
    canonical,
    generation: material.onChanged.generation,
    textures: TEXTURE_INPUTS.flatMap(([property]) => {
      const texture = material[property];
      return texture ? [{ texture, generation: texture.onChanged.generation,
        image: texture.image, source: texture.image_source,
        contentVersion: texture.appearance_content_version }] : [];
    })
  });
}
