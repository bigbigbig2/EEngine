// Test-only frozen FSR3 reference. Original engine/src/render/passes/fsr3/Fsr3AccumulatePass.ts at 4c1a4d180; SHA256 37624b5f76740ac101972d04083d0837135cf57879b42d7534aab10bcba941ee.
// This file is not a production renderer module.
import { beginNativeComputePass } from "../../../../.test-dist/devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../../../.test-dist/gpu/PreparedPipeline.js";
import { GpuBindGroupCache } from "../../../../.test-dist/gpu/GpuBindGroupResourceCache.js";
import { resolveTextureView } from "../../../../.test-dist/render/RenderTargetViews.js";
import { fsr3AccumulateShader } from "./Fsr3AccumulateShader.mjs";
export class Fsr3AccumulatePass {
    device;
    foliage;
    async preparePipelines() {
        await Promise.all([this.pipeline.prepare()]);
    }
    bindGroups = new GpuBindGroupCache();
    layout;
    pipeline;
    sampler;
    constructor(device, foliage = false) {
        this.device = device;
        this.foliage = foliage;
        this.sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
        const module = device.createShaderModule({
            label: "FSR3 Accumulate",
            code: fsr3AccumulateShader(foliage)
        });
        this.layout = device.createBindGroupLayout({
            entries: [
                ...[0, 1, 2, 3, 4, 5, 6].map((binding) => ({
                    binding,
                    visibility: GPUShaderStage.COMPUTE,
                    texture: { sampleType: "float" }
                })),
                { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
                { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
                { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
                {
                    binding: 10,
                    visibility: GPUShaderStage.COMPUTE,
                    storageTexture: { access: "write-only", format: "rgba16float" }
                },
                ...(foliage
                    ? [{ binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } }]
                    : [])
            ]
        });
        this.pipeline = new PreparedComputePipeline(device, {
            label: "FSR3 Accumulate",
            layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
            compute: { module, entryPoint: "main" }
        });
    }
    addToGraph(graph, input) {
        if (this.foliage && input.foliageRelaxation === undefined) {
            throw new Error("FSR3 foliage rectification requires its coverage producer");
        }
        const builder = graph.add("FSR3/Accumulate", input, (data, resources, context) => {
            const command = context.encoder;
            const bind = this.bindGroups.create(this.device, {
                layout: this.layout,
                entries: [
                    { binding: 0, resource: resolveTextureView(resources.get(data.color)) },
                    { binding: 1, resource: resolveTextureView(resources.get(data.dilatedMotion)) },
                    { binding: 2, resource: resolveTextureView(resources.get(data.lumaInstability)) },
                    { binding: 3, resource: resolveTextureView(resources.get(data.farthestDepthMip1)) },
                    { binding: 4, resource: resolveTextureView(resources.get(data.dilatedReactive)) },
                    { binding: 5, resource: resolveTextureView(resources.get(data.newLocks)) },
                    { binding: 6, resource: resolveTextureView(resources.get(data.previousHistory)) },
                    { binding: 7, resource: resolveTextureView(resources.get(data.exposure)) },
                    { binding: 8, resource: this.sampler },
                    { binding: 9, resource: { buffer: resources.get(data.constants) } },
                    { binding: 10, resource: resolveTextureView(resources.get(currentHistory)) },
                    ...(this.foliage
                        ? [{ binding: 11, resource: resolveTextureView(resources.get(data.foliageRelaxation)) }]
                        : [])
                ]
            });
            const pass = beginNativeComputePass(command, 172, { label: "FSR3 Accumulate" });
            pass.setPipeline(this.pipeline.requirePrepared());
            pass.setBindGroup(0, bind);
            pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
            pass.end();
        });
        for (const resource of [
            input.color,
            input.dilatedMotion,
            input.lumaInstability,
            input.farthestDepthMip1,
            input.dilatedReactive,
            input.newLocks,
            input.previousHistory,
            input.exposure,
            input.constants
        ]) {
            builder.read(resource);
        }
        if (this.foliage) {
            builder.read(input.foliageRelaxation);
        }
        // RCAS reads only RGB. Keep lock in alpha and return the written version,
        // so the graph orders its consumer after this frame's accumulation.
        const currentHistory = builder.write(input.currentHistory);
        return currentHistory;
    }
}
