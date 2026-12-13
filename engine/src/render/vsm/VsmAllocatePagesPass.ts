import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { VSM_MAX_CLIP_LEVELS, VSM_RESIDENCY_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { VSM_ALLOCATE_PAGES_WGSL } from "../../shaders/vsm/vsm_allocate_pages.js";
import { VSM_DEMAND_SCAN_WGSL } from "../../shaders/vsm/vsm_demand_scan.js";
import { VSM_ADMISSION_WGSL } from "../../shaders/vsm/vsm_admission.js";
import type { VsmAllocationFrame } from "./VsmResidency.js";
import type { VsmResources, VsmBufferKey } from "./VsmResources.js";
import type { VsmDirectionalFrameConstants } from "./VsmProjection.js";
import {
  packVsmDirtyPageBudgets,
  resolveVsmCasterComplexityPageBudget,
  resolveVsmTriangleIncidenceBudget,
  VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE,
  type VsmFoliageWpoFrame
} from "../../shaders/vsm/vsm_foliage_wpo.js";

export interface VsmAllocatePagesInputs {
  /** The receiver-produced complete request bitset, before compaction. */
  readonly demand: ResourceId;
  readonly priority: ResourceId;
  readonly resources: VsmResources;
  readonly generation: number;
  readonly frameSerial: number;
  readonly contentVersion: ResourceId;
  readonly frame: VsmDirectionalFrameConstants;
  readonly wpo?: VsmFoliageWpoFrame;
}

type Stage =
  | "histogram"
  | "cutoff"
  | "count_admitted"
  | "prefix_admitted"
  | "admit"
  | "touch"
  | "collect_slots"
  | "prefix_misses"
  | "scatter_misses"
  | "allocate"
  | "publish_dirty";
const STAGES: readonly Stage[] = [
  "histogram",
  "cutoff",
  "count_admitted",
  "prefix_admitted",
  "admit",
  "touch",
  "collect_slots",
  "prefix_misses",
  "scatter_misses",
  "allocate",
  "publish_dirty"
];

/** Shared scan/residency constants ABI: three vec4u followed by sixteen clip vec4f. */
export function packVsmResidencyConstants(input: VsmAllocatePagesInputs): ArrayBuffer {
  const profile = input.resources.capabilities;
  const sunSlots = input.resources.activeSunSlots;
  const data = new ArrayBuffer(VSM_RESIDENCY_CONSTANT_BYTES);
  const revertDirtyPriority = captureAmortizationOff("revert.vsm-requested-dirty-priority")
    ? 0x80000000
    : 0;
  const configuredBudget = input.frame.settings?.dirtyPageBudget ?? 64;
  const adaptiveStaticBudget = resolveVsmCasterComplexityPageBudget(
    configuredBudget,
    input.frame.activeCasterCount ?? 0,
    input.frame.settings?.adaptiveDirtyPageBudget ?? true
  );
  new Uint32Array(data).set([
    input.generation,
    profile.demandCapacity,
    sunSlots,
    (profile.clipLevels | revertDirtyPriority) >>> 0,
    profile.virtualPagesPerAxis,
    profile.atlasPagesPerAxis,
    profile.virtualEntryCount,
    input.frameSerial,
    input.frame.projectionEpoch,
    input.frame.namespace,
    profile.coarseReservedSlots,
    packVsmDirtyPageBudgets(
      sunSlots,
      adaptiveStaticBudget,
      Boolean(input.wpo?.enabled && input.wpo?.separateStaticDynamic)
    )
  ]);
  const floats = new Float32Array(data);
  for (let level = 0; level < profile.clipLevels; level++) {
    floats.set(input.frame.clipOriginExtent[level]!, 12 + level * 4);
  }
  const budgetWordOffset = 12 + VSM_MAX_CLIP_LEVELS * 4;
  const maxTriIncidences = resolveVsmTriangleIncidenceBudget(
    input.resources.profile,
    input.frame.settings?.adaptiveDirtyPageBudget ?? true
  );
  new Uint32Array(data).set(
    [maxTriIncidences >>> 0, VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE >>> 0, 0, 0],
    budgetWordOffset
  );
  return data;
}

/** Complete-domain GPU residency. Constant pipelines/bindings, actual request
 * dispatches, and ordered publications in the renderer's single frame submit. */
export class VsmAllocatePagesPass {
  async preparePipelines(): Promise<void> {
    await Promise.all([...this.pipelines.values()].map((pipeline) => pipeline.prepare()));
  }

  private readonly constants: GPUBuffer;
  private readonly pipelines = new Map<Stage, PreparedComputePipeline>();
  private readonly bindings = new WeakMap<VsmResources, Map<string, GPUBindGroup>>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.constants = device.createBuffer({
      label: "VSM/complete residency constants",
      size: VSM_RESIDENCY_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.constants, "VsmAllocatePagesPass", "resident");
    const scan = device.createShaderModule({
      label: "VSM/unique request prefix",
      code: VSM_DEMAND_SCAN_WGSL
    });
    const residency = device.createShaderModule({
      label: "VSM/ordered residency",
      code: VSM_ALLOCATE_PAGES_WGSL
    });
    const admission = device.createShaderModule({
      label: "VSM/screen-benefit admission",
      code: VSM_ADMISSION_WGSL
    });
    for (const entryPoint of STAGES) {
      const admissionStage = ["histogram", "cutoff", "count_admitted", "prefix_admitted", "admit"].includes(
        entryPoint
      );
      const scanStage = ["prefix_misses", "scatter_misses"].includes(entryPoint);
      this.pipelines.set(
        entryPoint,
        new PreparedComputePipeline(device, {
          label: `VSM/${entryPoint}`,
          // Entry-specific layouts retain the portable eight-storage-buffer limit.
          layout: "auto",
          compute: { module: admissionStage ? admission : scanStage ? scan : residency, entryPoint }
        })
      );
    }
  }

  private group(stage: Stage, resources: VsmResources): GPUBindGroup {
    let groups = this.bindings.get(resources);
    if (groups === undefined) {
      groups = new Map();
      this.bindings.set(resources, groups);
    }
    const name = stage;
    const prior = groups.get(name);
    if (prior !== undefined) {
      return prior;
    }
    const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: this.constants } }];
    const bind = (binding: number, key: VsmBufferKey) => {
      const buffer = resources.getBuffer(key);
      if (buffer === null) {
        throw new Error(`VSM ${stage} requires ${key}`);
      }
      entries.push({ binding, resource: { buffer } });
    };
    if (["histogram", "cutoff", "count_admitted", "prefix_admitted", "admit"].includes(stage)) {
      bind(4, "admissionStatistics");
      if (stage !== "cutoff") {
        bind(8, "demandWords");
      }
      if (stage === "histogram" || stage === "count_admitted" || stage === "admit") {
        bind(1, "requestedPages");
        bind(2, "receiverPriority");
      }
      if (stage === "admit") {
        bind(3, "admittedPages");
      }
      if (stage === "count_admitted" || stage === "prefix_admitted" || stage === "admit") {
        bind(5, "demandScan");
      }
      if (stage === "prefix_admitted" || stage === "admit") {
        bind(6, "demand");
      }
      if (stage === "prefix_admitted") {
        bind(7, "demandIndirect");
      }
    } else if (stage === "prefix_misses" || stage === "scatter_misses") {
      bind(2, "demandScan");
      bind(3, "demand");
      if (stage === "scatter_misses") {
        bind(1, "missingPages");
      }
      if (stage === "prefix_misses") {
        bind(4, "demandIndirect");
      }
    } else if (stage === "touch") {
      bind(3, "demand");
      bind(4, "pageTable");
      bind(5, "metaTable");
      bind(8, "overflowCounters");
      bind(9, "contentVersion");
      bind(11, "descriptorMutations");
      bind(10, "demandScan");
    } else if (stage === "collect_slots") {
      bind(1, "admittedPages");
      bind(5, "metaTable");
      bind(7, "slotCandidates");
    } else if (stage === "allocate") {
      bind(2, "missingPages");
      bind(4, "pageTable");
      bind(5, "metaTable");
      bind(7, "slotCandidates");
      bind(8, "overflowCounters");
      bind(9, "contentVersion");
      bind(11, "descriptorMutations");
      bind(10, "demandScan");
    } else {
      bind(1, "admittedPages");
      bind(4, "pageTable");
      bind(5, "metaTable");
      bind(6, "allocation");
      bind(8, "overflowCounters");
      bind(11, "descriptorMutations");
      bind(12, "demandIndirect");
      bind(13, "rasterStatus");
    }
    const group = this.device.createBindGroup({
      label: `VSM/${name}`,
      layout: this.pipelines.get(stage)!.requirePrepared().getBindGroupLayout(0),
      entries
    });
    groups.set(name, group);
    return group;
  }

  addToGraph(graph: FrameGraph, input: VsmAllocatePagesInputs): VsmAllocationFrame {
    const resources = input.resources;
    if (resources.profile === "shadow-disabled") {
      throw new Error("VSM allocation requires an enabled profile");
    }
    for (const value of [input.generation, input.frameSerial]) {
      if (!Number.isSafeInteger(value) || value < 1 || value >= 0xffffffff) {
        throw new RangeError("VSM residency epoch/frame serial must be uint32");
      }
    }
    const keys: readonly VsmBufferKey[] = [
      "pageTable",
      "metaTable",
      "demand",
      "missingPages",
      "demandWords",
      "demandScan",
      "demandIndirect",
      "slotCandidates",
      "admittedPages",
      "admissionStatistics",
      "descriptorMutations",
      "allocation",
      "overflowCounters",
      "rasterStatus"
    ];
    const handles = new Map<VsmBufferKey, ResourceId>();
    for (const key of keys) {
      const buffer = resources.getBuffer(key);
      if (buffer === null) {
        throw new Error(`VSM complete residency requires ${key}`);
      }
      handles.set(key, graph.import_resource(`VSM/residency ${key}`, { kind: "imported" }, buffer));
    }
    const produce = graph.add(
      "VSM/complete demand and ordered residency",
      input,
      (data, _resolved, context) => {
        const command = context.encoder as GPUCommandContext;
        const owner = data.resources;
        command.writeBuffer(
          this.constants,
          0,
          packVsmResidencyConstants(data),
          0,
          VSM_RESIDENCY_CONSTANT_BYTES
        );
        const reuseAdmission = owner.reusesDemand(command);
        if (!reuseAdmission) command.clearBuffer(owner.getBuffer("admissionStatistics")!);
        command.clearBuffer(owner.overflowCounters!, 0, 16);
        const pass = beginNativeComputePass(command, 198, {
          label: "VSM/complete demand and ordered residency"
        });
        const encode = (stage: Stage, groups = 1, indirectOffset?: number, active = false) => {
          pass.setPipeline(this.pipelines.get(stage)!.requirePrepared());
          pass.setBindGroup(0, this.group(stage, owner));
          if (indirectOffset !== undefined) {
            pass.dispatchWorkgroupsIndirect(
              active ? owner.getBuffer("demandWords")! : owner.demandIndirect!,
              indirectOffset
            );
          } else {
            pass.dispatchWorkgroups(groups);
          }
        };
        if (!reuseAdmission) {
          encode("histogram", 1, 0, true);
          encode("cutoff");
          encode("count_admitted", 1, 0, true);
          encode("prefix_admitted");
          encode("admit", 1, 0, true);
        }
        encode("touch", 1, VSM_RESIDENCY_INDIRECT.requests);
        encode("prefix_misses");
        encode("collect_slots", 1, VSM_RESIDENCY_INDIRECT.collectSlots);
        encode("scatter_misses", 1, VSM_RESIDENCY_INDIRECT.requests);
        encode("allocate", 1, VSM_RESIDENCY_INDIRECT.misses);
        encode("publish_dirty");
        pass.end();
      }
    );
    produce.read(input.demand);
    produce.read(input.priority);
    const published = new Map<VsmBufferKey, ResourceId>();
    for (const [key, handle] of handles) {
      if (key === "rasterStatus") {
        produce.read(handle);
      } else {
        published.set(key, produce.write(handle));
      }
    }
    const contentVersion = produce.write(input.contentVersion);
    produce.make_side_effect();
    return {
      allocation: published.get("allocation")!,
      demand: published.get("demand")!,
      admitted: published.get("admittedPages")!,
      pageTable: published.get("pageTable")!,
      metaTable: published.get("metaTable")!,
      contentVersion,
      generation: input.generation,
      capacity: resources.capabilities.residentSlots
    };
  }

  destroy(): void {
    this.accounting?.destroyedPhysical(this.constants);
    this.constants.destroy();
  }
}
