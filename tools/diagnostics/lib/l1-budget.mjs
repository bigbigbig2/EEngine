// L1 budget helpers (refactoring plan V2 §2.4, A3 / Q11).
// A check that runs out of time or cannot reach its required precision is UNDECIDED (UNCOVERED), never a FAIL
// and never a PASS: the outer timeout is not an algorithm failure, and a smaller sample is not a verdict.

export const L1_BUDGET_MS = 120_000;

/** Race `promise` against `ms`; on timeout resolve { status: "UNCOVERED", timedOut: true } and clear the timer. */
export async function withBudget(promise, ms, what) {
  let timer;
  const guard = new Promise((res) => { timer = setTimeout(() => res({ status: "UNCOVERED", timedOut: true, reasons: [`${what} exceeded ${ms / 1000} s budget: undecided`] }), ms); });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Precision gate: a measured difference smaller than the resolvable one (k x reference noise, or the declared
 * tolerance when larger) cannot decide the question. Returns null when resolvable, else an UNCOVERED verdict.
 */
export function precisionGate({ measured, noise, tolerance = 0, k = 2, what = "difference" }) {
  if (!(Number.isFinite(measured) && Number.isFinite(noise))) return { status: "UNCOVERED", reasons: [`${what}: measurement or noise missing`] };
  const resolvable = Math.max(k * noise, tolerance);
  if (Math.abs(measured) < resolvable) return { status: "UNCOVERED", reasons: [`${what} ${measured.toExponential(2)} below the resolvable ${resolvable.toExponential(2)} (k=${k} x noise ${noise.toExponential(2)}): undecided`] };
  return null;
}
