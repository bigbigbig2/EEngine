import { geometryZstdMemoryBytes } from "../GeometryZstd.js";
import { StagedRangeClient } from "../../RangeIoStaging.js";
import type { CookedWorkerIoPorts } from "../CookedAssetProtocol.js";
import {
  analyzeGeometryProduct,
  geometryAnalysisTransfers,
  type GeometryAnalysisTask,
  type GeometryAnalysisResult,
  type GeometryMetadataTask,
  type GeometryMetadataResult,
} from "../../geometry-product/GeometryProductAnalysis.js";
import { descriptorFromOegPack } from "../../geometry-product/OegPackDescriptor.js";
import { decodeVertexFormatV5 } from "../../GeometryAbiV5.js";
import { MemoryRangeReadablePackV6 } from "../../OegPackRange.js";
import { openOegPackV7, decodeOegPackV7Page } from "../../OegPackV7.js";
import {
  prepareProductResidentAttributes,
  prepareResidentDrawPage,
} from "../../geometry-product/GeometryProductResidentAttributes.js";
import {
  validateGeometryQueryIndex,
  verifyGeometryQueryIndexContent,
  verifyGeometryQueryPage,
} from "../../geometry-product/GeometryQueryProduct.js";
import {
  COOKED_GEOMETRY_PROTOCOL_VERSION,
  type CookedAssetTask,
  type CookedAssetResult,
  type CookedGeometryRegistration,
  type CookedGeometryBatch,
} from "../CookedAssetProtocol.js";
import { prepareImageTextureTask, type ImageTextureTask } from "../ImageTexturePreparation.js";
import { importForwardedGeometryIndices } from "../../geometry-product/GeometryForwardedIndices.js";
import { importImageTexture, type ImageTextureImportTask } from "../ImageTextureImport.js";
import { planReleaseStartup, type ReleaseStartupTask, type ReleaseStartupIndex, type ReleaseStartupResult } from "../../ReleaseStartup.js";
import { imageTextureHash } from "../../ImageTextureProduct.js";

// Registrations arrive with shared columns (review 10.20); results that alias
// them are posted by sharing, so shared buffers never enter a transfer list.
const isSharedBuffer = (buffer: ArrayBufferLike): boolean =>
  typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer;

const scope = self as unknown as {
  onmessage: (
    event: MessageEvent<
      | CookedGeometryBatch
      | ImageTextureTask
      | ImageTextureImportTask
      | GeometryAnalysisTask
      | GeometryMetadataTask
      | ReleaseStartupTask
      | CookedWorkerIoPorts
      | { forget: string }
    >,
  ) => void;
  postMessage: (value: unknown, transfer: Transferable[]) => void;
};
const registrations = new Map<string, Omit<CookedGeometryRegistration, "pages">>();
/** Pipelined geometry batches run one at a time, so receipts keep arrival order. */
let geometryTail: Promise<void> = Promise.resolve();
/** Ports to the range IO Workers; staged batch inputs are claimed through them. */
let stagedRanges: StagedRangeClient | null = null;
scope.onmessage = (event) => {
  if ("forget" in event.data) {
    registrations.delete(event.data.forget);
    return;
  }
  if ("kind" in event.data && event.data.kind === "io-ports") {
    stagedRanges?.close();
    stagedRanges = new StagedRangeClient(event.data.ports);
    return;
  }
  if (event.data.version === 14) {
    const input = event.data;
    void (async () => {
      let result: ReleaseStartupResult;
      try {
        if (input.bytes.byteLength > 8 * 1024 ** 2 || await imageTextureHash(new Uint8Array(input.bytes)) !== input.identity) {
          throw new Error("Startup index hash/extent mismatch");
        }
        const index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.bytes)) as ReleaseStartupIndex;
        if (index.scene !== input.scene) throw new Error("Startup index scene mismatch");
        result = { version: 14, kind: input.kind, session: input.session, task: input.task,
          ok: true, plan: planReleaseStartup(index, input.frustum, input.marginMeters) };
      } catch (error) {
        result = { version: 14, kind: input.kind, session: input.session, task: input.task,
          ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      scope.postMessage({ ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, []);
    })();
  } else if (event.data.version === 9) {
    const input = event.data;
    void (async () => {
      let result: GeometryMetadataResult;
      try {
        const pack = await openOegPackV7(new MemoryRangeReadablePackV6(input.bytes));
        const descriptor = descriptorFromOegPack(pack);
        const data = await analyzeGeometryProduct(descriptor);
        const { header, assets, groups, pages, vertexFormats, meshSdf } = pack;
        result = {
          version: 9,
          kind: input.kind,
          session: input.session,
          task: input.task,
          ok: true,
          descriptor,
          data,
          directory: { header, assets, groups, pages, vertexFormats, meshSdf },
        };
      } catch (error) {
        result = {
          version: 9,
          kind: input.kind,
          session: input.session,
          task: input.task,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      scope.postMessage(
        { ...result, decoderMemoryBytes: geometryZstdMemoryBytes() },
        geometryAnalysisTransfers(result),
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
          message: error instanceof Error ? error.message : String(error),
        };
      }
      scope.postMessage({ ...result, decoderMemoryBytes: geometryZstdMemoryBytes() }, transfer);
    })();
  } else if (event.data.version === 5) {
    void importImageTexture(event.data).then((result) => {
      scope.postMessage(
        { ...result, decoderMemoryBytes: geometryZstdMemoryBytes() },
        result.ok ? [...result.payloads.values()] : [],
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
            message: `Image receipt transfer failed: ${String(error)}`,
          },
          [],
        );
      }
    });
  } else if (event.data.kind === "geometry-batch") {
    const batch = event.data;
    // Claim staged inputs on arrival so their transfer overlaps the batch ahead.
    const staged = claimStagedInputs(batch);
    geometryTail = geometryTail.then(() => prepareBatch(batch, staged)).catch(() => undefined);
  }
};

