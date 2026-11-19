import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { GpuNativeMaterialPublication } from "../../../gpu/GpuNativeMaterialPublication.js";
import type { NativeSurfaceGeometry, NativeSurfaceRoute } from "../../surface/NativeSurface.js";
import { projectNativeMaterial } from "../../../shaders/native_material.js";
import { NativeExecutionBins, planNativeExecutionBins } from "../../surface/NativeExecutionBins.js";
import { nativeSurfaceDescriptor, NATIVE_SURFACE_SETTINGS_BYTES } from "../../../shaders/native_surface.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import { GiQueryResources } from "./GiHybridQuery.js";
import { GI_SCREEN_ABI } from "./GiScreenAbi.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../../../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../../gpu/ViewGeometryAbi.js";

export interface GiGuideCamera {
  readonly view: ArrayLike<number>;
  readonly projection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly position: readonly [number, number, number];
}
export interface GiGuideInput {
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTexture;
  readonly publication: GpuNativeMaterialPublication;
  readonly routes: readonly NativeSurfaceRoute[];
  readonly generation: number;
  /** Full GpuScene lineage in physical winner slot order. */
  readonly instanceIdentities: GPUBuffer;
  readonly feedback?: GPUBuffer;
  retain(): { readonly valid: boolean; release(): void };
}

/** Narrow pre-Surface consumer using native winner recovery, C/X/Y inputs and
 * normal projection. Existing GPU bins classify unique Program/BindingSet work. */
