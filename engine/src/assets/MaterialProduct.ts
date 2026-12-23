import { StandardMaterial } from "../material/StandardMaterial.js";
import { validateAlphaHash } from "../material/AlphaHash.js";
import { compileCanonicalMaterial } from "../material/CanonicalMaterial.js";
import { lowerStandardAppearanceGraph } from "../material/StandardAppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../material/AppearanceMaterialDefinition.js";
import {
  snapshotAppearanceTexture,
  type AppearanceNode,
  type AppearanceTextureBinding
} from "../material/AppearanceGraph.js";
import { Texture } from "../texture/Texture.js";
import { materialTextureLeaves, MATERIAL_TEXTURE_PROPERTIES } from "./PcMaterialTextures.js";
import type { ImageTextureSource } from "./ImageTextureSource.js";
import { imageTextureHash, checkedImageHash } from "./ImageTextureProduct.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";

type StoredNode =
  | Exclude<AppearanceNode, { kind: "texture" }>
  | {
      readonly kind: "texture";
      readonly width: 4;
      readonly uv: number;
      readonly binding: Pick<AppearanceTextureBinding, "decode" | "range" | "fallback"> & {
        readonly slot: number;
      };
    };
interface Definition {
  readonly nodes: readonly StoredNode[];
  readonly outputs: Readonly<Record<string, number>>;
  readonly unlit: boolean;
  readonly alphaMode: number;
  readonly side: number;
  readonly standardSlots?: readonly number[];
}
interface Binding {
  readonly image: string | null;
  readonly sampler: number;
  readonly transform: number;
}
export interface MaterialProduct {
  readonly schema: "eengine-material-product-v1";
  readonly definitions: readonly Definition[];
  readonly parameters: readonly (readonly (readonly number[])[])[];
  readonly samplers: readonly (readonly number[])[];
  readonly transforms: readonly (readonly number[])[];
  readonly bindings: readonly (readonly Binding[])[];
  /** Application identities remain independent even when every byte is interned. */
  readonly instances: readonly {
    readonly definition: number;
    readonly parameters: number;
    readonly bindings: number;
    readonly alphaCutoff: number;
    readonly alphaHash?: import("../material/AlphaHash.js").AlphaHashProfile;
    /** Card G.5: optional general optical medium metadata (omitted when default clear/zero absorption). */
    readonly optical?: Readonly<{
      readonly attenuationColor: readonly [number, number, number];
      readonly attenuationDistance: number | null;
      readonly thicknessFactor: number;
    }>;
    /** Optional Oren-Nayar / EON diffuse roughness in (0, 1] (omitted when 0). */
    readonly diffuseRoughness?: number;
  }[];
}