type StagedInputs = Promise<{ readonly inputs: Map<string, Uint8Array<ArrayBuffer>> } | { readonly error: unknown }>;

function claimStagedInputs(batch: CookedGeometryBatch): StagedInputs {
  const claims: Promise<readonly [string, Uint8Array<ArrayBuffer>]>[] = [];
  for (const input of batch.inputs ?? []) {
    if (!("staged" in input)) {
      continue;
    }
    if (!stagedRanges) {
      return Promise.resolve({ error: new Error("Staged geometry input without range IO ports") });
    }
    const { io, id, at, bytes } = input.staged;
    claims.push(stagedRanges.claim(io, id, at, bytes).then((value) => [input.key, value] as const));
  }
  return Promise.all(claims).then(
    (entries) => ({ inputs: new Map(entries) }),
    (error: unknown) => ({ error })
  );
}

async function prepareBatch(batch: CookedGeometryBatch, staged: StagedInputs): Promise<void> {
  const receivedAt = performance.timeOrigin + performance.now();
  let derivedImports = 0;
  const transfer = new Set<ArrayBuffer>();
  const results: CookedAssetResult[] = [];
  const inputs = new Map<string, Uint8Array<ArrayBuffer>>();
  let error: unknown;
  try {
    if (!batch.tasks.length || batch.tasks.length > 16) throw new Error("Geometry batch capacity exceeded");
    if (typeof batch.drawProvoking !== "boolean") {
      throw new Error("Geometry batch draw variant is missing");
    }
    for (const entry of batch.registrations ?? []) {
      if (registrations.has(entry.key)) throw new Error("Repeated immutable geometry registration");
      await verifyGeometryQueryIndexContent(validateGeometryQueryIndex(entry.value.descriptor));
      const descriptor = entry.value.descriptor;
      if (entry.value.derived) {
        importForwardedGeometryIndices(descriptor, entry.value.derived);
        derivedImports++;
      }
      const groups = new DataView(
        descriptor.groupDirectory.buffer,
        descriptor.groupDirectory.byteOffset,
        descriptor.groupDirectory.byteLength,
      );
      const formats = new DataView(
        descriptor.vertexFormats.buffer,
        descriptor.vertexFormats.byteOffset,
        descriptor.vertexFormats.byteLength,
      );
      registrations.set(entry.key, {
        ...entry.value,
        groups: Array.from({ length: groups.byteLength / 16 }, (_, id) =>
          ({ pageId: groups.getUint32(id * 16, true), offsetInDecodedPage: groups.getUint32(id * 16 + 4, true), payloadBytes: groups.getUint32(id * 16 + 8, true), flags: groups.getUint32(id * 16 + 12, true) }),
        ),
        formats: Array.from({ length: formats.byteLength / 16 }, (_, id) =>
          decodeVertexFormatV5(formats, id * 16),
        ),
      });
    }
    const claimed = await staged;
    if ("error" in claimed) {
      throw claimed.error;
    }
    for (const input of batch.inputs) {
      const bytes = "staged" in input ? claimed.inputs.get(input.key) : input.bytes;
      if (!(bytes instanceof Uint8Array) || inputs.has(input.key)) {
        throw new Error("Geometry decode input is missing or duplicated");
      }
      inputs.set(input.key, bytes);
    }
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
        message: String(error),
      });
      continue;
    }
    const output = await prepare(task, inputs, batch.drawProvoking);
    const result = output.result;
    results.push(result);
    for (const buffer of output.transfer) transfer.add(buffer);
  }
  scope.postMessage(
    {
      kind: "geometry-batch",
      results,
      decoderMemoryBytes: geometryZstdMemoryBytes(),
      timing: {
        receivedAt,
        postedAt: performance.timeOrigin + performance.now(),
        registrations: batch.registrations?.length ?? 0,
        derivedImports,
      },
    },
    // A result may alias shared registration columns (review 10.20): shared
    // memory is posted by sharing, never transferred.
    [...transfer].filter((buffer) => !isSharedBuffer(buffer)),
  );
}

