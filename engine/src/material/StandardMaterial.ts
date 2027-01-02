/**
 * StandardMaterial：定义材质参数、着色模型或材质资源绑定。
 */

import { Color } from "../core/Color.js";
import { hashFloat, hashMix, hashOptional } from "../core/hashMix.js";
import { Material } from "./Material.js";
import { LinearModifier } from "./LinearModifier.js";
import type { Texture } from "../texture/Texture.js";
import type { SparseOpacityMicromapN3 } from "../geometry/SparseOpacityMicromap.js";
import type { AppearanceMaterialDefinition } from "./AppearanceMaterialDefinition.js";
import { AppearanceRuntimeInputs } from "./AppearanceRuntimeInputs.js";
import { ChangeSignal } from "../core/Signal.js";
import { materialCoverageMode } from "./CanonicalMaterial.js";
import { notifyNativeMaterialValue } from "./NativeMaterialMutation.js";

function refOrDeepEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  const eq = (a as { equals?: (o: unknown) => boolean }).equals;
  if (typeof eq === "function") return eq.call(a, b);
  return false;
}

export type TransparencyOrder = "separate" | "oit";

export class StandardMaterial extends Material {
  declare readonly isStandardMaterial: boolean;
  /** Immutable graph/products; source publication observes replacements. No GPU ownership. */
  appearance_definition: AppearanceMaterialDefinition | undefined;
  /** Numeric frame inputs; GPU publication owns upload/versioning. */
  readonly appearance_inputs = new AppearanceRuntimeInputs();

  texture_albedo: Texture | undefined = undefined;
  diffuse_color = new Color(1, 1, 1, 1);
  alpha_cutoff = 0.5;
  /** Routing order for BLEND materials: "separate" (default Post-TSR single-pass) or "oit" (on-demand Layered OIT). */
  transparency_order: TransparencyOrder = "separate";
  alpha_method: "threshold" | "hashed" = "threshold";
  alpha_hash_scale = 0.3;
  /** Alpha-only mip ceiling for authored foliage; 32 keeps the full chain.
   * Publication rebuilds cached sampling bindings; no per-frame allocation. */
  alpha_hash_max_lod = 32;
  alpha_hash_domain: [number, number, number, number] = [0, 0, 0, 1];
  /** Optional baked Card G.5 / H2 sparse-indexed N=3 SW-OMM for AlphaTested foliage (`0 B` when undefined). */
  opacity_micromap: SparseOpacityMicromapN3 | undefined = undefined;
  base_color_uv_set = 0;
  base_color_uv_offset: [number, number] = [0, 0];
  base_color_uv_scale: [number, number] = [1, 1];
  base_color_uv_rotation = 0;
  texture_normal: Texture | undefined = undefined;
  normal_uv_set = 0;
  normal_uv_offset: [number, number] = [0, 0];
  normal_uv_scale: [number, number] = [1, 1];
  normal_uv_rotation = 0;
  normal_scale = 1;
  texture_orm: Texture | undefined = undefined;
  orm_uv_set = 0;
  orm_uv_offset: [number, number] = [0, 0];
  orm_uv_scale: [number, number] = [1, 1];
  orm_uv_rotation = 0;
  texture_occlusion: Texture | undefined = undefined;
  occlusion_uv_set = 0;
  occlusion_uv_offset: [number, number] = [0, 0];
  occlusion_uv_scale: [number, number] = [1, 1];
  occlusion_uv_rotation = 0;
  texture_emissive: Texture | undefined = undefined;
  emissive_uv_set = 0;
  emissive_uv_offset: [number, number] = [0, 0];
  emissive_uv_scale: [number, number] = [1, 1];
  emissive_uv_rotation = 0;
  is_unlit = false;
  /** Whether W7 dynamic surface wetness, puddles, and snow apply to this material (default true). */
  weather_response = true;
  roughness_factor = 1;
  metallic_factor = 0;
  transmission_factor = 0;

