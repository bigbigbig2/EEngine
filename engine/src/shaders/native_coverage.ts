import type { NativeMaterialProgram } from "./native_material.js";
export interface NativeVisibilityShader {
  readonly source: string;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
  readonly vertexEntryPoint: "native_visibility_vertex";
  readonly fragmentEntryPoint: "native_visibility_fragment";
}
/** Main and VSM consume the same independently lowered coverage program and
 * its own constant offsets. Exact alpha resources are bound by residency. */
export function nativeCoverageEvaluationWgsl(program: NativeMaterialProgram): string {
  const alpha = program.outputs.alpha;
  if (alpha === undefined || alpha.length !== 1) {
    throw new RangeError("Native raster coverage requires a scalar alpha output");
  }
  return /* wgsl */ `
fn native_coverage_alpha(material_base: u32, inputs: NativeMaterialInputs) -> f32 {
  return native_material_evaluate(material_base, inputs)[${alpha[0]}u];
}
fn native_coverage_cutoff(material_base: u32) -> f32 {
  return native_material_constant(material_base, ${program.constants.length}u);
}
fn native_coverage_flags(material_base: u32) -> u32 {
  return u32(native_material_constant(material_base, ${program.constants.length + 1}u));
}
`;
}
