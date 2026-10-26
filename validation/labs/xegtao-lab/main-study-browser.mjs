// Diagnostic-only shader counterfactuals. None is a production quality profile.
function replaceOnce(source, from, to) {
  if (!source.includes(from)) throw new Error(`Main study anchor missing: ${from.slice(0, 80)}`);
  return source.replace(from, to);
}

function unroll(source, variable, count, bound) {
  const start = source.indexOf(`for (var ${variable} = 0u; ${variable} < ${bound}; ${variable}++) {`);
  if (start < 0) throw new Error(`Main study missing ${variable} loop`);
  const open = source.indexOf('{', start);
  let level = 1, end = open + 1;
  while (level > 0 && end < source.length) {
    if (source[end] === '{') level++;
    if (source[end] === '}') level--;
    end++;
  }
  const body = source.slice(open + 1, end - 1);
  const copies = Array.from({ length: count }, (_, i) => `{\nlet ${variable} = ${i}u;\n${body}\n}`).join('\n');
  return source.slice(0, start) + copies + source.slice(end);
}

export function mainStudyVariants(baseline, quality) {
  const steps = quality === 'high' ? 3 : 2;
  const square = replaceOnce(baseline,
    'pow((f32(step) + step_noise) / f32(XE_STEPS), xe.main.x)',
    '((f32(step) + step_noise) / f32(XE_STEPS)) * ((f32(step) + step_noise) / f32(XE_STEPS))');
  const thinOff = (code) => replaceOnce(replaceOnce(code,
    `select(distance0,\n        length(vec3f(delta0.xy, delta0.z * (1.0 + xe.main.y))), xe.main.y > 0.0)`, 'distance0'),
    `select(distance1,\n        length(vec3f(delta1.xy, delta1.z * (1.0 + xe.main.y))), xe.main.y > 0.0)`, 'distance1');
  const defaults = thinOff(square);
  const shiftMips = (code) => replaceOnce(code,
    'vec2u(xe.viewport.xy) / divisor', 'vec2u(xe.viewport.xy) >> vec2u(mip)');
  const stepUnroll = unroll(defaults, 'step', steps, 'XE_STEPS');
  const allUnroll = unroll(stepUnroll, 'slice', steps, 'XE_SLICES');
  const thinStep = unroll(thinOff(baseline), 'step', steps, 'XE_STEPS');
  const thinBranch = replaceOnce(baseline, `let falloff_dist0 = select(distance0,
        length(vec3f(delta0.xy, delta0.z * (1.0 + xe.main.y))), xe.main.y > 0.0);
      let falloff_dist1 = select(distance1,
        length(vec3f(delta1.xy, delta1.z * (1.0 + xe.main.y))), xe.main.y > 0.0);`,
    `var falloff_dist0 = distance0;
      var falloff_dist1 = distance1;
      if (xe.main.y > 0.0) {
        falloff_dist0 = length(vec3f(delta0.xy, delta0.z * (1.0 + xe.main.y)));
        falloff_dist1 = length(vec3f(delta1.xy, delta1.z * (1.0 + xe.main.y)));
      }`);
  const earlyDot = (code) => replaceOnce(replaceOnce(code,
    'dot(horizon_vec0, view_vec)', 'dot(delta0, view_vec) / distance0'),
    'dot(horizon_vec1, view_vec)', 'dot(delta1, view_vec) / distance1');
  const group = (name, code, x, y) => ({ name, equivalent: true, groupSize: [x,y],
    code: replaceOnce(code, '@workgroup_size(8, 8)', `@workgroup_size(${x}, ${y})`) });
  const pointSample = (code, aligned) => {
    code = replaceOnce(code, 'fn xe_depth_sample(uv: vec2f, mip: u32) -> f32 {',
      `@group(0) @binding(7) var depth_point_clamp: sampler;
fn xe_depth_sample(uv: vec2f, mip: u32) -> f32 {`);
    return replaceOnce(code, `  let at = vec2i(floor(uv * vec2f(xe_logical_size(mip))));
  return xe_depth_at(at, mip);`, aligned ? `
  if (all((vec2u(xe.viewport.xy) & vec2u(15u)) == vec2u(0u))) {
    return textureSampleLevel(depth_mips, depth_point_clamp, uv, f32(mip)).x;
  }
  let at = vec2i(floor(uv * vec2f(xe_logical_size(mip))));
  return xe_depth_at(at, mip);` : `
  let logical = vec2f(xe_logical_size(mip));
  let physical = vec2f(textureDimensions(depth_mips, i32(mip)));
  let sample_uv = min(uv * (logical / physical), (logical - 0.5) / physical);
  return textureSampleLevel(depth_mips, depth_point_clamp, sample_uv, f32(mip)).x;`);
  };
  const pointRootScale = (code) => replaceOnce(pointSample(code, false),
    'let physical = vec2f(textureDimensions(depth_mips, i32(mip)));\n  let sample_uv = min(uv * (logical / physical), (logical - 0.5) / physical);',
    `let inverse_physical = vec2f(f32(1u << mip)) / vec2f((vec2u(xe.viewport.xy) + vec2u(15u)) & ~vec2u(15u));
  let sample_uv = min(uv * (logical * inverse_physical), (logical - 0.5) * inverse_physical);`);
  const edgeGather = (code) => {
    code = replaceOnce(code, 'fn xe_depth_sample(uv: vec2f, mip: u32) -> f32 {',
      '@group(0) @binding(7) var depth_point_clamp: sampler;\nfn xe_depth_sample(uv: vec2f, mip: u32) -> f32 {');
    return replaceOnce(code, `  let center_depth = xe_depth_at(at, 0u);
  let left_depth = xe_depth_at(at + vec2i(-1, 0), 0u);
  let right_depth = xe_depth_at(at + vec2i(1, 0), 0u);
  let top_depth = xe_depth_at(at + vec2i(0, -1), 0u);
  let bottom_depth = xe_depth_at(at + vec2i(0, 1), 0u);`, `
  let edge_uv = vec2f(pixel) / vec2f(textureDimensions(depth_mips, 0));
  let edge_ul = textureGather(0, depth_mips, depth_point_clamp, edge_uv);
  let edge_br = textureGather(0, depth_mips, depth_point_clamp, edge_uv, vec2i(1, 1));
  let center_depth = edge_ul.y;
  let left_depth = edge_ul.x;
  let right_depth = edge_br.z;
  let top_depth = edge_ul.z;
  let bottom_depth = edge_br.x;`);
  };
  const noDepth = replaceOnce(replaceOnce(baseline,
    'xe_depth_sample(uv0, mip)', 'center_depth'), 'xe_depth_sample(uv1, mip)', 'center_depth');
  const horizonStart = baseline.indexOf('      let sample0 = xe_view_position');
  const horizonEnd = baseline.indexOf('      horizon1 = max(horizon1, sample_cos1);') +
    '      horizon1 = max(horizon1, sample_cos1);'.length;
  if (horizonStart < 0 || horizonEnd < horizonStart) throw new Error('Main study horizon anchors missing');
  const noHorizon = baseline.slice(0, horizonStart) + `
      horizon0 = max(horizon0, xe_depth_sample(uv0, mip) * 0.01);
      horizon1 = max(horizon1, xe_depth_sample(uv1, mip) * 0.01);` + baseline.slice(horizonEnd);
  const integralStart = baseline.indexOf('    let h0 = -xe_fast_acos(horizon1);');
  const integralEnd = baseline.indexOf('    visibility += projected_length * (arc0 + arc1);') +
    '    visibility += projected_length * (arc0 + arc1);'.length;
  const noIntegral = baseline.slice(0, integralStart) +
    '    visibility += projected_length * (horizon0 + horizon1) * 0.5;' + baseline.slice(integralEnd);
  return [
    { name: 'baseline', code: baseline, equivalent: true },
    { name: 'distribution-square', code: square, equivalent: true },
    { name: 'thin-zero', code: thinOff(baseline), equivalent: true },
    { name: 'default-math', code: defaults, equivalent: true },
    { name: 'mip-shift', code: shiftMips(baseline), equivalent: true },
    { name: 'defaults-mip-shift', code: shiftMips(defaults), equivalent: true },
    { name: 'default-step-unroll', code: stepUnroll, equivalent: true },
    { name: 'default-all-unroll', code: allUnroll, equivalent: true },
    { name: 'dynamic-step-unroll', code: unroll(baseline, 'step', steps, 'XE_STEPS'), equivalent: true },
    { name: 'thin-step-unroll', code: thinStep, equivalent: true },
    { name: 'thin-uniform-branch', code: thinBranch, equivalent: true },
    { name: 'thin-branch-step', code: unroll(thinBranch, 'step', steps, 'XE_STEPS'), equivalent: true },
    { name: 'point-sampler', code: pointSample(baseline, false), equivalent: true, sampler: true },
    { name: 'point-aligned-branch', code: pointSample(baseline, true), equivalent: true, sampler: true },
    { name: 'thin-point-sampler', code: pointSample(thinBranch, false), equivalent: true, sampler: true },
    { name: 'thin-point-aligned', code: pointSample(thinBranch, true), equivalent: true, sampler: true },
    { name: 'point-root-scale', code: pointRootScale(baseline), equivalent: true, sampler: true },
    { name: 'thin-point-root-scale', code: pointRootScale(thinBranch), equivalent: true, sampler: true },
    { name: 'source-edge-gather', code: edgeGather(baseline), equivalent: true, sampler: true },
    { name: 'thin-edge-gather', code: edgeGather(thinBranch), equivalent: true, sampler: true },
    { name: 'dot-before-div', code: earlyDot(baseline), equivalent: true },
    { name: 'default-step-dot', code: earlyDot(stepUnroll), equivalent: true },
    group('baseline-16x4', baseline, 16,4),
    group('baseline-16x8', baseline, 16,8),
    group('baseline-32x2', baseline, 32,2),
    group('baseline-8x16', baseline, 8,16),
    group('default-step-16x4', stepUnroll, 16,4),
    group('default-step-16x8', stepUnroll, 16,8),
    group('default-step-32x2', stepUnroll, 32,2),
    group('thin-step-16x4', thinStep, 16,4),
    group('thin-step-16x8', thinStep, 16,8),
    { name: 'ablation-center-depth', code: noDepth, equivalent: false },
    { name: 'ablation-depth-only-horizon', code: noHorizon, equivalent: false },
    { name: 'ablation-linear-integral', code: noIntegral, equivalent: false },
  ];
}

