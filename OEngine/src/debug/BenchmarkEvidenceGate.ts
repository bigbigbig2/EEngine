import { BENCHMARK_RESULT_SCHEMA_VERSION, type BenchmarkEnvironmentManifest } from "./EnvironmentManifest.js";
import { validateCaptureDocument } from "../devtools/CaptureValidation.js";
import { summarizeBenchmarkCapture, type BenchmarkCaseManifest } from "./BenchmarkHarness.js";
export type BenchmarkEvidenceSeverity = "error" | "warning";

export type BenchmarkEvidenceIssue = {
  code: string;
  severity: BenchmarkEvidenceSeverity;
  path: string;
  message: string;
};

export type BenchmarkEvidenceReport = {
  /** Result JSON is structurally complete and contains honest evidence declarations. */
  gateEligible: boolean;
  /** Every enabled feature and its required counters are currently supported. */
  capabilityComplete: boolean;
  blockedCapabilities: BenchmarkCapabilityBlocker[];
  baselineRole: string | null;
  errors: BenchmarkEvidenceIssue[];
  warnings: BenchmarkEvidenceIssue[];
};

export type BenchmarkCapabilityBlocker = {
  kind: "feature-set" | "gpu-counter";
  id: string;
  blockerTaskId: string;
  reason: string;
};

export type BenchmarkRunIdentityEvidence = {
  runId: string;
  runGroupId: string;
  sessionId: string;
  runOrdinal: number;
};

export type IndependentBenchmarkRunGroupReport = {
  gateEligible: boolean;
  runGroupId: string | null;
  requiredRunCount: number;
  observedRunCount: number;
  errors: BenchmarkEvidenceIssue[];
};