export class GiScreenGuide extends GiQueryResources {
  readonly guides: readonly [GPUBuffer, GPUBuffer];
  readonly identities: readonly [GPUBuffer, GPUBuffer];
  private readonly settings: GPUBuffer;
  private readonly camera: GPUBuffer;
  private pending: GPUCommandContext | null = null;
  private references = 1;
  private attached = false;
  private retirementRequested = false;
  attachView(): () => void {
    if (this.attached || this.retirementRequested || !this.valid) {
      throw new Error("GI guide history requires one live View owner");
    }
    this.attached = true;
    this.references++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.attached = false;
        this.references--;
        if (this.references === 0) {
          void super.retire();
        }
      }
    };
  }
  override retire(): Promise<void> {
    if (!this.retirementRequested) {
      this.retirementRequested = true;
      this.references--;
    }
    return this.references === 0 ? super.retire() : this.done;
  }
  private bins!: NativeExecutionBins;
  private binInput!: ReturnType<NativeExecutionBins["createBindings"]>;
  private readonly routes: {
    pipeline: GPUComputePipeline;
    outputs: readonly [GPUBindGroup, GPUBindGroup];
    groups: readonly GPUBindGroup[];
    route: GPUBuffer;
  }[] = [];
  private readonly lease: { readonly valid: boolean; release(): void };
  private constructor(
    device: GPUDevice,
    readonly input: GiGuideInput,
    readonly width: number,
    readonly height: number,
    maximumBytes: number,
    private readonly ledger?: ResourceAccounting,
  ) {
    super(device, maximumBytes, ledger);
    try {
      this.lease = input.retain();
      this.releases.push(() => this.lease.release());
      const pixels = width * height;
      this.guides = [
        this.allocate(pixels * GI_SCREEN_ABI.guideBytes),
        this.allocate(pixels * GI_SCREEN_ABI.guideBytes),
      ];
      this.identities = [
        this.allocate(pixels * GI_SCREEN_ABI.identityBytes),
        this.allocate(pixels * GI_SCREEN_ABI.identityBytes),
      ];
      this.settings = this.allocate(
        NATIVE_SURFACE_SETTINGS_BYTES,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      );
      this.camera = this.allocate(144, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const material = input.publication.retainQuery();
      this.releases.push(() => material.release());
      this.releases.push(() => this.bins?.destroy());
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  static async create(
    device: GPUDevice,
    input: GiGuideInput,
    width: number,
    height: number,
    maximumBytes: number,
    accounting?: ResourceAccounting,
  ): Promise<GiScreenGuide> {
    if (
      !Number.isSafeInteger(maximumBytes) ||
      maximumBytes < 1 ||
      (input.geometry.instances.size / GPU_FRAME_INSTANCE_STRIDE) * 16 > input.instanceIdentities.size
    ) {
      throw new RangeError("GI guide requires complete source lineage capacity");
    }
    if (
      input.visibility.width !== width ||
      input.visibility.height !== height ||
      input.visibility.format !== "rg32uint" ||
      !Number.isInteger(input.generation) ||
      input.generation < 1 ||
      input.generation >= 0xffffffff ||
      (input.instanceIdentities.usage & GPUBufferUsage.STORAGE) === 0
    ) {
      throw new RangeError("GI guide requires complete winner lineage and extent");
    }
    if (
      ![width, height].every(
        (v) => Number.isSafeInteger(v) && v > 0 && v <= device.limits.maxTextureDimension2D,
      ) ||
      width * height * (GI_SCREEN_ABI.guideBytes + GI_SCREEN_ABI.identityBytes) * 2 + 352 > maximumBytes ||
      width * height * 64 > device.limits.maxStorageBufferBindingSize
    ) {
      throw new RangeError("GI complete native guide extent rejected before allocation");
    }
    for (const [index, route] of input.routes.entries()) {
      if (
        input.publication.bins[index]?.programIndex !== route.programIndex ||
        input.publication.bins[index]?.bindingSet !== route.bindingSet
      ) {
        throw new RangeError("GI guide routes must retain publication bin order");
      }
      const source = input.publication.entries.find((entry) => entry.programIndex === route.programIndex);
      if (
        !source ||
        !input.publication.bins.some(
          (bin) => bin.programIndex === route.programIndex && bin.bindingSet === route.bindingSet,
        ) ||
        route.frameInputs.byteLength > Math.max(16, source.program.inputCount * 16) ||
        route.frameInputs.byteLength % 16 !== 0
      ) {
        throw new RangeError("GI guide requires complete immutable native routes");
      }
    }
    if (input.routes.length !== input.publication.bins.length) {
      throw new RangeError("GI guide cannot omit native execution bins");
    }
    const options = {
      width,
      height,
      bins: input.routes.map((r) => ({ programIndex: r.programIndex, bindingSet: r.bindingSet })),
    };
    const plan = planNativeExecutionBins(device.limits, options);
    const routeBytes = input.routes.reduce(
      (sum, route) =>
        sum +
        16 +
        Math.max(
          16,
          input.publication.entries.find((e) => e.programIndex === route.programIndex)!.program.inputCount *
            16,
        ),
      0,
    );
    if (
      width * height * (GI_SCREEN_ABI.guideBytes + GI_SCREEN_ABI.identityBytes) * 2 +
        352 +
        routeBytes +
        plan.queueBytes +
        plan.scratchBytes +
        input.routes.length * 8 +
        80 >
        maximumBytes ||
      input.routes.some(
        (route) =>
          input.publication.entries.find((entry) => entry.programIndex === route.programIndex)?.program
            .virtualTextures && !input.feedback,
      )
    ) {
      throw new RangeError("GI native guide bins, routes and feedback rejected before allocation");
    }
    const result = new GiScreenGuide(device, input, width, height, maximumBytes, accounting);
    try {
      await result.prepare();
      if (!result.valid) {
        throw new Error("GI guide device lost while preparing");
      }
      return result;
    } catch (error) {
      await result.retire();
      throw error;
    }
  }
  private async prepare(): Promise<void> {
    const { input, device } = this;
    this.bins = new NativeExecutionBins(device, {
      width: this.width,
      height: this.height,
      accounting: this.ledger,
      bins: input.routes.map((r) => ({ programIndex: r.programIndex, bindingSet: r.bindingSet })),
    });
    await this.bins.ready;
    if (this.bins.plan.mode === "compact") {
      this.binInput = this.bins.createBindings({
        visibility: input.visibility.createView(),
        meshletWork: input.geometry.completion,
        frameInstances: input.geometry.instances,
        materialDirectory: input.publication.data,
        generation: input.generation,
      });
    }
    this.externalBytes = this.bins.allocatedBytes;
    const compact = this.bins.plan.mode === "compact";
    for (const route of input.routes) {
      const source = input.publication.entries.find((e) => e.programIndex === route.programIndex);
      if (!source) {
        throw new Error("GI guide native program absent from publication");
      }
      const original = input.publication.descriptor(route.programIndex);
      const descriptor = nativeSurfaceDescriptor(
        projectNativeMaterial(source.program, ["normalTS", "normalTSValidity"]),
        original.groups[3]!,
        { compact, unlit: false, reactive: false, giGuide: true },
      );
      validateWorldRayBindings(
        device.limits,
        descriptor.groups.map((entries) => ({ entries: [...entries] })),
      );
      const pipeline = await geometryQueryPipelines(device).prepare({
        label: "GI V3/M5 native guide",
        layout: { bindGroupLayouts: descriptor.groups.map((entries) => ({ entries: [...entries] })) },
        compute: { module: { code: descriptor.source }, entryPoint: "main" },
      });
      const parameters = this.allocate(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const inputs = this.allocate(
        Math.max(16, source.program.inputCount * 16),
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      );
      if (route.frameInputs.byteLength) {
        device.queue.writeBuffer(inputs, 0, route.frameInputs);
      }
      const g = input.geometry;
      const visibility = input.visibility.createView();
      const outputGroup = (index: 0 | 1) => device.createBindGroup({
        label: `GI V3/M5 guide generation ${index}`,
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          ...[
            [0, this.settings],
            [1, g.completion],
            [2, g.residentClusters],
            [4, g.instances],
            [7, this.guides[index]],
            [16, this.identities[index]],
            [17, input.instanceIdentities],
          ].map(([binding, buffer]) => ({
            binding: binding as number,
            resource: { buffer: buffer as GPUBuffer },
          })),
          { binding: 5, resource: visibility },
          ...g.banks.map((buffer, i) => ({ binding: 11 + i, resource: { buffer } })),
        ],
      });
      const resources: GPUBindGroupEntry[][] = [
        [{ binding: 0, resource: { buffer: this.camera } }],
        [
          { binding: 0, resource: { buffer: input.publication.data } },
          { binding: 3, resource: { buffer: parameters } },
          { binding: 4, resource: { buffer: inputs } },
          ...(compact ? [{ binding: 2, resource: { buffer: this.bins.queue! } }] : []),
          ...(source.program.virtualTextures ? [{ binding: 1, resource: { buffer: input.feedback! } }] : []),
        ],
        [...route.materialEntries],
      ];
      this.routes.push({
        pipeline,
        route: parameters,
        outputs: [outputGroup(0), outputGroup(1)],
        groups: resources.map((entries, group) =>
          device.createBindGroup({
            label: "GI V3/M5 native guide",
            layout: pipeline.getBindGroupLayout(group + 1),
            entries,
          }),
        ),
      });
    }
  }
  encode(command: GPUCommandContext, writeIndex: 0 | 1, current: GiGuideCamera, previous?: GiGuideCamera): void {
    if (this.pending) {
      throw new Error("GI guide has an unsubmitted frame");
    }
    if (!this.lease.valid) {
      throw new Error("GI guide immutable source/material lease expired");
    }
    this.observe(command);
    this.pending = command;
    command.observeSubmission({
      submitted: () => {
        this.pending = null;
      },
      aborted: () => {
        this.pending = null;
      },
      failed: () => {
        this.pending = null;
        this.poisoned = true;
      },
    });
    command.onBeforeFinish.addOne(() => {
      if (!this.lease.valid) {
        throw new Error("GI guide lease expired before submit");
      }
    });
    command.clearBuffer(this.guides[writeIndex]);
    command.clearBuffer(this.identities[writeIndex]);
    const bytes = new ArrayBuffer(NATIVE_SURFACE_SETTINGS_BYTES),
      f = new Float32Array(bytes),
      u = new Uint32Array(bytes);
    u.set([this.width, this.height, 0, this.input.generation], 8);
    f.set([...current.position, 1], 12);
    f.set(Array.from(current.view), 16);
    f.set(Array.from(current.inverseViewProjection), 36);
    command.uploadRegions([
      { destination: this.settings, destinationOffset: 0, bytes: new Uint8Array(bytes) },
    ]);
    command.copyBufferToBuffer(
      this.input.geometry.completion,
      VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
      this.settings,
      44,
      4,
    );
    const cameraBytes = new ArrayBuffer(144),
      cf = new Float32Array(cameraBytes),
      cu = new Uint32Array(cameraBytes);
    cf.set(Array.from((previous ?? current).view));
    cf.set(Array.from((previous ?? current).projection), 16);
    cu[32] = Number(previous !== undefined);
    command.uploadRegions([
      { destination: this.camera, destinationOffset: 0, bytes: new Uint8Array(cameraBytes) },
    ]);
    if (this.binInput) {
      command.copyBufferToBuffer(
        this.input.geometry.completion,
        VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
        this.binInput.settings,
        16,
        4,
      );
    }
    this.bins.encode(command.gpu_encoder, this.binInput);
    for (let bin = 0; bin < this.routes.length; bin++) {
      const route = this.routes[bin]!;
      for (let window = 0; window < this.bins.plan.windows; window++) {
        command.uploadRegions([
          {
            destination: route.route,
            destinationOffset: 0,
            bytes: new Uint8Array(new Uint32Array([bin, 0, window * this.routes.length, 0]).buffer),
          },
        ]);
        const pass = command.gpu_encoder.beginComputePass({ label: "GI V3/M5 native guide" });
        pass.setPipeline(route.pipeline);
        pass.setBindGroup(0, route.outputs[writeIndex]);
        route.groups.forEach((group, i) => pass.setBindGroup(i + 1, group));
        if (this.bins.plan.mode === "compact") {
          pass.dispatchWorkgroupsIndirect(this.bins.queue!, this.bins.indirectOffset(bin, window));
        } else {
          pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
        }
        pass.end();
      }
    }
  }
}