  /** Matches `materialCoverageMode(this) === "transparent"` so alpha-blended & transmissive casters enter shadow-tint bounds. */
  override get transparent(): boolean {
    return materialCoverageMode(this) === "transparent";
  }
  ior_factor = 1.5;
  /** glTF KHR_materials_volume / Card G.5 general optical Beer-Lambert absorption color (linear RGB in [0, 1]). */
  attenuation_color = new Color(1, 1, 1);
  /** Distance in meters at which white light reaches `attenuation_color` (`Infinity` or `<= 0` => zero absorption). */
  attenuation_distance = Infinity;
  /** Non-negative volume thickness hint in meters (glTF KHR_materials_volume; 0 = thin-walled). */
  thickness_factor = 0;
  /** glTF KHR_materials_dispersion (20 / V_d in [0, 2]; 0 = achromatic). */
  dispersion_factor = 0;
  /** glTF KHR_materials_specular, kept independent of metallic/roughness. */
  specular_factor = 1;
  specular_color_factor = new Color(1, 1, 1);
  texture_specular: Texture | undefined = undefined;
  texture_specular_color: Texture | undefined = undefined;
  specular_uv_set = 0;
  specular_uv_offset: [number, number] = [0, 0];
  specular_uv_scale: [number, number] = [1, 1];
  specular_uv_rotation = 0;
  specular_color_uv_set = 0;
  specular_color_uv_offset: [number, number] = [0, 0];
  specular_color_uv_scale: [number, number] = [1, 1];
  specular_color_uv_rotation = 0;
  /** glTF KHR_materials_clearcoat; a nonzero factor selects Coated. */
  clearcoat_factor = 0;
  clearcoat_roughness_factor = 0;
  clearcoat_normal_scale = 1;
  /** OpenPBR 1.1 clearcoat tint RGB in [0, 1] (default white = untinted). */
  coat_tint = new Color(1, 1, 1);
  /** OpenPBR 1.1 clearcoat IOR in [1.0, 2.5] (default 1.5). */
  coat_ior_factor = 1.5;
  /** OpenPBR 1.1 clearcoat TIR inter-reflection darkening weight in [0, 1] (default 0.0 matches glTF KHR_materials_clearcoat & Cycles Principled v2; set > 0 for OpenPBR TIR darkening). */
  coat_darkening_factor = 0.0;
  /** OpenPBR 1.1 EON rough diffuse roughness in [0, 1] (0 = Lambert, 1 = full Oren-Nayar). */
  diffuse_roughness_factor = 0;
  /** OpenPBR 1.1 conductor F82 grazing edge tint in [0, 1] (default white = standard Schlick). */
  f82_tint = new Color(1, 1, 1);
  /** OpenPBR 1.1 / KHR_materials_iridescence thin-film interference weight in [0, 1]. */
  thin_film_weight = 0;
  /** Thin-film thickness in nanometers [0, 1200]. */
  thin_film_thickness_nm = 0;
  /** Thin-film refractive index in [1.0, 2.5] (default 1.3). */
  thin_film_ior = 1.3;
  /** OpenPBR 1.1 / KHR_materials_sheen microfiber fuzz weight in [0, 1]. */
  fuzz_weight = 0;
  /** OpenPBR 1.1 / KHR_materials_sheen microfiber roughness in [0, 1]. */
  fuzz_roughness = 0.5;
  /** OpenPBR 1.1 / KHR_materials_sheen microfiber tint RGB in [0, 1]. */
  fuzz_color = new Color(1, 1, 1);
  /** OpenPBR 1.1 / KHR_materials_anisotropy strength in [0, 1]. */
  anisotropy_strength = 0;
  /** OpenPBR 1.1 / KHR_materials_anisotropy tangent rotation in radians [0, 2*pi). */
  anisotropy_rotation = 0;
  texture_clearcoat: Texture | undefined = undefined;
  texture_clearcoat_roughness: Texture | undefined = undefined;
  texture_clearcoat_normal: Texture | undefined = undefined;
  clearcoat_uv_set = 0;
  clearcoat_uv_offset: [number, number] = [0, 0];
  clearcoat_uv_scale: [number, number] = [1, 1];
  clearcoat_uv_rotation = 0;
  clearcoat_roughness_uv_set = 0;
  clearcoat_roughness_uv_offset: [number, number] = [0, 0];
  clearcoat_roughness_uv_scale: [number, number] = [1, 1];
  clearcoat_roughness_uv_rotation = 0;
  clearcoat_normal_uv_set = 0;
  clearcoat_normal_uv_offset: [number, number] = [0, 0];
  clearcoat_normal_uv_scale: [number, number] = [1, 1];
  clearcoat_normal_uv_rotation = 0;
  emissive_factor = new Color(0, 0, 0);
  /** Thin diffuse transmission used by the explicit foliage profile. */
  translucency_color = new Color(0, 0, 0);
  translucency_weight = 0;
  /** Filament subsurface forward-scattering exponent (higher = tighter backlit lobe). */
  subsurface_power = 12;
  /** Filament subsurface thickness in [0, 1] (0 = thin translucent leaf, 1 = opaque). */
  subsurface_thickness = 0.35;
  /** Primary trunk/branch wind sway strength in [0, 4] (0 disables wind animation). */
  wind_strength = 0;
  /** Secondary twig/leaf high-frequency wind flutter amplitude in [0, 4]. */
  wind_flutter = 0;
  /** When true, RGBA8 vertex colors encode (R=trunk, G=flutter, B=phase, A=canopyAO) instead of albedo tint. */
  wind_vertex_color_weights = false;
  ambient_factors = new LinearModifier(1, 1);

