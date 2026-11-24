// GI P2-3: GPU owner of the composed world clipmap (docs/design/eengine-gi-p2-sdf-2026-11.md §5.1, §5.2).
//
// Dense distance field (5 x 96^3 f32 by default), ring row keys, the brick radiance
// cache with its accumulator, and the composition pass that writes the field from the
// mesh SDF world (GiSdfWorld). Host planning: GiSdfClipmapPlan.ts. The windows are the
// ones of the SDF world's current publication (its instance grid was built for them),
// so the clipmap scrolls when a plan for new origins is applied.

import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import { GI_SDF_COMPOSE_BINDINGS as B, giSdfComposeWgsl } from "../../../shaders/gi_sdf_compose.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GI_WORLD_STORE_ABI as STORE, encodeGiWorldParams } from "./GiV3Abi.js";
import type { GiV3Settings } from "./GiV3Settings.js";
import { giWorldProfile } from "./GiV3Settings.js";
import type { GiLevelOrigins } from "./GiWorldResidencyPlan.js";
import type { GiSdfWorldBindings } from "./GiSdfWorld.js";

/** Devtools scope ids (NativeScopeCatalog): the composition reuses the retired build slot. */
export const GI_SDF_COMPOSE_SCOPE = 309;

const storage = (binding: number, write = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: write ? "storage" : "read-only-storage" }
});

export interface GiSdfClipmapFrame {
  readonly serial: number;
  readonly origins: GiLevelOrigins;
  readonly sdf: GiSdfWorldBindings;
  /** Ring rows to compose. */
  readonly rows: readonly number[];
  /** Optional begin/end timestamps of the composition pass. */
  readonly timing?: { readonly querySet: GPUQuerySet; readonly first: number };
}

export class GiSdfClipmap extends GiGpuOwner {
  readonly params: GPUBuffer;
  readonly field: GPUBuffer;
  readonly rows: GPUBuffer;
  readonly cache: GPUBuffer;
  readonly cacheAccumulate: GPUBuffer;
  readonly list: GPUBuffer;
  readonly ringCount: number;
  readonly voxelsPerLevel: number;
  readonly sampler: GPUSampler;
  #pipeline: GPUComputePipeline | null = null;
  #layout: GPUBindGroupLayout | null = null;
  #group: { readonly key: readonly unknown[]; readonly group: GPUBindGroup } | null = null;
  #origins: GiLevelOrigins | null = null;
  #serial = 0;
  #atlasBricks: readonly [number, number, number] = [1, 1, 1];
  composedRows = 0;

