import assert from "node:assert/strict";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";

export async function createNativeSurfaceCounterfactual(renderer, scene) {
  const { nativeSurfaceDescriptor } =
    await import("/.local/surface-p0102-2026-11-14/before_native_surface.mjs");
  const owner = renderer.graphics.render_world.runtime(scene).nativeMaterials;
  const snapshot = owner.active,
    device = renderer.device;
  const publication = new GpuNativeMaterialPublication(
    device,
    renderer.graphics.appearance_programs,
    snapshot.sources.map((source, index) => ({
      ...source,
      descriptor: nativeSurfaceDescriptor(source.program, source.descriptor.groups[3], {
        compact: snapshot.publication.bins.length > 1,
        unlit: snapshot.unlit[index],
        reactive: true,
        finalPixel: true,
        physicalSun: !snapshot.unlit[index],
        clouds: snapshot.clouds,
        localLights: snapshot.localLights,
        ambientOcclusion: snapshot.ambientOcclusion,
        reflections: snapshot.reflections,
        surfelGi: snapshot.surfelGiEnabled,
        vsmFilter: snapshot.vsmFilter,
        diagnostic: snapshot.surfaceDiagnostic
      })
    })),
    renderer.graphics.resource_accounting
  );
  await publication.ready;
  publication.commit();
  const surface = new NativeSurface(device, true, renderer.graphics, true);
  await surface.ready;
  const owned = [],
    records = [],
    completions = [];
  const texture = (width, height, format) => {
    const value = device.createTexture({
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT
    });
    owned.push(value);
    return value;
  };
  const output = texture(384, 224, "rgba16float"),
    seed = texture(384, 224, "rgba32float"),
    response = texture(384, 224, "rgba8unorm"),
    identity = texture(384, 224, "rgba32uint");
  const observe = (encoder, source, bytesPerPixel) => {
    const pitch = Math.ceil((source.width * bytesPerPixel) / 256) * 256;
    const read = device.createBuffer({
      size: pitch * source.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    owned.push(read);
    encoder.copyTextureToBuffer({ texture: source }, { buffer: read, bytesPerRow: pitch }, [
      source.width,
      source.height
    ]);
    return { read, pitch, width: source.width, height: source.height, bytesPerPixel };
  };
  return {
    encode(encoder, frame) {
      assert.equal(frame.publication, snapshot.publication, "same immutable material publication");
      surface.prepareFrameNow({
        ...frame,
        publication,
        output,
        reactive: response,
        temporal: { ...frame.temporal, seed, identity }
      });
      const routes = surface.preparedState.routes;
      assert.equal(routes.length, frame.routes.length);
      surface.tiles.encode(encoder);
      surface.encode(encoder);
      for (const [name, actual, expected, bytes] of [
        ["hdr", frame.output, output, 8],
        ["seed", frame.temporal.seed, seed, 16],
        ["response", frame.reactive, response, 4],
        ["identity", frame.temporal.identity, identity, 16]
      ]) {
        records.push({
          name,
          actual: observe(encoder, actual, bytes),
          expected: observe(encoder, expected, bytes)
        });
      }
      surface.commit(new Promise((resolve) => completions.push(resolve)));
    },
    async compare() {
      await device.queue.onSubmittedWorkDone();
      completions.splice(0).forEach((resolve) => resolve());
      const results = [];
      for (const record of records.splice(0)) {
        await record.actual.read.mapAsync(GPUMapMode.READ);
        await record.expected.read.mapAsync(GPUMapMode.READ);
        const actual = new Uint8Array(record.actual.read.getMappedRange()),
          expected = new Uint8Array(record.expected.read.getMappedRange());
        let comparedBytes = 0;
        for (let row = 0; row < record.actual.height; row++) {
          const first = row * record.actual.pitch,
            last = first + record.actual.width * record.actual.bytesPerPixel;
          assert.deepEqual(
            actual.subarray(first, last),
            expected.subarray(first, last),
            `${record.name} exact same-frame row ${row}`
          );
          comparedBytes += last - first;
        }
        record.actual.read.unmap();
        record.expected.read.unmap();
        results.push({ product: record.name, comparedBytes, exact: true });
      }
      return results;
    },
    async destroy() {
      await device.queue.onSubmittedWorkDone();
      completions.splice(0).forEach((resolve) => resolve());
      surface.destroy();
      await publication.retire(device.queue.onSubmittedWorkDone());
      await device.queue.onSubmittedWorkDone();
      owned.forEach((value) => value.destroy());
    }
  };
}