  /** Numeric/raster mutations; source publication separately captures topology. */
  readonly onChanged = new ChangeSignal();
  readonly onStructureChanged = new ChangeSignal();

  constructor() {
    super();
    let coverage = materialCoverageMode(this);
    let windAnimated = isMaterialWindAnimated(this);
    const onValueChanged=(opticalValueOnly:boolean)=>{
      notifyNativeMaterialValue(this,opticalValueOnly,()=>this.onChanged.send1(this));
      const next = materialCoverageMode(this);
      const nextWind = isMaterialWindAnimated(this);
      if (next !== coverage || nextWind !== windAnimated) {
        coverage = next;
        windAnimated = nextWind;
        this.onStructureChanged.send1(this);
      }
    };
    const changed=()=>onValueChanged(false);
    const opticalChanged=()=>onValueChanged(true);
    // Install once on authored fields, preserving direct assignment semantics.
    // Stable rendering observes this signal, never a full numeric snapshot.
    const resources = new Set([
      "alpha_method",
      "clearcoat_factor",
      "coat_ior_factor",
      "coat_darkening_factor",
      "diffuse_roughness_factor",
      "thin_film_weight",
      "fuzz_weight",
      "anisotropy_strength",
      "appearance_definition",
      "draw_side",
      "draw_mode",
      "transparency_mode",
      "transparency_order",
      "is_unlit",
      "wind_strength",
      "wind_flutter",
      "wind_vertex_color_weights",
      "weather_response"
    ]);
    const observeArray = (input: unknown): unknown =>
      Array.isArray(input)
        ? new Proxy([...input], {
            set: (target, key, value) => {
              if (Reflect.get(target, key) === value) return true;
              const result = Reflect.set(target, key, value);
              changed();
              this.onStructureChanged.send1(this);
              return result;
            }
          })
        : input;
    for (const key of Object.keys(this) as (keyof this)[]) {
      // Identity and labels have no rendering dependency. Do not turn inherited
      // private identity fields into authored, writable material properties.
      if (
        String(key) === "_id" ||
        key === "name" ||
        key === "onChanged" ||
        key === "onStructureChanged" ||
        key === "appearance_inputs"
      )
        continue;
      let value = observeArray(this[key]) as this[typeof key];
      const signal = (entry: typeof value): ChangeSignal | undefined =>
        entry instanceof Color || entry instanceof LinearModifier ? entry.onChanged : undefined;
      // These authored values are consumed only by the optical lighting record,
      // not the Native appearance parameters, route selection, or geometry.
      const notify=key==="attenuation_color"||key==="attenuation_distance"?opticalChanged:changed;
      signal(value)?.add(notify);
      Object.defineProperty(this, key, {
        enumerable: true,
        configurable: false,
        get: () => value,
        set: (next: typeof value) => {
          if (!Object.is(next, value)) {
            signal(value)?.remove(notify);
            value = observeArray(next) as this[typeof key];
            signal(value)?.add(notify);
            notify();
            if (
              resources.has(String(key)) ||
              String(key).startsWith("texture_") ||
              String(key).includes("_uv_")
            ) {
              this.onStructureChanged.send1(this);
            }
          }
        }
      });
    }
    this.appearance_inputs.onChanged.add(changed);
  }

