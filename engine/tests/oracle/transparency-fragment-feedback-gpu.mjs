import assert from "node:assert/strict";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../../.test-dist/shaders/virtual_texture.js";
import { virtualTextureFeedbackLayout } from "../../.test-dist/gpu/VirtualTextureAbi.js";

export async function runTransparencyFragmentFeedbackGpu(device) {
  const pages = 65537,
    layout = virtualTextureFeedbackLayout(pages, 65536, true);
  const feedback = device.createBuffer({
    size: layout.bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const texture = device.createTexture({
    size: [257, 256],
    format: "r32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const header = new Uint32Array(16);
  header.set([
    1,
    pages,
    layout.words,
    layout.capacity,
    0,
    0,
    layout.wanted,
    layout.used,
    layout.union,
    layout.queue,
    layout.important,
  ]);
  header[11] = 1;
  device.queue.writeBuffer(feedback, 0, header);
  const shader = device.createShaderModule({
    code: `${VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL}
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0.5,1);
}
@fragment fn fragment(@builtin(position) p:vec4f)->@location(0) u32 {
 let page=u32(p.x)+u32(p.y)*257u;
 native_vt_important=page%3u==0u;
 native_vt_record(page,1u);native_vt_record(page,1u);
 if page%2u==0u {native_vt_record(page,2u);native_vt_record(page,2u);}
 native_vt_record(0xffffffffu,1u);return page;
}`,
  });
  const empty = device.createBindGroupLayout({ entries: [] });
  const bindings = device.createBindGroupLayout({
    entries: [{ binding: 1, visibility: 2, buffer: { type: "storage" } }],
  });
  const pipeline = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [empty, empty, bindings] }),
    vertex: { module: shader, entryPoint: "vertex" },
    fragment: { module: shader, entryPoint: "fragment", targets: [{ format: "r32uint" }] },
  });
  const read = device.createBuffer({
    size: layout.bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: texture.createView(), loadOp: "clear", storeOp: "store" }],
    });
    pass.setPipeline(pipeline);
    const e = device.createBindGroup({ layout: empty, entries: [] });
    pass.setBindGroup(0, e);
    pass.setBindGroup(1, e);
    pass.setBindGroup(
      2,
      device.createBindGroup({ layout: bindings, entries: [{ binding: 1, resource: { buffer: feedback } }] }),
    );
    pass.draw(3);
    pass.end();
    encoder.copyBufferToBuffer(feedback, 0, read, 0, layout.bytes);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const actual = new Uint32Array(read.getMappedRange());
    assert.equal(actual[4], pages, "unique union count");
    assert.equal(actual[5], 1, "queue overflow remains explicit");
    for (let page = 0; page < pages; page++) {
      assert.ok((actual[layout.wanted + (page >>> 5)] & (1 << (page & 31))) !== 0, `wanted ${page}`);
      assert.equal(
        (actual[layout.used + (page >>> 5)] >>> (page & 31)) & 1,
        page % 2 === 0 ? 1 : 0,
        `used ${page}`,
      );
      assert.equal((actual[layout.important + (page >>> 5)] >>> (page & 31)) & 1,
        page % 3 === 0 ? 1 : 0, `screen importance ${page}`);
    }
    const unique = new Set(actual.slice(layout.queue, layout.queue + layout.capacity));
    assert.equal(unique.size, layout.capacity);
    read.unmap();
    return {
      pages,
      wanted: pages,
      used: 32769,
      queueCapacity: 65536,
      overflow: 1,
      stage: "fragment",
      mailbox: false,
    };
  } finally {
    feedback.destroy();
    texture.destroy();
    read.destroy();
  }
}
