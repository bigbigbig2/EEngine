// Independent G5/Query5 fixtures. No production serializer is used here.
export function attachTriangleQuerySection(descriptor, payloads) {
  descriptor.schemaVersion = 5;
  descriptor.runtimeProfile = "eengine-vg-v5-soa4-query5";
  const build = () => {
    const groups = new DataView(descriptor.groupDirectory.buffer, descriptor.groupDirectory.byteOffset);
    const assets = new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset);
    const hierarchy = new DataView(descriptor.hierarchyNodes.buffer, descriptor.hierarchyNodes.byteOffset);
    const groupCount = descriptor.groupDirectory.length / 16,
      pageCount = descriptor.pageRecords.length / 32;
    const counts = new Uint32Array(groupCount).fill(1);
    for (let at = 44; at < hierarchy.byteLength; at += 48) {
      const word = hierarchy.getUint32(at, true);
      if (word & 1) counts[(word >>> 1) & 0xffffff] = (word >>> 25) + 1;
    }
    const begins = new Uint32Array(groupCount + 1);
    for (let g = 0; g < groupCount; g++) begins[g + 1] = begins[g] + counts[g];
    const clusterOffset = 128 + groupCount * 64,
      pageOffset = clusterOffset + begins[groupCount] * 8;
    const index = new Uint8Array(pageOffset + pageCount * 48),
      view = new DataView(index.buffer);
    const put = (at, value) => view.setUint32(at, value, true);
    [0x3549474f, 5, 128, index.length].forEach((value, i) => put(i * 4, value));
    index.set(descriptor.recipeHash, 16);
    [
      groupCount,
      begins[groupCount],
      pageCount,
      descriptor.assetRecords.length / 128,
      128,
      clusterOffset,
      pageOffset
    ].forEach((value, i) => put(48 + i * 4, value));
    const records = Array.from({ length: pageCount }, () => []),
      nextPrimitive = new Uint32Array(descriptor.assetRecords.length / 128);
    for (let g = 0; g < groupCount; g++) {
      let owner = 0;
      for (let a = 0; a < nextPrimitive.length; a++)
        if (
          g >= assets.getUint32(a * 128 + 88, true) &&
          g < assets.getUint32(a * 128 + 88, true) + assets.getUint32(a * 128 + 92, true)
        )
          owner = a;
      const page = groups.getUint32(g * 16, true),
        offset = groups.getUint32(g * 16 + 4, true),
        at = 128 + g * 64;
      const raw = payloads instanceof Uint8Array ? payloads : (payloads?.[page]?.page ?? payloads?.[page]);
      const source = raw && new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const lod = source?.getUint8(offset + 46) ?? 0;
      [
        page,
        owner,
        begins[g],
        counts[g],
        source?.getUint8(offset + 47) ?? 0,
        lod,
        groups.getUint32(g * 16 + 12, true),
        source?.getUint32(offset + 40, true) ?? 0
      ].forEach((value, i) => put(at + i * 4, value));
      for (let axis = 0; axis < 3; axis++) {
        view.setFloat32(at + 32 + axis * 4, source?.getFloat32(offset + 16 + axis * 4, true) ?? -0.5, true);
        view.setFloat32(at + 44 + axis * 4, source?.getFloat32(offset + 28 + axis * 4, true) ?? 0.5, true);
      }
      for (let m = 0; m < counts[g]; m++) {
        const ma = offset + (source?.getUint32(offset + 48, true) ?? 64) + m * 44,
          c = begins[g] + m;
        const fine = source?.getUint32(ma + 12, true) ?? 0xffffffff,
          triangles = source?.getUint8(ma + 1) ?? 1,
          vertices = source?.getUint8(ma) ?? 3;
        put(clusterOffset + c * 8, fine);
        put(clusterOffset + c * 8 + 4, triangles | (vertices << 16));
        const primitive =
          fine === 0xffffffff ? nextPrimitive[owner] : assets.getUint32(owner * 128 + 104, true) + c;
        if (fine === 0xffffffff) nextPrimitive[owner] += triangles;
        records[page].push([
          c,
          0,
          primitive,
          fine === 0xffffffff ? 0 : 2,
          fine === 0xffffffff ? 0 : 0xffffffff
        ]);
      }
    }
    const order = Array.from({ length: groupCount }, (_, g) => g).sort(
      (a, b) => view.getUint32(128 + a * 64 + 20, true) - view.getUint32(128 + b * 64 + 20, true)
    );
    for (const g of order)
      for (let c = begins[g]; c < begins[g + 1]; c++) {
        const fine = view.getUint32(clusterOffset + c * 8, true);
        if (fine === 0xffffffff) continue;
        for (let axis = 0; axis < 3; axis++) {
          const low = 128 + g * 64 + 32 + axis * 4,
            high = low + 12;
          view.setFloat32(
            low,
            Math.min(view.getFloat32(low, true), view.getFloat32(128 + fine * 64 + 32 + axis * 4, true)),
            true
          );
          view.setFloat32(
            high,
            Math.max(view.getFloat32(high, true), view.getFloat32(128 + fine * 64 + 44 + axis * 4, true)),
            true
          );
        }
      }
    const pages = records.map((rows, page) => {
      const bytes = new Uint8Array(64 + rows.length * 20),
        v = new DataView(bytes.buffer);
      [0x3550514f, 5, page, rows.length, bytes.length, 64, bytes.length].forEach((value, i) =>
        v.setUint32(i * 4, value, true)
      );
      rows.flat().forEach((value, i) => v.setUint32(64 + i * 4, value, true));
      index.set(sha256(bytes), pageOffset + page * 48);
      put(pageOffset + page * 48 + 32, bytes.length);
      put(pageOffset + page * 48 + 36, rows.length);
      return bytes;
    });
    index.set(sha256(index), 80);
    return { index, pages };
  };
  Object.defineProperty(descriptor, "queryIndex", {
    configurable: true,
    enumerable: true,
    get() {
      return build().index;
    }
  });
  Object.defineProperty(descriptor, "queryPages", {
    configurable: true,
    enumerable: false,
    get() {
      return build().pages;
    }
  });
  Object.defineProperty(descriptor, "controlIndex", {
    configurable: true,
    enumerable: true,
    get() {
      const query = build().index,
        q = new DataView(query.buffer);
      const groups = q.getUint32(48, true),
        clusters = q.getUint32(52, true),
        clusterBase = q.getUint32(68, true);
      const bytes = new Uint8Array(64 + groups * 80 + clusters * 16),
        v = new DataView(bytes.buffer);
      [0x3543474f, 5, bytes.length, groups, clusters, 64, 64 + groups * 80].forEach((value, i) =>
        v.setUint32(i * 4, value, true)
      );
      const directory = new DataView(descriptor.groupDirectory.buffer, descriptor.groupDirectory.byteOffset);
      for (let group = 0; group < groups; group++) {
        const old = 128 + group * 64,
          dst = 64 + group * 80;
        bytes.set(query.subarray(old, old + 32), dst);
        const page = directory.getUint32(group * 16, true),
          offset = directory.getUint32(group * 16 + 4, true);
        const raw = payloads instanceof Uint8Array ? payloads : (payloads?.[page]?.page ?? payloads?.[page]);
        const source = raw && new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        for (let axis = 0; axis < 4; axis++)
          v.setFloat32(
            dst + 32 + axis * 4,
            source?.getFloat32(offset + axis * 4, true) ?? (axis === 3 ? 1 : 0),
            true
          );
        for (let axis = 0; axis < 3; axis++) {
          v.setFloat32(dst + 48 + axis * 4, source?.getFloat32(offset + 16 + axis * 4, true) ?? -0.5, true);
          v.setFloat32(dst + 60 + axis * 4, source?.getFloat32(offset + 28 + axis * 4, true) ?? 0.5, true);
        }
        const first = q.getUint32(old + 8, true),
          count = q.getUint32(old + 12, true);
        for (let local = 0; local < count; local++) {
          const src = clusterBase + (first + local) * 8,
            dst = 64 + groups * 80 + (first + local) * 16;
          v.setUint32(dst, q.getUint32(src, true), true);
          const counts = q.getUint32(src + 4, true);
          v.setUint32(dst + 4, counts, true);
          v.setUint32(dst + 12, 64 + local * 44, true);
        }
      }
      return bytes;
    }
  });
  return descriptor;
}

