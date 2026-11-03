export type WorldRayBufferLimits = Pick<
  GPUSupportedLimits,
  "maxBufferSize" | "maxStorageBufferBindingSize" | "minStorageBufferOffsetAlignment"
> &
  Partial<Pick<GPUSupportedLimits, "minUniformBufferOffsetAlignment">>;

export function worldRayInteger(value: number, name: string, minimum = 1, maximum = 0xffffffff): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`WorldRay ${name} is outside [${minimum}, ${maximum}]`);
  }
  return value;
}

export function worldRayAlign(bytes: number, alignment: number): number {
  return Math.ceil(bytes / alignment) * alignment;
}

/** Complete finite storage binding; no resource creation or truncation. */
export function planWorldRayArena(
  limits: WorldRayBufferLimits,
  parts: readonly (readonly [name: string, count: number, stride: number])[]
) {
  const alignment = worldRayInteger(limits.minStorageBufferOffsetAlignment, "storage alignment", 4);
  if (alignment % 4 !== 0) {
    throw new RangeError("WorldRay storage alignment must be a multiple of four");
  }
  let bytes = 0;
  const ranges: Record<string, { offset: number; bytes: number; count: number; stride: number }> = {};
  for (const [name, count, stride] of parts) {
    worldRayInteger(count, `${name} count`, 0);
    worldRayInteger(stride, `${name} stride`, 4);
    if (ranges[name] !== undefined || stride % 4 !== 0) {
      throw new RangeError("WorldRay arena range is duplicate or unaligned");
    }
    const offset = worldRayAlign(bytes, alignment);
    ranges[name] = Object.freeze({ offset, bytes: count * stride, count, stride });
    bytes = offset + count * stride;
  }
  bytes = Math.max(4, worldRayAlign(bytes, 4));
  if (
    !Number.isSafeInteger(bytes) ||
    bytes / 4 > 0xffffffff ||
    bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)
  ) {
    throw new RangeError("WorldRay complete arena exceeds negotiated buffer/binding capacity");
  }
  return Object.freeze({ bytes, ranges: Object.freeze(ranges) });
}
