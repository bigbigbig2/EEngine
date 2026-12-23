import type { SourceGeometry, SourceVertexStream } from "../../assets/SourceGeometry.js";
import { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { recordGpuReadback, submitGpuCommands } from "../../gpu/GpuQueueEvidence.js";
import { DIRECTXTEX_BC7_WGSL } from "../../shaders/gpu_bc_encoder/index.js";
import type { Geometry } from "../../geometry/Geometry.js";
import { DrawSide, TransparencyMode, type Material } from "../../material/Material.js";
import { StandardMaterial } from "../../material/StandardMaterial.js";
import { Mesh } from "../../scene/Mesh.js";
import type { Texture } from "../../texture/Texture.js";
import {
  computeImpostorFrameBasisCpu,
  IMPOSTOR_BAKE_WGSL,
  IMPOSTOR_CANOPY_VOLUME_WGSL,
  IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL,
  IMPOSTOR_CELL_COVERAGE_TARGET_WGSL,
  IMPOSTOR_DILATE_WGSL,
  IMPOSTOR_MIP_WGSL,
  IMPOSTOR_RAYTRACE_AO_WGSL,
  IMPOSTOR_SSAA_RESOLVE_WGSL,
  octaHemiDecodeCpu
} from "../../shaders/foliage/octahedral_impostor.js";
import {
  CANOPY_VOLUME_BYTES_PER_LAYER,
  CANOPY_VOLUME_WORDS_PER_LAYER
} from "../../shaders/foliage/foliage_optics.js";
import type { OctahedralImpostorHandle } from "./OctahedralImpostorAtlas.js";

export interface ImpostorBakeSubmesh {
  readonly geometry: Geometry;
  readonly material?: Material;
  /** Optional 4x4 column-major transform from submesh space into prototype space. */
  readonly localMatrix?: ArrayLike<number>;
}

export interface BakeOctahedralImpostorOptions {
  /** Number of hemi-octahedral cells per axis (N x N). Default 8. */
  readonly gridSize?: number;
  /** Resolution in texels per octahedral cell. Default 128 (atlas = 1024x1024). */
  readonly cellSize?: number;
  /** Number of cell-clamped edge dilation iterations. Default 6. */
  readonly dilateIterations?: number;
  /** Override alpha cutoff stored in prototype metadata. Default inferred from material (or 0.45). */
  readonly alphaCutoff?: number;
  /** Depth parallax scale multiplier stored in prototype metadata. Default 1.0. */
  readonly depthScale?: number;
  /** Optional active command context. When provided, bake commands and any atlas growth
   * encode into this command without creating a private queue submission. */
  readonly command?: GPUCommandContext;
}

export interface UploadPrebakedOctahedralImpostorsOptions {
  /** Optional active frame GPUCommandContext. When provided, atlas growth, independent
   * staging slices, BC7/mip compute passes, and canopy volume copies encode into this
   * single submission with zero private `queue.submit` calls. */
  readonly command?: GPUCommandContext;
  /** When true (and `command` is omitted), reserves immutable layer handles synchronously
   * and queues the GPU upload onto `graphics.enqueueFrameUpload(...)` so atlas growth and
   * staging-slice copies execute inside the next visible coordinator frame submission. */
  readonly deferToFrame?: boolean;
}

export interface PrebakedOctahedralImpostorLayer {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly alphaCutoff: number;
  readonly subsurfaceColor: readonly [number, number, number];
  readonly subsurfaceWeight: number;
  readonly subsurfacePower: number;
  readonly subsurfaceThickness: number;
  readonly depthScale: number;
  /** Pre-dilated mip-0 RGBA8 bytes (`atlasSize * atlasSize * 4`) for albedo+alpha. */
  readonly albedoAlphaMip0: Uint8Array;
  /** Pre-dilated mip-0 RGBA8 bytes (`atlasSize * atlasSize * 4`) for normal+depth. */
  readonly normalDepthMip0: Uint8Array;
  /** Pre-dilated mip-0 RGBA8 bytes (`atlasSize * atlasSize * 4`) for ORM+SSS. */
  readonly ormSssMip0: Uint8Array;
  /** Optional pre-dilated mip-0 RGBA8 bytes (`atlasSize * atlasSize * 4`) for 64-ray canopyVis (ao, skyVis, spread, bentUp). */
  readonly canopyVisMip0?: Uint8Array;
  /** Optional pre-baked 16^3 volumetric canopy AO packed u32 words (`2048` words = 8 KiB). */
  readonly canopyVolumeWords?: Uint32Array;
}

export interface PrebakedOctahedralImpostorBundle {
  readonly gridSize: number;
  readonly cellSize: number;
  readonly layers: readonly PrebakedOctahedralImpostorLayer[];
}

export interface OctahedralImpostorMip0Readback {
  readonly atlasSize: number;
  readonly albedoAlphaMip0: Uint8Array;
  readonly normalDepthMip0: Uint8Array;
  readonly ormSssMip0: Uint8Array;
  readonly canopyVisMip0: Uint8Array;
  readonly canopyVolumeWords: Uint32Array;
}

const BAKE_UNIFORM_BYTES = 176;
const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1
]);

interface PreparedSubmesh {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly cullMode: GPUCullMode;
  readonly baseColor: readonly [number, number, number, number];
  readonly ormSss: readonly [number, number, number, number];
  readonly flags: readonly [number, number, number, number];
  readonly model: Float32Array;
  readonly albedoTexture: GPUTexture;
  readonly ormTexture: GPUTexture;
  readonly ownsTexture: boolean;
  readonly subsurfaceColor: readonly [number, number, number];
  readonly subsurfaceWeight: number;
  readonly subsurfacePower: number;
  readonly subsurfaceThickness: number;
  readonly alphaCutoff: number;
}

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function readStreamComponent(stream: SourceVertexStream, index: number): number {
  const raw = Number(stream.data[index] ?? 0);
  if (!stream.normalized) return raw;
  switch (stream.dataType) {
    case "uint8":
      return raw / 255;
    case "int8":
      return Math.max(-1, raw / 127);
    case "uint16":
      return raw / 65535;
    case "int16":
      return Math.max(-1, raw / 32767);
    default:
      return raw;
  }
}

function buildInterleavedVertices(source: SourceGeometry): Float32Array {
  const pos = source.attributes.get("position");
  if (!pos || pos.componentCount < 3) {
    throw new Error("OctahedralImpostorBaker requires a 3-component position attribute");
  }
  const norm = source.attributes.get("normal");
  const uv =
    source.attributes.get("uv0") ??
    source.attributes.get("uv") ??
    source.attributes.get("texcoord0");

  const count = source.vertexCount;
  const interleaved = new Float32Array(count * 8);

  // If normals are missing, accumulate smooth triangle normals.
  let computedNormals: Float32Array | undefined;
  if (!norm) {
    computedNormals = new Float32Array(count * 3);
    const idx = source.indices;
    for (let i = 0; i < idx.length; i += 3) {
      const i0 = idx[i]! * pos.componentCount;
      const i1 = idx[i + 1]! * pos.componentCount;
      const i2 = idx[i + 2]! * pos.componentCount;
      const ax = readStreamComponent(pos, i0);
      const ay = readStreamComponent(pos, i0 + 1);
      const az = readStreamComponent(pos, i0 + 2);
      const bx = readStreamComponent(pos, i1);
      const by = readStreamComponent(pos, i1 + 1);
      const bz = readStreamComponent(pos, i1 + 2);
      const cx = readStreamComponent(pos, i2);
      const cy = readStreamComponent(pos, i2 + 1);
      const cz = readStreamComponent(pos, i2 + 2);
      const e1x = bx - ax;
      const e1y = by - ay;
      const e1z = bz - az;
      const e2x = cx - ax;
      const e2y = cy - ay;
      const e2z = cz - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      for (let k = 0; k < 3; k++) {
        const vi = idx[i + k]! * 3;
        computedNormals[vi]! += nx;
        computedNormals[vi + 1]! += ny;
        computedNormals[vi + 2]! += nz;
      }
    }
  }

  for (let v = 0; v < count; v++) {
    const out = v * 8;
    const po = v * pos.componentCount;
    interleaved[out] = readStreamComponent(pos, po);
    interleaved[out + 1] = readStreamComponent(pos, po + 1);
    interleaved[out + 2] = readStreamComponent(pos, po + 2);

    let nx = 0;
    let ny = 1;
    let nz = 0;
    if (norm && norm.componentCount >= 3) {
      const no = v * norm.componentCount;
      nx = readStreamComponent(norm, no);
      ny = readStreamComponent(norm, no + 1);
      nz = readStreamComponent(norm, no + 2);
    } else if (computedNormals) {
      nx = computedNormals[v * 3]!;
      ny = computedNormals[v * 3 + 1]!;
      nz = computedNormals[v * 3 + 2]!;
    }
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-6) {
      interleaved[out + 3] = nx / nLen;
      interleaved[out + 4] = ny / nLen;
      interleaved[out + 5] = nz / nLen;
    } else {
      interleaved[out + 3] = 0;
      interleaved[out + 4] = 1;
      interleaved[out + 5] = 0;
    }

    if (uv && uv.componentCount >= 2) {
      const uo = v * uv.componentCount;
      interleaved[out + 6] = readStreamComponent(uv, uo);
      interleaved[out + 7] = readStreamComponent(uv, uo + 1);
    } else {
      interleaved[out + 6] = 0;
      interleaved[out + 7] = 0;
    }
  }

  return interleaved;
}

