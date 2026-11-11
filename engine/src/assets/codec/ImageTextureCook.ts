import {
  imageMipCount,
  imagePlaneConstant,
  checkedImageHash,
  checkedImageInteger,
  imageTarget,
  imageTextureHash,
  writeImageTextureDirectory,
  type ImageTextureDirectory,
  type ImageTextureItem,
  type ImageTexturePlane,
  type ImageTextureSemantic
} from "../ImageTextureProduct.js";

export interface CanonicalImageMip {
  readonly width: number;
  readonly height: number;
  /** Already oriented, straight alpha, sRGB color or unchanged linear data UNORM8. */
  readonly rgba: Uint8Array;
}

export interface ImageTextureCookRequest {
  readonly semantic: Exclude<ImageTextureSemantic, "exact-r">;
  readonly quality: "high" | "extreme";
  readonly mode: "resident" | "virtual";
  readonly mips: "runtime" | "provided";
  readonly inputs: readonly CanonicalImageMip[];
  readonly toolHash: string;
  /** Optional offline canonical decoder/filter build identity, before AVIF. */
  readonly canonicalToolHash?: string;
  readonly channelMask?: number;
  readonly scalarChannel?: 0 | 1 | 2 | 3;
  readonly exactCoverage?: readonly CanonicalImageMip[];
  readonly colorEncoding?: ImageTextureDirectory["colorEncoding"];
  readonly coverageProfile?: ImageTextureDirectory["coverageProfile"];
  /** Production alpha dependencies stay resident even when RGB is virtual.
   * Explicit virtual exact planes are available for non-coverage data consumers. */
  readonly exactMode?: "resident" | "virtual";
  readonly cellSize?: 128 | 256 | 512;
  readonly addressU?: ImageTexturePlane["addressU"];
  readonly addressV?: ImageTexturePlane["addressV"];
  readonly alphaScales?: readonly number[];
}

export interface ImageTextureCookSink {
  readonly imageCodec?: "avif" | "png";
  /** Offline-only independent encodes. Item order and the recipe are unchanged. */
  readonly encodeConcurrency?: number;
  /** Complete pinned native encoder; no BC intermediate, no internal image resize. */
  encodeAvif(
    input: CanonicalImageMip,
    semantic: ImageTextureSemantic,
    quality: "high" | "extreme"
  ): Promise<Uint8Array>;
  encodeExact?(input: Uint8Array): Promise<{ codec: "raw" | "zstd"; bytes: Uint8Array }>;
  /** Persist content-addressed immutable bytes before the directory can be published. */
  put(hash: string, bytes: Uint8Array, kind: "image" | "exact"): Promise<string>;
}

/** Cold-only canonical producer. The caller applies source ICC/orientation first; this function
 * never strips arbitrary metadata or derives special/VT mips from independent cells. */
