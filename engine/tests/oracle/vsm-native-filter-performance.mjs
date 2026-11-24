import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import { VSM_FILTER_MODES } from "../../.test-dist/gpu/GpuVsmFilterAbi.js";
import { VSM_CONTROL_WORD } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    samplesMs: values
  };
};

/** Replays the actual production scene publication, winner, geometry, VSM
 * atlas/descriptors and lighting in NativeSurface. No reduced shading kernel. */
export async function compareNativeVsmFilters(device, frame, sources, registry) {
  const surface = new NativeSurface(device, true, undefined, true);
  await surface.ready;
  const publications = [];
  const committed = new Set();
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  });
  const ticks = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pitch = Math.ceil((frame.width * 8) / 256) * 256;
  const image = device.createBuffer({
    size: pitch * frame.height,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const modeBuffer = frame.lightingEntries.find((entry) => entry.binding === 8).resource.buffer;
  const result = [];
  try {
    for (const mode of ["point", "stable-pcf", "soft-pcss"]) {
      device.queue.writeBuffer(
        modeBuffer,
        (VSM_CONTROL_WORD + 2) * 4,
        new Uint32Array([VSM_FILTER_MODES[mode]])
      );
      const variants = [],
        compileMs = [];
      for (const specialized of [false, true]) {
        const start = performance.now();
        const inputs = sources.map((source) => ({
          ...source,
          descriptor: {
            ...source.descriptor,
            source: source.descriptor.source.replace(
              vsmSamplingWgsl(true, "stable-pcf"),
              vsmSamplingWgsl(true, specialized ? mode : undefined)
            )
          }
        }));
        const publication = new GpuNativeMaterialPublication(device, registry, inputs);
        publications.push(publication);
        await publication.ready;
        publication.commit();
        committed.add(publication);
        variants.push(publication);
        compileMs.push(performance.now() - start);
      }
      const samples = [[], []];
      let expected = null,
        maxDifference = 0;
      for (let cycle = 0; cycle < 7; cycle++)
        for (const variant of [0, 1, 1, 0]) {
          const publication = variants[variant];
          // Descriptor replacement preserves program/bin ordering and resource profile.
          check(publication.bins.length === frame.routes.length, "Filter changed execution bins");
          const replay = {
            ...frame,
            publication,
            routes: frame.routes.map((route, index) => ({ ...route, ...publication.bins[index] }))
          };
          await surface.prepareFrame(replay);
          const encoder = device.createCommandEncoder();
          const begin = encoder.beginComputePass.bind(encoder);
          encoder.beginComputePass = (descriptor) =>
            begin(
              descriptor?.label === "NativeSurface/native winner shading"
                ? {
                    ...descriptor,
                    timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
                  }
                : descriptor
            );
          surface.encode(encoder);
          encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
          encoder.copyBufferToBuffer(resolve, 0, ticks, 0, 16);
          if (cycle === 0)
            encoder.copyTextureToBuffer({ texture: surface.hdr }, { buffer: image, bytesPerRow: pitch }, [
              frame.width,
              frame.height
            ]);
          device.queue.submit([encoder.finish()]);
          const done = device.queue.onSubmittedWorkDone();
          surface.commit(done);
          await ticks.mapAsync(GPUMapMode.READ);
          const times = new BigUint64Array(ticks.getMappedRange());
          const duration = Number(times[1] - times[0]) / 1e6;
          ticks.unmap();
          if (cycle > 1) samples[variant].push(duration);
          if (cycle === 0) {
            await image.mapAsync(GPUMapMode.READ);
            const pixels = new Uint8Array(image.getMappedRange()).slice();
            image.unmap();
            if (variant === 0) expected = pixels;
            else
              for (let i = 0; i < pixels.length; i++)
                maxDifference = Math.max(maxDifference, Math.abs(pixels[i] - expected[i]));
          }
        }
      check(maxDifference === 0, `${mode} changed actual HDR bytes: ${maxDifference}`);
      const dynamic = summarize(samples[0]),
        specialized = summarize(samples[1]);
      result.push({
        mode,
        dynamic,
        specialized,
        speedup: dynamic.p50Ms / specialized.p50Ms,
        maxDifference,
        compileMs,
        programs: variants.map((pub) => new Set(pub.bins.map((bin) => bin.programIndex)).size)
      });
    }
    return {
      width: frame.width,
      height: frame.height,
      result,
      scope:
        "Full production NativeSurface replay from actual Renderer providers, exact HDR, interleaved ABBA GPU timestamps; no full-frame FPS claim"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    surface.destroy();
    await Promise.all(
      publications.map((pub) => (committed.has(pub) ? pub.retire(Promise.resolve()) : pub.abort()))
    );
    querySet.destroy();
    resolve.destroy();
    ticks.destroy();
    image.destroy();
  }
}
