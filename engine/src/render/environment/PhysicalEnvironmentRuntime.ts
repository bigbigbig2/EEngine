import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { AtmosphereLutResources } from "./AtmosphereLutResources.js";
import { CloudResources, type CloudSelection } from "./CloudResources.js";
import {
  PHYSICAL_LIGHTING_DIAGNOSTICS,
  PhysicalEnvironmentState,
  type EnvironmentPublication,
  type PhysicalEnvironmentSnapshot
} from "./PhysicalEnvironmentState.js";
import { PhysicalSkyIblResources, type PhysicalSkyIblSelection } from "./PhysicalSkyIblResources.js";

export type PhysicalEnvironmentView = Readonly<{
  parameters: GPUBuffer;
  luts: AtmosphereLutResources;
  ibl: PhysicalSkyIblSelection | null;
  clouds: CloudSelection | null;
}>;

export const DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS = 100;
export const DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS = 5;
export const CLEAR_SKY_PROBE_HYSTERESIS_RATIO = 0.75;

export function validateClearSkyProbeSpacingMeters(
  horizontalStepMeters: number,
  verticalStepMeters: number
): void {
  if (
    !Number.isFinite(horizontalStepMeters) ||
    horizontalStepMeters <= 0 ||
    !Number.isFinite(verticalStepMeters) ||
    verticalStepMeters <= 0
  ) {
    throw new RangeError("Clear-sky probe spacing must be positive and finite");
  }
}

/** Stable clear-sky anchor with optional Schmitt-trigger deadband around the last
 * committed anchor so boundary hover never chatters between adjacent cells. */
export function stableClearSkyProbeAnchor(
  cameraPosition: readonly [number, number, number],
  worldToUnit: number,
  horizontalStepMeters = DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS,
  verticalStepMeters = DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS,
  previousAnchor?: readonly [number, number, number] | null
): readonly [number, number, number] {
  if (!Number.isFinite(worldToUnit) || worldToUnit <= 0) {
    throw new RangeError("Clear-sky probe requires a positive world scale");
  }
  if (!cameraPosition.every(Number.isFinite)) {
    throw new RangeError("Clear-sky probe position must be finite");
  }
  validateClearSkyProbeSpacingMeters(horizontalStepMeters, verticalStepMeters);
  const metersPerWorldUnit = worldToUnit * 1000;
  const horizontalStep = horizontalStepMeters / metersPerWorldUnit;
  const verticalStep = verticalStepMeters / metersPerWorldUnit;
  const quantize = (value: number, step: number, prior?: number): number => {
    if (prior !== undefined && Number.isFinite(prior)) {
      if (Math.abs(value - prior) <= step * CLEAR_SKY_PROBE_HYSTERESIS_RATIO) {
        return Object.is(prior, -0) ? 0 : prior;
      }
    }
    const result = Math.round(value / step) * step;
    return Object.is(result, -0) ? 0 : result;
  };
  const hasPrevious =
    previousAnchor !== undefined &&
    previousAnchor !== null &&
    previousAnchor.length === 3 &&
    previousAnchor.every(Number.isFinite);
  return [
    quantize(cameraPosition[0], horizontalStep, hasPrevious ? previousAnchor[0] : undefined),
    quantize(cameraPosition[1], verticalStep, hasPrevious ? previousAnchor[1] : undefined),
    quantize(cameraPosition[2], horizontalStep, hasPrevious ? previousAnchor[2] : undefined)
  ];
}

/** Production owner for the pinned Takram Earth profile. It never submits. */
export class PhysicalEnvironmentRuntime {
  readonly clouds: CloudResources;
  readonly state = new PhysicalEnvironmentState();
  readonly luts: AtmosphereLutResources;
  readonly ibl: PhysicalSkyIblResources;
  readonly parameters: GPUBuffer;
  private ticket: number | null = null;
  private pendingGeneration: number | null = null;
  private pendingParameters: ArrayBuffer | null = null;
  private destroyed = false;
  private _clearSkyProbeHorizontalStepMeters = DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS;
  private _clearSkyProbeVerticalStepMeters = DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS;
  private committedClearAnchors = new WeakMap<object, readonly [number, number, number]>();
  private readonly stagedClearAnchors = new Map<object, readonly [number, number, number]>();