function expandToRgba8(
  raw: ArrayBufferView | ArrayBuffer | ArrayLike<number>,
  width: number,
  height: number,
  channels: number
): Uint8Array | null {
  const pixelCount = width * height;
  let src: Uint8Array;
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    src = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (raw instanceof ArrayBuffer) {
    src = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    src = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else {
    src = Uint8Array.from(raw);
  }

  if (channels === 4 && src.byteLength >= pixelCount * 4) {
    return src.subarray(0, pixelCount * 4);
  }
  if (channels === 3 && src.byteLength >= pixelCount * 3) {
    const out = new Uint8Array(pixelCount * 4);
    for (let i = 0; i < pixelCount; i++) {
      out[i * 4] = src[i * 3]!;
      out[i * 4 + 1] = src[i * 3 + 1]!;
      out[i * 4 + 2] = src[i * 3 + 2]!;
      out[i * 4 + 3] = 255;
    }
    return out;
  }
  if (channels === 1 && src.byteLength >= pixelCount) {
    const out = new Uint8Array(pixelCount * 4);
    for (let i = 0; i < pixelCount; i++) {
      const v = src[i]!;
      out[i * 4] = v;
      out[i * 4 + 1] = v;
      out[i * 4 + 2] = v;
      out[i * 4 + 3] = 255;
    }
    return out;
  }
  return null;
}

function tryUploadBakeTexture(
  device: GPUDevice,
  texture: Texture | undefined,
  forceLinear: boolean
): { readonly gpuTexture: GPUTexture; readonly hasTexture: boolean } | null {
  const image = texture?.image;
  if (!image || image.width <= 0 || image.height <= 0 || image.source == null) {
    return null;
  }
  const width = image.width;
  const height = image.height;
  // Match GPUTextureUpload / WebCookSceneSource convention: color_space === 1 is sRGB, 0/2 is linear.
  const format: GPUTextureFormat =
    !forceLinear && image.color_space === 1 ? "rgba8unorm-srgb" : "rgba8unorm";
  const src = image.source as Record<string, unknown>;

  // Browser external image sources (ImageBitmap / HTMLCanvasElement / OffscreenCanvas)
  if (
    (typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap) ||
    (typeof HTMLCanvasElement !== "undefined" && src instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== "undefined" && src instanceof OffscreenCanvas)
  ) {
    const gpuTex = device.createTexture({
      label: forceLinear
        ? "OctahedralImpostorBaker/ormExternal"
        : "OctahedralImpostorBaker/albedoExternal",
      size: [width, height, 1],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT
    });
    device.queue.copyExternalImageToTexture(
      { source: src as GPUCopyExternalImageSource },
      { texture: gpuTex },
      [width, height]
    );
    return { gpuTexture: gpuTex, hasTexture: true };
  }

  // Sampler2DLike or raw byte array / ImageData
  let rgba: Uint8Array | null = null;
  if (typeof src === "object" && "data" in src && "itemSize" in src) {
    rgba = expandToRgba8(
      src.data as ArrayBufferView | ArrayLike<number>,
      width,
      height,
      Number(src.itemSize) || 4
    );
  } else if (typeof src === "object" && "data" in src && src.data instanceof Uint8ClampedArray) {
    rgba = expandToRgba8(src.data, width, height, 4);
  } else if (ArrayBuffer.isView(src) || src instanceof ArrayBuffer) {
    rgba = expandToRgba8(src, width, height, image.channel_count || 4);
  }
  if (!rgba) {
    return null;
  }

  const gpuTex = device.createTexture({
    label: forceLinear
      ? "OctahedralImpostorBaker/ormRaw"
      : "OctahedralImpostorBaker/albedoRaw",
    size: [width, height, 1],
    format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  device.queue.writeTexture(
    { texture: gpuTex },
    rgba.buffer as ArrayBuffer,
    { offset: rgba.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
    [width, height, 1]
  );
  return { gpuTexture: gpuTex, hasTexture: true };
}

function normalizeSources(
  input: Mesh | Geometry | readonly ImpostorBakeSubmesh[]
): readonly ImpostorBakeSubmesh[] {
  if (Array.isArray(input)) {
    if (input.length === 0) {
      throw new RangeError("bakeOctahedralImpostor requires at least one submesh");
    }
    return input;
  }
  if (input instanceof Mesh) {
    return [{ geometry: input.geometry, material: input.material }];
  }
  return [{ geometry: input as Geometry }];
}

function computeUnionSphere(
  entries: readonly { readonly source: SourceGeometry; readonly model: Float32Array }[]
): { readonly center: [number, number, number]; readonly radius: number } {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const { source, model } of entries) {
    const pos = source.attributes.get("position")!;
    const stride = pos.componentCount;
    for (let v = 0; v < source.vertexCount; v++) {
      const lx = readStreamComponent(pos, v * stride);
      const ly = readStreamComponent(pos, v * stride + 1);
      const lz = readStreamComponent(pos, v * stride + 2);
      const wx = model[0]! * lx + model[4]! * ly + model[8]! * lz + model[12]!;
      const wy = model[1]! * lx + model[5]! * ly + model[9]! * lz + model[13]!;
      const wz = model[2]! * lx + model[6]! * ly + model[10]! * lz + model[14]!;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    }
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxR2 = 0;
  for (const { source, model } of entries) {
    const pos = source.attributes.get("position")!;
    const stride = pos.componentCount;
    for (let v = 0; v < source.vertexCount; v++) {
      const lx = readStreamComponent(pos, v * stride);
      const ly = readStreamComponent(pos, v * stride + 1);
      const lz = readStreamComponent(pos, v * stride + 2);
      const wx = model[0]! * lx + model[4]! * ly + model[8]! * lz + model[12]!;
      const wy = model[1]! * lx + model[5]! * ly + model[9]! * lz + model[13]!;
      const wz = model[2]! * lx + model[6]! * ly + model[10]! * lz + model[14]!;
      const dx = wx - cx;
      const dy = wy - cy;
      const dz = wz - cz;
      const r2 = dx * dx + dy * dy + dz * dz;
      if (r2 > maxR2) maxR2 = r2;
    }
  }
  // Small 1% margin so outermost tips never touch the exact cell border.
  const radius = Math.max(Math.sqrt(maxR2) * 1.01, 1e-3);
  return { center: [cx, cy, cz], radius };
}

/**
 * Bakes a mesh, geometry, or multi-submesh tree prototype into a new layer of
 * `graphics.impostorAtlas` using orthographic hemi-octahedral 3-MRT rendering,
 * cell-clamped edge dilation, and AlphaCoverage-preserving mipmaps.
 *
 * All temporary GPU resources are automatically retired once the GPU finishes
 * executing the bake submission; the returned `OctahedralImpostorHandle` holds
 * no GPU ownership and can be assigned directly to `Geometry.impostor` / `Mesh.impostor`.
 */
export function bakeOctahedralImpostor(
  graphics: GraphicsContext,
  input: Mesh | Geometry | readonly ImpostorBakeSubmesh[],
  options: BakeOctahedralImpostorOptions = {}
): OctahedralImpostorHandle {
  const device = graphics.device;
  const atlas = graphics.impostorAtlas;
  const gridSize = options.gridSize ?? atlas.currentGridSize;
  const cellSize = options.cellSize ?? atlas.currentCellSize;
  const dilateIterations = Math.max(0, Math.min(16, Math.trunc(options.dilateIterations ?? 10)));
  const depthScale = Math.max(0.0, Math.min(2.0, options.depthScale ?? 0.9));

  const rawSubmeshes = normalizeSources(input);
  const snapshots = rawSubmeshes.map((sub) => ({
    sub,
    source: sub.geometry.snapshot(),
    model: sub.localMatrix ? Float32Array.from(sub.localMatrix) : IDENTITY_MAT4
  }));
  const sphere = computeUnionSphere(snapshots);

  const tempBuffers: GPUBuffer[] = [];
  const tempTextures: GPUTexture[] = [];

  // Fallback 1x1 white texture for untextured submeshes.
  const fallbackWhiteTex = device.createTexture({
    label: "OctahedralImpostorBaker/white1x1",
    size: [1, 1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  device.queue.writeTexture(
    { texture: fallbackWhiteTex },
    new Uint8Array([255, 255, 255, 255]),
    { bytesPerRow: 4 },
    [1, 1, 1]
  );
  tempTextures.push(fallbackWhiteTex);

  const baseSampler = device.createSampler({
    label: "OctahedralImpostorBaker/albedoSampler",
    addressModeU: "repeat",
    addressModeV: "repeat",
    minFilter: "linear",
    magFilter: "linear"
  });

  // Prepare per-submesh vertex/index buffers and material constants.
  const prepared: PreparedSubmesh[] = [];
  let aggSssR = 0;
  let aggSssG = 0;
  let aggSssB = 0;
  let aggSssWeight = 0;
  let aggSssPower = 12;
  let aggSssThickness = 0.35;
  let aggAlphaCutoff = 0.45;
  let foundAlphaTest = false;
  let foundSss = false;

  for (const { sub, source, model } of snapshots) {
    const interleaved = buildInterleavedVertices(source);
    const vBuf = device.createBuffer({
      label: "OctahedralImpostorBaker/vertices",
      size: alignUp(interleaved.byteLength, 4),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(vBuf, 0, interleaved.buffer, interleaved.byteOffset, interleaved.byteLength);
    tempBuffers.push(vBuf);

    const iBuf = device.createBuffer({
      label: "OctahedralImpostorBaker/indices",
      size: alignUp(source.indices.byteLength, 4),
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(
      iBuf,
      0,
      source.indices.buffer,
      source.indices.byteOffset,
      source.indices.byteLength
    );
    tempBuffers.push(iBuf);

    const mat = sub.material instanceof StandardMaterial ? sub.material : undefined;
    const uploadedAlbedo = mat ? tryUploadBakeTexture(device, mat.texture_albedo, false) : null;
    if (uploadedAlbedo) {
      tempTextures.push(uploadedAlbedo.gpuTexture);
    }
    const uploadedOrm = mat ? tryUploadBakeTexture(device, mat.texture_orm, true) : null;
    if (uploadedOrm) {
      tempTextures.push(uploadedOrm.gpuTexture);
    }

    const cullMode: GPUCullMode =
      sub.material?.draw_side === DrawSide.Double
        ? "none"
        : sub.material?.draw_side === DrawSide.Back
          ? "front"
          : "back";
    const isAlphaTest = sub.material?.transparency_mode === TransparencyMode.AlphaTested;
    const alphaCutoff = mat ? mat.alpha_cutoff : 0.45;
    if (isAlphaTest && !foundAlphaTest) {
      aggAlphaCutoff = alphaCutoff;
      foundAlphaTest = true;
    }

    const sssW = mat ? Math.max(0, Math.min(1, mat.translucency_weight)) : 0;
    const sssColor: [number, number, number] = mat
      ? [mat.translucency_color.r, mat.translucency_color.g, mat.translucency_color.b]
      : [0, 0, 0];
    if (sssW > 0 && (!foundSss || sssW > aggSssWeight)) {
      aggSssR = sssColor[0];
      aggSssG = sssColor[1];
      aggSssB = sssColor[2];
      aggSssWeight = sssW;
      aggSssPower = mat!.subsurface_power;
      aggSssThickness = mat!.subsurface_thickness;
      foundSss = true;
    }

    prepared.push({
      vertexBuffer: vBuf,
      indexBuffer: iBuf,
      indexCount: source.indices.length,
      cullMode,
      baseColor: mat
        ? [mat.diffuse_color.r, mat.diffuse_color.g, mat.diffuse_color.b, mat.diffuse_color.a]
        : [0.65, 0.7, 0.55, 1.0],
      ormSss: mat
        ? [mat.roughness_factor, mat.metallic_factor, 1.0, sssW]
        : [0.8, 0.0, 1.0, 0.0],
      flags: [
        alphaCutoff,
        uploadedAlbedo ? 1.0 : 0.0,
        isAlphaTest ? 1.0 : 0.0,
        uploadedOrm ? 1.0 : 0.0
      ],
      model,
      albedoTexture: uploadedAlbedo ? uploadedAlbedo.gpuTexture : fallbackWhiteTex,
      ormTexture: uploadedOrm ? uploadedOrm.gpuTexture : fallbackWhiteTex,
      ownsTexture: uploadedAlbedo !== null || uploadedOrm !== null,
      subsurfaceColor: sssColor,
      subsurfaceWeight: sssW,
      subsurfacePower: mat ? mat.subsurface_power : 12,
      subsurfaceThickness: mat ? mat.subsurface_thickness : 0.35,
      alphaCutoff
    });
  }

  const ownCommand = options.command === undefined;
  const command = options.command ?? GPUCommandContext.create(graphics, "OctahedralImpostorBaker/bake");
  const encoder = command.gpu_encoder;

  // Reserve layer and ensure atlas capacity inside this command transaction.
  const handle = atlas.registerLayer(
    {
      gridSize,
      cellSize,
      mipCount: 1, // Placeholder updated below once ensureLayerCapacity finalizes mipCount
      center: sphere.center,
      radius: sphere.radius,
      alphaCutoff: options.alphaCutoff ?? aggAlphaCutoff,
      subsurfaceColor: foundSss ? [aggSssR, aggSssG, aggSssB] : [1, 1, 1],
      subsurfaceWeight: foundSss ? 1.0 : 0.0,
      subsurfacePower: aggSssPower,
      subsurfaceThickness: aggSssThickness,
      depthScale
    },
    command
  );
  const targetAtlas = atlas.ensureLayerCapacity(handle.layerIndex + 1, gridSize, cellSize, undefined, command);
  const atlasSize = targetAtlas.atlasSize;
  const mipCount = targetAtlas.mipCount;
  // Refresh handle's mipCount in GPU metadata (ensureLayerCapacity sets authoritative mipCount).
  const finalHandle: OctahedralImpostorHandle = Object.freeze({
    ...handle,
    mipCount
  });
  // Update metadata entry with exact mipCount if different from initial placeholder.
  if (mipCount !== handle.mipCount) {
    atlas.updateLayerMeta(finalHandle, command);
  }

  // Create bake MRT textures (also used as dilation ping-pong A) and ping-pong B.
  const mrtUsage =
    GPUTextureUsage.RENDER_ATTACHMENT |
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC;
  const makeTemp2d = (label: string, size: number, usage: GPUTextureUsageFlags): GPUTexture => {
    const tex = device.createTexture({
      label,
      size: [size, size, 1],
      format: "rgba8unorm",
      usage
    });
    tempTextures.push(tex);
    return tex;
  };
  const albA = makeTemp2d("OctahedralImpostorBaker/albA", atlasSize, mrtUsage);
  const ndA = makeTemp2d("OctahedralImpostorBaker/ndA", atlasSize, mrtUsage);
  const ormA = makeTemp2d("OctahedralImpostorBaker/ormA", atlasSize, mrtUsage);

  // Use 2x2 supersampled rasterization whenever the 2x atlas fits within device limits,
  // eliminating 1-pixel binary alpha-test jaggedness on thin needles, twigs, and birch leaves.
  const useSsaa = atlasSize * 2 <= device.limits.maxTextureDimension2D;
  const bakeSize = useSsaa ? atlasSize * 2 : atlasSize;
  const bakeCell = useSsaa ? cellSize * 2 : cellSize;
  const ssaaUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
  const renderAlb = useSsaa
    ? makeTemp2d("OctahedralImpostorBaker/alb2x", bakeSize, ssaaUsage)
    : albA;
  const renderNd = useSsaa
    ? makeTemp2d("OctahedralImpostorBaker/nd2x", bakeSize, ssaaUsage)
    : ndA;
  const renderOrm = useSsaa
    ? makeTemp2d("OctahedralImpostorBaker/orm2x", bakeSize, ssaaUsage)
    : ormA;

  const depthTex = device.createTexture({
    label: "OctahedralImpostorBaker/depth",
    size: [bakeSize, bakeSize, 1],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT
  });
  tempTextures.push(depthTex);

  // Create bake shader, layout, and pipelines (cached on GPUDevice via GraphicsContext).
  const bakeModule = device.createShaderModule({
    label: "OctahedralImpostorBaker/bakeShader",
    code: IMPOSTOR_BAKE_WGSL
  });
  const bakeBgl = device.createBindGroupLayout({
    label: "OctahedralImpostorBaker/bakeBgl",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: BAKE_UNIFORM_BYTES }
      },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } }
    ]
  });
  const bakeLayout = device.createPipelineLayout({
    label: "OctahedralImpostorBaker/bakeLayout",
    bindGroupLayouts: [bakeBgl]
  });
  const pipelinesByCull = new Map<GPUCullMode, GPURenderPipeline>();
  const getBakePipeline = (cullMode: GPUCullMode): GPURenderPipeline => {
    let pipe = pipelinesByCull.get(cullMode);
    if (pipe) return pipe;
    pipe = device.createRenderPipeline({
      label: `OctahedralImpostorBaker/pipe-${cullMode}`,
      layout: bakeLayout,
      vertex: {
        module: bakeModule,
        entryPoint: "vs_bake",
        buffers: [
          {
            arrayStride: 32,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x3" },
              { shaderLocation: 2, offset: 24, format: "float32x2" }
            ]
          }
        ]
      },
      fragment: {
        module: bakeModule,
        entryPoint: "fs_bake",
        targets: [
          { format: "rgba8unorm" },
          { format: "rgba8unorm" },
          { format: "rgba8unorm" }
        ]
      },
      primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "less"
      }
    });
    pipelinesByCull.set(cullMode, pipe);
    return pipe;
  };

  // Fill one contiguous dynamic-offset uniform buffer for all (cell, submesh) draws.
  const uboAlign = device.limits.minUniformBufferOffsetAlignment;
  const uboStride = alignUp(BAKE_UNIFORM_BYTES, uboAlign);
  const totalDraws = gridSize * gridSize * prepared.length;
  const uboData = new Uint8Array(totalDraws * uboStride);
  const uboFloats = new Float32Array(uboData.buffer);
  const strideFloats = uboStride / 4;
  const maxIdx = gridSize - 1;

  let drawIdx = 0;
  for (let gy = 0; gy < gridSize; gy++) {
    for (let gx = 0; gx < gridSize; gx++) {
      const [dx, dy, dz] = octaHemiDecodeCpu(gx / maxIdx, gy / maxIdx);
      const basis = computeImpostorFrameBasisCpu(dx, dy, dz);
      for (let s = 0; s < prepared.length; s++) {
        const sub = prepared[s]!;
        const o = drawIdx * strideFloats;
        uboFloats[o + 0] = basis.right[0];
        uboFloats[o + 1] = basis.right[1];
        uboFloats[o + 2] = basis.right[2];
        uboFloats[o + 3] = 0;
        uboFloats[o + 4] = basis.up[0];
        uboFloats[o + 5] = basis.up[1];
        uboFloats[o + 6] = basis.up[2];
        uboFloats[o + 7] = 0;
        uboFloats[o + 8] = basis.dir[0];
        uboFloats[o + 9] = basis.dir[1];
        uboFloats[o + 10] = basis.dir[2];
        uboFloats[o + 11] = 0;
        uboFloats[o + 12] = sphere.center[0];
        uboFloats[o + 13] = sphere.center[1];
        uboFloats[o + 14] = sphere.center[2];
        uboFloats[o + 15] = sphere.radius;
        uboFloats[o + 16] = sub.baseColor[0];
        uboFloats[o + 17] = sub.baseColor[1];
        uboFloats[o + 18] = sub.baseColor[2];
        uboFloats[o + 19] = sub.baseColor[3];
        uboFloats[o + 20] = sub.ormSss[0];
        uboFloats[o + 21] = sub.ormSss[1];
        uboFloats[o + 22] = sub.ormSss[2];
        uboFloats[o + 23] = sub.ormSss[3];
        uboFloats[o + 24] = sub.flags[0];
        uboFloats[o + 25] = sub.flags[1];
        uboFloats[o + 26] = sub.flags[2];
        uboFloats[o + 27] = sub.flags[3];
        uboFloats.set(sub.model, o + 28);
        drawIdx++;
      }
    }
  }

  const bakeUbo = device.createBuffer({
    label: "OctahedralImpostorBaker/uniforms",
    size: uboData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(bakeUbo, 0, uboData.buffer, uboData.byteOffset, uboData.byteLength);
  tempBuffers.push(bakeUbo);

  const submeshBindGroups = prepared.map((sub, i) =>
    device.createBindGroup({
      label: `OctahedralImpostorBaker/bg-${i}`,
      layout: bakeBgl,
      entries: [
        { binding: 0, resource: { buffer: bakeUbo, offset: 0, size: BAKE_UNIFORM_BYTES } },
        { binding: 1, resource: sub.albedoTexture.createView() },
        { binding: 2, resource: baseSampler },
        { binding: 3, resource: sub.ormTexture.createView() }
      ]
    })
  );

  // Encode all 64 cell views + dilation + mip generation into the command transaction.
  const pass = encoder.beginRenderPass({
    label: "OctahedralImpostorBaker/renderCells",
    colorAttachments: [
      {
        view: renderAlb.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 }
      },
      {
        view: renderNd.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0.5, g: 1.0, b: 0.5, a: 1.0 }
      },
      {
        view: renderOrm.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 1.0, g: 0.7, b: 0.0, a: 0.0 }
      }
    ],
    depthStencilAttachment: {
      view: depthTex.createView(),
      depthLoadOp: "clear",
      depthStoreOp: "discard",
      depthClearValue: 1.0
    }
  });

  drawIdx = 0;
  for (let gy = 0; gy < gridSize; gy++) {
    for (let gx = 0; gx < gridSize; gx++) {
      const vx = gx * bakeCell;
      const vy = gy * bakeCell;
      pass.setViewport(vx, vy, bakeCell, bakeCell, 0, 1);
      pass.setScissorRect(vx, vy, bakeCell, bakeCell);
      for (let s = 0; s < prepared.length; s++) {
        const sub = prepared[s]!;
        pass.setPipeline(getBakePipeline(sub.cullMode));
        pass.setBindGroup(0, submeshBindGroups[s]!, [drawIdx * uboStride]);
        pass.setVertexBuffer(0, sub.vertexBuffer);
        pass.setIndexBuffer(sub.indexBuffer, "uint32");
        pass.drawIndexed(sub.indexCount);
        drawIdx++;
      }
    }
  }
  pass.end();

  if (useSsaa) {
    const ssaaUbo = device.createBuffer({
      label: "OctahedralImpostorBaker/ssaaUbo",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(ssaaUbo, 0, new Uint32Array([atlasSize, bakeSize, 0, 0]));
    tempBuffers.push(ssaaUbo);

    const ssaaModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/ssaaResolveShader",
      code: IMPOSTOR_SSAA_RESOLVE_WGSL
    });
    const ssaaPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/ssaaResolvePipe",
      layout: "auto",
      compute: { module: ssaaModule, entryPoint: "main" }
    });
    const ssaaBg = device.createBindGroup({
      label: "OctahedralImpostorBaker/ssaaResolveBg",
      layout: ssaaPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: ssaaUbo } },
        { binding: 1, resource: renderAlb.createView() },
        { binding: 2, resource: renderNd.createView() },
        { binding: 3, resource: renderOrm.createView() },
        { binding: 4, resource: albA.createView() },
        { binding: 5, resource: ndA.createView() },
        { binding: 6, resource: ormA.createView() }
      ]
    });
    const wg = Math.ceil(atlasSize / 8);
    const cp = encoder.beginComputePass({ label: "OctahedralImpostorBaker/ssaaResolve" });
    cp.setPipeline(ssaaPipeline);
    cp.setBindGroup(0, ssaaBg);
    cp.dispatchWorkgroups(wg, wg, 1);
    cp.end();
  }

  // Stage 2: True multi-view hemispherical ray-traced canopy AO + sky visibility + normal spread,
  // plus 16^3 3D Volumetric Canopy AO grid baked from the exact same N x N depth field.
  const computeUsage =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC;
  const ormAo = makeTemp2d("OctahedralImpostorBaker/ormAo", atlasSize, computeUsage);
  const visA = makeTemp2d("OctahedralImpostorBaker/visA", atlasSize, computeUsage);

  const cutoffF32 = new Float32Array([finalHandle.alphaCutoff]);
  const cutoffBits = new Uint32Array(cutoffF32.buffer)[0]!;

  const rtAoUbo = device.createBuffer({
    label: "OctahedralImpostorBaker/rtAoUbo",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(rtAoUbo, 0, new Uint32Array([atlasSize, gridSize, cellSize, cutoffBits]));
  tempBuffers.push(rtAoUbo);

  const rtAoModule = device.createShaderModule({
    label: "OctahedralImpostorBaker/rtAoShader",
    code: IMPOSTOR_RAYTRACE_AO_WGSL
  });
  const rtAoPipeline = device.createComputePipeline({
    label: "OctahedralImpostorBaker/rtAoPipe",
    layout: "auto",
    compute: { module: rtAoModule, entryPoint: "main" }
  });
  const rtAoBg = device.createBindGroup({
    layout: rtAoPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: rtAoUbo } },
      { binding: 1, resource: albA.createView() },
      { binding: 2, resource: ndA.createView() },
      { binding: 3, resource: ormA.createView() },
      { binding: 4, resource: ormAo.createView() },
      { binding: 5, resource: visA.createView() }
    ]
  });
  {
    const wg = Math.ceil(atlasSize / 8);
    const cp = encoder.beginComputePass({ label: "OctahedralImpostorBaker/raytraceCanopyAo" });
    cp.setPipeline(rtAoPipeline);
    cp.setBindGroup(0, rtAoBg);
    cp.dispatchWorkgroups(wg, wg, 1);
    cp.end();
  }

  const volUbo = device.createBuffer({
    label: "OctahedralImpostorBaker/canopyVolUbo",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(
    volUbo,
    0,
    new Uint32Array([
      atlasSize,
      gridSize,
      cellSize,
      cutoffBits,
      finalHandle.layerIndex * CANOPY_VOLUME_WORDS_PER_LAYER,
      0,
      0,
      0
    ])
  );
  tempBuffers.push(volUbo);

  const volModule = device.createShaderModule({
    label: "OctahedralImpostorBaker/canopyVolShader",
    code: IMPOSTOR_CANOPY_VOLUME_WGSL
  });
  const volPipeline = device.createComputePipeline({
    label: "OctahedralImpostorBaker/canopyVolPipe",
    layout: "auto",
    compute: { module: volModule, entryPoint: "main" }
  });
  const volBg = device.createBindGroup({
    layout: volPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: volUbo } },
      { binding: 1, resource: albA.createView() },
      { binding: 2, resource: ndA.createView() },
      { binding: 3, resource: { buffer: targetAtlas.canopyVoxelStore } }
    ]
  });
  {
    const cp = encoder.beginComputePass({ label: "OctahedralImpostorBaker/bakeCanopyVolume" });
    cp.setPipeline(volPipeline);
    cp.setBindGroup(0, volBg);
    cp.dispatchWorkgroups(Math.ceil(CANOPY_VOLUME_WORDS_PER_LAYER / 64), 1, 1);
    cp.end();
  }

  // Cell-clamped 4-plane edge dilation (ping-pong A <-> B).
  let curAlb = albA;
  let curNd = ndA;
  let curOrm = ormAo;
  let curVis = visA;
  if (dilateIterations > 0) {
    const albB = makeTemp2d("OctahedralImpostorBaker/albB", atlasSize, computeUsage);
    const ndB = makeTemp2d("OctahedralImpostorBaker/ndB", atlasSize, computeUsage);
    const ormB = makeTemp2d("OctahedralImpostorBaker/ormB", atlasSize, computeUsage);
    const visB = makeTemp2d("OctahedralImpostorBaker/visB", atlasSize, computeUsage);

    const dilateUbo = device.createBuffer({
      label: "OctahedralImpostorBaker/dilateUbo",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(dilateUbo, 0, new Uint32Array([atlasSize, cellSize, 0, 0]));
    tempBuffers.push(dilateUbo);

    const dilateModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/dilateShader",
      code: IMPOSTOR_DILATE_WGSL
    });
    const dilatePipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/dilatePipe",
      layout: "auto",
      compute: { module: dilateModule, entryPoint: "main" }
    });
    const dilateLayout = dilatePipeline.getBindGroupLayout(0);
    const bgAtoB = device.createBindGroup({
      layout: dilateLayout,
      entries: [
        { binding: 0, resource: { buffer: dilateUbo } },
        { binding: 1, resource: albA.createView() },
        { binding: 2, resource: ndA.createView() },
        { binding: 3, resource: ormAo.createView() },
        { binding: 4, resource: visA.createView() },
        { binding: 5, resource: albB.createView() },
        { binding: 6, resource: ndB.createView() },
        { binding: 7, resource: ormB.createView() },
        { binding: 8, resource: visB.createView() }
      ]
    });
    const bgBtoA = device.createBindGroup({
      layout: dilateLayout,
      entries: [
        { binding: 0, resource: { buffer: dilateUbo } },
        { binding: 1, resource: albB.createView() },
        { binding: 2, resource: ndB.createView() },
        { binding: 3, resource: ormB.createView() },
        { binding: 4, resource: visB.createView() },
        { binding: 5, resource: albA.createView() },
        { binding: 6, resource: ndA.createView() },
        { binding: 7, resource: ormAo.createView() },
        { binding: 8, resource: visA.createView() }
      ]
    });
    const wg = Math.ceil(atlasSize / 8);
    for (let it = 0; it < dilateIterations; it++) {
      const cp = encoder.beginComputePass({ label: `OctahedralImpostorBaker/dilate-${it}` });
      cp.setPipeline(dilatePipeline);
      cp.setBindGroup(0, (it & 1) === 0 ? bgAtoB : bgBtoA);
      cp.dispatchWorkgroups(wg, wg, 1);
      cp.end();
    }
    if ((dilateIterations & 1) === 1) {
      curAlb = albB;
      curNd = ndB;
      curOrm = ormB;
      curVis = visB;
    }
  }

  // Copy mip 0 into target atlas layer.
  const copyLayerMip = (
    srcAlb: GPUTexture,
    srcNd: GPUTexture,
    srcOrm: GPUTexture,
    srcVis: GPUTexture,
    mipLevel: number,
    dim: number
  ) => {
    const dstOrigin = [0, 0, finalHandle.layerIndex] as const;
    encoder.copyTextureToTexture(
      { texture: srcAlb },
      { texture: targetAtlas.albedoAlpha, mipLevel, origin: dstOrigin },
      [dim, dim, 1]
    );
    encoder.copyTextureToTexture(
      { texture: srcNd },
      { texture: targetAtlas.normalDepth, mipLevel, origin: dstOrigin },
      [dim, dim, 1]
    );
    encoder.copyTextureToTexture(
      { texture: srcOrm },
      { texture: targetAtlas.ormSss, mipLevel, origin: dstOrigin },
      [dim, dim, 1]
    );
    encoder.copyTextureToTexture(
      { texture: srcVis },
      { texture: targetAtlas.canopyVis, mipLevel, origin: dstOrigin },
      [dim, dim, 1]
    );
  };
  copyLayerMip(curAlb, curNd, curOrm, curVis, 0, atlasSize);

  // Generate physically linear mip levels 1..mipCount-1 strictly within cells, then calibrate each
  // octahedral view cell's mip alpha against its exact mip-0 bilinear coverage at `alphaCutoff` (R1.08).
  if (mipCount > 1) {
    const mipModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/mipShader",
      code: IMPOSTOR_MIP_WGSL
    });
    const mipPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/mipPipe",
      layout: "auto",
      compute: { module: mipModule, entryPoint: "main" }
    });
    const mipLayout = mipPipeline.getBindGroupLayout(0);

    const covTargetModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/covTargetShader",
      code: IMPOSTOR_CELL_COVERAGE_TARGET_WGSL
    });
    const covTargetPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/covTargetPipe",
      layout: "auto",
      compute: { module: covTargetModule, entryPoint: "main" }
    });
    const covCalModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/covCalShader",
      code: IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL
    });
    const covCalPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/covCalPipe",
      layout: "auto",
      compute: { module: covCalModule, entryPoint: "main" }
    });
    const covCalLayout = covCalPipeline.getBindGroupLayout(0);

    const cellTargetsBuf = device.createBuffer({
      label: "OctahedralImpostorBaker/cellCoverageTargets",
      size: Math.max(16, gridSize * gridSize * 4),
      usage: GPUBufferUsage.STORAGE
    });
    tempBuffers.push(cellTargetsBuf);

    const targetUbo = device.createBuffer({
      label: "OctahedralImpostorBaker/covTargetUbo",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(targetUbo, 0, new Uint32Array([gridSize, cellSize, cutoffBits, 0]));
    tempBuffers.push(targetUbo);

    const targetBg = device.createBindGroup({
      layout: covTargetPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: targetUbo } },
        { binding: 1, resource: curAlb.createView() },
        { binding: 2, resource: { buffer: cellTargetsBuf } }
      ]
    });
    {
      const cp = encoder.beginComputePass({ label: "OctahedralImpostorBaker/mip0CellCoverageTarget" });
      cp.setPipeline(covTargetPipeline);
      cp.setBindGroup(0, targetBg);
      cp.dispatchWorkgroups(gridSize, gridSize, 1);
      cp.end();
    }

    // Keep `srcAlb` on the uncalibrated physical linear downsample chain so higher mips never compound bias.
    let srcAlb = curAlb;
    let srcNd = curNd;
    let srcOrm = curOrm;
    let srcVis = curVis;
    let srcDim = atlasSize;
    let dstCell = cellSize;

    for (let mip = 1; mip < mipCount; mip++) {
      const dstDim = srcDim >> 1;
      dstCell = dstCell >> 1;
      const dstAlb = makeTemp2d(`OctahedralImpostorBaker/mipAlb-${mip}`, dstDim, computeUsage);
      const calAlb = makeTemp2d(`OctahedralImpostorBaker/mipCalAlb-${mip}`, dstDim, computeUsage);
      const dstNd = makeTemp2d(`OctahedralImpostorBaker/mipNd-${mip}`, dstDim, computeUsage);
      const dstOrm = makeTemp2d(`OctahedralImpostorBaker/mipOrm-${mip}`, dstDim, computeUsage);
      const dstVis = makeTemp2d(`OctahedralImpostorBaker/mipVis-${mip}`, dstDim, computeUsage);

      const mipUbo = device.createBuffer({
        label: `OctahedralImpostorBaker/mipUbo-${mip}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(mipUbo, 0, new Uint32Array([dstDim, dstCell, srcDim, 0]));
      tempBuffers.push(mipUbo);

      const mipBg = device.createBindGroup({
        layout: mipLayout,
        entries: [
          { binding: 0, resource: { buffer: mipUbo } },
          { binding: 1, resource: srcAlb.createView() },
          { binding: 2, resource: srcNd.createView() },
          { binding: 3, resource: srcOrm.createView() },
          { binding: 4, resource: srcVis.createView() },
          { binding: 5, resource: dstAlb.createView() },
          { binding: 6, resource: dstNd.createView() },
          { binding: 7, resource: dstOrm.createView() },
          { binding: 8, resource: dstVis.createView() }
        ]
      });
      {
        const cp = encoder.beginComputePass({ label: `OctahedralImpostorBaker/mip-${mip}` });
        cp.setPipeline(mipPipeline);
        cp.setBindGroup(0, mipBg);
        const wg = Math.max(1, Math.ceil(dstDim / 8));
        cp.dispatchWorkgroups(wg, wg, 1);
        cp.end();
      }

      const calUbo = device.createBuffer({
        label: `OctahedralImpostorBaker/mipCalUbo-${mip}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(calUbo, 0, new Uint32Array([gridSize, dstCell, cutoffBits, 0]));
      tempBuffers.push(calUbo);

      const calBg = device.createBindGroup({
        layout: covCalLayout,
        entries: [
          { binding: 0, resource: { buffer: calUbo } },
          { binding: 1, resource: dstAlb.createView() },
          { binding: 2, resource: { buffer: cellTargetsBuf } },
          { binding: 3, resource: calAlb.createView() }
        ]
      });
      {
        const cp = encoder.beginComputePass({ label: `OctahedralImpostorBaker/mipCalibrate-${mip}` });
        cp.setPipeline(covCalPipeline);
        cp.setBindGroup(0, calBg);
        cp.dispatchWorkgroups(gridSize, gridSize, 1);
        cp.end();
      }

      copyLayerMip(calAlb, dstNd, dstOrm, dstVis, mip, dstDim);
      srcAlb = dstAlb;
      srcNd = dstNd;
      srcOrm = dstOrm;
      srcVis = dstVis;
      srcDim = dstDim;
    }
  }

  atlas.rebuildCanopyVolumeBuffer(command);

  const cleanup = () => {
    for (const buf of tempBuffers) buf.destroy();
    for (const tex of tempTextures) tex.destroy();
  };
  command.observeSubmission({
    submitted: (fence) => {
      void fence.then(cleanup, cleanup);
    },
    aborted: () => cleanup(),
    failed: () => {}
  });
  if (ownCommand) {
    command.finish();
  }

  return finalHandle;
}

