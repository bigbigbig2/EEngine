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

/** Validate the private representation separately from admitting its consumers.
 * Record publication must not discard a valid non-zero source coefficient.
 */
export function assertInternalLightRadiometryInput(light: Light): void {
  if (internalQuadraticSmooth(light) === 0) return;
  const kind = light as Light & {isPointLight?:boolean;isSpotLight?:boolean;isRectAreaLight?:boolean;
      distance?:number;areaRole?:string};
  if (!(kind.isPointLight || kind.isSpotLight || kind.isRectAreaLight) ||
      !Number.isFinite(light.radius) || light.radius < 0 ||
      !Number.isFinite(kind.distance) || Number(kind.distance) < 0) {
    throw new Error("INVALID_AUTHORED_LIGHT_INPUT: " + light.name);
  }
}
export interface AuthoredLightConsumerDemand {
  readonly opaqueLocal: "none" | "direct";
  readonly forwardOrTransparency: boolean;
  readonly fogLocal: boolean;
}
export function assertInternalLightRadiometryReady(light: Light, demand?: AuthoredLightConsumerDemand): void {
  const smooth = internalQuadraticSmooth(light);
  if (smooth === 0) return;
  assertInternalLightRadiometryInput(light);
  if (!demand || (demand.forwardOrTransparency && light.casts_shadow)) {
    throw new Error("UNRESOLVED_QUADRATIC_SMOOTH: " + light.name +
      " has a demanded consumer without its actual radiance/distance sample");
  }
}
