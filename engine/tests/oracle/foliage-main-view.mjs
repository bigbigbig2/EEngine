/** Island Tree diagnostic only. Captures the actual main-view pipeline family;
 * each replay runs immediately after its production packet pass while its GPU
 * scratch is still valid. No diagnostic products feed production consumers. */
export async function captureMainView(renderer) {
  const originalRender = renderer.render;
  const originalEncoder = renderer.device.createCommandEncoder;
  const passes = [];
  await new Promise((resolve, reject) => {
    renderer.render = function (...args) {
      const before = renderer.frame_count;
      renderer.device.createCommandEncoder = function (...encoderArgs) {
        const encoder = originalEncoder.apply(this, encoderArgs);
        const originalBegin = encoder.beginRenderPass;
        encoder.beginRenderPass = function (descriptor) {
          const pass = originalBegin.call(this, descriptor);
          if (descriptor.label !== "Geometry/indexed packet raster") return pass;
          const record = { descriptor, commands: [] };
          passes.push(record);
          for (const method of ["setPipeline", "setBindGroup", "setIndexBuffer", "setVertexBuffer",
            "setViewport", "setScissorRect", "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]) {
            const original = pass[method];
            pass[method] = function (...values) {
              record.commands.push([method, values]);
              return original.apply(this, values);
            };
          }
          return pass;
        };
        return encoder;
      };
      try {
        const result = originalRender.apply(this, args);
        if (renderer.frame_count > before) {
          renderer.render = () => {};
          resolve();
        } else {
          passes.length = 0;
        }
        return result;
      } catch (error) {
        renderer.render = originalRender;
        reject(error);
      } finally {
        renderer.device.createCommandEncoder = originalEncoder;
      }
    };
  });
  await renderer.device.queue.onSubmittedWorkDone();
  const descriptors = new Map([...renderer.graphics.render_pipelines.cache].map(([key, value]) =>
    [value, key.descriptor]));
  return {
    renderer, passes, descriptors,
    resume() { renderer.render = originalRender; },
    summary: passes.map(pass => ({ commands: pass.commands.length,
      draws: pass.commands.filter(([name]) => name.startsWith("draw")).length }))
  };
}

export async function replayMainView(capture, mode = "hash") {
  const modes = ["hash", "solid", "threshold", "lod0", "bias-1", "bias-2", "cap-10", "cap-8", "cap-6", "cap-4"];
  if (!modes.includes(mode)) throw new RangeError("Unknown foliage diagnostic mode");
  const { renderer, passes, descriptors } = capture;
  const device = renderer.device;
  const { internal: [width, height] } = renderer.resolutionEvidence();
  const textures = [];
  const buffers = [];
  const texture = (format) => {
    const value = device.createTexture({ size: [width, height], format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    textures.push(value);
    return value;
  };
  const color = texture("rg32uint"), depth = texture("depth32float");
  // Totals; alpha histogram; threshold histogram; isotropic alpha LOD histogram;
  // accepted alpha histogram. 256 bins each, bounded independent of fragments.
  const histogram = device.createBuffer({ size: 5 * 256 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  buffers.push(histogram);
  const histRead = device.createBuffer({ size: histogram.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  buffers.push(histRead);
  const stride = Math.ceil(width * 8 / 256) * 256;
  const read = device.createBuffer({ size: stride * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  buffers.push(read);
  const replacements = new Map();
  device.pushErrorScope("validation");
  let scopeOpen = true;
  try {
    for (const pass of passes) {
      for (const [name, [pipeline]] of pass.commands) {
        if (name !== "setPipeline" || replacements.has(pipeline)) continue;
        const source = descriptors.get(pipeline);
        if (!source) throw new Error("Main-view pipeline descriptor not found");
        let code = source.fragment.module.code;
        const hashed = code.includes("fn alpha_hash_threshold(");
        const native = renderer.graphics.render_pipelines.nativeDescriptor(source);
        let group = null;
        if (hashed) {
          if (mode.startsWith("cap-")) {
            const cap = Number(mode.slice(4));
            const marker = "return textureSampleGrad(texture, texture_sampler, uv, layer, uv_dx, uv_dy);";
            if (!code.includes(marker)) throw new Error("Exact alpha sampler marker not found");
            code = code.replace(marker,
              `return textureSampleLevel(texture, texture_sampler, uv, layer, min(lod, ${cap}.0));`);
          }
          if (mode === "lod0" || mode === "bias-1" || mode === "bias-2") {
            const factor = mode === "lod0" ? "0.0" : mode === "bias-1" ? "0.5" : "0.25";
            code = code.replace(/(inputs\.[xy]\[\d+u\] = input_\d+) \+ (dpd[xy]\(input_\d+\))/g,
              `$1 + ${factor} * $2`);
          }
          const marker = "  if alpha < threshold { discard; }";
          const newStart = code.indexOf("let hash_dx = dpdx(fragment.object_position);");
          const returnAt = code.indexOf("  return view_geometry_key_encode(", newStart);
          const newEnd = code.lastIndexOf("  let primitive =", returnAt);
          const newProfile = newStart >= 0;
          if (!newProfile && !code.includes(marker)) throw new Error("Hash discard marker not found");
          const fast = code.includes("fn foliage_fast_threshold(");
          let threshold = `let threshold = native_coverage_hash_threshold(entry.constant_base, fragment.object_position,
    dpdx(fragment.object_position), dpdy(fragment.object_position), fragment.hash_seed);`;
          if (newProfile) {
            threshold = `var threshold = native_coverage_hash_threshold(entry.constant_base, fragment.object_position,
    dpdx(fragment.object_position), dpdy(fragment.object_position), fragment.hash_seed);`;
            if (fast) {
              const primitive = code.includes("@builtin(primitive_index) primitive_index")
                ? "packet[view.payload.y + packet_control[16u + route.y * 12u + 3u] + primitive_index]"
                : "fragment.primitive";
              threshold += `
  if view.payload.w != 0u {
    threshold = foliage_fast_threshold(vec2u(fragment.position.xy), fragment.hash_seed,
      fragment.identity.y, ${primitive}, view.payload.z);
  }`;
            } else if (code.includes("threshold = alpha_hash_temporal_threshold(threshold, view.payload.z)")) {
              threshold += `
  if view.payload.w != 0u { threshold = alpha_hash_temporal_threshold(threshold, view.payload.z); }`;
            }
          }
          const test = mode === "solid" ? "false" : mode === "threshold" ? "alpha < 0.5" : "alpha < threshold";
          const diagnostic = `
  ${newProfile ? threshold : ""}
  let footprint = max(length(dpdx(fragment.uv0) * 8192.0), length(dpdy(fragment.uv0) * 8192.0));
  let diagnostic_lod = clamp(log2(max(footprint, 1.0)), 0.0, 13.0);
  let alpha_bin = u32(clamp(alpha, 0.0, 1.0) * 255.0);
  let threshold_bin = u32(clamp(threshold, 0.0, 1.0) * 255.0);
  atomicAdd(&foliage_histogram[0u], 1u);
  atomicAdd(&foliage_histogram[256u + alpha_bin], 1u);
  atomicAdd(&foliage_histogram[512u + threshold_bin], 1u);
  atomicAdd(&foliage_histogram[768u + u32(diagnostic_lod * 16.0)], 1u);
  if ${test} { discard; }
  atomicAdd(&foliage_histogram[1u], 1u);
  atomicAdd(&foliage_histogram[1024u + alpha_bin], 1u);`;
          if (newProfile) {
            if (newEnd <= newStart) throw new Error("Coverage decision scope marker not found");
            code = code.slice(0, newStart) + diagnostic + "\n" + code.slice(newEnd);
          } else {
            code = code.replace(marker, diagnostic);
          }
          code = code.replace(/return view_geometry_key_encode\([^;]+;/,
            "return vec2u(pack2x16unorm(vec2f(alpha, threshold)), 0x80000000u | u32(diagnostic_lod * 65536.0));");
          code += "\n@group(1) @binding(1) var<storage, read_write> foliage_histogram: array<atomic<u32>>;\n";
          const layouts = source.layout.bindGroupLayouts.map(layout =>
            renderer.graphics.render_pipelines.layouts.obtainBindGroupLayout(layout));
          layouts[1] = device.createBindGroupLayout({ entries: [
            ...(fast ? [{ binding: 0, visibility: 2, texture: { sampleType: "float", viewDimension: "2d-array" } }] : []),
            { binding: 1, visibility: 2, buffer: { type: "storage" } }] });
          native.layout = device.createPipelineLayout({ bindGroupLayouts: layouts });
          group = device.createBindGroup({ layout: layouts[1], entries: [
            ...(fast ? [{ binding: 0, resource: renderer.graphics.foliageNoise.view }] : []),
            { binding: 1, resource: { buffer: histogram } }] });
        } else {
          code = code.replace(/return view_geometry_key_encode\([^;]+;/,
            "return vec2u(0xffffffffu);");
        }
        const module = device.createShaderModule({ code });
        const messages = (await module.getCompilationInfo()).messages.filter(message => message.type === "error");
        if (messages.length) throw new Error(JSON.stringify(messages.map(message => message.message)));
        native.vertex = { ...native.vertex, module };
        native.fragment = { ...native.fragment, module };
        replacements.set(pipeline, { pipeline: await device.createRenderPipelineAsync(native), group });
      }
    }
    // Packet queues and bind-group buffers are frame scratch. Replay immediately
    // after each production raster pass, before a later producer reuses them.
    let replayCount = 0;
    const encodeReplay = (encoder, begin, commands) => {
      const pass = begin.call(encoder, {
        colorAttachments: [{ view: color.createView(), loadOp: replayCount === 0 ? "clear" : "load",
          storeOp: "store", clearValue: [4294967295, 4294967295, 0, 0] }],
        depthStencilAttachment: { view: depth.createView(), depthLoadOp: replayCount === 0 ? "clear" : "load",
          depthStoreOp: "store", depthClearValue: 0 }
      });
      let current = null;
      for (const [method, args] of commands) {
        if (method === "setPipeline") {
          current = replacements.get(args[0]);
          pass.setPipeline(current.pipeline);
          if (current.group) pass.setBindGroup(1, current.group);
        } else if (method !== "setBindGroup" || args[0] !== 1 || !current?.group) {
          pass[method](...args);
        }
      }
      pass.end();
      replayCount++;
    };
    capture.resume();
    const originalRender = renderer.render;
    const originalEncoder = device.createCommandEncoder;
    await new Promise((resolve, reject) => {
      renderer.render = function (...args) {
        const before = renderer.frame_count;
        device.createCommandEncoder = function (...encoderArgs) {
          const encoder = originalEncoder.apply(this, encoderArgs);
          const begin = encoder.beginRenderPass;
          const finish = encoder.finish;
          encoder.beginRenderPass = function (descriptor) {
            const pass = begin.call(this, descriptor);
            if (descriptor.label !== "Geometry/indexed packet raster") return pass;
            const commands = [];
            for (const method of ["setPipeline", "setBindGroup", "setIndexBuffer", "setVertexBuffer",
              "setViewport", "setScissorRect", "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]) {
              const original = pass[method];
              pass[method] = function (...values) {
                commands.push([method, values]);
                return original.apply(this, values);
              };
            }
            const end = pass.end;
            pass.end = function () {
              end.call(this);
              encodeReplay(encoder, begin, commands);
            };
            return pass;
          };
          encoder.finish = function (...values) {
            if (replayCount > 0) {
              this.copyTextureToBuffer({ texture: color }, { buffer: read, bytesPerRow: stride }, [width, height]);
              this.copyBufferToBuffer(histogram, 0, histRead, 0, histogram.size);
            }
            return finish.apply(this, values);
          };
          return encoder;
        };
        try {
          const result = originalRender.apply(this, args);
          if (renderer.frame_count > before) { renderer.render = () => {}; resolve(); }
          return result;
        } catch (error) { renderer.render = originalRender; reject(error); }
        finally { device.createCommandEncoder = originalEncoder; }
      };
    });
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation) throw new Error(validation.message);
    await Promise.all([read.mapAsync(GPUMapMode.READ), histRead.mapAsync(GPUMapMode.READ)]);
    const values = new Uint32Array(read.getMappedRange());
    const pixels = new Uint32Array(width * height * 2);
    let leafPixels = 0, alphaSum = 0, thresholdSum = 0, lodSum = 0;
    for (let y = 0; y < height; y++) {
      pixels.set(values.subarray(y * stride / 4, y * stride / 4 + width * 2), y * width * 2);
      for (let x = 0; x < width; x++) {
        const offset = y * stride / 4 + x * 2;
        if (values[offset + 1] !== 0xffffffff && (values[offset + 1] & 0x80000000) !== 0) {
          leafPixels++;
          alphaSum += (values[offset] & 65535) / 65535;
          thresholdSum += (values[offset] >>> 16) / 65535;
          lodSum += (values[offset + 1] & 0x7fffffff) / 65536;
        }
      }
    }
    const hist = Array.from(new Uint32Array(histRead.getMappedRange()));
    return { mode, width, height, leafPixels, meanAlpha: alphaSum / leafPixels,
      meanThreshold: thresholdSum / leafPixels, meanLod: lodSum / leafPixels,
      fragments: hist[0], accepted: hist[1], alphaHistogram: hist.slice(256, 512),
      thresholdHistogram: hist.slice(512, 768), lodHistogram: hist.slice(768, 1024),
      acceptedAlphaHistogram: hist.slice(1024, 1280), pixels };
  } finally {
    if (scopeOpen) await device.popErrorScope();
    for (const buffer of buffers) { if (buffer.mapState === "mapped") buffer.unmap(); buffer.destroy(); }
    for (const value of textures) value.destroy();
  }
}
