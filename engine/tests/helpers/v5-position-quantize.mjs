/** CPU mirror of GeometryAbi.h ChoosePositionStepLog2V5 + cooker rounding, for
 * independent source rasters compared exactly against V5-quantized cooks
 * (decision (a)): f32 input, round-half-even of p*2^-k, times 2^k. */
export function quantizeSourcePositionsV5(positions, toleranceMetres = 1.25e-4) {
  let maxAbs = 0;
  for (const value of positions) maxAbs = Math.max(maxAbs, Math.abs(value));
  const error = (k) => 0.8660254037844387 * 2 ** k;
  let k = Math.floor(Math.log2(toleranceMetres / 0.8660254037844387));
  while (error(k) > toleranceMetres) --k;
  while (error(k + 1) <= toleranceMetres) ++k;
  while ((maxAbs * 1.01 + 1e-3) * 2 ** -k >= 2 ** 24 - 2) ++k;
  k = Math.max(k, -24);
  const q = 2 ** k;
  return Float32Array.from(positions, (p) => {
    const s = Math.fround(p) / q, f = Math.floor(s), d = s - f;
    return Math.fround((d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f) * q);
  });
}