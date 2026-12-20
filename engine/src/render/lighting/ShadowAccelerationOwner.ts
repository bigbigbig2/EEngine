import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { packInstanceSwOmmTable, type SparseOpacityMicromapN3 } from "../../geometry/SparseOpacityMicromap.js";
import { GI_LEASE_MAX_BYTES_PERFORMANCE, GI_LEASE_MAX_BYTES_QUALITY, GiSceneLease } from "../gi/GiSceneLease.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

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
  private lastSceneRevision = -1;
  private encodedSerial = -1;
  private frameSerial = 0;
  private lastFence: Promise<void> = Promise.resolve();
  private readonly pendingRetire: (() => void)[] = [];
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

  private scheduleRetire(fn: () => void): void {
    this.pendingRetire.push(fn);
  }

  private drainRetire(fence: Promise<void>): void {
    if (this.pendingRetire.length === 0) {
      return;
    }
    const batch = this.pendingRetire.splice(0, this.pendingRetire.length);
    void fence.catch(() => undefined).then(() => {
      for (const fn of batch) {
        fn();
      }
    });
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
        for (let ord = 0; ord < physSlots.length; ord++) {
          const omm = swOmmBySlot.get(physSlots[ord]!);
          if (omm !== undefined && omm.packedWords.length > 0) {
            ordinalOmms.set(ord, omm);
          }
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
    const extra = this.pendingRetire.splice(0, this.pendingRetire.length);
    this.lease = null;
    this.ordinalOmmBuffer = null;
    this.ordinalOmmHandle = null;
    this.ordinalOmmSource = null;
    this.ordinalOmmSerial = -1;
    const waitFence = Promise.allSettled([this.lastFence, fence]);
    void waitFence.then(async () => {
      if (ommHandle !== null) {
        this.graphics.resource_accounting?.destroyed(ommHandle);
      }
      omm?.destroy();
      for (const fn of extra) {
        fn();
      }
      if (lease !== null) {
        await lease.retire();
      }
    });
  }
}
