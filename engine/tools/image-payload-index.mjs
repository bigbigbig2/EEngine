/** Compiler intermediate only. Product identity and runtime release locators
 * remain independent of this packed payload file. Shared with GPU diagnostics. */
export function parseImagePayloadIndex(value) {
  if (value?.schema !== "eengine-image-payloads-v1" ||
      !/^payloads-[a-f0-9]{64}\.bin$/.test(value.uri) ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > 8 * 1024 ** 3 ||
      !Array.isArray(value.items) || value.items.length > 65536) {
    throw new Error("Invalid packed image payload index");
  }
  const items = new Map();
  for (const item of value.items) {
    if (!/^[a-f0-9]{64}$/.test(item.sha256) || items.has(item.sha256) ||
        !Number.isSafeInteger(item.offset) || item.offset < 0 ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 4 * 1024 ** 2 ||
        item.offset + item.bytes > value.bytes) {
      throw new Error("Invalid packed image payload extent");
    }
    items.set(item.sha256, item);
  }
  return { ...value, items };
}
