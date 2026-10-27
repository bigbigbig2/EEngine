import type { DevToolsRuntime } from "./DevToolsRuntime.js";
import type { FrameOverview } from "./FrameStore.js";
import type { FrameKey } from "./FrameIdentity.js";
import type { CapturedFrame, CapturedControlEvent } from "./CaptureSchema.js";
import type { RenderDebugViewStatus } from "../debug/RenderDebugView.js";

export type RendererControlRequest =
  | { id: "ao" | "sssr" | "bloom" | "shadows" | "hzb" | "temporal" | "lateHzb"; value: boolean }
  | { id: "renderScale" | "vsmBudget"; value: number }
  | { id: "admission"; value: "latency" | "throughput" }
  | { id: "debugView"; value: string };
export interface ControlReceipt {
  readonly requestId: number | null;
  readonly phase: "accepted" | "rejected";
  readonly reason: string | null;
  readonly effects: readonly string[];
}
export type DevToolsProfile = "daily" | "work" | "visibility";
export interface DevToolsReadPort {
  readonly sessionId: string;
  readonly catalog: DevToolsRuntime["catalog"];
  status(): {
    revision: number;
    mode: string;
    capture: DevToolsRuntime["captureProgress"];
    capacities: DevToolsRuntime["capacities"];
    dropped: number;
    deviceLost: boolean;
  };
  frames(limit: number, captureOnly?: boolean, offset?: number): readonly FrameOverview[];
  snapshot(key: FrameKey): CapturedFrame | null;
  topology: DevToolsRuntime["topology"];
  configuration: DevToolsRuntime["configuration"];
  observations: DevToolsRuntime["observationRecords"];
  controls(): readonly CapturedControlEvent[];
  subscribe: DevToolsRuntime["subscribe"];
  debugViews(): readonly RenderDebugViewStatus[];
}
export interface DevToolsControlPort {
  mode(mode: "off" | "live"): void;
  profile(profile: DevToolsProfile): void;
  capture(frames: number): void;
  stop(): void;
  release(): void;
  exportJson(): Iterable<string>;
  checkpoint(): void;
  request(request: RendererControlRequest): ControlReceipt;
}
export interface DevToolsPort {
  readonly read: DevToolsReadPort;
  readonly control: DevToolsControlPort;
}
