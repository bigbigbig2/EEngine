import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { GPULightCollection } from "../../../gpu/LightDatabase.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";
import { cloudEntries, cloudLayoutEntries } from "../../environment/CloudResources.js";
import { GiHybridQuery, GiQueryBatch, GiQueryResources, type GiQueryEpoch } from "./GiHybridQuery.js";
import { GI_RADIANCE_ABI as ABI } from "./GiRadianceAbi.js";
import { GI_QUERY_ABI } from "./GiQueryAbi.js";
import { giRadianceWgsl } from "../../../shaders/gi_radiance.js";

export interface GiRadianceLighting {
  readonly lightEpoch: number;
  readonly environmentEpoch: number;
  readonly lights: GPULightCollection;
  /** Immutable raw octahedral radiance, excluding any separately injected sun disc. */
  readonly environment: GPUTextureView;
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly physical?: PhysicalEnvironmentView;
  /** Keeps every external environment/LUT/weather resource alive through all use fences. */
  retain(): { readonly valid: boolean; release(): void };
}
export interface GiRadianceSettings {
  readonly maximumBytes: number;
  readonly batchCapacity: number;
  readonly surfaceUpdatesPerFrame?: number;
  readonly querySteps: number;
  readonly queryRounds: number;
  readonly originEpoch: number;
  readonly deviceEpoch: number;
  readonly radianceScale?: number;
}
export interface GiRadianceDomain {
  readonly window: number;
  readonly kind: 0 | 1;
  readonly base: number;
  readonly capacity: number;
  readonly activeCount: number;
  readonly values: readonly [GPUBuffer, GPUBuffer];
  readonly address: GPUBuffer;
  readonly schedule: GPUBuffer;
}
export interface GiRadianceTiming {
  readonly querySet: GPUQuerySet;
  readonly first: number;
  /** Optional first-chunk pairs. The outer pair spans all chunks in this frame. */
  readonly shadows?: readonly number[];
  readonly gather?: number;
  readonly hitResolve?: number;
  readonly update?: number;
}
const storage = (binding: number, write = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: write ? "storage" : "read-only-storage" },
});
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform" },
});

/** A frozen lighting epoch. Submission advances only the finite chunk cursor;
 * Jacobi parity advances after every domain's complete candidate has been written.
 * Pending light changes belong to the next owner, never mutate a captured sweep. */
export class GiRadianceSolver extends GiQueryResources {
  readonly domains: GiRadianceDomain[] = [];
  readonly control: GPUBuffer;
  readonly frame: GPUBuffer;
  readonly surfaces: GPUBuffer;
  readonly rays: GPUBuffer;
  readonly gathered: GPUBuffer;
  readonly direct: GPUBuffer;
  readonly publications: readonly [GPUBuffer, GPUBuffer];
  private readonly lightingParams: GPUBuffer;
  private readonly capturedLights: GPUBuffer;
  private readonly capturedPhysical: GPUBuffer | undefined;
  private readonly capturedCloud: GPUBuffer | undefined;
  private readonly lightIndices: GPUBuffer;
  private readonly lightList: Uint32Array<ArrayBuffer>;
  private readonly sunEnabled: boolean;
  private readonly captureLease: { readonly valid: boolean; release(): void };
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private readonly groups = new Map<string, readonly GPUBindGroup[][]>();
  private hitGroups: readonly (readonly GPUBindGroup[])[] = [];
  private batch!: GiQueryBatch;
  private shadowBatch!: GiQueryBatch;
  private pending: GPUCommandContext | null = null;
  private initializedCapture = false;
  private parity: 0 | 1 = 0;
  private domainIndex = 0;
  private firstActiveDomain = 0;
  private begin = 0;
  private phase = 0;
  private serial = 0;
  private sweep = 0;
  private stopping = false;
  private childrenDone: Promise<void> | null = null;
  private references = 1;
  private retirementRequested = false;

