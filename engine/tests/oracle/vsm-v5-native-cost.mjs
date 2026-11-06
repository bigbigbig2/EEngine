import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";

// Test-only counterfactual: the same complete material program, frame and
// resources, replacing only the shadow visibility call. No production profile.
export async function nativeShadowCost(device, frame, sources, registry) {
  if (!device.features.has("timestamp-query")) throw new Error("Native cost requires timestamp-query");
  let replacements = 0;
  const inputs = sources.map((source) => {
    const original = source.descriptor.source;
    const changed = original
      .replace(
        "sun_visibility = vsm_reconstruct_visibility(pixel, resolved_position, face, work.instance_slot);",
        "sun_visibility = 1.0;"
      )
      .replace(
        "sun_visibility = vsm_sample_directional(resolved_position, face, incident, pixel);",
        "sun_visibility = 1.0;"
      );
    if (changed !== original) replacements++;
    return { ...source, descriptor: { ...source.descriptor, source: changed } };
  });
  if (replacements === 0) throw new Error("Native cost slice did not replace any shadow call");
  const surface = new NativeSurface(device, true, undefined, true);
  await surface.ready;
  const neutral = new GpuNativeMaterialPublication(
    device,
    registry,
    inputs
  );
  await neutral.ready;
  neutral.commit();
  const queries = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const samples = [[], []];
  const pairedIncrementMs = [];
  try {
    for (let cycle = 0; cycle < 10; cycle++) {
      const pair = [[], []];
      for (const variant of [0, 1, 1, 0]) {
        const publication = variant === 0 ? frame.publication : neutral;
        if (publication.bins.length !== frame.routes.length) throw new Error("Cost slice changed bin count");
        await surface.prepareFrame({
          ...frame,
          output: undefined,
          publication,
          routes: frame.routes.map((route, index) => ({ ...route, ...publication.bins[index] }))
        });
        const encoder = device.createCommandEncoder();
        const begin = encoder.beginComputePass.bind(encoder);
        encoder.beginComputePass = (descriptor) =>
          begin(
            descriptor?.label === "NativeSurface/native winner shading"
              ? {
                  ...descriptor,
                  timestampWrites: { querySet: queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
                }
              : descriptor
          );
        surface.encode(encoder);
        encoder.resolveQuerySet(queries, 0, 2, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, read, 0, 16);
        device.queue.submit([encoder.finish()]);
        surface.commit(device.queue.onSubmittedWorkDone());
        await read.mapAsync(GPUMapMode.READ);
        const ticks = new BigUint64Array(read.getMappedRange());
        const duration = Number(ticks[1] - ticks[0]) / 1e6;
        pair[variant].push(duration);
        if (cycle >= 2) samples[variant].push(duration);
        read.unmap();
      }
      if (cycle >= 2) pairedIncrementMs.push((pair[0][0] + pair[0][1] - pair[1][0] - pair[1][1]) * 0.5);
    }
    const median = (a) => [...a].sort((a, b) => a - b)[Math.floor(a.length / 2)];
    const actualMs = median(samples[0]),
      neutralMs = median(samples[1]);
    return {
      actualMs,
      neutralMs,
      incrementMs: actualMs - neutralMs,
      pairedIncrementP50Ms: median(pairedIncrementMs),
      pairedIncrementMs,
      samples,
      scope:
        "Same captured complete NativeSurface frame, interleaved actual/neutral/neutral/actual; differential includes compiler/register effects, no FPS inference"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    surface.destroy();
    await neutral.retire(Promise.resolve());
    queries.destroy();
    resolve.destroy();
    read.destroy();
  }
}
