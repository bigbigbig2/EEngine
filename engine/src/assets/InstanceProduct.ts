import { Transform3D } from "../core/math/Transform3D.js";
import { mat4FromTRS } from "../core/math/Mat4.js";
import { validatePlacementMatrix, validatePlacementFlags } from "../scene/RenderSource.js";

const HEADER = 128;
const DEFAULTS = [[0], [0, 0, 0], [0, 0, 0, 1], [1, 1, 1], [7]];
export interface InstanceProductInput {
  readonly ids: Uint32Array;
  readonly matrices: Float32Array;
  readonly flags: Uint32Array;
}

/** SoA columns; default/constant/dense plus exact full-matrix exceptions.
 * Decomposition is only a candidate. Every F32 bit must reconstruct or the
 * original matrix enters the exception block; there is no epsilon acceptance. */
export function writeInstanceProduct(input: InstanceProductInput): Uint8Array {
  const count = input.ids.length;
  if (count < 1 || count > 4096 || input.matrices.length !== count * 16 || input.flags.length !== count)
    throw new RangeError("Instance block exceeds its complete 4096-row domain");
  const t: number[] = [],
    r: number[] = [],
    s: number[] = [],
    exceptions: number[] = [];
  const identity = new Set<number>();
  const sourceBits = new Uint32Array(input.matrices.buffer, input.matrices.byteOffset, input.matrices.length);
  for (let row = 0; row < count; row++) {
    if (input.ids[row] === 0xffffffff || identity.has(input.ids[row]!))
      throw new Error("Invalid stable placement identity");
    identity.add(input.ids[row]!);
    validatePlacementMatrix(input.matrices, row * 16);
    validatePlacementFlags(input.flags[row]!);
    const matrix = input.matrices.subarray(row * 16, row * 16 + 16);
    const transform = new Transform3D().setMatrix(matrix);
    const translation = Float32Array.from([transform.position.x, transform.position.y, transform.position.z]);
    const rotation = Float32Array.from([
      transform.quaternion.x,
      transform.quaternion.y,
      transform.quaternion.z,
      transform.quaternion.w
    ]);
    const scale = Float32Array.from([transform.scale.x, transform.scale.y, transform.scale.z]);
    const rebuilt = mat4FromTRS(
      new Float32Array(16),
      { x: translation[0]!, y: translation[1]!, z: translation[2]! },
      { x: rotation[0]!, y: rotation[1]!, z: rotation[2]!, w: rotation[3]! },
      { x: scale[0]!, y: scale[1]!, z: scale[2]! }
    );
    const bits = new Uint32Array(rebuilt.buffer);
    if (!transform.isTrs || !bits.every((value, i) => value === sourceBits[row * 16 + i])) {
      exceptions.push(row);
      t.push(0, 0, 0);
      r.push(0, 0, 0, 1);
      s.push(1, 1, 1);
    } else {
      t.push(...translation);
      r.push(...rotation);
      s.push(...scale);
    }
  }
  const columns = [Array.from(input.ids), t, r, s, Array.from(input.flags)];
  const modes = columns.map((column, index) => {
    if (index === 0) return 2;
    const width = DEFAULTS[index]!.length;
    const constant = column.every((value, i) => Object.is(value, column[i % width]));
    if (!constant) return 2;
    return column.slice(0, width).every((value, i) => Object.is(value, DEFAULTS[index]![i])) ? 0 : 1;
  });
  const sizes = columns.map((column, i) =>
    modes[i] === 0 ? 0 : (modes[i] === 1 ? DEFAULTS[i]!.length : column.length) * 4
  );
  const output = new Uint8Array(HEADER + sizes.reduce((sum, size) => sum + size, 0) + exceptions.length * 68);
  const view = new DataView(output.buffer);
  output.set(new TextEncoder().encode("EINS0001"));
  [1, HEADER, count, output.length, exceptions.length].forEach((value, i) =>
    view.setUint32(8 + i * 4, value, true)
  );
  let offset = HEADER;
  for (let column = 0; column < 5; column++) {
    const at = 32 + column * 16,
      width = DEFAULTS[column]!.length;
    view.setUint32(at, offset, true);
    view.setUint32(at + 4, sizes[column]!, true);
    view.setUint32(at + 8, modes[column]!, true);
    view.setUint32(at + 12, width, true);
    for (let i = 0; i < sizes[column]! / 4; i++) {
      if (column === 0 || column === 4) view.setUint32(offset + i * 4, columns[column]![i]!, true);
      else view.setFloat32(offset + i * 4, columns[column]![i]!, true);
    }
    offset += sizes[column]!;
  }
  view.setUint32(112, offset, true);
  for (const row of exceptions) {
    view.setUint32(offset, row, true);
    for (let i = 0; i < 16; i++) view.setUint32(offset + 4 + i * 4, sourceBits[row * 16 + i]!, true);
    offset += 68;
  }
  return output;
}