interface ImpostorBc7Pipelines {
  readonly layout: GPUBindGroupLayout;
  readonly try456: GPUComputePipeline;
  readonly try137: GPUComputePipeline;
  readonly encode: GPUComputePipeline;
}

const impostorBc7PipelineCache = new WeakMap<GPUDevice, ImpostorBc7Pipelines>();

function getImpostorBc7Pipelines(device: GPUDevice): ImpostorBc7Pipelines {
  const existing = impostorBc7PipelineCache.get(device);
  if (existing) {
    return existing;
  }
  const layout = device.createBindGroupLayout({
    label: "OctahedralImpostorBaker/DirectXTexBC7BindGroupLayout",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 48 }
      }
    ]
  });
  const pipelineLayout = device.createPipelineLayout({
    label: "OctahedralImpostorBaker/DirectXTexBC7PipelineLayout",
    bindGroupLayouts: [layout]
  });
  const module = device.createShaderModule({
    label: "OctahedralImpostorBaker/DirectXTexBC7 (MIT)",
    code: DIRECTXTEX_BC7_WGSL
  });
  const created: ImpostorBc7Pipelines = {
    layout,
    try456: device.createComputePipeline({
      label: "OctahedralImpostorBaker/DirectXTexBC7/TryMode456CS",
      layout: pipelineLayout,
      compute: { module, entryPoint: "TryMode456CS" }
    }),
    try137: device.createComputePipeline({
      label: "OctahedralImpostorBaker/DirectXTexBC7/TryMode137CS",
      layout: pipelineLayout,
      compute: { module, entryPoint: "TryMode137CS" }
    }),
    encode: device.createComputePipeline({
      label: "OctahedralImpostorBaker/DirectXTexBC7/EncodeBlockCS",
      layout: pipelineLayout,
      compute: { module, entryPoint: "EncodeBlockCS" }
    })
  };
  impostorBc7PipelineCache.set(device, created);
  return created;
}

