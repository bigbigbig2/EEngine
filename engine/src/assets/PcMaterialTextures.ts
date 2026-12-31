import type { StandardMaterial } from "../material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../material/CanonicalMaterial.js";
import { snapshotAppearanceTexture } from "../material/AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../material/AppearanceMaterialDefinition.js";
import { selectAppearanceProductProgram } from "../material/AppearanceGraphCompiler.js";
import { Texture } from "../texture/Texture.js";
import { TextureFilterType } from "../texture/TextureFilterType.js";
import type { TextureImage } from "../texture/TextureImage.js";
import { ImageTextureSource } from "./ImageTextureSource.js";
import type { ImageTextureSemantic } from "./ImageTextureProduct.js";
import { imageTextureHash } from "./ImageTextureProduct.js";

export interface MaterialImagePreparationEvidence {
  readonly decodeMs: number;
  readonly encodeMs: number;
}

export const MATERIAL_TEXTURE_PROPERTIES = [
  "texture_albedo",
  "texture_normal",
  "texture_orm",
  "texture_emissive",
  "texture_occlusion",
  "texture_specular",
  "texture_specular_color",
  "texture_clearcoat",
  "texture_clearcoat_roughness",
  "texture_clearcoat_normal"
] as const;
type Property = (typeof MATERIAL_TEXTURE_PROPERTIES)[number];

export function materialTextureSemantic(property: Property): Exclude<ImageTextureSemantic, "exact-r" | "exact-rgba"> {
  if (property === "texture_albedo" || property === "texture_specular_color") {
    return "color-rgba";
  }
  if (property === "texture_emissive") {
    return "color-rgb";
  }
  if (property === "texture_normal" || property === "texture_clearcoat_normal") {
    return "normal-xy";
  }
  if (property === "texture_specular") {
    // KHR_materials_specular strength is linear A, independently of coverage.
    return "data-rgba";
  }
  return "data-rgb";
}

/** All live graph leaves, including user-authored graphs. Constant-dead maps do
 * not consume layers. This is publication-time CPU work, never a frame scan. */
export function materialTextureLeaves(material: StandardMaterial): readonly Texture[] {
  return [
    ...new Set(compileCanonicalMaterial(material).appearance.samples.map((sample) => sample.binding.texture))
  ];
}

/** Cold publication analysis. General shading alpha (for example specular A)
 * does not require a bit-exact coverage plane unless it reaches alpha output. */
export function materialExactAlphaLeaves(material: StandardMaterial): readonly Texture[] {
  const compiled = compileCanonicalMaterial(material);
  if (compiled.coverage !== "masked") {
    return [];
  }
  const coverage = selectAppearanceProductProgram(compiled.appearance, {
    alpha: compiled.appearance.outputs.alpha!
  });
  return [
    ...new Set(
      coverage.samples.filter((sample) => (sample.readMask & 8) !== 0).map((sample) => sample.binding.texture)
    )
  ];
}

/** Cold producer. It commits CPU material replacements only when the complete
 * batch is ready. Published materials own their image_source lifetime (close it
 * after unload); it remains open across GPU device replacement. */
