import type { AppearanceNode } from "../../../OEngine/src/material/AppearanceGraph.ts";
import { AppearanceMaterialDefinition } from "../../../OEngine/src/material/AppearanceMaterialDefinition.ts";
import { compileCanonicalMaterial } from "../../../OEngine/src/material/CanonicalMaterial.ts";
import { lowerStandardAppearanceGraph } from "../../../OEngine/src/material/StandardAppearanceGraph.ts";
import type { StandardShadeMaterial } from "../../../OEngine/src/material/StandardShadeMaterial.ts";

const CLAY_INPUT = "aoLabClay";

/** One authored native program per material topology. Switching only updates
 * numeric frame inputs; geometry, texture residency and AO ownership stay put.
 * Original texture samples remain live in clay mode (this is an observation
 * example, not a cheaper-material benchmark). */
export function configureLabMaterials(materials: readonly StandardShadeMaterial[]) {
  for (const material of materials) {
    if (material.is_unlit) {
      throw new Error("The living-room AO example requires lit opaque materials");
    }
    const original = lowerStandardAppearanceGraph(material, compileCanonicalMaterial(material).samples);
    const nodes: AppearanceNode[] = [...original.nodes];
    const outputs = { ...original.outputs };
    const append = (node: AppearanceNode) => nodes.push(Object.freeze(node)) - 1;
    const clay = append({
      kind: "input",
      width: 1,
      name: CLAY_INPUT,
      domain: "dynamic",
      range: Object.freeze({ low: 0, high: 1 })
    });
    const neutral: Record<string, readonly number[]> = {
      baseColor: [0.65, 0.65, 0.65],
      metallic: [0],
      roughness: [1],
      occlusion: [1],
      emissive: [0, 0, 0],
      normalTS: [0, 0, 1],
      specularWeight: [0],
      coatWeight: [0],
      coatNormalTS: [0, 0, 1],
      translucencyWeight: [0]
    };
    for (const [name, value] of Object.entries(neutral)) {
      const source = outputs[name];
      if (source === undefined) continue;
      const width = nodes[source]!.width;
      const constant = append({ kind: "constant", width, value: Object.freeze([...value]) });
      outputs[name] = append({
        kind: "operation",
        width,
        op: "mix",
        args: Object.freeze([source, constant, clay])
      });
    }
    material.appearance_definition = new AppearanceMaterialDefinition(
      Object.freeze({
        nodes: Object.freeze(nodes),
        outputs: Object.freeze(outputs)
      })
    );
    material.appearance_inputs.set(CLAY_INPUT, [1]);
  }
  return (clay: boolean) => {
    for (const material of materials) material.appearance_inputs.set(CLAY_INPUT, [clay ? 1 : 0]);
  };
}