function packRgba8PlaneForBufferCopy(
  src: Uint8Array,
  atlasSize: number,
  paddedBytesPerRow: number
): Uint8Array {
  const tightRowBytes = atlasSize * 4;
  if (paddedBytesPerRow === tightRowBytes) {
    return src;
  }
  const padded = new Uint8Array(paddedBytesPerRow * atlasSize);
  for (let y = 0; y < atlasSize; y++) {
    padded.set(src.subarray(y * tightRowBytes, (y + 1) * tightRowBytes), y * paddedBytesPerRow);
  }
  return padded;
}

function validatePrebakedBundleLayers(
  layers: readonly PrebakedOctahedralImpostorLayer[],
  atlasSize: number
): void {
  const expectedBytes = atlasSize * atlasSize * 4;
  for (const entry of layers) {
    if (
      entry.albedoAlphaMip0.byteLength !== expectedBytes ||
      entry.normalDepthMip0.byteLength !== expectedBytes ||
      entry.ormSssMip0.byteLength !== expectedBytes
    ) {
      throw new RangeError(
        `Prebaked impostor mip-0 planes must each be ${expectedBytes} bytes (${atlasSize}x${atlasSize} RGBA8)`
      );
    }
    if (entry.canopyVisMip0 !== undefined && entry.canopyVisMip0.byteLength !== expectedBytes) {
      throw new RangeError(
        `Prebaked canopyVis mip-0 plane must be ${expectedBytes} bytes (${atlasSize}x${atlasSize} RGBA8)`
      );
    }
    if (
      entry.canopyVolumeWords !== undefined &&
      entry.canopyVolumeWords.length !== CANOPY_VOLUME_WORDS_PER_LAYER
    ) {
      throw new RangeError(
        `Prebaked canopyVolumeWords must have ${CANOPY_VOLUME_WORDS_PER_LAYER} u32 words`
      );
    }
  }
}

