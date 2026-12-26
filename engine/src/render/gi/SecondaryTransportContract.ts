import type { GpuVramHeadroomSnapshot } from "../../gpu/GpuVramGovernor.js";

/**
 * Physical sample qualification for secondary transport outputs.
 * Strictly separated from scheduling/admission task state so known-zero or
 * Russian-roulette-terminated samples are never conflated with pending work.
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
 * Explicit scheduling and resource-admission task state for secondary transport.
 * Recoverable budget/dependency waits are distinct from permanent capability limits.
 */
export const SECONDARY_TASK_STATE = Object.freeze({
  RUNNABLE: "runnable",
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

/**
 * Prospective admission outcome returned by SecondaryTransport reservation APIs.
 */
export type SecondaryAdmissionStatus =
  | "ready"
  | "pending-dependency"
  | "pending-budget"
  | "unsupported-capability"
  | "invalid";

export interface ResourceQuoteItem {
  readonly ownerKey: string;
  readonly bytes: number;
  readonly overlappingIncumbentBytes?: number;
}

export interface ResourceQuoteGroupInput {
  readonly items: readonly ResourceQuoteItem[];
  readonly deviceLimitViolation?: string | null;
  readonly allowPressureBypass?: boolean;
}

export interface ResourceQuoteEvaluation {
  readonly status: SecondaryAdmissionStatus;
  readonly taskState: SecondaryTaskState;
  readonly reason: string | null;
  readonly requiredNewBytes: number;
  readonly overlappingIncumbentBytes: number;
  readonly availableBytes: number;
  readonly recoverableCeilingBytes: number;
  readonly retiringBytes: number;
  readonly pendingReservedBytes: number;
  readonly underPressure: boolean;
  readonly deduplicatedOwnerCount: number;
}

export interface SecondaryAdmissionDecision {
  readonly status: SecondaryAdmissionStatus;
  readonly taskState: SecondaryTaskState;
  readonly reason: string | null;
  readonly quote: ResourceQuoteEvaluation | null;
}

export interface SecondaryRequestClosureCounts {
  readonly requested: number;
  readonly exactComplete: number;
  readonly knownZero: number;
  readonly rrTerminated: number;
  readonly qualifiedApprox: number;
  readonly partial: number;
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
  readonly unaccountedDelta: number;
  readonly reason: string | null;
}

/**
 * Evaluates a prospective multi-owner resource quote atomically before any
 * owner allocates. Permanent capability/device limits are classified separately
 * from temporary VRAM headroom, in-flight retirement, or active pressure.
 */
export function evaluateResourceQuoteGroup(
  headroom: GpuVramHeadroomSnapshot,
  input: ResourceQuoteGroupInput
): ResourceQuoteEvaluation {
  const byOwner = new Map<string, { bytes: number; overlap: number }>();

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    if (!item.ownerKey || !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      return Object.freeze({
        status: "invalid",
        taskState: SECONDARY_TASK_STATE.INVALID_INPUT,
        reason: `invalid resource quote for owner '${item.ownerKey || "<empty>"}'`,
        requiredNewBytes: 0,
        overlappingIncumbentBytes: 0,
        availableBytes: headroom.availableBytes,
        recoverableCeilingBytes: headroom.recoverableCeilingBytes,
        retiringBytes: headroom.retiredBytes,
        pendingReservedBytes: headroom.pendingTransportBytes,
        underPressure: headroom.underPressure,
        deduplicatedOwnerCount: byOwner.size
      });
    }
    const overlap = item.overlappingIncumbentBytes ?? 0;
    if (!Number.isSafeInteger(overlap) || overlap < 0) {
      return Object.freeze({
        status: "invalid",
        taskState: SECONDARY_TASK_STATE.INVALID_INPUT,
        reason: `invalid overlap quote for owner '${item.ownerKey}'`,
        requiredNewBytes: 0,
        overlappingIncumbentBytes: 0,
        availableBytes: headroom.availableBytes,
        recoverableCeilingBytes: headroom.recoverableCeilingBytes,
        retiringBytes: headroom.retiredBytes,
        pendingReservedBytes: headroom.pendingTransportBytes,
        underPressure: headroom.underPressure,
        deduplicatedOwnerCount: byOwner.size
      });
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
    return Object.freeze({
      status: "unsupported-capability",
      taskState: SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,
      reason: input.deviceLimitViolation,
      requiredNewBytes,
      overlappingIncumbentBytes,
      availableBytes: headroom.availableBytes,
      recoverableCeilingBytes: headroom.recoverableCeilingBytes,
      retiringBytes: headroom.retiredBytes,
      pendingReservedBytes: headroom.pendingTransportBytes,
      underPressure: headroom.underPressure,
      deduplicatedOwnerCount: byOwner.size
    });
  }

  if (requiredNewBytes === 0 && overlappingIncumbentBytes === 0) {
    return Object.freeze({
      status: "ready",
      taskState: SECONDARY_TASK_STATE.RUNNABLE,
      reason: null,
      requiredNewBytes: 0,
      overlappingIncumbentBytes: 0,
      availableBytes: headroom.availableBytes,
      recoverableCeilingBytes: headroom.recoverableCeilingBytes,
      retiringBytes: headroom.retiredBytes,
      pendingReservedBytes: headroom.pendingTransportBytes,
      underPressure: headroom.underPressure,
      deduplicatedOwnerCount: byOwner.size
    });
  }

  // A single prospective transaction larger than the entire recoverable ceiling
  // cannot fit even after all in-flight retirements and pending reservations
  // settle, so treat it as a permanent capacity ceiling rather than spinning.
  if (requiredNewBytes > headroom.recoverableCeilingBytes) {
    return Object.freeze({
      status: "unsupported-capability",
      taskState: SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY,
      reason: "prospective transport quote exceeds recoverable budget ceiling",
      requiredNewBytes,
      overlappingIncumbentBytes,
      availableBytes: headroom.availableBytes,
      recoverableCeilingBytes: headroom.recoverableCeilingBytes,
      retiringBytes: headroom.retiredBytes,
      pendingReservedBytes: headroom.pendingTransportBytes,
      underPressure: headroom.underPressure,
      deduplicatedOwnerCount: byOwner.size
    });
  }

  if (
    (headroom.underPressure && !input.allowPressureBypass && requiredNewBytes > 0) ||
    requiredNewBytes > headroom.availableBytes
  ) {
    return Object.freeze({
      status: "pending-budget",
      taskState: SECONDARY_TASK_STATE.WAIT_BUDGET,
      reason: headroom.underPressure
        ? "vram governor active memory pressure"
        : "insufficient transient transport headroom until fence/retirement",
      requiredNewBytes,
      overlappingIncumbentBytes,
      availableBytes: headroom.availableBytes,
      recoverableCeilingBytes: headroom.recoverableCeilingBytes,
      retiringBytes: headroom.retiredBytes,
      pendingReservedBytes: headroom.pendingTransportBytes,
      underPressure: headroom.underPressure,
      deduplicatedOwnerCount: byOwner.size
    });
  }

  return Object.freeze({
    status: "ready",
    taskState: SECONDARY_TASK_STATE.RUNNABLE,
    reason: null,
    requiredNewBytes,
    overlappingIncumbentBytes,
    availableBytes: headroom.availableBytes,
    recoverableCeilingBytes: headroom.recoverableCeilingBytes,
    retiringBytes: headroom.retiredBytes,
    pendingReservedBytes: headroom.pendingTransportBytes,
    underPressure: headroom.underPressure,
    deduplicatedOwnerCount: byOwner.size
  });
}

/**
 * Enforces the secondary transport request-closure conservation equation:
 * requested === terminated + pending + unsupported + invalid + cancelledStale.
 */
export function verifySecondaryRequestClosure(
  counts: SecondaryRequestClosureCounts
): SecondaryRequestClosureCheck {
  const fields: readonly number[] = [
    counts.requested,
    counts.exactComplete,
    counts.knownZero,
    counts.rrTerminated,
    counts.qualifiedApprox,
    counts.partial,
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

  return Object.freeze({
    valid: unaccountedDelta === 0,
    requested: counts.requested,
    terminated,
    pending,
    unaccountedDelta,
    reason:
      unaccountedDelta === 0
        ? null
        : `request closure mismatch: delta=${unaccountedDelta}`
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
