/** Deterministic, device-independent inputs that affect cooked geometry bytes. */

export const GEOMETRY_COOK_RECIPE_V4_VERSION = 5;
export const UPSTREAM_GEOMETRY_REFERENCE_COMMIT = "9e1f07b159d3cb777f1c67ed31fc11fd117986f4";

/** Native kHierarchy* constants: same clusters and DAG, different recorded parent error. */
export const GEOMETRY_HIERARCHY_ALGORITHMS_V4 = Object.freeze({
  certifiedCoverage: "meshoptimizer-clod-coverage-error-v7-9e1f07b159d3",
  maxError: "meshoptimizer-clod-max-error-v1-9e1f07b159d3"
} as const);
export type GeometryHierarchyAlgorithmV4 =
  (typeof GEOMETRY_HIERARCHY_ALGORITHMS_V4)[keyof typeof GEOMETRY_HIERARCHY_ALGORITHMS_V4];

/** Runtime/debug mirror only; the native C++ recipe is production-authoritative. */
export interface GeometryCookRecipeV4 {
  readonly instanceSemantics: "cast-receive-explicit-v1";
  readonly recipeVersion: 5;
  readonly meshoptimizerRevision: string;
  readonly hierarchyAlgorithmVersion: GeometryHierarchyAlgorithmV4;
  readonly meshletMaxVertices: number;
  readonly meshletMinTriangles: number;
  readonly meshletMaxTriangles: number;
  readonly clusterSplitFactor: number;
  readonly groupTargetMeshlets: number;
  readonly simplifyTargetRatio: number;
  readonly simplifyFailureRatio: number;
  readonly simplifyPermissive: boolean;
  readonly hierarchyFanout: 8;
  readonly pageShift: 18;
  readonly pagePackingAlgorithmVersion: "tier-locality-bounded-best-fit-16-v1";
  readonly pageCodecPolicy: "zstd-9-or-raw";
  readonly vertexProfileVersion: "static-pbr-soa-f32-v8";
  readonly positionQuantization: "float32-object-space";
  readonly queryProfile: "paged-independent-query-closure-v5";
  readonly bootstrapGeometryBudgetBytes: number;
  readonly bootstrapBudgetPolicy: "scene-decoded-payload-hard-fail-v1";
  readonly deterministicSeed: number;
  readonly floatMode: "ieee754-nearest-no-fast-math";
}

export function createGeometryCookRecipeV4(input: Partial<GeometryCookRecipeV4> = {}): GeometryCookRecipeV4 {
  const defaults: GeometryCookRecipeV4 = {
    instanceSemantics: "cast-receive-explicit-v1",
    recipeVersion: 5,
    meshoptimizerRevision: "meshoptimizer-1.3-9e1f07b159d3",
    hierarchyAlgorithmVersion: GEOMETRY_HIERARCHY_ALGORITHMS_V4.certifiedCoverage,
    meshletMaxVertices: 128,
    meshletMinTriangles: 32,
    meshletMaxTriangles: 128,
    clusterSplitFactor: 2,
    groupTargetMeshlets: 16,
    simplifyTargetRatio: 0.5,
    simplifyFailureRatio: 0.85,
    simplifyPermissive: true,
    hierarchyFanout: 8,
    pageShift: 18,
    pagePackingAlgorithmVersion: "tier-locality-bounded-best-fit-16-v1",
    pageCodecPolicy: "zstd-9-or-raw",
    vertexProfileVersion: "static-pbr-soa-f32-v8",
    positionQuantization: "float32-object-space",
    queryProfile: "paged-independent-query-closure-v5",
    bootstrapGeometryBudgetBytes: 64 * 1024 * 1024,
    bootstrapBudgetPolicy: "scene-decoded-payload-hard-fail-v1",
    deterministicSeed: 0,
    floatMode: "ieee754-nearest-no-fast-math"
  };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(defaults, key)) throw new RangeError(`Unsupported geometry cook recipe field: ${key}`);
  }
  const recipe = { ...defaults, ...input };
  if (
    recipe.recipeVersion !== 5 ||
    recipe.instanceSemantics !== "cast-receive-explicit-v1" ||
    recipe.meshoptimizerRevision !== "meshoptimizer-1.3-9e1f07b159d3" ||
    recipe.floatMode !== "ieee754-nearest-no-fast-math" ||
    recipe.vertexProfileVersion !== "static-pbr-soa-f32-v8" ||
    !Object.values(GEOMETRY_HIERARCHY_ALGORITHMS_V4).includes(recipe.hierarchyAlgorithmVersion)
  )
    throw new RangeError("invalid GeometryCookRecipeV4 identity");
  assertIntegerInRange(recipe.meshletMaxVertices, 3, 128, "meshletMaxVertices");
  assertIntegerInRange(recipe.meshletMinTriangles, 1, recipe.meshletMaxTriangles, "meshletMinTriangles");
  assertIntegerInRange(recipe.meshletMaxTriangles, 1, 128, "meshletMaxTriangles");
  assertIntegerInRange(recipe.groupTargetMeshlets, 1, 128, "groupTargetMeshlets");
  if (!Number.isFinite(recipe.clusterSplitFactor) || recipe.clusterSplitFactor < 1) {
    throw new RangeError("clusterSplitFactor must be finite and at least one");
  }
  if (!Number.isSafeInteger(recipe.bootstrapGeometryBudgetBytes) || recipe.bootstrapGeometryBudgetBytes < 0) {
    throw new RangeError("bootstrapGeometryBudgetBytes must be a nonnegative safe integer");
  }
  assertFiniteInRange(recipe.simplifyTargetRatio, 0, 1, false, "simplifyTargetRatio");
  assertFiniteInRange(
    recipe.simplifyFailureRatio,
    recipe.simplifyTargetRatio,
    1,
    true,
    "simplifyFailureRatio"
  );
  if (
    recipe.hierarchyFanout !== 8 ||
    recipe.pageShift !== 18 ||
    recipe.pagePackingAlgorithmVersion !== "tier-locality-bounded-best-fit-16-v1" ||
    recipe.pageCodecPolicy !== "zstd-9-or-raw" ||
    recipe.positionQuantization !== "float32-object-space" ||
    recipe.queryProfile !== "paged-independent-query-closure-v5" ||
    recipe.bootstrapBudgetPolicy !== "scene-decoded-payload-hard-fail-v1"
  )
    throw new RangeError("Geometry V4 ABI constants cannot be specialized per pack");
  assertIntegerInRange(recipe.deterministicSeed, 0, 0, "deterministicSeed");
  return Object.freeze(recipe);
}