/**
 * Encodes a batch of pre-baked impostor layers onto a single `GPUCommandContext`.
 * Every layer's RGBA8 planes, canopy voxel words, and UBOs are placed into independent,
 * non-overlapping staging slices via `command.allocateStagingSlice(...)` and transferred
 * in strict encoder order via `copyBufferToTexture` / `copyBufferToBuffer`, so the shared
 * scratch textures and BC7 buffers are reused safely across all layers with ZERO per-layer
 * `queue.submit` calls and ZERO cross-layer overwrite.
 */
function encodePrebakedUploadBatch(
  graphics: GraphicsContext,
  gridSize: number,
  cellSize: number,
  layers: readonly PrebakedOctahedralImpostorLayer[],
  totalRequiredLayers: number,
  preferredFormat: "bc7-rgba-unorm" | "rgba8unorm",
  command: GPUCommandContext,
  reservedHandles: readonly OctahedralImpostorHandle[] | undefined,
  rebuildCanopyAfter: boolean
): readonly OctahedralImpostorHandle[] {
  const device = graphics.device;
  const atlas = graphics.impostorAtlas;
  const atlasSize = gridSize * cellSize;
  const encoder = command.gpu_encoder;
  const paddedBytesPerRow = alignUp(atlasSize * 4, 256);
  const paddedPlaneBytes = paddedBytesPerRow * atlasSize;

  const targetAtlas = atlas.ensureLayerCapacity(
    totalRequiredLayers,
    gridSize,
    cellSize,
    preferredFormat,
    command
  );
  const useBc7 = targetAtlas.format === "bc7-rgba-unorm" && graphics.can_encode_bc7_rgba;
  const mipCount = targetAtlas.mipCount;

  const handles: OctahedralImpostorHandle[] = [];
  if (reservedHandles !== undefined) {
    for (let i = 0; i < layers.length; i++) {
      const handle = reservedHandles[i]!;
      atlas.commitReservedLayer(handle, command);
      handles.push(handle);
    }
  } else {
    for (const entry of layers) {
      const handle = atlas.registerLayer(
        {
          gridSize,
          cellSize,
          mipCount,
          center: entry.center,
          radius: entry.radius,
          alphaCutoff: entry.alphaCutoff,
          subsurfaceColor: entry.subsurfaceColor,
          subsurfaceWeight: entry.subsurfaceWeight,
          subsurfacePower: entry.subsurfacePower,
          subsurfaceThickness: entry.subsurfaceThickness,
          depthScale: entry.depthScale
        },
        command,
        preferredFormat
      );
      handles.push(handle);
    }
  }

  let estimatedStagingBytes = 0;
  for (const entry of layers) {
    estimatedStagingBytes += paddedPlaneBytes * (entry.canopyVisMip0 !== undefined ? 4 : 3);
    if (entry.canopyVolumeWords !== undefined) {
      estimatedStagingBytes += CANOPY_VOLUME_BYTES_PER_LAYER;
    }
    estimatedStagingBytes += 512;
  }

  const stageAndCopyBuffer = (
    dst: GPUBuffer,
    dstOffset: number,
    data: ArrayBuffer | ArrayBufferView
  ): void => {
    const slice = command.allocateStagingSlice(data, 4, estimatedStagingBytes);
    command.copyBufferToBuffer(slice.buffer, slice.offset, dst, dstOffset, slice.size);
  };

  const tempBuffers: GPUBuffer[] = [];
  const tempTextures: GPUTexture[] = [];
  const makeTemp2d = (label: string, size: number, usage: GPUTextureUsageFlags): GPUTexture => {
    const tex = device.createTexture({
      label,
      size: [size, size, 1],
      format: "rgba8unorm",
      usage
    });
    tempTextures.push(tex);
    return tex;
  };
  const makeTempUniform = (label: string, data: ArrayBuffer | ArrayBufferView): GPUBuffer => {
    const buf = device.createBuffer({
      label,
      size: alignUp(data.byteLength, 16),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    tempBuffers.push(buf);
    stageAndCopyBuffer(buf, 0, data);
    return buf;
  };

  let mipPipeline: GPUComputePipeline | undefined;
  let mipLayout: GPUBindGroupLayout | undefined;
  let covTargetPipeline: GPUComputePipeline | undefined;
  let covTargetLayout: GPUBindGroupLayout | undefined;
  let covCalPipeline: GPUComputePipeline | undefined;
  let covCalLayout: GPUBindGroupLayout | undefined;
  let cellTargetsBuf: GPUBuffer | undefined;
  const mipUbos: GPUBuffer[] = [];
  if (mipCount > 1) {
    const mipModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/prebakedMipShader",
      code: IMPOSTOR_MIP_WGSL
    });
    mipPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/prebakedMipPipe",
      layout: "auto",
      compute: { module: mipModule, entryPoint: "main" }
    });
    mipLayout = mipPipeline.getBindGroupLayout(0);
    const covTargetModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/prebakedCovTargetShader",
      code: IMPOSTOR_CELL_COVERAGE_TARGET_WGSL
    });
    covTargetPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/prebakedCovTargetPipe",
      layout: "auto",
      compute: { module: covTargetModule, entryPoint: "main" }
    });
    covTargetLayout = covTargetPipeline.getBindGroupLayout(0);
    const covCalModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/prebakedCovCalShader",
      code: IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL
    });
    covCalPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/prebakedCovCalPipe",
      layout: "auto",
      compute: { module: covCalModule, entryPoint: "main" }
    });
    covCalLayout = covCalPipeline.getBindGroupLayout(0);
    cellTargetsBuf = device.createBuffer({
      label: "OctahedralImpostorBaker/prebakedCellCoverageTargets",
      size: Math.max(16, gridSize * gridSize * 4),
      usage: GPUBufferUsage.STORAGE
    });
    tempBuffers.push(cellTargetsBuf);
    let srcDim = atlasSize;
    let dstCell = cellSize;
    for (let mip = 1; mip < mipCount; mip++) {
      const dstDim = srcDim >> 1;
      dstCell = dstCell >> 1;
      mipUbos.push(
        makeTempUniform(
          `OctahedralImpostorBaker/prebakedMipUbo-${mip}`,
          new Uint32Array([dstDim, dstCell, srcDim, 0])
        )
      );
      srcDim = dstDim;
    }
  }

  const anyMissingCanopyVis = layers.some((entry) => entry.canopyVisMip0 === undefined);
  const anyMissingCanopyVol = layers.some((entry) => entry.canopyVolumeWords === undefined);

  let rtAoPipeline: GPUComputePipeline | undefined;
  let rtAoLayout: GPUBindGroupLayout | undefined;
  if (anyMissingCanopyVis) {
    const rtAoModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/prebakedRtAoShader",
      code: IMPOSTOR_RAYTRACE_AO_WGSL
    });
    rtAoPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/prebakedRtAoPipe",
      layout: "auto",
      compute: { module: rtAoModule, entryPoint: "main" }
    });
    rtAoLayout = rtAoPipeline.getBindGroupLayout(0);
  }

  let volPipeline: GPUComputePipeline | undefined;
  let volLayout: GPUBindGroupLayout | undefined;
  if (anyMissingCanopyVol) {
    const volModule = device.createShaderModule({
      label: "OctahedralImpostorBaker/prebakedCanopyVolShader",
      code: IMPOSTOR_CANOPY_VOLUME_WGSL
    });
    volPipeline = device.createComputePipeline({
      label: "OctahedralImpostorBaker/prebakedCanopyVolPipe",
      layout: "auto",
      compute: { module: volModule, entryPoint: "main" }
    });
    volLayout = volPipeline.getBindGroupLayout(0);
  }

  const computeUsage =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC;
  const mip0Usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const needScratch0 = useBc7 || mipCount > 1 || anyMissingCanopyVis || anyMissingCanopyVol;
  const src0Alb = needScratch0
    ? makeTemp2d("OctahedralImpostorBaker/prebakedSrc0Alb", atlasSize, mip0Usage)
    : undefined;
  const src0Nd = needScratch0
    ? makeTemp2d("OctahedralImpostorBaker/prebakedSrc0Nd", atlasSize, mip0Usage)
    : undefined;
  const src0Orm = needScratch0
    ? makeTemp2d("OctahedralImpostorBaker/prebakedSrc0Orm", atlasSize, mip0Usage)
    : undefined;
  const src0Vis = needScratch0
    ? makeTemp2d("OctahedralImpostorBaker/prebakedSrc0Vis", atlasSize, mip0Usage)
    : undefined;
  const rtOrmDst = anyMissingCanopyVis
    ? makeTemp2d("OctahedralImpostorBaker/prebakedRtOrmDst", atlasSize, computeUsage)
    : undefined;
  const rtVisDst = anyMissingCanopyVis
    ? makeTemp2d("OctahedralImpostorBaker/prebakedRtVisDst", atlasSize, computeUsage)
    : undefined;

  let bc7Pipelines: ImpostorBc7Pipelines | undefined;
  let bc7ScratchA: GPUBuffer | undefined;
  let bc7ScratchB: GPUBuffer | undefined;
  let bc7BlocksBuf: GPUBuffer | undefined;
  let bc7ParamsBuf: GPUBuffer | undefined;
  const bc7ParamStride = Math.max(256, device.limits.minUniformBufferOffsetAlignment);
  if (useBc7) {
    bc7Pipelines = getImpostorBc7Pipelines(device);
    const mip0BlocksX = Math.ceil(atlasSize / 4);
    const mip0BlocksY = Math.ceil(atlasSize / 4);
    const mip0RowBytes = alignUp(mip0BlocksX * 16, 256);
    const mip0BlockBytes = mip0RowBytes * mip0BlocksY;
    const mip0ScratchBytes = Math.max(256, alignUp(mip0BlocksX * mip0BlocksY * 16, 256));
    bc7ScratchA = device.createBuffer({
      label: "OctahedralImpostorBaker/bc7ScratchA",
      size: mip0ScratchBytes,
      usage: GPUBufferUsage.STORAGE
    });
    bc7ScratchB = device.createBuffer({
      label: "OctahedralImpostorBaker/bc7ScratchB",
      size: mip0ScratchBytes,
      usage: GPUBufferUsage.STORAGE
    });
    bc7BlocksBuf = device.createBuffer({
      label: "OctahedralImpostorBaker/bc7ScratchBlocks",
      size: mip0BlockBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const paramsTotalBytes = mipCount * 3 * bc7ParamStride;
    const paramsBytes = new ArrayBuffer(paramsTotalBytes);
    const paramsView = new DataView(paramsBytes);
    const modeIds = [1, 3, 7];
    for (let mip = 0; mip < mipCount; mip++) {
      const dim = Math.max(1, atlasSize >> mip);
      const blocksX = Math.ceil(dim / 4);
      const blocksY = Math.ceil(dim / 4);
      const bytesPerRow = alignUp(blocksX * 16, 256);
      const rowStrideVec4 = bytesPerRow / 16;
      for (let slot = 0; slot < modeIds.length; slot++) {
        const at = (mip * 3 + slot) * bc7ParamStride;
        paramsView.setUint32(at + 0, 0, true);
        paramsView.setUint32(at + 4, 0, true);
        paramsView.setUint32(at + 8, dim, true);
        paramsView.setUint32(at + 12, dim, true);
        paramsView.setUint32(at + 16, blocksX, true);
        paramsView.setUint32(at + 20, blocksY, true);
        paramsView.setUint32(at + 24, modeIds[slot]!, true);
        paramsView.setUint32(at + 28, rowStrideVec4, true);
        paramsView.setFloat32(at + 32, 1.0, true);
        paramsView.setUint32(at + 36, 0, true);
        paramsView.setUint32(at + 40, 0, true);
        paramsView.setUint32(at + 44, 0, true);
      }
    }
    bc7ParamsBuf = makeTempUniform("OctahedralImpostorBaker/bc7Params", paramsBytes);
    tempBuffers.push(bc7ScratchA, bc7ScratchB, bc7BlocksBuf);
  }

  const encodeBc7Plane = (
    enc: GPUCommandEncoder,
    srcTex: GPUTexture,
    dstTex: GPUTexture,
    layerIndex: number,
    mipLevel: number,
    dim: number
  ): void => {
    const pipes = bc7Pipelines!;
    const blocksX = Math.ceil(dim / 4);
    const blocksY = Math.ceil(dim / 4);
    const bytesPerRow = alignUp(blocksX * 16, 256);
    const levelBytes = bytesPerRow * blocksY;
    const scratchSize = Math.max(16, blocksX * blocksY * 16);
    const sourceView = srcTex.createView({ usage: GPUTextureUsage.TEXTURE_BINDING });
    const paramResource = { buffer: bc7ParamsBuf!, offset: 0, size: 48 };
    const bgBtoA = device.createBindGroup({
      layout: pipes.layout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: bc7ScratchB!, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: bc7ScratchA!, offset: 0, size: scratchSize } },
        { binding: 3, resource: paramResource }
      ]
    });
    const bgAtoB = device.createBindGroup({
      layout: pipes.layout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: bc7ScratchA!, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: bc7ScratchB!, offset: 0, size: scratchSize } },
        { binding: 3, resource: paramResource }
      ]
    });

    const baseOff = mipLevel * 3 * bc7ParamStride;
    const offM1 = baseOff + 0 * bc7ParamStride;
    const offM3 = baseOff + 1 * bc7ParamStride;
    const offM7 = baseOff + 2 * bc7ParamStride;
    const wg4x = Math.ceil(blocksX / 4);

    const cp = enc.beginComputePass({
      label: `OctahedralImpostorBaker/mitBc7-${layerIndex}-m${mipLevel}`
    });
    // Fast 3-pass Microsoft DirectXTex BC7 (MIT) modes 4,5,6 + 1,3,7 (2.44x faster, -0.39 dB vs 3-subset 0/2).
    cp.setPipeline(pipes.try456);
    cp.setBindGroup(0, bgBtoA, [offM1]);
    cp.dispatchWorkgroups(wg4x, blocksY, 1);

    let resultInA = true;
    const runTry137 = (paramOff: number) => {
      cp.setPipeline(pipes.try137);
      cp.setBindGroup(0, resultInA ? bgAtoB : bgBtoA, [paramOff]);
      cp.dispatchWorkgroups(blocksX, blocksY, 1);
      resultInA = !resultInA;
    };
    runTry137(offM1);
    runTry137(offM3);
    runTry137(offM7);

    const finalScratch = resultInA ? bc7ScratchA! : bc7ScratchB!;
    const bgEncode = device.createBindGroup({
      layout: pipes.layout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: finalScratch, offset: 0, size: scratchSize } },
        { binding: 2, resource: { buffer: bc7BlocksBuf!, offset: 0, size: levelBytes } },
        { binding: 3, resource: paramResource }
      ]
    });
    cp.setPipeline(pipes.encode);
    cp.setBindGroup(0, bgEncode, [offM1]);
    cp.dispatchWorkgroups(wg4x, blocksY, 1);
    cp.end();

    enc.copyBufferToTexture(
      { buffer: bc7BlocksBuf!, offset: 0, bytesPerRow },
      { texture: dstTex, mipLevel, origin: [0, 0, layerIndex] },
      [blocksX * 4, blocksY * 4, 1]
    );
  };

  const mipChainTargets: {
    alb: GPUTexture;
    calAlb: GPUTexture;
    nd: GPUTexture;
    orm: GPUTexture;
    vis: GPUTexture;
    dim: number;
    cellDim: number;
  }[] = [];
  if (mipCount > 1) {
    let dim = atlasSize;
    let cellDim = cellSize;
    for (let mip = 1; mip < mipCount; mip++) {
      dim = dim >> 1;
      cellDim = cellDim >> 1;
      mipChainTargets.push({
        alb: makeTemp2d(`OctahedralImpostorBaker/prebakedDstAlb-${mip}`, dim, computeUsage),
        calAlb: makeTemp2d(`OctahedralImpostorBaker/prebakedDstCalAlb-${mip}`, dim, computeUsage),
        nd: makeTemp2d(`OctahedralImpostorBaker/prebakedDstNd-${mip}`, dim, computeUsage),
        orm: makeTemp2d(`OctahedralImpostorBaker/prebakedDstOrm-${mip}`, dim, computeUsage),
        vis: makeTemp2d(`OctahedralImpostorBaker/prebakedDstVis-${mip}`, dim, computeUsage),
        dim,
        cellDim
      });
    }
  }

  for (let i = 0; i < layers.length; i++) {
    const entry = layers[i]!;
    const layerIndex = handles[i]!.layerIndex;
    const dstOrigin = [0, 0, layerIndex] as const;

    // Stage each mip-0 plane into its own independent staging slice so every layer's
    // copyBufferToTexture -> compute -> BC7 sequence executes in strict single-encoder order
    // without cross-layer overwrite or per-layer private queue.submit calls.
    const albSlice = command.allocateStagingSlice(
      packRgba8PlaneForBufferCopy(entry.albedoAlphaMip0, atlasSize, paddedBytesPerRow),
      256,
      estimatedStagingBytes
    );
    const ndSlice = command.allocateStagingSlice(
      packRgba8PlaneForBufferCopy(entry.normalDepthMip0, atlasSize, paddedBytesPerRow),
      256,
      estimatedStagingBytes
    );
    const ormSlice = command.allocateStagingSlice(
      packRgba8PlaneForBufferCopy(entry.ormSssMip0, atlasSize, paddedBytesPerRow),
      256,
      estimatedStagingBytes
    );
    const visSlice =
      entry.canopyVisMip0 !== undefined
        ? command.allocateStagingSlice(
            packRgba8PlaneForBufferCopy(entry.canopyVisMip0, atlasSize, paddedBytesPerRow),
            256,
            estimatedStagingBytes
          )
        : undefined;

    if (useBc7) {
      command.copyBufferToTexture(
        { buffer: albSlice.buffer, offset: albSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: src0Alb! },
        [atlasSize, atlasSize, 1]
      );
      command.copyBufferToTexture(
        { buffer: ndSlice.buffer, offset: ndSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: src0Nd! },
        [atlasSize, atlasSize, 1]
      );
      command.copyBufferToTexture(
        { buffer: ormSlice.buffer, offset: ormSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: src0Orm! },
        [atlasSize, atlasSize, 1]
      );
      if (visSlice !== undefined) {
        command.copyBufferToTexture(
          { buffer: visSlice.buffer, offset: visSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
          { texture: src0Vis! },
          [atlasSize, atlasSize, 1]
        );
      }
    } else {
      command.copyBufferToTexture(
        { buffer: albSlice.buffer, offset: albSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: targetAtlas.albedoAlpha, mipLevel: 0, origin: dstOrigin },
        [atlasSize, atlasSize, 1]
      );
      command.copyBufferToTexture(
        { buffer: ndSlice.buffer, offset: ndSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: targetAtlas.normalDepth, mipLevel: 0, origin: dstOrigin },
        [atlasSize, atlasSize, 1]
      );
      command.copyBufferToTexture(
        { buffer: ormSlice.buffer, offset: ormSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
        { texture: targetAtlas.ormSss, mipLevel: 0, origin: dstOrigin },
        [atlasSize, atlasSize, 1]
      );
      if (visSlice !== undefined) {
        command.copyBufferToTexture(
          { buffer: visSlice.buffer, offset: visSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
          { texture: targetAtlas.canopyVis, mipLevel: 0, origin: dstOrigin },
          [atlasSize, atlasSize, 1]
        );
      }
    }

    if (entry.canopyVolumeWords !== undefined) {
      stageAndCopyBuffer(
        targetAtlas.canopyVoxelStore,
        layerIndex * CANOPY_VOLUME_BYTES_PER_LAYER,
        entry.canopyVolumeWords
      );
    }

    if (needScratch0 && src0Alb && src0Nd && src0Orm && src0Vis) {
      if (!useBc7) {
        command.copyBufferToTexture(
          { buffer: albSlice.buffer, offset: albSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
          { texture: src0Alb },
          [atlasSize, atlasSize, 1]
        );
        command.copyBufferToTexture(
          { buffer: ndSlice.buffer, offset: ndSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
          { texture: src0Nd },
          [atlasSize, atlasSize, 1]
        );
        command.copyBufferToTexture(
          { buffer: ormSlice.buffer, offset: ormSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
          { texture: src0Orm },
          [atlasSize, atlasSize, 1]
        );
        if (visSlice !== undefined) {
          command.copyBufferToTexture(
            { buffer: visSlice.buffer, offset: visSlice.offset, bytesPerRow: paddedBytesPerRow, rowsPerImage: atlasSize },
            { texture: src0Vis },
            [atlasSize, atlasSize, 1]
          );
        }
      }

      let mip0OrmSrc: GPUTexture = src0Orm;
      let mip0VisSrc: GPUTexture = src0Vis;

      const cutoffF32 = new Float32Array([entry.alphaCutoff]);
      const cutoffBits = new Uint32Array(cutoffF32.buffer)[0]!;

      if (entry.canopyVisMip0 === undefined && rtAoPipeline && rtAoLayout && rtOrmDst && rtVisDst) {
        const ubo = makeTempUniform(
          `OctahedralImpostorBaker/prebakedRtAoUbo-${layerIndex}`,
          new Uint32Array([atlasSize, gridSize, cellSize, cutoffBits])
        );
        const bg = device.createBindGroup({
          layout: rtAoLayout,
          entries: [
            { binding: 0, resource: { buffer: ubo } },
            { binding: 1, resource: src0Alb.createView() },
            { binding: 2, resource: src0Nd.createView() },
            { binding: 3, resource: src0Orm.createView() },
            { binding: 4, resource: rtOrmDst.createView() },
            { binding: 5, resource: rtVisDst.createView() }
          ]
        });
        const wg = Math.ceil(atlasSize / 8);
        const cp = encoder.beginComputePass({ label: `OctahedralImpostorBaker/prebakedRtAo-${layerIndex}` });
        cp.setPipeline(rtAoPipeline);
        cp.setBindGroup(0, bg);
        cp.dispatchWorkgroups(wg, wg, 1);
        cp.end();
        if (!useBc7) {
          encoder.copyTextureToTexture(
            { texture: rtOrmDst },
            { texture: targetAtlas.ormSss, mipLevel: 0, origin: dstOrigin },
            [atlasSize, atlasSize, 1]
          );
          encoder.copyTextureToTexture(
            { texture: rtVisDst },
            { texture: targetAtlas.canopyVis, mipLevel: 0, origin: dstOrigin },
            [atlasSize, atlasSize, 1]
          );
        }
        mip0OrmSrc = rtOrmDst;
        mip0VisSrc = rtVisDst;
      }

      if (useBc7) {
        encodeBc7Plane(encoder, src0Alb, targetAtlas.albedoAlpha, layerIndex, 0, atlasSize);
        encodeBc7Plane(encoder, src0Nd, targetAtlas.normalDepth, layerIndex, 0, atlasSize);
        encodeBc7Plane(encoder, mip0OrmSrc, targetAtlas.ormSss, layerIndex, 0, atlasSize);
        encodeBc7Plane(encoder, mip0VisSrc, targetAtlas.canopyVis, layerIndex, 0, atlasSize);
      }

      if (entry.canopyVolumeWords === undefined && volPipeline && volLayout) {
        const volUbo = makeTempUniform(
          `OctahedralImpostorBaker/prebakedVolUbo-${layerIndex}`,
          new Uint32Array([
            atlasSize,
            gridSize,
            cellSize,
            cutoffBits,
            layerIndex * CANOPY_VOLUME_WORDS_PER_LAYER,
            0,
            0,
            0
          ])
        );
        const volBg = device.createBindGroup({
          layout: volLayout,
          entries: [
            { binding: 0, resource: { buffer: volUbo } },
            { binding: 1, resource: src0Alb.createView() },
            { binding: 2, resource: src0Nd.createView() },
            { binding: 3, resource: { buffer: targetAtlas.canopyVoxelStore } }
          ]
        });
        const cp = encoder.beginComputePass({ label: `OctahedralImpostorBaker/prebakedVol-${layerIndex}` });
        cp.setPipeline(volPipeline);
        cp.setBindGroup(0, volBg);
        cp.dispatchWorkgroups(Math.ceil(CANOPY_VOLUME_WORDS_PER_LAYER / 64), 1, 1);
        cp.end();
      }

      if (
        mipCount > 1 &&
        mipPipeline &&
        mipLayout &&
        covTargetPipeline &&
        covTargetLayout &&
        covCalPipeline &&
        covCalLayout &&
        cellTargetsBuf
      ) {
        const targetUbo = makeTempUniform(
          `OctahedralImpostorBaker/prebakedCovTargetUbo-${layerIndex}`,
          new Uint32Array([gridSize, cellSize, cutoffBits, 0])
        );
        const targetBg = device.createBindGroup({
          layout: covTargetLayout,
          entries: [
            { binding: 0, resource: { buffer: targetUbo } },
            { binding: 1, resource: src0Alb.createView() },
            { binding: 2, resource: { buffer: cellTargetsBuf } }
          ]
        });
        {
          const cp = encoder.beginComputePass({
            label: `OctahedralImpostorBaker/prebakedCovTarget-${layerIndex}`
          });
          cp.setPipeline(covTargetPipeline);
          cp.setBindGroup(0, targetBg);
          cp.dispatchWorkgroups(gridSize, gridSize, 1);
          cp.end();
        }

        let curAlb = src0Alb;
        let curNd = src0Nd;
        let curOrm = mip0OrmSrc;
        let curVis = mip0VisSrc;
        for (let m = 0; m < mipChainTargets.length; m++) {
          const dst = mipChainTargets[m]!;
          const mipLevel = m + 1;
          const bg = device.createBindGroup({
            layout: mipLayout,
            entries: [
              { binding: 0, resource: { buffer: mipUbos[m]! } },
              { binding: 1, resource: curAlb.createView() },
              { binding: 2, resource: curNd.createView() },
              { binding: 3, resource: curOrm.createView() },
              { binding: 4, resource: curVis.createView() },
              { binding: 5, resource: dst.alb.createView() },
              { binding: 6, resource: dst.nd.createView() },
              { binding: 7, resource: dst.orm.createView() },
              { binding: 8, resource: dst.vis.createView() }
            ]
          });
          {
            const cp = encoder.beginComputePass({
              label: `OctahedralImpostorBaker/prebakedMip-${layerIndex}-${mipLevel}`
            });
            cp.setPipeline(mipPipeline);
            cp.setBindGroup(0, bg);
            const wg = Math.max(1, Math.ceil(dst.dim / 8));
            cp.dispatchWorkgroups(wg, wg, 1);
            cp.end();
          }

          const calUbo = makeTempUniform(
            `OctahedralImpostorBaker/prebakedCovCalUbo-${layerIndex}-${mipLevel}`,
            new Uint32Array([gridSize, dst.cellDim, cutoffBits, 0])
          );
          const calBg = device.createBindGroup({
            layout: covCalLayout,
            entries: [
              { binding: 0, resource: { buffer: calUbo } },
              { binding: 1, resource: dst.alb.createView() },
              { binding: 2, resource: { buffer: cellTargetsBuf } },
              { binding: 3, resource: dst.calAlb.createView() }
            ]
          });
          {
            const cp = encoder.beginComputePass({
              label: `OctahedralImpostorBaker/prebakedMipCal-${layerIndex}-${mipLevel}`
            });
            cp.setPipeline(covCalPipeline);
            cp.setBindGroup(0, calBg);
            cp.dispatchWorkgroups(gridSize, gridSize, 1);
            cp.end();
          }

          if (useBc7) {
            encodeBc7Plane(encoder, dst.calAlb, targetAtlas.albedoAlpha, layerIndex, mipLevel, dst.dim);
            encodeBc7Plane(encoder, dst.nd, targetAtlas.normalDepth, layerIndex, mipLevel, dst.dim);
            encodeBc7Plane(encoder, dst.orm, targetAtlas.ormSss, layerIndex, mipLevel, dst.dim);
            encodeBc7Plane(encoder, dst.vis, targetAtlas.canopyVis, layerIndex, mipLevel, dst.dim);
          } else {
            encoder.copyTextureToTexture(
              { texture: dst.calAlb },
              { texture: targetAtlas.albedoAlpha, mipLevel, origin: dstOrigin },
              [dst.dim, dst.dim, 1]
            );
            encoder.copyTextureToTexture(
              { texture: dst.nd },
              { texture: targetAtlas.normalDepth, mipLevel, origin: dstOrigin },
              [dst.dim, dst.dim, 1]
            );
            encoder.copyTextureToTexture(
              { texture: dst.orm },
              { texture: targetAtlas.ormSss, mipLevel, origin: dstOrigin },
              [dst.dim, dst.dim, 1]
            );
            encoder.copyTextureToTexture(
              { texture: dst.vis },
              { texture: targetAtlas.canopyVis, mipLevel, origin: dstOrigin },
              [dst.dim, dst.dim, 1]
            );
          }
          // Advance uncalibrated physical linear alpha chain to avoid cumulative mip bias.
          curAlb = dst.alb;
          curNd = dst.nd;
          curOrm = dst.orm;
          curVis = dst.vis;
        }
      }
    }
  }

  if (rebuildCanopyAfter) {
    atlas.rebuildCanopyVolumeBuffer(command);
  }

  const cleanup = () => {
    for (const buf of tempBuffers) buf.destroy();
    for (const tex of tempTextures) tex.destroy();
  };
  command.observeSubmission({
    submitted: (fence) => {
      void fence.then(cleanup, cleanup);
    },
    aborted: () => cleanup(),
    failed: () => {}
  });

  return handles;
}

/**
 * Uploads offline pre-baked (and pre-dilated) mip-0 octahedral impostor layers directly
 * into `graphics.impostorAtlas` and generates cell-clamped AlphaCoverage mipmaps on GPU
 * using independent staging slices (zero per-layer private submits, zero cross-layer overwrite).
 *
 * - Pass `{ command }` to record into an active frame `GPUCommandContext` (zero extra submits).
 * - Pass `{ deferToFrame: true }` to reserve handles synchronously and execute inside the next
 *   coordinator frame submission (`GraphicsContext.encodeFrameMaintenance`).
 * - Omit `options` for a classified standalone `"OctahedralImpostorBaker/upload-prebaked"` tool batch.
 */
export function uploadPrebakedOctahedralImpostors(
  graphics: GraphicsContext,
  bundle: PrebakedOctahedralImpostorBundle,
  options?: UploadPrebakedOctahedralImpostorsOptions
): readonly OctahedralImpostorHandle[] {
  const { gridSize, cellSize, layers } = bundle;
  if (layers.length === 0) {
    return [];
  }
  const atlas = graphics.impostorAtlas;
  const atlasSize = gridSize * cellSize;
  validatePrebakedBundleLayers(layers, atlasSize);

  const canUseBc7 =
    graphics.can_encode_bc7_rgba &&
    (atlasSize & 3) === 0 &&
    (!atlas.hasLayers || atlas.textureFormat === "bc7-rgba-unorm");
  const preferredFormat: "bc7-rgba-unorm" | "rgba8unorm" = canUseBc7 ? "bc7-rgba-unorm" : "rgba8unorm";

  if (options?.command !== undefined) {
    return encodePrebakedUploadBatch(
      graphics,
      gridSize,
      cellSize,
      layers,
      atlas.layerCount + layers.length,
      preferredFormat,
      options.command,
      undefined,
      true
    );
  }

  if (options?.deferToFrame === true) {
    const reservedHandles = atlas.reservePendingLayers(
      layers.map((entry) => ({
        gridSize,
        cellSize,
        center: entry.center,
        radius: entry.radius,
        alphaCutoff: entry.alphaCutoff,
        subsurfaceColor: entry.subsurfaceColor,
        subsurfaceWeight: entry.subsurfaceWeight,
        subsurfacePower: entry.subsurfacePower,
        subsurfaceThickness: entry.subsurfaceThickness,
        depthScale: entry.depthScale
      })),
      gridSize,
      cellSize,
      preferredFormat
    );
    const totalAfterBundle = reservedHandles[reservedHandles.length - 1]!.layerIndex + 1;
    graphics.enqueueFrameUpload((command) => {
      encodePrebakedUploadBatch(
        graphics,
        gridSize,
        cellSize,
        layers,
        totalAfterBundle,
        preferredFormat,
        command,
        reservedHandles,
        true
      );
    });
    return reservedHandles;
  }

  // Standalone tool/startup upload: pack layers into staging-bounded classified tool batches
  // (one single submission whenever total staging fits within the 64 MiB cap; bounded chunks
  // only for massive offline packs so 4 GB GPUs never exceed maxBufferSize or VRAM budget).
  const paddedPlaneBytes = alignUp(atlasSize * 4, 256) * atlasSize;
  const maxBatchStagingBytes = Math.min(graphics.device.limits.maxBufferSize, 64 * 1024 * 1024);
  const totalTargetLayers = atlas.layerCount + layers.length;
  const allHandles: OctahedralImpostorHandle[] = [];

  let start = 0;
  while (start < layers.length) {
    let end = start;
    let batchBytes = 0;
    while (end < layers.length) {
      const entry = layers[end]!;
      const layerBytes =
        paddedPlaneBytes * (entry.canopyVisMip0 !== undefined ? 4 : 3) +
        (entry.canopyVolumeWords !== undefined ? CANOPY_VOLUME_BYTES_PER_LAYER : 0) +
        1024;
      if (end > start && batchBytes + layerBytes > maxBatchStagingBytes) {
        break;
      }
      batchBytes += layerBytes;
      end++;
    }
    const isLastChunk = end >= layers.length;
    const chunkCommand = GPUCommandContext.create(graphics, "OctahedralImpostorBaker/upload-prebaked");
    try {
      const chunkHandles = encodePrebakedUploadBatch(
        graphics,
        gridSize,
        cellSize,
        layers.slice(start, end),
        totalTargetLayers,
        preferredFormat,
        chunkCommand,
        undefined,
        isLastChunk
      );
      allHandles.push(...chunkHandles);
      chunkCommand.finish();
    } catch (error) {
      if (!chunkCommand.closed) {
        chunkCommand.abort(error);
      }
      throw error;
    }
    start = end;
  }

  return allHandles;
}

/**
 * Offline tooling helper: reads back mip-0 RGBA8 bytes (all 4 planes) + 16^3 canopy volume
 * words of a baked layer from `graphics.impostorAtlas` so an offline prepare script can
 * persist the exact GPU-baked, 64-ray AO, and dilated atlas planes.
 */
export async function readbackOctahedralImpostorMip0(
  graphics: GraphicsContext,
  handle: OctahedralImpostorHandle
): Promise<OctahedralImpostorMip0Readback> {
  const backing = graphics.impostorAtlas.getBackingTextures();
  if (!backing) {
    throw new Error("OctahedralImpostorAtlas has no allocated layers");
  }
  if (backing.format !== "rgba8unorm") {
    throw new Error(
      `readbackOctahedralImpostorMip0 requires an uncompressed rgba8unorm atlas (got ${backing.format})`
    );
  }
  const device = graphics.device;
  const dim = backing.atlasSize;
  const bytesPerRow = alignUp(dim * 4, 256);
  const planeBytes = bytesPerRow * dim;
  const voxelOffset = planeBytes * 4;
  const staging = device.createBuffer({
    label: `OctahedralImpostorBaker/readback-${handle.layerIndex}`,
    size: voxelOffset + CANOPY_VOLUME_BYTES_PER_LAYER,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder({ label: "OctahedralImpostorBaker/readback" });
    const origin = [0, 0, handle.layerIndex] as const;
    enc.copyTextureToBuffer(
      { texture: backing.albedoAlpha, mipLevel: 0, origin },
      { buffer: staging, offset: 0, bytesPerRow, rowsPerImage: dim },
      [dim, dim, 1]
    );
    enc.copyTextureToBuffer(
      { texture: backing.normalDepth, mipLevel: 0, origin },
      { buffer: staging, offset: planeBytes, bytesPerRow, rowsPerImage: dim },
      [dim, dim, 1]
    );
    enc.copyTextureToBuffer(
      { texture: backing.ormSss, mipLevel: 0, origin },
      { buffer: staging, offset: planeBytes * 2, bytesPerRow, rowsPerImage: dim },
      [dim, dim, 1]
    );
    enc.copyTextureToBuffer(
      { texture: backing.canopyVis, mipLevel: 0, origin },
      { buffer: staging, offset: planeBytes * 3, bytesPerRow, rowsPerImage: dim },
      [dim, dim, 1]
    );
    enc.copyBufferToBuffer(
      backing.canopyVoxelStore,
      handle.layerIndex * CANOPY_VOLUME_BYTES_PER_LAYER,
      staging,
      voxelOffset,
      CANOPY_VOLUME_BYTES_PER_LAYER
    );
    recordGpuReadback(device, "OctahedralImpostorBaker/readback", staging.size);
    submitGpuCommands(device, "OctahedralImpostorBaker/readback", [enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(staging.getMappedRange());
    const unpack = (base: number): Uint8Array => {
      const out = new Uint8Array(dim * dim * 4);
      const rowBytes = dim * 4;
      for (let y = 0; y < dim; y++) {
        out.set(mapped.subarray(base + y * bytesPerRow, base + y * bytesPerRow + rowBytes), y * rowBytes);
      }
      return out;
    };
    const volCopy = new Uint8Array(CANOPY_VOLUME_BYTES_PER_LAYER);
    volCopy.set(mapped.subarray(voxelOffset, voxelOffset + CANOPY_VOLUME_BYTES_PER_LAYER));
    const result: OctahedralImpostorMip0Readback = {
      atlasSize: dim,
      albedoAlphaMip0: unpack(0),
      normalDepthMip0: unpack(planeBytes),
      ormSssMip0: unpack(planeBytes * 2),
      canopyVisMip0: unpack(planeBytes * 3),
      canopyVolumeWords: new Uint32Array(volCopy.buffer)
    };
    staging.unmap();
    return result;
  } finally {
    staging.destroy();
  }
}
