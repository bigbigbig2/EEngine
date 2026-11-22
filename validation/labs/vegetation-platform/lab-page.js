// Page-side helpers for validation/labs/vegetation-platform (injected with addScriptTag).
// Plain browser script: no engine code, no imports. Matrices are column-major.
(() => {
  const summarize = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return {
      median: sorted[sorted.length >> 1],
      p90: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))],
      min: sorted[0],
      runs: sorted.length,
    };
  };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const normalize = (a) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return [a[0] / l, a[1] / l, a[2] / l];
  };

  window.vegLab = {
    summarize,
    sub,
    dot,
    cross,
    normalize,

    async init() {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) {
        throw new Error("No WebGPU adapter");
      }
      this.adapter = adapter;
      const info = adapter.info ?? {};
      this.info = {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description,
        userAgent: navigator.userAgent,
      };
      return this.info;
    },

    /** A WebGPU adapter creates one device only, so every experiment requests a fresh one. */
    async device(features = [], limits = {}) {
      this.adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      const missing = features.filter((feature) => !this.adapter.features.has(feature));
      if (missing.length) {
        throw new Error("Missing adapter features: " + missing.join(", "));
      }
      const device = await this.adapter.requestDevice({ requiredFeatures: features, requiredLimits: limits });
      device.addEventListener("uncapturederror", (event) =>
        console.error("[uncaptured]", event.error.message),
      );
      device.lost.then((info) => console.error("[device lost]", info.reason, info.message));
      return device;
    },

    async module(device, code, label) {
      const module = device.createShaderModule({ code, label });
      const info = await module.getCompilationInfo();
      const errors = info.messages.filter((message) => message.type === "error");
      if (errors.length) {
        throw new Error(
          label + ":\n" + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n"),
        );
      }
      return module;
    },

    /** Runs fn inside validation + out-of-memory scopes; throws on either. */
    async checked(device, label, fn) {
      device.pushErrorScope("validation");
      device.pushErrorScope("out-of-memory");
      const value = await fn();
      const oom = await device.popErrorScope();
      const validation = await device.popErrorScope();
      if (oom || validation) {
        throw new Error(`${label}: ${(oom ?? validation).message}`);
      }
      return value;
    },

    /**
     * GPU time of `passCount` passes per submit. `encode(encoder, writes)` records the
     * passes and passes `writes(i)` as the pass timestampWrites of pass i.
     */
    async time(device, passCount, encode, { warm = 5, runs = 30 } = {}) {
      const querySet = device.createQuerySet({ type: "timestamp", count: passCount * 2 });
      const resolve = device.createBuffer({
        size: passCount * 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      const readback = device.createBuffer({
        size: passCount * 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const samples = Array.from({ length: passCount }, () => []);
      const writes = (index) => ({
        querySet,
        beginningOfPassWriteIndex: index * 2,
        endOfPassWriteIndex: index * 2 + 1,
      });
      for (let run = 0; run < warm + runs; run++) {
        const encoder = device.createCommandEncoder();
        encode(encoder, writes);
        encoder.resolveQuerySet(querySet, 0, passCount * 2, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, readback, 0, passCount * 16);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const times = new BigUint64Array(readback.getMappedRange().slice(0));
        readback.unmap();
        if (run >= warm) {
          for (let i = 0; i < passCount; i++) {
            samples[i].push(Number(times[i * 2 + 1] - times[i * 2]) / 1e6);
          }
        }
      }
      querySet.destroy();
      resolve.destroy();
      readback.destroy();
      return samples.map(summarize);
    },

    async readBuffer(device, buffer, bytes) {
      const readback = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(buffer, 0, readback, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const copy = readback.getMappedRange().slice(0);
      readback.unmap();
      readback.destroy();
      return copy;
    },

    /** Reverse-Z infinite perspective for WebGPU NDC (z: near = 1, infinity = 0). */
    perspectiveReverseZ(fovY, aspect, near) {
      const f = 1 / Math.tan(fovY / 2);
      return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0]);
    },

    lookAt(eye, target, up = [0, 1, 0]) {
      const f = normalize(sub(target, eye));
      const s = normalize(cross(f, up));
      const u = cross(s, f);
      return new Float32Array([
        s[0],
        u[0],
        -f[0],
        0,
        s[1],
        u[1],
        -f[1],
        0,
        s[2],
        u[2],
        -f[2],
        0,
        -dot(s, eye),
        -dot(u, eye),
        dot(f, eye),
        1,
      ]);
    },

    multiply(a, b) {
      const out = new Float32Array(16);
      for (let column = 0; column < 4; column++) {
        for (let row = 0; row < 4; row++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) {
            sum += a[k * 4 + row] * b[column * 4 + k];
          }
          out[column * 4 + row] = sum;
        }
      }
      return out;
    },

    /** Camera basis for a look-at view: forward, right and up unit vectors. */
    basis(eye, target, up = [0, 1, 0]) {
      const forward = normalize(sub(target, eye));
      const right = normalize(cross(forward, up));
      return { forward, right, up: cross(right, forward) };
    },

    rng(seed) {
      let state = seed >>> 0 || 1;
      return () => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state / 4294967296;
      };
    },

    randomBytes(bytes) {
      const data = new Uint8Array(bytes);
      for (let at = 0; at < bytes; at += 65536) {
        crypto.getRandomValues(data.subarray(at, Math.min(bytes, at + 65536)));
      }
      return data;
    },

    progress(message) {
      console.log(`[veg-lab] ${message}`);
    },
  };
})();
