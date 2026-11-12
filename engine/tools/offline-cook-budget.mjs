import { availableParallelism } from "node:os";

/** A scene owns the aggregate CPU budget. Native encoders receive their share;
 * individual image workers cannot each claim the whole machine by default. */
export function offlineCookBudget(imageWorkers, environment = process.env) {
  const cpuThreads = Number(environment.EENGINE_COOK_CPU_THREADS ?? Math.min(64, availableParallelism()));
  const bcThreads = Number(environment.EENGINE_BC_THREADS ?? Math.max(1, Math.floor(cpuThreads / imageWorkers)));
  if (!Number.isInteger(imageWorkers) || imageWorkers < 1 || imageWorkers > 8 ||
      !Number.isInteger(cpuThreads) || cpuThreads < 1 || cpuThreads > 64 ||
      !Number.isInteger(bcThreads) || bcThreads < 1 || bcThreads > 64 ||
      imageWorkers * bcThreads > cpuThreads) {
    throw new RangeError("Image workers and BC threads must fit EENGINE_COOK_CPU_THREADS (1..64)");
  }
  return { imageWorkers, cpuThreads, bcThreads };
}
