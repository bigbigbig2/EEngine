import { decodeFloat16 } from "../../../engine/src/core/Float16.ts";
import { mat4TransformPoint } from "../../../engine/src/core/math/Mat4.ts";
import { GPU_VISIBILITY_KEY_EMPTY, GPU_VISIBILITY_KEY_DESCRIPTOR_MASK,
  GPU_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE } from "../../../engine/src/gpu/GpuVisibilityKeyAbi.ts";

export async function captureSpecimen(renderer, submit, roiPixels, factor, aligned = false, receivers) {
  const device = renderer.device;
  const surface = renderer._defaultViewState.surface;
  const prepare = surface.prepareFrameNow;
  const encode = surface.encode;
  let frame, captures;
  surface.prepareFrameNow = function (input) {
    frame = input;
    return prepare.call(this, input);
  };
  surface.encode = function (encoder) {
    encode.call(this, encoder);
    if (!frame?.output || frame.output.format !== "rgba16float" || frame.visibility.format !== "rg32uint" ||
        frame.depth.format !== "depth32float") throw new Error("Unexpected HDR, visibility or depth product for V0");
    const extent = roiPixels * factor;
    const origin = { x: (frame.width - extent) / 2, y: (frame.height - extent) / 2 };
    const sources = [
      { texture: frame.output, pixelBytes: 8, width: extent, height: extent, origin },
      { texture: frame.visibility, pixelBytes: 8, width: extent, height: extent, origin },
      { texture: frame.depth, pixelBytes: 4, width: frame.width, height: frame.height, aspect: "depth-only" }
    ];
    if (receivers) {
      if (frame.directional?.format !== "rgba16float") throw new Error("Missing production VSM receiver product");
      sources.push({ texture: frame.directional, pixelBytes: 8, width: extent, height: extent, origin });
    }
    if (captures) throw new Error("V0 expected one captured Surface pass per frame");
    captures = [];
    for (const source of sources) {
      const row = Math.ceil(source.width * source.pixelBytes / 256) * 256;
      const buffer = device.createBuffer({ size: row * source.height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      captures.push({ buffer, row });
      encoder.copyTextureToBuffer({ texture: source.texture, origin: source.origin, aspect: source.aspect },
        { buffer, bytesPerRow: row }, [source.width, source.height]);
    }
  };
  try {
    const submission = await submit();
    if (!captures || !frame) throw new Error("Production frame submitted without a specimen capture");
    if (receivers?.kind === "motion") {
      const owner = renderer._defaultViewState.nativeTaa;
      const texture = owner.histories.color[owner.readIndex];
      if (texture.format !== "rgba16float" || texture.width !== frame.width || texture.height !== frame.height) {
        throw new Error("Unexpected committed native TAA product");
      }
      const row = Math.ceil(roiPixels * 8 / 256) * 256;
      const buffer = device.createBuffer({ size: row * roiPixels, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      captures.push({ buffer, row });
      const encoder = device.createCommandEncoder({ label: "V0 motion diagnostic readback" });
      encoder.copyTextureToBuffer({ texture, origin: { x: (frame.width - roiPixels) / 2, y: (frame.height - roiPixels) / 2 } },
        { buffer, bytesPerRow: row }, [roiPixels, roiPixels]);
      device.queue.submit([encoder.finish()]);
    }
    await Promise.all(captures.map(({ buffer }) => buffer.mapAsync(GPUMapMode.READ)));
    const [hdr, winner, depth, directional, taa] = captures.map(({ buffer, row }) => ({ bytes: new DataView(buffer.getMappedRange()), row }));
    const channels = taa ? 7 : receivers ? 6 : 3;
    const records = new Float32Array(roiPixels * roiPixels * channels);
    const extent = roiPixels * factor;
    const offsetX = (frame.width - extent) / 2;
    const offsetY = (frame.height - extent) / 2;
    let missingWinner = 0;
    let missingDepth = 0;
    let invalidKey = 0;
    let occupied = 0;
    let nonfinite = 0;
    let border = 0;
    const inverse = receivers && renderer.views.peek(renderer.defaultView).camera.view_projection_matrix_inverse;
    const clip = { x: 0, y: 0, z: 0 };
    const world = { x: 0, y: 0, z: 0 };
    const stride = aligned ? 2 : 1;
    const weight = (stride / factor) ** 2;
    for (let y = stride - 1; y < extent; y += stride) {
      for (let x = stride - 1; x < extent; x += stride) {
        const pixel = (Math.floor(y / factor) * roiPixels + Math.floor(x / factor)) * channels;
        if (taa) {
          const offset = y * taa.row + x * 8;
          const finalLuma = decodeFloat16(taa.bytes.getUint16(offset, true)) * .2126 +
            decodeFloat16(taa.bytes.getUint16(offset + 2, true)) * .7152 + decodeFloat16(taa.bytes.getUint16(offset + 4, true)) * .0722;
          if (!Number.isFinite(finalLuma)) nonfinite++;
          records[pixel + 6] = finalLuma;
        }
        const keyOffset = y * winner.row + x * 8;
        const first = winner.bytes.getUint32(keyOffset, true);
        const second = winner.bytes.getUint32(keyOffset + 4, true);
        const reverseDepth = depth.bytes.getFloat32((y + offsetY) * depth.row + (x + offsetX) * 4, true);
        if (!Number.isFinite(reverseDepth)) nonfinite++;
        if (first === GPU_VISIBILITY_KEY_EMPTY && second === GPU_VISIBILITY_KEY_EMPTY) {
          if (reverseDepth > 0) missingWinner++;
          continue;
        }
        const descriptor = second & GPU_VISIBILITY_KEY_DESCRIPTOR_MASK;
        if (first === GPU_VISIBILITY_KEY_EMPTY || descriptor === 0 || descriptor === GPU_VISIBILITY_KEY_DESCRIPTOR_MASK ||
            (second >>> 24) > GPU_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE) invalidKey++;
        if (reverseDepth <= 0) missingDepth++;
        if (x === stride - 1 || x === extent - 1 || y === stride - 1 || y === extent - 1) border++;
        occupied++;
        const at = y * hdr.row + x * 8;
        const r = decodeFloat16(hdr.bytes.getUint16(at, true));
        const g = decodeFloat16(hdr.bytes.getUint16(at + 2, true));
        const b = decodeFloat16(hdr.bytes.getUint16(at + 4, true));
        if (![r, g, b].every(Number.isFinite)) nonfinite++;
        records[pixel] += weight;
        records[pixel + 1] += (r * .2126 + g * .7152 + b * .0722) * weight;
        records[pixel + 2] = Math.max(records[pixel + 2], reverseDepth);
        if (receivers) {
          clip.x = 2 * (x + offsetX + .5) / frame.width - 1;
          clip.y = 1 - 2 * (y + offsetY + .5) / frame.height;
          clip.z = reverseDepth;
          mat4TransformPoint(world, inverse, clip);
          const onGround = Math.abs(world.y - receivers.ground) < .005;
          const onWall = receivers.wall !== null && Math.abs(world.z - receivers.wall) < .005;
          if (onGround || onWall) {
            const visibility = decodeFloat16(directional.bytes.getUint16(y * directional.row + x * 8 + 6, true));
            if (!Number.isFinite(visibility) || visibility < 0 || visibility > 1) nonfinite++;
            records[pixel + (onGround ? 3 : 4)] += weight;
            records[pixel + 5] += visibility * weight;
          }
        }
      }
    }
    return { ...submission, missingWinner, missingDepth, invalidKey, occupied, nonfinite, border, records, channels };
  } finally {
    surface.prepareFrameNow = prepare;
    surface.encode = encode;
    for (const { buffer } of captures ?? []) buffer.destroy();
  }
}

export function createSpecimenSummary(sampleCount) {
  let records, channels;
  const frames = [];
  const totals = { missingWinner: 0, missingDepth: 0, invalidKey: 0, occupied: 0, nonfinite: 0, border: 0 };
  return {
    add({ records: sampled, ...frame }) {
      records ??= new Float32Array(sampled.length);
      channels ??= frame.channels;
      if (channels !== frame.channels || records.length !== sampled.length || frames.length >= sampleCount) {
        throw new Error("Unexpected specimen capture layout or sample count");
      }
      frames.push(frame);
      for (const key of Object.keys(totals)) totals[key] += frame[key];
      for (let index = 0; index < records.length; index++) {
        records[index] = index % channels === 2 ? Math.max(records[index], sampled[index]) :
          records[index] + sampled[index] / sampleCount;
      }
    },
    async finish() {
      if (frames.length !== sampleCount) throw new Error("Incomplete specimen capture");
      const compressed = new Uint8Array(await new Response(
        new Blob([records]).stream().pipeThrough(new CompressionStream("gzip"))
      ).arrayBuffer());
      const encoded = [];
      for (let at = 0; at < compressed.length; at += 16384) {
        encoded.push(String.fromCharCode(...compressed.subarray(at, at + 16384)));
      }
      return { ...totals, frames, records: btoa(encoded.join("")) };
    }
  };
}
