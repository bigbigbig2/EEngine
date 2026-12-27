import type {
  GpuVramGovernor,
  GpuVramGroupReservation,
  GpuVramHeadroomSnapshot,
  GpuVramSliceLease
} from "../../gpu/GpuVramGovernor.js";

/**
 * Physical sample qualification for secondary transport outputs.
 * Strictly separated from scheduling/admission task state so known-zero or
 * Russian-roulette-terminated samples are never conflated with pending work,
 * and unverified CPU-encoded or in-command continuation tasks are never
 * falsely certified as EXACT_COMPLETE.
 */
export const SECONDARY_SAMPLE_QUALIFICATION = Object.freeze({
  EXACT_COMPLETE: "exact-complete",
  KNOWN_ZERO: "known-zero",
  RR_TERMINATED: "rr-terminated",
  QUALIFIED_APPROX: "qualified-approx",
  PARTIAL: "partial",
  INVALID: "invalid",
  UNSUPPORTED: "unsupported"
} as const);

export type SecondarySampleQualification =
  (typeof SECONDARY_SAMPLE_QUALIFICATION)[keyof typeof SECONDARY_SAMPLE_QUALIFICATION];

/**
 * Explicit scheduling, CPU-encoding, continuation, and GPU-completion task
 * state for secondary transport.
 * - RUNNABLE: Resource quote admitted on CPU; no GPU commands encoded yet.
 * - CPU_ENCODED: CPU indirect dispatches encoded into command; actual GPU work
 *   count and physical completion remain unread until post-fence GPU verification.
 * - IN_COMMAND_CONTINUATION: Bounded service waves encoded with an open
 *   in-command survivor queue awaiting consumer continuation or terminal shade.
 * - COMPLETE: Actual physical completion verified (either exact synchronous
 *   KNOWN_ZERO or post-fence GPU counter/readback verification with 0 pending).
 */
export const SECONDARY_TASK_STATE = Object.freeze({
  RUNNABLE: "runnable",
  CPU_ENCODED: "cpu-encoded",
  WAIT_DEPENDENCY: "wait-dependency",
  WAIT_BUDGET: "wait-budget",
  IN_COMMAND_CONTINUATION: "in-command-continuation",
  QUEUED_REPLAY: "queued-replay",
  CANCELLED_STALE: "cancelled-stale",
  COMPLETE: "complete",
  UNSUPPORTED_CAPABILITY: "unsupported-capability",
  INVALID_INPUT: "invalid-input"
} as const);

export type SecondaryTaskState =
  (typeof SECONDARY_TASK_STATE)[keyof typeof SECONDARY_TASK_STATE];

export type SecondaryGpuWorkState =
  | "not-encoded"
  | "gpu-indirect-unread"
  | "known-zero"
  | "gpu-verified";

/**
 * Prospective admission outcome returned by SecondaryTransport reservation APIs.
 */
export type SecondaryAdmissionStatus =
  | "ready"
  | "pending-dependency"
  | "pending-budget"
  | "unsupported-capability"
  | "invalid";

export type SecondaryBudgetRecoveryTrigger =
  | "none"
  | "retiring-fence"
  | "pending-reservation"
  | "pressure-reclaim";

export type SecondaryTransportDomain =
  | "reflection"
  | "glass"
  | "gi-source-exact"
  | "forward-incident";

export interface ResourceQuoteItem {
  readonly ownerKey: string;
  readonly bytes: number;
  readonly overlappingIncumbentBytes?: number;
}

export interface ResourceQuoteGroupInput {
  readonly items: readonly ResourceQuoteItem[];
  readonly deviceLimitViolation?: string | null;
  readonly allowPressureBypass?: boolean;
  /** Bytes already held in pendingTransportBytes by the caller's own active lease. */
  readonly callerHeldBytes?: number;
  /** Active slice lease already held by caller; atomically retired into the new group reservation on ready. */
  readonly callerHeldLease?: GpuVramSliceLease | null;
  /** Owner slice key corresponding to callerHeldBytes when no lease handle is supplied. */
  readonly callerHeldOwnerKey?: string;
}

