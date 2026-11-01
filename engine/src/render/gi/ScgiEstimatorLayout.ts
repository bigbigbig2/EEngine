import { planScgiArena, scgiInteger, type ScgiBufferLimits } from "./ScgiCapacity.js";

/** Scalar-word ABI shared by estimator and host. Every planned hemisphere
 * sample remains in the measure, including physical no-hit/occluded zeros. */
export const SCGI_ESTIMATOR = Object.freeze({
  // Direction 16B, accumulated Lo 16B, exact status/instance/logical IDs 32B.
  pathStride: 64,
  shadowStride: 16,
  cohortStride: 96,
  lightStride: 16,
  settingsBytes: 128,
  hitStride: 96 as const,
  workgroupSize: 64
});

export interface ScgiEstimatorProfile {
  readonly hemisphereSamples: number;
  readonly maximumLights: number;
  readonly batchRays: number;
}

export function planScgiEstimator(
  limits: ScgiBufferLimits,
  profile: ScgiEstimatorProfile,
  updates: number,
  lightPages = 1
) {
  for (const [name, value] of Object.entries(profile)) {
    scgiInteger(value, `estimator ${name}`);
  }
  scgiInteger(updates, "estimator updates");
  scgiInteger(updates * profile.hemisphereSamples, "hemisphere work");
  scgiInteger(updates * profile.hemisphereSamples, "bounce attempt counter", 1, 0xfffffffe);
  scgiInteger(lightPages, "light pages");
  return planScgiArena(limits, [
    ["control", 32, 4],
    ["lights", profile.maximumLights, SCGI_ESTIMATOR.lightStride],
    ["lightPages", lightPages, 8],
    ["paths", profile.batchRays, SCGI_ESTIMATOR.pathStride],
    ["shadow", profile.batchRays, SCGI_ESTIMATOR.shadowStride],
    ["shadowMap", profile.batchRays, 4],
    ["cohorts", updates, SCGI_ESTIMATOR.cohortStride]
  ]);
}

/** Physical capacity only. A zero request admits an automatic complete slice
 * within 32MiB transport scratch; every remaining logical ray is still drained.
 * Includes the one shared 136-word traversal spill and both finite route lists. */
export function scgiExecutionCapacity(
  limits: ScgiBufferLimits,
  updates: number,
  samples: number,
  request: number
): number {
  scgiInteger(request, "execution slice request", 0);
  const total = scgiInteger(updates * samples, "complete hemisphere work");
  const physicalLimit = Math.floor(
    (Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) - 32) / 548
  );
  const maximum = Math.min(total, physicalLimit, Math.floor((32 * 1024 * 1024 - 96 * 1024) / 792));
  if (request !== 0) {
    if (Math.min(total, request) > physicalLimit) {
      throw new RangeError("Requested query slice exceeds negotiated transport capacity");
    }
    return Math.min(total, request);
  }
  return scgiInteger(maximum, "automatic complete query slice");
}
