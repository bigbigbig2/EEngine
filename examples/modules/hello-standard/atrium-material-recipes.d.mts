import type { ProceduralMaterialRecipe } from "../../../engine/src/index.ts";

export declare const ATRIUM_RELEASE_DEFAULT_ROUTE: string;
export declare const ATRIUM_BAKE_SIZE: number;
export declare const ATRIUM_GPU_RECIPES: readonly ProceduralMaterialRecipe[];

export interface AtriumBespokeSpec {
  readonly id: string;
  readonly kind: number;
  readonly seed: number;
  readonly flags: number;
  readonly baseRgb: readonly [number, number, number];
  readonly normalStrength: number;
  readonly rough: readonly [number, number];
  readonly labels: readonly [string, string, string];
  readonly keys: readonly [string, string, string];
}

export interface AtriumTexturedMaterialSpec {
  readonly slot: number;
  readonly field:
    | "archConcrete"
    | "valsStoneFloor"
    | "flutedLimestone"
    | "darkBasalt"
    | "smokedWalnut"
    | "warmClayAccent";
  readonly sourceId: string;
  readonly name: string;
  readonly normalScale: number;
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly occlusionStrength: number;
  readonly uvScale: readonly [number, number];
  readonly diffuseRoughness: number;
  readonly clearcoatFactor: number;
  readonly clearcoatRoughnessFactor: number;
}

export declare const ATRIUM_BESPOKE_SPECS: readonly AtriumBespokeSpec[];
export declare const ATRIUM_TEXTURED_MATERIAL_SPECS: readonly AtriumTexturedMaterialSpec[];
export declare const ATRIUM_GPU_EVAL_WGSL: string;
export declare const ATRIUM_GPU_NORMAL_WGSL: string;
