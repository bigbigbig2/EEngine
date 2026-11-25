import { decodeVertexFormatV5 } from "../GeometryAbiV5.js";
import { geometryControlIndex, importGeometryControlIndex, type GeometryControlIndex } from "./GeometryControlIndex.js";
import { assertAssetWorkerResult } from "../codec/AssetWorkerPool.js";
import { encodeGeometryProductDescriptorBinaryV1 } from "./GeometryProductBinaryV1.js";
import {
  assertGeometryProductDescriptorV1,
  cloneGeometryProductDescriptorV1,
  importGeometryDescriptorValidation,
  type GeometryProductDescriptorV1
} from "./GeometryProductV1.js";
import {
  geometryQueryIndex,
  verifyGeometryQueryIndexContent,
  importGeometryQueryIndex,
  type GeometryQueryIndex
} from "./GeometryQueryProduct.js";
import {
  geometryProductWorkload,
  importGeometryProductWorkload,
  type GeometryProductWorkload
} from "./GeometryProductWorkload.js";
import {
  geometryGroupTopology,
  importGeometryGroupTopology,
  type GeometryGroupTopology
} from "./GeometryGroupTopology.js";
import {
  geometryRootDirectory,
  importGeometryRootDirectory,
  type GeometryRootDirectory
} from "./GeometryRootDirectory.js";
import {
  geometryResidencyDirectory,
  importGeometryResidencyDirectory,
  type GeometryResidencyDirectory
} from "./GeometryResidencyDirectory.js";

export interface GeometryAnalysisTask {
  readonly version: 8;
  readonly kind: "geometry-analysis";
  readonly session: string;
  readonly task: number;
  readonly descriptor: GeometryProductDescriptorV1;
}
export interface GeometryAnalysisData {
  readonly binary: Uint8Array<ArrayBuffer>;
  readonly query: Omit<GeometryQueryIndex, "bytes" | "view">;
  readonly control: Omit<GeometryControlIndex, "bytes" | "view">;
  readonly workload: GeometryProductWorkload;
  readonly topology: GeometryGroupTopology;
  readonly roots: GeometryRootDirectory;
  readonly residency: GeometryResidencyDirectory;
  readonly attributeMasks: Uint8Array;
}
export type GeometryAnalysisResult = Pick<GeometryAnalysisTask, "version" | "kind" | "session" | "task"> &
  (
    | { readonly ok: true; readonly data: GeometryAnalysisData }
    | { readonly ok: false; readonly message: string }
  );

const analyses = new WeakMap<GeometryProductDescriptorV1, GeometryAnalysisData>();
export function preparedGeometryAnalysis(
  descriptor: GeometryProductDescriptorV1
): GeometryAnalysisData | undefined {
  return analyses.get(descriptor);
}

/** One algorithm owner, executable in the asset Worker. The immutable CPU
 * result is shared by every Scene/device; readiness bits remain device-local. */
export async function analyzeGeometryProduct(
  input: GeometryProductDescriptorV1
): Promise<GeometryAnalysisData> {
  const descriptor = cloneGeometryProductDescriptorV1(input);
  assertGeometryProductDescriptorV1(descriptor);
  const query = geometryQueryIndex(descriptor);
  await verifyGeometryQueryIndexContent(query);
  const { bytes: _bytes, view: _view, ...queryData } = query;
  const { bytes: _controlBytes, view: _controlView, ...control } = geometryControlIndex(descriptor);
  const assets = new DataView(
    descriptor.assetRecords.buffer,
    descriptor.assetRecords.byteOffset,
    descriptor.assetRecords.byteLength
  );
  const formats = new DataView(
    descriptor.vertexFormats.buffer,
    descriptor.vertexFormats.byteOffset,
    descriptor.vertexFormats.byteLength
  );
  const attributeMasks = new Uint8Array(assets.byteLength / 128);
  for (let asset = 0; asset < attributeMasks.length; asset++) {
    let mask = 3;
    const begin = assets.getUint32(asset * 128 + 88, true),
      count = assets.getUint32(asset * 128 + 92, true);
    for (let group = begin; group < begin + count; group++) {
      const format = query.view.getUint32(query.groups + group * 64 + 16, true);
      mask |= decodeVertexFormatV5(formats, format * 16).attributeMask;
    }
    attributeMasks[asset] = mask;
  }
  return {
    binary: new Uint8Array(encodeGeometryProductDescriptorBinaryV1(descriptor)),
    query: queryData,
    control,
    workload: geometryProductWorkload(descriptor),
    topology: geometryGroupTopology(descriptor),
    roots: geometryRootDirectory(descriptor),
    residency: geometryResidencyDirectory(descriptor),
    attributeMasks
  };
}

