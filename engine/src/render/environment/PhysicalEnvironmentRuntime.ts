import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { AtmosphereLutResources } from "./AtmosphereLutResources.js";
import type { AtmosphereView } from "./AtmosphereView.js";
import { CloudResources, type CloudSelection } from "./CloudResources.js";
import { GlobalWindField } from "./GlobalWindField.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  DEFAULT_GLOBAL_WIND,
  packPhysicalAtmosphereUniform,
  PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
  PhysicalEnvironmentState,
  resolveAtmosphereCelestialState,
  resolveAtmosphereOpticalProfile,
  type EnvironmentPublication,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";
import { PhysicalSkyIblResources, type PhysicalSkyIblSelection } from "./PhysicalSkyIblResources.js";

export type PhysicalEnvironmentView = Readonly<{
  parameters: GPUBuffer;
  luts: AtmosphereLutResources;
  wind: GlobalWindField;
  atmosphereView: AtmosphereView | null;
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
    quantize(cameraPosition[2], horizontalStep, hasPrevious ? previousAnchor[2] : undefined),
  ];
}

/** Production World owner for the dynamic Hillaire 2020 atmosphere profile. Never submits. */
export class PhysicalEnvironmentRuntime {
  readonly clouds: CloudResources;
  readonly state = new PhysicalEnvironmentState();
  readonly luts: AtmosphereLutResources;
  readonly wind: GlobalWindField;
  readonly ibl: PhysicalSkyIblResources;
  readonly parameters: GPUBuffer;
  private ticket: number | null = null;
  private pendingGeneration: number | null = null;
  private pendingParameters: ArrayBuffer | null = null;
  private parametersUploadedInRecord = false;
  private destroyed = false;
  private _clearSkyProbeHorizontalStepMeters = DEFAULT_CLEAR_SKY_PROBE_HORIZONTAL_STEP_METERS;
  private _clearSkyProbeVerticalStepMeters = DEFAULT_CLEAR_SKY_PROBE_VERTICAL_STEP_METERS;
  private committedClearAnchors = new WeakMap<object, readonly [number, number, number]>();
  private readonly stagedClearAnchors = new Map<object, readonly [number, number, number]>();
  private readonly parametersHandle: ResourceHandle | null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.clouds = new CloudResources(device, accounting);
    this.luts = new AtmosphereLutResources(device, accounting);
    this.wind = new GlobalWindField(device, accounting);
    this.ibl = new PhysicalSkyIblResources(device, accounting);
    this.parameters = device.createBuffer({
      label: "PhysicalEnvironment/parameters",
      size: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.parametersHandle =
      accounting?.created(
        {
          owner: "PhysicalEnvironment",
          category: "resident",
          kind: "buffer",
          bytes: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES,
          label: this.parameters.label,
        },
        this.parameters
      ) ?? null;
  }

  async preparePipelines(includeIbl = true): Promise<void> {
    await Promise.all([
      this.luts.preparePipelines(),
      this.wind.preparePipelines(),
      ...(includeIbl ? [this.ibl.preparePipelines()] : []),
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
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    writeBuffer?: (buffer: GPUBuffer, data: ArrayBuffer) => void,
    windGpuConsumersActive = true
  ): number | null {
    if (this.destroyed) {
      throw new Error("Physical environment runtime is destroyed");
    }
    if (this.ticket !== null) {
      throw new Error("Physical environment submission is already recorded");
    }
    const active = this.state.active?.snapshot;
    this.wind.record(
      encoder,
      snapshot.wind ?? DEFAULT_GLOBAL_WIND,
      snapshot.timeSeconds,
      writeBuffer,
      windGpuConsumersActive
    );
    if (active !== undefined && this.luts.ready && sameEnvironment(active, snapshot)) {
      return null;
    }
    const generation = this.state.stage(snapshot, true);
    const packed = packPhysicalAtmosphereUniform(snapshot, generation);
    this.pendingParameters = packed;
    this.parametersUploadedInRecord = false;

    const replace = active !== undefined && active.lutGeneration !== snapshot.lutGeneration;
    const opticalChanged =
      active === undefined ||
      replace ||
      (active.opticalRevision ?? 0) !== (snapshot.opticalRevision ?? 0) ||
      !sameOpticalProfile(active, snapshot);
    const skyViewChanged =
      opticalChanged ||
      active.solarEnabled !== snapshot.solarEnabled ||
      active.sunAngularRadius !== snapshot.sunAngularRadius ||
      (active.celestialRevision ?? 0) !== (snapshot.celestialRevision ?? 0) ||
      !sameVec3(active.sunDirectionWorld, snapshot.sunDirectionWorld) ||
      !sameVec3(active.sunIrradiance, snapshot.sunIrradiance) ||
      !sameCelestial(active, snapshot);

    // Upload the 208 B uniform BEFORE dispatching LUT compute passes.
    if (writeBuffer !== undefined) {
      writeBuffer(this.parameters, packed);
      this.parametersUploadedInRecord = true;
    } else if (typeof this.device.queue?.writeBuffer === "function") {
      this.device.queue.writeBuffer(this.parameters, 0, packed);
    }

    const optical = resolveAtmosphereOpticalProfile(snapshot);
    const celestial = resolveAtmosphereCelestialState(snapshot);
    try {
      this.ticket =
        this.luts.record(encoder, {
          replace,
          rebuildOptical: opticalChanged,
          rebuildSkyView: skyViewChanged,
          parameters: this.parameters,
          bottomRadiusKm: optical.bottomRadiusKm,
          sunZenithCos: snapshot.sunDirectionWorld[1],
          moonZenithCos: celestial.moonDirectionWorld[1],
          writeBuffer,
        }) ?? 0;
    } catch (error) {
      this.pendingParameters = null;
      this.parametersUploadedInRecord = false;
      this.state.abort(generation);
      throw error;
    }
    this.pendingGeneration = generation;
    return generation;
  }

  /** Immutable per-View selection. Cloud lighting captures its own actual
   * anchor once per 10Hz tick; clear sky uses Schmitt-trigger deadband anchors. */
  selectView(
    command: GPUCommandContext | GPUCommandEncoder,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    cameraPosition: readonly [number, number, number],
    physicalSky: boolean,
    scope?: object,
    resetLighting = false,
    atmosphereView: AtmosphereView | null = null,
    inverseViewProjection?: ArrayLike<number>,
    allowClouds = true
  ): PhysicalEnvironmentView {
    const isCommandContext = "gpu_encoder" in command;
    const encoder = isCommandContext ? command.gpu_encoder : command;
    if (atmosphereView !== null && inverseViewProjection !== undefined && isCommandContext) {
      atmosphereView.encode(command, {
        parameters: this.parameters,
        luts: this.luts,
        snapshot,
        cameraPosition,
        inverseViewProjection,
        environmentGeneration: this.queryGeneration,
      });
    }
    const clouds =
      isCommandContext && allowClouds
        ? this.clouds.select(
            command,
            snapshot,
            cameraPosition,
            snapshot.timeSeconds,
            this.luts.views.irradiance,
            this.wind,
            this.luts.views.transmittance,
            this.luts.sampler
          )
        : null;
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
          this.parameters,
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
    return Object.freeze({
      parameters: this.parameters,
      luts: this.luts,
      wind: this.wind,
      atmosphereView,
      ibl,
      clouds,
    });
  }

  commitViews(gpuDone: Promise<unknown>): void {
    this.wind.commit();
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
    this.wind.abort();
    this.stagedClearAnchors.clear();
    this.ibl.abortIfPending();
    this.clouds.abort();
  }

  /** Uploads staged environment parameters through the owning frame encoder if not already uploaded in record(). */
  writeParameters(writeBuffer: (buffer: GPUBuffer, data: ArrayBuffer) => void): void {
    if (this.pendingParameters === null) {
      throw new Error("Physical environment parameters are not staged");
    }
    if (!this.parametersUploadedInRecord) {
      writeBuffer(this.parameters, this.pendingParameters);
      this.parametersUploadedInRecord = true;
    }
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
    this.wind.commit();
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    this.parametersUploadedInRecord = false;
    return this.state.commit(generation);
  }

  abort(generation: number): void {
    if (this.pendingGeneration !== generation || this.ticket === null) {
      throw new Error("Stale physical environment generation");
    }
    if (this.ticket !== 0) {
      this.luts.abort(this.ticket);
    }
    this.wind.abort();
    this.stagedClearAnchors.clear();
    this.ibl.abortIfPending();
    this.clouds.abort();
    if (!this.parametersUploadedInRecord && this.state.active && typeof this.device.queue?.writeBuffer === "function") {
      this.device.queue.writeBuffer(
        this.parameters,
        0,
        packPhysicalAtmosphereUniform(this.state.active.snapshot, this.state.active.generation)
      );
    }
    this.ticket = null;
    this.pendingGeneration = null;
    this.pendingParameters = null;
    this.parametersUploadedInRecord = false;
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
    this.parametersUploadedInRecord = false;
    this.ibl.destroy();
    this.clouds.destroy();
    this.wind.destroy();
    this.luts.destroy();
    this.parameters.destroy();
    if (this.parametersHandle !== null) {
      this.accounting?.destroyed(this.parametersHandle);
    }
  }
}

function sameVec3(a: readonly [number, number, number], b: readonly [number, number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

// Note: aerialStartDistanceKm / aerialMaxDistanceKm only affect per-View AerialPerspective,
// NOT World Transmittance/MultiScattering/SkyView LUTs, so toggling Froxel fog triggers 0 World LUT dispatches.
function sameOpticalProfile(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">
): boolean {
  const a = resolveAtmosphereOpticalProfile(active);
  const b = resolveAtmosphereOpticalProfile(next);
  return (
    a.bottomRadiusKm === b.bottomRadiusKm &&
    a.topRadiusKm === b.topRadiusKm &&
    a.rayleighScaleHeightKm === b.rayleighScaleHeightKm &&
    a.mieScaleHeightKm === b.mieScaleHeightKm &&
    a.miePhaseG === b.miePhaseG &&
    sameVec3(a.rayleighScattering, b.rayleighScattering) &&
    sameVec3(a.mieScattering, b.mieScattering) &&
    sameVec3(a.mieExtinction, b.mieExtinction) &&
    sameVec3(a.ozoneAbsorption, b.ozoneAbsorption) &&
    sameVec3(a.groundAlbedo, b.groundAlbedo)
  );
}

function sameAerialRange(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">
): boolean {
  const a = resolveAtmosphereOpticalProfile(active);
  const b = resolveAtmosphereOpticalProfile(next);
  return (
    a.aerialStartDistanceKm === b.aerialStartDistanceKm &&
    a.aerialMaxDistanceKm === b.aerialMaxDistanceKm
  );
}

function sameCelestial(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">
): boolean {
  const a = resolveAtmosphereCelestialState(active);
  const b = resolveAtmosphereCelestialState(next);
  return (
    a.moonIntensity === b.moonIntensity &&
    a.starIntensity === b.starIntensity &&
    a.lightningSkyFlash === b.lightningSkyFlash &&
    sameVec3(a.moonDirectionWorld, b.moonDirectionWorld) &&
    sameVec3(a.nightAirglow, b.nightAirglow)
  );
}

function sameEnvironment(
  active: PhysicalEnvironmentSnapshot,
  next: Omit<PhysicalEnvironmentSnapshot, "generation">
): boolean {
  // timeSeconds does not enter packPhysicalAtmosphereUniform or Hillaire World LUTs;
  // wind, clouds, and sky IBL consume fresh snapshot.timeSeconds directly per frame.
  // Excluding it avoids spurious per-frame environmentGeneration bumps that invalidate GI.
  return (
    active.source === next.source &&
    active.weather?.revision === next.weather?.revision &&
    active.solarEnabled === next.solarEnabled &&
    active.sunAngularRadius === next.sunAngularRadius &&
    active.lutGeneration === next.lutGeneration &&
    (active.opticalRevision ?? 0) === (next.opticalRevision ?? 0) &&
    (active.celestialRevision ?? 0) === (next.celestialRevision ?? 0) &&
    (active.windRevision ?? 0) === (next.windRevision ?? 0) &&
    active.worldToUnit === next.worldToUnit &&
    active.skyLuminanceScale === next.skyLuminanceScale &&
    (active.skyIblScale ?? 1) === (next.skyIblScale ?? 1) &&
    active.lightingDiagnostic === next.lightingDiagnostic &&
    active.aerialPerspectiveEnabled === next.aerialPerspectiveEnabled &&
    sameVec3(active.sunDirectionWorld, next.sunDirectionWorld) &&
    sameVec3(active.sunIrradiance, next.sunIrradiance) &&
    active.shadowLength.every((value, index) => value === next.shadowLength[index]) &&
    sameOpticalProfile(active, next) &&
    sameAerialRange(active, next) &&
    sameCelestial(active, next)
  );
}
