import { captureAmortizationOff,captureSceneFieldCandidate } from "../../devtools/CaptureOverrides.js";
import { VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_DIRECTIONAL_RASTER_MAX_BYTES, planVsmDirectionalRasterScratch } from "../../gpu/GpuVsmGeometryAbi.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { VSM_DEFAULT_SETTINGS } from "./VsmSettings.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  VSM_DEFERRED_INVALIDATION_BUDGET,
  VSM_HPB_WORDS_PER_CLIP,
  VSM_MAX_CLIP_LEVELS,
  VSM_RESIDENCY_CONSTANT_BYTES
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { VSM_ALLOCATE_PAGES_WGSL } from "../../shaders/vsm/vsm_allocate_pages.js";
import { VSM_CULL_AUX_BUILD_WGSL } from "../../shaders/vsm/vsm_cull_aux.js";
import { VSM_DEMAND_SCAN_WGSL } from "../../shaders/vsm/vsm_demand_scan.js";
import { VSM_ADMISSION_WGSL } from "../../shaders/vsm/vsm_admission.js";
import type { VsmAllocationFrame } from "./VsmResidency.js";
import { VSM_DEBT_RESET_BYTES, type VsmResources, type VsmBufferKey } from "./VsmResources.js";
import type { VsmDirectionalFrameConstants } from "./VsmProjection.js";
import {
  packVsmDirtyPageBudgets,
  resolveVsmEffectivePageBudget,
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
  readonly materialPublication?: GpuNativeMaterialPublication | undefined;
  /** This frame can execute the actual post-geometry impostor caster owner. */
  readonly impostorShadowActive?: boolean;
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
  | "publish_dirty"
  | "clear_hpb_and_header"
  | "scatter_hpb_dirty"
  | "reduce_hpb_mips"
  | "dilate_smrt_receiver_mask";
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
  "publish_dirty",
  "clear_hpb_and_header",
  "scatter_hpb_dirty",
  "reduce_hpb_mips",
  "dilate_smrt_receiver_mask"
];
const CULL_AUX_CONSTANT_BYTES = (12 + VSM_MAX_CLIP_LEVELS * 4) * 4;

