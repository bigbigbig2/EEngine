import type { DevToolsRuntime } from "./DevToolsRuntime.js";
import type { MetricDescriptor } from "./MetricCatalog.js";
import type { CapturedObservation } from "./CaptureSchema.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { GeometryPageStreamingRuntimeEvidenceV1 } from "../gpu/GeometryPageStreamingRuntime.js";

// Observation-only catalog entries never occupy per-frame metric slots.
const FIELDS = [
  ["resources.liveBytes", "byte", "Tracked logical live allocation; texture footprints estimated"],
  ["resources.retiredBytes", "byte", "Tracked allocation retained behind its owner fence"],
  ["resources.driverBytes", "byte", "Driver VRAM is not exposed"],
  ["geometry.streaming.pending", "page", "Scheduler pending pages at consumption"],
  ["geometry.streaming.staged", "page", "Staged pages awaiting publication"],
  ["geometry.streaming.uploadedBytes", "byte", "Scheduler cumulative uploaded bytes"],
  ["geometry.streaming.requested", "page", "Scheduler cumulative requested pages"],
  ["geometry.streaming.resident", "page", "Scheduler resident page count"],
  ["geometry.streaming.mainFrame", "frame", "Latest consumed main demand producer index"],
  ["geometry.streaming.shadowFrame", "frame", "Latest consumed shadow demand producer index"],
  ["geometry.streaming.mainComplete", "boolean", "Main feedback completeness"],
  ["geometry.streaming.shadowComplete", "boolean", "Shadow feedback completeness"],
  ["geometry.streaming.evictions", "page", "Cumulative evictions of registered Product residencies"],
  ["vsm.streaming.pendingPages", "page", "Delayed existing publication receipt pending pages"],
  ["vsm.streaming.evictions", "page", "Delayed existing publication receipt evictions"],
  ["vsm.streaming.sourceFrame", "frame", "VSM cost receipt producer index"],
  ["vt.wanted", "page", "Accepted feedback wanted entries"],
  ["vt.used", "page", "Accepted feedback used entries"],
  ["vt.missing", "page", "Accepted primary wanted pages missing a mapping at consumption"],
  ["vt.uploadBytes", "byte", "Cumulative recorded VT input upload bytes, including aborted commands"],
  ["vt.evictions", "page", "Cumulative VT evictions at consumption"],
  ["texture.resident", "texture", "Current live resident texture entries"],
  ["texture.pending", "texture", "Current live staging texture entries"],
  ["texture.retiring", "texture", "Current texture entries waiting for retirement"],
  ["texture.uploadBytes", "byte", "Cumulative committed resident upload bytes"],
  ["texture.decodeMs", "ms", "Reported completed preparation task decode wall time"],
  ["texture.encodeMs", "ms", "Reported completed preparation task encode wall time"]
] as const;
export const OBSERVATION_METRICS: readonly MetricDescriptor[] = FIELDS.map(([id, unit, definition]) => ({
  id,
  unit,
  definition,
  owner: id.startsWith("resources.")
    ? "ResourceAccounting"
    : id.startsWith("vt.")
      ? "VirtualTextureResidency"
      : id.startsWith("texture.")
        ? "TextureResidency/TexturePreparation"
        : "GeometryPageStreamingRuntime",
  group: "observation",
  scalar: "f64",
  origin: id.startsWith("resources.") ? "ledger" : id.startsWith("texture.") ? "cpu" : "feedback",
  aggregation: "last",
  semanticVersion: 1,
  source: id.startsWith("resources.")
    ? "ResourceAccounting.snapshot(true)"
    : id.startsWith("vt.")
      ? "VirtualTextureResidency.observe accepted feedback / owner totals"
      : id.startsWith("texture.")
        ? "TextureResidency.evidence / prepareMaterialTextureProducts completed task"
        : "GeometryPageStreamingRuntime.evidence scheduler/products/feedback/publication receipt",
  coverage:
    "Owner-local observed facts, not frame GPU work; provenance and completeness accompany each record"
}));

/** Small producer adapter. All retained values live exclusively in Runtime's directory. */
export class RendererObservations {
  constructor(readonly runtime: DevToolsRuntime) {}

  resources(accounting: ResourceAccounting): number | null {
    if (!this.runtime.acceptsObservations) {
      return null;
    }
    const ledger = accounting.snapshot(true);
    return this.runtime.observe(
      {
        kind: "resources",
        sourceFrame: null,
        sourceRevision: ledger.revision,
        provenance: this.source("ResourceAccounting"),
        observedAtHostMs: this.runtime.now(),
        complete: false,
        coverageGaps: [
          "Tracked allocations only; driver VRAM and borrowed/unregistered allocations unknown",
          "Buffer bytes are logical; texture bytes are estimated; liveCount includes retiredCount"
        ],
        resources: [...ledger.resources]
      },
      {
        "resources.liveBytes": ledger.liveBytes,
        "resources.retiredBytes": ledger.retiredBytes,
        "resources.driverBytes": null
      }
    );
  }

  facts(
    owner: string,
    revision: number | null,
    values: Readonly<Record<string, number | null>>,
    frame: number | null = null,
    complete = true,
    view: number | null = null,
    gaps: string[] = []
  ): number | null {
    if (!this.runtime.acceptsObservations) {
      return null;
    }
    return this.runtime.observe(
      {
        kind: "streaming",
        sourceFrame: null,
        sourceRevision: revision,
        provenance: this.source(owner, frame, view),
        observedAtHostMs: this.runtime.now(),
        complete,
        coverageGaps: ["CPU observation, not GPU timing or current-frame work", ...gaps],
        resources: []
      },
      values
    );
  }

  geometry(value: GeometryPageStreamingRuntimeEvidenceV1): void {
    const { scheduler: s, feedback: f, publication: p } = value;
    this.facts(
      "GeometryPageStreamingRuntime",
      value.contentRevision,
      {
        "geometry.streaming.pending": s.pending,
        "geometry.streaming.staged": s.staged,
        "geometry.streaming.uploadedBytes": s.uploadedBytes,
        "geometry.streaming.requested": s.requested,
        "geometry.streaming.resident": s.resident,
        "geometry.streaming.mainFrame": f.mainFrame < 0 ? null : f.mainFrame,
        "geometry.streaming.shadowFrame": f.shadowFrame < 0 ? null : f.shadowFrame,
        "geometry.streaming.mainComplete": Number(f.mainComplete),
        "geometry.streaming.shadowComplete": Number(f.shadowComplete),
        "geometry.streaming.evictions": (value.products.length ? value.products : [value.residency]).reduce(
          (sum, product) => sum + product.evictedPages,
          0
        ),
        "vsm.streaming.pendingPages": p.shadowStatus?.pendingPages ?? null,
        "vsm.streaming.evictions": p.shadowStatus?.evictions ?? null,
        "vsm.streaming.sourceFrame": p.costFrame < 0 ? null : p.costFrame
      },
      null,
      false,
      null,
      [
        "Mixed asynchronous main/shadow/VSM receipts; exact FrameKey and issued serial unavailable",
        "VSM receipt exists only with Product streaming; standalone VSM counters belong to Stage B3"
      ]
    );
  }

  private source(
    owner: string,
    rendererFrameIndex: number | null = null,
    viewRevision: number | null = null
  ): NonNullable<CapturedObservation["provenance"]> {
    return {
      owner,
      deviceEpoch: this.runtime.deviceEpoch,
      rendererFrameIndex,
      submissionSerial: null,
      viewRevision
    };
  }
}