const GATE_BASELINE_ROLES = new Set(["minimum-a", "minimum-b", "engine-generality-c"]);
const FORMAL_WARMUP_FRAMES = 120;
const FORMAL_SAMPLE_FRAMES = 480;
export function validateBenchmarkEvidence(value: unknown): BenchmarkEvidenceReport {
  const issues: BenchmarkEvidenceIssue[] = [];
  const root = asRecord(value);
  if (root === null) {
    add(issues, "result-not-object", "error", "$", "benchmark result 必须是对象");
    return finish(issues, null, []);
  }

  numberEquals(
    issues,
    root.schemaVersion,
    BENCHMARK_RESULT_SCHEMA_VERSION,
    "schema-version",
    "$.schemaVersion"
  );
  const environment = requiredRecord(issues, root.environment, "$.environment");
  const run = environment === null ? null : requiredRecord(issues, environment.run, "$.environment.run");
  const role = run === null || typeof run.baselineRole !== "string" ? null : run.baselineRole;
  if (role === null || !GATE_BASELINE_ROLES.has(role)) {
    add(
      issues,
      "non-gate-baseline-role",
      "error",
      "$.environment.run.baselineRole",
      `baselineRole 必须是 minimum-a、minimum-b 或 engine-generality-c，实际为 ${String(role)}`
    );
  }

  if (environment !== null) {
    numberEquals(
      issues,
      environment.schemaVersion,
      BENCHMARK_RESULT_SCHEMA_VERSION,
      "environment-schema-version",
      "$.environment.schemaVersion"
    );
    validateEngine(issues, environment.engine);
    if (typeof environment.capturedAt !== "string" || !Number.isFinite(Date.parse(environment.capturedAt))) {
      add(issues, "captured-at-invalid", "error", "$.environment.capturedAt", "capturedAt 必须是有效时间");
    }
    validatePlatform(issues, environment.platform);
    validateFrameEnvironment(issues, environment.frame);
    validateWebGpuEnvironment(issues, environment.webgpu);
    const adapter = asRecord(environment.adapter);
    if (adapter === null) {
      add(
        issues,
        "adapter-identity-missing",
        "error",
        "$.environment.adapter",
        "性能 gate 需要可追溯 GPU adapter identity；driver 仍允许为 null"
      );
    } else if (
      ![adapter.vendor, adapter.architecture, adapter.device, adapter.description].some(
        (item) => typeof item === "string" && item.length > 0
      )
    ) {
      add(
        issues,
        "adapter-identity-empty",
        "error",
        "$.environment.adapter",
        "adapter identity 至少需要一个非空硬件标识"
      );
    }
  }

  if (run !== null) {
    for (const [field, code] of [
      ["runId", "run-id-missing"],
      ["runGroupId", "run-group-id-missing"],
      ["sessionId", "run-session-id-missing"]
    ] as const) {
      if (typeof run[field] !== "string" || run[field].trim().length === 0) {
        add(issues, code, "error", `$.environment.run.${field}`, `${field} 必须是非空字符串`);
      }
    }
    if (!Number.isInteger(run.runOrdinal) || (run.runOrdinal as number) < 0) {
      add(
        issues,
        "run-ordinal-invalid",
        "error",
        "$.environment.run.runOrdinal",
        "runOrdinal 必须是非负整数"
      );
    }
    positiveInteger(issues, run.warmupFrames, "$.environment.run.warmupFrames", true);
    positiveInteger(issues, run.sampleFrames, "$.environment.run.sampleFrames");
    if (
      role !== null &&
      GATE_BASELINE_ROLES.has(role) &&
      typeof run.warmupFrames === "number" &&
      run.warmupFrames < FORMAL_WARMUP_FRAMES
    ) {
      add(
        issues,
        "formal-warmup-frames-insufficient",
        "error",
        "$.environment.run.warmupFrames",
        `正式 gate 至少需要 ${FORMAL_WARMUP_FRAMES} 个 warm-up frames`
      );
    }
    if (
      role !== null &&
      GATE_BASELINE_ROLES.has(role) &&
      typeof run.sampleFrames === "number" &&
      run.sampleFrames < FORMAL_SAMPLE_FRAMES
    ) {
      add(
        issues,
        "formal-sample-frames-insufficient",
        "error",
        "$.environment.run.sampleFrames",
        `正式 gate 至少需要 ${FORMAL_SAMPLE_FRAMES} 个 measured frames`
      );
    }
    positiveInteger(issues, run.gpuSampleInterval, "$.environment.run.gpuSampleInterval");
    positiveInteger(issues, run.gpuCounterSampleInterval, "$.environment.run.gpuCounterSampleInterval");
    positiveInteger(issues, run.readbackRingSlots, "$.environment.run.readbackRingSlots");
    if (typeof run.readbackRingSlots === "number" && run.readbackRingSlots < 3) {
      add(
        issues,
        "readback-ring-too-small",
        "error",
        "$.environment.run.readbackRingSlots",
        "GPU readback ring 至少需要 3 个槽"
      );
    }
    const features = Array.isArray(run.featureSet) ? run.featureSet : [];
    if (
      features.length === 0 ||
      features.some((feature) => typeof feature !== "string" || feature.length === 0)
    ) {
      add(
        issues,
        "feature-set-empty",
        "error",
        "$.environment.run.featureSet",
        "gate 结果必须声明真实 feature set"
      );
    }
  }

  validateCase(issues, root.case);

  let capture;
  try {
    capture = validateCaptureDocument(root.capture, {
      maxBytes: 512 * 1024 * 1024,
      maxFrames: 8192,
      maxFrameSamples: 8192
    });
  } catch (error) {
    add(issues, "capture-invalid", "error", "$.capture", String(error));
    return finish(issues, role, []);
  }
  if (capture.capture.state !== "finalized")
    add(issues, "capture-partial", "error", "$.capture.capture.state", "正式比较不接受部分捕获");
  if (capture.configurations.some((configuration) => configuration.alteredWorkload)) {
    add(
      issues,
      "altered-workload",
      "error",
      "$.capture.configurations",
      "诊断shader/debug view改变工作量，不能当普通production性能资格"
    );
  }
  if (capture.frames.length !== run?.sampleFrames)
    add(
      issues,
      "capture-frame-count",
      "error",
      "$.capture.frames",
      "captured attempts 必须精确满足 measured frame 数"
    );
  if (capture.capture.warmupSuccessfulFrames !== run?.warmupFrames)
    add(
      issues,
      "capture-warmup-count",
      "error",
      "$.capture.capture.warmupSuccessfulFrames",
      "成功提交warmup必须与环境声明一致"
    );
  const diagnostic = asRecord(root.diagnostics);
  if (
    !diagnostic ||
    !Array.isArray(diagnostic.validationErrors) ||
    diagnostic.validationErrors.length !== 0 ||
    diagnostic.deviceLostCount !== 0
  ) {
    add(
      issues,
      "diagnostics-incomplete",
      "error",
      "$.diagnostics",
      "必须有实际已采集的空validationErrors与deviceLostCount=0；unknown不能当0"
    );
  }
  const manifest = asRecord(root.case);
  const required = Array.isArray(manifest?.requiredMetricIds) ? manifest.requiredMetricIds : [];
  const requiredScopes = Array.isArray(manifest?.requiredScopeIds) ? manifest.requiredScopeIds : [];
  const blockers: BenchmarkCapabilityBlocker[] = [];
  if (required.length === 0 || requiredScopes.length === 0) {
    add(
      issues,
      "diagnostic-requirements-missing",
      "error",
      "$.case",
      "正式case必须显式声明requiredMetricIds和requiredScopeIds，不能使用旧静态能力表"
    );
  }
  for (const id of required) {
    const samples = capture.frames.flatMap((frame) =>
      frame.metrics.filter((metric) => metric.metricId === id)
    );
    if (
      typeof id !== "string" ||
      !samples.some((sample) => sample.status === "available") ||
      samples.some((sample) => !["available", "not-sampled"].includes(sample.status))
    ) {
      blockers.push({
        kind: "gpu-counter",
        id: String(id),
        blockerTaskId: "producer-capability",
        reason: "要求的真实producer样本缺失或不可用"
      });
    }
  }
  for (const id of requiredScopes) {
    if (
      typeof id !== "number" ||
      !capture.frames.some((frame) =>
        frame.timings.some((timing) => timing.scopeId === id && timing.status === "available")
      )
    ) {
      add(
        issues,
        "required-scope-missing",
        "error",
        "$.capture.frames",
        "required scope " + String(id) + " 没有真实可用样本"
      );
    }
  }
  for (const frame of capture.frames) {
    if (
      frame.outcome !== "submitted" ||
      frame.finalization !== "complete" ||
      frame.incompleteReasons.length
    ) {
      add(
        issues,
        "frame-incomplete",
        "error",
        "$.capture.frames",
        "中止、提交后异常、遗漏或未结算帧不能进入正式比较"
      );
    }
    if (frame.timings.some((timing) => timing.status !== "available")) {
      add(
        issues,
        "timing-incomplete",
        "error",
        "$.capture.frames",
        "已申请timing必须真实完成，不能把缺失值当0"
      );
    }
  }
  if (capture.engine.commit !== asRecord(environment?.engine)?.commit || capture.engine.dirty !== false) {
    add(
      issues,
      "capture-engine-mismatch",
      "error",
      "$.capture.engine",
      "capture本身必须携带一致的干净engine identity"
    );
  }
  try {
    const recomputed = summarizeBenchmarkCapture(
      capture,
      environment as unknown as BenchmarkEnvironmentManifest,
      manifest as unknown as BenchmarkCaseManifest
    );
    if (stableStringify(root.summary) !== stableStringify(recomputed.summary)) {
      add(issues, "summary-mismatch", "error", "$.summary", "summary必须与同一capture的nearest-rank统计一致");
    }
  } catch (error) {
    add(issues, "summary-invalid", "error", "$.summary", String(error));
  }
  return finish(issues, role, blockers);
}
export function validateIndependentBenchmarkRunGroup(
  runs: readonly BenchmarkRunIdentityEvidence[],
  requiredRunCount = 3
): IndependentBenchmarkRunGroupReport {
  if (!Number.isInteger(requiredRunCount) || requiredRunCount <= 0) {
    throw new RangeError("requiredRunCount must be a positive integer");
  }
  const issues: BenchmarkEvidenceIssue[] = [];
  const runIds = new Set<string>();
  const sessionIds = new Set<string>();
  const ordinals = new Set<number>();
  const firstGroup = runs[0]?.runGroupId ?? null;

  if (runs.length < requiredRunCount) {
    add(
      issues,
      "independent-run-count",
      "error",
      "$",
      `至少需要 ${requiredRunCount} 个独立 run，实际为 ${runs.length}`
    );
  }
  runs.forEach((run, index) => {
    const path = `$[${index}]`;
    for (const [value, code, field] of [
      [run.runId, "run-id-missing", "runId"],
      [run.runGroupId, "run-group-id-missing", "runGroupId"],
      [run.sessionId, "run-session-id-missing", "sessionId"]
    ] as const) {
      if (typeof value !== "string" || value.trim().length === 0) {
        add(issues, code, "error", `${path}.${field}`, `${field} 必须是非空字符串`);
      }
    }
    if (firstGroup !== null && run.runGroupId !== firstGroup) {
      add(issues, "run-group-mismatch", "error", `${path}.runGroupId`, "所有 run 必须属于同一个 runGroupId");
    }
    if (runIds.has(run.runId)) {
      add(issues, "run-id-duplicate", "error", `${path}.runId`, "runId 必须唯一");
    }
    if (sessionIds.has(run.sessionId)) {
      add(
        issues,
        "run-session-duplicate",
        "error",
        `${path}.sessionId`,
        "正式 run 必须来自不同浏览器 session"
      );
    }
    if (!Number.isInteger(run.runOrdinal) || run.runOrdinal < 0) {
      add(issues, "run-ordinal-invalid", "error", `${path}.runOrdinal`, "runOrdinal 必须是非负整数");
    } else if (ordinals.has(run.runOrdinal)) {
      add(issues, "run-ordinal-duplicate", "error", `${path}.runOrdinal`, "runOrdinal 必须唯一");
    }
    runIds.add(run.runId);
    sessionIds.add(run.sessionId);
    ordinals.add(run.runOrdinal);
  });

  return {
    gateEligible: issues.length === 0,
    runGroupId: firstGroup,
    requiredRunCount,
    observedRunCount: runs.length,
    errors: issues
  };
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortObjectKeys(value));
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  const record = asRecord(value);
  if (record === null) return value;
  return Object.fromEntries(
    Object.keys(record)
      .sort((left, right) => left.localeCompare(right))
      .map((key) => [key, sortObjectKeys(record[key])])
  );
}

