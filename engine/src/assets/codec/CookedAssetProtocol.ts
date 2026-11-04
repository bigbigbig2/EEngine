import type { OegPackPageV5 } from "../OegPackV5.js";
import type { GeometryProductDescriptorV1 } from "../geometry-product/GeometryProductV1.js";
import type { ProductResidentPage } from "../geometry-product/GeometryProductResidentAttributes.js";
import type {
  GeometryGroupDirectoryV4,
  GeometryPageDirectoryV4,
  VertexFormatRecordV4
} from "../GeometryAbiV4.js";
export interface CookedGeometryRegistration {
  readonly descriptor: GeometryProductDescriptorV1;
  readonly pages: readonly OegPackPageV5[];
  readonly groups: readonly GeometryGroupDirectoryV4[];
  readonly formats: readonly VertexFormatRecordV4[];
  readonly url: string;
  readonly init: Omit<RequestInit, "headers" | "signal">;
  readonly verifyPageSha256: boolean;
}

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
  readonly version: 6;
  readonly session: string;
  readonly epoch: number;
  readonly task: number;
}

export type CookedAssetTask = CookedTaskHeader & {
  readonly kind: "geometry";
  readonly span: CookedRangeSpan;
  readonly registration?: CookedGeometryRegistration;
};

/** Bounded transport envelope; each result keeps its original session/task identity. */
export interface CookedGeometryBatch {
  readonly version: 6;
  readonly kind: "geometry-batch";
  readonly tasks: readonly CookedAssetTask[];
}

export interface CookedGeometryBatchResult {
  readonly kind: "geometry-batch";
  readonly decoderMemoryBytes: number;
  readonly results: readonly CookedAssetResult[];
}

export interface CookedPreparedPage {
  readonly pageId: number;
  readonly bytes: ArrayBuffer;
  readonly queryBytes: ArrayBuffer;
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
      }
  );

/** Priority is decided before this offset sort; callers pass one urgency class only. */
export function cookedGeometrySpans(
  pages: readonly OegPackPageV5[],
  pageIds: ArrayLike<number>,
  maxBytes = 16 * 1024 * 1024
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
        : a - b
  );
  const spans: { offset: bigint; bytes: number; pageIds: number[] }[] = [];
  for (const id of ids) {
    const page = pages[id]!;
    const last = spans.at(-1);
    const mergedBytes = last
      ? Number(
          page.compressedFileOffset +
            BigInt(page.geometry.encodedBytes + page.query.encodedBytes) -
            last.offset
        )
      : 0;
    if (
      last &&
      page.compressedFileOffset <= last.offset + BigInt(last.bytes + 64 * 1024) &&
      mergedBytes <= maxBytes
    ) {
      last.bytes = Math.max(last.bytes, mergedBytes);
      last.pageIds.push(id);
    } else {
      if (page.geometry.encodedBytes + page.query.encodedBytes > maxBytes) {
        throw new RangeError("Cooked encoded page exceeds range credit");
      }
      spans.push({
        offset: page.compressedFileOffset,
        bytes: page.geometry.encodedBytes + page.query.encodedBytes,
        pageIds: [id]
      });
    }
  }
  return spans;
}