async function prepare(
  task: CookedAssetTask,
  inputs: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  drawProvoking: boolean,
): Promise<{ result: CookedAssetResult; transfer: Set<ArrayBuffer> }> {
  const header = {
    version: task.version,
    session: task.session,
    epoch: task.epoch,
    task: task.task,
    decoderMemoryBytes: 0,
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
      const read = (url: string, offset: string, bytes: number) => {
        const input = inputs?.get(`${url}/${offset}/${bytes}`);
        if (!input || input.byteLength !== bytes) {
          throw new Error("Geometry decode requires its complete admitted input; Worker IO is retired");
        }
        return input;
      };
      const encoded = task.span.locations
        ? new Uint8Array()
        : read(registration.url, String(task.span.offset), task.span.bytes);
      const ioMs = 0;
      let busyMs = 0;
      const phaseMs = {
        block: 0,
        validate: 0,
        hash: 0,
        query: 0,
        attributesIndex: 0,
        attributesSetup: 0,
        attributes: 0,
        draw: 0,
      };
      const attributeTiming = { setupMs: 0, indexMs: 0 };
      const pages = [];
      if (task.pages.length !== task.span.pageIds.length)
        throw new Error("Cooked page metadata domain mismatch");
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
            payload.set(read(location.url, location.offset, entry.compressedBytes));
            payload.set(
              read(location.queryUrl, location.queryOffset, entry.query.encodedBytes),
              entry.compressedBytes,
            );
          } else {
            payload = read(location.url, location.offset, location.bytes);
          }
        }
        const busyStart = performance.now();
        const offset = location ? 0 : Number(entry.compressedFileOffset - task.span.offset);
        if (offset < 0 || offset + encodedBytes > payload.byteLength) {
          throw new Error("Cooked span does not contain its full page domain");
        }
        const decoded = await decodeOegPackV7Page(
          pageId,
          payload.subarray(offset, offset + entry.compressedBytes),
          task.purpose === "query"
            ? payload.subarray(
                offset + entry.compressedBytes,
                offset + entry.compressedBytes + entry.query.encodedBytes,
              )
            : undefined,
          entry,
          registration.groups,
          registration.formats,
          registration.verifyPageSha256,
        );
        const bytes = decoded.bytes.buffer as ArrayBuffer;
        if (decoded.phaseMs) {
          phaseMs.block += decoded.phaseMs.block;
          phaseMs.validate += decoded.phaseMs.validate;
          phaseMs.hash += decoded.phaseMs.hash;
        }
        let phaseAt = performance.now();
        if (decoded.queryBytes !== undefined) {
          await verifyGeometryQueryPage(registration.descriptor, pageId, decoded.queryBytes);
        }
        phaseMs.query += performance.now() - phaseAt;
        phaseAt = performance.now();
        const numeric = prepareProductResidentAttributes(
          registration.descriptor,
          pageId,
          bytes,
          decoded.queryBytes,
          attributeTiming,
        );
        phaseMs.attributesIndex += attributeTiming.indexMs;
        phaseMs.attributesSetup += attributeTiming.setupMs - attributeTiming.indexMs;
        phaseMs.attributes += performance.now() - phaseAt - attributeTiming.setupMs;
        phaseAt = performance.now();
        // Provoking aliases are only consumed by devices without primitive-index.
        const draw = await prepareResidentDrawPage(registration.descriptor, pageId, bytes, drawProvoking);
        phaseMs.draw += performance.now() - phaseAt;
        const prepared = Object.freeze({ ...numeric, draw });
        transfer.add(draw.rasterRows.buffer);
        transfer.add(draw.cullRows.buffer);
        transfer.add(draw.coldRows.buffer);
        transfer.add(draw.repackedBytes);
        transfer.add(draw.repackedGroupOffsets.buffer);
        transfer.add(draw.repackedGroupBytes.buffer);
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
          prepared,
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
        busyMs,
        phaseMs,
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
