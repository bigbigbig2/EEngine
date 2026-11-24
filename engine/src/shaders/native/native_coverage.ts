import { ALPHA_HASH_WGSL } from "../alpha_hash.js";
import type { NativeMaterialProgram } from "./native_material.js";
export interface NativeVisibilityShader {
  readonly source: string;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
  readonly vertexEntryPoint: "native_visibility_vertex";
  readonly fragmentEntryPoint: "native_visibility_fragment";
}
/** Main and VSM consume the same independently lowered coverage program and
 * its own constant offsets. Exact alpha resources are bound by residency. */
export function nativeCoverageEvaluationWgsl(program: NativeMaterialProgram, hashed = false): string {
  const hashBase =
    program.constants.length + 2 + (program.instanceInputs ? Math.max(1, program.inputCount) * 4 : 0);
  const alpha = program.outputs.alpha;
  if (alpha === undefined || alpha.length !== 1) {
    throw new RangeError("Native raster coverage requires a scalar alpha output");
  }
  return /* wgsl */ `
${
  hashed
    ? ALPHA_HASH_WGSL +
      `
fn native_coverage_hash_threshold(base: u32, position: vec3f, dx: vec3f, dy: vec3f, seed: u32) -> f32 {
  let domain = vec4f(${[1, 2, 3, 4].map((lane) => `native_material_constant(base, ${hashBase + lane}u)`).join(", ")});
  return alpha_hash_threshold(position, dx, dy, domain, native_material_constant(base, ${hashBase}u), seed);
}`
    : ""
}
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