// Browser-compatible synchronous hashing for the synthetic descriptor getter.
// Production uses WebCrypto; this fixture must also run in browser GPU oracles.
export function sha256(input) {
  const constants = new Uint32Array(64);
  const state = new Uint32Array(8);
  let primeIndex = 0;
  for (let candidate = 2; primeIndex < 64; candidate++) {
    let prime = true;
    for (let divisor = 2; divisor * divisor <= candidate; divisor++) {
      if (candidate % divisor === 0) {
        prime = false;
        break;
      }
    }
    if (!prime) continue;
    if (primeIndex < 8) state[primeIndex] = (Math.sqrt(candidate) % 1) * 0x100000000;
    constants[primeIndex++] = (Math.cbrt(candidate) % 1) * 0x100000000;
  }
  const padded = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  padded.set(input);
  padded[input.length] = 128;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, input.length * 8);
  view.setUint32(padded.length - 8, Math.floor(input.length / 0x20000000));
  const words = new Uint32Array(64);
  const rotate = (x, n) => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15],
        y = words[i - 2];
      words[i] =
        words[i - 16] +
        (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) +
        words[i - 7] +
        (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const t1 =
        (h +
          (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) +
          ((e & f) ^ (~e & g)) +
          constants[i] +
          words[i]) >>>
        0;
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => {
      state[i] += word;
    });
  }
  const digest = new Uint8Array(32);
  const output = new DataView(digest.buffer);
  state.forEach((word, i) => output.setUint32(i * 4, word));
  return digest;
}
