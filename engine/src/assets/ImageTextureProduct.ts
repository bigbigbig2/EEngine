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
  | "exact-r"
  | "exact-rgba";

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
  readonly kind: "image" | "exact" | "bc-page" | "ntc-guided-bc" | "oprc-procedural-bc";
  readonly codec: "avif" | "png" | "raw" | "zstd";
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly sha256: string;
}

export interface ImageTexturePlane {
  readonly semantic: ImageTextureSemantic;
  readonly mode: "resident" | "virtual";
  readonly mips: "runtime" | "provided";
  readonly target: "bc7-rgb" | "bc7-rgba" | "bc5-rg" | "bc4-r" | "r8" | "rgba8";
  readonly addressU: "clamp-to-edge" | "repeat" | "mirror-repeat";
  readonly addressV: "clamp-to-edge" | "repeat" | "mirror-repeat";
  readonly alphaScales: readonly number[];
  /** Exact source constants in UNORM8; null means the decoded channel is consumed. */
  readonly constants: readonly (number | null)[];
}

export interface ImageTextureDirectory {
  readonly schemaVersion: 6;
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

export function imageTailFirst(width: number, height: number): number {
  let first = 0;
  while (Math.max(width, height) / 2 ** first >= 65) {
    first++;
  }
  return first;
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
    case "exact-rgba":
      return "rgba8";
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
  if (directory.schemaVersion !== 6 || !["high", "extreme"].includes(directory.quality)) {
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
  const tailFirst = imageTailFirst(directory.width, directory.height);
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
      (plane.mode === "virtual" ||
        plane.semantic === "moment-xyz" ||
        plane.semantic === "exact-r" ||
        plane.semantic === "exact-rgba") &&
      plane.mips !== "provided"
    ) {
      throw new Error("Special/virtual semantics require canonical provided mips");
    }
    if (plane.semantic === "exact-rgba" && plane.mode !== "resident") {
      throw new Error("Exact RGBA plane must remain resident");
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
    checkedImageInteger(item.bytes, 1, IMAGE_TEXTURE_LIMITS.imageBytes);
    checkedImageHash(item.sha256);
    const plane = directory.planes[item.plane]!;
    if (Object.hasOwn(item, "uri") || Object.hasOwn(item, "offset") || Object.hasOwn(item, "objectBytes")) {
      throw new Error("Image Product must not contain transport locations; recook source");
    }
    if (plane.mode === "virtual") {
      if (plane.target === "r8") {
        const expectedDecoded = 144 * 144;
        if (
          (item.kind !== "exact" && item.kind !== "bc-page") ||
          !["raw", "zstd"].includes(item.codec) ||
          item.width !== 144 ||
          item.height !== 144 ||
          item.mip > tailFirst ||
          item.decodedBytes !== expectedDecoded
        ) {
          throw new Error("Virtual exact page item encoded/decoded domain mismatch");
        }
        if (item.mip < tailFirst) {
          checkedImageInteger(item.x, 0, width - 1);
          checkedImageInteger(item.y, 0, height - 1);
          if (item.x % 128 || item.y % 128) {
            throw new Error("Virtual exact page must align to the 128-texel spatial grid");
          }
        } else if (item.x !== 0 || item.y !== 0) {
          throw new Error("Virtual exact tail page origin must be zero");
        }
        if (item.codec === "raw" && item.bytes !== item.decodedBytes) {
          throw new Error("Raw exact virtual page byte count mismatch");
        }
      } else if (item.kind === "bc-page") {
        // Legacy pre-encoded 144x144 BC virtual pages (BC4=10368B, BC5/BC7=20736B) remain readable.
        const expectedDecoded = plane.target === "bc4-r" ? 10368 : 20736;
        if (
          !["raw", "zstd"].includes(item.codec) ||
          item.width !== 144 ||
          item.height !== 144 ||
          item.mip > tailFirst ||
          item.decodedBytes !== expectedDecoded
        ) {
          throw new Error("Virtual BC page item encoded/decoded domain mismatch");
        }
        if (item.mip < tailFirst) {
          checkedImageInteger(item.x, 0, width - 1);
          checkedImageInteger(item.y, 0, height - 1);
          if (item.x % 128 || item.y % 128) {
            throw new Error("Virtual BC page must align to the 128-texel spatial grid");
          }
        } else if (item.x !== 0 || item.y !== 0) {
          throw new Error("Virtual BC tail page origin must be zero");
        }
        if (item.codec === "raw" && item.bytes !== item.decodedBytes) {
          throw new Error("Raw BC page byte count mismatch");
        }
      } else if (item.kind === "ntc-guided-bc") {
        // Card G.6b: RDO dual-gate TV-MicroNTC + u16 Guided-BC7 tile payload (never allowed on exact-r).
        if (
          !["raw", "zstd"].includes(item.codec) ||
          item.width < 4 ||
          item.height < 4 ||
          item.mip > tailFirst ||
          item.decodedBytes < 3760 ||
          item.decodedBytes > IMAGE_TEXTURE_LIMITS.imageBytes
        ) {
          throw new Error("Virtual MicroNTC guided-BC item encoded/decoded domain mismatch");
        }
        if (item.mip < tailFirst) {
          checkedImageInteger(item.x, 0, width - 1);
          checkedImageInteger(item.y, 0, height - 1);
          if (item.x % 128 || item.y % 128) {
            throw new Error("Virtual MicroNTC guided-BC page must align to the 128-texel spatial grid");
          }
        } else if (item.x !== 0 || item.y !== 0) {
          throw new Error("Virtual MicroNTC guided-BC tail page origin must be zero");
        }
        if (item.codec === "raw" && item.bytes !== item.decodedBytes) {
          throw new Error("Raw MicroNTC guided-BC page byte count mismatch");
        }
      } else if (item.kind === "oprc-procedural-bc") {
        if (
          !["raw", "zstd"].includes(item.codec) ||
          item.width !== 144 ||
          item.height !== 144 ||
          item.mip > tailFirst ||
          item.decodedBytes < 48 ||
          item.decodedBytes > IMAGE_TEXTURE_LIMITS.imageBytes
        ) {
          throw new Error("Virtual OPRC procedural-BC item encoded/decoded domain mismatch");
        }
        if (item.mip < tailFirst) {
          checkedImageInteger(item.x, 0, width - 1);
          checkedImageInteger(item.y, 0, height - 1);
          if (item.x % 128 || item.y % 128) {
            throw new Error("Virtual OPRC procedural-BC page must align to the 128-texel spatial grid");
          }
        } else if (item.x !== 0 || item.y !== 0) {
          throw new Error("Virtual OPRC procedural-BC tail page origin must be zero");
        }
        if (item.codec === "raw" && item.bytes !== item.decodedBytes) {
          throw new Error("Raw OPRC procedural-BC page byte count mismatch");
        }
      } else {
        if (
          item.kind !== "image" ||
          !["avif", "png"].includes(item.codec) ||
          item.mip > tailFirst
        ) {
          throw new Error("Virtual super-tile item encoded/decoded domain mismatch");
        }
        if (item.mip < tailFirst) {
          checkedImageInteger(item.x, 0, width - 1);
          checkedImageInteger(item.y, 0, height - 1);
          if (item.x % 512 || item.y % 512) {
            throw new Error("Virtual super-tile must align to the 512-texel spatial grid");
          }
          const tileCols = Math.min(4, Math.ceil((width - item.x) / 128));
          const tileRows = Math.min(4, Math.ceil((height - item.y) / 128));
          const expectedW = tileCols * 128 + 16;
          const expectedH = tileRows * 128 + 16;
          if (
            item.width !== expectedW ||
            item.height !== expectedH ||
            item.decodedBytes !== expectedW * expectedH * 4
          ) {
            throw new Error("Virtual super-tile dimensions/decoded bytes mismatch");
          }
        } else {
          if (
            item.x !== 0 ||
            item.y !== 0 ||
            item.width !== 144 ||
            item.height !== 144 ||
            item.decodedBytes !== 144 * 144 * 4
          ) {
            throw new Error("Virtual super-tile tail item dimensions/origin mismatch");
          }
        }
      }
    } else {
      checkedImageInteger(item.x, 0, width - item.width);
      checkedImageInteger(item.y, 0, height - item.height);
      if (
        item.x % 128 ||
        item.y % 128 ||
        (item.x + item.width !== width && item.width % 128) ||
        (item.y + item.height !== height && item.height % 128)
      ) {
        throw new Error("Image owners must respect the finite 128-texel spatial grid");
      }
      const exact = plane.semantic === "exact-r" || plane.semantic === "exact-rgba";
      const exactBytesPerPixel = plane.semantic === "exact-rgba" ? 4 : 1;
      if (
        item.kind !== (exact ? "exact" : "image") ||
        (exact ? !["raw", "zstd"].includes(item.codec) : !["avif", "png"].includes(item.codec)) ||
        item.decodedBytes !== item.width * item.height * (exact ? exactBytesPerPixel : 4)
      ) {
        throw new Error("Image item encoded/decoded domain mismatch");
      }
      if (exact && item.codec === "raw" && item.bytes !== item.decodedBytes) {
        throw new Error("Raw exact image byte count mismatch");
      }
    }
    metadataUpperBound += 52;
    if (metadataUpperBound > IMAGE_TEXTURE_LIMITS.directoryBytes)
      throw new RangeError("Image metadata capacity exceeded");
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
    if (plane.mode === "virtual") {
      let planeItemKind: ImageTextureItem["kind"] | null = null;
      for (const item of directory.items) {
        if (item.plane !== planeIndex) {
          continue;
        }
        if (planeItemKind === null) {
          planeItemKind = item.kind;
        } else if (
          item.kind !== planeItemKind &&
          !((item.kind === "bc-page" && planeItemKind === "ntc-guided-bc") ||
            (item.kind === "ntc-guided-bc" && planeItemKind === "bc-page"))
        ) {
          throw new Error("Virtual plane must not mix bc-page/ntc-guided-bc and super-tile image items");
        }
      }
      const cellStride =
        plane.target === "r8" ||
        planeItemKind === "bc-page" ||
        planeItemKind === "ntc-guided-bc" ||
        planeItemKind === "oprc-procedural-bc"
          ? 128
          : 512;
      for (let mip = 0; mip < directory.mipCount; mip++) {
        const items = domains.get(`${planeIndex}/${mip}`) ?? [];
        if (mip > tailFirst) {
          if (items.length !== 0) {
            throw new Error("Virtual plane must pack coarse levels into tailFirst");
          }
          continue;
        }
        if (mip === tailFirst) {
          if (items.length !== 1) {
            throw new Error("Virtual plane requires one packed tail page");
          }
          continue;
        }
        const width = Math.max(1, Math.floor(directory.width / 2 ** mip));
        const height = Math.max(1, Math.floor(directory.height / 2 ** mip));
        const columns = Math.ceil(width / cellStride);
        const rows = Math.ceil(height / cellStride);
        if (items.length !== columns * rows) {
          throw new Error("Virtual page/super-tile grid has missing or duplicate entries");
        }
        const seen = new Uint8Array(columns * rows);
        for (const item of items) {
          const tx = item.x / cellStride;
          const ty = item.y / cellStride;
          const idx = ty * columns + tx;
          if (tx >= columns || ty >= rows || seen[idx] !== 0) {
            throw new Error("Virtual page/super-tile grid has hole or overlap");
          }
          seen[idx] = 1;
        }
      }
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

const OEIM_MAGIC = 0x4d49454f;
const OEIM_HEADER_BYTES = 16;
const OEIM_ITEM_BYTES = 52;
const KIND_NAMES = ["image", "exact", "bc-page", "ntc-guided-bc", "oprc-procedural-bc"] as const;
const CODEC_NAMES = ["avif", "png", "raw", "zstd"] as const;

function hexToBytes32(hex: string): Uint8Array {
  checkedImageHash(hex);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytes32ToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function readImageTextureDirectory(bytes: Uint8Array): ImageTextureDirectory {
  checkedImageInteger(bytes.byteLength, OEIM_HEADER_BYTES, IMAGE_TEXTURE_LIMITS.directoryBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== OEIM_MAGIC || view.getUint32(4, true) !== 6) {
    throw new Error("Unsupported OEIM image texture directory");
  }
  const jsonBytes = view.getUint32(8, true);
  const itemCount = view.getUint32(12, true);
  checkedImageInteger(itemCount, 0, IMAGE_TEXTURE_LIMITS.items);
  if (jsonBytes < 2 || jsonBytes > bytes.byteLength - OEIM_HEADER_BYTES) {
    throw new Error("Invalid OEIM metadata extent");
  }
  const pad = (4 - (jsonBytes % 4)) % 4;
  const itemsOffset = OEIM_HEADER_BYTES + jsonBytes + pad;
  if (bytes.byteLength !== itemsOffset + itemCount * OEIM_ITEM_BYTES) {
    throw new Error("OEIM directory byte length mismatch");
  }
  for (let i = OEIM_HEADER_BYTES + jsonBytes; i < itemsOffset; i++) {
    if (bytes[i] !== 0) {
      throw new Error("OEIM directory padding must be zero");
    }
  }
  const meta = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(OEIM_HEADER_BYTES, OEIM_HEADER_BYTES + jsonBytes))
  ) as Record<string, unknown>;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || Object.hasOwn(meta, "items")) {
    throw new Error("OEIM metadata must be a plain object without items");
  }
  const items: ImageTextureItem[] = new Array(itemCount);
  for (let index = 0; index < itemCount; index++) {
    const at = itemsOffset + index * OEIM_ITEM_BYTES;
    const kindIndex = bytes[at + 50]!;
    const codecIndex = bytes[at + 51]!;
    const kind = KIND_NAMES[kindIndex];
    const codec = CODEC_NAMES[codecIndex];
    if (!kind || !codec) {
      throw new Error("OEIM item kind/codec out of range");
    }
    items[index] = {
      id: index,
      plane: bytes[at + 48]!,
      mip: bytes[at + 49]!,
      x: view.getUint16(at + 40, true),
      y: view.getUint16(at + 42, true),
      width: view.getUint16(at + 44, true),
      height: view.getUint16(at + 46, true),
      kind,
      codec,
      bytes: view.getUint32(at + 32, true),
      decodedBytes: view.getUint32(at + 36, true),
      sha256: bytes32ToHex(bytes.subarray(at, at + 32))
    };
  }
  const directory = { ...meta, items } as unknown as ImageTextureDirectory;
  validateImageTextureDirectory(directory);
  return directory;
}

export function writeImageTextureDirectory(directory: ImageTextureDirectory): Uint8Array {
  validateImageTextureDirectory(directory);
  const { items, ...metadata } = directory;
  const json = new TextEncoder().encode(JSON.stringify(metadata));
  const pad = (4 - (json.byteLength % 4)) % 4;
  const itemsOffset = OEIM_HEADER_BYTES + json.byteLength + pad;
  const totalBytes = itemsOffset + items.length * OEIM_ITEM_BYTES;
  checkedImageInteger(totalBytes, OEIM_HEADER_BYTES, IMAGE_TEXTURE_LIMITS.directoryBytes);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, OEIM_MAGIC, true);
  view.setUint32(4, 6, true);
  view.setUint32(8, json.byteLength, true);
  view.setUint32(12, items.length, true);
  out.set(json, OEIM_HEADER_BYTES);
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const at = itemsOffset + index * OEIM_ITEM_BYTES;
    const kindIndex = KIND_NAMES.indexOf(item.kind);
    const codecIndex = CODEC_NAMES.indexOf(item.codec);
    if (kindIndex < 0 || codecIndex < 0) {
      throw new Error("Unsupported OEIM item kind/codec");
    }
    out.set(hexToBytes32(item.sha256), at);
    view.setUint32(at + 32, item.bytes, true);
    view.setUint32(at + 36, item.decodedBytes, true);
    view.setUint16(at + 40, item.x, true);
    view.setUint16(at + 42, item.y, true);
    view.setUint16(at + 44, item.width, true);
    view.setUint16(at + 46, item.height, true);
    out[at + 48] = item.plane;
    out[at + 49] = item.mip;
    out[at + 50] = kindIndex;
    out[at + 51] = codecIndex;
  }
  return out;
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
        : plane.target === "bc7-rgba" || plane.target === "rgba8"
          ? 4
          : 3;
  return plane.constants.slice(0, count).every((value) => value !== null);
}
