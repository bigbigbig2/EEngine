import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { GpuNativeMaterialPublication } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

// Diagnostic replay of the same complete Native frame and exact receiver path.
// The existing HDR output transports lossless 10-bit page-key pieces; production
// has no extra binding, output, readback, submit or receiver predicate.
export async function nativePageCoverage(device, frame, sources, registry, vsm) {
  const call = "sun_visibility = vsm_sample_directional(resolved_position, face, incident, pixel);";
  let replacements = 0;
  const inputs = sources.map(source => {
    let code = source.descriptor.source;
    if (!code.includes(call)) {
      code = code.replace("textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));",
        "textureStore(hdr, vec2i(pixel), vec4f(0.0));");
      return { ...source, descriptor: { ...source.descriptor, source: code } };
    }
    replacements++;
    code = "var<private> coverage_keys: vec4f;\n" + code;
    code = code.replace(call, call + `
    let coverage_light = (vsm_constants.light_view * vec4f(resolved_position, 1.0)).xy;
    let coverage_level = vsm_clip_level(length(resolved_position - vsm_constants.selector.xyz));
    var coverage_pair = vec2u(0u);
    for (var endpoint = 0u; endpoint < 2u; endpoint++) {
      let level = coverage_level + endpoint;
      if (level >= vsm_constants.control.x) { break; }
      let clip = vsm_constants.clip_origin_extent[level];
      let page = vsm_world_page(coverage_light, clip, 0u, vsm_constants.dimensions.x);
      if (vsm_world_in_window(page, clip, 0u, vsm_constants.dimensions.x)) {
        coverage_pair[endpoint] = vsm_world_page_entry_index(level, 0u, page, vsm_constants.dimensions.x) + 1u;
      }
    }
    coverage_keys = vec4f(f32(coverage_pair.x % 1024u), f32(coverage_pair.x / 1024u),
      f32(coverage_pair.y % 1024u), f32(coverage_pair.y / 1024u));
`);
    code = code.replace("textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));",
      "textureStore(hdr, vec2i(pixel), coverage_keys);");
    return { ...source, descriptor: { ...source.descriptor, source: code } };
  });
  if (!replacements) throw new Error("Coverage did not instrument real Native queries");
  const surface = new NativeSurface(device, true, undefined, true);
  const publication = new GpuNativeMaterialPublication(device, registry, inputs);
  const requested = vsm.requestedPages;
  const descriptors = vsm.getBuffer("samplingDescriptors");
  const pitch = Math.ceil(frame.width * 8 / 256) * 256;
  const buffers = [pitch * frame.height, requested.size, descriptors.size].map(size =>
    device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
  try {
    await surface.ready;
    await publication.ready;
    publication.commit();
    await surface.prepareFrame({ ...frame, output: undefined, background: undefined, publication,
      routes: frame.routes.map((route, index) => ({ ...route, ...publication.bins[index] })) });
    const encoder = device.createCommandEncoder();
    surface.encode(encoder);
    encoder.copyTextureToBuffer({ texture: surface.hdr }, { buffer: buffers[0], bytesPerRow: pitch }, [frame.width, frame.height]);
    encoder.copyBufferToBuffer(requested, 0, buffers[1], 0, requested.size);
    encoder.copyBufferToBuffer(descriptors, 0, buffers[2], 0, descriptors.size);
    device.queue.submit([encoder.finish()]);
    surface.commit(device.queue.onSubmittedWorkDone());
    await Promise.all(buffers.map(b => b.mapAsync(GPUMapMode.READ)));
    const pixels = new Uint16Array(buffers[0].getMappedRange());
    const words = new Uint32Array(buffers[1].getMappedRange());
    const states = new Uint32Array(buffers[2].getMappedRange());
    let receivers = 0, endpoints = 0, omitted = 0;
    const statusCounts = {};
    const missingKeys = new Set();
    const exactPages = new Set();
    for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) {
      const i = y * pitch / 2 + x * 4;
      const first = decodeFloat16(pixels[i]) + 1024 * decodeFloat16(pixels[i + 1]);
      if (!first) continue;
      receivers++;
      const second = decodeFloat16(pixels[i + 2]) + 1024 * decodeFloat16(pixels[i + 3]);
      for (const key of [first, second]) {
        if (!key) continue;
        const index = key - 1;
        endpoints++;
        exactPages.add(index);
        if (!(words[index >>> 5] & (1 << (index & 31)))) { omitted++; missingKeys.add(index); }
        const status = states[index * 4 + 2];
        statusCounts[status] = (statusCounts[status] ?? 0) + 1;
      }
    }
    let requestedFine = 0, requestedCoarse = 0;
    const pages = vsm.capabilities.virtualPagesPerAxis;
    const coarseAxis = 2 * Math.max(1, pages >>> 5);
    const perClip = pages * pages + coarseAxis * coarseAxis;
    for (let index = 0; index < vsm.capabilities.virtualEntryCount; index++) {
      if (!(words[index >>> 5] & (1 << (index & 31)))) continue;
      if (index % perClip < pages * pages) requestedFine++; else requestedCoarse++;
    }
    const result = { receivers, endpoints, omitted, missingKeys: [...missingKeys], statusCounts,
      exactFinePages: exactPages.size, requestedFine, requestedCoarse,
      extraFinePages: requestedFine - exactPages.size };
    if (!receivers || omitted) throw new Error("Native/Demand coverage: " + JSON.stringify(result));
    return result;
  } finally {
    for (const b of buffers) { if (b.mapState === "mapped") b.unmap(); b.destroy(); }
    surface.destroy();
    await publication.retire(device.queue.onSubmittedWorkDone());
  }
}

