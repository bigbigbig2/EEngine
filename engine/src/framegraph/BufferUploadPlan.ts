export interface BufferUploadRegion {
  readonly destination: GPUBuffer;
  readonly destinationOffset: number;
  readonly bytes: Uint8Array;
}

export interface BufferUploadCopy {
  readonly destination: GPUBuffer;
  readonly destinationOffset: number;
  readonly sourceOffset: number;
  byteLength: number;
}

export interface BufferUploadPlan {
  readonly regions: readonly BufferUploadRegion[];
  readonly copies: readonly BufferUploadCopy[];
  readonly bytes: number;
}

export interface BufferUploadStatistics {
  readonly regions: number;
  readonly copies: number;
  readonly bytes: number;
}

export function planBufferUpload(regions: readonly BufferUploadRegion[]): BufferUploadPlan {
  if (regions.length <= 1) {
    const region = regions[0];
    if (region === undefined) {
      return { regions, copies: [], bytes: 0 };
    }
    validateRegion(region);
    return {
      regions,
      copies: [{
        destination: region.destination,
        destinationOffset: region.destinationOffset,
        sourceOffset: 0,
        byteLength: region.bytes.byteLength
      }],
      bytes: region.bytes.byteLength
    };
  }
  const destinations = new Map<GPUBuffer, BufferUploadRegion[]>();
  let bytes = 0;
  for (const region of regions) {
    const length = region.bytes.byteLength;
    validateRegion(region);
    bytes += length;
    let writes = destinations.get(region.destination);
    if (writes === undefined) {
      writes = [];
      destinations.set(region.destination, writes);
    }
    writes.push(region);
  }
  const ordered: BufferUploadRegion[] = [];
  const copies: BufferUploadCopy[] = [];
  let sourceOffset = 0;
  for (const writes of destinations.values()) {
    let sequence = writes;
    if (writes.length > 1) {
      let monotonic = true;
      for (let index = 1; index < writes.length; index++) {
        if (writes[index - 1]!.destinationOffset > writes[index]!.destinationOffset) {
          monotonic = false;
          break;
        }
      }
      const sorted = monotonic
        ? writes
        : [...writes].sort((left, right) => left.destinationOffset - right.destinationOffset);
      let overlaps = false;
      for (let index = 1; index < sorted.length; index++) {
        const previous = sorted[index - 1]!;
        if (previous.destinationOffset + previous.bytes.byteLength > sorted[index]!.destinationOffset) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        sequence = sorted;
      }
    }
    for (const region of sequence) {
      ordered.push(region);
      const previous = copies[copies.length - 1];
      if (previous?.destination === region.destination &&
          previous.destinationOffset + previous.byteLength === region.destinationOffset) {
        previous.byteLength += region.bytes.byteLength;
      } else {
        copies.push({
          destination: region.destination,
          destinationOffset: region.destinationOffset,
          sourceOffset,
          byteLength: region.bytes.byteLength
        });
      }
      sourceOffset += region.bytes.byteLength;
    }
  }
  return { regions: ordered, copies, bytes };
}

function validateRegion(region: BufferUploadRegion): void {
  const length = region.bytes.byteLength;
  if (length === 0 || length % 4 !== 0 || !Number.isSafeInteger(region.destinationOffset) ||
      region.destinationOffset < 0 || region.destinationOffset % 4 !== 0 ||
      region.destinationOffset + length > region.destination.size) {
    throw new RangeError("Buffer upload region exceeds its aligned destination");
  }
}
