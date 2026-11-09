// Measurement-only independent source rasterizer. Reads original compressed
// glTF, never cooked leaves/LOD. No production owner or fallback is introduced.
import { MeshoptDecoder } from "meshoptimizer";
const W = 1920,
  H = 1080;
function multiply(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function matrix(n) {
  return n.matrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...(n.translation ?? [0, 0, 0]), 1];
}
function visible(vp, m, lo, hi) {
  const a = multiply(vp, m),
    clips = [];
  for (let k = 0; k < 8; k++) {
    const v = lo.map((x, j) => ((k >> j) & 1 ? hi[j] : x));
    clips.push([0, 1, 2, 3].map((r) => a[r] * v[0] + a[4 + r] * v[1] + a[8 + r] * v[2] + a[12 + r]));
  }
  return ![
    (p) => p[0] < -p[3],
    (p) => p[0] > p[3],
    (p) => p[1] < -p[3],
    (p) => p[1] > p[3],
    (p) => p[2] < 0,
    (p) => p[2] > p[3],
  ].some((test) => clips.every(test));
}
const determinant = (m) =>
  m[0] * (m[5] * m[10] - m[9] * m[6]) -
  m[4] * (m[1] * m[10] - m[9] * m[2]) +
  m[8] * (m[1] * m[6] - m[5] * m[2]);
