export { FrameIdentity, assertSerial, frameKeyString, incrementSerial } from "./FrameIdentity.js";
export type { FrameContext, FrameHandle, FrameKey, IssuedSubmission } from "./FrameIdentity.js";
export { MetricCatalog, SAMPLE_STATUSES, validateSample } from "./MetricCatalog.js";
export type {
  InstrumentationProfile,
  MetricDescriptor,
  MetricSelection,
  PreparedProfile,
  SampleStatus,
  SampleValue,
  ScopeDescriptor
} from "./MetricCatalog.js";
export { storeAllocationBytes } from "./FrameStore.js";
export type { AsyncSampleTicket, StoreBudget, SubmittedSampleTicket } from "./FrameStore.js";
export type { CaptureStart, CaptureState } from "./Capture.js";
export {
  CAPTURE_FORMAT,
  CAPTURE_SCHEMA_VERSION,
  parseCaptureJson,
  validateCaptureDocument
} from "./CaptureValidation.js";
export type { CaptureParseLimits } from "./CaptureValidation.js";
export { DevToolsRuntime } from "./DevToolsRuntime.js";
export { readDevToolsFrames, nativeScopeSummary, gpuFrameIntervals } from "./FrameQueries.js";
export { prepareRendererProfile, DEFAULT_RENDERER_DEVTOOLS_BUDGET } from "./RendererInstrumentation.js";
export { GpuTimingRuntime, GpuTimingFrame } from "./GpuTimingRuntime.js";
export { GpuMetricReadback } from "./GpuMetricReadback.js";
export { compareCaptures } from "./CaptureCompare.js";
export type {
  CaptureComparison,
  CaptureComparisonRow,
  CaptureDistribution,
  ComparisonCondition,
  ComparisonSide
} from "./CaptureCompare.js";
export { exportCaptureTraces } from "./TraceExport.js";
export type { CaptureTraceFile } from "./TraceExport.js";
export type { GpuMetricField, GpuMetricReadbackOptions } from "./GpuMetricReadback.js";
export type {
  CaptureReceipt,
  DevToolsMode,
  DevToolsRuntimeOptions,
  ReadonlyFrameCursor,
  RuntimeCapacities,
  RuntimeFrame
} from "./DevToolsRuntime.js";
export type { GpuNativeScope } from "./GpuTimingRuntime.js";
export type {
  CaptureDocument,
  CaptureConditions,
  CaptureLimits,
  CapturedConfiguration,
  CapturedControlEvent,
  CapturedFrame,
  CapturedJob,
  CapturedMetricSample,
  CapturedObservation,
  CapturedRange,
  CapturedTiming,
  CapturedTopology,
  SourceRef
} from "./CaptureSchema.js";
export {
  exportScenePresetV2,
  applyScenePresetV2,
  applyCameraPose,
  applyLightSpecToInstance,
  applyMaterialOverrideToMaterial,
  classifyLightKind,
  collectSceneMaterials,
  computeSceneWorldBounds,
  extractCameraPresetV2,
  serializeLightV2
} from "./ScenePresetV2.js";
export type {
  CameraControlsLike,
  CameraPresetV2,
  FirstPersonControlsLike,
  LightKindV2,
  LightPresetV2,
  MaterialOverrideV2,
  OrbitControlsLike,
  ScenePresetV2,
  ScenePresetV2ApplyReport,
  ScenePresetV2ApplyTarget,
  ScenePresetV2ExportInput,
  Vec3Tuple
} from "./ScenePresetV2.js";
export {
  ECP_PROTOCOL_VERSION,
  ECP_TOOLSETS,
  EngineAgentBridge,
  attachAgentBridge,
  enrichAgentBridgeIfActive,
  getAgentBridge,
  notifyAgentBridgeFrame,
  shouldAutoAttachAgentBridge,
  unprojectReverseZPixel
} from "./AgentBridge.js";
export type {
  AgentBridgeEnrichment,
  EcpToolsetActionSpec,
  EcpToolsetSpec,
  UnprojectedPixelResult
} from "./AgentBridge.js";
