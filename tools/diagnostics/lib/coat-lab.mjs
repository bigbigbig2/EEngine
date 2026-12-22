export function installCoatLab() {
  const buffers = new Map(), groups = new WeakMap(), modules = new WeakMap(), pipelines = new WeakMap();
  const deviceApi = GPUDevice.prototype;
  const createBuffer = deviceApi.createBuffer, group = deviceApi.createBindGroup;
  const shader = deviceApi.createShaderModule, pipeline = deviceApi.createComputePipelineAsync;
  const passApi = GPUCommandEncoder.prototype, begin = passApi.beginComputePass;
  const writes = GPUQueue.prototype.writeBuffer;
  const names = ["HybridRefl/frame constants", "HybridRefl/64-bin counters & cursors", "HybridRefl/secondary clearcoat pool + sky_frac", "Opaque deferred/reflection params"];
  let active, current;
  const resourceIds = new WeakMap();
  let serial = 0;
  deviceApi.createBuffer = function (descriptor) {
    const buffer = createBuffer.call(this, descriptor);
    if (names.includes(descriptor.label)) {
      buffers.set(descriptor.label, buffer);
      resourceIds.set(buffer, ++serial);
    }
    return buffer;
  };
  deviceApi.createBindGroup = function (spec) {
    const resource = group.call(this, spec);
    groups.set(resource, spec);
    return resource;
  };
  deviceApi.createShaderModule = function (spec) {
    const module = shader.call(this, spec);
    if (spec.code.includes("let select_coat = allow_coat")) modules.set(module, spec.code);
    return module;
  };
  deviceApi.createComputePipelineAsync = async function (spec) {
    const created = await pipeline.call(this, spec);
    const source = modules.get(spec.compute.module);
    if (source) pipelines.set(created, { spec, source });
    return created;
  };
  GPUQueue.prototype.writeBuffer = function (buffer, offset, source, ...rest) {
    if (active && offset === 0 && names.includes(buffer.label)) {
      const data = ArrayBuffer.isView(source) ? new Uint32Array(source.buffer, source.byteOffset, source.byteLength / 4) : new Uint32Array(source);
      if (buffer.label === names[0]) active.trace = Array.from(data.slice(20, 24));
      if (buffer.label === names[3]) active.composite = Array.from(data.slice(0, 8));
    }
    return writes.call(this, buffer, offset, source, ...rest);
  };
  passApi.beginComputePass = function (descriptor) {
    const pass = begin.call(this, descriptor);
    if (descriptor?.label !== "Opaque deferred/GI & environment") return pass;
    const state = { bindings: [] };
    const encoder = this;
    return {
      setPipeline(value) { state.pipeline = value; pass.setPipeline(value); },
      setBindGroup(index, value) { state.bindings[index] = value; pass.setBindGroup(index, value); },
      dispatchWorkgroups(...args) { state.args = args; pass.dispatchWorkgroups(...args); },
      end() {
        pass.end();
        current = state.pipeline;
        if (!active) return;
        const { device, masks, marked, width, height, resources } = active;
        if (active.original !== current || !active.composite || !active.trace) throw new Error("unmatched reflection pipeline");
        const rowBytes = Math.ceil(width * 8 / 256) * 256;
        const bytes = rowBytes * height;
        const readback = createBuffer.call(device, { size: bytes * masks.length + 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        resources.push(readback);
        Object.assign(active, { readback, rowBytes, bytes });
        encoder.copyBufferToBuffer(buffers.get(names[1]), 0, readback, bytes * masks.length, 16);
        encoder.copyBufferToBuffer(buffers.get(names[2]), 0, readback, bytes * masks.length + 16, 16);
        const layout = groups.get(state.bindings[0]);
        if (!layout || layout.entries.find(entry => entry.binding === 6)?.resource.buffer !== buffers.get(names[3])) throw new Error("reflection params mismatch");
        for (const [index, bit] of masks.entries()) {
          const output = device.createTexture({ size: [width, height], format: "rgba16float", usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
          const response = device.createTexture({ size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.STORAGE_BINDING });
          const params = createBuffer.call(device, { size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
          resources.push(output, response, params);
          const words = Uint32Array.from(active.composite);
          words[4] |= bit;
          writes.call(device.queue, params, 0, words);
          const entries = layout.entries.map(entry => {
            if (entry.binding === 3) return { binding: 3, resource: output.createView() };
            if (entry.binding === 4) return { binding: 4, resource: response.createView() };
            if (entry.binding === 6) return { binding: 6, resource: { buffer: params } };
            return entry;
          });
          const replay = begin.call(encoder);
          replay.setPipeline(marked);
          replay.setBindGroup(0, group.call(device, { layout: layout.layout, entries }));
          replay.setBindGroup(1, state.bindings[1]);
          replay.dispatchWorkgroups(...state.args);
          replay.end();
          encoder.copyTextureToBuffer({ texture: output }, { buffer: readback, offset: index * bytes, bytesPerRow: rowBytes }, [width, height]);
        }
      }
    };
  };
  globalThis.coatLab = async function (axes) {
    const bridge = globalThis.__EENGINE_ECP__, renderer = bridge.renderer, device = renderer.device;
    const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
    panelFrameControl(renderer).paused = true;
    await bridge.invoke("session", "pause");
    const step = async cut => {
      globalThis.eengineSceneHost.apply({ position: [-5.75, 1.45, 6.5], target: [-7.25, 1.22, 4.45], fov: 46, animT: 0 }, cut);
      const result = await bridge.invoke("session", "step", { count: 1, dt: 1 / 60 });
      if (result.advanced !== 1) throw new Error("coat event deferred");
    };
    await step(true);
    await renderer.waitForPendingPipelines();
    await step(false);
    const original = current;
    const config = pipelines.get(original);
    if (!config?.spec.compute.constants.HAS_COAT_SSSR || config.source.includes("fn lighting_terms_store")) throw new Error("missing isolated coat shader");
    let code = config.source;
    const mark = (needle, value) => {
      if (code.split(needle).length !== 2) throw new Error("ambiguous diagnostic branch: " + needle);
      code = code.replace(needle, needle + " lab_mask |= " + value + "u;");
    };
    code = code.replace("let pixel = id.xy;", "let pixel = id.xy; var lab_mask = 0u;");
    mark("if (select_coat) {", 1);
    mark("if (sec_base.a > 1.0e-3) {", 2);
    mark("else if (!revert_sec_fallback && eff_conf > 1.0e-3) {", 4);
    mark("if (single_ao) {", 8);
    if (code.split("let gi_contact = select(").length !== 2) throw new Error("ambiguous contact branch");
    code = code.replace("let gi_contact = select(", "lab_mask |= 16u; let gi_contact = select(");
    code = code.replace("vec4f(output_radiance, view_independent)", "vec4f(output_radiance, f32(lab_mask))");
    const module = shader.call(device, { code, label: "Lab/345 coat branch masks" });
    const marked = await pipeline.call(device, { ...config.spec, compute: { ...config.spec.compute, module } });
    const [width, height] = renderer.resolutionEvidence().internal;
    const masks = [0, ...Object.values(axes.composite), 0];
    const results = [];
    const resources = [];
    try {
      for (const [id, bit] of [[null, 0], ...Object.entries(axes.trace)]) {
        await bridge.invoke("visual", "set_capture_overrides", { off: id ? [id] : [] });
        active = { original, marked, resources, device, width, height, masks: id ? [0] : masks };
        await step(false);
        const { trace, composite, readback, rowBytes, bytes } = active;
        if ((trace[2] & ~127) !== bit || (composite[4] & axes.compositeMask) !== 0) throw new Error("axis crosstalk: " + id);
        await readback.mapAsync(GPUMapMode.READ);
        const memory = readback.getMappedRange();
        const header = new Uint32Array(memory, active.masks.length * bytes, 8);
        const counts = [];
        const pixels = new Uint16Array(memory);
        for (const [index, mask] of active.masks.entries()) {
          const row = { mask, coat: 0, secondary: 0, fallback: 0, singleAo: 0, contact: 0, changed: 0, coatChanged: 0 };
          const alpha = new Float16Array(memory);
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const pixel = (y * rowBytes / 2) + x * 4;
            const other = pixel + index * bytes / 2;
            const flags = alpha[other + 3];
            if (flags & 1) row.coat++;
            if (flags & 2) row.secondary++;
            if (flags & 4) row.fallback++;
            if (flags & 8) row.singleAo++;
            if (flags & 16) row.contact++;
            if (pixels[other] !== pixels[pixel] || pixels[other+1] !== pixels[pixel+1] || pixels[other+2] !== pixels[pixel+2]) {
              row.changed++;
              if (flags & 1) row.coatChanged++;
            }
          }
          row.effect = id ? "trace-bit-only" : !mask ? "control" : row.changed > 0 ? "observed" : "no-pixel-change";
          counts.push(row);
        }
        const generation = names.map(name => resourceIds.get(buffers.get(name)));
        if (id && results[0].generation.join() !== generation.join()) throw new Error("resource generation changed");
        if (counts.some(row => row.contact || row.coat !== counts[0].coat)) throw new Error("unrelated branch changed");
        results.push({ id, bit, generation, submitted: renderer.frame_count, secondaryDemand: header[3], secondaryCapacity: header[7], counts });
        for (const resource of resources.splice(0)) resource.destroy();
        active = null;
      }
    } finally {
      active = null;
      for (const resource of resources) resource.destroy();
      await bridge.invoke("visual", "clear_capture_overrides");
      passApi.beginComputePass = begin;
      deviceApi.createBuffer = createBuffer;
      deviceApi.createShaderModule = shader;
      deviceApi.createBindGroup = group;
      deviceApi.createComputePipelineAsync = pipeline;
      GPUQueue.prototype.writeBuffer = writes;
    }
    const base = results[0];
    if (!base.counts[0].secondary || !base.secondaryDemand || base.counts.at(-1).changed || base.counts[0].contact) throw new Error("missing or unstable dual-lobe reference: " + JSON.stringify(base));
    const producer = results.find(item => item.id === "revert.m4-secondary-producer");
    const consumer = base.counts.find(item => item.mask === axes.composite["revert.m4-secondary-consumer"]);
    if (!producer || producer.secondaryDemand !== 0 || !consumer.coatChanged || consumer.changed !== consumer.coatChanged) {
      throw new Error("missing isolated coat response");
    }
    return { width, height, results, axes, contact: "inactive-single-ao" };
  };
}
