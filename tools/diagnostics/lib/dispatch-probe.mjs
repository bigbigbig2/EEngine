export function installDispatchProbe({ target, mode }) {
  if (mode !== "split" && mode !== "counts") return;
  const labels = { 241: "GI/ScreenProbes", 378: "SunShadow/CWBVH-8 active tiles", 393: "Refl/HitLight", 379: "SunShadow/SIGMA-Pyramid" };
  if (!labels[target]) throw new Error("unsupported probe scope");
  const split = mode === "split";
  const create = GPUDevice.prototype.createBuffer;
  const begin = GPUCommandEncoder.prototype.beginComputePass;
  const finish = GPUCommandEncoder.prototype.finish;
  if (!split) GPUDevice.prototype.createBuffer = function (spec) {
    return create.call(this, spec.usage & GPUBufferUsage.INDIRECT ? { ...spec, usage: spec.usage | GPUBufferUsage.COPY_SRC } : spec);
  };
  let active;
  globalThis.shortProbe = {
    uninstall() {
      if (active) throw new Error("probe still armed");
      GPUDevice.prototype.createBuffer = create;
      GPUCommandEncoder.prototype.beginComputePass = begin;
      GPUCommandEncoder.prototype.finish = finish;
      delete globalThis.shortProbe;
    },
    arm(device) {
      if (active) throw new Error("probe already armed");
      active = { device, entries: [], occurrences: 0, done: false };
    },
    async drain() {
      const data = active;
      active = null;
      if (!data.done) throw new Error("probe target was not encoded");
      try {
        await data.readback.mapAsync(GPUMapMode.READ);
        const memory = data.readback.getMappedRange();
        return data.entries.map(({ variant, ordinal, occurrence, groups, indirectOffset }, index) => {
          const entry = { scope: target, occurrence, ordinal, variant, indirectOffset, groups, status: "available" };
          if (split) {
            const [start, end] = new BigUint64Array(memory, index * 16, 2);
            return { ...entry, start: String(start), end: String(end), ms: Number(end - start) / 1e6 };
          }
          return { ...entry, groups: groups ?? Array.from(new Uint32Array(memory, index * 16, 3)) };
        });
      } finally {
        data.readback.destroy();
        data.resolve?.destroy();
        data.queries?.destroy();
      }
    }
  };
  GPUCommandEncoder.prototype.beginComputePass = function (spec) {
    if (!active || spec?.label !== labels[target]) return begin.call(this, spec);
    const data = active;
    if (!data.encoder) {
      data.encoder = this;
      const limit = 2048;
      data.capacity = limit / 2;
      data.readback = create.call(data.device, { size: limit * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      if (split) {
        data.queries = data.device.createQuerySet({ type: "timestamp", count: limit });
        data.resolve = create.call(data.device, { size: limit * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      }
    }
    if (data.encoder !== this || data.done) throw new Error("ambiguous probe encoder");
    const occurrence = data.occurrences++;
    const parent = spec.timestampWrites;
    if (!parent) throw new Error("scope has no native timestamps");
    const edge = key => begin.call(this, { label: spec.label, timestampWrites: { querySet: parent.querySet, [key]: parent[key] } }).end();
    edge("beginningOfPassWriteIndex");
    let pipeline;
    let ordinal = 0;
    const bindings = new Map();
    const dispatch = (indirect, args) => {
      const index = data.entries.length;
      if (index >= data.capacity) throw new Error("dispatch capacity exceeded");
      const groups = indirect ? null : [args[0], args[1] ?? 1, args[2] ?? 1];
      data.entries.push({ ordinal: ordinal++, occurrence, variant: pipeline.label || null, groups,
        indirectOffset: indirect ? args[1] : null });
      if (!split && indirect) this.copyBufferToBuffer(args[0], args[1], data.readback, index * 16, 12);
      const pass = begin.call(this, split ? { timestampWrites: { querySet: data.queries,
        beginningOfPassWriteIndex: 2 * index, endOfPassWriteIndex: 2 * index + 1 } } : {});
      pass.setPipeline(pipeline);
      for (const params of bindings.values()) pass.setBindGroup(...params);
      if (indirect) pass.dispatchWorkgroupsIndirect(...args);
      else pass.dispatchWorkgroups(...args);
      pass.end();
    };
    return {
      setPipeline(value) { pipeline = value; },
      setBindGroup(...params) { bindings.set(params[0], params); },
      dispatchWorkgroups(...args) { dispatch(false, args); },
      dispatchWorkgroupsIndirect(...args) { dispatch(true, args); },
      end() { edge("endOfPassWriteIndex"); }
    };
  };
  GPUCommandEncoder.prototype.finish = function (...args) {
    if (active?.encoder === this) {
      const size = active.entries.length * 16;
      if (!size) throw new Error("empty probe pass");
      if (split) {
        this.resolveQuerySet(active.queries, 0, size / 8, active.resolve, 0);
        this.copyBufferToBuffer(active.resolve, 0, active.readback, 0, size);
      }
      active.done = true;
    }
    return finish.apply(this, args);
  };
}
