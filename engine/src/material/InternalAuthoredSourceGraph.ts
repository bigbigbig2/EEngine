import { hasAuthoredGlassHeight } from "./InternalAuthoredHeightMaterial.js";
import { AppearanceMaterialDefinition } from "./AppearanceMaterialDefinition.js";
import type { StandardMaterial } from "./StandardMaterial.js";
import type { AppearanceGraph, AppearanceNode, AppearanceWidth } from "./AppearanceGraph.js";

/** Private source-contract outputs. RGB fields already include the authored mix weight. */
export const AUTHORED_SOURCE_CLOSURE_OUTPUTS: Readonly<Record<string, 1 | 3>> = Object.freeze({
  _eeClosureDiffuse: 3,
  _eeClosureGlossy: 3,
  _eeClosureRoughness: 1,
  _eeClosureDistribution: 1,
  _eeClosureObjectDisplacement:1,
  _eeClosureDiffuseHeight: 1,
  _eeClosureDiffuseStrength: 1,
  _eeClosureDiffuseDistance: 1,
  _eeClosureGlossyHeight: 1,
  _eeClosureGlossyStrength: 1,
  _eeClosureGlossyDistance: 1
});
const REQUIRED = ["_eeClosureDiffuse", "_eeClosureGlossy", "_eeClosureRoughness", "_eeClosureDistribution"] as const;
const sourceGraphs = new WeakMap<AppearanceMaterialDefinition, AppearanceGraph>();

/** Bind only a qualified source graph, never a cooked approximation's parameters. */
export function configureAuthoredIndependentClosure(material: StandardMaterial, source: AppearanceGraph): void {
  if (material.is_unlit || material.transmission_factor > 0 || sourceGraphs.has(material.appearance_definition!))
    throw new Error("Invalid authored independent closure binding");
  validateSourceOutputs(source);
  const old = material.appearance_definition;
  const definition = new AppearanceMaterialDefinition(old?.graph ?? null, old?.products ?? []);
  sourceGraphs.set(definition, source);
  material.appearance_definition = definition;
}

/** The private GI hit payload may use its UV1 lanes only for a source graph
 * whose qualified world inputs require object position instead. */
export function authoredSourceRequiresObjectPosition(definition:AppearanceMaterialDefinition|undefined):boolean {
  const graph=definition?sourceGraphs.get(definition):undefined;
  return graph?.nodes.some(n=>n.kind==="input"&&n.name==="_eeSourceObjectPosition")??false;
}

/** The private world hit needs C/X/Y only for actual source Bump closures. */
export function authoredSourceRequiresHeight(definition: AppearanceMaterialDefinition | undefined): boolean {
  const graph=definition?sourceGraphs.get(definition):undefined;
  return hasAuthoredGlassHeight(definition) || graph?.outputs._eeClosureDiffuseHeight!==undefined ||
    graph?.outputs._eeClosureGlossyHeight!==undefined;
}

function validateSourceOutputs(graph: AppearanceGraph): void {
  for (const field of REQUIRED) if (graph.outputs[field] === undefined) throw new Error("Missing authored closure output " + field);
  for (const lobe of ["Diffuse", "Glossy"]) {
    const count = ["Height", "Strength", "Distance"].filter(f => graph.outputs["_eeClosure" + lobe + f] !== undefined).length;
    if (count !== 0 && count !== 3) throw new Error("Incomplete authored closure height fields " + lobe);
  }
  if(graph.outputs._eeClosureObjectDisplacement!==undefined && (graph.outputs._eeClosureDiffuseHeight===undefined||graph.outputs._eeClosureGlossyHeight===undefined))throw new Error("Missing object displacement height pair");
  for (const [field, ref] of Object.entries(graph.outputs)) {
    const width: AppearanceWidth | undefined = AUTHORED_SOURCE_CLOSURE_OUTPUTS[field];
    if (width === undefined || graph.nodes[ref]?.width !== width) throw new Error("Invalid authored closure output " + field);
  }
}

/** Append the new graph after native lowering while retaining ordinary fields untouched.
 * The shared compiler owns CSE, DCE, shader codegen and texture publication. */
export function appendAuthoredIndependentClosureSource(graph: AppearanceGraph, definition: AppearanceMaterialDefinition | undefined): AppearanceGraph {
  const source = definition === undefined ? undefined : sourceGraphs.get(definition);
  if (!source) return graph;
  const base = graph.nodes.length;
  const nodes: AppearanceNode[] = [...graph.nodes];
  const outputs = { ...graph.outputs };
  for (const node of source.nodes) {
    let shifted: AppearanceNode;
    switch (node.kind) {
      case "texture": shifted = { ...node, uv: base + node.uv }; break;
      case "swizzle": shifted = { ...node, source: base + node.source }; break;
      case "combine": shifted = { ...node, sources: Object.freeze(node.sources.map(i => i + base)) }; break;
      case "operation": shifted = { ...node, args: Object.freeze(node.args.map(i => i + base)) }; break;
      default: shifted = node;
    }
    nodes.push(Object.freeze(shifted));
  }
  for (const [field, ref] of Object.entries(source.outputs)) {
    if (field in outputs) throw new Error("Duplicate private source closure output " + field);
    outputs[field] = ref + base;
  }
  return Object.freeze({ nodes: Object.freeze(nodes), outputs: Object.freeze(outputs) });
}
