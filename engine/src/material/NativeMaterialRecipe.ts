import type { CompiledAppearanceGraph } from "./AppearanceGraphCompiler.js";
import { APPEARANCE_DEPENDENCY } from "./AppearanceGraphCompiler.js";

/** Compiler facts, not a screen-space shading-rate decision. Publication adds
 * raster class and actual binding residency; a consumer must still validate
 * visibility, footprint, lighting and history before sharing a sample. */
export interface NativeMaterialRecipe {
  readonly geometryNeeds: number;
  readonly gradientNeeds: number;
  readonly dependencyMask: number;
  readonly features: number;
  /** Exact neutral-normal proof for all admitted parameter values. */
  readonly normalIsGeometric: boolean;
  readonly coatNormalIsGeometric: boolean;
}

export const NATIVE_MATERIAL_RECIPE_VERSION = 1;
/** Exact output-sharing proof for the first bounded 2x2 profile. PBR lighting
 * and sampled/varying materials need further screen-space proofs. */
export function nativeUniformUnlitEligible(recipe: NativeMaterialRecipe | undefined, unlit: boolean): boolean {
  return unlit && recipe !== undefined && recipe.geometryNeeds === 0 &&
    recipe.gradientNeeds === 0 &&
    (recipe.features & ~NATIVE_MATERIAL_RECIPE_FEATURE.UniformMaterial) === 0 &&
    (recipe.features & NATIVE_MATERIAL_RECIPE_FEATURE.UniformMaterial) !== 0;
}
export const NATIVE_MATERIAL_RECIPE_FEATURE = Object.freeze({
  Texture: 1 << 0,
  Product: 1 << 1,
  NormalMap: 1 << 2,
  CoatNormalMap: 1 << 3,
  Coat: 1 << 4,
  Alpha: 1 << 5,
  Dynamic: 1 << 6,
  View: 1 << 7,
  Nonlocal: 1 << 8,
  VirtualTexture: 1 << 9,
  Mask: 1 << 10,
  Hashed: 1 << 11,
  Unlit: 1 << 12,
  /** No varying material dependency. Lighting/geometry can still vary. */
  UniformMaterial: 1 << 13
});

/** Geometry input IDs are shared by the native input reader and recipe ABI. */
export const NATIVE_GEOMETRY_INPUT = Object.freeze({
  uv0: 1,
  uv1: 2,
  uv2: 3,
  vertexColor: 4,
  normal: 5,
  tangent: 6,
  position: 7,
  viewDirection: 8,
  cameraPosition: 9,
  worldPosition: 10,
  worldNormal: 11,
  worldTangent: 12,
  viewPosition: 13,
  viewNormal: 14
} as const);

export function nativeMaterialRecipe(graph: CompiledAppearanceGraph): NativeMaterialRecipe {
  let dependencyMask = 0;
  let geometryNeeds = 0;
  let gradientNeeds = 0;
  let features = 0;
  for (const instruction of graph.instructions) {
    dependencyMask |= instruction.dependency;
  }
  for (const input of graph.inputs) {
    const kind = NATIVE_GEOMETRY_INPUT[input.name as keyof typeof NATIVE_GEOMETRY_INPUT];
    if (kind !== undefined && input.domain !== "dynamic" && input.domain !== "nonlocal") {
      geometryNeeds |= 1 << kind;
    }
  }
  // Exactly the coordinate-ancestor closure used by native C/X/Y lowering.
  const pending: number[] = [];
  for (const sample of graph.samples) {
    pending.push(...sample.uv);
  }
  for (const product of graph.productReads ?? []) {
    if (product.uv) {
      pending.push(...product.uv);
    }
  }
  const visited = new Set<number>();
  while (pending.length !== 0) {
    const reference = pending.pop()!;
    if (visited.has(reference)) {
      continue;
    }
    visited.add(reference);
    const instruction = graph.instructions[reference]!;
    if (instruction.kind === "input") {
      const kind = NATIVE_GEOMETRY_INPUT[instruction.input! as keyof typeof NATIVE_GEOMETRY_INPUT];
      if (kind !== undefined) {
        gradientNeeds |= 1 << kind;
      }
    }
    pending.push(...instruction.args);
  }
  const present = (name: string): boolean => graph.outputs[name] !== undefined;
  const geometricNormal = (name: string): boolean => {
    const refs = graph.outputs[name];
    if (refs === undefined) {
      return true;
    }
    // Keep arbitrary parameterized or sampled tangent normals live. Only an
    // exact immutable (0,0,z>0) normal is independent of the tangent basis.
    if (refs.length !== 3) {
      return false;
    }
    const values = refs.map((ref) => {
      const instruction = graph.instructions[ref]!;
      if (instruction.kind === "constant") {
        return instruction.value;
      }
      if (instruction.range?.low === instruction.range?.high) {
        return instruction.range?.low;
      }
      return undefined;
    });
    return values[0] === 0 && values[1] === 0 && values[2] !== undefined && values[2] > 0;
  };
  const normalIsGeometric = geometricNormal("normalTS");
  const coatNormalIsGeometric = geometricNormal("coatNormalTS");
  if (graph.samples.length !== 0) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.Texture;
  }
  if (graph.productReads?.some((read) => read.field.constant === undefined)) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.Product;
  }
  if (!normalIsGeometric) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.NormalMap;
  }
  if (!coatNormalIsGeometric) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.CoatNormalMap;
  }
  if (present("coatWeight")) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.Coat;
  }
  if (present("alpha")) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.Alpha;
  }
  for (const [dependency, feature] of [
    [APPEARANCE_DEPENDENCY.Dynamic, NATIVE_MATERIAL_RECIPE_FEATURE.Dynamic],
    [APPEARANCE_DEPENDENCY.View, NATIVE_MATERIAL_RECIPE_FEATURE.View],
    [APPEARANCE_DEPENDENCY.Nonlocal, NATIVE_MATERIAL_RECIPE_FEATURE.Nonlocal]
  ] as const) {
    if ((dependencyMask & dependency) !== 0) {
      features |= feature;
    }
  }
  if ((dependencyMask & ~APPEARANCE_DEPENDENCY.Material) === 0) {
    features |= NATIVE_MATERIAL_RECIPE_FEATURE.UniformMaterial;
  }
  return Object.freeze({
    geometryNeeds,
    gradientNeeds,
    dependencyMask,
    features,
    normalIsGeometric,
    coatNormalIsGeometric
  });
}