export interface ResourceQuoteEvaluation {
  readonly status: SecondaryAdmissionStatus;
  readonly taskState: SecondaryTaskState;
  readonly recoveryTrigger: SecondaryBudgetRecoveryTrigger;
  readonly reason: string | null;
  readonly requiredNewBytes: number;
  readonly overlappingIncumbentBytes: number;
  readonly availableBytes: number;
  readonly recoverableCeilingBytes: number;
  readonly recoverableAfterEventsBytes: number;
  readonly retiringBytes: number;
  readonly pendingReservedBytes: number;
  readonly underPressure: boolean;
  readonly deduplicatedOwnerCount: number;
}

export interface ResourceQuoteAcquisition {
  readonly evaluation: ResourceQuoteEvaluation;
  readonly reservation: GpuVramGroupReservation | null;
}

export interface SecondaryAdmissionDecision {
  readonly status: SecondaryAdmissionStatus;
  readonly taskState: SecondaryTaskState;
  readonly reason: string | null;
  readonly quote: ResourceQuoteEvaluation | null;
}

export interface SecondaryDomainTaskReceipt {
  readonly domain: SecondaryTransportDomain;
  readonly commandId: number;
  readonly taskState: SecondaryTaskState;
  readonly sampleQualification: SecondarySampleQualification;
  readonly requestedCount: number;
  readonly cpuEncodedCount: number;
  readonly admittedCount: number;
  readonly gpuWorkState: SecondaryGpuWorkState;
  readonly gpuActualWorkCount: number | null;
  readonly gpuCompletedCount: number | null;
  readonly gpuPendingCount: number | null;
  readonly gpuContinuationCount: number | null;
  readonly encodedWaves: number;
  readonly reason: string | null;
  readonly closure: SecondaryRequestClosureCheck | null;
}

export interface SecondaryRequestClosureCounts {
  readonly requested: number;
  readonly exactComplete: number;
  readonly knownZero: number;
  readonly rrTerminated: number;
  readonly qualifiedApprox: number;
  readonly partial: number;
  readonly cpuEncodedUnverified?: number;
  readonly waitDependency: number;
  readonly waitBudget: number;
  readonly inCommandContinuation: number;
  readonly queuedReplay: number;
  readonly unsupported: number;
  readonly invalid: number;
  readonly cancelledStale: number;
}

export interface SecondaryRequestClosureCheck {
  readonly valid: boolean;
  readonly requested: number;
  readonly terminated: number;
  readonly pending: number;
  readonly cpuEncodedUnverified: number;
  readonly inCommandContinuation: number;
  readonly unaccountedDelta: number;
  readonly reason: string | null;
  readonly counts?: SecondaryRequestClosureCounts;
}

const TERMINAL_SAMPLE_QUALIFICATIONS = new Set<SecondarySampleQualification>([
  SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE,
  SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO,
  SECONDARY_SAMPLE_QUALIFICATION.RR_TERMINATED,
  SECONDARY_SAMPLE_QUALIFICATION.QUALIFIED_APPROX
]);

export function isTerminalSampleQualification(
  qualification: SecondarySampleQualification
): boolean {
  return TERMINAL_SAMPLE_QUALIFICATIONS.has(qualification);
}

/**
 * Validates that a (taskState, sampleQualification) pair obeys the hard
 * physical separation contract: RUNNABLE, CPU_ENCODED, IN_COMMAND_CONTINUATION,
 * WAIT_DEPENDENCY, WAIT_BUDGET, and QUEUED_REPLAY must NEVER claim a terminal
 * qualification such as EXACT_COMPLETE.
 */
export function validateSecondaryTaskSamplePair(
  taskState: SecondaryTaskState,
  sampleQualification: SecondarySampleQualification
): Readonly<{ valid: boolean; reason: string | null }> {
  switch (taskState) {
    case SECONDARY_TASK_STATE.COMPLETE:
      return isTerminalSampleQualification(sampleQualification)
        ? Object.freeze({ valid: true, reason: null })
        : Object.freeze({
            valid: false,
            reason: `COMPLETE task cannot carry non-terminal sample qualification '${sampleQualification}'`
          });
    case SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY:
      return sampleQualification === SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED
        ? Object.freeze({ valid: true, reason: null })
        : Object.freeze({
            valid: false,
            reason: `UNSUPPORTED_CAPABILITY task must carry 'unsupported' qualification, got '${sampleQualification}'`
          });
    case SECONDARY_TASK_STATE.INVALID_INPUT:
    case SECONDARY_TASK_STATE.CANCELLED_STALE:
      return sampleQualification === SECONDARY_SAMPLE_QUALIFICATION.INVALID
        ? Object.freeze({ valid: true, reason: null })
        : Object.freeze({
            valid: false,
            reason: `${taskState} task must carry 'invalid' qualification, got '${sampleQualification}'`
          });
    case SECONDARY_TASK_STATE.RUNNABLE:
    case SECONDARY_TASK_STATE.CPU_ENCODED:
    case SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION:
    case SECONDARY_TASK_STATE.WAIT_DEPENDENCY:
    case SECONDARY_TASK_STATE.WAIT_BUDGET:
    case SECONDARY_TASK_STATE.QUEUED_REPLAY:
      if (isTerminalSampleQualification(sampleQualification)) {
        return Object.freeze({
          valid: false,
          reason: `Forbidden terminal qualification '${sampleQualification}' for incomplete/unverified task state '${taskState}'`
        });
      }
      return sampleQualification === SECONDARY_SAMPLE_QUALIFICATION.PARTIAL
        ? Object.freeze({ valid: true, reason: null })
        : Object.freeze({
            valid: false,
            reason: `Task state '${taskState}' requires 'partial' qualification, got '${sampleQualification}'`
          });
  }
}

