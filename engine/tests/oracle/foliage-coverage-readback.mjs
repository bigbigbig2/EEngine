/** Diagnostic only: read the actual production R8 allocation after tree activation.
 * No readback changes rendering, visibility, residency or frame admission. */
export async function readFoliageCoverage(renderer, expected) {
  const device = renderer.device;
  const residency = renderer.graphics.texture_residency_if_created;
  const candidates = [...residency.entries.values()].filter(entry =>
    entry.product.source.directory.coverageProfile !== undefined);
  if (candidates.length !== 1) throw new Error("Expected exactly one published foliage coverage source");
  const entry = candidates[0];
  const allocation = entry.planes.find(plane => plane.layout.format === "r8unorm");
  if (!allocation?.segment.texture || entry.product.identity !== expected.identity) {
    throw new Error("GPU foliage source differs from the independently inspected cooked product");
  }
  const texture = allocation.segment.texture;
  const levels = [];
  let bytes = 0;
  for (let level = 0; level < texture.mipLevelCount; level++) {
    const width = Math.max(1, texture.width >> level), height = Math.max(1, texture.height >> level);
    const stride = Math.ceil(width / 256) * 256;
    levels.push({ level, width, height, stride, offset: bytes });
    bytes += stride * height;
  }
  if (bytes > 128 * 1024 ** 2 || levels.length !== expected.mips.length) {
    throw new Error("Coverage readback exceeds its bounded complete mip domain");
  }
  device.pushErrorScope("validation");
  const output = device.createBuffer({ label: "Foliage oracle/R8 readback", size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  let mapped = false;
  try {
    const encoder = device.createCommandEncoder({ label: "Foliage oracle/copy published alpha" });
    for (const mip of levels) {
      encoder.copyTextureToBuffer({ texture, mipLevel: mip.level, origin: [0, 0, allocation.layer] },
        { buffer: output, offset: mip.offset, bytesPerRow: mip.stride, rowsPerImage: mip.height },
        [mip.width, mip.height, 1]);
    }
    device.queue.submit([encoder.finish()]);
    const error = await device.popErrorScope();
    if (error) throw new Error(error.message);
    await output.mapAsync(GPUMapMode.READ);
    mapped = true;
    const data = new Uint8Array(output.getMappedRange());
    const reports = [];
    for (const mip of levels) {
      const pixels = new Uint8Array(mip.width * mip.height);
      for (let y = 0; y < mip.height; y++) {
        pixels.set(data.subarray(mip.offset + y * mip.stride, mip.offset + y * mip.stride + mip.width), y * mip.width);
      }
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pixels));
      const sha256 = [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
      const reference = expected.mips[mip.level];
      if (reference.width !== mip.width || reference.height !== mip.height || reference.sha256 !== sha256) {
        throw new Error(`Published foliage R8 mip ${mip.level} differs from its canonical derived bytes`);
      }
      reports.push({ level: mip.level, width: mip.width, height: mip.height, sha256 });
    }
    return { identity: entry.product.identity, profile: entry.product.source.directory.coverageProfile,
      mipCount: levels.length, readbackBytes: bytes, mips: reports };
  } finally {
    if (mapped) output.unmap();
    output.destroy();
  }
}
