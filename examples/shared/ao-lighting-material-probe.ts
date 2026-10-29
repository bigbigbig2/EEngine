import { AppearanceMaterialDefinition } from "../../OEngine/src/material/AppearanceMaterialDefinition.ts";
import { compileCanonicalMaterial } from "../../OEngine/src/material/CanonicalMaterial.ts";
import { lowerStandardAppearanceGraph } from "../../OEngine/src/material/StandardAppearanceGraph.ts";
import type { AppearanceNode } from "../../OEngine/src/material/AppearanceGraph.ts";
import type { StandardShadeMaterial } from "../../OEngine/src/material/StandardShadeMaterial.ts";

/** Explicit observation-only authoring before immutable GPU publication. Full
 * geometry and authored texture work remain live; ordinary loads never call it. */
export function configureAoLightingMaterialProbe(materials: readonly StandardShadeMaterial[]): void {
  for (const material of materials) {
    if (material.is_unlit) continue;
    const source = material.appearance_definition?.graph
      ?? lowerStandardAppearanceGraph(material, compileCanonicalMaterial(material).samples);
    const nodes: AppearanceNode[] = [...source.nodes];
    const outputs = { ...source.outputs };
    const add = (node: AppearanceNode) => nodes.push(node) - 1;
    const enabled = add({ kind: "input", width: 1, name: "aoProbeMix", domain: "dynamic", range: { low: 0, high: 1 } });
    for (const [name, value] of Object.entries({ roughness: 0.2, metallic: 1, coatWeight: 0.8, coatRoughness: 0.35, occlusion: 0.6 })) {
      const original = outputs[name] ?? add({ kind: "constant", width: 1, value: [name === "coatWeight" ? 0 : 1] });
      const probe = add({ kind: "constant", width: 1, value: [value] });
      outputs[name] = add({ kind: "operation", width: 1, op: "mix", args: [original, probe, enabled] });
    }
    material.appearance_definition = new AppearanceMaterialDefinition({ nodes, outputs });
    material.appearance_inputs.set("aoProbeMix", [0]);
  }
}