export function qualificationForSecondaryTaskState(
  taskState: SecondaryTaskState,
  terminalQualification: SecondarySampleQualification = SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
): SecondarySampleQualification {
  switch (taskState) {
    case SECONDARY_TASK_STATE.COMPLETE:
      if (!isTerminalSampleQualification(terminalQualification)) {
        throw new RangeError(
          `COMPLETE task state requires a terminal sample qualification, got '${terminalQualification}'`
        );
      }
      return terminalQualification;
    case SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY:
      return SECONDARY_SAMPLE_QUALIFICATION.UNSUPPORTED;
    case SECONDARY_TASK_STATE.INVALID_INPUT:
    case SECONDARY_TASK_STATE.CANCELLED_STALE:
      return SECONDARY_SAMPLE_QUALIFICATION.INVALID;
    case SECONDARY_TASK_STATE.RUNNABLE:
    case SECONDARY_TASK_STATE.CPU_ENCODED:
    case SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION:
    case SECONDARY_TASK_STATE.WAIT_DEPENDENCY:
    case SECONDARY_TASK_STATE.WAIT_BUDGET:
    case SECONDARY_TASK_STATE.QUEUED_REPLAY:
      return SECONDARY_SAMPLE_QUALIFICATION.PARTIAL;
  }
}

function resolveCallerHeldBytes(input: ResourceQuoteGroupInput): number {
  if (
    input.callerHeldBytes !== undefined &&
    (!Number.isSafeInteger(input.callerHeldBytes) || input.callerHeldBytes < 0)
  ) {
    return -1;
  }
  if (input.callerHeldLease !== undefined && input.callerHeldLease !== null) {
    const liveLeaseBytes = input.callerHeldLease.active
      ? input.callerHeldLease.remainingBytes
      : 0;
    return Number.isSafeInteger(liveLeaseBytes) && liveLeaseBytes >= 0
      ? liveLeaseBytes
      : -1;
  }
  return input.callerHeldBytes ?? 0;
}

/**
 * Evaluates a prospective multi-owner resource quote atomically before any
 * owner allocates. Permanent capability/device limits and unrecoverable static
 * live-memory shortfalls are classified separately from event-backed temporary
 * VRAM waits (retiring fences, pending reservations, or pressure reclaim).
 */