  /** CamelCase alias for `weather_response` (set false to exempt glass/props from W7 wet/snow). */
  get weatherResponse(): boolean {
    return this.weather_response;
  }

  set weatherResponse(value: boolean) {
    this.weather_response = Boolean(value);
  }

  override get textures(): Texture[] {
    const textures = this.is_unlit
      ? [this.texture_albedo]
      : [
          this.texture_albedo,
          this.texture_normal,
          this.texture_orm,
          this.texture_emissive,
          this.texture_occlusion,
          this.texture_specular,
          this.texture_specular_color,
          this.texture_clearcoat,
          this.texture_clearcoat_roughness,
          this.texture_clearcoat_normal
        ];
    return [
      ...new Set([
        ...textures.filter((e): e is Texture => e !== undefined),
        ...(this.appearance_definition?.graph?.nodes.flatMap((node) =>
          node.kind === "texture" ? [node.binding.texture] : []
        ) ?? [])
      ])
    ];
  }

  override hash(): number {
    return hashMix(
      super.hash(),
      hashOptional(this.appearance_definition),
      this.diffuse_color.hash(),
      hashFloat(this.roughness_factor),
      hashFloat(this.metallic_factor),
      hashFloat(this.transmission_factor),
      this.attenuation_color.hash(),
      hashFloat(Number.isFinite(this.attenuation_distance) ? this.attenuation_distance : -1),
      hashFloat(this.thickness_factor),
      hashFloat(this.dispersion_factor),
      this.weather_response ? 1 : 0,
      this.emissive_factor.hash(),
      this.translucency_color.hash(),
      hashFloat(this.translucency_weight),
      hashFloat(this.subsurface_power),
      hashFloat(this.subsurface_thickness),
      hashFloat(this.wind_strength),
      hashFloat(this.wind_flutter),
      this.wind_vertex_color_weights ? 1 : 0,
      this.ambient_factors.hash(),
      hashOptional(this.texture_albedo),
      hashOptional(this.texture_normal),
      hashFloat(this.normal_scale),
      hashOptional(this.texture_orm),
      hashOptional(this.texture_occlusion),
      hashOptional(this.texture_emissive),
      this.is_unlit ? 1 : 0,
      this.transparency_order === "oit" ? 1 : 0,
      hashFloat(this.alpha_cutoff),
      this.alpha_method === "hashed" ? 1 : 0,
      hashFloat(this.alpha_hash_scale),
      hashFloat(this.alpha_hash_max_lod),
      ...this.alpha_hash_domain.map(hashFloat),
      this.base_color_uv_set,
      hashFloat(this.base_color_uv_offset[0]),
      hashFloat(this.base_color_uv_offset[1]),
      hashFloat(this.base_color_uv_scale[0]),
      hashFloat(this.base_color_uv_scale[1]),
      hashFloat(this.base_color_uv_rotation),
      this.normal_uv_set,
      hashFloat(this.normal_uv_offset[0]),
      hashFloat(this.normal_uv_offset[1]),
      hashFloat(this.normal_uv_scale[0]),
      hashFloat(this.normal_uv_scale[1]),
      hashFloat(this.normal_uv_rotation),
      this.orm_uv_set,
      hashFloat(this.orm_uv_offset[0]),
      hashFloat(this.orm_uv_offset[1]),
      hashFloat(this.orm_uv_scale[0]),
      hashFloat(this.orm_uv_scale[1]),
      hashFloat(this.orm_uv_rotation),
      this.occlusion_uv_set,
      hashFloat(this.occlusion_uv_offset[0]),
      hashFloat(this.occlusion_uv_offset[1]),
      hashFloat(this.occlusion_uv_scale[0]),
      hashFloat(this.occlusion_uv_scale[1]),
      hashFloat(this.occlusion_uv_rotation),
      this.emissive_uv_set,
      hashFloat(this.emissive_uv_offset[0]),
      hashFloat(this.emissive_uv_offset[1]),
      hashFloat(this.emissive_uv_scale[0]),
      hashFloat(this.emissive_uv_scale[1]),
      hashFloat(this.emissive_uv_rotation),
      hashFloat(this.ior_factor),
      hashFloat(this.specular_factor),
      this.specular_color_factor.hash(),
      hashOptional(this.texture_specular),
      hashOptional(this.texture_specular_color),
      hashFloat(this.clearcoat_factor),
      hashFloat(this.clearcoat_roughness_factor),
      hashFloat(this.clearcoat_normal_scale),
      this.coat_tint.hash(),
      hashFloat(this.coat_ior_factor),
      hashFloat(this.coat_darkening_factor),
      hashFloat(this.diffuse_roughness_factor),
      this.f82_tint.hash(),
      hashFloat(this.thin_film_weight),
      hashFloat(this.thin_film_thickness_nm),
      hashFloat(this.thin_film_ior),
      hashFloat(this.fuzz_weight),
      hashFloat(this.fuzz_roughness),
      this.fuzz_color.hash(),
      hashFloat(this.anisotropy_strength),
      hashFloat(this.anisotropy_rotation),
      this.opacity_micromap
        ? ((this.opacity_micromap.triangleCount ^ (this.opacity_micromap.mixedBlockCount << 12) ^ this.opacity_micromap.byteLength) >>> 0)
        : 0,
      hashOptional(this.texture_clearcoat),
      hashOptional(this.texture_clearcoat_roughness),
      hashOptional(this.texture_clearcoat_normal),
      ...EXTRA_UV_ROLES.flatMap((role) => [
        this[`${role}_uv_set`],
        hashFloat(this[`${role}_uv_offset`][0]),
        hashFloat(this[`${role}_uv_offset`][1]),
        hashFloat(this[`${role}_uv_scale`][0]),
        hashFloat(this[`${role}_uv_scale`][1]),
        hashFloat(this[`${role}_uv_rotation`])
      ])
    );
  }

