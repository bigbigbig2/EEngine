import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Offline canonical filtering only; the executable contains no block encoder. */
export function resampleOfflineMipChain(executable, scratch, input, srgb, normal) {
  const { width: sw, height: sh, rgba } = input;
  if (!Number.isInteger(sw) || !Number.isInteger(sh) || sw < 1 || sh < 1 ||
      sw > 16384 || sh > 16384 || rgba.byteLength !== sw * sh * 4) {
    throw new RangeError("Offline canonical resampler input exceeds its complete domain");
  }
  const source = join(scratch, "resample-input.rgba");
  const target = join(scratch, "resample-output.rgba");
  writeFileSync(source, rgba);
  const args = ["--chain", sw, sh, Number(srgb), Number(normal), source, target].map(String);
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`Canonical resampler failed: ${result.error?.message ?? result.stderr ?? result.status}`);
  }
  const output = readFileSync(target);
  const mips = [];
  let width = sw, height = sh, offset = 0;
  while (width > 1 || height > 1) {
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
    const bytes = width * height * 4;
    if (offset + bytes > output.length) throw new Error("Canonical mip chain is truncated");
    mips.push({ width, height, rgba: new Uint8Array(output.buffer, output.byteOffset + offset, bytes) });
    offset += bytes;
  }
  if (offset !== output.length) throw new Error("Canonical mip chain output size mismatch");
  return mips;
}
