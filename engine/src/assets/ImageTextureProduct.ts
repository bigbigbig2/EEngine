/** Immutable image delivery contract shared by ordinary and virtual textures. */
export type ImageTextureSemantic =
  | "color-rgb"
  | "color-rgba"
  | "normal-xy"
  | "data-rg"
  | "data-rgb"
  | "data-rgba"
  | "moment-xyz"
  | "scalar-r"
  | "exact-r";

export const IMAGE_TEXTURE_LIMITS = Object.freeze({
  directoryBytes: 8 * 1024 * 1024,
  items: 65536,
  imageBytes: 4 * 1024 * 1024,
  imageDimension: 2048,
  logicalDimension: 65536
});

export interface ImageTextureItem {
  readonly id: number;
  readonly plane: number;
  readonly mip: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly kind: "image" | "exact";
  readonly codec: "avif" | "png" | "raw" | "zstd";
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly sha256: string;
}

export interface ImageTexturePlane {
  readonly semantic: ImageTextureSemantic;
  readonly mode: "resident" | "virtual";
  readonly mips: "runtime" | "provided";
  readonly target: "bc7-rgb" | "bc7-rgba" | "bc5-rg" | "bc4-r" | "r8";
  readonly addressU: "clamp-to-edge" | "repeat" | "mirror-repeat";
  readonly addressV: "clamp-to-edge" | "repeat" | "mirror-repeat";
  readonly alphaScales: readonly number[];
  /** Exact source constants in UNORM8; null means the decoded channel is consumed. */
  readonly constants: readonly (number | null)[];
}

export interface ImageTextureDirectory {
  readonly schemaVersion: 5;
  readonly sourceRevision: string;
  readonly recipe: string;
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly quality: "high" | "extreme";
  /** Cutoff-specific derived alpha, preserved losslessly in the exact R8 plane. */
  readonly coverageProfile?: {
    readonly method: "nvtt-bilinear-coverage-v1" | "mean-alpha-v1";
    readonly cutoff?: number;
    readonly alphaFactor: 1;
    readonly addressU: ImageTexturePlane["addressU"];
    readonly addressV: ImageTexturePlane["addressV"];
  };
  readonly colorEncoding?: "premultiplied-linear-v1";
  /** Logical source channels retained by this product; physical remapping is cold compiler work. */
  readonly channelMask?: number;
  readonly channelMap?: readonly number[];
  readonly logicalSemantic?: ImageTextureSemantic;
  readonly planes: readonly ImageTexturePlane[];
  readonly items: readonly ImageTextureItem[];
}

export function imageMipCount(width: number, height: number): number {
  return 1 + Math.floor(Math.log2(Math.max(width, height)));
}

export function imageTarget(semantic: ImageTextureSemantic): ImageTexturePlane["target"] {
  switch (semantic) {
    case "color-rgb":
    case "data-rgb":
    case "moment-xyz":
      return "bc7-rgb";
    case "color-rgba":
    case "data-rgba":
      return "bc7-rgba";
    case "data-rg":
    case "normal-xy":
      return "bc5-rg";
    case "scalar-r":
      return "bc4-r";
    case "exact-r":
      return "r8";
    default:
      throw new Error("Unknown image texture semantic");
  }
}

export function imageCicp(semantic: ImageTextureSemantic): readonly [number, number, number] {
  if (semantic === "color-rgb" || semantic === "color-rgba") {
    return [1, 13, 6];
  }
  return semantic === "scalar-r" ? [1, 8, 6] : [1, 8, 0];
}

export function checkedImageInteger(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("Image texture integer exceeds its domain");
  }
  return value;
}

export function checkedImageHash(value: string): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error("Image texture SHA256 is malformed");
  }
}

export function checkedImageU64(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) {
    throw new Error("Image texture offset is not canonical u64");
  }
  const result = BigInt(value);
  if (result > 0xffffffffffffffffn) {
    throw new RangeError("Image texture u64 overflow");
  }
  return result;
}