  private constructor(
    device: GPUDevice,
    readonly settings: GiV3Settings,
    accounting?: ResourceAccounting
  ) {
    const ringCount = settings.levels * settings.logicalBricksPerAxis ** 3;
    const voxelsPerLevel = (settings.logicalBricksPerAxis * 8) ** 3;
    super(device, "GI/clipmap", settings.maxWorldBytes, accounting);
    this.ringCount = ringCount;
    this.voxelsPerLevel = voxelsPerLevel;
    const copy = GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    this.params = this.allocate("params", STORE.paramsBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.field = this.allocate("field", settings.levels * voxelsPerLevel * 4, GPUBufferUsage.STORAGE | copy);
    this.rows = this.allocate("rows", ringCount * STORE.rowWords * 4, GPUBufferUsage.STORAGE | copy);
    this.cache = this.allocate("radiance cache", ringCount * STORE.cacheWords * 4, GPUBufferUsage.STORAGE | copy);
    this.cacheAccumulate = this.allocate(
      "radiance cache accumulator",
      ringCount * STORE.cacheAccumulateWords * 4,
      GPUBufferUsage.STORAGE | copy
    );
    this.list = this.allocate(
      "compose list",
      settings.composeRowsPerFrame * STORE.composeEntryWords * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this.sampler = device.createSampler({
      label: "GI/clipmap SDF atlas",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge"
    });
  }

  static async create(device: GPUDevice, settings: GiV3Settings, accounting?: ResourceAccounting): Promise<GiSdfClipmap> {
    const owner = new GiSdfClipmap(device, settings, accounting);
    try {
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: B.params, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        storage(B.field, true),
        storage(B.rows, true),
        storage(B.list),
        storage(B.assets),
        storage(B.lookup),
        storage(B.instances),
        storage(B.gridOffsets),
        storage(B.gridInstances),
        { binding: B.atlas, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: B.sampler, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ];
      const layout = device.createBindGroupLayout({ label: "GI/clipmap compose", entries });
      owner.#layout = layout;
      owner.#pipeline = await device.createComputePipelineAsync({
        label: "GI/clipmap compose",
        layout: device.createPipelineLayout({ label: "GI/clipmap compose", bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label: "GI/clipmap compose", code: giSdfComposeWgsl() }), entryPoint: "compose" }
      });
      if (!owner.valid) throw new Error("GI clipmap device lost during preparation");
      return owner;
    } catch (error) {
      await owner.retire();
      throw error;
    }
  }

  /** Window origins the field and the trace parameters currently describe. */
  get origins(): GiLevelOrigins | null {
    return this.#origins;
  }

  get frameSerial(): number {
    return this.#serial;
  }

  /** Writes this frame's parameters (also when nothing is composed). */
  #writeParams(serial: number, origins: GiLevelOrigins, count: number): void {
    const bytes = encodeGiWorldParams({
      levels: this.settings.levels,
      bricksPerAxis: this.settings.logicalBricksPerAxis,
      traceSteps: giWorldProfile(this.settings).traceMaxSteps,
      serial,
      baseVoxelSize: this.settings.baseVoxelSize,
      radianceScale: this.settings.radianceScale,
      origins
    });
    new Uint32Array(bytes, 48, 4).set([...this.#atlasBricks, count]);
    this.device.queue.writeBuffer(this.params, 0, bytes);
  }

  /** Frame-encoded composition of the listed rows; parameters follow `origins`. */
  encode(command: GPUCommandContext, frame: GiSdfClipmapFrame): void {
    if (!this.valid || command.closed) throw new Error("GI clipmap is unavailable for this command");
    if (frame.rows.length > this.settings.composeRowsPerFrame)
      throw new RangeError("GI clipmap compose list exceeds composeRowsPerFrame");
    this.observe(command);
    this.#origins = frame.origins;
    this.#serial = frame.serial;
    this.#writeParams(frame.serial, frame.origins, frame.rows.length);
    if (frame.rows.length === 0) return;
    const words = new Uint32Array(frame.rows.length * STORE.composeEntryWords);
    frame.rows.forEach((row, index) => {
      words[index * 4] = row;
    });
    command.writeBuffer(this.list, 0, words.buffer, 0, words.byteLength);
    const key = [frame.sdf.atlas, frame.sdf.assets, frame.sdf.lookup, frame.sdf.instances, frame.sdf.gridOffsets, frame.sdf.gridInstances];
    if (this.#group === null || !key.every((value, index) => value === this.#group!.key[index])) {
      this.#group = {
        key,
        group: this.device.createBindGroup({
          label: "GI/clipmap compose",
          layout: this.#layout!,
          entries: [
            { binding: B.params, resource: { buffer: this.params } },
            { binding: B.field, resource: { buffer: this.field } },
            { binding: B.rows, resource: { buffer: this.rows } },
            { binding: B.list, resource: { buffer: this.list } },
            { binding: B.assets, resource: { buffer: frame.sdf.assets } },
            { binding: B.lookup, resource: { buffer: frame.sdf.lookup } },
            { binding: B.instances, resource: { buffer: frame.sdf.instances } },
            { binding: B.gridOffsets, resource: { buffer: frame.sdf.gridOffsets } },
            { binding: B.gridInstances, resource: { buffer: frame.sdf.gridInstances } },
            { binding: B.atlas, resource: frame.sdf.atlas },
            { binding: B.sampler, resource: this.sampler }
          ]
        })
      };
    }
    const timing = frame.timing;
    const pass =
      timing === undefined
        ? beginNativeComputePass(command, GI_SDF_COMPOSE_SCOPE, { label: "GI/clipmap compose" })
        : command.gpu_encoder.beginComputePass({
            label: "GI/clipmap compose",
            timestampWrites: {
              querySet: timing.querySet,
              beginningOfPassWriteIndex: timing.first,
              endOfPassWriteIndex: timing.first + 1
            }
          });
    pass.setPipeline(this.#pipeline!);
    pass.setBindGroup(0, this.#group.group);
    pass.dispatchWorkgroups(frame.rows.length);
    pass.end();
    this.composedRows += frame.rows.length;
  }

  /** Atlas layout of the SDF world the composition samples (bricks per axis). */
  setAtlas(bricks: readonly [number, number, number]): void {
    this.#atlasBricks = bricks;
  }
}
