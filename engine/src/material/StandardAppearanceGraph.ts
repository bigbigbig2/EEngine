import { AppearanceGraphBuilder, snapshotAppearanceTexture } from "./AppearanceGraph.js";
import type { AppearanceGraph, AppearanceRef } from "./AppearanceGraph.js";
import type { CanonicalTextureSample, MaterialTextureRole } from "./CanonicalMaterial.js";
import type { StandardMaterial } from "./StandardMaterial.js";

/**
 * Standard/glTF fields, before target basis construction and BRDF evaluation.
 * Base color × vertex color stays in authored evaluation order. Tangent normals
 * are unnormalized: normal scale changes XY, while signed Z remains significant.
 */
export function lowerStandardAppearanceGraph(
  material: StandardMaterial,
  samples: readonly CanonicalTextureSample[],
): AppearanceGraph {
  const g = new AppearanceGraphBuilder();
  const uv = new Map<number, AppearanceRef>();
  const leaves = new Map<MaterialTextureRole, AppearanceRef>();
  for (const sample of samples) {
    let coordinate = uv.get(sample.uvSet);
    if (coordinate === undefined) {
      coordinate = g.input(`uv${sample.uvSet}`, 2, "surface", undefined, `uv${sample.uvSet}`);
      uv.set(sample.uvSet, coordinate);
    }
    const binding = snapshotAppearanceTexture(
      sample.texture,
      sample.colorDecode,
      sample.offset,
      sample.scale,
      sample.rotation,
      undefined,
      sample.role === "normal" || sample.role === "coatNormal" ? [0.5, 0.5, 1, 1] : [1, 1, 1, 1],
    );
    leaves.set(sample.role, g.texture(binding, coordinate));
  }
  const one = g.constant(1),
    zero = g.constant(0);
  const leaf = (role: MaterialTextureRole, fallback: readonly number[] = [1, 1, 1, 1]): AppearanceRef =>
    leaves.get(role) ?? g.constant(fallback);
  const channel = (ref: AppearanceRef, index: number): AppearanceRef => g.swizzle(ref, [index]);
  const rgb = (ref: AppearanceRef): AppearanceRef => g.swizzle(ref, [0, 1, 2]);
  const multiply = (a: AppearanceRef, b: AppearanceRef): AppearanceRef => g.operation("multiply", a, b);
  const clamp = (a: AppearanceRef): AppearanceRef => g.operation("clamp", a, zero, one);
  const finite = (value: number, name: string): number => {
    if (!Number.isFinite(Math.fround(value)))
      throw new RangeError(`Material '${material.name}' ${name} must be finite f32`);
    return Math.fround(value);
  };
  const factor = (value: number, name: string): AppearanceRef => g.parameter(name, finite(value, name));
  const boundedFactor = (value: number, name: string): number =>
    Math.min(Math.max(finite(value, name), 0), 1);
  const scaleField = (scale: number, value: AppearanceRef, name: string): AppearanceRef => {
    const f = finite(scale, name);
    // Numeric edits are frame data, including zero -> nonzero. Texture absence
    // still folds; a currently zero live parameter must not erase its input.
    return multiply(g.parameter(name, f), value);
  };

  const base = leaf("base");
  const color = g.input("vertexColor", material.wind_vertex_color_weights ? 4 : 3, "geometry", { low: 0, high: 1 });
  const colorFactors = [material.diffuse_color.r, material.diffuse_color.g, material.diffuse_color.b];
  const baseChannels = colorFactors.map((value, index) => {
    const constant = finite(value, `base color ${index}`);
    const tinted = material.wind_vertex_color_weights
      ? g.parameter(`base color ${index}`, constant)
      : multiply(g.parameter(`base color ${index}`, constant), channel(color, index));
    return multiply(tinted, channel(base, index));
  });
  g.output("baseColor", g.combine(...baseChannels));
  g.output("alpha", scaleField(material.diffuse_color.a, channel(base, 3), "alpha"));
  if (material.is_unlit) return g.build();

  const orm = leaf("orm");
  g.output(
    "metallic",
    clamp(scaleField(boundedFactor(material.metallic_factor, "metallic"), channel(orm, 2), "metallic")),
  );
  g.output(
    "roughness",
    clamp(scaleField(boundedFactor(material.roughness_factor, "roughness"), channel(orm, 1), "roughness")),
  );
  const ao = leaves.has("occlusion") ? leaf("occlusion") : orm;
  const strength = boundedFactor(material.ambient_factors.a, "occlusion strength");
  const textureAo = g.operation(
    "mix",
    one,
    channel(ao, 0),
    g.parameter("occlusion strength", strength, { low: 0, high: 1 }),
  );
  g.output(
    "occlusion",
    material.wind_vertex_color_weights ? multiply(textureAo, channel(color, 3)) : textureAo,
  );
  g.output(
    "emissive",
    g.combine(
      ...[material.emissive_factor.r, material.emissive_factor.g, material.emissive_factor.b].map(
        (value, index) => scaleField(value, channel(leaf("emissive"), index), `emissive ${index}`),
      ),
    ),
  );
  // Thin diffuse transmission is a foliage-only profile. It inherits the
  // authored base color so a texel's tint and cutout stay coherent.
  g.output(
    "translucencyColor",
    g.combine(
      ...[material.translucency_color.r, material.translucency_color.g, material.translucency_color.b].map(
        (value, index) => multiply(g.parameter(`translucency color ${index}`, finite(value, `translucency color ${index}`)), baseChannels[index]!),
      ),
    ),
  );
  g.output(
    "translucencyWeight",
    g.parameter("translucency weight", boundedFactor(material.translucency_weight, "translucency weight"), { low: 0, high: 1 }),
  );
  g.output(
    "subsurfacePower",
    g.parameter(
      "subsurface power",
      Math.min(Math.max(finite(material.subsurface_power, "subsurface power"), 0.5), 64),
      { low: 0.5, high: 64 },
    ),
  );
  g.output(
    "subsurfaceThickness",
    g.parameter(
      "subsurface thickness",
      boundedFactor(material.subsurface_thickness, "subsurface thickness"),
      { low: 0, high: 1 },
    ),
  );
  const mappedNormal = (role: "normal" | "coatNormal", scale: number): AppearanceRef => {
    if (!leaves.has(role)) return g.constant([0, 0, 1]);
    const normal = rgb(leaf(role));
    const signed = g.operation("subtract", multiply(normal, g.constant(2)), one);
    const xy = multiply(g.swizzle(signed, [0, 1]), factor(scale, `${role} scale`));
    return g.combine(xy, channel(signed, 2));
  };
  g.output("normalTS", mappedNormal("normal", material.normal_scale));
  g.output("ior", factor(material.ior_factor, "IOR"));
  g.output(
    "specularWeight",
    scaleField(material.specular_factor, channel(leaf("specular"), 3), "specular weight"),
  );
  g.output(
    "specularColor",
    g.combine(
      ...[
        material.specular_color_factor.r,
        material.specular_color_factor.g,
        material.specular_color_factor.b,
      ].map((value, index) =>
        scaleField(value, channel(leaf("specularColor"), index), `specular color ${index}`),
      ),
    ),
  );
  g.output("coatWeight", scaleField(material.clearcoat_factor, channel(leaf("coat"), 0), "coat weight"));
  g.output(
    "coatRoughness",
    scaleField(material.clearcoat_roughness_factor, channel(leaf("coatRoughness"), 1), "coat roughness"),
  );
  g.output("coatNormalTS", mappedNormal("coatNormal", material.clearcoat_normal_scale));
  // OpenPBR 1.1 extended closure parameters (zero-cost defaults when inactive).
  g.output(
    "diffuseRoughness",
    g.parameter("diffuse roughness", boundedFactor(material.diffuse_roughness_factor, "diffuse roughness"), { low: 0, high: 1 }),
  );
  g.output(
    "f82Tint",
    g.combine(
      ...[material.f82_tint.r, material.f82_tint.g, material.f82_tint.b].map((value, index) =>
        g.parameter(`f82 tint ${index}`, boundedFactor(value, `f82 tint ${index}`), { low: 0, high: 1 }),
      ),
    ),
  );
  g.output(
    "coatTint",
    g.combine(
      ...[material.coat_tint.r, material.coat_tint.g, material.coat_tint.b].map((value, index) =>
        g.parameter(`coat tint ${index}`, boundedFactor(value, `coat tint ${index}`), { low: 0, high: 1 }),
      ),
    ),
  );
  g.output(
    "coatIor",
    g.parameter("coat IOR", Math.min(Math.max(finite(material.coat_ior_factor, "coat IOR"), 1.0), 2.5), { low: 1.0, high: 2.5 }),
  );
  g.output(
    "coatDarkening",
    g.parameter("coat darkening", boundedFactor(material.coat_darkening_factor, "coat darkening"), { low: 0, high: 1 }),
  );
  g.output(
    "thinFilmWeight",
    g.parameter("thin film weight", boundedFactor(material.thin_film_weight, "thin film weight"), { low: 0, high: 1 }),
  );
  g.output(
    "thinFilmThicknessNm",
    g.parameter(
      "thin film thickness nm",
      Math.min(Math.max(finite(material.thin_film_thickness_nm, "thin film thickness nm"), 0), 1200),
      { low: 0, high: 1200 },
    ),
  );
  g.output(
    "thinFilmIor",
    g.parameter("thin film IOR", Math.min(Math.max(finite(material.thin_film_ior, "thin film IOR"), 1.0), 2.5), { low: 1.0, high: 2.5 }),
  );
  g.output(
    "fuzzWeight",
    g.parameter("fuzz weight", boundedFactor(material.fuzz_weight, "fuzz weight"), { low: 0, high: 1 }),
  );
  g.output(
    "fuzzRoughness",
    g.parameter("fuzz roughness", boundedFactor(material.fuzz_roughness, "fuzz roughness"), { low: 0, high: 1 }),
  );
  g.output(
    "fuzzColor",
    g.combine(
      ...[material.fuzz_color.r, material.fuzz_color.g, material.fuzz_color.b].map((value, index) =>
        g.parameter(`fuzz color ${index}`, boundedFactor(value, `fuzz color ${index}`), { low: 0, high: 1 }),
      ),
    ),
  );
  g.output(
    "anisotropyStrength",
    g.parameter("anisotropy strength", boundedFactor(material.anisotropy_strength, "anisotropy strength"), { low: 0, high: 1 }),
  );
  g.output(
    "anisotropyRotation",
    g.parameter("anisotropy rotation", finite(material.anisotropy_rotation, "anisotropy rotation")),
  );
  return g.build();
}