export function evaluateResourceQuoteGroup(
  headroom: GpuVramHeadroomSnapshot,
  input: ResourceQuoteGroupInput
): ResourceQuoteEvaluation {
  const byOwner = new Map<string, { bytes: number; overlap: number }>();

  const buildResult = (
    status: SecondaryAdmissionStatus,
    taskState: SecondaryTaskState,
    recoveryTrigger: SecondaryBudgetRecoveryTrigger,
    reason: string | null,
    requiredNewBytes: number,
    overlappingIncumbentBytes: number
  ): ResourceQuoteEvaluation =>
    Object.freeze({
      status,
      taskState,
      recoveryTrigger,
      reason,
      requiredNewBytes,
      overlappingIncumbentBytes,
      availableBytes: headroom.availableBytes,
      recoverableCeilingBytes: headroom.recoverableCeilingBytes,
      recoverableAfterEventsBytes: headroom.recoverableAfterEventsBytes,
      retiringBytes: headroom.retiredBytes,
      pendingReservedBytes: headroom.pendingTransportBytes,
      underPressure: headroom.underPressure,
      deduplicatedOwnerCount: byOwner.size
    });

  const callerHeldBytes = resolveCallerHeldBytes(input);
  if (callerHeldBytes < 0) {
    return buildResult(
      "invalid",
      SECONDARY_TASK_STATE.INVALID_INPUT,
      "none",
      "invalid callerHeldBytes in resource quote",
      0,
      0
    );
  }

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    if (!item.ownerKey || !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      return buildResult(
        "invalid",
        SECONDARY_TASK_STATE.INVALID_INPUT,
        "none",
        `invalid resource quote for owner '${item.ownerKey || "<empty>"}'`,
        0,
        0
      );
    }
    const overlap = item.overlappingIncumbentBytes ?? 0;
    if (!Number.isSafeInteger(overlap) || overlap < 0) {
      return buildResult(
        "invalid",
        SECONDARY_TASK_STATE.INVALID_INPUT,
        "none",
        `invalid overlap quote for owner '${item.ownerKey}'`,
        0,
        0
      );
    }
    const prior = byOwner.get(item.ownerKey);
    if (!prior) {
      byOwner.set(item.ownerKey, { bytes: item.bytes, overlap });
    } else {
      prior.bytes = Math.max(prior.bytes, item.bytes);
      prior.overlap = Math.max(prior.overlap, overlap);
    }
  }

  let requiredNewBytes = 0;
  let overlappingIncumbentBytes = 0;
  for (const entry of byOwner.values()) {
    requiredNewBytes += entry.bytes;
    overlappingIncumbentBytes += entry.overlap;
  }

  if (input.deviceLimitViolation) {
    return buildResult(
      "unsupported-capability",
      SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,
      "none",
      input.deviceLimitViolation,
      requiredNewBytes,
      overlappingIncumbentBytes
    );
  }

  if (requiredNewBytes === 0 && overlappingIncumbentBytes === 0) {
    return buildResult(
      "ready",
      SECONDARY_TASK_STATE.RUNNABLE,
      "none",
      null,
      0,
      0
    );
  }

  if (requiredNewBytes > headroom.recoverableCeilingBytes) {
    return buildResult(
      "unsupported-capability",
      SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,
      "none",
      "prospective transport quote exceeds recoverable budget ceiling",
      requiredNewBytes,
      overlappingIncumbentBytes
    );
  }

  const creditedHeldBytes = Math.min(callerHeldBytes, headroom.pendingTransportBytes);
  const remainingOtherPendingBytes = Math.max(0, headroom.pendingTransportBytes - creditedHeldBytes);
  const effectiveAvailableBytes =
    headroom.rawHeadroomBytes !== undefined
      ? Math.max(0, headroom.rawHeadroomBytes - remainingOtherPendingBytes)
      : headroom.availableBytes + creditedHeldBytes;
  const unheldRequiredBytes = Math.max(0, requiredNewBytes - creditedHeldBytes);
  const blockedByPressure =
    headroom.underPressure && !input.allowPressureBypass && unheldRequiredBytes > 0;
  const blockedByHeadroom = requiredNewBytes > effectiveAvailableBytes;

  if (blockedByPressure || blockedByHeadroom) {
    const otherPendingBytes = remainingOtherPendingBytes;
    const recoveryTrigger: SecondaryBudgetRecoveryTrigger =
      headroom.retiredBytes > 0 || (headroom.inFlightCacheBytes ?? 0) > 0
        ? "retiring-fence"
        : otherPendingBytes > 0
          ? "pending-reservation"
          : headroom.reclaimableBytes > 0
            ? "pressure-reclaim"
            : "none";

    // Only classify as pending-budget when a concrete recovery source exists AND
    // settling those events can actually create enough headroom for this quote.
    if (
      recoveryTrigger !== "none" &&
      requiredNewBytes <= headroom.recoverableAfterEventsBytes
    ) {
      return buildResult(
        "pending-budget",
        SECONDARY_TASK_STATE.WAIT_BUDGET,
        recoveryTrigger,
        blockedByPressure
          ? "vram governor active memory pressure awaiting recovery event"
          : "insufficient transient transport headroom until fence/retirement",
        requiredNewBytes,
        overlappingIncumbentBytes
      );
    }

    return buildResult(
      "unsupported-capability",
      SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,
      "none",
      recoveryTrigger === "none"
        ? "prospective transport quote exceeds live VRAM headroom with no active recovery event"
        : "prospective transport quote still exceeds budget after all active retirements and reclaim",
      requiredNewBytes,
      overlappingIncumbentBytes
    );
  }

  return buildResult(
    "ready",
    SECONDARY_TASK_STATE.RUNNABLE,
    "none",
    null,
    requiredNewBytes,
    overlappingIncumbentBytes
  );
}

