// Independent indexed sample-pool binary16 decoder; retained after the V3 denoiser oracle retired.
const half = (word) => {
  const e = (word >>> 10) & 31,
    f = word & 1023;
  return (word & 32768 ? -1 : 1) * (e ? (1 + f / 1024) * 2 ** (e - 15) : f * 2 ** -24);
};
export const referenceSssrReceiver = (packet, pixel, lobes = 2) => {
  const values = [];
  const pixels = packet.length / (5 + lobes * 2);
  if (packet[pixel] === 0 || packet[pixel] > pixels) return Array(16).fill(0);
  const sample = packet[pixel] - 1;
  for (let field = 0; field < 16; field++) {
    const block = Math.floor(field / 4);
    if (lobes === 1 && block === 1) {
      values.push(field === 7 ? 1 : 0);
      continue;
    }
    const region = block - Number(lobes === 1 && block > 1);
    const word = packet[pixels + sample * (4 + lobes * 2) + region * 2 + ((field % 4) >> 1)];
    values.push(half((word >>> ((field & 1) * 16)) & 65535));
  }
  return values;
};