export async function prepareMaterialTextureProducts(
  materials: readonly StandardMaterial[],
  signal?: AbortSignal,
  onCooked?: (evidence: MaterialImagePreparationEvidence) => void
): Promise<void> {
  const changes: Array<() => void> = [];
  const preparedImages = new Map<string, Map<string, Promise<ImageTextureSource>>>();
  const masks = new Map<Texture, number>();
  for (const material of materials)
    for (const sample of compileCanonicalMaterial(material).appearance.samples) {
      masks.set(sample.binding.texture, (masks.get(sample.binding.texture) ?? 0) | sample.readMask);
    }
  const preparedTextures = new Map<Texture, Map<string, Texture>>();
  const createdSources = new Set<ImageTextureSource>();
  const assertLive = () => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Texture preparation aborted", "AbortError");
    }
  };
  const prepare = async (
    texture: Texture,
    semantic: Exclude<ImageTextureSemantic, "exact-r" | "exact-rgba">,
    exactAlpha: boolean,
    coverageCutoff?: number
  ) => {
    assertLive();
    const existing = texture.image_source;
    if (existing) {
      const actual = existing.directory.logicalSemantic ?? existing.directory.planes[0]!.semantic;
      const colorCompatible = semantic.startsWith("color-") && actual.startsWith("color-");
      if (actual !== semantic && !colorCompatible && !(semantic === "normal-xy" && actual === "moment-xyz")) {
        throw new Error(`Image semantic '${actual}' cannot serve '${semantic}' without recooking`);
      }
      if (exactAlpha && !existing.directory.planes.some((plane) => plane.semantic === "exact-r")) {
        throw new Error("Covered material requires an exact R8 image plane; recook the source");
      }
      return texture;
    }
    const image = texture.image;
    if (!image) {
      throw new Error("Material texture has no image source or cold source");
    }
    const normalizedCutoff =
      exactAlpha && coverageCutoff !== undefined && Number.isFinite(coverageCutoff) && coverageCutoff > 0 && coverageCutoff < 1
        ? Math.fround(coverageCutoff)
        : undefined;
    const key = JSON.stringify([semantic, exactAlpha, masks.get(texture) ?? 15, normalizedCutoff ?? null]);
    const known = preparedTextures.get(texture)?.get(key);
    if (known) {
      return known;
    }
    const input = image.encoded_mime_type
      ? (image.source as ArrayBuffer).slice(0)
      : ((await imageRgba(image)).buffer as ArrayBuffer);
    const imageIdentity = JSON.stringify([
      await imageTextureHash(new Uint8Array(input)),
      image.encoded_mime_type ?? null,
      image.width,
      image.height
    ]);
    let products = preparedImages.get(imageIdentity);
    if (!products) {
      products = new Map();
      preparedImages.set(imageIdentity, products);
    }
    let pending = products.get(key);
    if (!pending) {
      if (image.encoded_mime_type && (image.source as ArrayBuffer).byteLength > 16 * 1024 * 1024) {
        throw new RangeError("Encoded Web image exceeds cold input capacity");
      }
      assertLive();
      const address = (value: number) =>
        value === 0
          ? ("clamp-to-edge" as const)
          : value === 2
            ? ("mirror-repeat" as const)
            : ("repeat" as const);
      pending = ImageTextureSource.importWeb(
        {
          input,
          mime: image.encoded_mime_type,
          width: image.width,
          height: image.height,
          semantic,
          exactAlpha,
          ...(normalizedCutoff !== undefined ? { coverageCutoff: normalizedCutoff } : {}),
          channelMask: masks.get(texture),
          addressU: "clamp-to-edge",
          addressV: "clamp-to-edge"
        },
        signal
      ).then(({ source, decodeMs }) => {
        createdSources.add(source);
        onCooked?.({ decodeMs, encodeMs: 0 });
        return source;
      });
      products.set(key, pending);
      pending.catch(() => {
        if (products!.get(key) === pending) {
          products!.delete(key);
        }
      });
    }
    const product = await pending;
    assertLive();
    const address = (value: number) =>
      value === 0
        ? ("clamp-to-edge" as const)
        : value === 2
          ? ("mirror-repeat" as const)
          : ("repeat" as const);
    const result = Texture.fromImageSource(
      product.withAddress(address(texture.wrapS), address(texture.wrapT))
    );
    for (const name of [
      "minFilter",
      "magFilter",
      "mipmapFilter",
      "wrapS",
      "wrapT",
      "wrapR",
      "dimensions"
    ] as const) {
      result[name] = texture[name];
    }
    result.label = texture.label;
    let textures = preparedTextures.get(texture);
    if (!textures) {
      textures = new Map();
      preparedTextures.set(texture, textures);
    }
    textures.set(key, result);
    return result;
  };
  try {
    for (const material of new Set(materials)) {
      const live = new Set(materialTextureLeaves(material));
      // The standard graph always exposes an alpha output. Only masked coverage
      // consumes an exact R8 plane; opaque/transparent materials must not demand
      // one merely because the base sample's readMask includes alpha.
      const compiled = compileCanonicalMaterial(material);
      const exactAlphaLeaves = new Set(materialExactAlphaLeaves(material));
      for (const property of MATERIAL_TEXTURE_PROPERTIES) {
        const texture = material[property];
        if (!texture || !live.has(texture)) {
          continue;
        }
        let semantic = materialTextureSemantic(property);
        if (
          semantic === "normal-xy" &&
          !texture.image_source &&
          texture.mipmapGenerationFilter === TextureFilterType.Linear
        ) {
          // Linear (un-renormalized) tangent-normal mip averaging preserves true Toksvig vector length
          // L = ||avg(n)|| <= 1 in BC7-RGB (same 16 B/block VRAM & bandwidth as BC5-RG), enabling
          // physically accurate distance Specular AA on high-frequency normal maps.
          semantic = "moment-xyz";
        }

        const exact = exactAlphaLeaves.has(texture);
        const cutoff =
          exact && material.alpha_method === "threshold"
            ? material.alpha_cutoff / Math.max(material.diffuse_color.a, 1e-4)
            : undefined;
        const result = await prepare(texture, semantic, exact, cutoff);
        changes.push(() => {
          material[property] = result;
        });
      }
      const definition = material.appearance_definition;
      if (definition?.graph) {
        const samples = compiled.appearance.samples;
        const nodes: import("../material/AppearanceGraph.js").AppearanceNode[] = [];
        let replaced = false;
        for (const node of definition.graph.nodes) {
          if (node.kind !== "texture") {
            nodes.push(node);
            continue;
          }
          const b = node.binding;
          const queries = samples.filter((sample) => sample.binding.texture === b.texture);
          if (queries.length === 0) {
            nodes.push(node);
            continue;
          }
          const exactAlpha = exactAlphaLeaves.has(b.texture);
          const existing = b.texture.image_source;
          if (
            existing &&
            (b.decode === "srgb-rgb") !== existing.directory.planes[0]!.semantic.startsWith("color-")
          ) {
            throw new Error("Custom graph decode does not match Texture Product transfer function");
          }
          const readsAlpha = queries.some((sample) => (sample.readMask & 8) !== 0);
          const semantic =
            existing?.directory.logicalSemantic ??
            existing?.directory.planes[0]!.semantic ??
            (b.decode === "srgb-rgb" ? "color-rgba" : readsAlpha ? "data-rgba" : "data-rgb");
          if (readsAlpha && semantic === "data-rgb") {
            throw new Error("Linear graph alpha requires a data-rgba product; recook the source");
          }
          if (semantic === "exact-r")
            throw new Error("Exact-only image cannot serve a general graph texture");
          const texture = semantic === "exact-rgba" ? b.texture : await prepare(b.texture, semantic, exactAlpha);
          const binding = snapshotAppearanceTexture(
            texture,
            b.decode,
            b.offset,
            b.scale,
            b.rotation,
            b.range,
            b.fallback
          );
          if (
            texture === b.texture &&
            binding.source === b.source &&
            binding.contentVersion === b.contentVersion &&
            binding.sampler.every((value, i) => value === b.sampler[i])
          ) {
            nodes.push(node);
            continue;
          }
          replaced = true;
          nodes.push({
            ...node,
            binding
          });
        }
        if (replaced)
          changes.push(() => {
            material.appearance_definition = new AppearanceMaterialDefinition(
              { ...definition.graph!, nodes },
              definition.products
            );
          });
      }
    }
    assertLive();
    for (const commit of changes) {
      commit();
    }
  } catch (error) {
    for (const source of createdSources) {
      source.close();
    }
    throw error;
  }
}