  override equals(other: Material): boolean {
    if (other === this) return true;
    if (!super.equals(other)) return false;
    if (!(other instanceof StandardMaterial)) return false;
    return (
      this.appearance_definition === other.appearance_definition &&
      this.roughness_factor === other.roughness_factor &&
      this.metallic_factor === other.metallic_factor &&
      this.transmission_factor === other.transmission_factor &&
      this.ior_factor === other.ior_factor &&
      this.attenuation_color.equals(other.attenuation_color) &&
      this.attenuation_distance === other.attenuation_distance &&
      this.thickness_factor === other.thickness_factor &&
      this.dispersion_factor === other.dispersion_factor &&
      this.specular_factor === other.specular_factor &&
      this.specular_color_factor.equals(other.specular_color_factor) &&
      this.clearcoat_factor === other.clearcoat_factor &&
      this.clearcoat_roughness_factor === other.clearcoat_roughness_factor &&
      this.clearcoat_normal_scale === other.clearcoat_normal_scale &&
      EXTRA_UV_ROLES.every((role) => uvMappingEquals(this, other, role)) &&
      refOrDeepEquals(this.texture_specular, other.texture_specular) &&
      refOrDeepEquals(this.texture_specular_color, other.texture_specular_color) &&
      refOrDeepEquals(this.texture_clearcoat, other.texture_clearcoat) &&
      refOrDeepEquals(this.texture_clearcoat_roughness, other.texture_clearcoat_roughness) &&
      refOrDeepEquals(this.texture_clearcoat_normal, other.texture_clearcoat_normal) &&
      this.alpha_cutoff === other.alpha_cutoff &&
      this.transparency_order === other.transparency_order &&
      this.alpha_method === other.alpha_method &&
      this.alpha_hash_scale === other.alpha_hash_scale &&
      this.alpha_hash_max_lod === other.alpha_hash_max_lod &&
      this.alpha_hash_domain.every((value, i) => value === other.alpha_hash_domain[i]) &&
      this.base_color_uv_set === other.base_color_uv_set &&
      this.base_color_uv_offset[0] === other.base_color_uv_offset[0] &&
      this.base_color_uv_offset[1] === other.base_color_uv_offset[1] &&
      this.base_color_uv_scale[0] === other.base_color_uv_scale[0] &&
      this.base_color_uv_scale[1] === other.base_color_uv_scale[1] &&
      this.base_color_uv_rotation === other.base_color_uv_rotation &&
      uvMappingEquals(this, other, "normal") &&
      uvMappingEquals(this, other, "orm") &&
      uvMappingEquals(this, other, "occlusion") &&
      uvMappingEquals(this, other, "emissive") &&
      refOrDeepEquals(this.texture_albedo, other.texture_albedo) &&
      this.diffuse_color.equals(other.diffuse_color) &&
      refOrDeepEquals(this.texture_normal, other.texture_normal) &&
      this.normal_scale === other.normal_scale &&
      refOrDeepEquals(this.texture_orm, other.texture_orm) &&
      refOrDeepEquals(this.texture_occlusion, other.texture_occlusion) &&
      refOrDeepEquals(this.texture_emissive, other.texture_emissive) &&
      this.is_unlit === other.is_unlit &&
      this.weather_response === other.weather_response &&
      this.emissive_factor.equals(other.emissive_factor) &&
      this.coat_tint.equals(other.coat_tint) &&
      this.coat_ior_factor === other.coat_ior_factor &&
      this.coat_darkening_factor === other.coat_darkening_factor &&
      this.diffuse_roughness_factor === other.diffuse_roughness_factor &&
      this.f82_tint.equals(other.f82_tint) &&
      this.thin_film_weight === other.thin_film_weight &&
      this.thin_film_thickness_nm === other.thin_film_thickness_nm &&
      this.thin_film_ior === other.thin_film_ior &&
      this.fuzz_weight === other.fuzz_weight &&
      this.fuzz_roughness === other.fuzz_roughness &&
      this.fuzz_color.equals(other.fuzz_color) &&
      this.anisotropy_strength === other.anisotropy_strength &&
      this.anisotropy_rotation === other.anisotropy_rotation &&
      this.translucency_color.equals(other.translucency_color) &&
      this.translucency_weight === other.translucency_weight &&
      this.subsurface_power === other.subsurface_power &&
      this.subsurface_thickness === other.subsurface_thickness &&
      this.wind_strength === other.wind_strength &&
      this.wind_flutter === other.wind_flutter &&
      this.wind_vertex_color_weights === other.wind_vertex_color_weights &&
      this.ambient_factors.equals(other.ambient_factors)
    );
  }
}