export function geometryCookRecipeV4Key(recipe: GeometryCookRecipeV4): string {
  return JSON.stringify({
    bootstrapBudgetPolicy: recipe.bootstrapBudgetPolicy,
    bootstrapGeometryBudgetBytes: recipe.bootstrapGeometryBudgetBytes,
    clusterSplitFactor: canonicalRecipeF32(recipe.clusterSplitFactor),
    deterministicSeed: recipe.deterministicSeed,
    floatMode: recipe.floatMode,
    groupTargetMeshlets: recipe.groupTargetMeshlets,
    hierarchyAlgorithmVersion: recipe.hierarchyAlgorithmVersion,
    hierarchyFanout: recipe.hierarchyFanout,
    instanceSemantics: recipe.instanceSemantics,
    meshletMaxTriangles: recipe.meshletMaxTriangles,
    meshletMaxVertices: recipe.meshletMaxVertices,
    meshletMinTriangles: recipe.meshletMinTriangles,
    meshoptimizerRevision: recipe.meshoptimizerRevision,
    pageCodecPolicy: recipe.pageCodecPolicy,
    pagePackingAlgorithmVersion: recipe.pagePackingAlgorithmVersion,
    pageShift: recipe.pageShift,
    positionQuantization: recipe.positionQuantization,
    queryProfile: recipe.queryProfile,
    simplifyFailureRatio: canonicalRecipeF32(recipe.simplifyFailureRatio),
    simplifyPermissive: recipe.simplifyPermissive,
    simplifyTargetRatio: canonicalRecipeF32(recipe.simplifyTargetRatio),
    vertexProfileVersion: recipe.vertexProfileVersion
  });
}

function canonicalRecipeF32(value: number): number {
  return Number(Math.fround(value).toPrecision(9));
}

function assertIntegerInRange(value: number, minimum: number, maximum: number, name: string): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer in [${minimum}, ${maximum}]`);
  }
}

function assertFiniteInRange(
  value: number,
  minimum: number,
  maximum: number,
  inclusive: boolean,
  name: string
): void {
  const inRange = inclusive ? value >= minimum && value <= maximum : value > minimum && value < maximum;
  if (!Number.isFinite(value) || !inRange) {
    const interval = inclusive ? `[${minimum}, ${maximum}]` : `(${minimum}, ${maximum})`;
    throw new RangeError(`${name} must be finite and in ${interval}`);
  }
}
