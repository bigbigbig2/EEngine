// Historical independent SDF ray reference; no production imports. Original source retained from 004b38596.
// TypeScript-to-ES2022 conversion only; geometry, tracing and material constants remain unchanged.
import { beginNativeComputePass } from "../../../.test-dist/devtools/NativeScopes.js";
import { PipelineCompilationQueue } from "../../../.test-dist/gpu/PipelineCompilationQueue.js";
import { GI_WORLD_TRACE_BATCH_WGSL, GI_WORLD_TRACE_HIT_BYTES, GI_WORLD_TRACE_RAY_BYTES, GI_WORLD_TRACE_WORKGROUP } from "./gi-world-sdf-legacy-trace.mjs";
const pipelines = new WeakMap();
async function compile(device) {
    let pending = pipelines.get(device);
    if (pending === undefined) {
        const module = device.createShaderModule({ label: "GI world trace", code: GI_WORLD_TRACE_BATCH_WGSL });
        const compileQueue = PipelineCompilationQueue.forDevice(device);
        pending = compileQueue.run(() => device.createComputePipelineAsync({ label: "GI world trace batch", layout: "auto",
            compute: { module, entryPoint: "gi_world_trace_batch" } }), "GI/world trace batch").then((batch) => ({ batch }));
        pipelines.set(device, pending);
        void pending.catch(() => { pipelines.delete(device); });
    }
    return pending;
}
/**
 * G1 step 3 validation-only owner: dispatches `gi_world_trace_batch` (gi_world_trace.ts)
 * against a `GiWorldSdf`'s page tables and atlases. NOT a production consumer — the
 * shared `gi_world_trace` WGSL function (anchor A2) is meant to be called directly,
 * inline, by a real consumer (G2's screen probe, G4a's SSSR fallback); this class exists
 * only so the `gi-sdf-trace` oracle has something to dispatch and read back.
 */
export class GiWorldTrace {
    device;
    pipeline = null;
    pipelinePending = null;
    stopped = false;
    constructor(device) {
        this.device = device;
    }
    static async create(device) {
        const owner = new GiWorldTrace(device);
        owner.pipelinePending = compile(device).then((pipelines) => {
            if (owner.stopped)
                return;
            owner.pipeline = pipelines.batch;
        }, () => undefined).finally(() => { owner.pipelinePending = null; });
        await owner.pipelinePending;
        return owner;
    }
    /** Traces `count` rays (packed `GI_WORLD_TRACE_RAY_BYTES` each: origin.xyz, tMax,
     * direction.xyz, pad) against `world`'s current page tables/atlases, writing `count`
     * hits (`GI_WORLD_TRACE_HIT_BYTES` each) to `hits`. */
    trace(command, world, rays, hits, count) {
        if (this.pipeline === null) {
            throw new Error("GiWorldTrace pipeline is not ready");
        }
        if (!Number.isSafeInteger(count) || count < 1 || rays.size < count * GI_WORLD_TRACE_RAY_BYTES ||
            hits.size < count * GI_WORLD_TRACE_HIT_BYTES) {
            throw new RangeError("GI world trace batch exceeds its buffer range");
        }
        const resources = world.tracingResources;
        const group = this.device.createBindGroup({
            layout: this.pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: resources.fineTable } },
                { binding: 1, resource: { buffer: resources.coarseTable } },
                { binding: 2, resource: resources.fineAtlasView },
                { binding: 3, resource: resources.coarseAtlasView },
                { binding: 4, resource: { buffer: resources.window } },
                { binding: 5, resource: { buffer: rays, size: count * GI_WORLD_TRACE_RAY_BYTES } },
                { binding: 6, resource: { buffer: hits, size: count * GI_WORLD_TRACE_HIT_BYTES } },
                { binding: 7, resource: resources.linearSampler },
                { binding: 8, resource: { buffer: resources.sdfBlob } },
            ],
        });
        const pass = beginNativeComputePass(command, 358, { label: "GI world trace batch" });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(count / GI_WORLD_TRACE_WORKGROUP));
        pass.end();
    }
}
