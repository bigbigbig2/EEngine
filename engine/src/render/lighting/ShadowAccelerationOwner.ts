import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { packInstanceSwOmmTable, type SparseOpacityMicromapN3 } from "../../geometry/SparseOpacityMicromap.js";
import { GI_LEASE_MAX_BYTES_PERFORMANCE, GI_LEASE_MAX_BYTES_QUALITY, GiSceneLease } from "../gi/GiSceneLease.js";
import type { ActiveCoverageMaterials } from "../gi/GiRenderer.js";
import { GiSceneMaterials } from "../gi/GiSceneMaterials.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const SHADOW_COVERAGE_MATERIAL_ENTRIES = 98304;
const SHADOW_COVERAGE_MATERIAL_BYTES = 10 * 1024 * 1024;

/**
 * Standalone Merged-CWBVH-8 shadow acceleration owner for direct-lighting & shadow consumers
 * (`SunShadowPass`, `MegaLightsV2`, `SharedShadowVolumePass`) when Global Illumination is disabled.
 *
 * When GI is active, `RendererCore` shares `world.gi.activeShadowQuery` directly (0 duplicate VRAM /
 * 0 duplicate BVH builds). When GI is off and shadows are active, this owner runs ONLY `GiSceneLease`
 * + `GiSceneQuery` (0 WorldSdf, 0 SurfaceCache, 0 ScreenProbes, accounted under `"ShadowAccel"`).
 * Strictly releases all GPU buffers (`0 Pass / 0 B`) when shadows are disabled.
 */
