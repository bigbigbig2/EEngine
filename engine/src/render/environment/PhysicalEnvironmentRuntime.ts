import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { CloudResources, type CloudSelection } from "./CloudResources.js";
import { PHYSICAL_LIGHTING_DIAGNOSTICS } from "./PhysicalEnvironmentState.js";
import { AtmosphereLutResources } from "./AtmosphereLutResources.js";
import {
  PhysicalEnvironmentState,
  type EnvironmentPublication,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";
import { PhysicalSkyIblResources, type PhysicalSkyIblSelection } from "./PhysicalSkyIblResources.js";

export type PhysicalEnvironmentView = Readonly<{
  parameters: GPUBuffer;
  luts: AtmosphereLutResources;
  ibl: PhysicalSkyIblSelection | null;
  clouds: CloudSelection | null;
}>;

/** Production owner for the pinned Takram Earth profile. It never submits. */
export class PhysicalEnvironmentRuntime {
  async preparePipelines(): Promise<void> {
    await Promise.all([this.luts.preparePipelines(), this.ibl.preparePipelines()]);
  }
  readonly clouds: CloudResources;
  readonly state = new PhysicalEnvironmentState();
  readonly luts: AtmosphereLutResources;
  readonly ibl: PhysicalSkyIblResources;
  readonly parameters: GPUBuffer;
  private ticket: number | null = null;
  private pendingGeneration: number | null = null;
  private pendingParameters: ArrayBuffer | null = null;
  private destroyed = false;
  private readonly lightingAnchors = new WeakMap<
    object,
    { key: string; position: readonly [number, number, number] }
  >();
  private readonly pendingAnchors = new Map<
    object,
    { key: string; position: readonly [number, number, number] }
  >();

  /** Current same-encoder generation, usable before the frame commits. */
  get queryGeneration(): number {
    return this.pendingGeneration ?? this.state.active?.generation ?? 0;
  }

  constructor(private readonly device: GPUDevice) {
    this.clouds = new CloudResources(device);
    this.luts = new AtmosphereLutResources(device);
    this.ibl = new PhysicalSkyIblResources(device);
    this.parameters = device.createBuffer({
      label: "PhysicalEnvironment/parameters",
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  record(
    encoder: GPUCommandEncoder,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
  ): number | null {
    if (this.destroyed) throw new Error("Physical environment runtime is destroyed");
    if (this.ticket !== null) throw new Error("Physical environment submission is already recorded");
    const active = this.state.active?.snapshot;
    if (active !== undefined && this.luts.ready && sameEnvironment(active, snapshot)) {
      return null;
    }
    const generation = this.state.stage(snapshot, true);
    // The Earth LUT depends on the pinned atmospheric profile, not the sun,
    // scene scale or shadow inputs. Rebuild it only when that profile changes.
    try {
      this.ticket =
        this.luts.record(encoder, active !== undefined && active.lutGeneration !== snapshot.lutGeneration) ??
        0;
    } catch (error) {
      this.state.abort(generation);
      throw error;
    }
    this.pendingParameters = new Float32Array([
      snapshot.sunDirectionWorld[0],
      snapshot.sunDirectionWorld[1],
      snapshot.sunDirectionWorld[2],
      snapshot.worldToUnit,
      snapshot.sunIrradiance[0],
      snapshot.sunIrradiance[1],
      snapshot.sunIrradiance[2],
      generation,
      snapshot.skyLuminanceScale,
      0,
      0,
      0,
    ]).buffer;
    const flags = new Uint32Array(this.pendingParameters);
    flags[9] = PHYSICAL_LIGHTING_DIAGNOSTICS[snapshot.lightingDiagnostic];
    flags[10] = Number(!snapshot.aerialPerspectiveEnabled);
    flags[11] = Number(!snapshot.solarEnabled);
    this.pendingGeneration = generation;
    return generation;
  }

  /** Immutable per-View selection. Cloud lighting captures its own actual
   * anchor once per10Hz tick; no anchor is borrowed from another View. */
  selectView(
    command: GPUCommandContext,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    physicalSky: boolean,
    scope?: object,
    resetLighting = false,
  ): PhysicalEnvironmentView {
    const encoder = command.gpu_encoder;
    const clouds = this.clouds.select(
      command,
      snapshot,
      cameraPosition,
      snapshot.timeSeconds,
      this.luts.views.irradiance,
    );
    let lightingPosition = cameraPosition;
    if (physicalSky && clouds && scope) {
      const key = JSON.stringify([
        Math.floor(snapshot.timeSeconds * 10),
        snapshot.weather!.revision,
        snapshot.sunDirectionWorld,
        snapshot.sunIrradiance,
        snapshot.solarEnabled,
        snapshot.worldToUnit,
        snapshot.skyLuminanceScale,
        snapshot.lutGeneration,
      ]);
      let anchor = resetLighting
        ? undefined
        : (this.pendingAnchors.get(scope) ?? this.lightingAnchors.get(scope));
      if (anchor?.key !== key) anchor = { key, position: [...cameraPosition] };
      this.pendingAnchors.set(scope, anchor);
      lightingPosition = anchor.position;
    }
    const lightingClouds =
      physicalSky && clouds
        ? this.clouds.select(
            command,
            snapshot,
            lightingPosition,
            Math.floor(snapshot.timeSeconds * 10) / 10,
            this.luts.views.irradiance,
          )
        : null;
    const ibl = physicalSky
      ? this.ibl.record(
          encoder,
          this.luts.views,
          this.luts.sampler,
          snapshot,
          lightingPosition,
          lightingClouds,
        )
      : null;
    return Object.freeze({ parameters: this.parameters, luts: this.luts, ibl, clouds });
  }

  commitViews(gpuDone: Promise<unknown>): void {
    for (const [scope, anchor] of this.pendingAnchors) this.lightingAnchors.set(scope, anchor);
    this.pendingAnchors.clear();
    this.clouds.commit(gpuDone);
    if (this.ibl.hasPending) {
      this.ibl.commit(gpuDone);
    }
  }

  abortViews(): void {
    this.pendingAnchors.clear();
    this.clouds.abort();
    this.ibl.abortIfPending();
  }

  /** Uploads staged environment parameters through the owning frame encoder. */
  writeParameters(writeBuffer: (buffer: GPUBuffer, data: ArrayBuffer) => void): void {
    if (this.pendingParameters === null) throw new Error("Physical environment parameters are not staged");
    writeBuffer(this.parameters, this.pendingParameters);
  }

  commit(generation: number, gpuDone: Promise<unknown>): EnvironmentPublication {
    if (this.pendingGeneration !== generation || this.ticket === null)
      throw new Error("Stale physical environment generation");
    if (this.ticket !== 0) {
      this.luts.commit(this.ticket);
      if (this.luts.hasRetired) this.luts.retireCompleted(gpuDone);
    }
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    return this.state.commit(generation);
  }

  abort(generation: number): void {
    if (this.pendingGeneration !== generation || this.ticket === null)
      throw new Error("Stale physical environment generation");
    this.pendingAnchors.clear();
    if (this.ticket !== 0) this.luts.abort(this.ticket);
    this.clouds.abort();
    this.ibl.abortIfPending();
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    this.state.abort(generation);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pendingAnchors.clear();
    if (this.ticket !== null && this.ticket !== 0) this.luts.abort(this.ticket);
    this.pendingParameters = null;
    this.clouds.destroy();
    this.luts.destroy();
    this.ibl.destroy();
    this.parameters.destroy();
  }
}

function sameEnvironment(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">,
): boolean {
  return (
    active.source === next.source &&
    active.weather?.revision === next.weather?.revision &&
    active.timeSeconds === next.timeSeconds &&
    active.solarEnabled === next.solarEnabled &&
    active.lutGeneration === next.lutGeneration &&
    active.worldToUnit === next.worldToUnit &&
    active.skyLuminanceScale === next.skyLuminanceScale &&
    active.lightingDiagnostic === next.lightingDiagnostic &&
    active.aerialPerspectiveEnabled === next.aerialPerspectiveEnabled &&
    active.sunDirectionWorld.every((value, index) => value === next.sunDirectionWorld[index]) &&
    active.sunIrradiance.every((value, index) => value === next.sunIrradiance[index]) &&
    active.shadowLength.every((value, index) => value === next.shadowLength[index])
  );
}
