import assert from "node:assert/strict";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

export async function createNativeSurfaceCounterfactual(renderer, scene) {
  const { nativeSurfaceDescriptor } = await import("./reference/native-surface-inline.mjs");
  const snapshot = renderer.graphics.render_world.runtime(scene).nativeMaterials.active;
  const device = renderer.device;
  const publication = new GpuNativeMaterialPublication(device, renderer.graphics.appearance_programs,
    snapshot.sources.map((source, index) => {
      const descriptor = nativeSurfaceDescriptor(source.program, source.descriptor.groups[3], {
        compact: snapshot.publication.bins.length > 1,
        unlit: snapshot.unlit[index], reactive: true, finalPixel: true,
        physicalSun: !snapshot.unlit[index], clouds: snapshot.clouds,
        localLights: snapshot.localLights, ambientOcclusion: snapshot.ambientOcclusion,
        reflections: snapshot.reflections, globalIllumination: snapshot.giEnabled,
        vsmFilter: snapshot.vsmFilter, diagnostic: snapshot.surfaceDiagnostic
      });
      descriptor.groups[0].push({ binding: 3, visibility: 4, buffer: { type: "uniform" } });
      descriptor.source = descriptor.source
        .replace("temporal: NativeTemporalSeedView,", "")
        .replace("fn seed_view() -> NativeTemporalSeedView { return settings.temporal; }",
          "@group(0) @binding(3) var<uniform> temporal_view: NativeTemporalSeedView;\nfn seed_view() -> NativeTemporalSeedView { return temporal_view; }");
      if (!snapshot.unlit[index]) {
        descriptor.groups[1].push(
          { binding: 14, visibility: 4, texture: { sampleType: "float" } },
          { binding: 20, visibility: 4, sampler: { type: "filtering" } }
        );
      }
      return { ...source, descriptor };
    }), renderer.graphics.resource_accounting);
  await publication.ready;
  publication.commit();
  const shadowPrograms = new Map();
  for (const bin of publication.bins) {
    if (shadowPrograms.has(bin.programIndex)) continue;
    const descriptor = structuredClone(publication.descriptor(bin.programIndex));
    if (!descriptor.source.includes("var sun_response: DirectPhysicalResponse")) continue;
    descriptor.groups[0].push({ binding: 10, visibility: 4, storageTexture: { format: "r32float", access: "write-only" } });
    descriptor.source = descriptor.source.replace("@group(0) @binding(7)",
      "@group(0) @binding(10) var reference_shadow: texture_storage_2d<r32float, write>;\n@group(0) @binding(7)")
      .replace("let contribution = eengine_linear_rec709_to_rec2020(color)",
        "textureStore(reference_shadow, vec2i(pixel), vec4f(sun_visibility));\n  let contribution = eengine_linear_rec709_to_rec2020(color)");
    const lease = renderer.graphics.appearance_programs.acquire(descriptor);
    shadowPrograms.set(bin.programIndex, { lease, program: await lease.ready, descriptor });
  }
  const surface = new NativeSurface(device, true, renderer.graphics, true);
  await surface.ready;
  const owned = [], records = [], completions = [];
  const texture = format => {
    const value = device.createTexture({ size: [384, 224], format,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    owned.push(value);
    return value;
  };
  const output = texture("rgba16float"), seed = texture("rg32uint"),
    response = texture("rgba8unorm"), identity = texture("rgba32uint"),
    referenceShadow = texture("r32float");
  const observe = (encoder, source, bytesPerPixel) => {
    const pitch = Math.ceil(source.width * bytesPerPixel / 256) * 256;
    const read = device.createBuffer({ size: pitch * source.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    owned.push(read);
    encoder.copyTextureToBuffer({ texture: source }, { buffer: read, bytesPerRow: pitch }, [source.width, source.height]);
    return { read, pitch, width: source.width, height: source.height, bytesPerPixel };
  };
  return {
    encode(encoder, frame) {
      assert.equal(frame.publication, snapshot.publication, "same immutable material publication");
      device.queue.writeTexture({ texture: referenceShadow }, new Float32Array(384 * 224).fill(-1),
        { bytesPerRow: 384 * 4 }, [384, 224]);
      surface.prepareFrameNow({ ...frame, publication, output, reactive: response,
        temporal: { ...frame.temporal, seed, identity } });
      const routes = surface.preparedState.routes;
      assert.equal(routes.length, frame.routes.length);
      for (const [index, route] of routes.entries()) {
        const shadow = shadowPrograms.get(frame.routes[index].programIndex);
        if (!shadow) continue;
        const descriptor = shadow.descriptor;
        route.pipeline = shadow.program.pipeline;
        const entries = [
          { binding: 0, resource: { buffer: surface.preparedState.settings } },
          { binding: 1, resource: { buffer: frame.geometry.completion } },
          { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
          { binding: 3, resource: { buffer: frame.temporal.viewBuffer } },
          { binding: 4, resource: { buffer: frame.geometry.instances } },
          { binding: 5, resource: frame.visibility.createView() },
          { binding: 6, resource: seed.createView() }, { binding: 7, resource: output.createView() },
          { binding: 8, resource: response.createView() }, { binding: 9, resource: identity.createView() },
          { binding: 10, resource: referenceShadow.createView() },
          ...frame.geometry.banks.map((buffer, bank) => ({ binding: 11 + bank, resource: { buffer } }))
        ];
        const bind = (group, candidates) => device.createBindGroup({ layout: shadow.program.layouts[group],
          entries: candidates.filter(entry => descriptor.groups[group].some(expected => expected.binding === entry.binding)) });
        route.groups[0] = bind(0, entries);
        route.groups[1] = bind(1, [...frame.lightingEntries.filter(entry => entry.binding !== 4),
          { binding: 4, resource: { buffer: surface.preparedState.shadingView } }]);
        route.groups[2] = bind(2, [
          { binding: 0, resource: { buffer: publication.data } },
          { binding: 2, resource: { buffer: surface.tiles.bins.queue } },
          { binding: 3, resource: { buffer: route.constants } },
          { binding: 4, resource: { buffer: route.inputs } }
        ]);
        route.groups[3] = device.createBindGroup({ layout: shadow.program.layouts[3], entries: frame.routes[index].materialEntries });
      }
      surface.tiles.encode(encoder);
      surface.encode(encoder);
      if (frame.directional) {
        records.push({ name: "f16-shadow", actual: observe(encoder, frame.directional, 8), expected: observe(encoder, referenceShadow, 4) });
      }
      for (const [name, actual, expected, bytes] of [
        ["hdr", frame.output, output, 8], ["seed", frame.temporal.seed, seed, 8],
        ["response", frame.reactive, response, 4], ["identity", frame.temporal.identity, identity, 16]
      ]) records.push({ name, actual: observe(encoder, actual, bytes), expected: observe(encoder, expected, bytes) });
      surface.commit(new Promise(resolve => completions.push(resolve)));
    },
    async compare() {
      await device.queue.onSubmittedWorkDone();
      completions.splice(0).forEach(resolve => resolve());
      const results = [];
      for (const record of records.splice(0)) {
        await record.actual.read.mapAsync(GPUMapMode.READ);
        await record.expected.read.mapAsync(GPUMapMode.READ);
        const actual = new Uint8Array(record.actual.read.getMappedRange()),
          expected = new Uint8Array(record.expected.read.getMappedRange());
        if (record.name === "f16-shadow") {
          let pixels = 0;
          const actualView = new DataView(actual.buffer), expectedView = new DataView(expected.buffer);
          for (let row = 0; row < record.actual.height; row++) {
            for (let column = 0; column < record.actual.width; column++) {
              const reference = expectedView.getFloat32(row * record.expected.pitch + column * 4, true);
              if (reference < 0) continue;
              const actualShadow = decodeFloat16(actualView.getUint16(row * record.actual.pitch + column * 8 + 6, true));
              assert.ok(Math.abs(actualShadow - reference) <= 1e-3, `F16 shadow ${column},${row}: ${actualShadow} vs ${reference}`);
              pixels++;
            }
          }
          assert.ok(pixels > 0);
          results.push({ product: "f16-shadow", pixels, exact: true });
        } else if (record.name === "hdr") {
          let comparedBytes = 0;
          const actualView = new DataView(actual.buffer), expectedView = new DataView(expected.buffer);
          for (let row = 0; row < record.actual.height; row++) {
            const first = row * record.actual.pitch;
            for (let column = 0; column < record.actual.width; column++) {
              for (let channel = 0; channel < 4; channel++) {
                const offset = first + column * 8 + channel * 2;
                const a = decodeFloat16(actualView.getUint16(offset, true));
                const e = decodeFloat16(expectedView.getUint16(offset, true));
                assert.ok(
                  Math.abs(a - e) <= Math.max(2e-3, Math.abs(e) * 2.5e-3),
                  `hdr same-frame pixel ${column},${row} ch ${channel}: ${a} vs ${e}`
                );
              }
            }
            comparedBytes += record.actual.width * record.actual.bytesPerPixel;
          }
          results.push({ product: record.name, comparedBytes, exact: true });
        } else {
          let comparedBytes = 0;
          for (let row = 0; row < record.actual.height; row++) {
            const first = row * record.actual.pitch, last = first + record.actual.width * record.actual.bytesPerPixel;
            assert.deepEqual(actual.subarray(first, last), expected.subarray(first, last), `${record.name} exact same-frame row ${row}`);
            comparedBytes += last - first;
          }
          results.push({ product: record.name, comparedBytes, exact: true });
        }
        record.actual.read.unmap();
        record.expected.read.unmap();
      }
      return results;
    },
    async destroy() {
      await device.queue.onSubmittedWorkDone();
      completions.splice(0).forEach(resolve => resolve());
      surface.destroy();
      for (const shadow of shadowPrograms.values()) shadow.lease.release();
      await publication.retire(device.queue.onSubmittedWorkDone());
      await device.queue.onSubmittedWorkDone();
      owned.forEach(value => value.destroy());
    }
  };
}
