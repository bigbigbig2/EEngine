/** Validate actual geometry inputs and resident material bindings; no shader program selection. */
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";

export interface GeometryMaterialInputs {
  readonly requiredUvSetsMask: number;
  readonly requiresNormal: boolean;
}

/** Extract only actual live canonical graph inputs, once per material publication. */
export function geometryMaterialInputs(graph: CompiledAppearanceGraph, lit: boolean): GeometryMaterialInputs {
  let requiredUvSetsMask = 0;
  let requiresNormal = lit;
  for (const { name } of graph.inputs) {
    if (name === "uv0") requiredUvSetsMask |= 1;
    else if (name === "uv1") requiredUvSetsMask |= 2;
    else if (name === "uv2") requiredUvSetsMask |= 4;
    else if (name === "worldNormal" || name === "viewNormal") requiresNormal = true;
  }
  return Object.freeze({ requiredUvSetsMask, requiresNormal });
}

export interface GpuShadingGeometryProfile {
  readonly hasAuthoredVertexColor: boolean;
  readonly hasUv0: boolean;
  readonly hasUv1: boolean;
  readonly hasUv2: boolean;
  readonly hasNormal: boolean;
  readonly hasTangent: boolean;
}

export type ShadingIdentityPublicationErrorCode =
  | "MISSING_UV0"
  | "MISSING_UV1"
  | "MISSING_UV2"
  | "MISSING_NORMAL";

export class ShadingIdentityPublicationError extends Error {
  readonly code: ShadingIdentityPublicationErrorCode;

  constructor(code: ShadingIdentityPublicationErrorCode, message: string) {
    super(message);
    this.name = "ShadingIdentityPublicationError";
    this.code = code;
  }
}

export function validateGeometryShadingInputs(
  material: GeometryMaterialInputs,
  geometry: GpuShadingGeometryProfile,
): void {
  validateRequiredUvSets(material.requiredUvSetsMask, geometry);
  if (material.requiresNormal && !geometry.hasNormal) {
    throw new ShadingIdentityPublicationError("MISSING_NORMAL", "Surface shading requires geometry normals");
  }
}

function validateRequiredUvSets(mask: number, geometry: GpuShadingGeometryProfile): void {
  const available = (geometry.hasUv0 ? 1 : 0) | (geometry.hasUv1 ? 2 : 0) | (geometry.hasUv2 ? 4 : 0);
  const missing = mask & ~available;
  if ((missing & 1) !== 0) {
    throw new ShadingIdentityPublicationError("MISSING_UV0", "Textured shading requires geometry UV0");
  }
  if ((missing & 2) !== 0) {
    throw new ShadingIdentityPublicationError("MISSING_UV1", "Textured shading requires geometry UV1");
  }
  if ((missing & 4) !== 0) {
    throw new ShadingIdentityPublicationError("MISSING_UV2", "Textured shading requires geometry UV2");
  }
}

export function shadingGeometryProfileKey(profile: Readonly<GpuShadingGeometryProfile>): number {
  return (
    (profile.hasAuthoredVertexColor ? 1 : 0) |
    (profile.hasUv0 ? 2 : 0) |
    (profile.hasNormal ? 4 : 0) |
    (profile.hasTangent ? 8 : 0) |
    (profile.hasUv1 ? 16 : 0) |
    (profile.hasUv2 ? 32 : 0)
  );
}
