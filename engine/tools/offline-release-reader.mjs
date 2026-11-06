import { open } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';

function pathOf(directory, row) {
  if (!row || typeof row.uri !== 'string' || /[\\?#:]|^\//.test(row.uri)) throw new Error('Invalid verification source path');
  const path = resolve(directory, row.uri), rel = relative(directory, path);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw new Error('Verification path escapes root');
  return path;
}

export async function readReleaseExtent(directory, row, max = 64 * 1024 ** 2, signal) {
  signal?.throwIfAborted();
  if (!row || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > max) throw new Error('Verification blob capacity/membership failure');
  const at = Number(BigInt(row.offset));
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('Invalid verification source offset');
  const file = await open(pathOf(directory, row), 'r');
  try {
    const bytes = new Uint8Array(row.bytes); let used = 0;
    while (used < bytes.length) { signal?.throwIfAborted(); const next = await file.read(bytes, used, bytes.length - used, at + used); if (!next.bytesRead) throw new Error('Verification EOF'); used += next.bytesRead; }
    return bytes;
  } finally { await file.close(); }
}

/** Per-worker 4MiB immutable windows; bounded RAM and bounded read amplification. */
export function createReleaseReader(directory, records, { maxCachedBytes = 128 * 1024 ** 2 } = {}) {
  const entries = new Map(records.map(row => [row.id, row])), cache = new Map(); let retained = 0;
  const windowSize = 4 * 1024 ** 2;
  return async (id, max = 64 * 1024 ** 2, offset = 0, length = undefined) => {
    const row = entries.get(id), objectBytes = Number(BigInt(row?.objectBytes ?? '-1'));
    if (!row || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > max || !Number.isSafeInteger(objectBytes) || objectBytes < 1 || objectBytes > 64 * 1024 ** 2)
      throw new Error('Verification blob capacity/membership failure');
    const at = Number(BigInt(row.offset));
    if (!Number.isSafeInteger(at) || at < 0 || at + row.bytes > objectBytes) throw new Error('Verification source extent mismatch');
    length ??= row.bytes - offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || offset + length > row.bytes) throw new Error('Verification subrange exceeds blob');
    const result = new Uint8Array(length); let copied = 0;
    while (copied < length) {
      const absolute = at + offset + copied, start = Math.floor(absolute / windowSize) * windowSize;
      const size = Math.min(windowSize, objectBytes - start), key = `${row.uri}/${start}`;
      let bytes = cache.get(key);
      if (!bytes) {
        while (cache.size && retained + size > maxCachedBytes) { const first = cache.keys().next().value; retained -= cache.get(first).length; cache.delete(first); }
        const file = await open(pathOf(directory, row), 'r');
        try {
          if ((await file.stat()).size !== objectBytes) throw new Error('Verification shard extent mismatch');
          bytes = Buffer.alloc(size); let used = 0;
          while (used < size) { const next = await file.read(bytes, used, size - used, start + used); if (!next.bytesRead) throw new Error('Verification EOF'); used += next.bytesRead; }
        } finally { await file.close(); }
        if (size <= maxCachedBytes) { cache.set(key, bytes); retained += size; }
      } else { cache.delete(key); cache.set(key, bytes); }
      const take = Math.min(length - copied, size - (absolute - start));
      result.set(bytes.subarray(absolute - start, absolute - start + take), copied); copied += take;
    }
    return result;
  };
}
