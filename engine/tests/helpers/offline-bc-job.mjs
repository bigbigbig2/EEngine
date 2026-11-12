import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Explicit native ABI fixture, shared by the independent byte oracle and the
 * CPU scheduling measurement. Does not participate in production cooking. */
export async function writeBcJob(root, { width, height, target, address = 1, threads = 8, seed = 0 }) {
  await mkdir(root, { recursive: true });
  const mips = [];
  let w = width, h = height, offset = 0;
  while (true) {
    const rgba = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const at = (y * w + x) * 4;
      rgba[at] = (x * 13 + y * 3 + seed * 17) & 255;
      rgba[at + 1] = (x * 7 + y * 11 + seed * 29) & 255;
      rgba[at + 2] = target === 2 ? 0 : (x * 5 + y * 19 + seed * 31) & 255;
      rgba[at + 3] = target === 2 ? 255 : (x * 23 + y * 17 + seed * 7) & 255;
    }
    mips.push({ width: w, height: h, rgba, offset });
    offset += rgba.length;
    if (w === 1 && h === 1) break;
    w = Math.max(1, Math.floor(w / 2)); h = Math.max(1, Math.floor(h / 2));
  }
  const path = join(root, "mips.rgba");
  await writeFile(path, Buffer.concat(mips.map((mip) => mip.rgba)));
  const encodedPath = Buffer.from(path);
  const job = Buffer.alloc(60 + mips.length * (20 + encodedPath.length));
  job.writeUInt32LE(0x424a4342, 0); job.writeUInt32LE(1, 4);
  job.writeUInt32LE(width, 8); job.writeUInt32LE(height, 12); job.writeUInt32LE(mips.length, 16);
  const tailFirst = mips.findIndex((mip) => mip.width <= 64 && mip.height <= 64);
  job.writeUInt32LE(tailFirst, 20); job[24] = target; job[25] = address; job[26] = address; job[27] = 4;
  job.writeFloatLE(0.75, 28); job.writeUInt32LE(64, 32); job.writeUInt32LE(threads, 36);
  for (let channel = 0; channel < 4; channel++) job.writeInt32LE(-1, 44 + channel * 4);
  for (const [index, mip] of mips.entries()) {
    const at = 60 + index * (20 + encodedPath.length);
    job.writeUInt32LE(mip.width, at); job.writeUInt32LE(mip.height, at + 4);
    job.writeBigUInt64LE(BigInt(mip.offset), at + 8); job.writeUInt32LE(encodedPath.length, at + 16);
    encodedPath.copy(job, at + 20);
  }
  const jobPath = join(root, "job.bin");
  await writeFile(jobPath, job);
  return { jobPath, mips };
}

export function readBcResult(bytes) {
  if (bytes.readUInt32LE(0) !== 0x53524342) throw new Error("Invalid BC reference result");
  const version = bytes.readUInt32LE(4), count = bytes.readUInt32LE(8);
  if (version !== 1 && version !== 2) throw new Error("Unknown BC oracle ABI");
  const stride = version === 1 ? 48 : 56;
  if (bytes.length !== 20 + count * stride) throw new Error("Invalid BC result extent");
  return Array.from({ length: count }, (_, index) => {
    const at = 20 + index * stride;
    return { mip: bytes.readUInt16LE(at), x: bytes.readUInt16LE(at + 2), y: bytes.readUInt16LE(at + 4),
      codec: bytes[at + 6], bytes: bytes.readUInt32LE(at + 8), decodedBytes: bytes.readUInt32LE(at + 12),
      sha256: bytes.subarray(at + 16, at + 48).toString("hex"),
      ...(version === 2 ? { offset: Number(bytes.readBigUInt64LE(at + 48)) } : {}) };
  });
}
