import { worldInstanceLayout } from "../../.test-dist/gpu/WorldInstanceAbi.js";
import { viewInstanceLayout } from "../../.test-dist/gpu/ViewInstanceAbi.js";
import {
  registerWorldInstanceArena,
  registerViewInstanceWorld
} from "../../.test-dist/gpu/WorldInstanceArena.js";

/** Test packing only; production derives these values on GPU. Input is the
 * existing CPU mathematical record (176B), never an alternate GPU owner. */
export function packWorldViewFixture(records, generation = 7, clips) {
  const bytes = new Uint8Array(records.buffer ?? records, records.byteOffset ?? 0, records.byteLength);
  const count = bytes.byteLength / 176;
  const wl = worldInstanceLayout(Math.max(1, count));
  const vl = viewInstanceLayout(Math.max(1, count));
  const world = new Uint32Array(wl.bytes / 4);
  const view = new Uint32Array(vl.bytes / 4);
  const floats = new Float32Array(world.buffer);
  const viewFloats = new Float32Array(view.buffer);
  world.set([wl.capacity, wl.boundsOffset / 4]);
  view.set([vl.capacity, vl.clip / 4, vl.stamp / 4, 0, generation, count]);
  const input = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  for (let slot = 0; slot < count; slot++) {
    const from = slot * 44,
      to = 64 + slot * 64;
    world.set(input.subarray(from, from + 4), to);
    world.set(
      [
        input[from + 11],
        input[from + 40],
        input[from + 42],
        input[from + 43],
        input[from + 41],
        slot,
        slot,
        input[from + 43]
      ],
      to + 4
    );
    world.set(input.subarray(from + 16, from + 40), to + 16);
    world.set(input.subarray(from + 8, from + 16), wl.boundsOffset / 4 + slot * 8);
    for (const [affine, output] of [
      [16, 40],
      [28, 52]
    ]) {
      const a = Array.from(floats.subarray(to + affine, to + affine + 3));
      const b = Array.from(floats.subarray(to + affine + 4, to + affine + 7));
      const c = Array.from(floats.subarray(to + affine + 8, to + affine + 11));
      const x = cross(b, c),
        y = cross(c, a),
        z = cross(a, b);
      floats.set([...x, a.reduce((sum, v, i) => sum + v * x[i], 0), ...y, 0, ...z, 0], to + output);
    }
    view[vl.stamp / 4 + slot] = generation;
    viewFloats.set(
      clips?.[slot] ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      vl.clip / 4 + slot * 16
    );
  }
  return { world, view, wl, vl };
}

export function registerWorldViewFixture(world, view, capacity) {
  registerWorldInstanceArena(world, capacity);
  registerViewInstanceWorld(view, world);
}
