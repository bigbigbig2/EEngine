import type { StandardMaterial } from "./StandardMaterial.js";
import { ChangeSignal } from "../core/Signal.js";

export type AppearanceDynamicValue = readonly [number, number?, number?, number?];

/** Frame inputs are numeric data. Mutation does not change program topology,
 * allocate GPU resources or require Scene resync. */
export class AppearanceRuntimeInputs {
  readonly onChanged = new ChangeSignal();
  private readonly values = new Map<string, Float32Array>();
  private readonly versions = new Map<string, number>();
  set(name: string, value: AppearanceDynamicValue): void {
    if (
      !name ||
      value.length > 4 ||
      !value.every((v) => v !== undefined && Number.isFinite(Math.fround(v)))
    ) {
      throw new RangeError("Appearance dynamic input must be a named finite vector");
    }
    const previous = this.values.get(name);
    const next = Float32Array.from(value as readonly number[]);
    if (previous?.length === next.length && previous.every((v, i) => Object.is(v, next[i]))) return;
    this.values.set(name, next);
    this.versions.set(name, (this.versions.get(name) ?? 0) + 1);
    this.onChanged.send1(this);
  }
  get(name: string): Float32Array | undefined {
    // Edits go through set(), which validates and publishes the revision.
    // Returning owned mutable storage would silently bypass that boundary.
    return this.values.get(name)?.slice();
  }
  version(name: string): number {
    return this.versions.get(name) ?? 0;
  }
  copy(other: AppearanceRuntimeInputs): void {
    if (other === this) {
      return;
    }
    this.values.clear();
    this.versions.clear();
    for (const [name, value] of other.values) this.values.set(name, value.slice());
    for (const [name, version] of other.versions) this.versions.set(name, version);
    this.onChanged.send1(this);
  }
}

/** Named Standard parameters match StandardAppearanceGraph's authoritative
 * publication names. Values are read once at the frame boundary. */
export function standardAppearanceParameters(material: StandardMaterial): ReadonlyMap<string, number> {
  const p = new Map<string, number>();
  // An explicit graph owns its authored parameter defaults, including names
  // also used by Standard. Material Product restores such graphs independently
  // of Standard fields; applying those fields would overwrite saved parameters.
  // appearance_inputs remains the explicit runtime override for either graph.
  if (material.appearance_definition?.graph) {
    return p;
  }
  [material.diffuse_color.r, material.diffuse_color.g, material.diffuse_color.b].forEach((v, i) =>
    p.set(`base color ${i}`, v),
  );
  [material.emissive_factor.r, material.emissive_factor.g, material.emissive_factor.b].forEach((v, i) =>
    p.set(`emissive ${i}`, v),
  );
  [
    material.specular_color_factor.r,
    material.specular_color_factor.g,
    material.specular_color_factor.b,
  ].forEach((v, i) => p.set(`specular color ${i}`, v));
  [
    material.translucency_color.r,
    material.translucency_color.g,
    material.translucency_color.b,
  ].forEach((v, i) => p.set(`translucency color ${i}`, v));
  [material.f82_tint.r, material.f82_tint.g, material.f82_tint.b].forEach((v, i) =>
    p.set(`f82 tint ${i}`, v),
  );
  [material.coat_tint.r, material.coat_tint.g, material.coat_tint.b].forEach((v, i) =>
    p.set(`coat tint ${i}`, v),
  );
  [material.fuzz_color.r, material.fuzz_color.g, material.fuzz_color.b].forEach((v, i) =>
    p.set(`fuzz color ${i}`, v),
  );
  for (const [name, value] of [
    ["alpha", material.diffuse_color.a],
    ["metallic", material.metallic_factor],
    ["roughness", material.roughness_factor],
    ["occlusion strength", material.ambient_factors.a],
    ["normal scale", material.normal_scale],
    ["coatNormal scale", material.clearcoat_normal_scale],
    ["IOR", material.ior_factor],
    ["specular weight", material.specular_factor],
    ["coat weight", material.clearcoat_factor],
    ["coat roughness", material.clearcoat_roughness_factor],
    ["coat IOR", material.coat_ior_factor],
    ["coat darkening", material.coat_darkening_factor],
    ["diffuse roughness", material.diffuse_roughness_factor],
    ["thin film weight", material.thin_film_weight],
    ["thin film thickness nm", material.thin_film_thickness_nm],
    ["thin film IOR", material.thin_film_ior],
    ["fuzz weight", material.fuzz_weight],
    ["fuzz roughness", material.fuzz_roughness],
    ["anisotropy strength", material.anisotropy_strength],
    ["anisotropy rotation", material.anisotropy_rotation],
    ["translucency weight", material.translucency_weight],
    ["subsurface power", material.subsurface_power],
    ["subsurface thickness", material.subsurface_thickness],
  ] as const)
    p.set(name, value);
  return p;
}
