import { geometryZstdMemoryBytes } from "../GeometryZstd.js";
import {
  analyzeGeometryProduct,
  geometryAnalysisTransfers,
  type GeometryAnalysisTask,
  type GeometryAnalysisResult,
  type GeometryMetadataTask,
  type GeometryMetadataResult
} from "../../geometry-product/GeometryProductAnalysis.js";
import { descriptorFromOegPack } from "../../geometry-product/OegPackDescriptor.js";
import { decodeVertexFormatV4 } from "../../GeometryAbiV4.js";
import { decodeGroupDirectoryV4 } from "../../OegPackV6.js";
import { openOegPackV6, MemoryRangeReadablePackV6 } from "../../OegPackV6.js";
import { decodeOegPackPageV5, HttpRangeReadablePackV6 } from "../../OegPackV6.js";
import { prepareProductResidentAttributes, prepareResidentDrawPage } from "../../geometry-product/GeometryProductResidentAttributes.js";
import {
  validateGeometryQueryIndex,
  verifyGeometryQueryIndexContent,
  verifyGeometryQueryPage
} from "../../geometry-product/GeometryQueryProduct.js";
import {
  COOKED_GEOMETRY_PROTOCOL_VERSION,
  type CookedAssetTask,
  type CookedAssetResult,
  type CookedGeometryRegistration,
  type CookedGeometryBatch
} from "../CookedAssetProtocol.js";
import { prepareImageTextureTask, type ImageTextureTask } from "../ImageTexturePreparation.js";
import { imageRanges } from "../ImageTextureDelivery.js";
import { importImageTexture, type ImageTextureImportTask } from "../ImageTextureImport.js";

