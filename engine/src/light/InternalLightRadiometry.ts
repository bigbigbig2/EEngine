/**
 * Private authored radiometric input, not part of the public Light API.
 * The existing per-light owner carries the same physical value to every
 * current sample consumer; input publication cannot silently discard it.
 */
import type { Light } from "./Light.js";

export interface QuadraticSmoothProfile {
  readonly kind: "quadratic-smooth";
  readonly smooth: number;
}

const smoothByLight = new WeakMap<Light, number>();

export function internalQuadraticSmooth(light: Light): number {
  return smoothByLight.get(light) ?? 0;
}

export function setInternalLightRadiometry(light: Light, profile?: QuadraticSmoothProfile): void {
  if (profile !== undefined && (profile.kind !== "quadratic-smooth" ||
      !Number.isFinite(profile.smooth) || profile.smooth < 0 ||
      !Number.isFinite(Math.fround(profile.smooth)) ||
      (profile.smooth > 0 && Math.fround(profile.smooth) === 0))) {
    throw new RangeError("Invalid authored quadratic smooth attenuation profile");
  }
  const next = Math.fround(profile?.smooth ?? 0);
  if (next === internalQuadraticSmooth(light)) return;
  if (next === 0) smoothByLight.delete(light);
  else smoothByLight.set(light, next);
  light.notifyChanged();
}

export function copyInternalLightRadiometry(target: Light, source: Light): void {
  const smooth = internalQuadraticSmooth(source);
  if (smooth === 0) smoothByLight.delete(target);
  else smoothByLight.set(target, smooth);
}

/**
 * Sample receivers already have an exact distance; current integrated LTC,
 * finite-sphere/representative-point, forward and fog paths do not all do so.
 * Until the full demanded routing is proven, a non-zero authored law is
 * explicitly unresolved at the existing light publication boundary.
 */
export function assertInternalLightRadiometryReady(light: Light): void {
  if (internalQuadraticSmooth(light) > 0) {
    throw new Error("UNRESOLVED_QUADRATIC_SMOOTH: " + light.name +
      " requires complete exact-distance light integral routing; refusing to publish a simplified light");
  }
}