function validatePlatform(issues: BenchmarkEvidenceIssue[], value: unknown): void {
  const platform = requiredRecord(issues, value, "$.environment.platform");
  if (platform === null) return;
  for (const field of ["os", "browser", "userAgent"]) {
    if (typeof platform[field] !== "string" || platform[field].length === 0) {
      add(
        issues,
        "platform-identity-missing",
        "error",
        `$.environment.platform.${field}`,
        `缺少 platform ${field}`
      );
    }
  }
}

function validateEngine(issues: BenchmarkEvidenceIssue[], value: unknown): void {
  const engine = requiredRecord(issues, value, "$.environment.engine");
  if (engine === null) return;
  if (typeof engine.commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(engine.commit)) {
    add(issues, "engine-commit-missing", "error", "$.environment.engine.commit", "必须记录可追溯 commit");
  }
  if (engine.dirty !== false) {
    add(issues, "engine-dirty", "error", "$.environment.engine.dirty", "dirty 工作区结果只能作为探索数据");
  }
  if (!Array.isArray(engine.dirtyReasons)) {
    add(
      issues,
      "dirty-reasons-missing",
      "error",
      "$.environment.engine.dirtyReasons",
      "Schema v3 必须保存 dirtyReasons 数组"
    );
  } else if (engine.dirtyReasons.length > 0) {
    add(
      issues,
      "dirty-reasons-present",
      "error",
      "$.environment.engine.dirtyReasons",
      "gate 结果不能包含未提交改动"
    );
  }
}