export async function cookImageTexture(
  request: ImageTextureCookRequest,
  sink: ImageTextureCookSink
): Promise<{ directory: ImageTextureDirectory; bytes: Uint8Array }> {
  const base = request.inputs[0];
  const concurrency = sink.encodeConcurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new RangeError("Canonical encode concurrency must be 1..16");
  }
  if (!base) {
    throw new Error("Canonical base image is missing");
  }
  checkedImageInteger(base.width, 1, 65536);
  checkedImageInteger(base.height, 1, 65536);
  checkedImageHash(request.toolHash);
  if (request.canonicalToolHash !== undefined) checkedImageHash(request.canonicalToolHash);
  imageTarget(request.semantic);
  if (
    !["runtime", "provided"].includes(request.mips) ||
    !["resident", "virtual"].includes(request.mode) ||
    !["high", "extreme"].includes(request.quality)
  ) {
    throw new Error("Unsupported canonical image profile");
  }
  const mipCount = imageMipCount(base.width, base.height);
  if (
    request.inputs.length !== (request.mips === "runtime" ? 1 : mipCount) ||
    ((request.mode === "virtual" || request.semantic === "moment-xyz") && request.mips !== "provided")
  ) {
    throw new Error("Canonical producer requires the complete selected mip domain");
  }
  const validateInput = (input: CanonicalImageMip, level: number) => {
    const width = Math.max(1, Math.floor(base.width / 2 ** level));
    const height = Math.max(1, Math.floor(base.height / 2 ** level));
    if (
      !Number.isSafeInteger(width * height * 4) ||
      width < 1 ||
      height < 1 ||
      width > 65536 ||
      height > 65536 ||
      input.width !== width ||
      input.height !== height ||
      input.rgba.length !== width * height * 4
    ) {
      throw new Error("Canonical mip dimensions/bytes differ from logical domain");
    }
  };
  request.inputs.forEach(validateInput);
  if (request.exactCoverage) {
    if (request.exactCoverage.length !== mipCount) {
      throw new Error("Exact coverage requires all canonical mip levels");
    }
    request.exactCoverage.forEach(validateInput);
  }
  let semantic = request.semantic;
  const mask = request.channelMask ?? (request.semantic === "data-rgb" ? 7 : 15);
  checkedImageInteger(mask, 1, 15);
  if (request.semantic === "data-rgb" && mask & 8)
    throw new Error("RGB data cannot preserve a live alpha channel; request data-rgba");
  const scalar =
    !request.exactCoverage &&
    !semantic.startsWith("color-") &&
    !["normal-xy", "moment-xyz"].includes(semantic) &&
    (mask & (mask - 1)) === 0;
  const selectedChannels = [0, 1, 2, 3].filter((channel) => (mask & (1 << channel)) !== 0);
  const pair = !request.exactCoverage && semantic.startsWith("data-") && selectedChannels.length === 2;
  const scalarChannel = scalar ? Math.log2(mask) : (request.scalarChannel ?? 0);
  if (scalar) semantic = "scalar-r";
  if (pair) semantic = "data-rg";
  // Remove alpha only when it is exactly opaque at every supplied level.
  if (
    semantic === "color-rgba" &&
    request.inputs.every((input) => {
      for (let index = 3; index < input.rgba.length; index += 4) {
        if (input.rgba[index] !== 255) {
          return false;
        }
      }
      return true;
    })
  ) {
    semantic = "color-rgb";
  }
  const canonical = request.inputs.map((input) =>
    canonicalize(input, semantic, scalarChannel, request.mips === "runtime")
  );
  if (pair) {
    for (let mip = 0; mip < canonical.length; mip++) {
      const output = canonical[mip]!.rgba,
        source = request.inputs[mip]!.rgba;
      for (let at = 0; at < output.length; at += 4) {
        output[at] = source[at + selectedChannels[0]!]!;
        output[at + 1] = source[at + selectedChannels[1]!]!;
        output[at + 2] = 0;
        output[at + 3] = 255;
      }
    }
  }
  const sourceHashes: string[] = [];
  for (const input of canonical) {
    sourceHashes.push(await imageTextureHash(input.rgba));
  }
  const coverageHashes: string[] = [];
  for (const input of request.exactCoverage ?? []) {
    coverageHashes.push(await imageTextureHash(input.rgba));
  }
  const sourceRevision = await imageTextureHash(
    new TextEncoder().encode(
      JSON.stringify({
        width: base.width,
        height: base.height,
        sourceHashes,
        coverageHashes
      })
    )
  );
  const recipe = await imageTextureHash(
    new TextEncoder().encode(
      JSON.stringify({
        version: 5,
        canonical: "unorm8-oriented-straight-v1",
        sourceRevision,
        ...Object.fromEntries(
          Object.entries(request).filter(
            ([key]) => !["inputs", "exactCoverage", "addressU", "addressV"].includes(key)
          )
        )
      })
    )
  );
  const constants = exactConstants(canonical);
  const plane: ImageTexturePlane = {
    semantic,
    target: imageTarget(semantic),
    mode: request.mode,
    mips: request.mips,
    addressU: request.coverageProfile?.addressU ?? "clamp-to-edge",
    addressV: request.coverageProfile?.addressV ?? "clamp-to-edge",
    alphaScales: request.alphaScales ?? [],
    constants
  };
  const planes: ImageTexturePlane[] = [plane];
  const items: ImageTextureItem[] = [];
  const emit = async (inputs: readonly CanonicalImageMip[], planeIndex: number, exact: boolean) => {
    if (imagePlaneConstant(planes[planeIndex]!)) return;
    const jobs: {
      input: CanonicalImageMip;
      mip: number;
      x: number;
      y: number;
      width: number;
      height: number;
    }[] = [];
    const mode = planes[planeIndex]!.mode;
    const cell = exact
      ? mode === "virtual"
        ? (request.cellSize ?? 512)
        : 512
      : mode === "virtual"
        ? (request.cellSize ?? 512)
        : 2048;
    if (![128, 256, 512, 2048].includes(cell)) {
      throw new Error("Unsupported canonical owner grid");
    }
    for (let mip = 0; mip < inputs.length; mip++) {
      const input = inputs[mip]!;
      if (request.mips === "runtime" && (input.width > cell || input.height > cell)) {
        throw new Error("Large runtime base requires explicit large-input capability or provided mips");
      }
      for (let y = 0; y < input.height; y += cell) {
        for (let x = 0; x < input.width; x += cell) {
          const width = Math.min(cell, input.width - x);
          const height = Math.min(cell, input.height - y);
          if (items.length + jobs.length >= 65536) {
            throw new RangeError("Cooked image item count exceeds capacity");
          }
          jobs.push({ input, mip, x, y, width, height });
        }
      }
    }
    const baseId = items.length;
    const results = new Array<ImageTextureItem>(jobs.length);
    let next = 0;
    let failure: unknown;
    let failed = false;
    const consume = async (): Promise<void> => {
      while (!failed && next < jobs.length) {
        const index = next++;
        const { input, mip, x, y, width, height } = jobs[index]!;
        try {
          const rgba = new Uint8Array(width * height * 4);
          for (let row = 0; row < height; row++) {
            const offset = ((y + row) * input.width + x) * 4;
            rgba.set(input.rgba.subarray(offset, offset + width * 4), row * width * 4);
          }
          let payload: Uint8Array;
          let exactCodec: "raw" | "zstd" = "raw";
          if (exact) {
            payload = new Uint8Array(width * height);
            for (let index = 0; index < payload.length; index++) {
              payload[index] = rgba[index * 4 + 3]!;
            }
            if (sink.encodeExact) {
              const encoded = await sink.encodeExact(payload);
              if (encoded.bytes.length < payload.length) {
                payload = encoded.bytes;
                exactCodec = encoded.codec;
              }
            }
          } else {
            payload = await sink.encodeAvif({ width, height, rgba }, semantic, request.quality);
          }
          if (payload.byteLength < 1 || payload.byteLength > 4 * 1024 * 1024) {
            throw new RangeError("Cooked image item exceeds the selected encoded/item capacity");
          }
          const sha256 = await imageTextureHash(payload);
          await sink.put(sha256, payload, exact ? "exact" : "image");
          results[index] = {
            id: baseId + index,
            plane: planeIndex,
            mip,
            x,
            y,
            width,
            height,
            kind: exact ? "exact" : "image",
            codec: exact ? exactCodec : (sink.imageCodec ?? "avif"),
            bytes: payload.byteLength,
            decodedBytes: width * height * (exact ? 1 : 4),
            sha256
          };
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, consume));
    if (failed) throw failure;
    for (const item of results) items.push(item);
  };
  await emit(canonical, 0, false);
  if (request.exactCoverage) {
    planes.push({
      ...plane,
      semantic: "exact-r",
      target: "r8",
      mode: request.exactMode ?? "resident",
      mips: "provided",
      constants: [exactConstants(request.exactCoverage)[3]!, 0, 0, 255]
    });
    await emit(request.exactCoverage, 1, true);
  }
  const directory: ImageTextureDirectory = {
    schemaVersion: 5,
    sourceRevision,
    recipe,
    width: base.width,
    height: base.height,
    mipCount,
    quality: request.quality,
    ...(request.colorEncoding ? { colorEncoding: request.colorEncoding } : {}),
    ...(request.coverageProfile ? { coverageProfile: request.coverageProfile } : {}),
    channelMask: mask,
    channelMap: [0, 1, 2, 3].map((channel) =>
      scalar && channel === scalarChannel
        ? 0
        : pair && selectedChannels.includes(channel)
          ? selectedChannels.indexOf(channel)
          : channel
    ),
    logicalSemantic: request.semantic,
    planes,
    items
  };
  return { directory, bytes: writeImageTextureDirectory(directory) };
}