/**
 * Evaluates and atomically reserves a multi-owner resource quote group against
 * GpuVramGovernor. Synchronously reclaims idle transient allocator caches when
 * needed before classifying an admission shortfall, avoiding early-return
 * circular waits. Callers must transfer slices via commitSync/holdSlice/claim
 * and call reservation.releaseAll() in a finally block.
 */
export function acquireResourceQuoteGroup(
  governor: GpuVramGovernor,
  input: ResourceQuoteGroupInput
): ResourceQuoteAcquisition {
  const rawCallerHeld = resolveCallerHeldBytes(input);
  let evaluation = evaluateResourceQuoteGroup(
    governor.transportHeadroomSnapshot(),
    input
  );
  if (
    evaluation.status !== "ready" &&
    evaluation.status !== "invalid" &&
    !input.deviceLimitViolation
  ) {
    const prevUnderPressure = governor.underPressure;
    const creditedNow =
      rawCallerHeld > 0
        ? Math.min(rawCallerHeld, governor.transportReservedBytes)
        : 0;
    const reclaimed = governor.reclaimForAdmission(
      Math.max(0, evaluation.requiredNewBytes - creditedNow)
    );
    if (reclaimed > 0 || governor.underPressure !== prevUnderPressure) {
      evaluation = evaluateResourceQuoteGroup(
        governor.transportHeadroomSnapshot(),
        input
      );
    }
  }
  if (evaluation.status !== "ready") {
    return Object.freeze({ evaluation, reservation: null });
  }
  const deduplicated = new Map<string, number>();
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const prior = deduplicated.get(item.ownerKey) ?? 0;
    deduplicated.set(item.ownerKey, Math.max(prior, item.bytes));
  }
  if (input.callerHeldLease !== undefined && input.callerHeldLease !== null) {
    if (input.callerHeldLease.active) {
      input.callerHeldLease.cancel();
    }
    const reservation = governor.reserveTransportGroup(deduplicated);
    return Object.freeze({ evaluation, reservation });
  }
  const creditedHeldBytes =
    rawCallerHeld > 0
      ? Math.min(rawCallerHeld, governor.transportReservedBytes)
      : 0;
  const reservation =
    creditedHeldBytes > 0
      ? governor.reserveTransportGroup(deduplicated, {
          creditedHeldBytes,
          creditedOwnerKey:
            input.callerHeldOwnerKey ??
            (deduplicated.has("reflection-view") ? "reflection-view" : undefined)
        })
      : governor.reserveTransportGroup(deduplicated);
  return Object.freeze({ evaluation, reservation });
}

/**
 * Enforces the secondary transport request-closure conservation equation:
 * requested === terminated + pending + unsupported + invalid + cancelledStale.
 * CPU-encoded unverified indirect lanes belong to pending, never terminated.
 */
