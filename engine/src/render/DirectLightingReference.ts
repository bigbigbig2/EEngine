

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function lightSphereDistanceAttenuation(
  distanceToCenter: number,
  radius: number,
  cutoffDistance: number
): number {
  const radiusEffective = Math.max(radius, 1e-2);
  const distanceEffective = Math.max(distanceToCenter, radiusEffective);
  let attenuation = 1 / (distanceEffective * distanceEffective);
  if (cutoffDistance > 0) {
    const surfaceDistance = Math.max(0, distanceToCenter - radius);
    const ratio = surfaceDistance / cutoffDistance;
    const fade = clamp01(1 - ratio * ratio * ratio * ratio);
    attenuation *= fade * fade;
  }
  return attenuation;
}

export function spotLightAttenuation(coneCos: number, penumbraCos: number, angleCos: number): number {
  if (coneCos === penumbraCos) return angleCos >= penumbraCos ? 1 : 0;
  const t = clamp01((angleCos - coneCos) / (penumbraCos - coneCos));
  return t * t * (3 - 2 * t);
}