export interface GeometryMetadataTask {
  readonly version: 9;
  readonly kind: "geometry-metadata";
  readonly session: string;
  readonly task: number;
  readonly bytes: ArrayBuffer;
}
export type GeometryPackDirectory = Pick<
  import("../OegPackV7.js").OegPackV7,
  "header" | "assets" | "groups" | "pages" | "vertexFormats" | "meshSdf"
>;
export type GeometryMetadataResult = Pick<GeometryMetadataTask, "version" | "kind" | "session" | "task"> &
  (
    | {
        readonly ok: true;
        readonly descriptor: GeometryProductDescriptorV1;
        readonly data: GeometryAnalysisData;
        readonly directory: GeometryPackDirectory;
      }
    | { readonly ok: false; readonly message: string }
  );

export function importGeometryAnalysis(
  receipt: GeometryAnalysisResult | GeometryMetadataResult,
  descriptor: GeometryProductDescriptorV1
): void {
  assertAssetWorkerResult(receipt);
  if (!receipt.ok) throw new Error(receipt.message);
  const data = receipt.data;
  const groups = descriptor.groupDirectory.byteLength / 16;
  const assets = descriptor.assetRecords.byteLength / 128;
  if (
    data.attributeMasks.length !== assets ||
    data.query.groupCount !== groups ||
    data.query.assetCount !== assets ||
    data.control.groupCount !== groups ||
    data.control.incomingOffsets.length !== groups + 1 ||
    data.control.clusterCount !== data.query.clusterCount ||
    data.query.pageCount !== descriptor.pageRecords.byteLength / 32 ||
    data.topology.pages.length !== groups ||
    data.topology.roots.length !== groups ||
    data.topology.parentOffsets.length !== groups + 1 ||
    data.topology.childOffsets.length !== groups + 1 ||
    data.workload.assets.length !== assets ||
    data.workload.groupMeshletCounts.length !== groups ||
    data.roots.assets.byteLength !== descriptor.assetRecords.byteLength ||
    data.residency.groupAssetOffsets.length !== groups + 1 ||
    data.residency.pageAssetOffsets.length !== data.query.pageCount + 1 ||
    data.residency.pageImportance.length !== data.query.pageCount ||
    data.roots.ids.length !== descriptor.rootNodeIds.length + data.query.roots.length
  ) {
    throw new Error("Geometry analysis receipt domain mismatch");
  }
  importGeometryDescriptorValidation(receipt, descriptor);
  importGeometryQueryIndex(descriptor, data.query);
  importGeometryControlIndex(descriptor, data.control);
  importGeometryProductWorkload(descriptor, data.workload);
  importGeometryGroupTopology(descriptor, data.topology);
  importGeometryRootDirectory(descriptor, data.roots);
  importGeometryResidencyDirectory(descriptor, data.residency);
  analyses.set(descriptor, data);
}

/** Conservative admission includes cloned input, binary output, CSR output and
 * numeric scratch. The temporary input copy is retired with the task Worker. */
export function geometryAnalysisPeak(descriptor: GeometryProductDescriptorV1): number {
  const bytes = Object.values(descriptor).reduce<number>(
    (sum, value) => sum + (ArrayBuffer.isView(value) ? value.byteLength : 0),
    0
  );
  const groups = descriptor.groupDirectory.byteLength / 16;
  return Math.ceil(bytes * 6 + groups * 64 + 2 * 1024 ** 2);
}

export function geometryAnalysisTransfers(data: unknown): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const visit = (value: unknown): void => {
    if (ArrayBuffer.isView(value)) {
      if (value.buffer instanceof ArrayBuffer) buffers.add(value.buffer);
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) visit(child);
    }
  };
  visit(data);
  return [...buffers];
}

export function geometryAnalysisResidentBytes(descriptor: GeometryProductDescriptorV1): number {
  const data = analyses.get(descriptor);
  const buffers = new Set<ArrayBufferLike>();
  const visit = (value: unknown): void => {
    if (ArrayBuffer.isView(value)) buffers.add(value.buffer);
    else if (value && typeof value === "object") for (const child of Object.values(value)) visit(child);
  };
  visit(descriptor);
  if (data) visit(data);
  return (
    [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0) +
    4096 +
    (data?.workload.assets.length ?? 0) * 64
  );
}