export interface MaterialOpticalMedium {
  readonly ior: number;
  /** Derived Beer-Lambert absorption coefficient `sigma_a = -ln(max(c, 1e-4)) / d` in `1/m`. */
  readonly absorptionSigmaA: readonly [number, number, number];
  readonly attenuationColor: readonly [number, number, number];
  readonly attenuationDistance: number;
  readonly thicknessFactor: number;
  readonly dispersion: number;
}

/**
 * Computes physical Beer-Lambert absorption coefficient `sigma_a` (`m^-1`) from glTF `KHR_materials_volume`
 * `(attenuationColor, attenuationDistance)`. Zero primitive-radius hardcoding.
 */
export function computeBeerLambertSigmaA(
  attenuationColor: readonly [number, number, number],
  attenuationDistance: number
): readonly [number, number, number] {
  if (!Number.isFinite(attenuationDistance) || attenuationDistance <= 0) {
    return Object.freeze([0, 0, 0]);
  }
  const invD = 1 / Math.max(attenuationDistance, 1e-4);
  const channel = (c: number): number => {
    const clamped = Math.max(1e-4, Math.min(1, Number.isFinite(c) ? c : 1));
    return Math.max(0, -Math.log(clamped) * invD);
  };
  return Object.freeze([
    channel(attenuationColor[0]),
    channel(attenuationColor[1]),
    channel(attenuationColor[2])
  ]);
}

