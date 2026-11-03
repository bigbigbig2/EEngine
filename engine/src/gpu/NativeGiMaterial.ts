import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { selectAppearanceProductProgram } from "../material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial, type NativeMaterialProgram } from "../shaders/native_material.js";
import {
  createNativeMaterialBindings,
  type NativeMaterialBindingSource,
  type NativeMaterialBindings
} from "./NativeMaterialBindings.js";

const giGraphs = new WeakMap<CompiledAppearanceGraph, CompiledAppearanceGraph>();
const maskedGiGraphs = new WeakMap<CompiledAppearanceGraph, CompiledAppearanceGraph>();

/** Diffuse GI projection, not the older normal/coat/emission query product.
 * Actual ancestors of baseColor/metallic remain live, including texture UV code. */
export function nativeMaterialGiProgram(
  graph: CompiledAppearanceGraph,
  mask = false
): CompiledAppearanceGraph {
  const cache = mask ? maskedGiGraphs : giGraphs;
  const existing = cache.get(graph);
  if (existing !== undefined) {
    return existing;
  }
  const outputs: Record<string, readonly number[]> = {};
  for (const name of ["baseColor", "metallic", ...(mask ? ["alpha"] : [])]) {
    const value = graph.outputs[name];
    if (value !== undefined) {
      outputs[name] = value;
    }
  }
  const selected = selectAppearanceProductProgram(graph, outputs);
  cache.set(graph, selected);
  return selected;
}

export function createNativeGiBindings(
  source: NativeMaterialBindingSource,
  mask = false
): NativeMaterialBindings {
  const graph = nativeMaterialGiProgram(source.graph, mask);
  return createNativeMaterialBindings({ ...source, graph, program: lowerNativeMaterial(graph) });
}

/** Returns albedo, not albedo/pi. The Surfel cache already stores E/pi. */
export function nativeGiMaterialEvaluationWgsl(program: NativeMaterialProgram): string {
  const base = program.outputs.baseColor;
  const metallic = program.outputs.metallic;
  if ((base !== undefined && base.length !== 3) || (metallic !== undefined && metallic.length !== 1)) {
    throw new RangeError("GI material requires RGB baseColor and scalar metallic");
  }
  const color =
    base === undefined ? "vec3f(1.0)" : `vec3f(${base.map((slot) => `values[${slot}u]`).join(", ")})`;
  const metal = metallic === undefined ? "0.0" : `values[${metallic[0]}u]`;
  const alpha = program.outputs.alpha;
  return /* wgsl */ `
fn native_gi_material(material_base: u32, inputs: NativeMaterialInputs) -> vec3f {
  let values = native_material_evaluate(material_base, inputs);
  let base = max(${color}, vec3f(0.0));
  let metallic = clamp(${metal}, 0.0, 1.0);
  return base * (1.0 - metallic);
}
fn native_gi_alpha(material_base: u32, inputs: NativeMaterialInputs) -> f32 {
  ${alpha === undefined ? "return 1.0;" : `let values = native_material_evaluate(material_base, inputs); return values[${alpha[0]}u];`}
}
`;
}