async function imageRgba(image: TextureImage): Promise<Uint8Array> {
  if (image.depth !== 1 || image.data_type !== "uint8") {
    throw new Error("Web material import requires a 2D uint8 image");
  }
  if (image.width < 1 || image.height < 1 || image.width > 2048 || image.height > 2048) {
    throw new RangeError("Web material import requires a bounded 1..2048 image");
  }
  const source = image.source;
  if (
    ArrayBuffer.isView(source) ||
    source instanceof ArrayBuffer ||
    (source && typeof source === "object" && "data" in source)
  ) {
    const data =
      source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : ArrayBuffer.isView(source)
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
          : (source as { data: ArrayLike<number> }).data;
    const channels = image.channel_count;
    if (channels < 1 || channels > 4 || data.length !== image.width * image.height * channels) {
      throw new Error("Raw image byte domain mismatch");
    }
    const rgba = new Uint8Array(image.width * image.height * 4);
    for (let pixel = 0; pixel < image.width * image.height; pixel++) {
      const at = pixel * channels;
      const out = pixel * 4;
      rgba[out] = data[at]!;
      rgba[out + 1] = channels > 1 ? data[at + 1]! : data[at]!;
      rgba[out + 2] = channels > 2 ? data[at + 2]! : data[at]!;
      rgba[out + 3] = channels > 3 ? data[at + 3]! : 255;
    }
    return rgba;
  }
  // Avoid the premultiplied 2D canvas round trip; the caller owns the bitmap.
  const frame = new VideoFrame(source as ImageBitmap, { timestamp: 0 });
  try {
    const rgba = new Uint8Array(image.width * image.height * 4);
    const layout = await frame.copyTo(rgba, {
      format: "RGBA",
      layout: [{ offset: 0, stride: image.width * 4 }]
    });
    if (layout.length !== 1 || layout[0]!.offset !== 0 || layout[0]!.stride !== image.width * 4) {
      throw new Error("Material image copy differs from its admitted RGBA layout");
    }
    return rgba;
  } finally {
    frame.close();
  }
}