  constructor(private readonly device: GPUDevice) {
    this.clouds = new CloudResources(device);
    this.luts = new AtmosphereLutResources(device);
    this.ibl = new PhysicalSkyIblResources(device);
    this.parameters = device.createBuffer({
      label: "PhysicalEnvironment/parameters",
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
  }

  async preparePipelines(includeIbl = true): Promise<void> {
    await Promise.all([
      this.luts.preparePipelines(),
      ...(includeIbl ? [this.ibl.preparePipelines()] : [])
    ]);
  }

  /** Current same-encoder generation, usable before the frame commits. */
  get queryGeneration(): number {
    return this.pendingGeneration ?? this.state.active?.generation ?? 0;
  }

  get clearSkyIblUpdatesEnabled(): boolean {
    return this.ibl.clearSkyUpdatesEnabled;
  }

  set clearSkyIblUpdatesEnabled(enabled: boolean) {
    this.ibl.clearSkyUpdatesEnabled = enabled;
  }

  get clearSkyProbeSpacingMeters(): readonly [number, number] {
    return [this._clearSkyProbeHorizontalStepMeters, this._clearSkyProbeVerticalStepMeters];
  }

  setClearSkyProbeSpacingMeters(horizontalStepMeters: number, verticalStepMeters: number): void {
    validateClearSkyProbeSpacingMeters(horizontalStepMeters, verticalStepMeters);
    this._clearSkyProbeHorizontalStepMeters = horizontalStepMeters;
    this._clearSkyProbeVerticalStepMeters = verticalStepMeters;
    this.committedClearAnchors = new WeakMap();
    this.stagedClearAnchors.clear();
  }

  record(
    encoder: GPUCommandEncoder,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">
  ): number | null {
    if (this.destroyed) {
      throw new Error("Physical environment runtime is destroyed");
    }
    if (this.ticket !== null) {
      throw new Error("Physical environment submission is already recorded");
    }
    const active = this.state.active?.snapshot;
    if (active !== undefined && this.luts.ready && sameEnvironment(active, snapshot)) {
      return null;
    }
    const generation = this.state.stage(snapshot, true);
    // The Earth LUT depends on the pinned atmospheric profile, not the sun,
    // scene scale or shadow inputs. Rebuild it only when that profile changes.
    try {
      this.ticket =
        this.luts.record(
          encoder,
          active !== undefined && active.lutGeneration !== snapshot.lutGeneration
        ) ?? 0;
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
      snapshot.skyIblScale ?? 1,
      0,
      0,
      0
    ]).buffer;
    const flags = new Uint32Array(this.pendingParameters);
    flags[9] = PHYSICAL_LIGHTING_DIAGNOSTICS[snapshot.lightingDiagnostic];
    flags[10] = Number(!snapshot.aerialPerspectiveEnabled);
    flags[11] = Number(!snapshot.solarEnabled);
    this.pendingGeneration = generation;
    return generation;
  }

  /** Immutable per-View selection. Cloud lighting captures its own actual
   * anchor once per 10Hz tick; clear sky uses Schmitt-trigger deadband anchors. */
  selectView(
    command: GPUCommandContext,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    physicalSky: boolean,
    scope?: object,
    resetLighting = false
  ): PhysicalEnvironmentView {
    const encoder = command.gpu_encoder;
    const clouds = this.clouds.select(
      command,
      snapshot,
      cameraPosition,
      snapshot.timeSeconds,
      this.luts.views.irradiance
    );
    const previousClearAnchor =
      clouds === null && scope !== undefined && !resetLighting
        ? (this.committedClearAnchors.get(scope) ?? null)
        : null;
    const probeAnchor =
      clouds === null
        ? stableClearSkyProbeAnchor(
            cameraPosition,
            snapshot.worldToUnit,
            this._clearSkyProbeHorizontalStepMeters,
            this._clearSkyProbeVerticalStepMeters,
            previousClearAnchor
          )
        : cameraPosition;
    if (clouds === null && scope !== undefined) {
      this.stagedClearAnchors.set(scope, probeAnchor);
    }
    const ibl = physicalSky
      ? this.ibl.record(
          encoder,
          this.luts.views,
          this.luts.sampler,
          snapshot,
          probeAnchor,
          clouds,
          scope,
          this.clouds,
          resetLighting
        )
      : null;
    return Object.freeze({ parameters: this.parameters, luts: this.luts, ibl, clouds });
  }

  commitViews(gpuDone: Promise<unknown>): void {
    for (const [scope, anchor] of this.stagedClearAnchors) {
      this.committedClearAnchors.set(scope, anchor);
    }
    this.stagedClearAnchors.clear();
    this.clouds.commit(gpuDone);
    if (this.ibl.hasPending) {
      this.ibl.commit(gpuDone);
    } else {
      this.ibl.retireUnusedScopes(gpuDone);
    }
  }

  abortViews(): void {
    this.stagedClearAnchors.clear();
    this.ibl.abortIfPending();
    this.clouds.abort();
  }

  /** Uploads staged environment parameters through the owning frame encoder. */
  writeParameters(writeBuffer: (buffer: GPUBuffer, data: ArrayBuffer) => void): void {
    if (this.pendingParameters === null) {
      throw new Error("Physical environment parameters are not staged");
    }
    writeBuffer(this.parameters, this.pendingParameters);
  }

  commit(generation: number, gpuDone: Promise<unknown>): EnvironmentPublication {
    if (this.pendingGeneration !== generation || this.ticket === null) {
      throw new Error("Stale physical environment generation");
    }
    if (this.ticket !== 0) {
      this.luts.commit(this.ticket);
      if (this.luts.hasRetired) {
        this.luts.retireCompleted(gpuDone);
      }
    }
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    return this.state.commit(generation);
  }

  abort(generation: number): void {
    if (this.pendingGeneration !== generation || this.ticket === null) {
      throw new Error("Stale physical environment generation");
    }
    if (this.ticket !== 0) {
      this.luts.abort(this.ticket);
    }
    this.stagedClearAnchors.clear();
    this.ibl.abortIfPending();
    this.clouds.abort();
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    this.state.abort(generation);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.ticket !== null && this.ticket !== 0) {
      this.luts.abort(this.ticket);
    }
    this.stagedClearAnchors.clear();
    this.pendingParameters = null;
    this.ibl.destroy();
    this.clouds.destroy();
    this.luts.destroy();
    this.parameters.destroy();
  }
}

function sameEnvironment(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">
): boolean {
  return (
    active.source === next.source &&
    active.weather?.revision === next.weather?.revision &&
    active.timeSeconds === next.timeSeconds &&
    active.solarEnabled === next.solarEnabled &&
    active.lutGeneration === next.lutGeneration &&
    active.worldToUnit === next.worldToUnit &&
    active.skyLuminanceScale === next.skyLuminanceScale &&
    (active.skyIblScale ?? 1) === (next.skyIblScale ?? 1) &&
    active.lightingDiagnostic === next.lightingDiagnostic &&
    active.aerialPerspectiveEnabled === next.aerialPerspectiveEnabled &&
    active.sunDirectionWorld.every((value, index) => value === next.sunDirectionWorld[index]) &&
    active.sunIrradiance.every((value, index) => value === next.sunIrradiance[index]) &&
    active.shadowLength.every((value, index) => value === next.shadowLength[index])
  );
}
