import { AUTHORED_SKY_INPUT } from "../../material/InternalAuthoredDirectionalSky.js";
import {
  createNativeCoverageBindings,
  createNativeMaterialBindings,
  nativeMaterialCoverageProgram,
  type NativeMaterialBindings,
  type NativeMaterialBindingSource,
} from "../../gpu/NativeMaterialBindings.js";
import { selectAppearanceProductProgram, type CompiledAppearanceGraph } from "../../material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../shaders/native/native_material.js";
import { GI_HIT_INPUTS } from "../../shaders/gi/gi_hit_material.js";

export function giUnsupportedHitInputs(graph: CompiledAppearanceGraph): string[] {
  const unsupported: string[] = [];
  for (const input of graph.inputs) {
    if (input.domain === "dynamic") continue;
    // This private input lowers exclusively to the real ray/face geometry and immutable
    // source coefficients. Unbound pseudo-inputs are rejected by the graph compiler.
    if (input.name === AUTHORED_SKY_INPUT && graph.authoredSky && input.domain === "geometry" && input.width === 3) continue;
    const supported =
      (input.domain === "surface" || input.domain === "geometry") &&
      GI_HIT_INPUTS.some((name) => name === input.name);
    if (!supported) {
      const tag = `${input.domain}:${input.name}`;
      if (!unsupported.includes(tag)) {
        unsupported.push(tag);
      }
    }
  }
  return unsupported;
}

function supportsHitInputs(graph: CompiledAppearanceGraph): boolean {
  return giUnsupportedHitInputs(graph).length === 0;
}

export type GiResolvedHitMaterialBindings =
  | {
      readonly ok: true;
      readonly material: NativeMaterialBindings;
      readonly coverage: NativeMaterialBindings | null;
    }
  | {
      readonly ok: false;
      readonly reason: "unsupportedInput";
      readonly unsupportedInputs: readonly string[];
    };

export function giResolveHitMaterialBindings(
  source: Omit<NativeMaterialBindingSource, "program" | "alphaMaxLod" | "visibility" | "sharedTextureAbi" | "physicalProfile">,
  masked: boolean
): GiResolvedHitMaterialBindings {
  const baseNames = ["baseColor", "metallic", "emissive", "normalTS", "normalTSValidity"];
  const specNames = [...baseNames, "roughness", "ior", "specularWeight", "specularColor", "coatWeight", "coatRoughness", "coatIor", "coatDarkening", "coatTint"];
  const pickRoots = (names: readonly string[]) =>
    Object.fromEntries(
      names.flatMap((name) => {
        const output = source.graph.outputs[name];
        return output === undefined ? [] : [[name, output]];
      })
    );
  const specGraph = selectAppearanceProductProgram(source.graph, pickRoots(specNames));
  const graph = supportsHitInputs(specGraph)
    ? specGraph
    : selectAppearanceProductProgram(source.graph, pickRoots(baseNames));
  const coverageGraph = masked ? nativeMaterialCoverageProgram(source.graph) : null;
  const badShading = giUnsupportedHitInputs(graph);
  const badCoverage = coverageGraph !== null ? giUnsupportedHitInputs(coverageGraph) : [];
  if (badShading.length > 0 || badCoverage.length > 0) {
    const combined = [...new Set([...badShading, ...badCoverage])];
    return {
      ok: false,
      reason: "unsupportedInput",
      unsupportedInputs: combined,
    };
  }
  return {
    ok: true,
    material: createNativeMaterialBindings({ ...source, graph, program: lowerNativeMaterial(graph) }),
    coverage: coverageGraph === null ? null : createNativeCoverageBindings({
      ...source,
      program: lowerNativeMaterial(source.graph),
    }),
  };
}

export function giHitMaterialBindings(
  source: Omit<NativeMaterialBindingSource, "program" | "alphaMaxLod" | "visibility" | "sharedTextureAbi" | "physicalProfile">,
  masked: boolean
) {
  const resolved = giResolveHitMaterialBindings(source, masked);
  return resolved.ok ? { material: resolved.material, coverage: resolved.coverage } : null;
}