function validateFrameEnvironment(issues: BenchmarkEvidenceIssue[], value: unknown): void {
  const frame = requiredRecord(issues, value, "$.environment.frame");
  if (frame === null) return;
  for (const field of ["canvasWidth", "canvasHeight", "internalWidth", "internalHeight"]) {
    positiveInteger(issues, frame[field], `$.environment.frame.${field}`);
  }
  positiveFinite(issues, frame.dpr, "$.environment.frame.dpr");
}

function validateWebGpuEnvironment(issues: BenchmarkEvidenceIssue[], value: unknown): void {
  const webgpu = requiredRecord(issues, value, "$.environment.webgpu");
  if (webgpu === null) return;
  const features = Array.isArray(webgpu.features) ? webgpu.features : null;
  if (features === null || features.some((feature) => typeof feature !== "string" || feature.length === 0)) {
    add(issues, "webgpu-features-missing", "error", "$.environment.webgpu.features", "缺少 WebGPU features");
  }
  const limits = asRecord(webgpu.limits);
  if (limits === null || Object.keys(limits).length === 0) {
    add(issues, "webgpu-limits-missing", "error", "$.environment.webgpu.limits", "缺少 WebGPU limits");
  }
  if (typeof webgpu.timestampQueryAvailable !== "boolean") {
    add(
      issues,
      "timestamp-capability-missing",
      "error",
      "$.environment.webgpu.timestampQueryAvailable",
      "必须明确 timestamp-query 是否可用"
    );
  } else if (features !== null && webgpu.timestampQueryAvailable !== features.includes("timestamp-query")) {
    add(
      issues,
      "timestamp-capability-inconsistent",
      "error",
      "$.environment.webgpu.timestampQueryAvailable",
      "timestampQueryAvailable 必须与 features 中的 timestamp-query 一致"
    );
  }
  if (webgpu.powerPreference !== "low-power" && webgpu.powerPreference !== "high-performance") {
    add(
      issues,
      "power-preference-missing",
      "error",
      "$.environment.webgpu.powerPreference",
      "性能 gate 必须固定 low-power 或 high-performance"
    );
  }
}

