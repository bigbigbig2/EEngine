// Independent historical reference, originally engine/src/render/vsm/VsmPageTable.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
import { VSM_PAGE_ENTRY_WORDS, VSM_META_ENTRY_WORDS, vsmPageTableEntryByteOffset, vsmMetaEntryByteOffset } from "../../../.test-dist/render/vsm/VsmPageState.js";
/** Read-only page-table ABI owner. It never performs CPU residency decisions. */
export class VsmPageTable {
    resources;
    capabilities;
    virtualEntryCount;
    slotCount;
    constructor(resources, capabilities = resources.capabilities) {
        this.resources = resources;
        this.capabilities = capabilities;
        if (resources.profile === "shadow-disabled")
            throw new Error("Disabled VSM has no page table");
        this.virtualEntryCount = capabilities.virtualEntryCount;
        this.slotCount = capabilities.residentSlots;
        if (capabilities.pageTableBytes < this.virtualEntryCount * VSM_PAGE_ENTRY_WORDS * 4 ||
            capabilities.metaTableBytes < this.slotCount * VSM_META_ENTRY_WORDS * 4) {
            throw new Error("VSM persistent buffers do not satisfy the page-table ABI");
        }
    }
    entryByteOffset(level, mip, pageX, pageY) {
        return vsmPageTableEntryByteOffset(level, mip, pageX, pageY, this.capabilities.virtualPagesPerAxis);
    }
    metaByteOffset(slot) {
        if (slot >= this.slotCount)
            throw new RangeError("VSM slot exceeds resident capacity");
        return vsmMetaEntryByteOffset(slot);
    }
    get pageTableBuffer() {
        const buffer = this.resources.pageTable;
        if (!buffer)
            throw new Error("VSM page table buffer is unavailable");
        return buffer;
    }
    get metaTableBuffer() {
        const buffer = this.resources.metaTable;
        if (!buffer)
            throw new Error("VSM meta table buffer is unavailable");
        return buffer;
    }
    /** Clears the persistent ABI at device-epoch creation; no page decision is made on CPU. */
    clearForDeviceEpoch(encoder) {
        this.resources.noteDescriptorReset();
        encoder.clearBuffer(this.pageTableBuffer);
        encoder.clearBuffer(this.metaTableBuffer);
        for (const buffer of [
            this.resources.generation,
            this.resources.overflowCounters,
            this.resources.allocation,
            this.resources.rasterStatus,
            this.resources.getBuffer("samplingDescriptors"),
            this.resources.getBuffer("descriptorMutations"),
            this.resources.requestedPages,
            this.resources.getBuffer("admittedPages"),
            this.resources.getBuffer("receiverPriority"),
            this.resources.getBuffer("admissionStatistics"),
            this.resources.missingPages,
            this.resources.demandScan,
            this.resources.getBuffer("demandWords"),
            this.resources.demandIndirect,
            this.resources.slotCandidates
        ]) {
            if (buffer)
                encoder.clearBuffer(buffer);
        }
        if (this.resources.demand)
            encoder.clearBuffer(this.resources.demand, 0, 16);
    }
    /** Invalidates generation-visible state while retaining physical storage capacity. */
    invalidateGeneration(encoder) {
        for (const buffer of [this.resources.generation, this.resources.overflowCounters]) {
            if (buffer)
                encoder.clearBuffer(buffer);
        }
    }
}