export async function runMainStudy(renderer, renderOnce, mainWgsl, resolveTextureView, quality = 'high', production = null) {
  const device = renderer.device;
  if (!device.features.has('timestamp-query')) throw new Error('Main study requires real GPU timestamps');
  const [width, height] = renderer.resolutionEvidence().internal;
  const variants = mainStudyVariants(mainWgsl(quality), quality);
  if (production) variants.push({ name: 'production', equivalent: true, ...production });
  const rounds = 41, warmups = 3;
  const resources = [];
  const own = (value) => { resources.push(value); return value; };
  const pitch = Math.ceil(width / 256) * 256;
  const texture = (name) => own(device.createTexture({ label: name, size: [width, height],
    format: 'r8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC }));
  const readback = (size) => own(device.createBuffer({ size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
  const timestamps = own(device.createQuerySet({ type: 'timestamp', count: variants.length * rounds * 2 }));
  const queryBytes = timestamps.count * 8;
  const resolved = own(device.createBuffer({ size: queryBytes,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }));
  const queryReadback = readback(queryBytes);
  const pointClamp = device.createSampler({ addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
    minFilter: 'nearest', magFilter: 'nearest', mipmapFilter: 'nearest' });
  const sampledLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ...['depth', 'uint', 'unfilterable-float', 'uint'].map((sampleType, i) =>
      ({ binding: i+1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType } })),
    ...[5,6].map(binding => ({ binding, visibility: GPUShaderStage.COMPUTE,
      storageTexture: { format: 'r8unorm', access: 'write-only' } })),
    { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'non-filtering' } },
  ] });
  for (const variant of variants) {
    variant.pipeline = await device.createComputePipelineAsync({
      layout: variant.sampler ? device.createPipelineLayout({ bindGroupLayouts: [sampledLayout] }) : 'auto', compute: {
      module: device.createShaderModule({ label: `AO Main study/${variant.name}`, code: variant.code }), entryPoint: 'main' } });
    variant.raw = texture(`${variant.name}/raw`);
    variant.edges = texture(`${variant.name}/edges`);
    variant.rawReadback = readback(pitch * height);
    variant.edgeReadback = readback(pitch * height);
  }
  let encoded = false;
  let scopeOpen = false;
  const owner = renderer._xeGtaoMain;
  const original = owner.addToGraph;
  device.pushErrorScope('validation');
  scopeOpen = true;
  try {
    owner.addToGraph = function(graph, input) {
      const result = original.call(this, graph, input);
      const prepared = input.prepared;
      const lut = graph.import_resource('AO Main study/Hilbert', { kind: 'imported' }, owner.hilbertLut);
      const observe = graph.add('AO Main study/replay same prepared inputs', {}, (_data, values, context) => {
        if (encoded) return;
        encoded = true;
        const encoder = context.encoder.gpu_encoder;
        for (const variant of variants) {
          variant.bindings = device.createBindGroup({ layout: variant.pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: values.get(prepared.constants) } },
            { binding: 1, resource: resolveTextureView(values.get(prepared.depth)) },
            { binding: 2, resource: resolveTextureView(values.get(prepared.normal)) },
            { binding: 3, resource: resolveTextureView(values.get(prepared.viewDepth)) },
            { binding: 4, resource: resolveTextureView(values.get(lut)) },
            { binding: 5, resource: variant.raw.createView() },
            { binding: 6, resource: variant.edges.createView() },
            ...(variant.sampler ? [{ binding: 7, resource: pointClamp }] : []),
          ] });
        }
        let query = 0;
        for (let round = -warmups; round < rounds; round++) {
          // Rotate and reverse order to avoid always favoring the same position.
          const order = variants.map((_, i) => (i + round + warmups) % variants.length);
          if (round & 1) order.reverse();
          for (const index of order) {
            const variant = variants[index];
            const begin = query;
            const pass = encoder.beginComputePass({ label: `AO Main study/${variant.name}`,
              ...(round >= 0 ? { timestampWrites: { querySet: timestamps,
                beginningOfPassWriteIndex: query++, endOfPassWriteIndex: query++ } } : {}) });
            pass.setPipeline(variant.pipeline); pass.setBindGroup(0, variant.bindings);
            const [groupX, groupY] = variant.groupSize ?? [8,8];
            pass.dispatchWorkgroups(Math.ceil(width / groupX), Math.ceil(height / groupY)); pass.end();
            if (round >= 0) (variant.queries ??= []).push(begin);
          }
        }
        encoder.resolveQuerySet(timestamps, 0, timestamps.count, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, queryReadback, 0, queryBytes);
        for (const variant of variants) for (const [tex, cpu] of [[variant.raw, variant.rawReadback], [variant.edges, variant.edgeReadback]]) {
          encoder.copyTextureToBuffer({ texture: tex }, { buffer: cpu, bytesPerRow: pitch }, [width, height]);
        }
      });
      for (const value of [prepared.constants, prepared.depth, prepared.normal, prepared.viewDepth, lut]) observe.read(value);
      observe.make_side_effect();
      return result;
    };
    renderer.setAmbientOcclusionSettings({ quality });
    await device.queue.onSubmittedWorkDone();
    renderer._graphCache.destroy();
    renderer.resize(width, height, true);
    for (let attempt = 0; attempt < 100 && !encoded; attempt++) {
      renderOnce();
      await device.queue.onSubmittedWorkDone();
      if (!encoded) await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (!encoded) throw new Error('Main study graph did not encode');
    await device.queue.onSubmittedWorkDone();
    const scope = await device.popErrorScope();
    scopeOpen = false;
    if (scope) throw new Error(scope.message);
    await queryReadback.mapAsync(GPUMapMode.READ);
    const ticks = new BigUint64Array(queryReadback.getMappedRange());
    const read = async (buffer) => {
      await buffer.mapAsync(GPUMapMode.READ);
      const padded = new Uint8Array(buffer.getMappedRange());
      const bytes = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) bytes.set(padded.subarray(y * pitch, y * pitch + width), y * width);
      buffer.unmap(); return bytes;
    };
    const diff = (a, b) => {
      let max = 0, sum = 0, changed = 0;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]); max = Math.max(max, d); sum += d; changed += Number(d > 0);
      }
      return { max, mean: sum / a.length, changed };
    };
    const baselineRaw = await read(variants[0].rawReadback), baselineEdges = await read(variants[0].edgeReadback);
    const results = [];
    for (const variant of variants) {
      const ms = variant.queries.map(i => Number(ticks[i + 1] - ticks[i]) / 1e6).sort((a,b) => a-b);
      results.push({ name: variant.name, equivalent: variant.equivalent, groupSize: variant.groupSize ?? [8,8], shaderBytes: variant.code.length,
        count: ms.length, p50: ms[Math.floor(ms.length * .5)], p95: ms[Math.floor(ms.length * .95)],
        min: ms[0], max: ms.at(-1),
        rawDifference: diff(await read(variant.rawReadback), baselineRaw),
        edgeDifference: diff(await read(variant.edgeReadback), baselineEdges) });
    }
    queryReadback.unmap();
    return { quality, width, height, rounds, warmups, results,
      note: 'Same prepared Bistro inputs, rotated counterfactual order; cached replay, not additive stage costs or whole-frame speedup.' };
  } finally {
    owner.addToGraph = original;
    // Retire the observer graph before resuming the normal example.
    await device.queue.onSubmittedWorkDone();
    renderer._graphCache.destroy();
    renderer.resize(width, height, true);
    if (scopeOpen) await device.popErrorScope();
    for (const resource of resources) resource.destroy();
  }
}