function validateCase(issues: BenchmarkEvidenceIssue[], value: unknown): void {
  const manifest = requiredRecord(issues, value, "$.case");
  if (manifest === null) return;
  if (typeof manifest.id !== "string" || manifest.id.length === 0) {
    add(issues, "case-id-missing", "error", "$.case.id", "缺少 benchmark case id");
  }
  if (typeof manifest.name !== "string" || manifest.name.length === 0) {
    add(issues, "case-name-missing", "error", "$.case.name", "缺少 benchmark case name");
  }
  if (!Number.isInteger(manifest.seed)) {
    add(issues, "case-seed-invalid", "error", "$.case.seed", "benchmark seed 必须是整数");
  }
  const hashes = Array.isArray(manifest.sceneAssetHashes) ? manifest.sceneAssetHashes : [];
  if (hashes.length === 0 || hashes.some((hash) => typeof hash !== "string" || !isTraceableSha256(hash))) {
    add(
      issues,
      "asset-hash-placeholder",
      "error",
      "$.case.sceneAssetHashes",
      "gate case 必须保存真实资产 hash，不能使用 none/procedural 占位"
    );
  }
  if (typeof manifest.cameraPathHash !== "string" || !isTraceableSha256(manifest.cameraPathHash)) {
    add(
      issues,
      "camera-hash-placeholder",
      "error",
      "$.case.cameraPathHash",
      "gate case 必须保存固定相机轨迹 hash"
    );
  }
}

function requiredRecord(
  issues: BenchmarkEvidenceIssue[],
  value: unknown,
  path: string
): Record<string, unknown> | null {
  const record = asRecord(value);
  if (record === null) {
    add(issues, "required-object-missing", "error", path, `${path} 必须是对象`);
  }
  return record;
}

function positiveInteger(
  issues: BenchmarkEvidenceIssue[],
  value: unknown,
  path: string,
  allowZero = false
): void {
  if (!Number.isInteger(value) || (value as number) < (allowZero ? 0 : 1)) {
    add(issues, "positive-integer-required", "error", path, `${path} 必须是${allowZero ? "非负" : "正"}整数`);
  }
}

function positiveFinite(issues: BenchmarkEvidenceIssue[], value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    add(issues, "positive-number-required", "error", path, `${path} 必须是有限正数`);
  }
}

function numberEquals(
  issues: BenchmarkEvidenceIssue[],
  value: unknown,
  expected: number,
  code: string,
  path: string
): void {
  if (value !== expected) {
    add(issues, code, "error", path, `需要 schema ${expected}，实际为 ${String(value)}`);
  }
}

function isTraceableSha256(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/i.test(value.trim());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function add(
  issues: BenchmarkEvidenceIssue[],
  code: string,
  severity: BenchmarkEvidenceSeverity,
  path: string,
  message: string
): void {
  issues.push({ code, severity, path, message });
}

function finish(
  issues: BenchmarkEvidenceIssue[],
  baselineRole: string | null,
  blockedCapabilities: BenchmarkCapabilityBlocker[]
): BenchmarkEvidenceReport {
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  return {
    gateEligible: errors.length === 0,
    capabilityComplete: errors.length === 0 && blockedCapabilities.length === 0,
    blockedCapabilities,
    baselineRole,
    errors,
    warnings
  };
}
