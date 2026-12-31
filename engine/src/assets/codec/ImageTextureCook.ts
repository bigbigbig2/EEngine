import {
  imageMipCount,
  imageTailFirst,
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
import {
  IMAGE_PAGE_GUTTER,
  IMAGE_PAGE_INTERIOR,
  IMAGE_PAGE_SIZE,
  IMAGE_SUPER_TILE_PAGES,
  IMAGE_TAIL_ORIGINS
} from "../ImageTexturePages.js";
import {
  checkMicroNtcEligibility,
  encodeMicroNtcTileRdo,
  verifySuperTileSkirtConsistency,
  type ImageCookProfile,
  type MicroNtcRdoDecision,
  type MicroNtcTilePayload
} from "./MicroNtcGuidedBc.js";

export interface CanonicalImageMip {
  readonly width: number;
  readonly height: number;
  /** Already oriented, straight alpha, sRGB color or unchanged linear data UNORM8. */
  readonly rgba: Uint8Array;
}

export interface BcPageCookSpec {
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly tailFirst: number;
  readonly target: ImageTexturePlane["target"];
  readonly addressU: ImageTexturePlane["addressU"];
  readonly addressV: ImageTexturePlane["addressV"];
  readonly quality: "high" | "extreme";
  readonly perceptual: boolean;
  readonly constants: readonly (number | null)[];
  readonly inputs: readonly CanonicalImageMip[];
}

export interface BcPageCookOutput {
  readonly mip: number;
  readonly x: number;
  readonly y: number;
  readonly codec: "raw" | "zstd";
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly sha256: string;
}

export interface ImageTextureCookRequest {
  readonly semantic: Exclude<ImageTextureSemantic, "exact-r" | "exact-rgba">;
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
  encodeAvif?(
    input: CanonicalImageMip,
    semantic: ImageTextureSemantic,
    quality: "high" | "extreme"
  ): Promise<Uint8Array>;
  encodeExact?(input: Uint8Array): Promise<{ codec: "raw" | "zstd"; bytes: Uint8Array }>;
  encodeBcPlane?(spec: BcPageCookSpec): Promise<readonly BcPageCookOutput[]>;
  encodeBcPage?(
    input: CanonicalImageMip,
    target: ImageTexturePlane["target"]
  ): Promise<{ codec: "raw" | "zstd"; bytes: Uint8Array }>;
  /** Persist content-addressed immutable bytes before the directory can be published. */
  put(hash: string, bytes: Uint8Array, kind: "image" | "exact" | "bc-page" | "ntc-guided-bc"): Promise<string>;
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
  if (
    request.coverageProfile &&
    ((request.addressU !== undefined && request.addressU !== request.coverageProfile.addressU) ||
      (request.addressV !== undefined && request.addressV !== request.coverageProfile.addressV))
  ) {
    throw new Error("Coverage profile address modes differ from texture address modes");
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
        version: 6,
        canonical: "unorm8-oriented-straight-v1",
        sourceRevision,
        ...Object.fromEntries(
          Object.entries(request).filter(
            ([key]) =>
              ![
                "inputs",
                "exactCoverage",
                ...(request.mode === "virtual" ? [] : ["addressU", "addressV"])
              ].includes(key)
          )
        )
      })
    )
  );
  const constants = exactConstants(canonical);
  const addressU =
    request.coverageProfile?.addressU ??
    (request.mode === "virtual" ? (request.addressU ?? "clamp-to-edge") : "clamp-to-edge");
  const addressV =
    request.coverageProfile?.addressV ??
    (request.mode === "virtual" ? (request.addressV ?? "clamp-to-edge") : "clamp-to-edge");
  const plane: ImageTexturePlane = {
    semantic,
    target: imageTarget(semantic),
    mode: request.mode,
    mips: request.mips,
    addressU,
    addressV,
    alphaScales: request.alphaScales ?? [],
    constants
  };
  const planes: ImageTexturePlane[] = [plane];
  const items: ImageTextureItem[] = [];
  const emit = async (inputs: readonly CanonicalImageMip[], planeIndex: number, exact: boolean) => {
    if (imagePlaneConstant(planes[planeIndex]!)) return;
    const targetPlane = planes[planeIndex]!;
    const mode = targetPlane.mode;
    if (mode === "virtual") {
      const tailFirst = imageTailFirst(base.width, base.height);
      if (exact) {
        const jobs: { mip: number; x: number; y: number; tail: boolean }[] = [];
        for (let mip = 0; mip < tailFirst; mip++) {
          const mw = inputs[mip]!.width;
          const mh = inputs[mip]!.height;
          for (let y = 0; y < mh; y += IMAGE_PAGE_INTERIOR) {
            for (let x = 0; x < mw; x += IMAGE_PAGE_INTERIOR) {
              if (items.length + jobs.length >= 65536) {
                throw new RangeError("Cooked image item count exceeds capacity");
              }
              jobs.push({ mip, x, y, tail: false });
            }
          }
        }
        jobs.push({ mip: tailFirst, x: 0, y: 0, tail: true });
        const baseId = items.length;
        const results = new Array<ImageTextureItem>(jobs.length);
        let next = 0;
        let failure: unknown;
        let failed = false;
        const consume = async (): Promise<void> => {
          while (!failed && next < jobs.length) {
            const index = next++;
            const job = jobs[index]!;
            try {
              const pageRgba = extractVirtualRegionRgba(
                inputs,
                job.mip,
                job.x,
                job.y,
                IMAGE_PAGE_SIZE,
                IMAGE_PAGE_SIZE,
                job.tail,
                tailFirst,
                targetPlane.addressU,
                targetPlane.addressV,
                [null, null, null, null]
              );
              const rawAlpha = new Uint8Array(IMAGE_PAGE_SIZE * IMAGE_PAGE_SIZE);
              for (let i = 0; i < rawAlpha.length; i++) {
                rawAlpha[i] = pageRgba[i * 4 + 3]!;
              }
              let payload: Uint8Array = rawAlpha;
              let codec: "raw" | "zstd" = "raw";
              if (sink.encodeExact) {
                const encoded = await sink.encodeExact(rawAlpha);
                if (encoded.bytes.length < rawAlpha.length) {
                  payload = encoded.bytes;
                  codec = encoded.codec;
                }
              }
              const sha256 = await imageTextureHash(payload);
              await sink.put(sha256, payload, "exact");
              results[index] = {
                id: baseId + index,
                plane: planeIndex,
                mip: job.mip,
                x: job.x,
                y: job.y,
                width: IMAGE_PAGE_SIZE,
                height: IMAGE_PAGE_SIZE,
                kind: "exact",
                codec,
                bytes: payload.byteLength,
                decodedBytes: rawAlpha.byteLength,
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
        return;
      }
      if (sink.encodeBcPlane && targetPlane.target !== "r8") {
        const encoded = await sink.encodeBcPlane({
          width: base.width,
          height: base.height,
          mipCount: inputs.length,
          tailFirst,
          target: targetPlane.target,
          addressU: targetPlane.addressU,
          addressV: targetPlane.addressV,
          quality: request.quality,
          perceptual:
            targetPlane.semantic === "color-rgb" || targetPlane.semantic === "color-rgba",
          constants: targetPlane.constants,
          inputs
        });
        if (items.length + encoded.length >= 65536) {
          throw new RangeError("Cooked image item count exceeds capacity");
        }
        const baseId = items.length;
        for (let i = 0; i < encoded.length; i++) {
          const page = encoded[i]!;
          items.push({
            id: baseId + i,
            plane: planeIndex,
            mip: page.mip,
            x: page.x,
            y: page.y,
            width: IMAGE_PAGE_SIZE,
            height: IMAGE_PAGE_SIZE,
            kind: "bc-page",
            codec: page.codec,
            bytes: page.bytes,
            decodedBytes: page.decodedBytes,
            sha256: page.sha256
          });
        }
        return;
      }
      if (!sink.encodeAvif) {
        throw new Error("Virtual super-tile cooking requires encodeAvif");
      }
      const jobs: { mip: number; x: number; y: number; width: number; height: number; tail: boolean }[] = [];
      for (let mip = 0; mip < tailFirst; mip++) {
        const mw = inputs[mip]!.width;
        const mh = inputs[mip]!.height;
        const cols = Math.ceil(mw / IMAGE_PAGE_INTERIOR);
        const rows = Math.ceil(mh / IMAGE_PAGE_INTERIOR);
        for (let ty = 0; ty < rows; ty += IMAGE_SUPER_TILE_PAGES) {
          for (let tx = 0; tx < cols; tx += IMAGE_SUPER_TILE_PAGES) {
            if (items.length + jobs.length >= 65536) {
              throw new RangeError("Cooked image item count exceeds capacity");
            }
            const tileCols = Math.min(IMAGE_SUPER_TILE_PAGES, cols - tx);
            const tileRows = Math.min(IMAGE_SUPER_TILE_PAGES, rows - ty);
            jobs.push({
              mip,
              x: tx * IMAGE_PAGE_INTERIOR,
              y: ty * IMAGE_PAGE_INTERIOR,
              width: tileCols * IMAGE_PAGE_INTERIOR + 2 * IMAGE_PAGE_GUTTER,
              height: tileRows * IMAGE_PAGE_INTERIOR + 2 * IMAGE_PAGE_GUTTER,
              tail: false
            });
          }
        }
      }
      jobs.push({
        mip: tailFirst,
        x: 0,
        y: 0,
        width: IMAGE_PAGE_SIZE,
        height: IMAGE_PAGE_SIZE,
        tail: true
      });
      const baseId = items.length;
      const results = new Array<ImageTextureItem>(jobs.length);
      let next = 0;
      let failure: unknown;
      let failed = false;
      const consume = async (): Promise<void> => {
        while (!failed && next < jobs.length) {
          const index = next++;
          const job = jobs[index]!;
          try {
            const tileRgba = extractVirtualRegionRgba(
              inputs,
              job.mip,
              job.x,
              job.y,
              job.width,
              job.height,
              job.tail,
              tailFirst,
              targetPlane.addressU,
              targetPlane.addressV,
              targetPlane.constants
            );
            const payload = await sink.encodeAvif!(
              { width: job.width, height: job.height, rgba: tileRgba },
              targetPlane.semantic,
              request.quality
            );
            if (payload.byteLength < 1 || payload.byteLength > 4 * 1024 * 1024) {
              throw new RangeError("Cooked virtual super-tile exceeds item capacity");
            }
            const sha256 = await imageTextureHash(payload);
            await sink.put(sha256, payload, "image");
            results[index] = {
              id: baseId + index,
              plane: planeIndex,
              mip: job.mip,
              x: job.x,
              y: job.y,
              width: job.width,
              height: job.height,
              kind: "image",
              codec: sink.imageCodec ?? "avif",
              bytes: payload.byteLength,
              decodedBytes: job.width * job.height * 4,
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
      return;
    }
    const jobs: {
      input: CanonicalImageMip;
      mip: number;
      x: number;
      y: number;
      width: number;
      height: number;
    }[] = [];
    const cell = exact ? 512 : 2048;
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
            if (!sink.encodeAvif) {
              throw new Error("Resident image cooking requires encodeAvif");
            }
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
    schemaVersion: 6,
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

function addressedCoord(
  value: number,
  size: number,
  mode: ImageTexturePlane["addressU"]
): number {
  if (mode === "clamp-to-edge") {
    return Math.max(0, Math.min(size - 1, value));
  }
  const period = mode === "repeat" ? size : size * 2;
  const wrapped = ((value % period) + period) % period;
  return wrapped < size ? wrapped : period - 1 - wrapped;
}

export function extractVirtualRegionRgba(
  inputs: readonly CanonicalImageMip[],
  mipIndex: number,
  x: number,
  y: number,
  outWidth: number,
  outHeight: number,
  tail: boolean,
  tailFirst: number,
  addressU: ImageTexturePlane["addressU"],
  addressV: ImageTexturePlane["addressV"],
  constants: readonly (number | null)[]
): Uint8Array {
  const out = new Uint8Array(outWidth * outHeight * 4);
  const sampleInto = (
    mip: CanonicalImageMip,
    sxRaw: number,
    syRaw: number,
    dstOffset: number
  ): void => {
    const sx = addressedCoord(sxRaw, mip.width, addressU);
    const sy = addressedCoord(syRaw, mip.height, addressV);
    const srcOffset = (sy * mip.width + sx) * 4;
    for (let c = 0; c < 4; c++) {
      const cst = constants[c];
      out[dstOffset + c] = cst !== null && cst !== undefined ? cst : mip.rgba[srcOffset + c]!;
    }
  };
  if (!tail) {
    const mip = inputs[mipIndex]!;
    const ox = x - IMAGE_PAGE_GUTTER;
    const oy = y - IMAGE_PAGE_GUTTER;
    for (let dy = 0; dy < outHeight; dy++) {
      for (let dx = 0; dx < outWidth; dx++) {
        sampleInto(mip, ox + dx, oy + dy, (dy * outWidth + dx) * 4);
      }
    }
    return out;
  }
  const state = new Uint8Array(outWidth * outHeight);
  for (let m = tailFirst; m < inputs.length; m++) {
    const mip = inputs[m]!;
    const [ox, oy] = IMAGE_TAIL_ORIGINS[m - tailFirst]!;
    const pw = Math.ceil((mip.width + 16) / 4) * 4;
    const ph = Math.ceil((mip.height + 16) / 4) * 4;
    for (let dy = 0; dy < ph; dy++) {
      const py = oy + dy;
      if (py < 0 || py >= outHeight) {
        continue;
      }
      for (let dx = 0; dx < pw; dx++) {
        const px = ox + dx;
        if (px < 0 || px >= outWidth) {
          continue;
        }
        const pixelIndex = py * outWidth + px;
        sampleInto(mip, dx - IMAGE_PAGE_GUTTER, dy - IMAGE_PAGE_GUTTER, pixelIndex * 4);
        state[pixelIndex] = 2;
      }
    }
  }
  dilateTailPadding(out, state, outWidth, outHeight);
  return out;
}

/**
 * Fill unoccupied inter-mip padding texels in a packed VT tail using isotropic 8-connected
 * wave dilation from occupied mip borders, preventing lossy AVIF/WebP DCT blocks from
 * ringing (0, 0, 0, 0) cliffs into coarse normal-xy or albedo/scalar mips.
 */
function dilateTailPadding(
  rgba: Uint8Array,
  state: Uint8Array,
  width: number,
  height: number
): void {
  const total = width * height;
  let wave = new Int32Array(total);
  let nextWave = new Int32Array(total);
  let waveLen = 0;
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y + 1 < height ? y + 1 : height - 1;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (state[idx] !== 0) {
        continue;
      }
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < width ? x + 1 : width - 1;
      let touchesFilled = false;
      for (let ny = y0; ny <= y1 && !touchesFilled; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          if (state[nRow + nx] === 2) {
            touchesFilled = true;
            break;
          }
        }
      }
      if (touchesFilled) {
        state[idx] = 1;
        wave[waveLen++] = idx;
      }
    }
  }
  while (waveLen > 0) {
    for (let i = 0; i < waveLen; i++) {
      const idx = wave[i]!;
      const x = idx % width;
      const y = (idx - x) / width;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < height ? y + 1 : height - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < width ? x + 1 : width - 1;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (state[nIdx] === 2) {
            const off = nIdx * 4;
            r += rgba[off]!;
            g += rgba[off + 1]!;
            b += rgba[off + 2]!;
            a += rgba[off + 3]!;
            count++;
          }
        }
      }
      if (count > 0) {
        const outOff = idx * 4;
        rgba[outOff] = Math.round(r / count);
        rgba[outOff + 1] = Math.round(g / count);
        rgba[outOff + 2] = Math.round(b / count);
        rgba[outOff + 3] = Math.round(a / count);
      }
    }
    let nextLen = 0;
    for (let i = 0; i < waveLen; i++) {
      state[wave[i]!] = 2;
    }
    for (let i = 0; i < waveLen; i++) {
      const idx = wave[i]!;
      const x = idx % width;
      const y = (idx - x) / width;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < height ? y + 1 : height - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < width ? x + 1 : width - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (state[nIdx] === 0) {
            state[nIdx] = 1;
            nextWave[nextLen++] = nIdx;
          }
        }
      }
    }
    const swap = wave;
    wave = nextWave;
    nextWave = swap;
    waveLen = nextLen;
  }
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

export interface PbrMaterialMicroNtcCookRequest {
  readonly cookProfile: ImageCookProfile;
  readonly materialExclusive: boolean;
  readonly hasExactCoveragePlane: boolean;
  readonly hasHdrEmissive: boolean;
  readonly quality: "high" | "extreme";
  readonly toolHash: string;
  readonly addressU?: ImageTexturePlane["addressU"];
  readonly addressV?: ImageTexturePlane["addressV"];
  /** Plane 0: sRGB BaseColor (`color-rgb` or `color-rgba`). */
  readonly baseColor: readonly CanonicalImageMip[];
  /** Plane 1: Linear Tangent Normal (`normal-xy` or `data-rg`). */
  readonly normal: readonly CanonicalImageMip[];
  /** Plane 2: Linear ORM (`data-rgb` or `data-rgba`). */
  readonly orm: readonly CanonicalImageMip[];
  readonly baseColorSemantic?: "color-rgb" | "color-rgba";
  readonly normalSemantic?: "normal-xy" | "data-rg";
  readonly ormSemantic?: "data-rgb" | "data-rgba";
  readonly trainingSteps?: number;
}

export interface PbrMaterialMicroNtcCookSink extends ImageTextureCookSink {
  /** Zstd compression for MNTC tile payloads (required for RDO dual-gate size accounting). */
  compressZstd(raw: Uint8Array): Uint8Array;
  /** Optional reference 3-plane Zstd BC-page byte size per 144x144 page for RDO ratio check. */
  estimateBcPageZstdBytes?(mip: number, x: number, y: number): number;
}

/**
 * Offline RDO dual-gate 3-plane PBR virtual texture cooker (`TV-MicroNTC + Guided-BC7`):
 * - Enforces all 5 mandatory guardrails (`cook:dev` fast-path -> `bc-page`, `exact-r` bypass,
 *   material-exclusive 8-ch 3-plane PBR gate, 8 px cross-tile skirt check, RDO dual-gate).
 * - When RDO passes, writes ONE shared content-addressed `ntc-guided-bc` blob per `(mip, x, y)`
 *   referenced by all 3 aligned `ImageTextureDirectory` products (`[baseColor, normal, orm]`).
 * - Whenever eligibility or RDO fails, falls back cleanly & losslessly to `bc-page` via `cookImageTexture`.
 */
export async function cookPbrMaterialMicroNtc(
  request: PbrMaterialMicroNtcCookRequest,
  sink: PbrMaterialMicroNtcCookSink
): Promise<{
  readonly selectedCodec: "ntc-guided-bc" | "bc-page";
  readonly reason: string;
  readonly baseColor: { directory: ImageTextureDirectory; bytes: Uint8Array };
  readonly normal: { directory: ImageTextureDirectory; bytes: Uint8Array };
  readonly orm: { directory: ImageTextureDirectory; bytes: Uint8Array };
  readonly tileDecisions: readonly MicroNtcRdoDecision[];
}> {
  const s0 = request.baseColorSemantic ?? "color-rgb";
  const s1 = request.normalSemantic ?? "normal-xy";
  const s2 = request.ormSemantic ?? "data-rgb";
  const fallbackToBc = async (reason: string) => {
    const common = {
      quality: request.quality,
      mode: "virtual" as const,
      mips: "provided" as const,
      toolHash: request.toolHash,
      addressU: request.addressU,
      addressV: request.addressV
    };
    const [baseColor, normal, orm] = await Promise.all([
      cookImageTexture({ ...common, semantic: s0, inputs: request.baseColor }, sink),
      cookImageTexture({ ...common, semantic: s1, inputs: request.normal }, sink),
      cookImageTexture({ ...common, semantic: s2, inputs: request.orm }, sink)
    ]);
    return { selectedCodec: "bc-page" as const, reason, baseColor, normal, orm, tileDecisions: [] };
  };

  const eligibility = checkMicroNtcEligibility({
    cookProfile: request.cookProfile,
    semantics: [s0, s1, s2],
    materialExclusive: request.materialExclusive,
    hasExactCoveragePlane: request.hasExactCoveragePlane,
    hasHdrEmissive: request.hasHdrEmissive
  });
  if (!eligibility.eligible) {
    return fallbackToBc(eligibility.reason);
  }

  const base0 = request.baseColor[0];
  const base1 = request.normal[0];
  const base2 = request.orm[0];
  if (
    !base0 ||
    !base1 ||
    !base2 ||
    base0.width !== base1.width ||
    base0.height !== base1.height ||
    base0.width !== base2.width ||
    base0.height !== base2.height
  ) {
    return fallbackToBc("dimension-mismatch -> bc-page");
  }
  const mipCount = imageMipCount(base0.width, base0.height);
  if (
    request.baseColor.length !== mipCount ||
    request.normal.length !== mipCount ||
    request.orm.length !== mipCount
  ) {
    return fallbackToBc("incomplete-mip-chain -> bc-page");
  }

  const c0 = request.baseColor.map((m) => canonicalize(m, s0, 0, false));
  const c1 = request.normal.map((m) => canonicalize(m, s1, 0, false));
  const c2 = request.orm.map((m) => canonicalize(m, s2, 0, false));
  const const0 = exactConstants(c0);
  const const1 = exactConstants(c1);
  const const2 = exactConstants(c2);
  if (
    const0.every((c) => c !== null) ||
    const1.every((c) => c !== null) ||
    const2.every((c) => c !== null)
  ) {
    return fallbackToBc("constant-plane -> bc-page");
  }

  const addressU = request.addressU ?? "clamp-to-edge";
  const addressV = request.addressV ?? "clamp-to-edge";
  const tailFirst = imageTailFirst(base0.width, base0.height);
  const jobs: Array<{ mip: number; x: number; y: number; tail: boolean }> = [];
  for (let mip = 0; mip < tailFirst; mip++) {
    const mw = c0[mip]!.width;
    const mh = c0[mip]!.height;
    for (let y = 0; y < mh; y += IMAGE_PAGE_INTERIOR) {
      for (let x = 0; x < mw; x += IMAGE_PAGE_INTERIOR) {
        jobs.push({ mip, x, y, tail: false });
      }
    }
  }
  jobs.push({ mip: tailFirst, x: 0, y: 0, tail: true });

  const tilePayloads = new Map<string, MicroNtcTilePayload>();
  const decisions: MicroNtcRdoDecision[] = [];
  const sharedItems: Array<{
    mip: number;
    x: number;
    y: number;
    codec: "raw" | "zstd";
    bytes: number;
    decodedBytes: number;
    sha256: string;
    storedPayload: Uint8Array;
  }> = [];

  const nPx = IMAGE_PAGE_SIZE * IMAGE_PAGE_SIZE;
  const p0Rgb = new Uint8Array(nPx * 3);
  const p1NormalXy = new Uint8Array(nPx * 2);
  const p2OrmRgb = new Uint8Array(nPx * 3);

  for (const job of jobs) {
    const r0 = extractVirtualRegionRgba(
      c0, job.mip, job.x, job.y, IMAGE_PAGE_SIZE, IMAGE_PAGE_SIZE,
      job.tail, tailFirst, addressU, addressV, const0
    );
    const r1 = extractVirtualRegionRgba(
      c1, job.mip, job.x, job.y, IMAGE_PAGE_SIZE, IMAGE_PAGE_SIZE,
      job.tail, tailFirst, addressU, addressV, const1
    );
    const r2 = extractVirtualRegionRgba(
      c2, job.mip, job.x, job.y, IMAGE_PAGE_SIZE, IMAGE_PAGE_SIZE,
      job.tail, tailFirst, addressU, addressV, const2
    );
    for (let i = 0; i < nPx; i++) {
      p0Rgb[i * 3] = r0[i * 4]!;
      p0Rgb[i * 3 + 1] = r0[i * 4 + 1]!;
      p0Rgb[i * 3 + 2] = r0[i * 4 + 2]!;
      p1NormalXy[i * 2] = r1[i * 4]!;
      p1NormalXy[i * 2 + 1] = r1[i * 4 + 1]!;
      p2OrmRgb[i * 3] = r2[i * 4]!;
      p2OrmRgb[i * 3 + 1] = r2[i * 4 + 1]!;
      p2OrmRgb[i * 3 + 2] = r2[i * 4 + 2]!;
    }
    const bcBaselineBytes = sink.estimateBcPageZstdBytes?.(job.mip, job.x, job.y) ?? 3 * 16500;
    const encoded = encodeMicroNtcTileRdo({
      width: IMAGE_PAGE_SIZE,
      height: IMAGE_PAGE_SIZE,
      p0Rgb,
      p1NormalXy,
      p2OrmRgb,
      bcZstdBytes: bcBaselineBytes,
      compressZstd: sink.compressZstd,
      steps: request.trainingSteps
    });
    let decision = encoded.decision;
    // Guardrail 4: verify 8 px seam consistency against left neighbor at identical mip.
    if (!job.tail && job.x >= IMAGE_PAGE_INTERIOR) {
      const leftTile = tilePayloads.get(`${job.mip}:${job.x - IMAGE_PAGE_INTERIOR}:${job.y}`);
      if (leftTile) {
        const skirt = verifySuperTileSkirtConsistency(leftTile, encoded.tile);
        if (!skirt.passed) {
          decision = {
            ...decision,
            selectedKind: "bc-page",
            reason: `rdo-skirt-fallback: skirtMaxDelta=${skirt.maxDelta.toFixed(4)}`,
            skirtMaxDelta: skirt.maxDelta
          };
        }
      }
    }
    decisions.push(decision);
    if (decision.selectedKind !== "ntc-guided-bc") {
      return fallbackToBc(decision.reason);
    }
    tilePayloads.set(`${job.mip}:${job.x}:${job.y}`, encoded.tile);
    const useZstd = encoded.zstdBytes.byteLength < encoded.rawBytes.byteLength;
    const storedPayload = useZstd ? encoded.zstdBytes : encoded.rawBytes;
    const sha256 = await imageTextureHash(storedPayload);
    sharedItems.push({
      mip: job.mip,
      x: job.x,
      y: job.y,
      codec: useZstd ? "zstd" : "raw",
      bytes: storedPayload.byteLength,
      decodedBytes: encoded.rawBytes.byteLength,
      sha256,
      storedPayload
    });
  }

  for (const item of sharedItems) {
    await sink.put(item.sha256, item.storedPayload, "ntc-guided-bc");
  }

  const buildDirectory = async (
    semantic: ImageTextureSemantic,
    inputs: readonly CanonicalImageMip[],
    constants: readonly (number | null)[]
  ): Promise<{ directory: ImageTextureDirectory; bytes: Uint8Array }> => {
    const hashes: string[] = [];
    for (const mip of inputs) hashes.push(await imageTextureHash(mip.rgba));
    const sourceRevision = await imageTextureHash(
      new TextEncoder().encode(JSON.stringify({ width: base0.width, height: base0.height, hashes }))
    );
    const recipe = await imageTextureHash(
      new TextEncoder().encode(
        JSON.stringify({
          version: 7,
          codec: "ntc-guided-bc",
          semantic,
          quality: request.quality,
          toolHash: request.toolHash,
          sourceRevision
        })
      )
    );
    const directory: ImageTextureDirectory = {
      schemaVersion: 6,
      recipe,
      sourceRevision,
      width: base0.width,
      height: base0.height,
      mipCount,
      quality: request.quality,
      channelMask: semantic === "data-rgb" ? 7 : 15,
      channelMap: [0, 1, 2, 3],
      logicalSemantic: semantic,
      planes: [
        {
          semantic,
          target: imageTarget(semantic),
          mode: "virtual",
          mips: "provided",
          addressU,
          addressV,
          alphaScales: [],
          constants
        }
      ],
      items: sharedItems.map((it, idx) => ({
        id: idx,
        plane: 0,
        mip: it.mip,
        x: it.x,
        y: it.y,
        width: IMAGE_PAGE_SIZE,
        height: IMAGE_PAGE_SIZE,
        kind: "ntc-guided-bc" as const,
        codec: it.codec,
        bytes: it.bytes,
        decodedBytes: it.decodedBytes,
        sha256: it.sha256
      }))
    };
    return { directory, bytes: writeImageTextureDirectory(directory) };
  };

  const [baseColor, normal, orm] = await Promise.all([
    buildDirectory(s0, c0, const0),
    buildDirectory(s1, c1, const1),
    buildDirectory(s2, c2, const2)
  ]);

  return {
    selectedCodec: "ntc-guided-bc",
    reason: "rdo-dual-gate-pass",
    baseColor,
    normal,
    orm,
    tileDecisions: decisions
  };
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