export function verifySecondaryRequestClosure(
  counts: SecondaryRequestClosureCounts
): SecondaryRequestClosureCheck {
  const cpuEncodedUnverified = counts.cpuEncodedUnverified ?? 0;
  const fields: readonly number[] = [
    counts.requested,
    counts.exactComplete,
    counts.knownZero,
    counts.rrTerminated,
    counts.qualifiedApprox,
    counts.partial,
    cpuEncodedUnverified,
    counts.waitDependency,
    counts.waitBudget,
    counts.inCommandContinuation,
    counts.queuedReplay,
    counts.unsupported,
    counts.invalid,
    counts.cancelledStale
  ];
  for (let i = 0; i < fields.length; i++) {
    const value = fields[i]!;
    if (!Number.isSafeInteger(value) || value < 0) {
      return Object.freeze({
        valid: false,
        requested: counts.requested,
        terminated: 0,
        pending: 0,
        cpuEncodedUnverified: 0,
        inCommandContinuation: 0,
        unaccountedDelta: NaN,
        reason: "request closure counts must be non-negative safe integers"
      });
    }
  }

  const terminated =
    counts.exactComplete +
    counts.knownZero +
    counts.rrTerminated +
    counts.qualifiedApprox;
  const pending =
    counts.partial +
    cpuEncodedUnverified +
    counts.waitDependency +
    counts.waitBudget +
    counts.inCommandContinuation +
    counts.queuedReplay;
  const accounted =
    terminated +
    pending +
    counts.unsupported +
    counts.invalid +
    counts.cancelledStale;
  const unaccountedDelta = counts.requested - accounted;

  const normalizedCounts: SecondaryRequestClosureCounts = Object.freeze({
    requested: counts.requested,
    exactComplete: counts.exactComplete,
    knownZero: counts.knownZero,
    rrTerminated: counts.rrTerminated,
    qualifiedApprox: counts.qualifiedApprox,
    partial: counts.partial,
    cpuEncodedUnverified,
    waitDependency: counts.waitDependency,
    waitBudget: counts.waitBudget,
    inCommandContinuation: counts.inCommandContinuation,
    queuedReplay: counts.queuedReplay,
    unsupported: counts.unsupported,
    invalid: counts.invalid,
    cancelledStale: counts.cancelledStale
  });

  return Object.freeze({
    valid: unaccountedDelta === 0,
    requested: counts.requested,
    terminated,
    pending,
    cpuEncodedUnverified,
    inCommandContinuation: counts.inCommandContinuation,
    unaccountedDelta,
    reason:
      unaccountedDelta === 0
        ? null
        : `request closure mismatch: delta=${unaccountedDelta}`,
    counts: normalizedCounts
  });
}

/**
 * Sums two per-batch request closure ledgers component-wise so mixed-state
 * multi-batch commands preserve exact per-bucket request conservation without
 * collapsing distinct batch states into a single synthetic bucket.
 */
export function mergeSecondaryRequestClosures(
  a: SecondaryRequestClosureCheck | null,
  b: SecondaryRequestClosureCheck | null
): SecondaryRequestClosureCheck | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  if (!a.valid || !b.valid || !a.counts || !b.counts) {
    const invalidDelta =
      (Number.isFinite(a.unaccountedDelta) ? a.unaccountedDelta : 1) +
      (Number.isFinite(b.unaccountedDelta) ? b.unaccountedDelta : 1);
    return Object.freeze({
      valid: false,
      requested: a.requested + b.requested,
      terminated: a.terminated + b.terminated,
      pending: a.pending + b.pending,
      cpuEncodedUnverified: a.cpuEncodedUnverified + b.cpuEncodedUnverified,
      inCommandContinuation: a.inCommandContinuation + b.inCommandContinuation,
      unaccountedDelta: invalidDelta === 0 ? NaN : invalidDelta,
      reason: a.reason ?? b.reason ?? "cannot merge invalid batch closure"
    });
  }
  const ca = a.counts;
  const cb = b.counts;
  return verifySecondaryRequestClosure({
    requested: ca.requested + cb.requested,
    exactComplete: ca.exactComplete + cb.exactComplete,
    knownZero: ca.knownZero + cb.knownZero,
    rrTerminated: ca.rrTerminated + cb.rrTerminated,
    qualifiedApprox: ca.qualifiedApprox + cb.qualifiedApprox,
    partial: ca.partial + cb.partial,
    cpuEncodedUnverified: (ca.cpuEncodedUnverified ?? 0) + (cb.cpuEncodedUnverified ?? 0),
    waitDependency: ca.waitDependency + cb.waitDependency,
    waitBudget: ca.waitBudget + cb.waitBudget,
    inCommandContinuation: ca.inCommandContinuation + cb.inCommandContinuation,
    queuedReplay: ca.queuedReplay + cb.queuedReplay,
    unsupported: ca.unsupported + cb.unsupported,
    invalid: ca.invalid + cb.invalid,
    cancelledStale: ca.cancelledStale + cb.cancelledStale
  });
}

export function admissionStatusToTaskState(
  status: SecondaryAdmissionStatus
): SecondaryTaskState {
  switch (status) {
    case "ready":
      return SECONDARY_TASK_STATE.RUNNABLE;
    case "pending-dependency":
      return SECONDARY_TASK_STATE.WAIT_DEPENDENCY;
    case "pending-budget":
      return SECONDARY_TASK_STATE.WAIT_BUDGET;
    case "unsupported-capability":
      return SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY;
    case "invalid":
      return SECONDARY_TASK_STATE.INVALID_INPUT;
  }
}