  retain(): () => void {
    if (this.retirementRequested || !this.valid) {
      throw new Error("GI radiance owner retired");
    }
    this.references++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.references--;
        if (this.references === 0) {
          void this.retireResources();
        }
      }
    };
  }

  /** Same frozen environment used by the solver, including physical sky/clouds. */
  get environmentCapture(): Readonly<{ parameters?: GPUBuffer; clouds?: GPUBuffer }> {
    return { parameters: this.capturedPhysical, clouds: this.capturedCloud };
  }
  readonly lightRevision: number;
  readonly epoch: GiQueryEpoch;
  readonly scale: number;
  readonly sweepChunks: number;
  get publishedParity(): 0 | 1 {
    return this.parity;
  }
  get completedSweeps(): number {
    return this.sweep;
  }
  get seeded(): boolean {
    return this.sweep > 0;
  }
  get atSweepBoundary(): boolean {
    return this.domainIndex === this.firstActiveDomain && this.begin === 0;
  }
  get allocatedBytes(): number {
    return this.byteLength;
  }
  get refreshBound(): number {
    return this.sweepChunks;
  }
  get surfaceUpdatesPerFrame(): number {
    return this.settings.surfaceUpdatesPerFrame ?? this.settings.batchCapacity;
  }
  get queryCounters(): Readonly<{ gather: GPUBuffer; lastShadow: GPUBuffer }> {
    return { gather: this.batch.control, lastShadow: this.shadowBatch.control };
  }

  private constructor(
    readonly query: GiHybridQuery,
    readonly lighting: GiRadianceLighting,
    readonly settings: GiRadianceSettings,
    activeCounts: readonly Readonly<{ ordinary: number; exact: number }>[],
    releaseReservation: () => void,
    accounting?: ResourceAccounting,
  ) {
    super(query.device, settings.maximumBytes, accounting);
    this.releases.push(releaseReservation);
    this.scale = settings.radianceScale ?? 1;
    this.sunEnabled = lighting.physical !== undefined || lighting.sunIrradiance.some((value) => value > 0);
    this.lightRevision = lighting.lights.publicationRevision;
    this.epoch = Object.freeze({
      device: settings.deviceEpoch,
      origin: settings.originEpoch,
      light: lighting.lightEpoch,
      environment: lighting.environmentEpoch,
      camera: 0,
    });
    try {
      const lease = lighting.retain();
      this.captureLease = lease;
      this.releases.push(() => lease.release());
      if (!lease.valid) {
        throw new Error("GI lighting capture lease is not valid");
      }
      this.releases.push(query.retain());
      this.frame = this.allocate(ABI.frameBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.control = this.allocate(ABI.controlBytes);
      this.surfaces = this.allocate(settings.batchCapacity * ABI.surfaceBytes);
      this.rays = this.allocate(settings.batchCapacity * 3 * GI_QUERY_ABI.inputBytes);
      this.gathered = this.allocate(settings.batchCapacity * 3 * 16);
      this.direct = this.allocate(settings.batchCapacity * 16);
      this.publications = [this.allocate(16), this.allocate(16)];
      this.lightingParams = this.allocate(48, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.capturedLights = this.allocate(lighting.lights.buffer_data.size);
      this.capturedPhysical =
        lighting.physical === undefined
          ? undefined
          : this.allocate(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.capturedCloud =
        lighting.physical?.clouds === null || lighting.physical?.clouds === undefined
          ? undefined
          : this.allocate(
              lighting.physical.clouds.parameters.size,
              GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            );
      const indices: number[] = [];
      for (const [kind, table] of [
        [0, lighting.lights.directionalLights],
        [1, lighting.lights.pointLights],
        [2, lighting.lights.spotLights],
      ] as const) {
        for (let at = table.occupancy.nextSetBit(0); at >= 0; at = table.occupancy.nextSetBit(at + 1)) {
          indices.push(kind, at, 0, 0);
        }
      }
      this.lightList = new Uint32Array(indices);
      this.lightIndices = this.allocate(Math.max(16, this.lightList.byteLength));
      if (indices.length > 0) {
        this.device.queue.writeBuffer(this.lightIndices, 0, this.lightList);
      }
      query.windows.forEach((entry, window) => {
        const capacities = [
          { kind: 0 as const, base: 0, capacity: entry.store.brickCount * 512 },
          ...entry.store.attachmentBanks.map((buffer, bank) => ({
            kind: 1 as const,
            base: bank * 1048576,
            capacity: buffer.size / 96,
          })),
        ];
        for (const range of capacities) {
          const counts = activeCounts[window]!;
          const activeCount = range.kind === 0 ? counts.ordinary :
            Math.max(0, Math.min(range.capacity, counts.exact - range.base));
          const address = this.allocate(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
          this.device.queue.writeBuffer(
            address,
            0,
            new Uint32Array([window, range.kind, range.base, range.capacity]),
          );
          this.domains.push({
            ...range,
            window,
            activeCount,
            address,
            schedule: this.allocate(16 + activeCount * 12),
            values: [
              this.allocate(range.capacity * ABI.recordBytes),
              this.allocate(range.capacity * ABI.recordBytes),
            ],
          });
        }
      });
      this.domainIndex = this.firstActiveDomain = this.nextActive(0);
      this.sweepChunks = Math.max(1, Math.ceil(this.domains.reduce((sum, domain) => sum + domain.activeCount, 0) /
        this.surfaceUpdatesPerFrame));
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  private nextActive(index: number): number {
    while (index < this.domains.length && this.domains[index]!.activeCount === 0) {
      index++;
    }
    return index;
  }
  static async create(input: {
    query: GiHybridQuery;
    lighting: GiRadianceLighting;
    settings: GiRadianceSettings;
    accounting?: ResourceAccounting;
  }): Promise<GiRadianceSolver> {
    const { query, lighting, settings } = input;
    const values = [
      settings.maximumBytes,
      settings.batchCapacity,
      settings.surfaceUpdatesPerFrame ?? settings.batchCapacity,
      settings.querySteps,
      settings.queryRounds,
      settings.deviceEpoch,
      settings.originEpoch,
      lighting.lightEpoch,
      lighting.environmentEpoch,
    ];
    if (
      !query.valid ||
      query.windows.length === 0 ||
      !values.every((v) => Number.isSafeInteger(v) && v > 0 && v < 0xffffffff) ||
      !Number.isFinite(settings.radianceScale ?? 1) ||
      (settings.radianceScale ?? 1) <= 0 ||
      ![...lighting.sunDirection, ...lighting.sunIrradiance].every(Number.isFinite) ||
      Math.abs(Math.hypot(...lighting.sunDirection) - 1) > 1e-5 ||
      lighting.sunIrradiance.some((v) => v < 0)
    ) {
      throw new RangeError("GI radiance requires complete admitted geometry and finite lighting capture");
    }
    if (
      settings.querySteps > 4096 ||
      settings.queryRounds > 4096 ||
      Math.ceil((settings.batchCapacity * 3) / 64) > query.device.limits.maxComputeWorkgroupsPerDimension ||
      !Number.isFinite(Math.fround(settings.radianceScale ?? 1)) ||
      Math.fround(settings.radianceScale ?? 1) <= 0
    ) {
      throw new RangeError("GI radiance complete dispatch/scale capability rejected before allocation");
    }
    const copySources = [
      lighting.lights.buffer_data,
      ...(lighting.physical
        ? [
            lighting.physical.parameters,
            ...(lighting.physical.clouds ? [lighting.physical.clouds.parameters] : []),
          ]
        : []),
    ];
    if (
      copySources.some(
        (buffer) =>
          (buffer.usage & GPUBufferUsage.COPY_SRC) === 0 ||
          buffer.size >
            Math.min(query.device.limits.maxBufferSize, query.device.limits.maxStorageBufferBindingSize),
      )
    ) {
      throw new RangeError("GI lighting capture requires admitted COPY_SRC publications");
    }
    const activeCounts = await Promise.all(query.windows.map(({ store }) => store.submittedActiveCounts()));
    if (!query.valid) {
      throw new Error("GI query retired while acquiring submitted surface counts");
    }
    const records = query.windows.reduce(
      (sum, entry) => sum + entry.store.brickCount * 512 + entry.store.capacity.attachmentCapacity,
      0,
    );
    const domainCount = query.windows.reduce((sum, entry) => sum + 1 + entry.store.attachmentBanks.length, 0);
    const fixed =
      64 +
      64 +
      48 +
      32 +
      Math.max(16, lighting.lights.buffer_data.size) +
      (lighting.physical === undefined ? 0 : 64) +
      (lighting.physical?.clouds?.parameters.size ?? 0) +
      Math.max(
        16,
        (lighting.lights.directionalLights.count +
          lighting.lights.pointLights.count +
          lighting.lights.spotLights.count) *
          16,
      );
    const ownBytes =
      records * ABI.recordBytes * 2 +
      domainCount * 32 +
      activeCounts.reduce((sum, counts) => sum + counts.ordinary + counts.exact, 0) * 12 +
      settings.batchCapacity * (ABI.surfaceBytes + 3 * GI_QUERY_ABI.inputBytes + 3 * 16 + 16) +
      fixed;
    const largest = Math.max(
      settings.batchCapacity * 3 * GI_QUERY_ABI.inputBytes,
      ...query.windows.flatMap((entry, i) => [
        entry.store.brickCount * 512 * ABI.recordBytes,
        ...entry.store.attachmentBanks.map((buffer) => (buffer.size / 96) * ABI.recordBytes),
        ...entry.store.attachmentBanks.map((buffer, bank) =>
          16 + Math.max(0, Math.min(buffer.size / 96, activeCounts[i]!.exact - bank * 1048576)) * 12),
        16 + activeCounts[i]!.ordinary * 12,
      ]),
    );
    if (
      !Number.isSafeInteger(ownBytes) ||
      ownBytes > settings.maximumBytes ||
      largest > Math.min(query.device.limits.maxStorageBufferBindingSize, query.device.limits.maxBufferSize)
    ) {
      throw new RangeError("GI radiance complete bank/scratch capacity rejected before allocation");
    }
    const reservation = query.reserveBatch(ownBytes);
    let result: GiRadianceSolver;
    try {
      result = new GiRadianceSolver(
        query,
        Object.freeze({
          ...lighting,
          sunDirection: Object.freeze([...lighting.sunDirection]) as readonly [number, number, number],
          sunIrradiance: Object.freeze([...lighting.sunIrradiance]) as readonly [number, number, number],
        }),
        Object.freeze({ ...settings }),
        activeCounts,
        reservation,
        input.accounting,
      );
    } catch (error) {
      reservation();
      throw error;
    }
    try {
      await result.prepare(input.accounting);
      if (!result.valid) {
        throw new Error("GI radiance device lost during preparation");
      }
      return result;
    } catch (error) {
      await result.retire();
      throw error;
    }
  }
  acquirePublished(command: GPUCommandContext): Readonly<{
    domains: readonly GiRadianceDomain[];
    parity: 0 | 1;
    publication: GPUBuffer;
    epoch: GiQueryEpoch;
    scale: number;
    sweep: number;
    serial: number;
  }> {
    if (!this.valid || !this.seeded || this.stopping) {
      throw new Error("GI radiance has no initialized captured publication");
    }
    this.query.observeUse(command);
    this.observe(command);
    const capturedSerial = this.serial;
    command.onBeforeFinish.addOne(() => {
      if (this.serial !== capturedSerial || !this.captureLease.valid) {
        throw new Error("GI radiance changed before captured View submission");
      }
    });
    return {
      domains: this.domains,
      parity: this.parity,
      publication: this.publications[this.parity],
      epoch: this.epoch,
      scale: this.scale,
      sweep: this.sweep,
      serial: this.serial,
    };
  }
  private async prepare(accounting?: ResourceAccounting): Promise<void> {
    const { query, device, settings } = this;
    const batchSettings = {
      rayCount: settings.batchCapacity * 3,
      queueCapacity: settings.batchCapacity * 3,
      stepsPerRound: settings.querySteps,
      rounds: settings.queryRounds,
      epoch: this.epoch,
      maximumBytes: settings.maximumBytes,
    };
    this.batch = await query.prepareBatch(this.rays, batchSettings, accounting);
    this.shadowBatch = await query.prepareBatch(
      this.rays,
      { ...batchSettings, rayCount: settings.batchCapacity, queueCapacity: settings.batchCapacity },
      accounting,
    );
    const physical = this.lighting.physical;
    const code = giRadianceWgsl(physical !== undefined, physical?.clouds != null);
    const geometryEntries = [uniform(0), ...Array.from({ length: 8 }, (_, i) => storage(i + 1))];
    const workEntries = [
      storage(0),
      storage(1, true),
      storage(2, true),
      storage(3, true),
      storage(4),
      storage(5, true),
      storage(6, true),
      storage(7, true),
      storage(8),
      storage(9, true),
      storage(10),
      storage(11, true),
    ];
    const lightEntries: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      storage(1),
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      storage(40),
      ...(physical === undefined
        ? []
        : [
            uniform(3),
            ...[4, 5, 6].map((binding) => ({
              binding,
              visibility: GPUShaderStage.COMPUTE,
              texture: {
                sampleType: "float" as const,
                viewDimension: binding === 4 ? ("2d" as const) : ("3d" as const),
              },
            })),
            { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" as const } },
          ]),
      ...(physical?.clouds ? cloudLayoutEntries(8, GPUShaderStage.COMPUTE) : []),
    ];
    const lightResources: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.lightingParams } },
      { binding: 1, resource: { buffer: this.capturedLights } },
      { binding: 2, resource: this.lighting.environment },
      { binding: 40, resource: { buffer: this.lightIndices } },
      ...(physical === undefined
        ? []
        : [
            { binding: 3, resource: { buffer: this.capturedPhysical! } },
            { binding: 4, resource: physical.luts.views.transmittance },
            { binding: 5, resource: physical.luts.views.scattering },
            { binding: 6, resource: physical.luts.views.higherOrderScattering },
            { binding: 7, resource: physical.luts.sampler },
          ]),
      ...(physical?.clouds ? cloudEntries({ ...physical.clouds, parameters: this.capturedCloud! }, 8) : []),
    ];
    const stages = [
      "prepare",
      "gather_rays",
      "shadow_rays",
      "shadow_resolve",
      "clear_gather",
      "gather_hits",
      "update",
      "publish",
      "schedule_surfaces",
    ];
    const uses: Record<string, readonly number[][]> = {
      prepare: [[0, 1, 2, 3, 4, 5, 6, 7], [0, 2, 5, 6, 7, 11], [], []],
      gather_rays: [[0], [2, 3, 7, 8], [], []],
      shadow_rays: [[0], [2, 3, 5, 7, 8], lightEntries.map((e) => e.binding), []],
      shadow_resolve: [[0], [4, 5, 6], [], []],
      clear_gather: [[0], [2, 4, 5, 10], lightEntries.map((e) => e.binding), []],
      gather_hits: [[0], [4, 5, 7, 10], [], [0, 1, 2]],
      update: [[0], [0, 1, 2, 5, 6, 7, 11], [], []],
      publish: [[0], [7, 9], [], []],
      schedule_surfaces: [[0, 8], [0, 11], [], []],
    };
    for (const name of stages) {
      const all = [geometryEntries, workEntries, lightEntries, [uniform(0), storage(1), storage(2)]];
      const layouts = all.map((entries, group) =>
        entries.filter((e) => uses[name]![group]!.includes(e.binding)),
      );
      validateWorldRayBindings(
        device.limits,
        layouts.map((entries) => ({ entries })),
      );
      const pipeline = await geometryQueryPipelines(device).prepare({
        label: `GI V3/M4 ${name}`,
        layout: { bindGroupLayouts: layouts.map((entries) => ({ entries })) },
        compute: { module: { label: "GI V3/M4 radiance", code }, entryPoint: name },
      });
      this.pipelines.set(name, pipeline);
      const byDomain: GPUBindGroup[][] = [];
      for (const domain of this.domains) {
        const store = query.windows[domain.window]!.store;
        const geometryBuffers = [
          this.frame,
          store.data,
          store.attributes,
          store.fragments,
          store.attachmentBanks[domain.kind === 0 ? 0 : domain.base / 1048576]!,
          store.source.references,
          store.source.catalog,
          store.source.source.identitySnapshot,
          store.activeOrdinary,
        ];
        for (let parity = 0; parity < 2; parity++) {
          const work = [
            domain.values[parity]!,
            domain.values[1 - parity]!,
            this.surfaces,
            this.rays,
            name === "shadow_resolve" ? this.shadowBatch.states : this.batch.states,
            this.gathered,
            this.direct,
            this.control,
            query.sceneBounds,
            this.publications[1 - parity]!,
            this.publications[parity]!,
            domain.schedule,
          ];
          const resources = [
            geometryBuffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
            work.map((buffer, binding) => ({ binding, resource: { buffer } })),
            lightResources,
            [],
          ];
          byDomain.push(
            layouts.slice(0, 3).map((entries, group) =>
              device.createBindGroup({
                label: `GI V3/M4 ${name}/${group}`,
                layout: pipeline.getBindGroupLayout(group),
                entries: resources[group]!.filter((e) => entries.some((l) => l.binding === e.binding)),
              }),
            ),
          );
        }
      }
      this.groups.set(name, byDomain);
      if (name === "gather_hits") {
        this.hitGroups = this.domains.map((domain) =>
          [0, 1].map((parity) =>
            device.createBindGroup({
              label: "GI V3/M4 captured hit B",
              layout: pipeline.getBindGroupLayout(3),
              entries: [domain.address, domain.values[parity]!, query.windows[domain.window]!.store.data].map(
                (buffer, binding) => ({ binding, resource: { buffer } }),
              ),
            }),
          ),
        );
      }
    }
  }
  /** One budgeted slice of one sweep. All Views in a command share the slice. */
  encode(command: GPUCommandContext, timing?: GiRadianceTiming): void {
    if (this.pending === command) {
      return;
    }
    if (this.stopping || this.pending !== null || !this.valid || !this.captureLease.valid) {
      throw new Error("GI radiance update requires one live submitted world round");
    }
    if (this.serial >= 0xfffffffd) {
      throw new RangeError("GI radiance serial requires a new captured epoch before wrapping");
    }
    if (timing) {
      const pairs = [
        timing.first,
        ...(timing.shadows ?? []),
        ...([timing.gather, timing.hitResolve, timing.update].filter((v) => v !== undefined) as number[]),
      ];
      const used = new Set<number>();
      for (const pair of pairs) {
        if (
          !this.device.features.has("timestamp-query") ||
          !Number.isInteger(pair) ||
          pair < 0 ||
          pair + 1 >= timing.querySet.count ||
          used.has(pair) ||
          used.has(pair + 1)
        ) {
          throw new RangeError("GI radiance timing requires distinct negotiated timestamp pairs");
        }
        used.add(pair);
        used.add(pair + 1);
      }
      if (timing.shadows && timing.shadows.length !== this.lightList.length / 4 + 1) {
        throw new RangeError("GI shadow timing must cover every captured light");
      }
    }
    command.onBeforeFinish.addOne(() => {
      if (!this.captureLease.valid) {
        throw new Error("GI lighting resources retired before submission");
      }
    });
    const firstCapture = !this.initializedCapture;
    if (
      firstCapture &&
      (this.lighting.lights.buffer_data.size !== this.capturedLights.size ||
        this.lighting.lights.publicationRevision !== this.lightRevision)
    ) {
      throw new Error("GI light publication changed before capture");
    }
    this.query.observeUse(command);
    this.observe(command);
    this.pending = command;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        this.pending = null;
      },
      failed: () => {
        this.pending = null;
        this.poisoned = true;
      },
    });
    if (firstCapture) {
      const lights = this.lighting.lights;
      if (
        lights.buffer_data.size !== this.capturedLights.size ||
        lights.publicationRevision !== this.lightRevision
      ) {
        throw new Error("GI light publication changed before capture");
      }
      command.copyBufferToBuffer(lights.buffer_data, 0, this.capturedLights, 0, this.capturedLights.size);
      if (this.capturedPhysical) {
        command.copyBufferToBuffer(this.lighting.physical!.parameters, 0, this.capturedPhysical, 0, 64);
      }
      if (this.capturedCloud) {
        command.copyBufferToBuffer(
          this.lighting.physical!.clouds!.parameters,
          0,
          this.capturedCloud,
          0,
          this.capturedCloud.size,
        );
      }
      const lightingBytes = new ArrayBuffer(48),
        lf = new Float32Array(lightingBytes),
        lu = new Uint32Array(lightingBytes);
      lf.set(this.lighting.sunDirection, 0);
      lf.set(this.lighting.sunIrradiance, 4);
      lu.set(
        [
          this.lightList.length / 4,
          0,
          0,
          Number(this.sunEnabled),
        ],
        8,
      );
      command.uploadRegions([
        { destination: this.lightingParams, destinationOffset: 0, bytes: new Uint8Array(lightingBytes) },
      ]);
      for (const domain of this.domains) {
        command.clearBuffer(domain.values[0]);
        command.clearBuffer(domain.values[1]);
      }
    }
    if (this.atSweepBoundary) {
      command.copyBufferToBuffer(
        this.publications[this.parity],
        0,
        this.publications[1 - this.parity]!,
        0,
        16,
      );
    }
    command.clearBuffer(this.control);
    let domainIndex = this.domainIndex;
    let begin = this.begin;
    let remaining = this.surfaceUpdatesPerFrame;
    let firstChunk = true;
    const stamp = (timestampWrites: GPUComputePassTimestampWrites) => {
      command.gpu_encoder.beginComputePass({ label: "GI V3/M4 budgeted sweep slice", timestampWrites }).end();
    };
    if (timing) {
      stamp({ querySet: timing.querySet, beginningOfPassWriteIndex: timing.first });
    }
    while (remaining > 0 && domainIndex < this.domains.length) {
      const domain = this.domains[domainIndex]!;
      const count = Math.min(remaining, this.settings.batchCapacity, domain.activeCount - begin);
      this.encodeChunk(command, domainIndex, begin, count, firstChunk ? timing : undefined);
      firstChunk = false;
      remaining -= count;
      begin += count;
      if (begin === domain.activeCount) {
        begin = 0;
        domainIndex = this.nextActive(domainIndex + 1);
      }
    }
    if (timing) {
      stamp({ querySet: timing.querySet, endOfPassWriteIndex: timing.first + 1 });
    }
    command.observeSubmission({
      submitted: () => {
        this.initializedCapture = true;
        this.pending = null;
        this.serial++;
        this.begin = begin;
        this.domainIndex = domainIndex;
        if (domainIndex === this.domains.length) {
          this.domainIndex = this.firstActiveDomain;
          this.parity = (1 - this.parity) as 0 | 1;
          this.phase = 1;
          this.sweep++;
        }
      },
      aborted: () => {
        this.pending = null;
      },
      failed: () => {
        this.pending = null;
        this.poisoned = true;
      },
    });
  }

  private encodeChunk(
    command: GPUCommandContext, domainIndex: number, begin: number, count: number, timing?: GiRadianceTiming,
  ): void {
    const domain = this.domains[domainIndex]!;
    const upload = (light: number) => {
      const bytes = new ArrayBuffer(64),
        u = new Uint32Array(bytes),
        f = new Float32Array(bytes);
      u.set([
        begin,
        count,
        domain.activeCount,
        this.lighting.lightEpoch,
        this.serial + 1,
        this.phase,
        light,
        domain.window,
        domain.kind,
        domain.base,
        this.query.windows[domain.window]!.store.brickCount * 512,
        this.sweep,
      ]);
      f.set([0.22, this.scale, 1e20, this.sweepChunks], 12);
      command.uploadRegions([
        { destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(bytes) },
      ]);
    };
    const run = (
      name: string,
      rays = false,
      hit?: GPUBindGroup,
      timestampWrites?: GPUComputePassTimestampWrites,
    ) => {
      const pass = command.gpu_encoder.beginComputePass({ label: `GI V3/M4 ${name}`, timestampWrites });
      pass.setPipeline(this.pipelines.get(name)!);
      this.groups
        .get(name)!
        [domainIndex * 2 + this.parity]!.forEach((group, index) => pass.setBindGroup(index, group));
      if (hit) {
        pass.setBindGroup(3, hit);
      }
      pass.dispatchWorkgroups(
        Math.ceil(
          (name === "schedule_surfaces" ? domain.activeCount : count * (rays ? 3 : 1)) /
            64,
        ),
      );
      pass.end();
    };
    upload(0);
    if (begin === 0) {
      command.clearBuffer(domain.schedule, 0, 16);
      run("schedule_surfaces");
    }
    run("prepare");
    // A disabled sun produces only resolved/unused sentinels. Explicit shadow
    // timing may still request its diagnostic slot with the same index ABI.
    const firstLight = this.sunEnabled || timing?.shadows ? 0 : 1;
    for (let light = firstLight; light <= this.lightList.length / 4; light++) {
      upload(light);
      run("shadow_rays");
      this.shadowBatch.encode(
        command,
        this.epoch,
        timing?.shadows ? { querySet: timing.querySet, first: timing.shadows[light]! } : undefined,
        true,
        count,
      );
      run("shadow_resolve");
    }
    if (this.phase !== 0) {
      run("gather_rays", true);
      this.batch.encode(
        command,
        this.epoch,
        timing?.gather === undefined ? undefined : { querySet: timing.querySet, first: timing.gather },
        true,
        count * 3,
      );
      run(
        "clear_gather",
        true,
        undefined,
        timing?.hitResolve === undefined
          ? undefined
          : { querySet: timing.querySet, beginningOfPassWriteIndex: timing.hitResolve },
      );
      for (let i = 0; i < this.hitGroups.length; i++) {
        run(
          "gather_hits",
          true,
          this.hitGroups[i]![this.parity],
          timing?.hitResolve !== undefined && i === this.hitGroups.length - 1
            ? { querySet: timing.querySet, endOfPassWriteIndex: timing.hitResolve + 1 }
            : undefined,
        );
      }
    }
    run(
      "update",
      false,
      undefined,
      timing?.update === undefined
        ? undefined
        : {
            querySet: timing.querySet,
            beginningOfPassWriteIndex: timing.update,
            endOfPassWriteIndex: timing.update + 1,
          },
    );
    run("publish");
  }
  override retire(): Promise<void> {
    if (!this.retirementRequested) {
      this.retirementRequested = true;
      this.references--;
    }
    return this.references === 0 ? this.retireResources() : this.done;
  }
  private retireResources(): Promise<void> {
    if (!this.childrenDone) {
      this.stopping = true;
      if (this.pending && !this.pending.closed) {
        this.pending.abort(new Error("GI radiance owner retired"));
      }
      this.childrenDone = Promise.all([this.batch?.retire(), this.shadowBatch?.retire()]).then(() =>
        super.retire(),
      );
    }
    return this.childrenDone;
  }
}
