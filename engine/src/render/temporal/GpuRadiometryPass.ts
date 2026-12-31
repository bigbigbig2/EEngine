import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { recordGpuReadback, submitGpuCommands, writeGpuBuffer } from "../../gpu/GpuQueueEvidence.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { resolveTextureView } from "../RenderTargetViews.js";

import {
  EXPOSURE_BIN_COUNT,
  EXPOSURE_STATE_BYTES,
  EXPOSURE_SETTINGS_BYTES,
  EXPOSURE_CENTER_SIGMA,
  EXPOSURE_CENTER_WEIGHT_SCALE,
  resolveExposureSettings,
  type ExposureSettings,
  type ExposureDiagnostics
} from "./ExposureSettings.js";

const BIN_COUNT = EXPOSURE_BIN_COUNT;
const HISTOGRAM_BYTES = BIN_COUNT * 4;

export interface RadiometryProducts {
  readonly previousExposure: ResourceId;
  readonly adaptedExposure: ResourceId;
}

// Cost: same subsampled histogram + one reduce dispatch, same atomics and 4 KiB
// histogram. Reduce adds a sequential 1023-bin CDF, +3 KiB workgroup scratch,
// a clamp and a <= 4-point curve on its single active lane, and 112 bytes/frame
// of settings. No new image, pipeline, submit or readback. Centre weighting adds
// one exp per histogram sample when enabled; the highlight band one more product
// per bin on the reduce lane.
// Percentile idea: Timberdoodle 1987cf3b8ddda42585d2470bb5806efbc96c6cae,
// autoexposure.glsl (Apache-2.0). This weighted CDF/highlight policy is local.
const WGSL = /* wgsl */ `
const BIN_COUNT: u32 = 1024u;
const CENTER_WEIGHT_SCALE: f32 = ${EXPOSURE_CENTER_WEIGHT_SCALE}.0;
const CENTER_SIGMA: f32 = ${EXPOSURE_CENTER_SIGMA};
struct Histogram {
  bins: array<atomic<u32>, 1024>,
}
struct Exposure {
  value: f32,
  luminance: f32,
  metered_luminance: f32,
  adapted_log: f32,
  target_log: f32,
  highlight_luminance: f32,
  selected_samples: f32,
  valid_samples: f32,
}
struct Settings {
  width: u32,
  height: u32,
  dt: f32,
  history_valid: u32,
  min_log: f32,
  max_log: f32,
  low_percentile: f32,
  high_percentile: f32,
  key: f32,
  speed_up: f32,
  speed_down: f32,
  highlight_percentile: f32,
  highlight_headroom: f32,
  min_adapted: f32,
  max_adapted: f32,
  curve_count: u32,
  // Compensation points [log, EV]: curve[i / 2].xy (even i) or .zw (odd i).
  curve: array<vec4f, 2>,
  // x centre weight (0 = uniform metering), y highlight rank half-width (0 = the
  // single highlight percentile sample), zw unused.
  metering: vec4f,
}
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> histogram: Histogram;
@group(0) @binding(2) var<uniform> settings: Settings;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
var<workgroup> local_bins: array<atomic<u32>, 1024>;

@compute @workgroup_size(16, 16)
fn histogram_main(@builtin(global_invocation_id) id: vec3u,
                  @builtin(local_invocation_index) lane: u32) {
  for (var part = 0u; part < 4u; part++) {
    atomicStore(&local_bins[lane + part * 256u], 0u);
  }
  workgroupBarrier();
  let source = id.xy * 2u;
  if (source.x < settings.width && source.y < settings.height) {
    let color = max(textureLoad(scene, vec2i(source), 0).rgb, vec3f(0.0));
    let value = dot(color, vec3f(0.2627, 0.6780, 0.0593)) / max(pre_exposure[0], 1e-20);
    var bin = 0u;
    if (value > 0.0) {
      let unit = clamp((log2(value) - settings.min_log) /
        (settings.max_log - settings.min_log), 0.0, 1.0);
      bin = 1u + min(1022u, u32(unit * 1023.0));
    }
    // Centre-weighted metering: 1 per sample when off, else 1..CENTER_WEIGHT_SCALE.
    var weight = 1u;
    let center = settings.metering.x;
    if (center > 0.0) {
      let size = vec2f(f32(settings.width), f32(settings.height));
      let d = ((vec2f(source) + 0.5) / size - 0.5) * vec2f(size.x / size.y, 1.0);
      let g = exp(-dot(d, d) / (2.0 * CENTER_SIGMA * CENTER_SIGMA));
      weight = max(1u, u32(round((1.0 - center + center * g) * CENTER_WEIGHT_SCALE)));
    }
    atomicAdd(&local_bins[bin], weight);
  }
  workgroupBarrier();
  for (var part = 0u; part < 4u; part++) {
    let bin = lane + part * 256u;
    let bin_count = atomicLoad(&local_bins[bin]);
    if (bin_count != 0u) {
      atomicAdd(&histogram.bins[bin], bin_count);
    }
  }
}

@group(1) @binding(0) var<storage, read_write> reduce_histogram: Histogram;
@group(1) @binding(1) var<storage, read> previous: Exposure;
@group(1) @binding(2) var<storage, read_write> next: Exposure;
@group(1) @binding(3) var<uniform> reduce_settings: Settings;
var<workgroup> counts: array<u32, 1024>;
var<workgroup> totals: array<u32, 256>;

fn compensation_point(index: u32) -> vec2f {
  let pair = reduce_settings.curve[index / 2u];
  return select(pair.xy, pair.zw, (index & 1u) == 1u);
}
// Linear through the points, flat beyond the ends; 0 EV without points.
fn compensation_ev(log_value: f32) -> f32 {
  let count = min(reduce_settings.curve_count, 4u);
  if (count == 0u) {
    return 0.0;
  }
  var previous = compensation_point(0u);
  if (log_value <= previous.x) {
    return previous.y;
  }
  for (var index = 1u; index < count; index++) {
    let next = compensation_point(index);
    if (log_value <= next.x) {
      return mix(previous.y, next.y, (log_value - previous.x) / max(next.x - previous.x, 1e-6));
    }
    previous = next;
  }
  return previous.y;
}

@compute @workgroup_size(256)
fn reduce_main(@builtin(local_invocation_index) lane: u32) {
  var total = 0u;
  for (var part = 0u; part < 4u; part++) {
    let bin = lane + part * 256u;
    let count = atomicLoad(&reduce_histogram.bins[bin]);
    counts[bin] = count;
    if (bin != 0u) {
      total += count;
    }
  }
  totals[lane] = total;
  workgroupBarrier();
  for (var stride = 128u; stride > 0u; stride /= 2u) {
    if (lane < stride) {
      totals[lane] += totals[lane + stride];
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let usable = f32(totals[0]);
    var metered_log = previous.adapted_log;
    var target_log = previous.adapted_log;
    var highlight_log = reduce_settings.min_log;
    var selected = 0.0;
    if (usable > 0.0) {
      let low = usable * reduce_settings.low_percentile;
      let high = usable * reduce_settings.high_percentile;
      let highlight_rank = usable * reduce_settings.highlight_percentile;
      // Highlight band: mean log over the ranks highlight_percentile +- band.
      let band = reduce_settings.metering.y;
      let band_low = usable * max(reduce_settings.highlight_percentile - band, 0.0);
      let band_high = usable * min(reduce_settings.highlight_percentile + band, 1.0);
      var band_weighted = 0.0;
      var band_amount = 0.0;
      var cumulative = 0.0;
      var weighted = 0.0;
      var found_highlight = false;
      for (var bin = 1u; bin < BIN_COUNT; bin++) {
        let bin_count = counts[bin];
        if (bin_count == 0u) {
          continue;
        }
        let end = cumulative + f32(bin_count);
        let amount = max(0.0, min(end, high) - max(cumulative, low));
        let log_value = reduce_settings.min_log + (f32(bin) - 0.5) / 1023.0 *
          (reduce_settings.max_log - reduce_settings.min_log);
        weighted += amount * log_value;
        selected += amount;
        if (!found_highlight && end >= highlight_rank) {
          highlight_log = log_value;
          found_highlight = true;
        }
        let in_band = max(0.0, min(end, band_high) - max(cumulative, band_low));
        band_weighted += in_band * log_value;
        band_amount += in_band;
        cumulative = end;
      }
      metered_log = weighted / max(selected, 1e-6);
      if (band > 0.0 && band_amount > 0.0) {
        highlight_log = band_weighted / band_amount;
      }
      target_log = max(metered_log, highlight_log - reduce_settings.highlight_headroom);
    }
    // Adaptation limits (min/max EV) act on the target only; the meter above
    // keeps the full histogram range. Also bounds a held target after a change.
    target_log = clamp(target_log, reduce_settings.min_adapted, reduce_settings.max_adapted);
    // Anchor A7 (W6 lightning anti-blackout): metering.z > 0.5 freezes upward adaptation
    // during transient flash pulses + 250 ms post-pulse tail while leaving downward adaptation intact.
    let base_speed = select(reduce_settings.speed_down, reduce_settings.speed_up,
      target_log > previous.adapted_log);
    let speed = select(base_speed, 0.0,
      reduce_settings.metering.z > 0.5 && target_log > previous.adapted_log);
    let weight = 1.0 - exp(-reduce_settings.dt * speed);
    var adapted_log = mix(previous.adapted_log, target_log, weight);
    // First valid meter initializes immediately; history reset is exposure-owned.
    if (usable > 0.0 && reduce_settings.history_valid == 0u) {
      adapted_log = target_log;
    }
    next.adapted_log = adapted_log;
    next.luminance = exp2(adapted_log);
    // Compensation is a function of the adapted state, so it stays continuous.
    next.value = reduce_settings.key * exp2(compensation_ev(adapted_log)) / next.luminance;
    next.metered_luminance = exp2(metered_log);
    next.target_log = target_log;
    next.highlight_luminance = select(0.0, exp2(highlight_log), usable > 0.0);
    // Sample diagnostics in samples (weighted samples / scale with centre weighting).
    let sample_scale = select(1.0, CENTER_WEIGHT_SCALE, reduce_settings.metering.x > 0.0);
    next.selected_samples = selected / sample_scale;
    next.valid_samples = usable / sample_scale;
  }
  workgroupBarrier();
  for (var part = 0u; part < 4u; part++) {
    let bin = lane + part * 256u;
    if (counts[bin] != 0u) {
      atomicStore(&reduce_histogram.bins[bin], 0u);
    }
  }
}
`;