const encode = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
};
function image(bytes) {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  c.getContext("2d").putImageData(new ImageData(bytes, W, H), 0, 0);
  return c.toDataURL("image/png");
}
function compare(actual, source, near) {
  const delta = new Uint8ClampedArray(W * H * 4),
    depthVis = new Uint8ClampedArray(delta.length),
    rels = [],
    worldErrors = [];
  let sourcePixels = 0,
    actualPixels = 0,
    missing = 0,
    extra = 0,
    both = 0,
    interior = 0,
    interiorMissing = 0;
  for (let i = 0; i < source.length; i++) {
    const a = actual[i],
      b = source[i],
      onA = a > 0,
      onB = b > 0,
      x = i % W,
      y = Math.floor(i / W);
    sourcePixels += onB;
    actualPixels += onA;
    missing += onB && !onA;
    extra += onA && !onB;
    const at = i * 4;
    delta[at + 3] = 255;
    depthVis[at + 3] = 255;
    if (onB) {
      const shade = Math.round(255 / (1 + (near / b) * 0.08));
      depthVis[at] = depthVis[at + 1] = depthVis[at + 2] = shade;
    }
    let inner = onB && x > 2 && y > 2 && x < W - 3 && y < H - 3;
    if (inner)
      for (const d of [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1]) if (source[i + d] <= 0) inner = false;
    if (inner) {
      interior++;
      if (!onA) interiorMissing++;
    }
    if (onA && onB) {
      both++;
      const rel = Math.abs(a - b) / Math.max(a, b);
      rels.push(rel);
      worldErrors.push(Math.abs(near / a - near / b));
      delta[at] = Math.min(255, Math.round(rel * 25500));
      delta[at + 1] = rel < 0.005 ? 35 : 0;
    } else if (onB) {
      delta[at] = 255;
    } else if (onA) {
      delta[at + 2] = 255;
    }
  }
  const distribution = (values) => {
    values.sort((a, b) => a - b);
    return values.length
      ? {
          n: values.length,
          p50: values[Math.ceil(values.length * 0.5) - 1],
          p95: values[Math.ceil(values.length * 0.95) - 1],
          p99: values[Math.ceil(values.length * 0.99) - 1],
          max: values.at(-1),
        }
      : null;
  };
  return {
    summary: {
      sourcePixels,
      actualPixels,
      both,
      missing,
      extra,
      missingFraction: sourcePixels ? missing / sourcePixels : null,
      extraFraction: actualPixels ? extra / actualPixels : null,
      interiorSourcePixels: interior,
      interiorMissingPixels: interiorMissing,
      relativeReverseDepthError: distribution(rels),
      linearViewDepthErrorSceneUnits: distribution(worldErrors),
    },
    differenceImage: image(delta),
    depthImage: image(depthVis),
  };
}
export async function runSourceReference(device, captures) {
  const begin = performance.now();
  await MeshoptDecoder.ready;
  await device.queue.onSubmittedWorkDone();
  // Same document and browser as the normal-render windows, with render loop
  // stopped. This measures host RAF cadence, never counts empty GPU submits.
  const rafTimes = [];
  await new Promise((resolve) => {
    function tick(at) {
      rafTimes.push(at);
      if (rafTimes.length === 121) resolve();
      else requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
  const idleIntervals = rafTimes
    .slice(1)
    .map((at, index) => at - rafTimes[index])
    .sort((a, b) => a - b);
  const idleRaf = {
    samples: idleIntervals.length,
    p50Ms: idleIntervals[59],
    p95Ms: idleIntervals[113],
    maxMs: idleIntervals.at(-1),
    visibility: document.visibilityState,
    renderLoopActive: false,
    gpuSubmissions: 0,
  };
  const input = new URL("/.local/validation/nyx-zorah/extracted/zorah_main_public.v2.gltf", import.meta.url),
    g = await (await fetch(input)).json();
  const nodes = g.scenes[g.scene ?? 0].nodes.map((id) => ({ id, node: g.nodes[id] })),
    byMesh = new Map();
  for (const record of nodes) {
    let a = byMesh.get(record.node.mesh);
    if (!a) byMesh.set(record.node.mesh, (a = []));
    a.push(record);
  }
  let encodedBytes = 0,
    decodedBytes = 0,
    decodedPrimitives = 0,
    sourceTrianglesRead = 0,
    rangeRequests = 0;
  const skips = [],
    pipelineCache = new Map(),
    owned = [];
  const module = device.createShaderModule({
    label: "Independent original-source depth reference",
    code: `
 struct U { vp:mat4x4f, color:vec4f, alpha:vec4f };
 @group(0) @binding(0) var<uniform> u:U;
 struct O { @builtin(position) clip:vec4f, @location(0) world:vec3f };
 @vertex fn vs(@location(0) p:vec3f,@location(1) a:vec4f,@location(2) b:vec4f,@location(3) c:vec4f,@location(4) d:vec4f)->O { let w=mat4x4f(a,b,c,d)*vec4f(p,1);var o:O;o.clip=u.vp*w;o.world=w.xyz;return o; }
 struct F { @location(0) color:vec4f,@location(1) depth:f32 };
 @fragment fn fs(i:O)->F {if(u.alpha.x>0.5&&u.color.a<u.alpha.y){discard;}let n=normalize(cross(dpdx(i.world),dpdy(i.world)));var o:F;o.color=vec4f(n*.5+.5,1);o.depth=i.clip.z;return o; }
 `,
  });
  const pipeline = (twoSided, mirrored) => {
    const k = twoSided + ":" + mirrored;
    let p = pipelineCache.get(k);
    if (!p) {
      p = device.createRenderPipeline({
        layout: "auto",
        vertex: {
          module,
          entryPoint: "vs",
          buffers: [
            { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
            {
              arrayStride: 64,
              stepMode: "instance",
              attributes: [0, 1, 2, 3].map((i) => ({
                shaderLocation: i + 1,
                offset: i * 16,
                format: "float32x4",
              })),
            },
          ],
        },
        fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm" }, { format: "r32float" }] },
        primitive: {
          topology: "triangle-list",
          cullMode: twoSided ? "none" : "back",
          frontFace: mirrored ? "cw" : "ccw",
        },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
      });
      pipelineCache.set(k, p);
    }
    return p;
  };
  const contexts = [];
  for (const capture of captures) {
    const color = device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
      output = device.createTexture({
        size: [W, H],
        format: "r32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
      depth = device.createTexture({
        size: [W, H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    owned.push(color, output, depth);
    contexts.push({
      capture,
      color,
      output,
      depth,
      first: true,
      draws: 0,
      expandedTrianglesDrawn: 0,
      visibleSourcePrimitives: 0,
    });
  }
  async function range(buffer, offset, length) {
    const b = g.buffers[buffer];
    if (!b.uri) throw new Error("Reference attempted virtual decoded fallback buffer");
    const r = await fetch(new URL(b.uri, input), {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    });
    if (r.status !== 206) throw new Error("Source reference requires bounded HTTP Range, got " + r.status);
    const data = new Uint8Array(await r.arrayBuffer());
    if (data.length !== length) throw new Error("Short reference range");
    encodedBytes += data.length;
    rangeRequests++;
    return data;
  }
  async function view(id) {
    const v = g.bufferViews[id],
      e = v.extensions?.EXT_meshopt_compression;
    if (e) {
      const data = await range(e.buffer, e.byteOffset ?? 0, e.byteLength),
        decoded = new Uint8Array(e.count * e.byteStride);
      MeshoptDecoder.decodeGltfBuffer(decoded, e.count, e.byteStride, data, e.mode, e.filter);
      decodedBytes += decoded.length;
      return decoded;
    }
    const data = await range(v.buffer, v.byteOffset ?? 0, v.byteLength);
    decodedBytes += data.length;
    return data;
  }
  const scratch = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  owned.push(scratch);
  try {
    for (const [mesh, records] of byMesh) {
      for (const [primitive, p] of g.meshes[mesh].primitives.entries()) {
        const position = g.accessors[p.attributes.POSITION],
          index = p.indices === undefined ? null : g.accessors[p.indices],
          triangles = (index?.count ?? position.count) / 3;
        if (position.componentType !== 5126 || position.type !== "VEC3" || position.sparse || index?.sparse)
          throw new Error("Unsupported source-reference accessor; refusing approximate decode");
        const selected = contexts.map((context) =>
          records.filter((r) =>
            visible(context.capture.viewProjection, matrix(r.node), position.min, position.max),
          ),
        );
        if (!selected.some((a) => a.length)) {
          skips.push({ mesh, primitive, reason: "all original-node bounds outside all captured frusta" });
          continue;
        }
        const pv = await view(position.bufferView),
          stride = g.bufferViews[position.bufferView].byteStride ?? 12,
          offset = position.byteOffset ?? 0;
        let positions;
        if (stride === 12) positions = pv.subarray(offset, offset + position.count * 12);
        else {
          positions = new Uint8Array(position.count * 12);
          for (let i = 0; i < position.count; i++)
            positions.set(pv.subarray(offset + i * stride, offset + i * stride + 12), i * 12);
        }
        if (positions.length > device.limits.maxBufferSize) throw new RangeError("Original source vertex input exceeds negotiated buffer size");
    const vb = device.createBuffer({
          size: Math.ceil(positions.length / 4) * 4,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(vb, 0, positions);
        let ib, format;
        if (index) {
          const iv = await view(index.bufferView),
            size = { 5121: 1, 5123: 2, 5125: 4 }[index.componentType];
          if (!size) throw new Error("Invalid reference index type");
          let bytes = iv.subarray(index.byteOffset ?? 0, (index.byteOffset ?? 0) + index.count * size);
          if (size === 1) {
            bytes = new Uint16Array(bytes).buffer;
            format = "uint16";
          } else format = size === 2 ? "uint16" : "uint32";
          if (bytes.byteLength > device.limits.maxBufferSize) throw new RangeError("Original source index input exceeds negotiated buffer size");
      ib = device.createBuffer({
            size: Math.ceil(bytes.byteLength / 4) * 4,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
          });
          const aligned = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4);
          aligned.set(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
          device.queue.writeBuffer(ib, 0, aligned);
        }
        decodedPrimitives++;
        sourceTrianglesRead += triangles;
        const mat = g.materials[p.material] ?? {},
          color = mat.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1];
        for (let c = 0; c < contexts.length; c++) {
          const context = contexts[c];
          if (!selected[c].length) continue;
          context.visibleSourcePrimitives++;
          for (const mirror of [false, true]) {
            const list = selected[c].filter((r) => determinant(matrix(r.node)) < 0 === mirror);
            if (!list.length) continue;
            const transforms = new Float32Array(list.flatMap((r) => matrix(r.node))),
              instances = device.createBuffer({
                size: transforms.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
              });
            device.queue.writeBuffer(instances, 0, transforms);
            const data = new Float32Array(24);
            data.set(context.capture.viewProjection);
            data.set(color, 16);
            data.set([mat.alphaMode === "MASK" ? 1 : 0, mat.alphaCutoff ?? 0.5, 0, 0], 20);
            device.queue.writeBuffer(scratch, 0, data);
            const pipe = pipeline(!!mat.doubleSided, mirror),
              bind = device.createBindGroup({
                layout: pipe.getBindGroupLayout(0),
                entries: [{ binding: 0, resource: { buffer: scratch } }],
              });
            const indexCount = index?.count ?? position.count;
            const chunk = 3 * 1000000;
            for (let instance = 0; instance < list.length; instance++)
              for (let first = 0; first < indexCount; first += chunk) {
                const count = Math.min(chunk, indexCount - first);
                const encoder = device.createCommandEncoder({
                    label: "Bounded independent original-source reference; outside performance windows",
                  }),
                  loadOp = context.first ? "clear" : "load",
                  pass = encoder.beginRenderPass({
                    colorAttachments: [
                      {
                        view: context.color.createView(),
                        loadOp,
                        storeOp: "store",
                        clearValue: [0, 0, 0, 1],
                      },
                      {
                        view: context.output.createView(),
                        loadOp,
                        storeOp: "store",
                        clearValue: [0, 0, 0, 0],
                      },
                    ],
                    depthStencilAttachment: {
                      view: context.depth.createView(),
                      depthLoadOp: loadOp,
                      depthStoreOp: "store",
                      depthClearValue: 0,
                    },
                  });
                context.first = false;
                pass.setPipeline(pipe);
                pass.setBindGroup(0, bind);
                pass.setVertexBuffer(0, vb);
                pass.setVertexBuffer(1, instances);
                if (ib) {
                  pass.setIndexBuffer(ib, format);
                  pass.drawIndexed(count, 1, first, 0, instance);
                } else pass.draw(count, 1, first, instance);
                pass.end();
                device.queue.submit([encoder.finish()]);
                await device.queue.onSubmittedWorkDone();
                context.draws++;
                context.expandedTrianglesDrawn += count / 3;
              }
            instances.destroy();
          }
        }
        vb.destroy();
        ib?.destroy();
        if (decodedPrimitives % 25 === 0)
          console.log(
            JSON.stringify({
              phase: "source-reference",
              decodedPrimitives,
              sourceTrianglesRead,
              elapsedMs: performance.now() - begin,
            }),
          );
      }
    }
    const views = [];
    for (const context of contexts) {
      if (context.first) throw new Error("Empty independent reference view");
      const buffers = [0, 1].map(() =>
          device.createBuffer({ size: W * H * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
        ),
        encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: context.color }, { buffer: buffers[0], bytesPerRow: W * 4 }, [
        W,
        H,
      ]);
      encoder.copyTextureToBuffer({ texture: context.output }, { buffer: buffers[1], bytesPerRow: W * 4 }, [
        W,
        H,
      ]);
      device.queue.submit([encoder.finish()]);
      await Promise.all(buffers.map((b) => b.mapAsync(GPUMapMode.READ)));
      const colors = new Uint8ClampedArray(buffers[0].getMappedRange().slice(0)),
        depth = new Float32Array(buffers[1].getMappedRange().slice(0));
      for (const b of buffers) {
        b.unmap();
        b.destroy();
      }
      const actual = new Float32Array(
        await (
          await fetch(
            new URL(
              context.capture.actualDepthUrl ?? "./" + context.capture.station.name + "-depth.f32",
              import.meta.url,
            ),
          )
        ).arrayBuffer(),
      );
      views.push({
        name: context.capture.station.name,
        station: context.capture.station,
        draws: context.draws,
        expandedTrianglesDrawn: context.expandedTrianglesDrawn,
        visibleSourcePrimitives: context.visibleSourcePrimitives,
        ...compare(actual, depth, context.capture.near),
        sourceImage: image(colors),
        sourceDepthBase64: encode(new Uint8Array(depth.buffer)),
      });
    }
    return {
      profile:
        "Independent original-source indexed triangle raster, exact world placement, conservative frustum rejection only, original two-sided/mirrored winding and constant alpha-mask; reverse-Z depth/coverage comparison at production SSE2",
      limitations: [
        "Source color image encodes geometric face normals; it is not a full native material photometric reference.",
        "BLEND is included geometrically; translucent compositing and authored/smoothed material normal correctness are not certified by this depth comparison.",
        "No quality pass threshold is inferred from zero GPU errors or from these descriptive differences.",
      ],
      idleRaf,
      wallMs: performance.now() - begin,
      decodedPrimitives,
      sourceTrianglesRead,
      encodedBytes,
      decodedBytes,
      rangeRequests,
      skippedOutsideFrustumPrimitives: skips.length,
      views,
    };
  } finally {
    for (const item of owned) item.destroy();
  }
}
