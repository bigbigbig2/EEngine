// B1 GI oracle evidence: readbacks of the production GI that depend only on the
// B1 owners (GiRenderer + GiSceneLease/GiSceneMaterials/GiWorldField/GiViewGather)
// through the public renderer surface. No retired owner module is imported here.

function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

/** D texture (rgba16float): rgb linear E/pi, a = view depth (0 = unsupported). */
export async function readD(device, texture) {
  const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const halves = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const rowHalves = bytesPerRow / 2;
  const n = texture.width * texture.height;
  const color = new Float32Array(n * 3).fill(NaN);
  const depth = new Float32Array(n);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      const a = decodeHalf(halves[at + 3]);
      depth[k] = a;
      if (a > 0) for (let c = 0; c < 3; c++) color[k * 3 + c] = decodeHalf(halves[at + c]);
    }
  }
  return { width: texture.width, height: texture.height, color, depth };
}

/** B1 GiRenderer cost of a scene, or null when GI is off / not yet created. */
export function giCost(renderer, scene) {
  return renderer.worldStates.get(scene)?.gi?.cost ?? null;
}

/** B1 world readiness: the clipmap-domain scene lease is published and every probe of the
 * current epoch has been traced at least once (`pending` = untraced share, 0 when known). */
export async function worldEvidence(renderer, scene) {
  const cost = giCost(renderer, scene);
  if (!cost || !cost.worldReady) return null;
  const pending = cost.epochCycles >= 1 ? 0 : 1;
  const lookup = { composed: pending === 0 ? 1 : 0, pending, unknown: pending };
  return { lookup, prepare: { leaseGeneration: cost.leaseGeneration, leaseDomain: cost.leaseDomain,
    epoch: cost.worldEpoch, cycles: cost.epochCycles, worldUpdates: cost.worldUpdates }, sdf: null };
}

/** Monotonic World-transaction counters used to prove that a scene change really
 * produced World work: published World updates and scene-lease generations. */
export function worldTransactionCounters(renderer, scene) {
  const cost = giCost(renderer, scene);
  return { worldUpdates: cost?.worldUpdates ?? 0, leaseGeneration: cost?.leaseGeneration ?? 0, worldEpoch: cost?.worldEpoch ?? 0 };
}