/** Shared scan/residency constants ABI: three vec4u followed by sixteen clip vec4f. */
export function packVsmResidencyConstants(
  input: VsmAllocatePagesInputs,
  limits?: Pick<GPUSupportedLimits, "minUniformBufferOffsetAlignment" | "maxStorageBufferBindingSize">
): ArrayBuffer {
  const profile = input.resources.capabilities;
  const separated = Boolean(input.wpo?.separateStaticDynamic);
  const activeSunSlots = input.resources.activeSunSlots;
  const sunStaticSlots = typeof input.resources.sunStaticSlots === "function"
    ? input.resources.sunStaticSlots(separated)
    : activeSunSlots;
  const data = new ArrayBuffer(VSM_RESIDENCY_CONSTANT_BYTES);
  const revertDirtyPriority = captureAmortizationOff("revert.vsm-requested-dirty-priority")
    ? 0x80000000
    : 0;
  const configuredBudget = input.frame.settings?.dirtyPageBudget ?? VSM_DEFERRED_INVALIDATION_BUDGET;
  const adaptiveStaticBudget = resolveVsmCasterComplexityPageBudget(
    configuredBudget,
    input.frame.activeCasterCount ?? 0,
    input.frame.settings?.adaptiveDirtyPageBudget ?? true
  );
  new Uint32Array(data).set([
    input.generation,
    profile.demandCapacity,
    sunStaticSlots,
    (profile.clipLevels | revertDirtyPriority) >>> 0,
    profile.virtualPagesPerAxis,
    profile.atlasPagesPerAxis,
    profile.virtualEntryCount,
    input.frameSerial,
    input.frame.projectionEpoch,
    input.frame.namespace,
    profile.coarseReservedSlots,
    packVsmDirtyPageBudgets(
      sunStaticSlots,
      adaptiveStaticBudget,
      separated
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
  // Use precisely the raster's allocated page and class/byte plan, never a
  // theoretical SW budget. Missing publication/limits fail closed to exact
  // per-page unified work (no composite may be seeded outside actual SW).
  const pageCapacity = resolveVsmEffectivePageBudget(
    profile.residentSlots, (input.frame.settings ?? VSM_DEFAULT_SETTINGS).dirtyPageBudget, separated
  );
  // Impostors currently raster after composite seeding. Exact source work
  // therefore uses original-slot full redraw on that real shadow route.
  const swCapacity = separated && !input.impostorShadowActive && input.materialPublication && limits
    ? planVsmDirectionalRasterScratch(input.materialPublication.rasterClasses, pageCapacity, true,
        VSM_DIRECTIONAL_RASTER_MAX_BYTES, limits).swPlan.swPageCapacity
    : 0;
  new Uint32Array(data).set(
    [
      maxTriIncidences >>> 0,
      VSM_DEFAULT_SLOT_TRIANGLE_ESTIMATE >>> 0,
      separated ? activeSunSlots >>> 0 : sunStaticSlots >>> 0,
      separated ? (0x80000000 | Math.min(swCapacity, 1024)) >>> 0 : 0
    ],
    budgetWordOffset
  );
  return data;
}

function packVsmCullAuxConstants(input: VsmAllocatePagesInputs): ArrayBuffer {
  const profile = input.resources.capabilities;
  const layout = profile.cullAuxLayout;
  const data = new ArrayBuffer(CULL_AUX_CONSTANT_BYTES);
  const u32 = new Uint32Array(data);
  const f32 = new Float32Array(data);
  // Conservative SMRT search-envelope dilation in 8x4 sub-cells: rx=2 (16 texels), ry=1 (16 texels).
  // Covers >= 16-texel SMRT oblique canopy ray envelope across page borders with 0 px clipping.
  const smrtDilatePacked = (2 | (1 << 8)) >>> 0;
  u32.set([
    profile.clipLevels,
    profile.virtualPagesPerAxis,
    profile.virtualEntryCount,
    profile.residentSlots,
    layout.hpbOffsetWords,
    layout.dilatedMaskOffsetWords,
    layout.dilatedDepthOffsetWords,
    layout.pageHzbOffsetWords,
    input.generation >>> 0,
    profile.atlasPagesPerAxis,
    smrtDilatePacked,
    8 // persisted pages contain all actual casters, not a receiver-limited subset
  ]);
  for (let level = 0; level < profile.clipLevels; level++) {
    f32.set(input.frame.clipOriginExtent[level]!, 12 + level * 4);
  }
  return data;
}

/** Complete-domain GPU residency. Constant pipelines/bindings, actual request
 * dispatches, and ordered publications in the renderer's single frame submit. */
export class VsmAllocatePagesPass {
  async preparePipelines(): Promise<void> {
    await Promise.all([...this.pipelines.values()].map((pipeline) => pipeline.prepare()));
  }

  private readonly constants: GPUBuffer;
  private readonly cullAuxConstants: GPUBuffer;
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
    this.cullAuxConstants = device.createBuffer({
      label: "VSM/cull aux constants",
      size: CULL_AUX_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.cullAuxConstants, "VsmAllocatePagesPass", "resident");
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
    const cullAux = device.createShaderModule({
      label: "VSM/cull aux HPB and SMRT dilation",
      code: VSM_CULL_AUX_BUILD_WGSL
    });
    for (const entryPoint of STAGES) {
      const admissionStage = ["histogram", "cutoff", "count_admitted", "prefix_admitted", "admit"].includes(
        entryPoint
      );
      const scanStage = ["prefix_misses", "scatter_misses"].includes(entryPoint);
      const cullAuxStage = [
        "clear_hpb_and_header",
        "scatter_hpb_dirty",
        "reduce_hpb_mips",
        "dilate_smrt_receiver_mask"
      ].includes(entryPoint);
      this.pipelines.set(
        entryPoint,
        new PreparedComputePipeline(device, {
          label: `VSM/${entryPoint}`,
          // Entry-specific layouts retain the portable eight-storage-buffer limit.
          layout: "auto",
          compute: {
            module: cullAuxStage ? cullAux : admissionStage ? admission : scanStage ? scan : residency,
            entryPoint
          }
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
    const isCullAuxStage =
      stage === "clear_hpb_and_header" ||
      stage === "scatter_hpb_dirty" ||
      stage === "reduce_hpb_mips" ||
      stage === "dilate_smrt_receiver_mask";
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: isCullAuxStage ? this.cullAuxConstants : this.constants } }
    ];
    const bind = (binding: number, key: VsmBufferKey) => {
      const buffer = resources.getBuffer(key);
      if (buffer === null) {
        throw new Error(`VSM ${stage} requires ${key}`);
      }
      entries.push({ binding, resource: { buffer } });
    };
    if (isCullAuxStage) {
      if (stage === "clear_hpb_and_header") {
        bind(1, "allocation");
        bind(3, "depthRange");
        bind(4, "vsmCullAux");
      } else if (stage === "scatter_hpb_dirty") {
        bind(1, "allocation");
        bind(4, "vsmCullAux");
      } else if (stage === "reduce_hpb_mips") {
        bind(4, "vsmCullAux");
      } else {
        bind(2, "receiverMinimumDepth");
        bind(4, "vsmCullAux");
      }
    } else if (["histogram", "cutoff", "count_admitted", "prefix_admitted", "admit"].includes(stage)) {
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
      "rasterStatus",
      "receiverMinimumDepth",
      "depthRange",
      "vsmCullAux"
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
          packVsmResidencyConstants(data, this.device.limits),
          0,
          VSM_RESIDENCY_CONSTANT_BYTES
        );
        command.writeBuffer(
          this.cullAuxConstants,
          0,
          packVsmCullAuxConstants(data),
          0,
          CULL_AUX_CONSTANT_BYTES
        );
        const reuseAdmission = owner.reusesDemand(command);
        if (!reuseAdmission) command.clearBuffer(owner.getBuffer("admissionStatistics")!);
        // R2.07: Strictly reset all per-serial telemetry/debt words [0..16] every frameSerial;
        // words [17..20] hold generation-monotonic peaks cleared on fullInvalidate / epoch reset.
        command.clearBuffer(owner.overflowCounters!, 0, VSM_DEBT_RESET_BYTES);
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
        // Card H2 (VSM 2.0): build 6-level 2-bit HPB + cross-page SMRT-dilated 8x4 ReceiverMask inside pass 198.
        const cap = owner.capabilities;
        const hpbWords = cap.clipLevels * VSM_HPB_WORDS_PER_CLIP;
        encode("clear_hpb_and_header", Math.max(1, Math.ceil(hpbWords / 64)));
        encode("scatter_hpb_dirty", 1, VSM_RESIDENCY_INDIRECT.dirtyCommit);
        encode("reduce_hpb_mips", Math.max(1, cap.clipLevels));
        if(!captureSceneFieldCandidate()||captureAmortizationOff("revert.sun-smrt-primary"))encode("dilate_smrt_receiver_mask", Math.max(1, Math.ceil(cap.virtualEntryCount / 64)));
        pass.end();
      }
    );
    produce.read(input.demand);
    produce.read(input.priority);
    const published = new Map<VsmBufferKey, ResourceId>();
    for (const [key, handle] of handles) {
      if (key === "rasterStatus" || key === "receiverMinimumDepth" || key === "depthRange") {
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
    this.accounting?.destroyedPhysical(this.cullAuxConstants);
    this.cullAuxConstants.destroy();
  }
}
