import { textureBlockInfo } from "./ResourceAccounting.js";
export type GpuSubmitOwnerKind = "render-frame" | "one-shot" | "tool" | "debug-readback" | "recovery";

const GPU_SUBMIT_OWNER_BY_LABEL = new Map<string, GpuSubmitOwnerKind>([
  ["Renderer/visibility-frame", "render-frame"],
  ["Renderer/world publication", "tool"],
  ["Renderer/content capacity", "tool"],
  ["GraphicsContext/one-shot-maintenance", "one-shot"],
  ["GPUCameraState/copy", "tool"],
  ["GPUDatabase/read", "debug-readback"],
  ["GPUCollectionLimits/read", "debug-readback"],
  ["GPUIndexedRecordTable/read", "debug-readback"],
  ["GPUTextureContext/resize-copy", "recovery"],
  ["MipmapGenerator/generate", "one-shot"],
  ["Renderer/GpuRenderWorld/residency-transaction", "tool"],
  ["Renderer/hidden-image-batch", "tool"],
  ["Renderer/GpuRenderWorld/multi-product-append", "tool"],
  ["Renderer/GpuRenderWorld/release-transaction", "tool"],
  ["Renderer/View/release", "tool"],
  ["OctahedralImpostorBaker/bake", "tool"],
  ["OctahedralImpostorBaker/upload-prebaked", "tool"],
  ["OctahedralImpostorBaker/readback", "debug-readback"],
  ["OctahedralImpostorAtlas/grow", "tool"],
  ["OctahedralImpostorAtlas/canopy-volume", "tool"],
  ["GpuRadiometryPass/read-diagnostics", "debug-readback"]
]);

export function classifyGpuSubmitLabel(label: string): GpuSubmitOwnerKind | undefined {
  return GPU_SUBMIT_OWNER_BY_LABEL.get(label);
}

interface QueueFacts {
  serial: number;
  uploadBytes: number;
  sourceFootprintBytes: number;
  unknownTextureUploads: number;
  unknownSourceFootprints: number;
  readbackBytes: number;
  submitsByKind: Record<GpuSubmitOwnerKind, number>;
}
const queueFacts = new WeakMap<GPUQueue, QueueFacts>();
function facts(queue: GPUQueue): QueueFacts {
  let value = queueFacts.get(queue);
  if (!value) {
    value = {
      serial: 0,
      uploadBytes: 0,
      sourceFootprintBytes: 0,
      unknownTextureUploads: 0,
      unknownSourceFootprints: 0,
      readbackBytes: 0,
      submitsByKind: {
        "render-frame": 0,
        "one-shot": 0,
        tool: 0,
        "debug-readback": 0,
        recovery: 0
      }
    };
    queueFacts.set(queue, value);
  }
  return value;
}
/** Cumulative queue-owned facts, never attributed to a current/next frame. Stage 4 consumes observations. */
export function gpuQueueFacts(queue: GPUQueue): Readonly<QueueFacts> {
  const value = facts(queue);
  return { ...value, submitsByKind: { ...value.submitsByKind } };
}
export function submitGpuCommands(
  device: GPUDevice,
  label: string,
  commands: readonly GPUCommandBuffer[]
): { serial: number; issuedAtHostMs: number } {
  const kind = classifyGpuSubmitLabel(label);
  if (kind === undefined)
    throw new Error("Unclassified GPU submit owner label '" + label + "'");
  const state = facts(device.queue);
  if (state.serial === Number.MAX_SAFE_INTEGER) throw new RangeError("Queue submission serial exhausted");
  device.queue.submit(commands);
  state.submitsByKind[kind]++;
  return { serial: ++state.serial, issuedAtHostMs: performance.now() };
}
export function recordGpuReadback(device: GPUDevice, _label: string, bytes: number): void {
  facts(device.queue).readbackBytes += bytes;
}
export function recordGpuQueueUpload(queue: GPUQueue, _label: string, bytes: number): void {
  const value = facts(queue);
  value.uploadBytes += bytes;
  value.sourceFootprintBytes += bytes;
}
/** TypedArray offsets/sizes are elements; ArrayBuffer and DataView use byte units. */
export function gpuBufferWriteByteLength(
  source: GPUAllowSharedBufferSource,
  dataOffset = 0,
  size?: number
): number {
  const elementBytes = ArrayBuffer.isView(source)
    ? ((source as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1)
    : 1;
  return size === undefined ? source.byteLength - dataOffset * elementBytes : size * elementBytes;
}
export function writeGpuBuffer(
  queue: GPUQueue,
  label: string,
  ...args: Parameters<GPUQueue["writeBuffer"]>
): void {
  const bytes = gpuBufferWriteByteLength(
    args[2],
    Number(args[3] ?? 0),
    args[4] === undefined ? undefined : Number(args[4])
  );
  queue.writeBuffer(...args);
  recordGpuQueueUpload(queue, label, bytes);
}
export function gpuTextureWriteBytes(
  destination: GPUTexelCopyTextureInfo,
  layout: GPUTexelCopyBufferLayout,
  size: GPUExtent3DStrict
): { logicalBytes: number; sourceFootprintBytes: number } | null {
  const texture = destination.texture;
  if (texture.format === "depth24plus" || texture.format === "depth24plus-stencil8") return null;
  let block = textureBlockInfo(texture.format);
  if (texture.format === "depth32float-stencil8") {
    block =
      destination.aspect === "depth-only"
        ? { width: 1, height: 1, bytes: 4 }
        : destination.aspect === "stencil-only"
          ? { width: 1, height: 1, bytes: 1 }
          : undefined;
  }
  if (!block) return null;
  const extent = Array.isArray(size)
    ? (size as number[])
    : Symbol.iterator in size
      ? [...(size as Iterable<number>)]
      : null;
  const shape = size as GPUExtent3DDict;
  const width = extent ? extent[0]! : shape.width;
  const height = extent ? (extent[1] ?? 1) : (shape.height ?? 1);
  const depth = extent ? (extent[2] ?? 1) : (shape.depthOrArrayLayers ?? 1);
  const rowBytes = Math.ceil(width / block.width) * block.bytes;
  const rows = Math.ceil(height / block.height);
  if (width === 0 || height === 0 || depth === 0) return { logicalBytes: 0, sourceFootprintBytes: 0 };
  const pitch = layout.bytesPerRow ?? rowBytes;
  const rowsPerImage = layout.rowsPerImage ?? rows;
  return {
    logicalBytes: rowBytes * rows * depth,
    sourceFootprintBytes: pitch * rowsPerImage * (depth - 1) + pitch * (rows - 1) + rowBytes
  };
}
export function writeGpuTexture(
  queue: GPUQueue,
  _label: string,
  ...args: Parameters<GPUQueue["writeTexture"]>
): void {
  const bytes = gpuTextureWriteBytes(args[0], args[2], args[3]);
  queue.writeTexture(...args);
  const value = facts(queue);
  if (bytes) {
    value.uploadBytes += bytes.logicalBytes;
    value.sourceFootprintBytes += bytes.sourceFootprintBytes;
  } else {
    value.unknownTextureUploads++;
  }
}
/** External images expose no readable source allocation or row pitch. Logical destination bytes remain separate. */
export function recordGpuExternalImageUpload(
  queue: GPUQueue,
  texture: GPUTexture,
  size: GPUExtent3DStrict
): void {
  const bytes = gpuTextureWriteBytes({ texture }, {}, size),
    value = facts(queue);
  value.unknownSourceFootprints++;
  if (bytes) {
    value.uploadBytes += bytes.logicalBytes;
  } else {
    value.unknownTextureUploads++;
  }
}
