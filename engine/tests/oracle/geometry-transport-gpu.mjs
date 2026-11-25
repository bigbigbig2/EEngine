import assert from "node:assert/strict";
import { openOegPackV7 as openOegPackV6 } from "../../.test-dist/assets/OegPackV7.js";
import { HttpRangeReadablePackV6 } from "../../.test-dist/assets/OegPackRange.js";
import { descriptorFromOegPack } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { releasePreparedPage } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";

async function copyBits(device, bytes) {
  const size = bytes.byteLength;
  const input = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    device.queue.writeBuffer(input, 0, bytes);
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> destination: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < arrayLength(&source)) { destination[id.x] = source[id.x]; }
}`
        })
      }
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input } },
          { binding: 1, resource: { buffer: output } }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(size / 4 / 64));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    assert.deepEqual(new Uint8Array(read.getMappedRange()), new Uint8Array(bytes));
    read.unmap();
  } finally {
    input.destroy();
    output.destroy();
    read.destroy();
  }
}

export async function runGeometryTransportGpu(device) {
  const base = new URL("/.local/validation/geometry-transport/", location.href);
  const fixture = await (await fetch(new URL("fixture.json", base))).json();
  const url = new URL("geometry.oegpack", base).href;
  const pack = await openOegPackV6(new HttpRangeReadablePackV6(url));
  assert.equal(pack.header.productId, fixture.productId);
  const descriptor = descriptorFromOegPack(pack),
    preparation = new CookedAssetPreparation({ maxWorkers: 1 });
  const baselineUrl = new URL("baseline.oegpack", base).href;
  const baseline = await openOegPackV6(new HttpRangeReadablePackV6(baselineUrl));
  assert.equal(baseline.header.productId, pack.header.productId);
  const registration = {
    descriptor,
    pages: pack.pages,
    groups: pack.groups,
    formats: pack.vertexFormats,
    url,
    init: {},
    verifyPageSha256: true
  };
  const timings = [],
    id = fixture.pageId;
  try {
    for (const mode of ["cold", "baseline-warm", "warm", "baseline-warm-2", "reload"]) {
      const session = preparation.openSession(),
        start = performance.now();
      try {
        const cancel = new AbortController();
        cancel.abort(new Error("oracle cancelled"));
        let cancelled = false;
        try {
          await preparation.readGeometry(session, registration, [id], cancel.signal);
        } catch (error) {
          assert.equal(error.message, "oracle cancelled");
          cancelled = true;
        }
        assert.equal(cancelled, true, "cancelled read must reject");
        const selected = mode.startsWith("baseline")
          ? {
              ...registration,
              pages: baseline.pages,
              url: baselineUrl
            }
          : registration;
        const before = preparation.evidence();
        const [page] = await preparation.readGeometry(session, selected, [id]);
        const after = preparation.evidence();
        timings.push({
          mode,
          wallMs: performance.now() - start,
          bytes: page.bytes.byteLength,
          ioMs: after.ioMs - before.ioMs,
          workerBusyMs: after.busyMs - before.busyMs,
          encodedBytes: after.encodedBytes - before.encodedBytes
        });
        try {
          await copyBits(device, page.bytes);
          await copyBits(device, page.queryBytes);
        } finally {
          releasePreparedPage(page);
        }
      } finally {
        preparation.closeSession(session);
      }
    }
    // Decoder lifetime belongs to CPU preparation; a destroyed GPU device
    // cannot poison the recovered bytes or a subsequent device upload.
    const adapter = await navigator.gpu.requestAdapter();
    const lostDevice = await adapter.requestDevice();
    lostDevice.destroy();
    await lostDevice.lost;
    const replacementAdapter = await navigator.gpu.requestAdapter();
    const replacement = await replacementAdapter.requestDevice();
    const session = preparation.openSession();
    try {
      const [page] = await preparation.readGeometry(session, registration, [id]);
      try {
        await copyBits(replacement, page.bytes);
      } finally {
        releasePreparedPage(page);
      }
    } finally {
      preparation.closeSession(session);
      replacement.destroy();
    }
    assert.equal(preparation.evidence().credit.used.total, 0);
    return {
      fixture,
      timings,
      lifecycle: "cancel/cold/warm/session reload/device destroy/replacement upload",
      preparation: preparation.evidence()
    };
  } finally {
    preparation.dispose();
  }
}
