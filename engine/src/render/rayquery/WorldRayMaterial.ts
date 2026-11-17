import { ALPHA_HASH_WGSL } from "../../shaders/alpha_hash.js";
import { validateAlphaHash, type AlphaHashProfile } from "../../material/AlphaHash.js";
import type { NativeMaterialBindings } from "../../gpu/NativeMaterialBindings.js";
import { nativeGiMaterialEvaluationWgsl } from "../../gpu/NativeGiMaterial.js";

export interface WorldRayMaterialSource {
  readonly materialSlot: number;
  readonly binding: NativeMaterialBindings;
  readonly constants: Float32Array<ArrayBuffer>;
  readonly alphaCutoff?: number;
  readonly alphaHash?: AlphaHashProfile;
}

export interface WorldRayMaterialPlan {
  readonly source: string;
  readonly entries: readonly GPUBindGroupEntry[];
  readonly layoutEntries: readonly GPUBindGroupLayoutEntry[];
  readonly constants: Float32Array<ArrayBuffer>;
  readonly directory: Uint32Array<ArrayBuffer>;
  readonly programs: number;
  readonly virtualTextures: boolean;
}

function sameResource(a: GPUBindingResource, b: GPUBindingResource): boolean {
  if (a === b) {
    return true;
  }
  if ("buffer" in a && "buffer" in b) {
    return (
      a.buffer === b.buffer &&
      (a.offset ?? 0) === (b.offset ?? 0) &&
      (a.size ?? a.buffer.size) === (b.size ?? b.buffer.size)
    );
  }
  return false;
}

/** Native code composition, not an opcode interpreter. Every resource in every
 * supplied GI projection participates in one exact finite union. Caller retains
 * the source publications/leases. This planner allocates no GPU objects. */
