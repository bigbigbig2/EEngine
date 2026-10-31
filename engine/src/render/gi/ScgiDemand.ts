/** Extent-fixed bijection, followed by a commit-serial rotation. The product is
 * admitted before WGSL u32 multiplication; no truncated permutation/cycle walk. */
export function scgiDemandMultiplier(halfPixels: number, halfWidth: number): number {
  if (
    !Number.isSafeInteger(halfPixels) ||
    halfPixels < 1 ||
    halfPixels > 0xffffffff ||
    !Number.isSafeInteger(halfWidth) ||
    halfWidth < 1 ||
    halfWidth > halfPixels
  ) {
    throw new RangeError("SCGI demand requires a complete positive half domain");
  }
  if (halfPixels === 1) {
    return 1;
  }
  const maximum = Math.floor(0xffffffff / (halfPixels - 1));
  let multiplier = Math.min(halfWidth + 1, maximum);
  for (; multiplier > 1; multiplier--) {
    let a = multiplier;
    let b = halfPixels;
    while (b !== 0) {
      const remainder = a % b;
      a = b;
      b = remainder;
    }
    if (a === 1) {
      return multiplier;
    }
  }
  return 1;
}

export function scgiDemandWgsl(halfPixels: number, halfWidth: number): string {
  return /* wgsl */ `
fn scgi_demand_priority(index: u32, first: u32) -> u32 {
  let permuted = (index * ${scgiDemandMultiplier(halfPixels, halfWidth)}u) % ${halfPixels}u;
  if (permuted >= first) { return permuted - first; }
  return ${halfPixels}u - (first - permuted);
}
`;
}