type Pair = readonly [GPUBuffer, GPUBuffer];
type RadiometryResourceBinder = (
  name: string,
  resolve: (runtime: GpuRadiometryPass) => GPUBuffer
) => ResourceId;

export class GpuRadiometryPass {
  async preparePipelines(): Promise<void> {
    if (!this.autoExposure) {
      return;
    }
    await Promise.all([this.histogramPipeline.prepare(), this.reducePipeline.prepare()]);
  }

  private readonly bindGroups = new GpuBindGroupCache();
  private readonly layout0: GPUBindGroupLayout;
  private readonly layout1: GPUBindGroupLayout;
  private readonly histogramPipeline: PreparedComputePipeline;
  private readonly reducePipeline: PreparedComputePipeline;
  private readonly buffers: Pair;
  private prepared = false;
  private readIndex: 0 | 1 = 0;
  private writeIndex: 0 | 1 = 1;
  private historyValid = false;
  private deltaTime = 1 / 60;
  private holdUpwardAdaptation = false;
  private resetPending = true;
  private destroyed = false;
  private diagnosticsRingEnabled = false;
  private readonly diagnosticRing: Array<{ buffer: GPUBuffer; busy: boolean }> = [];
  private readonly pendingFrameDiagnosticWaiters: Array<{
    resolve: (value: ExposureDiagnostics) => void;
    reject: (reason: unknown) => void;
  }> = [];
  private latestFrameDiagnostic: ExposureDiagnostics | null = null;
  private static readonly MAX_DIAGNOSTIC_RING_SLOTS = 3;
  private policy: Readonly<ExposureSettings>;
  /** Policy snapshot of the prepared frame; both passes of one frame see the same one. */
  private active: Readonly<ExposureSettings>;
  private _autoExposure: boolean;
  private _fixedExposure: number;
  private readonly initialState: Float32Array<ArrayBuffer>;

