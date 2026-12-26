import type { GiSceneQuery } from "../gi/GiSceneQuery.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";

/** Private exact query variants; the full static route keeps the original layout. */
export function core8WindLayout(withWpo: boolean): GPUBindGroupLayoutEntry[] {
  if (!withWpo) return [];
  const visibility = GPUShaderStage.COMPUTE;
  return [
    { binding: 11, visibility, buffer: { type: "uniform" } },
    { binding: 12, visibility, texture: { sampleType: "float" } },
    { binding: 13, visibility, sampler: { type: "filtering" } },
  ];
}

export function core8AttributeWindEntries(query: GiSceneQuery, command: GPUCommandContext,
  geometry: NonNullable<GiSceneQuery["geometryAttributeResources"]>): GPUBindGroupEntry[] | null {
  if (!query.hasWindGeometry) return [];
  const wind = query.windBindings(command);
  if (wind === undefined || !query.wpoAuxiliaryReady) return null;
  return [
    { binding: 10, resource: { buffer: geometry.sourceSnapshot } },
    { binding: 11, resource: { buffer: wind.uniformBuffer } },
    { binding: 12, resource: wind.textureView },
    { binding: 13, resource: wind.sampler },
  ];
}
