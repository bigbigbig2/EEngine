export function installVsmAuditObserver() {
  const state = {
    buffers: new Map(),
    shaders: [],
    adapter: null,
    device: null,
    armed: null,
    hdr: null,
    submissions: 0,
    passCounts: {},
    destroyedBuffers: 0,
    liveBufferBytes: 0,
    liveBuffers: new Map(),
    textures: new Map()
  };
  window.vsmAuditObserver = state;
  const requestAdapter = GPU.prototype.requestAdapter;
  GPU.prototype.requestAdapter = async function (...args) {
    const adapter = await requestAdapter.apply(this, args);
    state.adapter = adapter;
    return adapter;
  };
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args);
    state.device = device;
    const views = new WeakMap();
    const createTexture = device.createTexture.bind(device);
    device.createTexture = (descriptor) => {
      const texture = createTexture(descriptor);
      state.textures.set(texture.label, texture);
      const createView = texture.createView.bind(texture);
      texture.createView = (...parameters) => {
        const view = createView(...parameters);
        views.set(view, texture);
        return view;
      };
      return texture;
    };
    const createBuffer = device.createBuffer.bind(device);
    device.createBuffer = (descriptor) => {
      const buffer = createBuffer(descriptor);
      state.buffers.set(buffer.label, buffer);
      state.liveBufferBytes += buffer.size;
      state.liveBuffers.set(buffer, { label: buffer.label, size: buffer.size });
      const destroy = buffer.destroy.bind(buffer);
      let destroyed = false;
      buffer.destroy = () => {
        if (!destroyed) {
          destroyed = true;
          state.liveBufferBytes -= buffer.size;
          state.destroyedBuffers++;
          state.liveBuffers.delete(buffer);
        }
        destroy();
      };
      return buffer;
    };
    const createGroup = device.createBindGroup.bind(device);
    device.createBindGroup = (descriptor) => {
      const entries = [...descriptor.entries];
      const settings = entries.find((entry) => entry.binding === 0)?.resource;
      const output = entries.find((entry) => entry.binding === 7)?.resource;
      if (settings?.buffer?.label === "NativeSurface/frame uniforms" && views.has(output)) {
        const texture = views.get(output);
        if (texture.format === "rgba16float") state.hdr = texture;
      }
      return createGroup(descriptor);
    };
    const createShader = device.createShaderModule.bind(device);
    device.createShaderModule = (descriptor) => {
      state.shaders.push({ label: descriptor.label ?? "", code: descriptor.code });
      return createShader(descriptor);
    };
    const createEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (descriptor) => {
      const encoder = createEncoder(descriptor);
      const beginCompute = encoder.beginComputePass.bind(encoder);
      encoder.beginComputePass = (descriptor) => {
        const label = descriptor?.label ?? "";
        state.passCounts[label] = (state.passCounts[label] ?? 0) + 1;
        return beginCompute(descriptor);
      };
      const finish = encoder.finish.bind(encoder);
      encoder.finish = (...parameters) => {
        const armed = state.armed;
        if (armed && state.hdr && descriptor?.label?.includes("frame")) {
          state.armed = null;
          try {
            const copies = [];
            const texture = state.hdr;
            const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
            if (armed.hdr) {
              const buffer = createBuffer({
                label: "VSM audit/HDR readback",
                size: bytesPerRow * texture.height,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
              });
              encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [
                texture.width,
                texture.height
              ]);
              copies.push({ key: "hdr", buffer, bytesPerRow, width: texture.width, height: texture.height });
            }
            for (const [label, buffer] of state.buffers) {
              if (!label.startsWith("VSM/") || !(buffer.usage & GPUBufferUsage.COPY_SRC)) continue;
              if (
                !armed.full &&
                !/caster damages|stable depth range|rasterStatus|admissionStatistics|allocation|pageConstants|overflowCounters|samplingDescriptors/.test(
                  label
                )
              )
                continue;
              const size = armed.full
                ? buffer.size
                : Math.min(buffer.size, label.endsWith("/samplingDescriptors") ? buffer.size : 2048);
              const target = createBuffer({
                label: `VSM audit/${label}`,
                size,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
              });
              encoder.copyBufferToBuffer(buffer, 0, target, 0, size);
              copies.push({ key: label, buffer: target });
            }
            armed.copies = copies;
            armed.report = window.vsmLab?.report();
            state.pending = armed;
          } catch (error) {
            armed.reject(error);
          }
        }
        return finish(...parameters);
      };
      return encoder;
    };
    const submit = device.queue.submit.bind(device.queue);
    device.queue.submit = (commands) => {
      submit(commands);
      state.submissions++;
      const pending = state.pending;
      state.pending = null;
      if (!pending) return;
      void device.queue
        .onSubmittedWorkDone()
        .then(async () => {
          const result = { buffers: {}, hdr: null, sourceReport: pending.report };
          for (const copy of pending.copies) {
            await copy.buffer.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(copy.buffer.getMappedRange()).slice();
            if (copy.key === "hdr") {
              let binary = "";
              for (let start = 0; start < bytes.length; start += 32768)
                binary += String.fromCharCode(...bytes.subarray(start, start + 32768));
              result.hdr = {
                width: copy.width,
                height: copy.height,
                bytesPerRow: copy.bytesPerRow,
                base64: btoa(binary)
              };
            } else
              result.buffers[copy.key] = {
                words: Array.from(new Uint32Array(bytes.buffer)),
                floats: Array.from(new Float32Array(bytes.buffer)).slice(0, 16)
              };
            copy.buffer.unmap();
            copy.buffer.destroy();
          }
          pending.resolve(result);
        })
        .catch(pending.reject);
    };
    state.read = (options = {}) =>
      new Promise((resolve, reject) => {
        if (state.armed || state.pending) {
          reject(new Error("Audit read already pending"));
          return;
        }
        state.armed = { hdr: options.hdr ?? true, full: options.full ?? false, resolve, reject };
        setTimeout(() => {
          if (state.armed?.resolve === resolve) {
            state.armed = null;
            reject(new Error("No ordinary frame reached audit readback"));
          }
        }, 10000);
      });
    return device;
  };
}