const scope = self as unknown as {
  onmessage: (
    event: MessageEvent<
      | CookedGeometryBatch
      | CookedAssetTask
      | ImageTextureTask
      | ImageTextureImportTask
      | GeometryAnalysisTask
      | GeometryMetadataTask
      | { forget: string }
    >
  ) => void;
  postMessage: (value: unknown, transfer: Transferable[]) => void;
};
const registrations = new Map<string, Omit<CookedGeometryRegistration, "pages">>();
scope.onmessage = (event) => {
  if ("forget" in event.data) {
    registrations.delete(event.data.forget);
    return;
  }
  if (event.data.version === 9) {
    const input = event.data;
    void (async () => {
      let result: GeometryMetadataResult;
      try {
        const pack = await openOegPackV6(new MemoryRangeReadablePackV6(input.bytes));
        const descriptor = descriptorFromOegPack(pack);
        const data = await analyzeGeometryProduct(descriptor);
        const { header, assets, groups, pages, vertexFormats } = pack;
        result = {
          version: 9,
          kind: input.kind,
          session: input.session,
          task: input.task,
          ok: true,
          descriptor,
          data,
          directory: { header, assets, groups, pages, vertexFormats }
        };
      } catch (error) {
        result = {
          version: 9,
          kind: input.kind,
          session: input.session,
          task: input.task,
          ok: false,
          message: error instanceof Error ? error.message : String(error)
        };
      }
      scope.postMessage(
        { ...result, decoderMemoryBytes: geometryZstdMemoryBytes() },
        geometryAnalysisTransfers(result)
      );
    })();
  } else if (event.data.version === 8) {
    const input = event.data;
    void (async () => {
      let result: GeometryAnalysisResult;
      let transfer: ArrayBuffer[] = [];
      try {
        const data = await analyzeGeometryProduct(input.descriptor);
        result = { version: 8, kind: input.kind, session: input.session, task: input.task, ok: true, data };
        transfer = geometryAnalysisTransfers(data);
      } catch (error) {
        result = {
          version: 8,
          kind: input.kind,
          session: input.session,
          task: input.task,
          ok: false,
          message: error instanceof Error ? error.message : String(error)
        };
      }
      scope.postMessage({ ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, transfer);
    })();
  } else if (event.data.version === 5) {
    void importImageTexture(event.data).then((result) => {
      scope.postMessage(
        { ...result, decoderMemoryBytes: geometryZstdMemoryBytes() },
        result.ok ? [...result.payloads.values()] : []
      );
    });
  } else if (event.data.version === 7) {
    void prepareImageTextureTask(event.data).then((result) => {
      const transfer: Transferable[] = result.ok
        ? [result.representation === "decoded-image" ? result.image : result.bytes]
        : [];
      try {
        scope.postMessage({ ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, transfer);
      } catch (error) {
        if (result.ok && result.representation === "decoded-image") {
          result.image.close();
        }
        scope.postMessage(
          {
            version: result.version,
            session: result.session,
            epoch: result.epoch,
            task: result.task,
            sourceRevision: result.sourceRevision,
            recipe: result.recipe,
            itemId: result.itemId,
            decoderMemoryBytes: geometryZstdMemoryBytes(),
            ok: false,
            message: `Image receipt transfer failed: ${String(error)}`
          },
          []
        );
      }
    });
  } else if (event.data.kind === "geometry-batch") {
    void prepareBatch(event.data);
  } else {
    void prepare(event.data).then(({ result, transfer }) => {
      scope.postMessage({ ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, [...transfer]);
    });
  }
};

async function prepareBatch(batch: CookedGeometryBatch): Promise<void> {
  const transfer = new Set<ArrayBuffer>();
  const results: CookedAssetResult[] = [];
  const inputs = new Map<string, Uint8Array<ArrayBuffer>>();
  let error: unknown;
  let ioMs = 0;
  try {
    if (!batch.tasks.length || batch.tasks.length > 16) throw new Error("Geometry batch capacity exceeded");
    for (const entry of batch.registrations ?? []) {
      if (registrations.has(entry.key)) throw new Error("Repeated immutable geometry registration");
      await verifyGeometryQueryIndexContent(validateGeometryQueryIndex(entry.value.descriptor));
      const descriptor = entry.value.descriptor;
      const groups = new DataView(descriptor.groupDirectory.buffer, descriptor.groupDirectory.byteOffset,
        descriptor.groupDirectory.byteLength);
      const formats = new DataView(descriptor.vertexFormats.buffer, descriptor.vertexFormats.byteOffset,
        descriptor.vertexFormats.byteLength);
      registrations.set(entry.key, {
        ...entry.value,
        groups: Array.from({ length: groups.byteLength / 16 }, (_, id) => decodeGroupDirectoryV4(groups, id * 16)),
        formats: Array.from({ length: formats.byteLength / 16 }, (_, id) => decodeVertexFormatV4(formats, id * 16))
      });
    }
    const items: {
      id: number;
      uri: string;
      offset: string;
      bytes: number;
      objectBytes: string;
      priority: number;
    }[] = [];
    const keys: string[] = [];
    for (const task of batch.tasks) {
      for (const location of task.span.locations ?? []) {
        const ranges = location.queryUrl
          ? ([
              [location.url, location.offset, location.geometryBytes!],
              [location.queryUrl, location.queryOffset!, location.bytes - location.geometryBytes!]
            ] as const)
          : ([[location.url, location.offset, location.bytes]] as const);
        for (const [uri, offset, bytes] of ranges) {
          const key = `${uri}/${offset}/${bytes}`;
          keys.push(key);
          items.push({ id: items.length, uri, offset, bytes, objectBytes: uri, priority: 0 });
        }
      }
    }
    const ranges = imageRanges(items, {
      maxBytes: 8 * 1024 ** 2,
      maxGapBytes: 4096,
      // Page input credits reserve exact encoded extents. Repacked access units
      // are adjacent; unlike metadata, geometry never borrows overfetch credit.
      maxOverfetchRatio: 0
    });
    const total = ranges.reduce((sum, range) => sum + range.fetchedBytes, 0);
    if (total > 16 * 1024 ** 2) throw new RangeError("Geometry batch encoded capacity exceeded");
    const started = performance.now();
    for (const range of ranges) {
      const payload = new Uint8Array(
        await new HttpRangeReadablePackV6(range.uri).read(BigInt(range.start), range.fetchedBytes)
      );
      for (const id of range.items) {
        const item = items[id]!;
        const offset = Number(BigInt(item.offset) - BigInt(range.start));
        inputs.set(keys[id]!, payload.subarray(offset, offset + item.bytes));
      }
    }
    ioMs = performance.now() - started;
  } catch (cause) {
    error = cause;
  }
  for (const task of batch.tasks) {
    if (error !== undefined) {
      results.push({
        version: COOKED_GEOMETRY_PROTOCOL_VERSION,
        session: task.session,
        epoch: task.epoch,
        task: task.task,
        decoderMemoryBytes: geometryZstdMemoryBytes(),
        ok: false,
        message: String(error)
      });
      continue;
    }
    const output = await prepare(task, inputs);
    const result = output.result;
    results.push(result.ok ? { ...result, ioMs: result.ioMs + ioMs / batch.tasks.length } : result);
    for (const buffer of output.transfer) transfer.add(buffer);
  }
  scope.postMessage({ kind: "geometry-batch", results, decoderMemoryBytes: geometryZstdMemoryBytes() }, [
    ...transfer
  ]);
}

async function prepare(
  task: CookedAssetTask,
  inputs?: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
): Promise<{ result: CookedAssetResult; transfer: Set<ArrayBuffer> }> {
  const header = {
    version: task.version,
    session: task.session,
    epoch: task.epoch,
    task: task.task,
    decoderMemoryBytes: 0
  };
  const transfer = new Set<ArrayBuffer>();
  let result: CookedAssetResult;
  try {
    if (task.version !== COOKED_GEOMETRY_PROTOCOL_VERSION) {
      throw new Error("Unsupported Cooked Worker protocol");
    }
    if (task.kind === "geometry") {
      const registration = registrations.get(task.session);
      if (!registration) {
        throw new Error("Cooked geometry descriptor is not registered");
      }
      const source = new HttpRangeReadablePackV6(registration.url, registration.init);
      const started = performance.now();
      const encoded = task.span.locations
        ? new Uint8Array()
        : new Uint8Array(await source.read(task.span.offset, task.span.bytes));
      let ioMs = performance.now() - started;
      let busyMs = 0;
      const read = async (url: string, offset: string, bytes: number) => {
        const cached = inputs?.get(`${url}/${offset}/${bytes}`);
        if (cached) return cached;
        const at = performance.now();
        const payload = new Uint8Array(await new HttpRangeReadablePackV6(url).read(BigInt(offset), bytes));
        ioMs += performance.now() - at;
        return payload;
      };
      const pages = [];
      if (task.pages.length !== task.span.pageIds.length) throw new Error("Cooked page metadata domain mismatch");
      for (let pageIndex = 0; pageIndex < task.span.pageIds.length; pageIndex++) {
        const pageId = task.span.pageIds[pageIndex]!;
        const entry = task.pages[pageIndex];
        if (!entry || pageId >= registration.descriptor.pageRecords.byteLength / 32) {
          throw new Error("Cooked page is outside the registered descriptor");
        }
        const location = task.span.locations?.find((location) => location.pageId === pageId);
        const encodedBytes =
          entry.compressedBytes + (task.purpose === "query" ? entry.query.encodedBytes : 0);
        if (task.span.locations && (!location || location.bytes !== encodedBytes))
          throw new Error("Release geometry pair locator mismatch");
        let payload = encoded;
        if (location) {
          if (location.queryUrl) {
            if (location.geometryBytes !== entry.compressedBytes || location.queryOffset === undefined)
              throw new Error("Release separate block extent mismatch");
            payload = new Uint8Array(location.bytes);
            payload.set(await read(location.url, location.offset, entry.compressedBytes));
            payload.set(
              await read(location.queryUrl, location.queryOffset, entry.query.encodedBytes),
              entry.compressedBytes
            );
          } else {
            payload = await read(location.url, location.offset, location.bytes);
          }
        }
        const busyStart = performance.now();
        const offset = location ? 0 : Number(entry.compressedFileOffset - task.span.offset);
        if (offset < 0 || offset + encodedBytes > payload.byteLength) {
          throw new Error("Cooked span does not contain its full page domain");
        }
        const decoded = await decodeOegPackPageV5(
          pageId,
          payload.subarray(offset, offset + entry.compressedBytes),
          task.purpose === "query"
            ? payload.subarray(
                offset + entry.compressedBytes,
                offset + entry.compressedBytes + entry.query.encodedBytes
              )
            : undefined,
          entry,
          registration.groups,
          registration.formats,
          registration.verifyPageSha256
        );
        const bytes = decoded.bytes.buffer as ArrayBuffer;
        if (decoded.queryBytes !== undefined) {
          await verifyGeometryQueryPage(registration.descriptor, pageId, decoded.queryBytes);
        }
        const numeric = prepareProductResidentAttributes(
          registration.descriptor,
          pageId,
          bytes,
          decoded.queryBytes
        );
        const draw = await prepareResidentDrawPage(registration.descriptor, pageId, bytes, true);
        const prepared = Object.freeze({ ...numeric, draw });
        transfer.add(draw.rows.buffer);
        transfer.add(draw.topology.buffer);
        transfer.add(draw.groupFirstCluster.buffer);
        transfer.add(bytes);
        if (decoded.queryBytes !== undefined) transfer.add(decoded.queryBytes);
        if (prepared.queryGeometry !== undefined) transfer.add(prepared.queryGeometry.buffer as ArrayBuffer);
        transfer.add(prepared.groupBounds.buffer as ArrayBuffer);
        transfer.add(prepared.refineEdges.buffer as ArrayBuffer);
        busyMs += performance.now() - busyStart;
        pages.push({
          pageId,
          bytes,
          queryBytes: decoded.queryBytes,
          integrity: decoded.integrity,
          decodedPageHash128: decoded.decodedPageHash128,
          prepared
        });
      }
      result = {
        ...header,
        ok: true,
        kind: "geometry",
        pages,
        encodedBytes: task.span.locations
          ? task.span.locations.reduce((sum, location) => sum + location.bytes, 0)
          : encoded.byteLength,
        ioMs,
        busyMs
      };
    } else {
      throw new Error("Retired Cooked texture protocol; recook schema4 images");
    }
  } catch (error) {
    result = { ...header, ok: false, message: error instanceof Error ? error.message : String(error) };
    transfer.clear();
  }
  return { result: { ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, transfer };
}
