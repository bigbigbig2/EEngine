// Frozen test-only production baseline at ca994897; never imported by engine/src.
import { VSM_PROJECTION_CONSTANT_BYTES } from "/engine/.test-dist/gpu/GpuVsmProjectionAbi.js";
import { VSM_RASTER_STATUS_BYTES, VSM_RASTER_STATUS_LIVE_BYTES } from "/engine/.test-dist/gpu/GpuVsmGeometryAbi.js";
import { VSM_ADMISSION_ABI } from "/engine/.test-dist/gpu/GpuVsmAdmissionAbi.js";
let nextContentNamespace = 1;
/** Persistent device-local VSM storage. FrameGraph owns only per-frame scratch. */
export class VsmResources {
    device;
    capabilities;
    namespace;
    profile;
    atlasDepth;
    atlasDepthView;
    buffers = new Map();
    destroyed = false;
    constructor(device, capabilities) {
        this.device = device;
        this.capabilities = capabilities;
        if (nextContentNamespace >= 0xfffffffe) {
            throw new RangeError("VSM content namespace exhausted");
        }
        this.namespace = nextContentNamespace++;
        this.profile = capabilities.profile;
        if (capabilities.profile === "shadow-disabled") {
            this.atlasDepth = null;
            this.atlasDepthView = null;
            return;
        }
        const contentNamespace = this.namespace;
        this.atlasDepth = device.createTexture({
            label: `VSM/${capabilities.profile}/depth-atlas`,
            size: {
                width: capabilities.atlasDimension,
                height: capabilities.atlasDimension,
                depthOrArrayLayers: 1
            },
            dimension: "2d",
            format: "depth32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        });
        this.atlasDepthView = this.atlasDepth.createView({ dimension: "2d", aspect: "all" });
        this.createBuffer("pageTable", capabilities.pageTableBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("samplingDescriptors", capabilities.virtualEntryCount * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
        this.createBuffer("descriptorMutations", 16 + capabilities.requestedPagesBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
        this.createBuffer("metaTable", capabilities.metaTableBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("demand", capabilities.demandBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("allocation", capabilities.allocationBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("rasterStatus", VSM_RASTER_STATUS_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("generation", 256, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.createBuffer("overflowCounters", 256, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("depthRange", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
        this.createBuffer("pageConstants", VSM_PROJECTION_CONSTANT_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        for (const key of ["requestedPages", "admittedPages", "missingPages"]) {
            this.createBuffer(key, capabilities.requestedPagesBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        }
        this.createBuffer("receiverPriority", capabilities.receiverPriorityBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("admissionStatistics", VSM_ADMISSION_ABI.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
        this.createBuffer("demandScan", capabilities.demandScanBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.createBuffer("demandIndirect", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST);
        this.createBuffer("slotCandidates", capabilities.slotCandidatesBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.createBuffer("contentVersion", 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, [
            0,
            0,
            0,
            contentNamespace
        ]);
    }
    static create(device, capabilities) {
        return new VsmResources(device, capabilities);
    }
    get depthRange() {
        return this.getBuffer("depthRange");
    }
    get pageTable() {
        return this.getBuffer("pageTable");
    }
    get metaTable() {
        return this.getBuffer("metaTable");
    }
    get demand() {
        return this.getBuffer("demand");
    }
    get allocation() {
        return this.getBuffer("allocation");
    }
    get rasterStatus() {
        return this.getBuffer("rasterStatus");
    }
    get generation() {
        return this.getBuffer("generation");
    }
    get overflowCounters() {
        return this.getBuffer("overflowCounters");
    }
    get pageConstants() {
        return this.getBuffer("pageConstants");
    }
    get requestedPages() {
        return this.getBuffer("requestedPages");
    }
    get missingPages() {
        return this.getBuffer("missingPages");
    }
    get demandScan() {
        return this.getBuffer("demandScan");
    }
    get demandIndirect() {
        return this.getBuffer("demandIndirect");
    }
    get slotCandidates() {
        return this.getBuffer("slotCandidates");
    }
    /** version, frame dirty marker, last generation, immutable owner namespace. */
    get contentVersion() {
        return this.getBuffer("contentVersion");
    }
    descriptorEpoch = 0;
    get samplingDescriptorEpoch() {
        return this.descriptorEpoch;
    }
    noteDescriptorReset() {
        this.descriptorEpoch++;
    }
    diagnostics() {
        if (this.profile === "shadow-disabled")
            return null;
        const generation = this.generation;
        const pageDemand = this.demand;
        const allocationFailure = this.overflowCounters;
        const dirtyPages = this.allocation;
        const rasterWork = this.rasterStatus;
        if (!generation || !pageDemand || !allocationFailure || !dirtyPages || !rasterWork || !this.atlasDepth)
            return null;
        return Object.freeze({
            generation,
            pageDemand: Object.freeze({ buffer: pageDemand, byteOffset: 0 }),
            // Allocation words: fine/coarse misses, evictions, touches, coarse failures.
            // Caster/raster occupy words 4..5. Query counters are not produced.
            allocationFailure: Object.freeze({ buffer: allocationFailure, byteOffset: 0 }),
            dirtyPages: Object.freeze({
                buffer: dirtyPages,
                byteOffset: 16,
                byteLength: dirtyPages.size - 16,
                countByteOffset: 4,
                stride: 32
            }),
            rasterWork: Object.freeze({
                buffer: rasterWork,
                byteOffset: 0,
                headerBytes: VSM_RASTER_STATUS_LIVE_BYTES,
                stride: 4,
                verticesByteOffset: 28,
                trianglesByteOffset: 32,
                incidencesByteOffset: 36,
                incidenceHighByteOffset: 44,
                completedChunksByteOffset: 8
            }),
            atlasPixels: this.atlasDepth.width * this.atlasDepth.height,
            samplingFallback: null,
            overflowMask: null,
            admission: Object.freeze({
                buffer: this.getBuffer("admissionStatistics"),
                rawFineCountByteOffset: VSM_ADMISSION_ABI.rawFineCountWord * 4,
                admittedFineCountByteOffset: VSM_ADMISSION_ABI.admittedFineCountWord * 4,
                fineCapacity: this.capabilities.residentSlots - this.capabilities.coarseReservedSlots
            })
        });
    }
    getBuffer(key) {
        return this.buffers.get(key) ?? null;
    }
    createBuffer(key, requestedSize, usage, initial) {
        const size = Math.max(4, Math.ceil(requestedSize / 4) * 4);
        if (!Number.isSafeInteger(size) ||
            size > this.capabilities.limits.maxStorageBufferBindingSize ||
            size > this.capabilities.limits.maxBufferSize) {
            throw new Error(`VSM ${key} buffer exceeds negotiated device limits`);
        }
        this.buffers.set(key, this.device.createBuffer({
            label: `VSM/${this.capabilities.profile}/${key}`,
            size,
            usage,
            mappedAtCreation: true
        }));
        const buffer = this.buffers.get(key);
        const mapped = buffer.getMappedRange();
        new Uint8Array(mapped).fill(0);
        if (initial !== undefined) {
            new Uint32Array(mapped).set(initial);
        }
        buffer.unmap();
    }
    destroy() {
        if (this.destroyed)
            return;
        this.destroyed = true;
        this.atlasDepth?.destroy();
        for (const buffer of this.buffers.values())
            buffer.destroy();
        this.buffers.clear();
    }
}
