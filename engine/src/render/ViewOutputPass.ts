import { PreparedRenderPipeline } from "../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { beginNativeRenderPass } from "../devtools/NativeScopes.js";

const SOURCE = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var<uniform> origin: vec2u;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return textureLoad(image, vec2i(vec2u(p.xy) - origin), 0);
}
`;

/** Sub-viewports and multi-View canvases stage color. Canvas presentation is
 * deferred until all asynchronous View preparation finishes. Single full-target
 * Views still write directly. All programs are format-shared. */
export class ViewOutputPass {
  private readonly pipelines = new Map<GPUTextureFormat, PreparedRenderPipeline>();
  private readonly origins: GPUBuffer;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.origins = device.createBuffer({
      label: "View/output origin",
      size: 8,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.origins, "ViewOutputPass", "resident");
  }

  prepare(format: GPUTextureFormat): Promise<void> {
    let pipeline = this.pipelines.get(format);
    if (!pipeline) {
      const module = this.device.createShaderModule({ code: SOURCE, label: "View/output" });
      pipeline = new PreparedRenderPipeline(this.device, {
        label: "View/output",
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list" }
      });
      this.pipelines.set(format, pipeline);
    }
    return pipeline.prepare();
  }

  encode(
    command: GPUCommandContext,
    source: GPUTexture,
    target: GPUTexture,
    viewport: Readonly<{ x: number; y: number; width: number; height: number }>
  ): void {
    const pipeline = this.pipelines.get(target.format)!.requirePrepared();
    const origin = new Uint32Array([viewport.x, viewport.y]);
    command.writeBuffer(this.origins, 0, origin.buffer, 0, origin.byteLength);
    const group = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: source.createView() },
        { binding: 1, resource: { buffer: this.origins } }
      ]
    });
    const pass = beginNativeRenderPass(command, 356, {
      label: "View/viewport output",
      colorAttachments: [{ view: target.createView(), loadOp: "load", storeOp: "store" }]
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(3);
    pass.end();
  }

  destroy(): void {
    this.accounting?.destroyedPhysical(this.origins);
    this.origins.destroy();
  }
}
