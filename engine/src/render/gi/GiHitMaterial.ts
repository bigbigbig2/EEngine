import {
  createNativeCoverageBindings,
  createNativeMaterialBindings,
  nativeMaterialCoverageProgram,
  type NativeMaterialBindingSource,
} from "../../gpu/NativeMaterialBindings.js";
import { selectAppearanceProductProgram, type CompiledAppearanceGraph } from "../../material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../shaders/native/native_material.js";
import { GI_HIT_INPUTS } from "../../shaders/gi/gi_hit_material.js";

function supportsHitInputs(graph: CompiledAppearanceGraph): boolean {
  return graph.inputs.every((input) => input.domain === "dynamic" || (
    (input.domain === "surface" || input.domain === "geometry") &&
    GI_HIT_INPUTS.some((name) => name === input.name)
  ));
}

export function giHitMaterialBindings(
  source: Omit<NativeMaterialBindingSource, "program" | "alphaMaxLod" | "visibility" | "sharedTextureAbi" | "physicalProfile">,
  masked: boolean
) {
  const roots = Object.fromEntries(
    ["baseColor", "metallic", "emissive", "normalTS", "normalTSValidity"].flatMap((name) => {
      const output = source.graph.outputs[name];
      return output === undefined ? [] : [[name, output]];
    })
  );
  const graph = selectAppearanceProductProgram(source.graph, roots);
  const coverageGraph = masked ? nativeMaterialCoverageProgram(source.graph) : null;
  if (!supportsHitInputs(graph) || (coverageGraph !== null && !supportsHitInputs(coverageGraph))) {
    return null;
  }
  return {
    material: createNativeMaterialBindings({ ...source, graph, program: lowerNativeMaterial(graph) }),
    coverage: coverageGraph === null ? null : createNativeCoverageBindings({
      ...source,
      program: lowerNativeMaterial(source.graph),
    }),
  };
}
