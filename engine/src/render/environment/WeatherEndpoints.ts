import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { WEATHER_ENDPOINTS_WGSL } from "../../shaders/weather_endpoints.js";
import { cloudEntries, type CloudSelection } from "./CloudResources.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { WEATHER_REDUCTION_WGSL, weatherWord } from "../../devtools/WeatherMetrics.js";

export class WeatherEndpoints {
  private readonly stages: readonly PreparedComputePipeline[];
  private diagnosticStages?: readonly PreparedComputePipeline[];

  constructor(private readonly device: GPUDevice) {
    const module = device.createShaderModule({ code: WEATHER_ENDPOINTS_WGSL });
    this.stages = ["classify", "prepare", "integrate"].map(
      (entryPoint) =>
        new PreparedComputePipeline(device, {
          label: `Weather/opaque endpoint ${entryPoint}`,
          layout: "auto",
          compute: { module, entryPoint }
        })
    );
  }

  async prepare(): Promise<void> {
    await Promise.all(this.stages.map((pipeline) => pipeline.prepare()));
  }

  async prepareDiagnostics(): Promise<void> {
    if (!this.diagnosticStages) {
      const code =
        WEATHER_ENDPOINTS_WGSL.replace(
          "@compute @workgroup_size(8, 8)\nfn classify(@builtin(global_invocation_id) id: vec3u)",
          "fn classify_pixel(id: vec3u)"
        )
          .replace(
            "@compute @workgroup_size(64)\nfn integrate(@builtin(global_invocation_id) id: vec3u)",
            "fn integrate_pixel(id: vec3u)"
          )
          .replace(
            "      let optics = fog_camera_prefix",
            "      endpoint_work.x++;\n      let optics = fog_camera_prefix"
          )
          .replace(
            "        let slot = atomicAdd(&queue.count, 1u);",
            "        resolve_work.x++;\n        let slot = atomicAdd(&queue.count, 1u);"
          )
          .replace(
            "if intervals.count==0u { return cloud_air",
            "if intervals.count==0u { resolve_work.w++; return cloud_air"
          )
          .replace(
            "return cloud_segment(start,direction,maximum,trans,scattering,higher,s);",
            "resolve_work.y++; return cloud_segment(start,direction,maximum,trans,scattering,higher,s);"
          )
          .replace("  let full_intervals=", "  resolve_work.z++;\n  let full_intervals=") +
        WEATHER_REDUCTION_WGSL +
        `
var<private> resolve_work: vec4u;
var<private> endpoint_work: vec4u;
@compute @workgroup_size(8, 8)
fn classify(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  classify_pixel(id);
  weather_publish(lane, ${weatherWord("resolveDepthFallback")}u, resolve_work);
  weather_publish(lane, ${weatherWord("reservedQ2a")}u, endpoint_work);
}
@compute @workgroup_size(64)
fn integrate(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  integrate_pixel(id);
  weather_publish(lane, ${weatherWord("resolveDepthFallback")}u, resolve_work);
}
`;
      const module = this.device.createShaderModule({ code });
      this.diagnosticStages = ["classify", "prepare", "integrate"].map(
        (entryPoint) =>
          new PreparedComputePipeline(this.device, {
            label: `Weather/opaque endpoint diagnostic ${entryPoint}`,
            layout: "auto",
            compute: { module, entryPoint }
          })
      );
    }
    await Promise.all(this.diagnosticStages.map((pipeline) => pipeline.prepare()));
  }

  encode(
    command: GPUCommandContext,
    input: {
      width: number;
      height: number;
      camera: GPUBuffer;
      depth: GPUTextureView;
      luminance: GPUTextureView;
      transmission: GPUTextureView;
      outputLuminance: GPUTextureView;
      outputTransmission: GPUTextureView;
      selection: CloudSelection;
      parameters: GPUBuffer;
      table: GPUBuffer;
      prefix: GPUBuffer;
      air: readonly GPUTextureView[];
      sampler: GPUSampler;
    }
  ): { readonly queue: GPUBuffer; readonly indirect: GPUBuffer } {
    const bytes = 32 + input.width * input.height * 4;
    if (bytes > this.device.limits.maxStorageBufferBindingSize || bytes > this.device.limits.maxBufferSize) {
      throw new RangeError("Weather endpoint queue exceeds complete pixel capacity");
    }
    const queue = command.allocateTransientBuffer(GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, bytes);
    const indirect = command.allocateTransientBuffer(GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT, 16);
    command.clearBuffer(queue, 0, 32);
    const entries: GPUBindGroupEntry[] = [
      ...(command.diagnostics?.weatherCounterBuffer
        ? [{ binding: 33, resource: { buffer: command.diagnostics.weatherCounterBuffer } }]
        : []),
      { binding: 0, resource: { buffer: input.camera } },
      { binding: 1, resource: input.depth },
      { binding: 2, resource: input.luminance },
      { binding: 3, resource: input.transmission },
      { binding: 4, resource: input.outputLuminance },
      { binding: 5, resource: input.outputTransmission },
      { binding: 6, resource: { buffer: queue } },
      { binding: 7, resource: { buffer: indirect } },
      ...cloudEntries(input.selection, 8),
      ...input.air.map((resource, index) => ({ binding: 15 + index, resource })),
      { binding: 18, resource: input.sampler },
      { binding: 28, resource: { buffer: input.parameters } },
      { binding: 29, resource: { buffer: input.table } },
      { binding: 30, resource: { buffer: input.prefix } }
    ];
    const bindings = [
      [0, 1, 2, 3, 4, 5, 6, 8, 28, 34],
      [6, 7],
      [0, 1, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 28, 29, 30, 31, 34]
    ];
    for (let index = 0; index < this.stages.length; index++) {
      const diagnostic = command.diagnostics?.weatherCounterBuffer && index !== 1;
      const pipeline = (diagnostic ? this.diagnosticStages![index]! : this.stages[index]!).requirePrepared();
      const pass = beginNativeComputePass(command, index === 2 ? 303 : 302, {
        label: `Weather/opaque endpoints ${index}`
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: entries.filter(
            (entry) => bindings[index]!.includes(entry.binding) || (diagnostic && entry.binding === 33)
          )
        })
      );
      if (index === 0) {
        pass.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8));
      } else if (index === 1) {
        pass.dispatchWorkgroups(1);
      } else {
        pass.dispatchWorkgroupsIndirect(indirect, 0);
      }
      pass.end();
    }
    return { queue, indirect };
  }
}
