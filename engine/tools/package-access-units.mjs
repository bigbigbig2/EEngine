const MAX_SHARD_BYTES = 64 * 1024 ** 2;

/** The normal shard target is independent of immutable access-unit capacity.
 * Larger units occupy a dedicated shard up to the existing 64MiB IO limit. */
export function packAssetAccessUnits(ordered, shardBytes) {
  if (!Number.isSafeInteger(shardBytes) || shardBytes < 1024 || shardBytes > MAX_SHARD_BYTES)
    throw new RangeError("Invalid package shard target");
  const units = new Map();
  for (const blob of ordered) {
    const key = blob.accessUnit ?? blob.id;
    let unit = units.get(key);
    if (!unit) units.set(key, (unit = []));
    unit.push(blob);
  }
  const batches = [];
  let current = [], bytes = 0;
  for (const [key, unit] of units) {
    unit.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
    const unitBytes = unit.reduce((sum, blob) => sum + blob.bytes, 0);
    if (unit.some((blob) => !Number.isSafeInteger(blob.bytes) || blob.bytes < 1) ||
        !Number.isSafeInteger(unitBytes))
      throw new RangeError("Invalid package access unit extent");
    if (unitBytes > MAX_SHARD_BYTES) {
      const error = new RangeError(
        `Package access unit ${key} (${unitBytes} bytes) exceeds hard shard capacity ${MAX_SHARD_BYTES}; ` +
        `producer must split its domain; blobs: ${unit.map((blob) => `${blob.kind}:${blob.id}:${blob.bytes}`).join(", ")}`
      );
      error.accessUnit = key;
      error.unitBytes = unitBytes;
      error.maxShardBytes = MAX_SHARD_BYTES;
      throw error;
    }
    if (current.length && bytes + unitBytes > shardBytes) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    if (unitBytes > shardBytes) batches.push(unit);
    else {
      current.push(...unit);
      bytes += unitBytes;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}