export function productJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (value === undefined || (typeof value === "number" && !Number.isFinite(value)))
      throw new Error("Invalid product JSON value");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(productJson).join(",")}]`;
  return `{${Object.keys(value)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${productJson((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}
export const productBytes = (value: unknown): Uint8Array => new TextEncoder().encode(productJson(value));
export const productHash = (value: unknown): Promise<string> => imageTextureHash(productBytes(value));
const numericFields = [
  "alpha_cutoff",
  "normal_scale",
  "roughness_factor",
  "metallic_factor",
  "transmission_factor",
  "ior_factor",
  "specular_factor",
  "clearcoat_factor",
  "clearcoat_roughness_factor",
  "clearcoat_normal_scale",
  "translucency_weight"
] as const;
const colorFields = [
  "diffuse_color",
  "specular_color_factor",
  "emissive_factor",
  "translucency_color"
] as const;
const uvFields = [
  "base_color",
  "normal",
  "orm",
  "emissive",
  "occlusion",
  "specular",
  "specular_color",
  "clearcoat",
  "clearcoat_roughness",
  "clearcoat_normal"
] as const;

function standardValues(material: StandardMaterial): number[] {
  const values = numericFields.map((key) => material[key]);
  for (const key of colorFields) {
    const c = material[key];
    values.push(c.r, c.g, c.b, c.a);
  }
  values.push(material.ambient_factors.a, material.ambient_factors.b);
  for (const name of uvFields)
    values.push((material as unknown as Record<string, number>)[`${name}_uv_set`]!);
  return values.map(floatBits);
}

function floatBits(value: number): number {
  const data = new DataView(new ArrayBuffer(4));
  data.setFloat32(0, value, true);
  if (!Number.isFinite(data.getFloat32(0, true))) throw new Error("Material value exceeds finite F32");
  return data.getUint32(0, true);
}
function bitsFloat(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new Error("Malformed material F32 bits");
  const data = new DataView(new ArrayBuffer(4));
  data.setUint32(0, value, true);
  const number = data.getFloat32(0, true);
  if (!Number.isFinite(number)) throw new Error("Nonfinite material parameter");
  return number;
}

/** Existing graph language only: intern code, parameter bytes and bindings independently. */
export function compileMaterialProduct(
  materials: readonly StandardMaterial[],
  image: (texture: Texture, decode: AppearanceTextureBinding["decode"]) => string
): MaterialProduct {
  const definitions: Definition[] = [],
    parameters: number[][][] = [],
    samplers: number[][] = [],
    transforms: number[][] = [],
    bindings: Binding[][] = [];
  const indices = new WeakMap<object, Map<string, number>>();
  const intern = <T>(table: T[], value: T): number => {
    let map = indices.get(table);
    if (!map) {
      map = new Map();
      indices.set(table, map);
    }
    const key = productJson(value),
      previous = map.get(key);
    if (previous !== undefined) return previous;
    map.set(key, table.length);
    table.push(value);
    return table.length - 1;
  };
  const instances = materials.map((material) => {
    const compiled = compileCanonicalMaterial(material);
    if (material.appearance_definition?.products.length)
      throw new Error(
        "Material Product source must contain its graph; portable baked fields require explicit product references"
      );
    const graph =
      material.appearance_definition?.graph ?? lowerStandardAppearanceGraph(material, compiled.samples);
    const live = new Set(materialTextureLeaves(material));
    const values: number[][] = [],
      textures: Binding[] = [];
    const nodes: StoredNode[] = graph.nodes.map((node) => {
      values.push(node.kind === "parameter" ? node.value.map(floatBits) : []);
      if (node.kind === "parameter") return { ...node, value: node.value.map(() => 0) };
      if (node.kind === "constant") return { ...node, value: node.value.map(floatBits) };
      if (node.kind !== "texture") return node;
      const b = node.binding;
      const id = live.has(b.texture) ? image(b.texture, b.decode) : null;
      if (id !== null) checkedImageHash(id);
      const slot = textures.length;
      textures.push({
        image: id,
        sampler: intern(samplers, [...b.sampler]),
        transform: intern(transforms, [...b.offset, ...b.scale, b.rotation])
      });
      return {
        kind: "texture",
        width: 4,
        uv: node.uv,
        binding: { slot, decode: b.decode, range: b.range, fallback: b.fallback }
      };
    });
    let standardSlots: number[] | undefined;
    if (!material.appearance_definition?.graph) {
      standardSlots = MATERIAL_TEXTURE_PROPERTIES.map((property) => {
        const texture = material[property];
        if (!texture || !live.has(texture)) return -1;
        const node = graph.nodes.findIndex(
          (node) => node.kind === "texture" && node.binding.texture === texture
        );
        return node < 0 ? -1 : (nodes[node] as Extract<StoredNode, { kind: "texture" }>).binding.slot;
      });
      values.push(standardValues(material));
    }
    return {
      definition: intern(definitions, {
        nodes,
        outputs: graph.outputs,
        unlit: material.is_unlit,
        alphaMode: material.transparency_mode,
        side: material.draw_side,
        ...(standardSlots ? { standardSlots } : {})
      }),
      parameters: intern(parameters, values),
      bindings: intern(bindings, textures),
      ...(material.alpha_method === "hashed" ? {
        alphaHash: { scale: material.alpha_hash_scale, domain: [...material.alpha_hash_domain] as [number, number, number, number],
          ...(material.alpha_hash_max_lod < 32 ? { maxLod: material.alpha_hash_max_lod } : {}) }
      } : {}),
      alphaCutoff: material.alpha_cutoff,
      ...(material.thickness_factor > 0 ||
      (Number.isFinite(material.attenuation_distance) && material.attenuation_distance > 0) ||
      material.attenuation_color.r !== 1 ||
      material.attenuation_color.g !== 1 ||
      material.attenuation_color.b !== 1
        ? {
            optical: {
              attenuationColor: [
                material.attenuation_color.r,
                material.attenuation_color.g,
                material.attenuation_color.b
              ] as const,
              attenuationDistance:
                Number.isFinite(material.attenuation_distance) && material.attenuation_distance > 0
                  ? material.attenuation_distance
                  : null,
              thicknessFactor: Math.max(0, material.thickness_factor)
            }
          }
        : {}),
      ...(material.diffuse_roughness_factor > 0
        ? { diffuseRoughness: Math.min(1, Math.max(0, Math.fround(material.diffuse_roughness_factor))) }
        : {})
    };
  });
  return {
    schema: "eengine-material-product-v1",
    definitions,
    parameters,
    samplers,
    transforms,
    bindings,
    instances
  };
}

export function instantiateMaterialProduct(
  product: MaterialProduct,
  images: ReadonlyMap<string, ImageTextureSource>,
  selected: readonly number[] = product.instances.map((_, index) => index)
): StandardMaterial[] {
  if (
    product.schema !== "eengine-material-product-v1" ||
    product.instances.length > 65536 ||
    product.definitions.length > 65536
  )
    throw new Error("Invalid Material Product capacity/schema");
  return selected.map((index) => {
    const instance = product.instances[index];
    if (!instance) throw new Error("Material instance is outside its product dictionary");
    const definition = product.definitions[instance.definition],
      values = product.parameters[instance.parameters],
      bindings = product.bindings[instance.bindings];
    if (
      !definition ||
      !values ||
      !bindings ||
      values.length !== definition.nodes.length + (definition.standardSlots ? 1 : 0) ||
      definition.nodes.length > 16384
    )
      throw new Error("Incomplete Material Product tables");
    if (![0, 1, 2].includes(definition.side) || ![0, 1, 2].includes(definition.alphaMode))
      throw new Error("Unsupported Material Product raster state");
    const material = new StandardMaterial();
    material.is_unlit = definition.unlit;
    material.transparency_mode = definition.alphaMode;
    material.draw_side = definition.side;
    if (!Number.isFinite(instance.alphaCutoff)) throw new Error("Invalid material coverage cutoff");
    material.alpha_cutoff = instance.alphaCutoff;
    if (instance.alphaHash) {
      validateAlphaHash(instance.alphaHash);
      material.alpha_method = "hashed";
      material.alpha_hash_scale = instance.alphaHash.scale;
      material.alpha_hash_max_lod = instance.alphaHash.maxLod ?? 32;
      material.alpha_hash_domain = [...instance.alphaHash.domain];
    }
    if (instance.optical) {
      material.attenuation_color.setRGB(
        instance.optical.attenuationColor[0] ?? 1,
        instance.optical.attenuationColor[1] ?? 1,
        instance.optical.attenuationColor[2] ?? 1
      );
      material.attenuation_distance =
        instance.optical.attenuationDistance !== null && instance.optical.attenuationDistance > 0
          ? instance.optical.attenuationDistance
          : Infinity;
      material.thickness_factor = Math.max(0, instance.optical.thicknessFactor ?? 0);
    }
    if (instance.diffuseRoughness !== undefined) {
      if (!Number.isFinite(instance.diffuseRoughness) || instance.diffuseRoughness < 0 || instance.diffuseRoughness > 1)
        throw new Error("Invalid material diffuse roughness");
      material.diffuse_roughness_factor = instance.diffuseRoughness;
    }
    const nodes: AppearanceNode[] = definition.nodes.map((node, index) => {
      if (node.kind === "parameter") return { ...node, value: values[index]!.map(bitsFloat) };
      if (node.kind === "constant") return { ...node, value: node.value.map(bitsFloat) };
      if (node.kind !== "texture") return node;
      const b = bindings[node.binding.slot];
      if (!b) throw new Error("Missing material texture binding");
      const sampler = product.samplers[b.sampler],
        transform = product.transforms[b.transform];
      if (
        !sampler ||
        sampler.length !== 9 ||
        !transform ||
        transform.length !== 5 ||
        ![...sampler, ...transform].every(Number.isFinite)
      )
        throw new Error("Invalid material sampler/transform");
      const original = b.image === null ? undefined : images.get(b.image);
      const address = (value: number) =>
        value === 0
          ? ("clamp-to-edge" as const)
          : value === 2
            ? ("mirror-repeat" as const)
            : ("repeat" as const);
      const source = original?.withAddress(address(sampler[4]!), address(sampler[5]!));
      if (b.image !== null && !source) throw new Error("Material image dependency is missing");
      const texture = source ? Texture.fromImageSource(source) : new Texture();
      [
        texture.flags,
        texture.minFilter,
        texture.magFilter,
        texture.mipmapFilter,
        texture.wrapS,
        texture.wrapT,
        texture.wrapR,
        texture.dimensions,
        texture.mipmapGenerationFilter
      ] = sampler as [number, number, number, number, number, number, number, number, number];
      return {
        kind: "texture",
        width: 4,
        uv: node.uv,
        binding: snapshotAppearanceTexture(
          texture,
          node.binding.decode,
          [transform[0]!, transform[1]!],
          [transform[2]!, transform[3]!],
          transform[4]!,
          node.binding.range,
          node.binding.fallback
        )
      };
    });
    if (definition.standardSlots) {
      if (definition.standardSlots.length !== MATERIAL_TEXTURE_PROPERTIES.length)
        throw new Error("Invalid standard material slots");
      const state = values.at(-1)!.map(bitsFloat);
      let cursor = 0;
      if (state.length !== numericFields.length + colorFields.length * 4 + 2 + uvFields.length)
        throw new Error("Invalid standard material parameter block");
      for (const key of numericFields) material[key] = state[cursor++]!;
      for (const key of colorFields) {
        material[key].set(state[cursor++]!, state[cursor++]!, state[cursor++]!, state[cursor++]!);
      }
      material.ambient_factors.a = state[cursor++]!;
      material.ambient_factors.b = state[cursor++]!;
      for (const name of uvFields)
        (material as unknown as Record<string, number>)[`${name}_uv_set`] = state[cursor++]!;
      definition.standardSlots.forEach((slot, role) => {
        if (slot < 0) return;
        const nodeIndex = definition.nodes.findIndex(
          (node) => node.kind === "texture" && node.binding.slot === slot
        );
        const node = nodes[nodeIndex];
        if (!node || node.kind !== "texture") throw new Error("Missing standard material slot");
        material[MATERIAL_TEXTURE_PROPERTIES[role]!] = node.binding.texture;
        const name = uvFields[role]!,
          target = material as unknown as Record<string, unknown>;
        target[`${name}_uv_offset`] = [...node.binding.offset];
        target[`${name}_uv_scale`] = [...node.binding.scale];
        target[`${name}_uv_rotation`] = node.binding.rotation;
      });
    } else {
      material.appearance_definition = new AppearanceMaterialDefinition({
        nodes,
        outputs: definition.outputs
      });
    }
    compileCanonicalMaterial(material);
    return material;
  });
}