export function planWorldRayMaterials(
  materials: readonly WorldRayMaterialSource[],
  group = 3,
  surfaceFootprint = false
): WorldRayMaterialPlan {
  const entries: GPUBindGroupEntry[] = [];
  const layoutEntries: GPUBindGroupLayoutEntry[] = [];
  const definitions: string[] = [];
  const functions: string[] = [];
  const programs: { key: string; signature: string; index: number; hashed: boolean }[] = [];
  const constants: number[] = [];
  const slots = new Set<number>();
  const directoryRows: { slot: number; program: number; base: number; cutoff?: number; hashed: boolean }[] =
    [];
  let virtualTextures = false;

  for (const material of materials) {
    if (
      !Number.isSafeInteger(material.materialSlot) ||
      material.materialSlot < 0 ||
      material.materialSlot >= 0x00ffffff ||
      slots.has(material.materialSlot)
    ) {
      throw new RangeError("WorldRay material slots must be unique finite directory indices");
    }
    slots.add(material.materialSlot);
    const binding = material.binding;
    const resourceNames = new Map<string, string>();
    const mapped: number[] = [];
    for (const layout of binding.layoutEntries) {
      const entry = binding.entries.find((value) => value.binding === layout.binding);
      if (entry === undefined) {
        throw new Error("WorldRay material projection has an unbound resource");
      }
      let index = entries.findIndex(
        (value, i) =>
          sameResource(value.resource, entry.resource) &&
          JSON.stringify({ ...layoutEntries[i], binding: 0 }) === JSON.stringify({ ...layout, binding: 0 })
      );
      if (index < 0) {
        index = entries.length;
        entries.push({ binding: index, resource: entry.resource });
        layoutEntries.push({ ...layout, binding: index });
      }
      mapped.push(index);
      resourceNames.set(`native_material_resource_${layout.binding}`, `world_ray_material_resource_${index}`);
    }
    const signature =
      mapped.join(",") + (material.alphaHash ? `/hashed/${material.constants.length}` : "/threshold");
    let program = programs.find(
      (value) => value.key === binding.program.key && value.signature === signature
    );
    if (program === undefined) {
      const index = programs.length;
      program = { key: binding.program.key, signature, index, hashed: !!material.alphaHash };
      programs.push(program);
      let code = binding.program.source + nativeGiMaterialEvaluationWgsl(binding.program);
      const declarations =
        /@group\(\d+\)\s+@binding\((\d+)\)\s+var\s+(native_material_resource_\d+)\s*:\s*([^;]+);[^\n]*/g;
      code = code.replace(declarations, (_text, _binding, name, type) => {
        const sharedName = resourceNames.get(name);
        if (sharedName === undefined) {
          throw new Error(`WorldRay material has undeclared resource ${name}`);
        }
        if (!definitions.some((value) => value.includes(`var ${sharedName}:`))) {
          const entry = Number(sharedName.slice("world_ray_material_resource_".length));
          definitions.push(`@group(${group}) @binding(${entry}) var ${sharedName}: ${type};`);
        }
        return "";
      });
      const namespace = new Map(resourceNames);
      for (const match of code.matchAll(/\b(?:fn|struct|alias|const|var(?:<[^>]+>)?)\s+(\w+)/g)) {
        namespace.set(match[1]!, `world_ray_gi_${index}_${match[1]}`);
      }
      code = code.replace(/\b[A-Za-z_]\w*\b/g, (token) => namespace.get(token) ?? token);
      functions.push(code);
      // Donor diffuseArray samples level zero, not a pixel/ray differential.
      // Equal C/X/Y explicitly selects that footprint; residency can clamp to a
      // currently resident mip/tail without evaluating the full Surface graph.
      const inputs = binding.program.inputs.map((input, slot) => {
        const values: Record<string, string> = {
          uv0: "vec4f(hit.uv0, 0.0, 0.0)",
          uv1: "vec4f(hit.uv1, 0.0, 0.0)",
          vertexColor: "hit.color",
          position: "vec4f(hit.object_position, 1.0)",
          worldPosition: "vec4f(hit.position, 1.0)",
          normal: "vec4f(hit.object_normal, 1.0)",
          worldNormal: "vec4f(hit.normal, 1.0)"
        };
        const offset = binding.program.constants.length + slot * 4;
        const value =
          input.domain === "dynamic" || input.domain === "nonlocal"
            ? `vec4f(native_material_constant(base, ${offset}u), native_material_constant(base, ${offset + 1}u), native_material_constant(base, ${offset + 2}u), native_material_constant(base, ${offset + 3}u))`
            : values[input.name];
        if (value === undefined) {
          throw new RangeError(`Inline GI material input '${input.name}' requires an explicit hit semantic`);
        }
        const xValues: Record<string, string> = {
          uv0: "vec4f(hit.uv0 + hit.uv0_dx, 0.0, 0.0)",
          uv1: "vec4f(hit.uv1 + hit.uv1_dx, 0.0, 0.0)",
          position: "vec4f(hit.object_position + hit.object_dx, 1.0)",
          worldPosition: "vec4f(hit.position + hit.world_dx, 1.0)",
          vertexColor: "hit.color + hit.color_dx"
        };
        const yValues: Record<string, string> = {
          uv0: "vec4f(hit.uv0 + hit.uv0_dy, 0.0, 0.0)",
          uv1: "vec4f(hit.uv1 + hit.uv1_dy, 0.0, 0.0)",
          position: "vec4f(hit.object_position + hit.object_dy, 1.0)",
          worldPosition: "vec4f(hit.position + hit.world_dy, 1.0)",
          vertexColor: "hit.color + hit.color_dy"
        };
        const differentiated = surfaceFootprint && input.domain === "surface";
        const x = differentiated ? (xValues[input.name] ?? value) : value;
        const y = differentiated ? (yValues[input.name] ?? value) : value;
        return `inputs.center[${slot}u] = ${value}; inputs.x[${slot}u] = ${x}; inputs.y[${slot}u] = ${y};`;
      });
      const hashOffset = material.constants.length;
      functions.push(/* wgsl */ `
fn world_ray_gi_${index}(base: u32, hit: WorldRayMaterialInputs) -> vec3f {
  var inputs: world_ray_gi_${index}_NativeMaterialInputs;
  ${inputs.join("\n  ")}
  return world_ray_gi_${index}_native_gi_material(base, inputs);
}
fn world_ray_emissive_${index}(base: u32, hit: WorldRayMaterialInputs) -> vec3f {
  var inputs: world_ray_gi_${index}_NativeMaterialInputs;
  ${inputs.join("\n  ")}
  return world_ray_gi_${index}_native_gi_emissive(base, inputs);
}
fn world_ray_normal_${index}(base: u32, hit: WorldRayMaterialInputs) -> vec4f {
  var inputs: world_ray_gi_${index}_NativeMaterialInputs;
  ${inputs.join("\n  ")}
  return world_ray_gi_${index}_native_gi_normal(base, inputs);
}
fn world_ray_alpha_${index}(base: u32, hit: WorldRayMaterialInputs) -> f32 {
  var inputs: world_ray_gi_${index}_NativeMaterialInputs;
  ${inputs.join("\n  ")}
  return world_ray_gi_${index}_native_gi_alpha(base, inputs);
}
${
  material.alphaHash
    ? `fn world_ray_hash_${index}(base: u32, hit: WorldRayMaterialInputs) -> f32 {
  let domain = vec4f(${[0, 1, 2, 3].map((lane) => `native_material_constant(base, ${hashOffset + lane}u)`).join(", ")});
  return alpha_hash_point_threshold(hit.object_position, domain, hit.hash_seed);
}`
    : ""
}`);
    }
    if (
      material.constants.length <
        binding.program.constants.length +
          (binding.program.inputs.some((input) => input.domain === "dynamic" || input.domain === "nonlocal")
            ? Math.max(1, binding.program.inputs.length) * 4
            : 0) ||
      !material.constants.every(Number.isFinite)
    ) {
      throw new RangeError("WorldRay material constants must contain the complete finite native projection");
    }
    directoryRows.push({
      slot: material.materialSlot,
      program: program.index,
      base: constants.length,
      cutoff: material.alphaCutoff,
      hashed: !!material.alphaHash
    });
    for (const value of material.constants) {
      constants.push(value);
    }
    if (material.alphaHash) {
      validateAlphaHash(material.alphaHash);
      if (material.alphaCutoff === undefined) {
        throw new Error("WorldRay hashed material requires MASK routing");
      }
      constants.push(...material.alphaHash.domain);
    }
    virtualTextures ||= binding.program.virtualTextures === true;
  }
  const directory = new Uint32Array(Math.max(1, ...directoryRows.map((row) => row.slot + 1)) * 4);
  for (const row of directoryRows) {
    const cutoff = new Uint32Array(new Float32Array([row.cutoff ?? 0]).buffer)[0]!;
    directory.set(
      [row.program, row.base, cutoff, row.hashed ? 7 : row.cutoff === undefined ? 1 : 3],
      row.slot * 4
    );
  }
  const cases = programs.map(
    (program) => `case ${program.index}u: { return world_ray_gi_${program.index}(route.y, hit); }`
  );
  const coverageCases = programs.map(
    (program) =>
      `case ${program.index}u: { return world_ray_alpha_${program.index}(route.y, hit) >= ${
        program.hashed ? `world_ray_hash_${program.index}(route.y, hit)` : "bitcast<f32>(route.z)"
      }; }`
  );
  const source = /* wgsl */ `
${ALPHA_HASH_WGSL}
struct WorldRayMaterialInputs {
  position: vec3f,
  normal: vec3f,
  uv0: vec2f,
  uv1: vec2f,
  color: vec4f,
  object_position: vec3f,
  object_normal: vec3f,
  hash_seed: u32,
  ${
    surfaceFootprint
      ? `uv0_dx: vec2f, uv0_dy: vec2f, uv1_dx: vec2f, uv1_dy: vec2f,
  object_dx: vec3f, object_dy: vec3f, world_dx: vec3f, world_dy: vec3f,
  color_dx: vec4f, color_dy: vec4f,`
      : ""
  }
}
${definitions.join("\n")}
${functions.join("\n")}
fn world_ray_material(route: vec4u, hit: WorldRayMaterialInputs) -> vec3f {
  switch route.x {
    ${cases.join("\n    ")}
    default: { return vec3f(0.0); }
  }
}
fn world_ray_material_emissive(route: vec4u, hit: WorldRayMaterialInputs) -> vec3f {
  switch route.x {
    ${programs.map((program) => `case ${program.index}u: { return world_ray_emissive_${program.index}(route.y, hit); }`).join("\n    ")}
    default: { return vec3f(0.0); }
  }
}
fn world_ray_material_normal(route: vec4u, hit: WorldRayMaterialInputs) -> vec4f {
  switch route.x {
    ${programs.map((program) => `case ${program.index}u: { return world_ray_normal_${program.index}(route.y, hit); }`).join("\n    ")}
    default: { return vec4f(0.0, 0.0, 1.0, 0.0); }
  }
}
fn world_ray_material_coverage(route: vec4u, hit: WorldRayMaterialInputs) -> bool {
  if ((route.w & 2u) == 0u) { return route.w != 0u; }
  switch route.x {
    ${coverageCases.join("\n    ")}
    default: { return false; }
  }
}
`;
  return Object.freeze({
    source,
    entries: Object.freeze(entries),
    layoutEntries: Object.freeze(layoutEntries),
    constants: Float32Array.from(constants),
    directory,
    programs: programs.length,
    virtualTextures
  });
}
