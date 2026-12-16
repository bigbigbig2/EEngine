import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { Texture } from "../texture/Texture.js";
import { compileCanonicalMaterial } from "../material/CanonicalMaterial.js";
import { selectAppearanceProductProgram } from "../material/AppearanceGraphCompiler.js";
import { materialExactAlphaLeaves } from "./PcMaterialTextures.js";

export interface TextureUsageProfile {
  readonly texture: number;
  readonly channelMask: number;
  readonly transferFunction: "srgb-rgb" | "linear-rgb" | "linear-alpha";
  readonly exactAlphaRequired: boolean;
  readonly normalSemantic: boolean;
  readonly coordinateInputs: readonly string[];
  readonly sampler: readonly number[];
  readonly offset: readonly [number, number];
  readonly scale: readonly [number, number];
  readonly rotation: number;
  readonly mipPolicy: "sampling-preserved";
}

export interface MaterialUsage {
  readonly schema: "eengine-material-usage-v1";
  readonly inputs: readonly string[];
  readonly textures: readonly TextureUsageProfile[];
  readonly geometry: {
    readonly attributeMask: number;
    readonly normalUvSet: -1 | 0 | 1;
    readonly uvWeights: readonly [number, number, number, number];
  };
}

/** Compile the existing native graph, retaining mutable parameters and all
 * declared variants. This is offline/publication work, never a frame scan. */
export function compileMaterialUsage(
  variants: readonly StandardMaterial[],
  textureIndex: (texture: Texture) => number
): MaterialUsage {
  const inputs = new Set<string>();
  const textures: TextureUsageProfile[] = [];
  let mask = 3;
  let normalUvSet: -1 | 0 | 1 = -1;
  let mixedNormalDomains = false;
  const uvWeights: [number, number, number, number] = [0.1, 0.1, 0.1, 0.1];
  for (const material of variants) {
    const program = compileCanonicalMaterial(material).appearance;
    const exact = new Set(materialExactAlphaLeaves(material));
    for (const input of program.inputs) {
      inputs.add(input.name);
      if (input.name === "uv0") mask |= 8;
      if (input.name === "uv1") mask |= 16;
      if (input.name === "uv2") throw new Error("Geometry product has no UV2 representation");
      if (input.name === "vertexColor") mask |= 32;
    }
    if (material.anisotropy_strength > 1e-4) {
      // OpenPBR 1.1 / Cycles Principled Anisotropy rotates around the authored UV tangent frame
      // even on untextured brushed metals; preserve Tangent (bit 4) and UV0 (bit 8) streams.
      mask |= 4 | 8;
      if (!mixedNormalDomains && normalUvSet === -1) {
        normalUvSet = 0;
      }
    }
    const normalRoots = Object.fromEntries(
      ["normalTS", "coatNormalTS"]
        .filter((name) => program.outputs[name] !== undefined)
        .map((name) => [name, program.outputs[name]!])
    );
    const normalTextures = new Set(
      Object.keys(normalRoots).length
        ? selectAppearanceProductProgram(program, normalRoots).samples.map((sample) => sample.binding.texture)
        : []
    );
    for (const sample of program.samples) {
      const coordinates = new Set<string>();
      const visited = new Set<number>();
      const pending = [...sample.uv];
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const instruction = program.instructions[id]!;
        if (instruction.kind === "input") coordinates.add(instruction.input!);
        pending.push(...instruction.args);
      }
      const texture = sample.binding.texture;
      const normal = normalTextures.has(texture);
      if (normal) {
        mask |= 4;
        const sets = [...coordinates].filter((name) => name === "uv0" || name === "uv1");
        if (sets.length !== 1) {
          mixedNormalDomains = true;
          normalUvSet = -1;
        } else if (!mixedNormalDomains) {
          const set = sets[0] === "uv0" ? 0 : 1;
          if (normalUvSet !== -1 && normalUvSet !== set) {
            // Preserve all live coordinates and the existing authored basis;
            // Usage does not replace the runtime's normal reconstruction.
            mixedNormalDomains = true;
            normalUvSet = -1;
          } else {
            normalUvSet = set;
          }
        }
      }
      for (const name of coordinates) {
        if (name !== "uv0" && name !== "uv1") continue;
        const set = name === "uv0" ? 0 : 1;
        for (let axis = 0; axis < 2; axis++)
          uvWeights[set * 2 + axis] = Math.max(
            uvWeights[set * 2 + axis]!,
            Math.fround(0.1 * Math.abs(sample.binding.scale[axis]!))
          );
      }
      const index = textureIndex(texture);
      if (!Number.isSafeInteger(index) || index < 0)
        throw new Error("Live texture has no compiler source identity");
      textures.push(
        Object.freeze({
          texture: index,
          channelMask: sample.readMask,
          transferFunction: sample.binding.decode,
          exactAlphaRequired: exact.has(texture),
          normalSemantic: normal,
          coordinateInputs: Object.freeze([...coordinates].sort()),
          sampler: sample.binding.sampler,
          offset: sample.binding.offset,
          scale: sample.binding.scale,
          rotation: sample.binding.rotation,
          mipPolicy: "sampling-preserved"
        })
      );
    }
  }
  return Object.freeze({
    schema: "eengine-material-usage-v1",
    inputs: Object.freeze([...inputs].sort()),
    textures: Object.freeze(textures),
    geometry: Object.freeze({ attributeMask: mask, normalUvSet, uvWeights: Object.freeze(uvWeights) })
  });
}