/** Extracts general optical `(ior, sigma_a)` medium parameters for software/RT transmission & colored shadows. */
export function materialOpticalMedium(
  material: Pick<StandardMaterial, "ior_factor" | "attenuation_color" | "attenuation_distance" | "thickness_factor"> & {
    readonly dispersion_factor?: number;
  }
): MaterialOpticalMedium {
  const ior = Number.isFinite(material.ior_factor) && material.ior_factor >= 1 ? material.ior_factor : 1.5;
  const attenuationColor: readonly [number, number, number] = Object.freeze([
    Math.max(0, Math.min(1, material.attenuation_color.r)),
    Math.max(0, Math.min(1, material.attenuation_color.g)),
    Math.max(0, Math.min(1, material.attenuation_color.b))
  ]);
  const attenuationDistance =
    material.attenuation_distance > 0 ? material.attenuation_distance : Infinity;
  const thicknessFactor =
    Number.isFinite(material.thickness_factor) && material.thickness_factor > 0 ? material.thickness_factor : 0;
  const dispersion =
    Number.isFinite(material.dispersion_factor) && (material.dispersion_factor ?? 0) > 0
      ? Math.min(2.0, material.dispersion_factor!)
      : 0;
  return Object.freeze({
    ior,
    absorptionSigmaA: computeBeerLambertSigmaA(attenuationColor, attenuationDistance),
    attenuationColor,
    attenuationDistance,
    thicknessFactor,
    dispersion
  });
}

export function isMaterialWindAnimated(
  material: Pick<StandardMaterial, "wind_strength" | "wind_flutter">
): boolean {
  return (
    (Number.isFinite(material.wind_strength) && material.wind_strength > 0) ||
    (Number.isFinite(material.wind_flutter) && material.wind_flutter > 0)
  );
}

const EXTRA_UV_ROLES = [
  "specular",
  "specular_color",
  "clearcoat",
  "clearcoat_roughness",
  "clearcoat_normal"
] as const;

function uvMappingEquals(
  left: StandardMaterial,
  right: StandardMaterial,
  role: "normal" | "orm" | "occlusion" | "emissive" | (typeof EXTRA_UV_ROLES)[number]
): boolean {
  return (
    left[`${role}_uv_set`] === right[`${role}_uv_set`] &&
    left[`${role}_uv_offset`][0] === right[`${role}_uv_offset`][0] &&
    left[`${role}_uv_offset`][1] === right[`${role}_uv_offset`][1] &&
    left[`${role}_uv_scale`][0] === right[`${role}_uv_scale`][0] &&
    left[`${role}_uv_scale`][1] === right[`${role}_uv_scale`][1] &&
    left[`${role}_uv_rotation`] === right[`${role}_uv_rotation`]
  );
}

Object.assign(StandardMaterial.prototype, { isStandardMaterial: true });