export function validateImageTextureDirectory(directory: ImageTextureDirectory): void {
  if (directory.schemaVersion !== 5 || !["high", "extreme"].includes(directory.quality)) {
    throw new Error("Unsupported image texture product");
  }
  if (directory.channelMask !== undefined) checkedImageInteger(directory.channelMask, 1, 15);
  if (
    directory.channelMap &&
    (directory.channelMap.length !== 4 ||
      directory.channelMap.some((value) => !Number.isInteger(value) || value < 0 || value > 3))
  )
    throw new Error("Invalid logical channel remap");
  checkedImageHash(directory.sourceRevision);
  checkedImageHash(directory.recipe);
  checkedImageInteger(directory.width, 1, IMAGE_TEXTURE_LIMITS.logicalDimension);
  checkedImageInteger(directory.height, 1, IMAGE_TEXTURE_LIMITS.logicalDimension);
  if (directory.mipCount !== imageMipCount(directory.width, directory.height)) {
    throw new Error("Image texture must declare its full logical mip domain");
  }
  checkedImageInteger(directory.planes.length, 1, 16);
  checkedImageInteger(directory.items.length, 0, IMAGE_TEXTURE_LIMITS.items);
  const coverage = directory.coverageProfile;
  if (coverage && (
    !["nvtt-bilinear-coverage-v1", "mean-alpha-v1"].includes(coverage.method) ||
    (coverage.method === "nvtt-bilinear-coverage-v1" &&
      (coverage.cutoff === undefined || !Number.isFinite(coverage.cutoff) || coverage.cutoff <= 0 || coverage.cutoff > 1)) ||
    (coverage.method === "mean-alpha-v1" && (coverage.cutoff !== undefined || directory.colorEncoding !== "premultiplied-linear-v1")) ||
    coverage.alphaFactor !== 1 ||
    !directory.planes.some(plane => plane.semantic === "exact-r" && plane.mode === "resident" &&
      plane.mips === "provided" && plane.alphaScales.length === 0 &&
      plane.addressU === coverage.addressU && plane.addressV === coverage.addressV)
  )) {
    throw new Error("Derived coverage profile requires its complete resident exact alpha product");
  }
  if (directory.colorEncoding !== undefined && (directory.colorEncoding !== "premultiplied-linear-v1" ||
      directory.logicalSemantic !== "color-rgba" || coverage?.method !== "mean-alpha-v1" ||
      directory.planes[0]?.semantic !== "color-rgba" || directory.planes[0]?.target !== "bc7-rgba" ||
      (directory.channelMask !== undefined && directory.channelMask !== 15))) {
    throw new Error("Premultiplied color requires the mean-alpha RGBA product profile");
  }
  let metadataUpperBound = 512 + directory.planes.length * 512;
  const domains = new Map<string, ImageTextureItem[]>();

  for (const plane of directory.planes) {
    if (
      plane.target !== imageTarget(plane.semantic) ||
      !["resident", "virtual"].includes(plane.mode) ||
      !["runtime", "provided"].includes(plane.mips)
    ) {
      throw new Error("Image plane semantic/profile mismatch");
    }
    if (
      (plane.mode === "virtual" || plane.semantic === "moment-xyz" || plane.semantic === "exact-r") &&
      plane.mips !== "provided"
    ) {
      throw new Error("Special/virtual semantics require canonical provided mips");
    }
    for (const address of [plane.addressU, plane.addressV]) {
      if (!["clamp-to-edge", "repeat", "mirror-repeat"].includes(address)) {
        throw new Error("Unsupported image address mode");
      }
    }
    if (
      plane.constants.length !== 4 ||
      plane.alphaScales.length > directory.mipCount - 1 ||
      plane.alphaScales.some((value) => !Number.isFinite(value) || value < 0 || value > 16)
    ) {
      throw new Error("Invalid image channel/mip recipe");
    }
    for (const constant of plane.constants) {
      if (constant !== null) {
        checkedImageInteger(constant, 0, 255);
      }
    }
    if (plane.semantic === "normal-xy" && (plane.constants[2] !== 0 || plane.constants[3] !== 255)) {
      throw new Error("XY normal requires explicit restored B=0 and opaque alpha");
    }
    if (plane.mode === "virtual" && plane.alphaScales.length !== 0) {
      throw new Error("Virtual provided mips cannot request runtime alpha scaling");
    }
  }
  for (let index = 0; index < directory.items.length; index++) {
    const item = directory.items[index]!;
    if (item.id !== index) {
      throw new Error("Image item IDs must form the complete indexed domain");
    }
    checkedImageInteger(item.plane, 0, directory.planes.length - 1);
    checkedImageInteger(item.mip, 0, directory.mipCount - 1);
    checkedImageInteger(item.width, 1, IMAGE_TEXTURE_LIMITS.imageDimension);
    checkedImageInteger(item.height, 1, IMAGE_TEXTURE_LIMITS.imageDimension);
    const width = Math.max(1, Math.floor(directory.width / 2 ** item.mip));
    const height = Math.max(1, Math.floor(directory.height / 2 ** item.mip));
    checkedImageInteger(item.x, 0, width - item.width);
    checkedImageInteger(item.y, 0, height - item.height);
    checkedImageInteger(item.bytes, 1, IMAGE_TEXTURE_LIMITS.imageBytes);
    checkedImageHash(item.sha256);
    const plane = directory.planes[item.plane]!;
    if (
      item.x % 128 ||
      item.y % 128 ||
      (item.x + item.width !== width && item.width % 128) ||
      (item.y + item.height !== height && item.height % 128)
    ) {
      throw new Error("Image owners must respect the finite 128-texel spatial grid");
    }
    const exact = plane.semantic === "exact-r";
    if (
      item.kind !== (exact ? "exact" : "image") ||
      (exact ? !["raw", "zstd"].includes(item.codec) : !["avif", "png"].includes(item.codec)) ||
      item.decodedBytes !== item.width * item.height * (exact ? 1 : 4)
    ) {
      throw new Error("Image item encoded/decoded domain mismatch");
    }
    if (Object.hasOwn(item, "uri") || Object.hasOwn(item, "offset") || Object.hasOwn(item, "objectBytes")) {
      throw new Error("Image Product must not contain transport locations; recook source");
    }
    metadataUpperBound += 512;
    if (metadataUpperBound > IMAGE_TEXTURE_LIMITS.directoryBytes)
      throw new RangeError("Image metadata capacity exceeded");
    if (exact && item.codec === "raw" && item.bytes !== item.decodedBytes) {
      throw new Error("Raw exact image byte count mismatch");
    }
    if (
      plane.mips === "runtime" &&
      (item.mip !== 0 || item.x !== 0 || item.y !== 0 || item.width !== width || item.height !== height)
    ) {
      throw new Error("Runtime mip input must be one complete base image");
    }
    const key = `${item.plane}/${item.mip}`;
    const domain = domains.get(key) ?? [];
    domain.push(item);
    domains.set(key, domain);
  }
  // Sweep rows: exact area plus disjoint row intervals proves full rectangular coverage.
  for (let planeIndex = 0; planeIndex < directory.planes.length; planeIndex++) {
    const plane = directory.planes[planeIndex]!;
    if (imagePlaneConstant(plane)) {
      if (directory.items.some((item) => item.plane === planeIndex))
        throw new Error("Constant plane must not store payload");
      continue;
    }
    for (let mip = 0; mip < (plane.mips === "runtime" ? 1 : directory.mipCount); mip++) {
      const width = Math.max(1, Math.floor(directory.width / 2 ** mip));
      const height = Math.max(1, Math.floor(directory.height / 2 ** mip));
      const items = domains.get(`${planeIndex}/${mip}`) ?? [];
      const events = items.flatMap((item) => [item.y, item.y + item.height]).sort((a, b) => a - b);
      const active = new Set<ImageTextureItem>();
      const starts = [...items].sort((a, b) => a.y - b.y);
      let cursor = 0;
      let previousY = 0;
      for (const y of new Set(events)) {
        if (y > previousY) {
          const row = [...active].sort((a, b) => a.x - b.x);
          let end = 0;
          for (const item of row) {
            if (item.x !== end) {
              throw new Error("Image owner domain has a hole or overlap");
            }
            end += item.width;
          }
          if (end !== width) {
            throw new Error("Image owner domain does not cover the row");
          }
        }
        for (const item of active) {
          if (item.y + item.height === y) {
            active.delete(item);
          }
        }
        while (cursor < starts.length && starts[cursor]!.y === y) {
          active.add(starts[cursor++]!);
        }
        previousY = y;
      }
      if (previousY !== height || events[0] !== 0) {
        throw new Error("Image owner domain has missing rows");
      }
    }
  }
}

export function readImageTextureDirectory(bytes: Uint8Array): ImageTextureDirectory {
  checkedImageInteger(bytes.byteLength, 1, IMAGE_TEXTURE_LIMITS.directoryBytes);
  const directory = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  ) as ImageTextureDirectory;
  validateImageTextureDirectory(directory);
  return directory;
}

export function writeImageTextureDirectory(directory: ImageTextureDirectory): Uint8Array {
  validateImageTextureDirectory(directory);
  const bytes = new TextEncoder().encode(JSON.stringify(directory));
  checkedImageInteger(bytes.byteLength, 1, IMAGE_TEXTURE_LIMITS.directoryBytes);
  return bytes;
}

export async function imageTextureHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

/** Whole consumed mip domain, never just a base-image or single-tile claim. */
export function imagePlaneConstant(plane: ImageTexturePlane): boolean {
  const count =
    plane.target === "r8" || plane.target === "bc4-r"
      ? 1
      : plane.target === "bc5-rg"
        ? 2
        : plane.target === "bc7-rgba"
          ? 4
          : 3;
  return plane.constants.slice(0, count).every((value) => value !== null);
}