export function readInstanceProduct(bytes: Uint8Array): InstanceProductInput {
  if (bytes.length < HEADER || bytes.length > 512 * 1024)
    throw new RangeError("Invalid instance block capacity");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at: number) => view.getUint32(at, true);
  const count = u32(16),
    exceptions = u32(24);
  if (
    new TextDecoder().decode(bytes.subarray(0, 8)) !== "EINS0001" ||
    u32(8) !== 1 ||
    u32(12) !== HEADER ||
    u32(20) !== bytes.length ||
    count < 1 ||
    count > 4096 ||
    exceptions > count ||
    u32(28) ||
    bytes.subarray(116, 128).some(Boolean)
  )
    throw new Error("Instance block schema/reserved/count mismatch");
  const columns: number[][] = [];
  let next = HEADER;
  for (let column = 0; column < 5; column++) {
    const at = 32 + column * 16,
      offset = u32(at),
      size = u32(at + 4),
      mode = u32(at + 8),
      width = u32(at + 12);
    const expected = DEFAULTS[column]!.length;
    if (
      offset !== next ||
      width !== expected ||
      mode > 2 ||
      (column === 0 && mode !== 2) ||
      size !== (mode === 0 ? 0 : width * 4 * (mode === 1 ? 1 : count)) ||
      offset + size > bytes.length
    )
      throw new Error("Invalid instance column extent/mode");
    const values: number[] = [];
    for (let i = 0; i < count * width; i++) {
      const index = mode === 1 ? i % width : i;
      values.push(
        mode === 0
          ? DEFAULTS[column]![i % width]!
          : column === 0 || column === 4
            ? u32(offset + index * 4)
            : view.getFloat32(offset + index * 4, true)
      );
    }
    columns.push(values);
    next += size;
  }
  if (u32(112) !== next || next + exceptions * 68 !== bytes.length)
    throw new Error("Instance exception extent mismatch");
  const matrices = new Float32Array(count * 16),
    flags = Uint32Array.from(columns[4]!),
    ids = Uint32Array.from(columns[0]!);
  for (let row = 0; row < count; row++) {
    const t = columns[1]!,
      r = columns[2]!,
      s = columns[3]!;
    mat4FromTRS(
      matrices.subarray(row * 16, row * 16 + 16),
      { x: t[row * 3]!, y: t[row * 3 + 1]!, z: t[row * 3 + 2]! },
      { x: r[row * 4]!, y: r[row * 4 + 1]!, z: r[row * 4 + 2]!, w: r[row * 4 + 3]! },
      { x: s[row * 3]!, y: s[row * 3 + 1]!, z: s[row * 3 + 2]! }
    );
  }
  const bits = new Uint32Array(matrices.buffer);
  let previous = -1;
  for (let i = 0; i < exceptions; i++) {
    const row = u32(next);
    if (row <= previous || row >= count) throw new Error("Invalid instance exception identity");
    previous = row;
    for (let j = 0; j < 16; j++) bits[row * 16 + j] = u32(next + 4 + j * 4);
    next += 68;
  }
  if (new Set(ids).size !== count || ids.includes(0xffffffff)) throw new Error("Duplicate instance identity");
  for (let row = 0; row < count; row++) {
    validatePlacementMatrix(matrices, row * 16);
    validatePlacementFlags(flags[row]!);
  }
  return { ids, matrices, flags };
}
