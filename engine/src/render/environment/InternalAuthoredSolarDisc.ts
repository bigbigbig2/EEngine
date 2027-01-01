import type { Texture } from "../../texture/Texture.js";

/** Authored environment is diffuse angular radiance plus an independently
 * integrated finite source disk. The disk is not also present in the IBL
 * texture. A physical atmosphere's own sky/sun products do not use this path. */
export interface AuthoredSolarDisc {
  readonly direction: readonly [number, number, number];
  readonly angularDiameter: number;
  /** Projected irradiance (linear Rec.709, before exposure); same source as direct sun. */
  readonly irradiance: readonly [number, number, number];
}
const discs = new WeakMap<Texture, AuthoredSolarDisc>();
export function registerAuthoredSolarDisc(texture: Texture, disc: AuthoredSolarDisc): void {
  const l = Math.hypot(...disc.direction);
  if (!(Math.abs(l - 1) < 1e-5 && disc.angularDiameter > 0 && disc.angularDiameter < Math.PI &&
    disc.irradiance.every(x => Number.isFinite(x) && x >= 0))) throw new RangeError("Invalid authored solar disc");
  discs.set(texture, Object.freeze({
    direction: Object.freeze([...disc.direction]) as AuthoredSolarDisc["direction"],
    angularDiameter: disc.angularDiameter,
    irradiance: Object.freeze([...disc.irradiance]) as AuthoredSolarDisc["irradiance"]
  }));
}
export function authoredSolarDisc(texture: Texture | null | undefined,
  light?: { readonly solarEnabled: boolean; readonly sunDirectionWorld: readonly [number,number,number];
    readonly sunIrradiance: readonly [number,number,number] }): AuthoredSolarDisc | undefined {
  const disk = texture ? discs.get(texture) : undefined;
  if (!disk || light?.solarEnabled === false) return undefined;
  if (!light) return disk;
  const n = Math.hypot(...light.sunDirectionWorld);
  if (!(n > 0) || !Number.isFinite(n)) throw new RangeError("Invalid current authored disk direction");
  // Dynamic lighting and the visible emitter must consume exactly the same
  // current direction and irradiance; only the authored angular size is immutable.
  return { angularDiameter: disk.angularDiameter,
    direction: light.sunDirectionWorld.map(x=>x/n) as [number,number,number],
    irradiance: light.sunIrradiance };
}
export function authoredSolarDiscRadiance(disc: AuthoredSolarDisc): readonly [number, number, number] {
  // E_normal = integral_disk Le cos(theta) dOmega = pi sin²(r) Le.
  const projected = Math.PI * Math.sin(disc.angularDiameter * 0.5) ** 2;
  return disc.irradiance.map(e => e / projected) as [number, number, number];
}

export interface EnvironmentResolveControls {
  source: import("./PhysicalEnvironmentState.js").EnvironmentSource;
  exposure: number;
  blur: number;
  timeSeconds?: number;
  solarDisc?: AuthoredSolarDisc | undefined;
}
export function packEnvironmentResolveControls(settings: EnvironmentResolveControls): Float32Array<ArrayBuffer> {
  const values = new Float32Array(12);
  values.set([settings.source === "physical" ? 1 : settings.source === "authored" ? 2 : 0,
    settings.exposure, settings.blur, settings.timeSeconds ?? 0]);
  const disk = settings.source === "authored" ? settings.solarDisc : undefined;
  if (disk) {
    values.set(disk.direction, 4);
    const chord = 2 * Math.sin(disk.angularDiameter * 0.25);
    values[7] = chord * chord;
    values.set(authoredSolarDiscRadiance(disk), 8);
  }
  return values;
}
/** Finite disk is constructed analytically after residual sky lookup, not
 * clipped in an RGBA16F environment map or counted again in diffuse lighting. */
export const AUTHORED_ENVIRONMENT_RESOLVE_WGSL = /* wgsl */ `
struct EnvironmentResolveControls {
  control: vec4f,
  diskDirectionChord: vec4f,
  diskRadiance: vec4f,
}
fn authored_environment_disk(settings: EnvironmentResolveControls, ray: vec3f, rayX: vec3f, rayY: vec3f) -> vec3f {
  let threshold = settings.diskDirectionChord.w;
  if (threshold <= 0.0) { return vec3f(0.0); }
  let axis = settings.diskDirectionChord.xyz;
  let d = ray - axis;
  let d2 = dot(d, d);
  let dx = rayX - axis;
  let dy = rayY - axis;
  let width = max(abs(dot(dx, dx) - d2) + abs(dot(dy, dy) - d2), 1.0e-12);
  let coverage = 1.0 - smoothstep(threshold - width * 0.5, threshold + width * 0.5, d2);
  return settings.diskRadiance.xyz * coverage;
}
`;
