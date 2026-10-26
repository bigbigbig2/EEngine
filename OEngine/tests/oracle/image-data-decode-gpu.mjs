import assert from "node:assert/strict";
import { prepareImageTextureTask } from "../../.test-dist/assets/codec/ImageTexturePreparation.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";

// Original synthetic RGB stripes, 32x16, eight pixels per stripe. libavif/aom:
// avifenc --lossless --depth 10 --yuv 444 --cicp 1/8/0 --range full --speed 6
// The expected bytes below come from the authored palette, not a browser decoder.
const palette = [[128, 128, 255], [255, 128, 224], [64, 192, 128], [192, 64, 160]];
const fixture = "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAIAAAABAAAAAQcGl4aQAAAAADCgoKAAAADGF2MUOBIEAAAAAAE2NvbHJuY2x4AAEACAAAgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAMW1kYXQSAAoFOBD/7FIyHkQAAMfsSlSgsWH6Ub4D8kPzMbaHeDF+GYukp8JpIQ==";

async function workerDecode(task) {
  const moduleUrl = new URL("../../.test-dist/assets/codec/ImageTexturePreparation.js", import.meta.url).href;
  const script = new Blob([`
    import { prepareImageTextureTask } from ${JSON.stringify(moduleUrl)};
    self.onmessage = async ({ data }) => {
      const result = await prepareImageTextureTask(data);
      self.postMessage(result, result.ok ? [result.image] : []);
    };
  `], { type: "text/javascript" });
  const url = URL.createObjectURL(script);
  const worker = new Worker(url, { type: "module" });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(task, [task.input]);
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

export async function runImageDataDecodeGpu(device) {
  let comparisons = 0;
  let maxError = 0;
  for (const decode of [prepareImageTextureTask, workerDecode]) {
    for (const semantic of ["data-rgb", "moment-xyz", "normal-xy"]) {
      const bytes = Uint8Array.from(atob(fixture), (value) => value.charCodeAt(0));
      const result = await decode({
        version: 4, kind: "image-item", session: "numeric-decode", epoch: 1, task: 1,
        sourceRevision: "0".repeat(64), recipe: "1".repeat(64), baseUrl: location.href,
        item: {
          id: 0, plane: 0, mip: 0, x: 0, y: 0, width: 32, height: 16,
          kind: "image", codec: "avif", bytes: bytes.length, decodedBytes: 32 * 16 * 4,
          sha256: await imageTextureHash(bytes), uri: "palette.avif", offset: null,
          objectBytes: String(bytes.length)
        },
        plane: {
          semantic, mode: "resident", mips: "provided", target: "bc7-rgb",
          addressU: "repeat", addressV: "repeat", alphaScales: [], constants: [null, null, null, 255]
        },
        input: bytes.buffer
      });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.representation, "decoded-image");
      const texture = device.createTexture({
        size: [32, 16], format: "rgba8unorm",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT
      });
      const read = device.createBuffer({
        size: 256 * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      try {
        device.queue.copyExternalImageToTexture(
          { source: result.image, flipY: false },
          { texture, colorSpace: "srgb", premultipliedAlpha: false },
          [32, 16]
        );
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: 256 }, [32, 16]);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const actual = new Uint8Array(read.getMappedRange());
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < 32; x++) {
            for (let channel = 0; channel < 4; channel++) {
              const expected = channel === 3 ? 255 : palette[Math.floor(x / 8)][channel];
              const error = Math.abs(actual[y * 256 + x * 4 + channel] - expected);
              maxError = Math.max(maxError, error);
              comparisons++;
              assert(error <= 1, `${decode.name}/${semantic} (${x},${y}) channel ${channel}: ${error}`);
            }
          }
        }
      } finally {
        result.image.close();
        read.destroy();
        texture.destroy();
      }
    }
  }
  return { comparisons, maxError, tolerance: 1, semantics: 3, contexts: ["window", "dedicated-worker"] };
}