  /** Current automatic exposure mode (runtime-toggleable with setAutoExposure). */
  get autoExposure(): boolean {
    return this._autoExposure;
  }

  /** Current fixed exposure value used when autoExposure is false. */
  get fixedExposure(): number {
    return this._fixedExposure;
  }

  /** Current metering policy (runtime-adjustable with setSettings). */
  get settings(): Readonly<ExposureSettings> {
    return this.policy;
  }

  /** Cold diagnostic access to the active GPU Exposure storage buffer (`Exposure.value` at f32[0]). */
  get lastExposureBuffer(): GPUBuffer | null {
    if (this.destroyed) {
      return null;
    }
    return this.buffers[this.readIndex] ?? null;
  }

  constructor(
    private readonly device: GPUDevice,
    autoExposure = true,
    fixedExposure = 1,
    settings: Partial<ExposureSettings> = {},
    programs?: GpuRadiometryPass,
    private readonly accounting?: ResourceAccounting
  ) {
    if (!Number.isFinite(fixedExposure) || fixedExposure < 1e-6 || fixedExposure > 64) {
      throw new RangeError("GPU radiometry fixed exposure must be in [1e-6, 64]");
    }
    this._autoExposure = Boolean(autoExposure);
    this._fixedExposure = fixedExposure;
    if (
      device.limits.maxStorageBuffersPerShaderStage < 3 ||
      device.limits.maxComputeInvocationsPerWorkgroup < 256 ||
      device.limits.maxComputeWorkgroupSizeX < 256 ||
      device.limits.maxComputeWorkgroupSizeY < 16 ||
      device.limits.maxComputeWorkgroupStorageSize < 5120
    ) {
      throw new RangeError("GPU radiometry exceeds compute/storage limits");
    }
    this.policy = resolveExposureSettings(settings);
    this.active = this.policy;
    const luminance = this.settings.keyValue / fixedExposure;
    this.initialState = new Float32Array([
      fixedExposure,
      luminance,
      luminance,
      Math.log2(luminance),
      Math.log2(luminance),
      0,
      0,
      0
    ]);
    this.layout0 =
      programs?.layout0 ??
      device.createBindGroupLayout({
        label: "Radiometry/histogram layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
        ]
      });
    this.layout1 =
      programs?.layout1 ??
      device.createBindGroupLayout({
        label: "Radiometry/reduce layout",
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
        ]
      });
    const module = device.createShaderModule({ label: "Radiometry GPU P/E", code: WGSL });
    this.histogramPipeline =
      programs?.histogramPipeline ??
      new PreparedComputePipeline(device, {
        label: "Radiometry/histogram pipeline",
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout0] }),
        compute: { module, entryPoint: "histogram_main" }
      });
    this.reducePipeline =
      programs?.reducePipeline ??
      new PreparedComputePipeline(device, {
        label: "Radiometry/reduce pipeline",
        layout: device.createPipelineLayout({
          bindGroupLayouts: [device.createBindGroupLayout({ entries: [] }), this.layout1]
        }),
        compute: { module, entryPoint: "reduce_main" }
      });
    this.buffers = [0, 1].map((index) => {
      // Both exposure and adapted scene luminance survive in the device epoch.
      const buffer = device.createBuffer({
        label: `Radiometry/P-E/${index}`,
        size: EXPOSURE_STATE_BYTES,
        usage:
          GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true
      });
      this.accounting?.trackBuffer(buffer, "GpuRadiometryPass", "history");
      new Float32Array(buffer.getMappedRange()).set(this.initialState);
      buffer.unmap();
      return buffer;
    }) as unknown as Pair;
  }

  /** Exposure roles survive color/TAA resets, resizing and camera cuts.
   * A cut uses normal metering/adaptation; only resetExposure requests a reset.
   * `holdUpwardAdaptation` (Anchor A7) freezes upward adaptation during transient lightning flashes.
   * When `command` is supplied, frame-tail diagnostic readback attaches ONLY when diagnostics are
   * explicitly enabled or requested (strictly 0 extra copy / buffer / map / submit when off). */
  prepareFrame(deltaTime = 1 / 60, holdUpwardAdaptation = false, command?: GPUCommandContext): void {
    if (this.destroyed || this.prepared) {
      throw new Error("GPU radiometry unavailable or already prepared");
    }
    this.prepared = true;
    this.active = this.policy;
    this.deltaTime = Number.isFinite(deltaTime) ? Math.max(0, Math.min(1, deltaTime)) : 1 / 60;
    this.holdUpwardAdaptation = Boolean(holdUpwardAdaptation);
    if (this.resetPending) {
      if (command !== undefined) {
        const slice = command.allocateStagingSlice(this.initialState, 4);
        command.copyBufferToBuffer(slice.buffer, slice.offset, this.readBuffer(), 0, EXPOSURE_STATE_BYTES);
      } else {
        writeGpuBuffer(
          this.device.queue,
          "GpuRadiometryPass/reset",
          this.readBuffer(),
          0,
          this.initialState
        );
      }
    }
    if (command !== undefined && (this.diagnosticsRingEnabled || this.pendingFrameDiagnosticWaiters.length > 0)) {
      command.onBeforeFinish.addOne((cmd: GPUCommandContext) => {
        this.encodeFrameTailDiagnostics(cmd);
      });
    }
  }

  /** Enables or disables the frame-tail async diagnostic ring. Default false (zero copy/map/VRAM). */
  setDiagnosticsRingEnabled(enabled: boolean): void {
    if (this.destroyed) {
      throw new Error("GPU radiometry is destroyed");
    }
    const next = Boolean(enabled);
    if (this.diagnosticsRingEnabled === next) {
      return;
    }
    this.diagnosticsRingEnabled = next;
    if (!next) {
      this.destroyIdleDiagnosticRingSlots();
    }
  }

  get diagnosticsRingActive(): boolean {
    return this.diagnosticsRingEnabled;
  }

  get latestDiagnostics(): ExposureDiagnostics | null {
    return this.latestFrameDiagnostic;
  }

  /** Queues an async diagnostic snapshot to be captured at the tail of the next visible frame's
   * coordinator submission (zero extra `queue.submit`, tagged on the frame's command diagnostics). */
  requestFrameDiagnostics(): Promise<ExposureDiagnostics> {
    if (this.destroyed) {
      return Promise.reject(new Error("GPU radiometry is destroyed"));
    }
    return new Promise<ExposureDiagnostics>((resolve, reject) => {
      this.pendingFrameDiagnosticWaiters.push({ resolve, reject });
    });
  }

  resetExposure(): void {
    if (this.prepared || this.destroyed) {
      throw new Error("Cannot reset exposure during a prepared frame or after destruction");
    }
    this.historyValid = false;
    this.resetPending = true;
  }

  /** Runtime policy patch. Takes effect at the next prepared frame (a frame in
   * flight keeps its snapshot). Adaptation history is kept: a changed limit or
   * histogram range is approached at the configured speed; key and the
   * compensation curve act after adaptation and so apply at once.
   * No allocation, pipeline or GPU write: the policy is already per-frame uniform data. */
  setSettings(patch: Partial<ExposureSettings>): Readonly<ExposureSettings> {
    if (this.destroyed) {
      throw new Error("GPU radiometry is destroyed");
    }
    this.policy = resolveExposureSettings(patch, this.policy);
    return this.policy;
  }

  /** Runtime switch between GPU auto-exposure metering and fixed manual exposure.
   * Reuses the already-allocated pipelines and ping-pong buffers with zero reallocation. */
  setAutoExposure(enabled: boolean, fixedExposure?: number): void {
    if (this.prepared || this.destroyed) {
      throw new Error("Cannot change exposure mode during a prepared frame or after destruction");
    }
    if (fixedExposure !== undefined) {
      if (!Number.isFinite(fixedExposure) || fixedExposure < 1e-6 || fixedExposure > 64) {
        throw new RangeError("GPU radiometry fixed exposure must be in [1e-6, 64]");
      }
      this._fixedExposure = fixedExposure;
    }
    const next = Boolean(enabled);
    const luminance = this.policy.keyValue / this._fixedExposure;
    this.initialState.set([
      this._fixedExposure,
      luminance,
      luminance,
      Math.log2(luminance),
      Math.log2(luminance)
    ]);
    this._autoExposure = next;
    this.historyValid = false;
    if (!next) {
      for (const buffer of this.buffers) {
        this.device.queue.writeBuffer(buffer, 0, this.initialState);
      }
      this.resetPending = false;
    } else {
      this.resetPending = true;
    }
  }

  setFixedExposure(value: number): void {
    if (this._autoExposure) {
      throw new Error("Runtime fixed exposure is unavailable while automatic exposure is enabled");
    }
    if (this.prepared || this.destroyed) {
      throw new Error("Cannot change fixed exposure during a prepared frame or after destruction");
    }
    if (!Number.isFinite(value) || value < 1e-6 || value > 64) {
      throw new RangeError("GPU radiometry fixed exposure must be in [1e-6, 64]");
    }
    this._fixedExposure = value;
    const luminance = this.settings.keyValue / value;
    this.initialState.set([value, luminance, luminance, Math.log2(luminance), Math.log2(luminance)]);
    for (const buffer of this.buffers) {
      this.device.queue.writeBuffer(buffer, 0, this.initialState);
    }
    this.historyValid = false;
    this.resetPending = false;
  }

  private frameSettings(width: number, height: number): ArrayBuffer {
    const values = new Float32Array(EXPOSURE_SETTINGS_BYTES / 4);
    const words = new Uint32Array(values.buffer);
    words[0] = width;
    words[1] = height;
    values[2] = this.deltaTime;
    words[3] = Number(this.historyValid);
    const s = this.active;
    values.set(
      [
        s.minLogLuminance,
        s.maxLogLuminance,
        s.lowPercentile,
        s.highPercentile,
        s.keyValue,
        s.speedUp,
        s.speedDown,
        s.highlightPercentile,
        s.highlightHeadroom,
        s.minAdaptedLogLuminance,
        s.maxAdaptedLogLuminance
      ],
      4
    );
    words[15] = s.compensationCurve.length;
    s.compensationCurve.forEach(([log, ev], index) => {
      values[16 + index * 2] = log;
      values[17 + index * 2] = ev;
    });
    values[24] = s.meteringCenterWeight;
    values[25] = s.highlightBand;
    values[26] = this.holdUpwardAdaptation ? 1 : 0;
    values[27] = 0;
    return values.buffer;
  }

  /**
   * Explicit GPU exposure diagnostic readback; never frame control.
   * - When `command` is provided, encodes a 32-byte copy at `command.onBeforeFinish` inside the
   *   active frame submission (zero extra `queue.submit`) and maps asynchronously after submit.
   * - When omitted, executes a standalone classified `"GpuRadiometryPass/read-diagnostics"`
   *   (`debug-readback`) submission and accounts readback bytes in `GpuQueueEvidence`.
   */
  async readDiagnostics(command?: GPUCommandContext): Promise<ExposureDiagnostics> {
    if (this.destroyed) {
      throw new Error("GPU radiometry is destroyed");
    }
    if (command !== undefined) {
      return new Promise<ExposureDiagnostics>((resolve, reject) => {
        command.onBeforeFinish.addOne((cmd: GPUCommandContext) => {
          this.encodeFrameTailDiagnostics(cmd, { resolve, reject });
        });
      });
    }
    const historyValid = this.historyValid;
    const source = this.readBuffer();
    const staging = this.device.createBuffer({
      label: "Radiometry/one-shot diagnostic",
      size: EXPOSURE_STATE_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    this.accounting?.trackBuffer(staging, "GpuRadiometryPass", "readback");
    try {
      const encoder = this.device.createCommandEncoder({ label: "GpuRadiometryPass/read-diagnostics" });
      encoder.copyBufferToBuffer(source, 0, staging, 0, EXPOSURE_STATE_BYTES);
      recordGpuReadback(this.device, "GpuRadiometryPass/read-diagnostics", EXPOSURE_STATE_BYTES);
      submitGpuCommands(this.device, "GpuRadiometryPass/read-diagnostics", [encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const v = new Float32Array(staging.getMappedRange());
      return this.unpackDiagnostics(v, historyValid);
    } finally {
      this.accounting?.destroyedPhysical(staging);
      staging.destroy();
    }
  }

  private unpackDiagnostics(v: Float32Array, historyValid: boolean): ExposureDiagnostics {
    return Object.freeze({
      autoExposure: this.autoExposure,
      historyValid,
      exposure: v[0]!,
      adaptedLuminance: v[1]!,
      meteredLuminance: v[2]!,
      adaptedLogLuminance: v[3]!,
      targetLogLuminance: v[4]!,
      highlightLuminance: v[5]!,
      selectedSamples: v[6]!,
      validSamples: v[7]!,
      // P = key * 2^EV / L, so the applied EV is recoverable without a GPU word.
      compensationEv: this.autoExposure ? Math.log2((v[0]! * v[1]!) / this.policy.keyValue) : 0
    });
  }

  private acquireDiagnosticRingSlot(
    allowEphemeral: boolean
  ): { slot: { buffer: GPUBuffer; busy: boolean }; ephemeral: boolean } | null {
    for (const slot of this.diagnosticRing) {
      if (!slot.busy) {
        slot.busy = true;
        return { slot, ephemeral: false };
      }
    }
    if (this.diagnosticRing.length < GpuRadiometryPass.MAX_DIAGNOSTIC_RING_SLOTS) {
      const buffer = this.device.createBuffer({
        label: `Radiometry/frame-diagnostic-ring-${this.diagnosticRing.length}`,
        size: EXPOSURE_STATE_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      this.accounting?.trackBuffer(buffer, "GpuRadiometryPass", "readback");
      const slot = { buffer, busy: true };
      this.diagnosticRing.push(slot);
      return { slot, ephemeral: false };
    }
    if (!allowEphemeral) {
      return null;
    }
    const buffer = this.device.createBuffer({
      label: "Radiometry/frame-diagnostic-overflow",
      size: EXPOSURE_STATE_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    this.accounting?.trackBuffer(buffer, "GpuRadiometryPass", "readback");
    return { slot: { buffer, busy: true }, ephemeral: true };
  }

  private destroyIdleDiagnosticRingSlots(): void {
    for (let i = this.diagnosticRing.length - 1; i >= 0; i--) {
      const slot = this.diagnosticRing[i]!;
      if (!slot.busy) {
        this.diagnosticRing.splice(i, 1);
        this.accounting?.destroyedPhysical(slot.buffer);
        slot.buffer.destroy();
      }
    }
  }

  private encodeFrameTailDiagnostics(
    command: GPUCommandContext,
    directWaiter?: { resolve: (value: ExposureDiagnostics) => void; reject: (reason: unknown) => void }
  ): void {
    if (this.destroyed) {
      directWaiter?.reject(new Error("GPU radiometry is destroyed"));
      return;
    }
    const queuedWaiters =
      this.pendingFrameDiagnosticWaiters.length > 0
        ? this.pendingFrameDiagnosticWaiters.splice(0, this.pendingFrameDiagnosticWaiters.length)
        : [];
    const waiters = directWaiter ? [...queuedWaiters, directWaiter] : queuedWaiters;
    if (!this.diagnosticsRingEnabled && waiters.length === 0) {
      return;
    }
    const acquired = this.acquireDiagnosticRingSlot(waiters.length > 0);
    if (acquired === null) {
      return;
    }
    const { slot, ephemeral } = acquired;
    const source = this.prepared && this.autoExposure ? this.writeBuffer() : this.readBuffer();
    const historyValid = this.prepared ? true : this.historyValid;
    command.recordReadback("GpuRadiometryPass/frame-diagnostics", EXPOSURE_STATE_BYTES);
    recordGpuReadback(this.device, "GpuRadiometryPass/frame-diagnostics", EXPOSURE_STATE_BYTES);
    command.copyBufferToBuffer(source, 0, slot.buffer, 0, EXPOSURE_STATE_BYTES);

    const releaseSlot = (): void => {
      slot.busy = false;
      if (ephemeral || this.destroyed || !this.diagnosticsRingEnabled) {
        const index = this.diagnosticRing.indexOf(slot);
        if (index >= 0) {
          this.diagnosticRing.splice(index, 1);
        }
        this.accounting?.destroyedPhysical(slot.buffer);
        slot.buffer.destroy();
      }
    };

    command.observeSubmission({
      submitted: () => {
        void slot.buffer
          .mapAsync(GPUMapMode.READ)
          .then(() => {
            const view = new Float32Array(slot.buffer.getMappedRange());
            const snapshot = this.unpackDiagnostics(view, historyValid);
            slot.buffer.unmap();
            this.latestFrameDiagnostic = snapshot;
            for (const waiter of waiters) {
              waiter.resolve(snapshot);
            }
          })
          .catch((error: unknown) => {
            for (const waiter of waiters) {
              waiter.reject(error);
            }
          })
          .finally(() => {
            releaseSlot();
          });
      },
      aborted: (cause) => {
        releaseSlot();
        if (queuedWaiters.length > 0 && !this.destroyed) {
          this.pendingFrameDiagnosticWaiters.unshift(...queuedWaiters);
        }
        directWaiter?.reject(cause);
      },
      failed: (cause) => {
        for (const waiter of waiters) {
          waiter.reject(cause);
        }
      }
    });
  }

  readBuffer(): GPUBuffer {
    return this.buffers[this.readIndex];
  }
  writeBuffer(): GPUBuffer {
    return this.buffers[this.writeIndex];
  }
  importPreviousExposure(graph: FrameGraph, bind: RadiometryResourceBinder): ResourceId {
    void graph;
    return bind("previous-exposure", (runtime) => runtime.readBuffer());
  }
  importPriorExposure(graph: FrameGraph, bind: RadiometryResourceBinder): ResourceId {
    void graph;
    return bind("prior-exposure", (runtime) => runtime.writeBuffer());
  }

  addToGraph(
    graph: FrameGraph,
    input: {
      scene: ResourceId;
      width: number;
      height: number;
      previousExposure?: ResourceId;
      priorExposure?: ResourceId;
    },
    bind: RadiometryResourceBinder
  ): RadiometryProducts {
    if (!this.prepared) throw new Error("GPU radiometry must be prepared before graph build");
    const previousExposure = input.previousExposure ?? this.importPreviousExposure(graph, bind);
    // Both history slots start at fixedExposure and remain constant without an adaptation writer.
    // Reuse the same exposure for pre-exposure and display, including after history resets.
    if (!this.autoExposure) return { previousExposure, adaptedExposure: previousExposure };
    const priorExposure = input.priorExposure ?? this.importPriorExposure(graph, bind);
    const makeSettings = () => this.frameSettings(input.width, input.height);
    let histogram = -1;
    const meter = graph.add("Radiometry/HDR histogram", input, (data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const constants = command.allocateTransientBufferAndLoad(makeSettings(), GPUBufferUsage.UNIFORM);
      const group = this.bindGroups.create(this.device, {
        layout: this.layout0,
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(data.scene)) },
          { binding: 1, resource: { buffer: resources.get(histogram) as GPUBuffer } },
          { binding: 2, resource: { buffer: constants } },
          { binding: 3, resource: { buffer: resources.get(previousExposure) as GPUBuffer } }
        ]
      });
      const pass = beginNativeComputePass(command, 194, { label: "Radiometry/HDR histogram" });
      pass.setPipeline(this.histogramPipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(data.width / 32), Math.ceil(data.height / 32));
      pass.end();
    });
    histogram = meter.create("Radiometry/histogram", {
      kind: "transient_buffer",
      size: HISTOGRAM_BYTES,
      usage: GPUBufferUsage.STORAGE,
      ensure_cleared: [0, HISTOGRAM_BYTES]
    });
    meter.read(input.scene);
    meter.read(previousExposure);
    const reduce = graph.add("Radiometry/adapt exposure", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const constants = command.allocateTransientBufferAndLoad(makeSettings(), GPUBufferUsage.UNIFORM);
      const group = this.bindGroups.create(this.device, {
        layout: this.layout1,
        entries: [
          { binding: 0, resource: { buffer: resources.get(histogram) as GPUBuffer } },
          { binding: 1, resource: { buffer: resources.get(previousExposure) as GPUBuffer } },
          { binding: 2, resource: { buffer: resources.get(priorExposure) as GPUBuffer } },
          { binding: 3, resource: { buffer: constants } }
        ]
      });
      const pass = beginNativeComputePass(command, 195, { label: "Radiometry/adapt exposure" });
      pass.setPipeline(this.reducePipeline.requirePrepared());
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(1);
      pass.end();
    });
    reduce.read(histogram);
    reduce.read(previousExposure);
    const adaptedExposure = reduce.write(priorExposure);
    return { previousExposure, adaptedExposure };
  }

  commit(gpuDone: Promise<void>): void {
    if (!this.prepared) throw new Error("GPU radiometry commit without prepare");
    this.prepared = false;
    void gpuDone;
    if (this.autoExposure) {
      this.readIndex = this.writeIndex;
      this.writeIndex = this.readIndex === 0 ? 1 : 0;
    }
    this.historyValid = true;
    this.resetPending = false;
  }
  abort(): void {
    this.prepared = false;
  }
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.diagnosticsRingEnabled = false;
    const destroyError = new Error("GPU radiometry is destroyed");
    for (const waiter of this.pendingFrameDiagnosticWaiters.splice(0, this.pendingFrameDiagnosticWaiters.length)) {
      waiter.reject(destroyError);
    }
    this.destroyIdleDiagnosticRingSlots();
    this.bindGroups.clear();
    for (const buffer of this.buffers) {
      this.accounting?.destroyedPhysical(buffer);
      buffer.destroy();
    }
  }
}

export const GPU_RADIOMETRY_WGSL = WGSL;
