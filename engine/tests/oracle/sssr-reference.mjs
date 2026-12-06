// Independent decoder for the compact 12/16 B/px planar SSSR receiver ABI:
// Plane 0: base oct normal (2x11-bit) + sqrt(alpha) (10-bit)
// Plane 1 (2 lobes only): coat oct normal (2x11-bit) + sqrt(alpha) (10-bit)
// Plane lobes: RGBA8 unorm response
// Plane lobes+1: RGB8E5 HDR baseline (bits 0..28) + exact 3-bit flags (bits 29..31)
const unpackGuide = (word) => {
  const ox = Math.max(-1, Math.min(1, (word & 2047) / 1023 - 1));
  const oy = Math.max(-1, Math.min(1, ((word >>> 11) & 2047) / 1023 - 1));
  let nx = ox;
  let ny = oy;
  const nz = 1 - Math.abs(ox) - Math.abs(oy);
  if (nz < 0) {
    nx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    ny = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
  }
  const inv = 1 / Math.max(Math.hypot(nx, ny, nz), 1e-10);
  const r = (word >>> 22) / 1023;
  return [nx * inv, ny * inv, nz * inv, r * r];
};

const unpack4x8Unorm = (word) => [
  (word & 255) / 255,
  ((word >>> 8) & 255) / 255,
  ((word >>> 16) & 255) / 255,
  ((word >>> 24) & 255) / 255
];

const unpackRgb8E5 = (word) => {
  const scale = 2 ** (((word >>> 24) & 31) - 23);
  return [
    (word & 255) * scale,
    ((word >>> 8) & 255) * scale,
    ((word >>> 16) & 255) * scale
  ];
};

export const referenceSssrReceiver = (packet, pixel, lobes = 2) => {
  const pixels = packet.length / (2 + lobes);
  const baselineWord = packet[(lobes + 1) * pixels + pixel];
  const flags = (baselineWord >>> 29) & 7;
  if ((flags & 1) === 0) {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, flags];
  }
  const base = unpackGuide(packet[pixel]);
  const coat = lobes === 2 && (flags & 4) !== 0 ? unpackGuide(packet[pixels + pixel]) : [base[0], base[1], base[2], 1];
  const response = (flags & 6) !== 0 ? unpack4x8Unorm(packet[lobes * pixels + pixel]) : [0, 0, 0, 0];
  const baseline = (flags & 6) !== 0 ? unpackRgb8E5(baselineWord) : [0, 0, 0];
  return [...base, ...coat, ...response, ...baseline, flags];
};
