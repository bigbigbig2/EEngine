/** Cold release metadata only. IDs and extents are independent of Product identity.
 * Fixed records avoid repeating a shard URI/object extent in every JSON row. */
export const releaseKinds = [
  "scene",
  "cell",
  "cell-directory",
  "model",
  "material",
  "image-product",
  "geometry-product",
  "instance",
  "geometry-metadata",
  "geometry",
  "query",
  "image",
  "exact-alpha"
] as const;

export interface ReleaseLocator {
  readonly id: string;
  readonly bytes: number;
  readonly uri: string;
  readonly offset: string;
  readonly objectBytes: string;
  readonly kind: string;
  readonly kinds: readonly string[];
  readonly decodedBytes: number;
  readonly priority: 0 | 1;
}

const headerBytes = 32;
const shardBytes = 40;
const recordBytes = 64;
const maxU64 = (1n << 64n) - 1n;
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");

function hashBytes(id: string): Uint8Array {
  if (!/^[a-f0-9]{64}$/.test(id)) {
    throw new Error("Invalid locator hash");
  }
  return Uint8Array.from(id.match(/../g)!, (pair) => Number.parseInt(pair, 16));
}

/** Shared by the offline planner and the runtime reader; no compression module. */
export function writeReleaseLocators(rows: readonly ReleaseLocator[]): Uint8Array {
  const shards = new Map<string, bigint>();
  for (const row of rows) {
    const match = /^shards\/([a-f0-9]{64})\.oepack$/.exec(row.uri);
    if (!match) {
      throw new Error("Locator must reference an immutable release shard");
    }
    const size = BigInt(row.objectBytes);
    const prior = shards.get(match[1]!);
    if (prior !== undefined && prior !== size) {
      throw new Error("Conflicting shard extent");
    }
    shards.set(match[1]!, size);
  }
  const objects = [...shards].sort(([a], [b]) => a.localeCompare(b));
  const indices = new Map(objects.map(([id], index) => [id, index]));
  if (!rows.length || rows.length > 4096) {
    throw new Error("Locator record capacity exceeded");
  }
  const bytes = new Uint8Array(headerBytes + objects.length * shardBytes + rows.length * recordBytes);
  const view = new DataView(bytes.buffer);
  bytes.set([79, 69, 76, 67, 1, 0, 0, 0]);
  view.setUint32(8, rows.length, true);
  view.setUint32(12, objects.length, true);
  objects.forEach(([id, size], index) => {
    if (size < 1n || size > maxU64) {
      throw new Error("Invalid shard extent");
    }
    const at = headerBytes + index * shardBytes;
    bytes.set(hashBytes(id), at);
    view.setBigUint64(at + 32, size, true);
  });
  rows.forEach((row, index) => {
    if (
      !Number.isSafeInteger(row.bytes) ||
      row.bytes < 1 ||
      row.bytes > 64 * 1024 ** 2 ||
      !Number.isSafeInteger(row.decodedBytes) ||
      row.decodedBytes < 0 ||
      row.decodedBytes > 0xffffffff ||
      (row.priority !== 0 && row.priority !== 1)
    ) {
      throw new Error("Invalid release record extent/priority");
    }
    const at = headerBytes + objects.length * shardBytes + index * recordBytes;
    bytes.set(hashBytes(row.id), at);
    const offset = BigInt(row.offset);
    if (offset < 0n || offset > maxU64) {
      throw new Error("Invalid blob offset");
    }
    view.setBigUint64(at + 32, offset, true);
    view.setUint32(at + 40, indices.get(row.uri.slice(7, -7))!, true);
    view.setUint32(at + 44, row.bytes, true);
    view.setUint32(at + 48, row.decodedBytes, true);
    let mask = 0;
    for (const kind of row.kinds) {
      const kindIndex = (releaseKinds as readonly string[]).indexOf(kind);
      if (kindIndex < 0) {
        throw new Error("Unknown release blob kind");
      }
      mask |= 1 << kindIndex;
    }
    view.setUint32(at + 52, mask, true);
    view.setUint16(at + 56, (releaseKinds as readonly string[]).indexOf(row.kind), true);
    bytes[at + 58] = row.priority;
  });
  // Apply exactly the same untrusted-input validation before publication.
  readReleaseLocators(bytes, rows[0]!.id.slice(0, 2));
  return bytes;
}

export function readReleaseLocators(bytes: Uint8Array, prefix: string): ReleaseLocator[] {
  if (bytes.length < headerBytes || bytes.length > 512 * 1024 || !/^[a-f0-9]{2}$/.test(prefix)) {
    throw new Error("Invalid locator page extent/prefix");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 0x434c454f ||
    view.getUint32(4, true) !== 1 ||
    bytes.subarray(16, 32).some(Boolean)
  ) {
    throw new Error("Invalid locator page header");
  }
  const count = view.getUint32(8, true),
    objects = view.getUint32(12, true);
  if (
    !count ||
    count > 4096 ||
    !objects ||
    objects > count ||
    bytes.length !== headerBytes + objects * shardBytes + count * recordBytes
  ) {
    throw new Error("Invalid locator table capacity");
  }
  const shards: { uri: string; size: bigint }[] = [];
  let previous = "";
  for (let index = 0; index < objects; index++) {
    const at = headerBytes + index * shardBytes;
    const id = hex(bytes.subarray(at, at + 32)),
      size = view.getBigUint64(at + 32, true);
    if (id <= previous || size < 1n) {
      throw new Error("Invalid/unsorted shard table");
    }
    previous = id;
    shards.push({ uri: `shards/${id}.oepack`, size });
  }
  const rows: ReleaseLocator[] = [];
  previous = "";
  for (let index = 0; index < count; index++) {
    const at = headerBytes + objects * shardBytes + index * recordBytes;
    const id = hex(bytes.subarray(at, at + 32));
    const offset = view.getBigUint64(at + 32, true),
      shard = shards[view.getUint32(at + 40, true)];
    const size = view.getUint32(at + 44, true),
      decoded = view.getUint32(at + 48, true);
    const mask = view.getUint32(at + 52, true),
      kind = releaseKinds[view.getUint16(at + 56, true)];
    const priority = bytes[at + 58]!;
    if (
      !id.startsWith(prefix) ||
      id <= previous ||
      !shard ||
      !size ||
      size > 64 * 1024 ** 2 ||
      offset + BigInt(size) > shard.size ||
      !kind ||
      !(mask & (1 << releaseKinds.indexOf(kind))) ||
      mask >>> releaseKinds.length ||
      priority > 1 ||
      bytes.subarray(at + 59, at + 64).some(Boolean)
    ) {
      throw new Error("Invalid release locator record");
    }
    rows.push({
      id,
      bytes: size,
      decodedBytes: decoded,
      uri: shard.uri,
      offset: String(offset),
      objectBytes: String(shard.size),
      kind,
      kinds: releaseKinds.filter((_, bit) => mask & (1 << bit)),
      priority: priority as 0 | 1
    });
    previous = id;
  }
  return rows;
}