export class ShadowAccelerationOwner {
  private lease: GiSceneLease | null = null;
  private ordinalOmmBuffer: GPUBuffer | null = null;
  private ordinalOmmHandle: ResourceHandle | null = null;
  private ordinalOmmSource: ReadonlyMap<number, SparseOpacityMicromapN3> | null = null;
  private ordinalOmmSerial = -1;
  private materialsOwner: GiSceneMaterials | null = null;
  private materialLease: { release(): void } | null = null;
  private materialsRevision = -1;
  private materialsIdentity = -1;
  private latestMaterialsRevision = 0;
  private latestMaterialsIdentity = -1;
  private materialsPending: Promise<void> | null = null;
  private queryDemandPending: Promise<void> | null = null;
  private releaseQueryDemand: (() => void) | null = null;
  private lastSceneRevision = -1;
  private encodedSerial = -1;
  private frameSerial = 0;
  private lastFence: Promise<void> = Promise.resolve();
  private readonly pendingRetire: (() => Promise<void> | void)[] = [];
  private stopped = false;

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly streaming: () => GeometryPageStreamingRuntimeV1 | undefined,
    private readonly qualityProfile: "quality" | "performance" = "quality"
  ) {}

  get retired(): boolean {
    return this.stopped;
  }

  get activeShadowQuery(): GiSceneQuery | null {
    if (this.stopped) {
      return null;
    }
    const query = this.lease?.generation?.query ?? null;
    return query !== null && query.shadowInlineReady ? query : null;
  }

  /**
   * Returns same-generation Native coverage materials when GI is disabled and alpha-tested
   * materials exist in the active publication. Returns `null` during publication transitions
   * or when no masked materials are present (0 B / 0 Pass closed state).
   */
  resolveActiveCoverageMaterials(command: GPUCommandContext): ActiveCoverageMaterials | null {
    if (this.stopped) {
      return null;
    }
    const materials = this.materialsOwner;
    if (
      materials === null ||
      !materials.hasCoverage ||
      !materials.lease.valid ||
      !materials.lease.isCurrent(command) ||
      this.materialsIdentity !== this.latestMaterialsIdentity ||
      this.materialsRevision !== this.latestMaterialsRevision
    ) {
      return null;
    }
    const virtualTextures = this.graphics.texture_residency.virtualTextures;
    if (materials.coverageVirtual && (this.releaseQueryDemand === null || virtualTextures === null)) {
      return null;
    }
    return {
      materials,
      revision: this.materialsRevision,
      identity: this.materialsIdentity,
      acquireVtQueryFeedback: (frameCommand: GPUCommandContext): GPUBuffer | undefined => {
        if (!materials.coverageVirtual || virtualTextures === null) {
          return undefined;
        }
        try {
          return virtualTextures.beginQueryFeedback(frameCommand);
        } catch {
          return undefined;
        }
      }
    };
  }

  private scheduleRetire(fn: () => Promise<void> | void): void {
    this.pendingRetire.push(fn);
  }

  private drainRetire(fence: Promise<void>): void {
    if (this.pendingRetire.length === 0) {
      return;
    }
    const batch = this.pendingRetire.splice(0, this.pendingRetire.length);
    void fence.catch(() => undefined).then(async () => {
      for (const fn of batch) {
        await fn();
      }
    });
  }

  private syncCoverageMaterials(command: GPUCommandContext, runtime: GpuRenderWorldRuntime): void {
    const native = runtime.nativeMaterials;
    const hasMask = native?.hasMask === true;
    const revision = native?.revision ?? 0;
    const identity = native?.identity ?? -1;
    this.latestMaterialsIdentity = identity;
    this.latestMaterialsRevision = revision;

    if (!hasMask || native === null || native === undefined || revision === 0) {
      if (this.materialsOwner !== null || this.materialLease !== null || this.releaseQueryDemand !== null) {
        const staleOwner = this.materialsOwner;
        const staleLease = this.materialLease;
        const staleDemand = this.releaseQueryDemand;
        this.materialsOwner = null;
        this.materialLease = null;
        this.releaseQueryDemand = null;
        this.materialsRevision = -1;
        this.materialsIdentity = -1;
        this.scheduleRetire(async () => {
          staleDemand?.();
          await staleOwner?.retire();
          staleLease?.release();
        });
      }
      return;
    }

    if (this.materialsOwner !== null && identity !== this.materialsIdentity) {
      const staleOwner = this.materialsOwner;
      const staleLease = this.materialLease;
      this.materialsOwner = null;
      this.materialLease = null;
      this.materialsRevision = -1;
      this.materialsIdentity = -1;
      this.scheduleRetire(async () => {
        await staleOwner.retire();
        staleLease?.release();
      });
    }

    const stale = revision !== this.materialsRevision || identity !== this.materialsIdentity;
    if (stale && this.materialsPending === null) {
      const lease = native.retainGiResources(command);
      let builtSources: ReturnType<typeof native.buildGiMaterialSources>;
      try {
        builtSources = native.buildGiMaterialSources(lease, true);
      } catch (error) {
        lease.release();
        throw error;
      }
      this.materialsPending = GiSceneMaterials.create(
        this.graphics.device,
        lease,
        builtSources,
        SHADOW_COVERAGE_MATERIAL_ENTRIES,
        SHADOW_COVERAGE_MATERIAL_BYTES,
        this.graphics.resource_accounting,
        true
      )
        .then(
          (materials) => {
            if (
              this.stopped ||
              identity !== this.latestMaterialsIdentity ||
              revision < this.latestMaterialsRevision ||
              !materials.hasCoverage
            ) {
              void materials.retire();
              lease.release();
              return;
            }
            const previous = this.materialsOwner;
            const previousLease = this.materialLease;
            this.materialsOwner = materials;
            this.materialLease = lease;
            this.materialsRevision = revision;
            this.materialsIdentity = identity;
            if (previous !== null || previousLease !== null) {
              this.scheduleRetire(async () => {
                await previous?.retire();
                previousLease?.release();
              });
            }
          },
          () => {
            lease.release();
            if (this.materialsOwner !== null && revision !== this.materialsRevision) {
              const superseded = this.materialsOwner;
              const supersededLease = this.materialLease;
              this.materialsOwner = null;
              this.materialLease = null;
              this.materialsRevision = -1;
              this.materialsIdentity = -1;
              this.scheduleRetire(async () => {
                await superseded.retire();
                supersededLease?.release();
              });
            }
          }
        )
        .finally(() => {
          this.materialsPending = null;
        });
    }

    const materials = this.materialsOwner;
    if (materials !== null && materials.coverageVirtual && this.releaseQueryDemand === null && this.queryDemandPending === null) {
      const virtualTextures = this.graphics.texture_residency.virtualTextures;
      if (virtualTextures !== null) {
        this.queryDemandPending = virtualTextures
          .enableQueryFeedback()
          .then(
            () => {
              if (!this.stopped && this.materialsOwner !== null && this.materialsOwner.coverageVirtual) {
                this.releaseQueryDemand = virtualTextures.retainQueryDemand();
              }
            },
            () => undefined
          )
          .finally(() => {
            this.queryDemandPending = null;
          });
      }
    }
  }

  encodeFrame(
    command: GPUCommandContext,
    input: {
      readonly runtime: GpuRenderWorldRuntime;
      readonly products: readonly VirtualGeometryResidency[];
      readonly cameraPosition: readonly [number, number, number];
      readonly trailingTransactions: boolean;
    }
  ): void {
    if (this.stopped) {
      return;
    }
    const device = this.graphics.device;
    if ((device.limits?.maxStorageBuffersPerShaderStage ?? 0) < 8) {
      return;
    }
    this.lease ??= new GiSceneLease(
      device,
      this.graphics.gpu_scene,
      this.graphics.resource_accounting,
      this.streaming,
      "ShadowAccel"
    );

    const serial = ++this.frameSerial;
    const prevEncoded = this.encodedSerial;
    const prevSceneRev = this.lastSceneRevision;
    command.observeSubmission({
      submitted: (fence) => {
        this.lastFence = fence;
        this.drainRetire(fence);
      },
      aborted: () => {
        if (!this.stopped) {
          this.encodedSerial = prevEncoded;
          this.lastSceneRevision = prevSceneRev;
        }
      },
      failed: () => {}
    });

    if (this.encodedSerial === serial) {
      return;
    }
    this.encodedSerial = serial;

    const gpuScene = this.graphics.gpu_scene;
    const readable = gpuScene.queryBindingsReadable(command);
    // Use effectiveContentRevision(command) (includes same-frame in-place patch +1) so continuous
    // per-frame moving casters never skip odd frames when lastSceneRevision caught up to pendingRev.
    const sceneRevNow = readable ? gpuScene.effectiveContentRevision(command) : this.lastSceneRevision;
    let allowInPlaceRefresh = false;
    if (this.lastSceneRevision >= 0 && readable && sceneRevNow !== this.lastSceneRevision) {
      const changes = gpuScene.changesSince(this.lastSceneRevision, command);
      if (changes.kind === "ok" && changes.entries.length > 0) {
        let structural = false;
        for (let i = 0; i < changes.entries.length; i++) {
          const kind = changes.entries[i]!.kind;
          if (kind !== "transform" && kind !== "material") {
            structural = true;
            break;
          }
        }
        allowInPlaceRefresh = !structural;
      }
      this.lastSceneRevision = Math.max(sceneRevNow, changes.toRevision);
    } else if (this.lastSceneRevision < 0 && readable) {
      this.lastSceneRevision = sceneRevNow;
    }

    const halfExtent = 64;
    this.lease.frame(command, serial, {
      world: input.runtime.instanceHandle,
      products: input.products,
      window: { center: input.cameraPosition, half: halfExtent },
      trailingTransactions: input.trailingTransactions,
      allowInPlaceRefresh,
      maxQueryBytes:
        this.qualityProfile === "quality"
          ? GI_LEASE_MAX_BYTES_QUALITY
          : GI_LEASE_MAX_BYTES_PERFORMANCE
    });

    const generation = this.lease.generation;
    if (generation !== null) {
      this.lease.observe(command);
      generation.transforms.encode(command);
      if (allowInPlaceRefresh) {
        generation.query.invalidateTopLevel();
      }
      generation.query.ensureTopLevelBuilt(command);
    }
    this.syncCoverageMaterials(command, input.runtime);
  }

  syncShadowResources(options: {
    readonly swOmmBySlot?: ReadonlyMap<number, SparseOpacityMicromapN3> | null;
    readonly fallbackOmmWords?: GPUBuffer | null;
    readonly optics?: GPUBuffer | null;
    readonly hasTransparentCasters?: boolean;
  }): void {
    const generation = this.lease?.generation ?? null;
    const query = generation?.query ?? null;
    if (query === null || !query.shadowInlineReady) {
      return;
    }
    const swOmmBySlot = options.swOmmBySlot ?? null;
    if (swOmmBySlot !== null && swOmmBySlot.size > 0) {
      if (this.ordinalOmmSource !== swOmmBySlot || this.ordinalOmmSerial !== generation!.serial) {
        const prev = this.ordinalOmmBuffer;
        const prevHandle = this.ordinalOmmHandle;
        this.ordinalOmmBuffer = null;
        this.ordinalOmmHandle = null;
        this.ordinalOmmSource = swOmmBySlot;
        this.ordinalOmmSerial = generation!.serial;
        if (prev !== null) {
          this.scheduleRetire(() => {
            if (prevHandle !== null) {
              this.graphics.resource_accounting?.destroyed(prevHandle);
            }
            prev.destroy();
          });
        }
        const ordinalOmms = new Map<number, SparseOpacityMicromapN3>();
        const physSlots = generation!.source.physicalSlots;
        const geomKeys = generation!.source.geometryKeys;
        for (let ord = 0; ord < physSlots.length; ord++) {
          const omm = swOmmBySlot.get(physSlots[ord]!);
          if (omm === undefined || omm.packedWords.length === 0) continue;
          const binding = omm.binding;
          if (binding !== undefined && ord * 3 + 2 < geomKeys.length) {
            const keySlot = geomKeys[ord * 3]!;
            const keyGen = geomKeys[ord * 3 + 1]!;
            const keyGeom = geomKeys[ord * 3 + 2]!;
            if (
              (binding.productTableSlot !== undefined && binding.productTableSlot !== keySlot) ||
              (binding.productGeneration !== undefined && binding.productGeneration !== keyGen) ||
              (binding.geometryIndex !== undefined && binding.geometryIndex !== keyGeom)
            ) {
              continue;
            }
          }
          ordinalOmms.set(ord, omm);
        }
        const packed = packInstanceSwOmmTable(ordinalOmms);
        if (packed !== null) {
          const size = Math.max(16, packed.byteLength);
          const buf = this.graphics.device.createBuffer({
            label: "ShadowAccel/SW-OMM N=3 ordinal table",
            size,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
            mappedAtCreation: true
          });
          new Uint32Array(buf.getMappedRange()).set(packed);
          buf.unmap();
          this.ordinalOmmBuffer = buf;
          this.ordinalOmmHandle =
            this.graphics.resource_accounting?.created(
              {
                kind: "buffer",
                label: "ShadowAccel/SW-OMM N=3 ordinal table",
                owner: "ShadowAccel",
                category: "work-cache",
                bytes: size
              },
              buf
            ) ?? null;
        }
      }
    } else if (this.ordinalOmmBuffer !== null) {
      const prev = this.ordinalOmmBuffer;
      const prevHandle = this.ordinalOmmHandle;
      this.ordinalOmmBuffer = null;
      this.ordinalOmmHandle = null;
      this.ordinalOmmSource = null;
      this.ordinalOmmSerial = -1;
      this.scheduleRetire(() => {
        if (prevHandle !== null) {
          this.graphics.resource_accounting?.destroyed(prevHandle);
        }
        prev.destroy();
      });
    }
    query.setShadowResources({
      ommWords: this.ordinalOmmBuffer ?? options.fallbackOmmWords ?? null,
      optics: options.optics ?? null,
      hasTransparentCasters: options.hasTransparentCasters === true
    });
  }

  retire(fence: Promise<void>): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const lease = this.lease;
    const omm = this.ordinalOmmBuffer;
    const ommHandle = this.ordinalOmmHandle;
    const materials = this.materialsOwner;
    const materialLease = this.materialLease;
    const releaseDemand = this.releaseQueryDemand;
    const extra = this.pendingRetire.splice(0, this.pendingRetire.length);
    this.lease = null;
    this.ordinalOmmBuffer = null;
    this.ordinalOmmHandle = null;
    this.ordinalOmmSource = null;
    this.ordinalOmmSerial = -1;
    this.materialsOwner = null;
    this.materialLease = null;
    this.releaseQueryDemand = null;
    this.materialsRevision = -1;
    this.materialsIdentity = -1;
    const waitFence = Promise.allSettled([this.lastFence, fence]);
    void waitFence.then(async () => {
      releaseDemand?.();
      await materials?.retire();
      materialLease?.release();
      if (ommHandle !== null) {
        this.graphics.resource_accounting?.destroyed(ommHandle);
      }
      omm?.destroy();
      for (const fn of extra) {
        await fn();
      }
      if (lease !== null) {
        await lease.retire();
      }
    });
  }
}
