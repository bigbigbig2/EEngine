export function installDispatchProbe({ target, mode }) {
  if (mode !== "split" && mode !== "counts") return;
  const labels = { 342: "LocalVSM/demand_and_allocate", 390: "Refl/TraceCwbvh8", 396: "Refl/HitLightOverflow", 241: "GI/ScreenProbes", 378: "SunShadow/CWBVH-8 active tiles", 393: "Refl/HitLight", 379: "SunShadow/SIGMA-Pyramid" };
  const targets = Array.isArray(target) ? target : [target];
  if (!targets.every(scope => labels[scope])) throw new Error("unsupported probe scope");
  const split = mode === "split";
  const create = GPUDevice.prototype.createBuffer;
  const begin = GPUCommandEncoder.prototype.beginComputePass;
  const finish = GPUCommandEncoder.prototype.finish;
  const seen = new WeakMap();
  const createGroup = GPUDevice.prototype.createBindGroup;
  if (!split) GPUDevice.prototype.createBindGroup = function (spec) {
    const group = createGroup.call(this, spec);
    seen.set(group, Array.from(spec.entries, entry => entry.resource?.buffer).filter(Boolean));
    return group;
  };
  const inputs = new Map([["GI/screen probe params", [0, 64]], ["GI/edge stabilize params", [64, 32]],
    ["HybridRefl/64-bin counters & cursors", [96, 16]], ["HybridRefl/indirect dispatch args", [112, 32]]]);
  const headerBytes = 144;
  if (!split) GPUDevice.prototype.createBuffer = function (spec) {
    return create.call(this, (spec.usage & GPUBufferUsage.INDIRECT) || inputs.has(spec.label) ? { ...spec, usage: spec.usage | GPUBufferUsage.COPY_SRC } : spec);
  };
  let active;
  globalThis.shortProbe = {
    uninstall() {
      if (active) throw new Error("probe still armed");
      GPUDevice.prototype.createBuffer = create;
      GPUDevice.prototype.createBindGroup = createGroup;
      GPUCommandEncoder.prototype.beginComputePass = begin;
      GPUCommandEncoder.prototype.finish = finish;
      delete globalThis.shortProbe;
    },
    arm(device) {
      if (active) throw new Error("probe already armed");
      active = { device, entries: [], sources: new Map(), occurrences: new Map(), done: false };
    },
    async drain() {
      const data = active;
      active = null;
      if (!data.done) throw new Error("probe target was not encoded");
      try {
        await data.readback.mapAsync(GPUMapMode.READ);
        const memory = data.readback.getMappedRange();
        const headers = Object.fromEntries([...data.sources.keys()].map(label => {
          const [offset, bytes] = inputs.get(label);
          return [label, Array.from(new Uint32Array(memory, offset, bytes / 4))];
        }));
        const dispatches = data.entries.map(({ scope, variant, ordinal, occurrence, groups, indirectOffset, buffer }, index) => {
          const entry = { scope, occurrence, ordinal, variant, indirectOffset, buffer, groups, status: "available" };
          if (split) {
            const [start, end] = new BigUint64Array(memory, index * 16, 2);
            return { ...entry, start: String(start), end: String(end), ms: Number(end - start) / 1e6 };
          }
          const args = new Uint32Array(memory, headerBytes + index * 16, 4);
          return { ...entry, groups: groups ?? Array.from(args.slice(0, 3)), word3: groups ? null : args[3] };
        });
        return { headers, dispatches };
      } finally {
        data.readback.destroy();
        data.resolve?.destroy();
        data.queries?.destroy();
      }
    }
  };
  GPUCommandEncoder.prototype.beginComputePass = function (spec) {
    if (!active) return begin.call(this, spec);
    const scope = targets.find(id => spec?.label === labels[id]);
    const counts = !split && spec?.label === "Refl/TraceHiz" && targets.includes(390);
    if (!scope && !counts) return begin.call(this, spec);
    const data = active;
    if (!data.encoder) {
      data.encoder = this;
      const limit = 2048;
      data.capacity = limit / 2;
      data.readback = create.call(data.device, { size: limit * 8 + headerBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      if (split) {
        data.queries = data.device.createQuerySet({ type: "timestamp", count: limit });
        data.resolve = create.call(data.device, { size: limit * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      }
    }
    if (data.encoder !== this || data.done) throw new Error("ambiguous probe encoder");
    const remember = group => {
      for (const buffer of seen.get(group) ?? []) {
        if (!inputs.has(buffer.label)) continue;
        const old = data.sources.get(buffer.label);
        if (old && old !== buffer) throw new Error("ambiguous buffer owner: " + buffer.label);
        data.sources.set(buffer.label, buffer);
      }
    };
    if (counts) {
      const pass = begin.call(this, spec);
      const bind = pass.setBindGroup.bind(pass);
      pass.setBindGroup = (...params) => { remember(params[1]); bind(...params); };
      return pass;
    }
    const occurrence = data.occurrences.get(scope) ?? 0;
    data.occurrences.set(scope, occurrence + 1);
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
      data.entries.push({ scope, buffer: indirect ? args[0].label : null, ordinal: ordinal++, occurrence, variant: pipeline.label || null, groups,
        indirectOffset: indirect ? args[1] : null });
      if (!split && indirect) this.copyBufferToBuffer(args[0], args[1], data.readback, headerBytes + index * 16,
        args[1] + 16 <= args[0].size ? 16 : 12);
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
      setBindGroup(...params) { remember(params[1]); bindings.set(params[0], params); },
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
      for (const [label, source] of active.sources) {
        const [offset, bytes] = inputs.get(label);
        this.copyBufferToBuffer(source, 0, active.readback, offset, bytes);
      }
      active.done = true;
    }
    return finish.apply(this, args);
  };
}