function canonicalize(
  input: CanonicalImageMip,
  semantic: ImageTextureSemantic,
  channel: number,
  normalizeNormal: boolean
): CanonicalImageMip {
  if (!Number.isInteger(channel) || channel < 0 || channel > 3) {
    throw new Error("Invalid scalar source channel");
  }
  const rgba = input.rgba.slice();
  for (let index = 0; index < rgba.length; index += 4) {
    if (semantic === "scalar-r") {
      const scalar = input.rgba[index + channel]!;
      rgba[index] = scalar;
      rgba[index + 1] = scalar;
      rgba[index + 2] = scalar;
    } else if (semantic === "normal-xy") {
      if (normalizeNormal) {
        // Runtime base input is source XYZ; provided chains are already canonical XY.
        // Their unused B=0 is not a negative source-Z hemisphere.
        const x = input.rgba[index]! * (2 / 255) - 1;
        const y = input.rgba[index + 1]! * (2 / 255) - 1;
        const z = input.rgba[index + 2]! * (2 / 255) - 1;
        const length = Math.hypot(x, y, z);
        if (z < 0 || length < 1e-12) {
          throw new Error("Unit tangent normal cannot discard negative hemisphere or zero direction");
        }
        rgba[index] = Math.round(((x / length) * 0.5 + 0.5) * 255);
        rgba[index + 1] = Math.round(((y / length) * 0.5 + 0.5) * 255);
      }
      rgba[index + 2] = 0;
    }
    if (semantic !== "color-rgba" && semantic !== "data-rgba") {
      rgba[index + 3] = 255;
    }
  }
  return { width: input.width, height: input.height, rgba };
}

function exactConstants(inputs: readonly CanonicalImageMip[]): (number | null)[] {
  const result: (number | null)[] = Array.from(inputs[0]!.rgba.subarray(0, 4));
  for (const input of inputs) {
    for (let index = 0; index < input.rgba.length; index++) {
      const channel = index % 4;
      if (input.rgba[index] !== result[channel]) {
        result[channel] = null;
      }
    }
  }
  return result;
}
