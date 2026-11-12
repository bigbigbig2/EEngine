import { createHash, randomUUID } from "node:crypto";
import { copyFile, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { hashFile } from "./asset-compiler-store.mjs";
import { join } from "node:path";
import { parseImagePayloadIndex } from "./image-payload-index.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** One bounded sequential writer per image product. Publication of the index
 * follows completion of its immutable payload; an abort retains the old index. */
export async function createImagePayloadWriter(directory) {
  const temporary = join(directory, `payloads-${randomUUID()}.partial`);
  const file = await open(temporary, "wx");
  const hash = createHash("sha256");
  const items = new Map();
  let bytes = 0;
  let tail = Promise.resolve();
  let closed = false;
  const serialize = (work) => {
    const pending = tail.then(work);
    tail = pending;
    return pending;
  };
  const append = async (input) => {
    let used = 0;
    while (used < input.length) {
      const result = await file.write(input, used, input.length - used, bytes + used);
      if (!result.bytesWritten) throw new Error("Short packed image write");
      used += result.bytesWritten;
    }
    hash.update(input);
    bytes += input.length;
    if (bytes > 8 * 1024 ** 3) throw new RangeError("Packed image exceeds capacity");
  };
  return {
    put(identity, input) {
      return serialize(async () => {
        if (closed) throw new Error("Packed image writer closed");
        if (digest(input) !== identity) throw new Error("Image payload digest mismatch");
        const prior = items.get(identity);
        if (prior) {
          if (prior.bytes !== input.length) throw new Error("Conflicting image payload extent");
          return identity;
        }
        const offset = bytes;
        await append(input);
        items.set(identity, { sha256: identity, offset, bytes: input.length });
        return identity;
      });
    },
    appendPlane(source, outputs) {
      return serialize(async () => {
        if (closed) throw new Error("Packed image writer closed");
        const base = bytes;
        const input = await open(source.path, "r");
        try {
          const buffer = Buffer.allocUnsafe(Math.min(4 * 1024 ** 2, source.bytes));
          let used = 0;
          while (used < source.bytes) {
            const length = Math.min(buffer.length, source.bytes - used);
            const part = await input.read(buffer, 0, length, Number(source.offset) + used);
            if (!part.bytesRead) throw new Error("Short packed BC source read");
            await append(buffer.subarray(0, part.bytesRead));
            used += part.bytesRead;
          }
        } finally {
          await input.close();
        }
        for (const item of outputs) {
          if (!Number.isSafeInteger(item.offset) || item.offset < 0 || item.offset + item.bytes > source.bytes) {
            throw new Error("BC page escapes packed plane");
          }
          const prior = items.get(item.sha256);
          if (prior && prior.bytes !== item.bytes) throw new Error("Conflicting BC page extent");
          if (!prior) items.set(item.sha256, { sha256: item.sha256, offset: base + item.offset, bytes: item.bytes });
        }
      });
    },
    async finish() {
      await tail;
      await file.sync();
      await file.close();
      closed = true;
      const uri = `payloads-${hash.digest("hex")}.bin`;
      await rename(temporary, join(directory, uri));
      const value = { schema: "eengine-image-payloads-v1", uri, bytes, items: [...items.values()] };
      parseImagePayloadIndex(value);
      const pending = join(directory, `image-payloads-${randomUUID()}.partial`);
      await writeFile(pending, JSON.stringify(value));
      await rename(pending, join(directory, "image-payloads.json"));
      return value;
    },
    async close() {
      if (closed) return;
      await tail.catch(() => {});
      await file.close();
      closed = true;
    }
  };
}

export async function readImagePayloadIndex(directory) {
  const value = parseImagePayloadIndex(JSON.parse(await readFile(join(directory, "image-payloads.json"), "utf8")));
  const path = join(directory, value.uri);
  if ((await stat(path)).size !== value.bytes) throw new Error("Packed image file extent changed");
  return { ...value, path };
}

export async function readImagePayload(directory, identity) {
  const index = typeof directory === "string" ? await readImagePayloadIndex(directory) : directory;
  const item = index.items.get(identity);
  if (!item) throw new Error("Image payload is not in the packed index");
  const file = await open(index.path, "r");
  try {
    const bytes = Buffer.alloc(item.bytes);
    let used = 0;
    while (used < bytes.length) {
      const part = await file.read(bytes, used, bytes.length - used, item.offset + used);
      if (!part.bytesRead) throw new Error("Short image payload read");
      used += part.bytesRead;
    }
    if (digest(bytes) !== identity) throw new Error("Packed image payload hash mismatch");
    return bytes;
  } finally {
    await file.close();
  }
}

export async function copyImagePayloads(source, destination) {
  const index = await readImagePayloadIndex(source);
  const expected = index.uri.slice(9, -4);
  if (await hashFile(index.path) !== expected) throw new Error("Selected packed payload changed");
  const pending = join(destination, `payloads-${randomUUID()}.partial`);
  await copyFile(index.path, pending);
  if (await hashFile(pending) !== expected) throw new Error("Packed payload copy changed");
  await rename(pending, join(destination, index.uri));
  const metadata = await readFile(join(source, "image-payloads.json"));
  const temporary = join(destination, `image-payloads-${randomUUID()}.partial`);
  await writeFile(temporary, metadata);
  await rename(temporary, join(destination, "image-payloads.json"));
}
