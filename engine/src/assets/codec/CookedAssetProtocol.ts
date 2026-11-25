import type { VertexFormatRecordV5 } from "../GeometryAbiV5.js";
import type { OegPackV7Page as OegPackPageV5, OegPackV7Group } from "../OegPackV7.js";
import type {
  GeometryProductDescriptorV1,
  GeometryPageReadPurpose,
} from "../geometry-product/GeometryProductV1.js";
import type { ProductResidentPage } from "../geometry-product/GeometryProductResidentAttributes.js";
import type { GeometryForwardedIndices } from "../geometry-product/GeometryForwardedIndices.js";
import type {
  GeometryGroupDirectoryV4,
  GeometryPageDirectoryV4,
  VertexFormatRecordV4,
} from "../GeometryAbiV4.js";
// 17: batch inputs may name a range staged in an IO Worker instead of carrying bytes.
export const COOKED_GEOMETRY_PROTOCOL_VERSION = 17;

/** One decode input: bytes carried with the batch, or a slice the Worker claims from an IO Worker. */
export type CookedGeometryBatchInput =
  | { readonly key: string; readonly bytes: Uint8Array<ArrayBuffer> }
  | {
      readonly key: string;
      readonly staged: { readonly io: number; readonly id: number; readonly at: number; readonly bytes: number };
    };

/** Sent once to a new cooked Worker: one port per range IO Worker. */
export interface CookedWorkerIoPorts {
  readonly kind: "io-ports";
  readonly ports: readonly MessagePort[];
}

export interface CookedGeometryRegistration {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly pages: readonly OegPackPageV5[];
  readonly groups: readonly OegPackV7Group[];
  readonly formats: readonly VertexFormatRecordV5[];
  readonly url: string;
  readonly init: Omit<RequestInit, "headers" | "signal">;
  readonly verifyPageSha256: boolean;
}

/** Binary immutable descriptor columns cross the UI/Worker boundary once.
 * Large expanded page/group object directories stay off that boundary. */
export type CookedGeometryWorkerRegistration = Omit<
  CookedGeometryRegistration,
  "pages" | "groups" | "formats"
> & {
  /**
   * Whole-Product indices the metadata Worker derived for this descriptor
   * (imported on the UI thread from its authenticated receipt). A geometry
   * Worker imports them instead of rescanning the Product per registration.
   */
  readonly derived?: GeometryForwardedIndices;
};

export interface CookedRangeSpan {
  readonly offset: bigint;
  readonly bytes: number;
  readonly pageIds: readonly number[];
  readonly locations?: readonly {
    readonly pageId: number;
    readonly url: string;
    readonly offset: string;
    readonly bytes: number;
    readonly queryUrl?: string;
    readonly queryOffset?: string;
    readonly geometryBytes?: number;
  }[];
}

export interface CookedTaskHeader {
  readonly version: typeof COOKED_GEOMETRY_PROTOCOL_VERSION;
  readonly session: string;
  readonly epoch: number;
  readonly task: number;
}

export type CookedAssetTask = CookedTaskHeader & {
  readonly kind: "geometry";
  readonly purpose: GeometryPageReadPurpose;
  readonly span: CookedRangeSpan;
  readonly pages: readonly OegPackPageV5[];
};

/** Bounded transport envelope; each result keeps its original session/task identity. */
export interface CookedGeometryBatch {
  readonly version: typeof COOKED_GEOMETRY_PROTOCOL_VERSION;
  readonly kind: "geometry-batch";
  readonly tasks: readonly CookedAssetTask[];
  /** Derive provoking topology; false only when every known device has primitive-index. */
  readonly drawProvoking: boolean;
  /** Already fetched under shared IO/encoded credit; views may share a range. */
  readonly inputs: readonly CookedGeometryBatchInput[];
  readonly registrations?: readonly {
    readonly key: string;
    readonly value: CookedGeometryWorkerRegistration;
    readonly bytes: number;
  }[];
}

export interface CookedGeometryBatchResult {
  readonly kind: "geometry-batch";
  /** Diagnostic absolute times (timeOrigin + now) at receipt and before posting. */
  readonly timing?: {
    readonly receivedAt: number;
    readonly postedAt: number;
    readonly registrations: number;
    readonly derivedImports: number;
  };
  readonly decoderMemoryBytes: number;
  readonly results: readonly CookedAssetResult[];
}

export interface CookedPreparedPage {
  readonly pageId: number;
  readonly bytes: ArrayBuffer;
  readonly queryBytes?: ArrayBuffer;
  readonly integrity: "encoded-crc32" | "decoded-sha256";
  readonly decodedPageHash128?: string;
  readonly prepared: ProductResidentPage;
}

export type CookedAssetResult = CookedTaskHeader & { readonly decoderMemoryBytes: number } & (
    | { readonly ok: false; readonly message: string }
    | {
        readonly ok: true;
        readonly kind: "geometry";
        readonly pages: readonly CookedPreparedPage[];
        readonly encodedBytes: number;
        readonly ioMs: number;
        readonly busyMs: number;
        /** Diagnostic per-phase Worker wall time summed over this task's pages. */
        readonly phaseMs?: Readonly<Record<string, number>>;
      }
  );

/** Priority is decided before this offset sort; callers pass one urgency class only. */
export function cookedGeometrySpans(
  pages: readonly OegPackPageV5[],
  pageIds: ArrayLike<number>,
  maxBytes = 16 * 1024 * 1024,
  purpose: GeometryPageReadPurpose = "query",
  located = false,
): readonly CookedRangeSpan[] {
  const ids = [...new Set(Array.from(pageIds))];
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id < 0 || id >= pages.length) {
      throw new RangeError("Cooked pageId is outside its registered directory");
    }
  }
  ids.sort((a, b) =>
    pages[a]!.compressedFileOffset < pages[b]!.compressedFileOffset
      ? -1
      : pages[a]!.compressedFileOffset > pages[b]!.compressedFileOffset
        ? 1
        : a - b,
  );
  const spans: { offset: bigint; bytes: number; pageIds: number[] }[] = [];
  for (const id of ids) {
    const page = pages[id]!;
    const encodedBytes = page.geometry.encodedBytes + (purpose === "query" ? page.query.encodedBytes : 0);
    const last = spans.at(-1);
    const mergedBytes = last ? Number(page.compressedFileOffset + BigInt(encodedBytes) - last.offset) : 0;
    if (located && last && last.bytes + encodedBytes <= maxBytes) {
      last.bytes += encodedBytes;
      last.pageIds.push(id);
    } else if (
      last &&
      page.compressedFileOffset <= last.offset + BigInt(last.bytes + (purpose === "query" ? 64 * 1024 : 0)) &&
      mergedBytes <= maxBytes
    ) {
      last.bytes = Math.max(last.bytes, mergedBytes);
      last.pageIds.push(id);
    } else {
      if (encodedBytes > maxBytes) {
        throw new RangeError("Cooked encoded page exceeds range credit");
      }
      spans.push({
        offset: page.compressedFileOffset,
        bytes: encodedBytes,
        pageIds: [id],
      });
    }
  }
  return spans;
}
