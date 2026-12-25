/**
 * Private authored radiometric input, not part of the public Light API.
 * The existing per-light owner carries the same physical value to every
 * current sample consumer; input publication cannot silently discard it.
 */
import type { Light } from "./Light.js";
import { AUTHORED_SKY_WORDS } from "../material/InternalAuthoredDirectionalSky.js";

import type { AuthoredDirectionalSky } from "../material/InternalAuthoredDirectionalSky.js";

/** A real rectangular component of an authored emitting geometry. The
 * associated light is only its existing area proposal, never a constant
 * replacement for the source's varying directional radiance. */
export interface AuthoredDirectionalEmitter {
  readonly profile:AuthoredDirectionalSky;
  readonly geometryIdentity:string;
  readonly corners:readonly (readonly [number,number,number])[];
  readonly authoredNormal:readonly [number,number,number];
  /** Authenticated original primitive triangle support; absent on standalone analytic lights. */
  readonly sourceTriangleIndices?:readonly number[];
}
const directionalByLight = new WeakMap<Light,AuthoredDirectionalEmitter>();
export const internalAuthoredDirectionalEmitter=(light:Light):AuthoredDirectionalEmitter|undefined=>directionalByLight.get(light);
export function setInternalAuthoredDirectionalEmitter(light:Light, emitter:AuthoredDirectionalEmitter):void{
  if(!emitter.geometryIdentity || emitter.corners.length!==4 || emitter.corners.some(v=>v.length!==3||v.some(x=>!Number.isFinite(x))) ||
    emitter.authoredNormal.length!==3 || !emitter.authoredNormal.every(Number.isFinite) || Math.abs(Math.hypot(...emitter.authoredNormal)-1)>1e-5 ||
    emitter.profile.words.length!==AUTHORED_SKY_WORDS) throw new RangeError("Invalid actual rectangular emitter identity");
  if(emitter.sourceTriangleIndices?.some(x=>!Number.isSafeInteger(x)||x<0||x>=0xffffffff))throw new Error("Invalid authored source triangle identity");
  directionalByLight.set(light,Object.freeze({...emitter,...(emitter.sourceTriangleIndices?{sourceTriangleIndices:Object.freeze([...emitter.sourceTriangleIndices])}:{}),corners:Object.freeze(emitter.corners.map(v=>Object.freeze([...v]) as readonly [number,number,number])),authoredNormal:Object.freeze([...emitter.authoredNormal]) as readonly [number,number,number]}));
  light.notifyChanged();
}
export function assertAuthoredRectGeometry(light:Light,position:ArrayLike<number>,direction:ArrayLike<number>,right:ArrayLike<number>,up:ArrayLike<number>):void{
  const emitter=internalAuthoredDirectionalEmitter(light);
  if(!emitter)return;
  const extent=Math.max(Math.hypot(...Array.from(right)),Math.hypot(...Array.from(up)),1e-4),tol=2e-5*extent;
  const actual=[[-1,-1],[-1,1],[1,-1],[1,1]].map(([u,v])=>[0,1,2].map(i=>position[i]!+u!*right[i]!+v!*up[i]!));
  const dist=(a:ArrayLike<number>,b:ArrayLike<number>)=>Math.hypot(a[0]!-b[0]!,a[1]!-b[1]!,a[2]!-b[2]!);
  if(emitter.corners.some(c=>!actual.some(p=>dist(c,p)<=tol))||actual.some(p=>!emitter.corners.some(c=>dist(c,p)<=tol))||
      dist(direction,emitter.authoredNormal.map(x=>-x))>1e-5)throw new Error("AUTHORED_EMITTER_GEOMETRY_MISMATCH: "+emitter.geometryIdentity);
}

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
  const directional=directionalByLight.get(source);
  if(directional){const {sourceTriangleIndices:_sourceTriangles,...physical}=directional;directionalByLight.set(target,Object.freeze(physical));}else directionalByLight.delete(target);
  if (smooth === 0) smoothByLight.delete(target);
  else smoothByLight.set(target, smooth);
}

/** Validate the private representation separately from admitting its consumers.
 * Record publication must not discard a valid non-zero source coefficient.
 */
export function assertInternalLightRadiometryInput(light: Light): void {
  if (internalQuadraticSmooth(light) === 0 && !internalAuthoredDirectionalEmitter(light)) return;
  const kind = light as Light & {isPointLight?:boolean;isSpotLight?:boolean;isRectAreaLight?:boolean;
      distance?:number;areaRole?:string};
  if (!(kind.isPointLight || kind.isSpotLight || kind.isRectAreaLight) ||
      !Number.isFinite(light.radius) || light.radius < 0 ||
      !Number.isFinite(kind.distance) || Number(kind.distance) < 0 ||
      (internalAuthoredDirectionalEmitter(light) && !kind.isRectAreaLight)) {
    throw new Error("INVALID_AUTHORED_LIGHT_INPUT: " + light.name);
  }
}
export interface AuthoredLightConsumerDemand {
  readonly opaqueLocal: "none" | "direct" | "megaLightsV2";
  readonly forwardOrTransparency: boolean;
  readonly fogLocal: boolean;
}
/** Consumer qualification, not a proof of the existing integrator's accuracy.
 * Deterministic direct with no real sampler and shadowed forward/OIT remain
 * unqualified. Fog validates its actual inline visibility at encode time.
 */
export function assertInternalLightRadiometryReady(light: Light, demand?:AuthoredLightConsumerDemand): void {
  const smooth = internalQuadraticSmooth(light), directional = internalAuthoredDirectionalEmitter(light);
  if (smooth === 0 && !directional) return;
  assertInternalLightRadiometryInput(light);
  // Fog has a private actual sampled emitter path and validates source-shadow
  // visibility against the actual FogView encode variant rather than demand alone.
  // Forward supports the exact sampled unshadowed source only; no fragment world
  // shadow query is implicit in micro-visibility.
  if (!demand || demand.opaqueLocal === "direct" || (demand.forwardOrTransparency && light.casts_shadow)) {
    throw new Error((smooth>0?"UNRESOLVED_QUADRATIC_SMOOTH: ":"UNRESOLVED_DIRECTIONAL_EMISSION: ") + light.name +
      " has a demanded consumer without its actual radiance/distance sample");
  }
}
