/** Explicit browser diagnostic. Each sample is one successful production render,
 * copied before the canvas expires. Diagnostic copies have their own submit;
 * none of these readbacks or controls exist in a production frame. */
export async function installFoliageStepper(renderer, canvas, roi = [550, 320, 170, 120]) {
  const original = renderer.render;
  let latest;
  let paused = false;
  renderer.render = function (...args) {
    latest = args;
    if (!paused) return original.apply(this, args);
  };
  while (!latest) await new Promise(requestAnimationFrame);
  paused = true;
  await renderer.device.queue.onSubmittedWorkDone();
  const context = canvas.getContext("webgpu");
  const configuration = context.getConfiguration();
  context.configure({ ...configuration, usage: configuration.usage | GPUTextureUsage.COPY_SRC });
  const [x, y, width, height] = roi;
  const stride = Math.ceil((width * 4) / 256) * 256;
  const buffer = renderer.device.createBuffer({
    label: "Diagnostic/foliage output ROI",
    size: stride * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const step = async (read) => {
    for (;;) {
      const activeConfiguration = context.getConfiguration();
      if (read && (activeConfiguration.usage & GPUTextureUsage.COPY_SRC) === 0) {
        context.configure({
          ...activeConfiguration,
          usage: activeConfiguration.usage | GPUTextureUsage.COPY_SRC
        });
      }
      const before = renderer.frame_count;
      original.apply(renderer, latest);
      if (renderer.frame_count === before) {
        await new Promise(requestAnimationFrame);
        continue;
      }
      if (!read) {
        await renderer.device.queue.onSubmittedWorkDone();
        return null;
      }
      // A renderer resize may reconfigure the canvas during that render. Start
      // the measured sequence only after a subsequent copy-capable frame.
      if ((context.getConfiguration().usage & GPUTextureUsage.COPY_SRC) === 0) {
        await renderer.device.queue.onSubmittedWorkDone();
        continue;
      }
      const encoder = renderer.device.createCommandEncoder({ label: "Diagnostic/foliage copy" });
      encoder.copyTextureToBuffer(
        { texture: context.getCurrentTexture(), origin: [x, y, 0] },
        { buffer, bytesPerRow: stride },
        [width, height]
      );
      renderer.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const source = new Uint8Array(buffer.getMappedRange());
      const pixels = new Uint8Array(width * height * 4);
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          const from = row * stride + col * 4;
          const to = (row * width + col) * 4;
          const bgra = configuration.format.startsWith("bgra");
          pixels[to] = source[from + (bgra ? 2 : 0)];
          pixels[to + 1] = source[from + 1];
          pixels[to + 2] = source[from + (bgra ? 0 : 2)];
          pixels[to + 3] = source[from + 3];
        }
      }
      buffer.unmap();
      return pixels;
    }
  };
  return {
    roi,
    async settle(count) {
      for (let i = 0; i < count; i++) await step(false);
    },
    async sequence(count) {
      const frames = [];
      for (let i = 0; i < count; i++) frames.push(Array.from(await step(true)));
      return {
        frames,
        roi,
        first: renderer.frame_count - count + 1,
        last: renderer.frame_count,
        resolution: renderer.resolutionEvidence(),
        method: "exact successful-frame GPU canvas copy"
      };
    },
    async leafCoverage(leafSlot = 6, count = 32) {
      const state = renderer._defaultViewState;
      const identity = state.seed;
      const width = renderer.resolutionEvidence().internal[0];
      const height = renderer.resolutionEvidence().internal[1];
      const rowBytes = Math.ceil((width * 16) / 256) * 256;
      const read = renderer.device.createBuffer({
        size: rowBytes * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const samples = [];
      try {
        for (let frame = 0; frame < count; frame++) {
          await step(false);
          // Seed identities are already COPY_SRC and rotate only on commit.
          const allocation = identity.active;
          const source = allocation.identities[identity.readIndex];
          const encoder = renderer.device.createCommandEncoder();
          encoder.copyTextureToBuffer({ texture: source }, { buffer: read, bytesPerRow: rowBytes }, [
            width,
            height
          ]);
          renderer.device.queue.submit([encoder.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          const words = new Uint32Array(read.getMappedRange());
          let leaves = 0;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              leaves += words[(y * rowBytes) / 4 + x * 4 + 3] === leafSlot + 1;
            }
          }
          read.unmap();
          samples.push(leaves);
        }
      } finally {
        read.destroy();
      }
      return {
        samples,
        mean: samples.reduce((a, b) => a + b, 0) / samples.length,
        minimum: Math.min(...samples),
        maximum: Math.max(...samples),
        width,
        height,
        leafSlot
      };
    },
    async costs(count = 24) {
      if (!renderer.device.features.has("timestamp-query")) return { unsupported: true };
      const device = renderer.device;
      const query = device.createQuerySet({ type: "timestamp", count: 2 });
      const resolved = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      });
      const read = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const create = device.createCommandEncoder;
      let observed = 0;
      const samples = [];
      device.createCommandEncoder = function (...args) {
        const encoder = create.apply(this, args);
        const beginCompute = encoder.beginComputePass;
        const beginRender = encoder.beginRenderPass;
        const finish = encoder.finish;
        const wrap = (original) =>
          function (descriptor = {}) {
            const first = observed++ === 0;
            const pass = original.call(
              this,
              first
                ? { ...descriptor, timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 } }
                : descriptor
            );
            // WebGPU has no command-encoder writeTimestamp. Record the end on a
            // final empty compute pass rather than altering any production pass.
            return pass;
          };
        encoder.beginComputePass = wrap(beginCompute);
        encoder.beginRenderPass = wrap(beginRender);
        encoder.finish = function (...values) {
          if (observed) {
            const end = beginCompute.call(this, {
              timestampWrites: { querySet: query, endOfPassWriteIndex: 1 }
            });
            end.end();
            this.resolveQuerySet(query, 0, 2, resolved, 0);
            this.copyBufferToBuffer(resolved, 0, read, 0, 16);
          }
          return finish.apply(this, values);
        };
        return encoder;
      };
      try {
        for (let i = 0; i < count; i++) {
          observed = 0;
          await step(false);
          await read.mapAsync(GPUMapMode.READ);
          const values = new BigUint64Array(read.getMappedRange());
          samples.push(Number(values[1] - values[0]) / 1e6);
          read.unmap();
        }
      } finally {
        device.createCommandEncoder = create;
        query.destroy();
        resolved.destroy();
        read.destroy();
      }
      const sorted = [...samples].sort((a, b) => a - b);
      return {
        samples,
        p50: sorted[Math.floor(sorted.length * 0.5)],
        p95: sorted[Math.floor(sorted.length * 0.95)]
      };
    },
    async png() {
      const pixels = await step(true);
      const target = document.createElement("canvas");
      target.width = width;
      target.height = height;
      target.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
      return target.toDataURL("image/png").split(",")[1];
    },
    async dispose() {
      renderer.render = original;
      await renderer.device.queue.onSubmittedWorkDone();
      buffer.destroy();
    }
  };
}
